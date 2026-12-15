/** Build an isolated instrumented bundle with AST-position wrappers; original source stays unchanged. */
import { createRequire } from 'node:module';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Every wrapper preserves arguments, return values, thrown errors and concurrency. */
const tasks = {
  'compiler/extraction-phase.ts:extractForSource': ['extract.source', '{source: sourceFile}'],
  'compiler/review-pipeline.ts:generateMergedPage': ['write.page', '{concept: entry.slug, title: entry.concept.concept, sources: entry.sourceFiles}'],
  'compiler/page-write-retry.ts:writePageWithFeedback': ['write.feedback', '{concept: input.slug}'],
  'compiler/semantic-merge.ts:generateSemanticPlan': ['semantic.merge', '{}'],
  'eval/citation-support.ts:callJudge': ['judge.claim', '{claimId: pair.claimHash, evalPage: pair.pageSlug}'],
  'utils/llm.ts:callClaude': ['llm.logical', '{tools: options.tools?.map(t => t.name), streaming: options.stream === true}'],
  'commands/ingest.ts:ingestSource': ['ingest.source', '{source: source}'],
  'compiler/resolver.ts:resolveAndApplyLinks': ['finalize.resolve-links', '{}'],
  'compiler/link-repair.ts:repairAndApplyLinks': ['finalize.repair-links', '{}'],
  'compiler/indexgen.ts:generateIndex': ['finalize.index', '{}'],
  'compiler/obsidian.ts:generateMOC': ['finalize.moc', '{}'],
  'utils/embeddings-refresh.ts:refreshEmbeddingsDrainingPending': ['finalize.embeddings', '{}'],
};

/** Transform only known functions, using the TypeScript parser to locate exact body bounds. */
function instrument(ts, file, source, audit) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const edits = [];
  const visit = node => {
    const name = node.name?.getText(ast);
    let spec = tasks[`${file}:${name}`];
    if (file === 'utils/stage-timing.ts' && name === 'timeStage') spec = ['__dynamic__', '{}'];
    if (/^providers\/(openai|anthropic|ollama)\.ts$/.test(file) && ts.isMethodDeclaration(node)
      && ['complete', 'stream', 'toolCall', 'embed', 'embedBatch', 'describeImage'].includes(name)) {
      spec = ['api.provider', `{operation: ${JSON.stringify(name)}}`];
    }
    if (spec && node.body) {
      const stage = spec[0] === '__dynamic__' ? 'stage' : JSON.stringify(spec[0]);
      edits.push([node.body.getStart(ast) + 1, `return await __profile.span(${stage}, ${spec[1]}, async () => {`]);
      edits.push([node.body.end - 1, '});']);
      audit.push({ file, function: name, stage: spec[0] });
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  for (const [offset, text] of edits.sort((a, b) => b[0] - a[0])) source = source.slice(0, offset) + text + source.slice(offset);
  function hook(anchor, replacement) {
    if (source.split(anchor).length !== 2) throw new Error('Missing or ambiguous hook: '+anchor);
    source = source.replace(anchor,replacement);
  }
  if (file === 'compiler/compile-phases.ts') {
    hook('applyChangeFilter(detected, options.changeFilter)', '__profile.newOnly(applyChangeFilter(detected, options.changeFilter))');
  }
  if (file === 'compiler/extraction-phase.ts') {
    hook('const sourcePath = path.join(SOURCES_DIR, sourceFile);',
      '__profile.guardSource(sourceFile); const sourcePath = path.join(SOURCES_DIR, sourceFile);');
    hook('const lateAffected = findLateAffectedSources(',
      'const cachedOwners = await __profile.attachOwners(extractions, access); if (cachedOwners) return cachedOwners; const lateAffected = findLateAffectedSources(');
  }
  if (file === 'providers/usage.ts') {
    source = source.replace('const event = { version: 1,', 'const event = { ...__profile.context(), version: 1,');
    source = source.replace('publishReceipt(process.env.LLMWIKI_USAGE_DIRECTORY!', '__profile.event("usage", event);\n    publishReceipt(process.env.LLMWIKI_USAGE_DIRECTORY!');
  }
  if (file === 'compiler/page-write-retry.ts') {
    source = source.replace('attempts.push({ raw, issues });', '__profile.event("validation-failure", {writerAttempt: attempt + 1, issueCodes: issues.map(i => i.code)});\n      attempts.push({ raw, issues });');
  }
  if (file === 'providers/usage.ts' && (!source.includes('__profile.context()') || !source.includes('__profile.event("usage"'))) {
    throw new Error('Missing provider usage hooks');
  }
  if (file === 'compiler/page-write-retry.ts' && !source.includes('__profile.event("validation-failure"')) {
    throw new Error('Missing validation hook');
  }
  return `import * as __profile from ${JSON.stringify(path.join(here, 'trace.mjs'))};\n${source}`;
}

/** Build a narrow SDK surface from source so instrumentation reaches the core implementation. */
export async function buildProfile(repo, output) {
  const require = createRequire(path.join(repo, 'package.json'));
  const esbuild = require('esbuild');
  const ts = require('typescript');
  await mkdir(output, { recursive: true });
  const audit = [];
  const hashes = {};
  const exports = [
    ['slugify, parseFrontmatter', 'utils/markdown.ts'],
    ['createWikiCore as createWiki', 'sdk/core.ts'],
    ['evaluateCandidates', 'eval/candidates.ts'],
    ['approveReviewBatch', 'commands/review-approve-batch.ts'],
    ['createWikilinkResolver, sanitizeWikilinks', 'compiler/wikilink-sanitize.ts'],
    ['runEval', 'eval/index.ts'],
    ['callClaude', 'utils/llm.ts'],
    ['writePageWithFeedback', 'compiler/page-write-retry.ts'],
  ];
  const entry = exports.map(([names, file]) => `export {${names}} from ${JSON.stringify(path.join(repo, 'src', file))};`).join('\n');
  await esbuild.build({ stdin: { contents: entry, resolveDir: repo, loader: 'ts' },
    outfile: path.join(output, 'profile-sdk.mjs'), bundle: true, platform: 'node', format: 'esm',
    target: 'node24', packages: 'external', external: [path.join(here, 'trace.mjs')], sourcemap: true, logLevel: 'warning',
    plugins: [{ name: 'profile-functions', setup(build) {
      build.onLoad({ filter: /\/src\/.*\.ts$/ }, async args => {
        const source = await readFile(args.path, 'utf8');
        hashes[path.relative(repo, args.path)] = createHash('sha256').update(source).digest('hex');
        const file = path.relative(path.join(repo, 'src'), args.path);
        return { contents: instrument(ts, file, source, audit), loader: 'ts', resolveDir: path.dirname(args.path) };
      });
    } }],
  });
  for (const stage of [...Object.values(tasks).map(t => t[0]), '__dynamic__', 'api.provider']) {
    if (!audit.some(item => item.stage === stage)) throw new Error('Missing instrumentation: ' + stage);
  }
  if (!hashes['src/providers/usage.ts']) throw new Error('Usage module missing');
  await writeFile(path.join(output, 'instrumentation.json'), JSON.stringify({ audit, sourceHashes: hashes }, null, 2));
  return { audit, sourceHashes: hashes };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await buildProfile(path.resolve(process.argv[2]), path.resolve(process.argv[3]));
  console.log(JSON.stringify({ instrumented: result.audit }));
}
