import {realpath} from 'node:fs/promises';
import {inspectBase, prepare, verifyIngest, finish} from './incremental.mjs';
import {spawnSync} from 'node:child_process';
import {appendFileSync, constants} from 'node:fs';
import {access, statfs} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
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
export async function configure(repo, envFile) {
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
  if (cfg.base) await verifyIngest(root, files.length);
  const compiled = await span('phase.compile', {}, () => wiki.compile({ review: true, semanticMerge: 0.83, semanticFinance: true }));
  await save(path.join(logs, 'compile.json'), compiled);
  if (compiled.errors?.length && !(cfg.reviewPartial && cfg.base && compiled.candidates?.length)) {
    throw new Error('Compile failed, see reports/compile.json');
  }
  return reviewCompiled(api, {root, logs, sample, compiled, ingested});
}

export async function reviewCompiled(api, {root, logs, sample, compiled, ingested}) {
  const wiki = api.createWiki({root});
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

const here = path.dirname(fileURLToPath(import.meta.url));
const pricing = path.join(here, 'config/pricing.json');

function git(repo, ...args) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

function positive(raw, label, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error('Invalid ' + label);
  return n;
}

async function check(repo, input, files, bundle) {
  const env = process.env;
  if (!files.length) throw new Error('No PDF files in input directory');
  for (const file of files) await access(path.join(input, file), constants.R_OK);
  if (!env.LLMWIKI_PROVIDER || (env.LLMWIKI_PROVIDER === 'openai' && !env.OPENAI_API_KEY)
      || (env.LLMWIKI_PROVIDER === 'anthropic' && !env.ANTHROPIC_API_KEY) || !env.LLMWIKI_MODEL) {
    throw new Error('Check provider, model and API key in .env');
  }
  positive(env.LLMWIKI_MAX_TOKENS ?? 4096, 'max output tokens');
  if (env.LLMWIKI_OPENAI_EXTRA_BODY) JSON.parse(env.LLMWIKI_OPENAI_EXTRA_BODY);
  if (env.LLMWIKI_EMBEDDING_PROVIDER === 'ollama') {
    const base = env.OLLAMA_EMBEDDINGS_HOST.replace(/\/(v1\/?)?$/, '');
    const response = await fetch(base + '/api/tags', {signal: AbortSignal.timeout(8000)})
      .catch(() => { throw new Error('Cannot reach Ollama. Check ollama serve and OLLAMA_HOST'); });
    const model = env.LLMWIKI_EMBEDDING_MODEL;
    if (!response.ok || !(await response.json()).models.some(m => [model, model + ':latest'].includes(m.name))) {
      throw new Error('Check Ollama model: ' + model);
    }
  }
  const test = spawnSync(process.execPath, [path.join(here, 'verify.mjs'), path.join(bundle, 'profile-sdk.mjs')],
    {stdio: 'inherit', env: {PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR}});
  if (test.status !== 0) throw new Error('Offline verification failed');
  console.log('[PASS]', files.length, 'PDFs, model', env.LLMWIKI_MODEL, 'concurrency', env.LLMWIKI_COMPILE_CONCURRENCY);
}

async function main() {
  const {values: v} = parseArgs({options: Object.fromEntries([
    ...['base-wiki','repo','input','output','name','env-file','sample','concurrency'].map(k => [k,{type:'string'}]),
    ...['review-partial','managed','help','build-only','check-only'].map(k => [k,{type:'boolean'}])
  ])});
  if (v.help) {
    console.log('bash run-e2e.sh --input PDF_DIR [--base-wiki WIKI_PROJECT] [--review-partial] [--output RUNS_DIR] [--name baseline] [--sample 20] [--concurrency 1..50] [--env-file FILE] [--repo COMPILER] [--check-only]');
    return;
  }
  const repo = path.resolve(v.repo ?? path.join(here, '../../references/llm-wiki-compiler'));
  const name = v.name ?? 'baseline';
  if (!/^[\p{L}\p{N}_-]+$/u.test(name)) throw new Error('Invalid run name');
  const id = name + '-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid;
  const parent = path.resolve(v.output ?? path.join(here, '../../../runs'));
  const output = v.managed || !v.output ? path.join(parent, id) : parent;
  const bundle = path.join(repo, 'node_modules/.cache/wiki-profiler', path.basename(output));
  await access(path.join(repo, 'node_modules/typescript/package.json'));
  await buildProfile(repo, bundle);
  if (v['build-only']) { console.log('Instrumented bundle:', bundle); return; }
  if (!v.input) throw new Error('Specify --input PDF_DIR');
  const envFile = v['env-file'] ?? path.join(here, '.env');
  if (v['env-file']) await access(envFile);
  await configure(repo, envFile);
  const sample = positive(v.sample ?? 20, 'sample');
  process.env.LLMWIKI_COMPILE_CONCURRENCY = String(positive(v.concurrency ?? process.env.LLMWIKI_COMPILE_CONCURRENCY ?? 5, 'concurrency (1..50)', 50));
  const input = path.resolve(v.input);
  const files = (await readdir(input, {withFileTypes:true})).filter(f => f.isFile() && /\.pdf$/i.test(f.name)).map(f=>f.name).sort();
  const basePath = v['base-wiki'] && await realpath(v['base-wiki']);
  if (basePath) {
    let existing = path.dirname(output);
    while (!await access(existing).then(()=>true,()=>false)) existing = path.dirname(existing);
    const parentPath = await realpath(existing);
    if (parentPath===basePath || parentPath.startsWith(basePath+path.sep)) throw new Error('Output inside baseline');
  }
  await mkdir(path.dirname(output), {recursive:true});
  await access(path.dirname(output), constants.W_OK);
  const space = await statfs(path.dirname(output));
  console.log('Free GiB:', (space.bavail * space.bsize / 2**30).toFixed(1));
  await check(repo, input, files, bundle);
  const bundleUrl = pathToFileURL(path.join(bundle,'profile-sdk.mjs'));
  const base = basePath && await inspectBase(basePath,await import(bundleUrl));
  if (v['review-partial'] && !base) throw new Error('Partial review requires a baseline copy');
  if (v['check-only']) return;
  await mkdir(output);
  console.log('RUN_DIR=' + output);
  const root = path.join(output, 'wiki-project'), logs = path.join(output, 'reports');
  if (base) await prepare(base,root,output);
  else await mkdir(root);
  await mkdir(path.join(logs, 'candidates'), {recursive:true});
  const log = path.join(output,'logs');
  await mkdir(log);
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    stream.write = (chunk, ...args) => {
      appendFileSync(path.join(log,'console.log'), chunk);
      return write(chunk, ...args);
    };
  }
  process.env.WIKI_PROFILE_EVENTS = path.join(log, 'events.jsonl');
  process.env.LLMWIKI_USAGE_DIRECTORY = path.join(output, 'usage');
  process.env.LLMWIKI_USAGE_EXECUTION_ID = path.basename(output);
  process.env.LLMWIKI_STAGE_TIMING_FILE = path.join(log, 'stage-timing.jsonl');
  const meta = await manifest(repo, input, files, sample);
  if (base) {
    const prior = await readFile(path.join(base.base,'../manifest.json'),'utf8').then(JSON.parse).catch(e=>{
      if (e.code !== 'ENOENT') throw e;
      return {};
    });
    if (meta.inputs.some(item=>prior.inputs?.some(old=>old.sha256===item.sha256))) {
      throw new Error('Duplicate PDF in parent manifest');
    }
  }
  if (base) {
    Object.assign(meta,{freshWiki:false,baseHash:base.digest,cacheMode:'verified-canonical-evidence',reviewPartial:Boolean(v['review-partial']),basePath});
    meta.notes[0]='Copied baseline with local caches. Only new sources extracted.';
  }
  const status = git(repo,'status','--porcelain');
  Object.assign(meta, {commit:git(repo,'rev-parse','HEAD'), dirty:status === null ? null : Boolean(status),
    profilerCommit:git(here,'rev-parse','HEAD'), pricingVersion:JSON.parse(await readFile(pricing,'utf8')).version,
    thinking:JSON.parse(process.env.LLMWIKI_OPENAI_EXTRA_BODY || '{}').thinking?.type ?? 'provider-default'});
  await save(path.join(output, 'manifest.json'), meta);
  await copyFile(pricing, path.join(output, 'pricing.json'));
  await copyFile(path.join(bundle,'instrumentation.json'), path.join(output,'instrumentation.json'));
  installFetchTrace();
  const api = await import(pathToFileURL(path.join(bundle,'profile-sdk.mjs')));
  try {
    const result = await span('run', {}, () => pipeline(api, {root,input,files,logs,sample,base,reviewPartial:v['review-partial']}));
    if (base) await finish(base,root,output);
    await save(path.join(output,'result.json'), {status:result.compileErrors?.length?'partial':'completed', ...result});
    if (result.lint.errors || result.compileErrors?.length) process.exitCode = 1;
    console.log('Candidates:',result.candidates,'Published:',result.published,'Held:',result.held);
  } catch (error) {
    await save(path.join(output,'result.json'), {status:'failed',errorName:error.name});
    throw error;
  } finally {
    await save(path.join(output,'manifest.json'), {...meta,finishedAt:new Date().toISOString()});
    if (v.managed) {
      const report = spawnSync('python3',[path.join(here,'report.py'),output],{encoding:'utf8'});
      console.log(report.stdout || report.stderr);
      if (report.status !== 0) process.exitCode = 1;
      console.log('Output:',output);
    }
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.name, error.message); process.exitCode = 1; });
