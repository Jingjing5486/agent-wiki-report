/** Reproducible PDF-to-wiki benchmark. Uses an isolated bundle and fresh wiki; no source changes. */
import { readFile, readdir, mkdir, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { span, installFetchTrace } from './trace.mjs';
import { buildProfile } from './build.mjs';
import { save, sanitize, select, publish } from './publish.mjs';

/** Load existing credentials without printing them, keeping inherited configuration authoritative. */
async function configure(repo, envFile) {
  const require = createRequire(path.join(repo, 'package.json'));
  if (envFile) require('dotenv').config({ path: envFile, quiet: true });
  if (!process.env.LLMWIKI_PROVIDER && process.env.DEEPSEEK_API_KEY) {
    process.env.LLMWIKI_PROVIDER = 'openai';
    process.env.OPENAI_API_KEY = process.env.DEEPSEEK_API_KEY;
    process.env.OPENAI_BASE_URL = 'https://api.deepseek.com/v1';
    process.env.LLMWIKI_MODEL ??= 'deepseek-v4-pro';
    process.env.LLMWIKI_OPENAI_EXTRA_BODY ??= '{"thinking":{"type":"disabled"}}';
  }
  process.env.LLMWIKI_OUTPUT_LANG ??= 'zh-CN';
  process.env.LLMWIKI_EMBEDDING_PROVIDER ??= 'ollama';
  process.env.LLMWIKI_EMBEDDING_MODEL ??= 'bge-m3';
  process.env.OLLAMA_HOST ??= 'http://127.0.0.1:11434/v1';
  process.env.OLLAMA_EMBEDDINGS_HOST ??= process.env.OLLAMA_HOST;
}

/** Preserve input hashes and configuration needed to interpret timing and cache behavior. */
async function manifest(repo, input, files, sample) {
  const inputs = [];
  for (const name of files) {
    const bytes = await readFile(path.join(input, name));
    inputs.push({ name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  return { repo, input, inputs, node: process.version, startedAt: new Date().toISOString(),
    provider: process.env.LLMWIKI_PROVIDER, model: process.env.LLMWIKI_MODEL,
    embeddingProvider: process.env.LLMWIKI_EMBEDDING_PROVIDER, embeddingModel: process.env.LLMWIKI_EMBEDDING_MODEL,
    concurrency: Number(process.env.LLMWIKI_COMPILE_CONCURRENCY ?? 5),
    maxOutputTokens: Number(process.env.LLMWIKI_MAX_TOKENS ?? 4096), fullSample: sample,
    ingest: 'rough (existing SDK/script default)', semanticMerge: 0.83, semanticFinance: true,
    noPagesLimit: false, freshWiki: true, automaticSemanticRewrites: false,
    notes: ['Provider cache may be warm; local wiki and evaluation caches start empty.',
      'Compile errors stop publication.',
      'Missing API usage stays unknown. No price estimates without explicit pricing.',
      'API errors, writer validation retries and semantic eval holds are separate.'] };
}

/** Execute existing pipeline stages, saving every report before the following stage runs. */
async function pipeline(api, cfg) {
  const { root, input, files, logs, sample } = cfg;
  const wiki = api.createWiki({ root });
  const ingested = await span('phase.ingest', {}, async () => {
    const receipts = [];
    for (const file of files) receipts.push({ input: file, ...await wiki.ingest({ source: path.join(input, file) }) });
    return receipts;
  });
  await save(path.join(logs, 'ingest.json'), ingested);
  const compiled = await span('phase.compile', {}, () => wiki.compile({ review: true, semanticMerge: 0.83, semanticFinance: true }));
  await save(path.join(logs, 'compile.json'), compiled);
  if (compiled.errors?.length) throw new Error('Compile failed, see reports/compile.json');
  const ids = new Set(compiled.candidates ?? []);
  const planFile = path.join(root, '.llmwiki/semantic-merge-plan.json');
  const plan = ids.size ? JSON.parse(await readFile(planFile, 'utf8')) : [];
  await span('phase.sanitize', {}, () => sanitize(api, root, ids, logs));
  const full = await span('phase.candidate-full', {}, () => api.evaluateCandidates(root, 'full', sample));
  await save(path.join(logs, 'candidate-full.json'), full);
  const fast = await span('phase.candidate-fast', {}, () => api.evaluateCandidates(root, 'fast', sample));
  await save(path.join(logs, 'candidate-fast.json'), fast);
  const merged = new Set(plan.map(group => 'concepts/' + group.canonicalSlug));
  const approvals = await span('phase.selection', {}, () => select(root, ids, fast, full, merged, logs));
  const published = await span('phase.publish', {}, () => publish(api, root, approvals, logs));
  const lint = await span('phase.lint', {}, () => wiki.lint());
  await save(path.join(logs, 'lint.json'), lint);
  const live = await span('phase.live-eval', {}, () => api.runEval(root, 'full', sample));
  await save(path.join(logs, 'live-eval.json'), live);
  return { sources: ingested.length, candidates: ids.size, compileErrors: compiled.errors,
    published: published.filter(r => r.status === 'approved').length, held: ids.size - approvals.length,
    publicationResults: published, lint: { errors: lint.errors, warnings: lint.warnings, info: lint.info } };
}

/** Build first; run only when explicitly invoked without --build-only. */
async function main() {
  const { values } = parseArgs({ options: { repo: { type: 'string' }, input: { type: 'string' },
    output: { type: 'string' }, 'env-file': { type: 'string' }, sample: { type: 'string', default: '20' },
    'build-only': { type: 'boolean' } } });
  const repo = path.resolve(values.repo), output = path.resolve(values.output);
  const bundle = path.join(repo, 'node_modules/.cache/wiki-profiler', path.basename(output));
  await buildProfile(repo, bundle);
  if (values['build-only']) { console.log(`Instrumented bundle: ${bundle}`); return; }
  await configure(repo, values['env-file']);
  const input = path.resolve(values.input), root = path.join(output, 'wiki-project'), logs = path.join(output, 'reports');
  await mkdir(output, { recursive: false });
  await mkdir(root); await mkdir(path.join(logs, 'candidates'), { recursive: true });
  process.env.WIKI_PROFILE_EVENTS = path.join(output, 'events.jsonl');
  process.env.LLMWIKI_USAGE_DIRECTORY = path.join(output, 'usage');
  process.env.LLMWIKI_USAGE_EXECUTION_ID = path.basename(output);
  process.env.LLMWIKI_STAGE_TIMING_FILE = path.join(output, 'stage-timing.jsonl');
  const files = (await readdir(input)).filter(f => /\.pdf$/i.test(f)).sort();
  const sample = Number(values.sample);
  if (!files.length || !Number.isSafeInteger(sample) || sample < 1) throw new Error('Invalid PDF input or sample');
  await save(path.join(output, 'manifest.json'), await manifest(repo, input, files, sample));
  await copyFile(path.join(bundle, 'instrumentation.json'), path.join(output, 'instrumentation.json'));
  installFetchTrace();
  const api = await import(pathToFileURL(path.join(bundle, 'profile-sdk.mjs')));
  try {
    const result = await span('run', {}, () => pipeline(api, { root, input, files, logs, sample }));
    await save(path.join(output, 'result.json'), { status: 'completed', ...result });
    console.log(JSON.stringify(result));
  } catch (error) {
    await save(path.join(output, 'result.json'), { status: 'failed', errorName: error.name, message: error.message });
    throw error;
  }
}

main().catch(error => { console.error(error.name, error.message); process.exitCode = 1; });
