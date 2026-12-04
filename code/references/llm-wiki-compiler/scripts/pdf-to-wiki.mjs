#!/usr/bin/env node
/**
 * Compile one PDF folder with the repository SDK and publish eligible drafts via
 * the CLI. Keep bodies, vectors and evidence spans out of the console. Publication
 * is scoped to the IDs returned by this compilation and pins each evaluated body.
 */
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { sanitizeWikilinks } from '../dist/index.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const batchLimit = 100;
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const save = (file, data) => writeFile(file, JSON.stringify(data, null, 2) + '\n');

/** Return cache counts without opening vectors or printing their names. */
async function vectorCount(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.filter(e => e.isFile() && /^concept-vector-[a-f0-9]{64}\.json$/.test(e.name)).length;
}

/** Count successful imports using SDK receipts, including unchanged files. */
async function ingest(wiki, folder) {
  const files = (await readdir(folder, { withFileTypes: true }))
    .filter(e => e.isFile() && /\.pdf$/i.test(e.name)).sort((a,b) => a.name.localeCompare(b.name));
  if (!files.length) throw new Error('输入目录没有 PDF');
  const names = new Set();
  let truncated = 0;
  for (const file of files) {
    const receipt = await wiki.ingest({ source: path.join(folder, file.name) });
    if (!receipt.charCount || names.has(receipt.filename)) throw new Error('空来源或来源文件名冲突: ' + file.name);
    names.add(receipt.filename);
    if (receipt.truncated) truncated++;
  }
  console.log('导入 PDF=%d，已写入或复用来源=%d，截断=%d', files.length, names.size, truncated);
}

/** Execute a CLI phase without echoing page contents. */
function run(root, args, output = 'pipe') {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', output, 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(args[0] + ' terminated: ' + result.signal);
  return result;
}

/** Track paragraph-level evidence; a single unresolved span holds the draft. */
function evidenceStatus(report, ids) {
  const issues = report.skippedCandidates.filter(c => ids.has(c.id));
  const blocked = new Set(issues.map(c => c.id));
  const evidenced = new Set();
  for (const a of report.assessments) {
    if (!ids.has(a.candidate.id)) continue;
    if (a.status === 'eligible' && a.evidence?.status === 'matches-generation') evidenced.add(a.candidate.id);
    else {
      blocked.add(a.candidate.id);
      issues.push({id: a.candidate.id, paragraph: a.paragraph,
        reason: a.reason ?? a.evidence?.status ?? a.status, file: a.evidence?.file});
    }
  }
  return {issues, blocked, evidenced};
}

/** Preserve compiler holds beyond the explicit review request. */
function ordinaryDraft(draft) {
  return !draft.contradicted && draft.heldReasons?.length === 1 &&
    draft.heldReasons[0].code === 'manual-review-requested';
}

/** Deterministic pre-approval link repair for this compile's candidates. */
async function sanitizeCandidates(root, ids, logs, resolve) {
  const report = [];
  for (const id of ids) {
    const file = path.join(root, '.llmwiki', 'candidates', id + '.json');
    let candidate;
    try { candidate = await json(file); } catch { continue; }
    const result = sanitizeWikilinks(candidate.body, resolve);
    if (!result.repairs.length) continue;
    candidate.body = result.body;
    await save(file, candidate);
    report.push({id, slug: candidate.slug, repairs: result.repairs});
  }
  await save(path.join(logs, 'link-sanitize.json'), report);
  console.log('双链修复=%d，涉及页=%d', report.reduce((sum, item) => sum + item.repairs.length, 0), report.length);
}

/** Run the full (LLM) candidate check and hold every low/error/conflict claim. */
async function fullReview(root, ids, logs, sampleSize) {
  const result = run(root, ['eval', '--candidates', '--suite', 'full', '--sample', String(sampleSize)], 'ignore');
  const file = path.join(root, '.llmwiki', 'eval', 'candidates-latest.json');
  let report;
  try { report = await json(file); } catch { throw new Error('full eval report missing: ' + result.stderr.slice(-400)); }
  await save(path.join(logs, 'eval-full.json'), report);
  const held = new Set();
  for (const a of report.assessments) {
    if (!ids.has(a.candidate.id)) continue;
    if (a.status === 'judge-error' || a.status === 'unjudgeable' || a.status === 'conflict'
      || (a.judgement && a.judgement.score < 2)) held.add(a.candidate.id);
  }
  console.log('候选 full 判定=%d/%d，留审=%d，judgeErrors=%d',
    report.coverage.judgedClaims ?? report.coverage.judgedPairs ?? 0,
    report.coverage.eligibleClaims ?? report.coverage.eligiblePairs ?? 0,
    held.size, report.coverage.judgeErrors ?? 0);
  return held;
}

/** Evaluate using the saved CLI report and enforce ordinary manual-review holds only. */
async function select(root, ids, merged, logs, semanticHeld = new Set()) {
  const result = run(root, ['eval', '--candidates', '--suite', 'fast'], 'ignore');
  if (result.status !== 0) throw new Error('eval failed: ' + result.stderr.slice(-400));
  const dir = path.join(root, '.llmwiki');
  const report = await json(path.join(dir, 'eval/candidates-latest.json'));
  const {issues, blocked, evidenced} = evidenceStatus(report, ids);
  for (const id of semanticHeld) {
    blocked.add(id);
    issues.push({ id, reason: 'full-eval: score<2, judge-error, conflict, or unjudgeable' });
  }
  await save(path.join(logs, 'citation-issues.json'), issues);
  const approvals = [];
  for (const c of report.candidates) {
    if (!ids.has(c.id) || blocked.has(c.id) || !evidenced.has(c.id) || merged.has(c.target)) continue;
    const draft = await json(path.join(dir, 'candidates', c.id + '.json'));
    if (!ordinaryDraft(draft)) continue;
    approvals.push({ id: c.id, draftContentHash: c.contentHash });
  }
  return approvals;
}

/** Preserve machine-readable partial results and continue past invalid pages. */
async function publish(root, approvals, logs) {
  let published = 0;
  for (let i = 0; i < approvals.length; i += batchLimit) {
    const manifest = path.join(logs, 'manifest-' + i + '.json');
    await save(manifest, {schemaVersion: 1, candidates: approvals.slice(i, i + batchLimit)});
    const result = run(root, ['review', 'approve-batch', '--input', manifest, '--json']);
    if (!result.stdout.trim()) throw new Error('approve-batch failed: ' + result.stderr.slice(-400));
    const batch = JSON.parse(result.stdout);
    await save(path.join(logs, 'publication-' + i + '.json'), batch);
    if (batch.status === 'failed' || batch.results.some(r => !['approved', 'invalid'].includes(r.status)))
      throw new Error('发布未完成，详见 ' + logs);
    published += batch.results.filter(r => r.status === 'approved').length;
  }
  return published;
}

/** Check compiler errors before any approvals and count persisted semantic artifacts. */
async function build(wiki, dir, options, logs) {
  const before = await vectorCount(dir);
  const result = await wiki.compile({review: true, ...options});
  console.log('编译来源=%d，跳过=%d，写页候选=%d', result.compiled, result.skipped, result.candidates?.length ?? 0);
  if (result.errors.length) {
    await save(path.join(logs, 'compile-errors.json'), result.errors);
    throw new Error('编译错误=' + result.errors.length + '，详见 ' + logs);
  }
  const ids = new Set(result.candidates ?? []);
  let groups = [];
  if (options.semanticMerge !== undefined && ids.size) {
    groups = await json(path.join(dir, 'semantic-merge-plan.json'));
    const after = await vectorCount(dir);
    if (!after) throw new Error('已生成候选，但未找到概念向量');
    console.log('概念向量缓存文件=%d，净增=%d，本次合并组=%d', after, after-before, groups.length);
  }
  return {ids, merged: new Set(groups.map(g => 'concepts/' + g.canonicalSlug))};
}

/** Use the existing wiki-demo credential when no chat provider was selected. */
function configure() {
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
}

/** Run each phase in the target wiki and emit small summaries only. */
async function main() {
  const {positionals, values} = parseArgs({args: process.argv.slice(2), allowPositionals: true, options: {
    'keep-separate': {type: 'boolean'}, 'live-eval': {type: 'boolean'},
    'full-sample': {type: 'string'}, help: {type: 'boolean'},
  }});
  if (values.help || positionals.length !== 2) {
    console.log('node scripts/pdf-to-wiki.mjs <PDF目录> <Wiki目录> [--keep-separate] [--full-sample 20] [--live-eval]');
    process.exitCode = values.help ? 0 : 1;
    return;
  }
  const [folder, root] = positionals.map(p => path.resolve(p));
  if (!(await stat(folder)).isDirectory() || folder === root) throw new Error('请指定输入目录和单独的 Wiki 目录');
  configure();
  const {createWiki, createWikilinkResolver, sanitizeWikilinks} = await import('../dist/index.js');
  const dir = path.join(root, '.llmwiki');
  await mkdir(dir, {recursive: true});
  const logs = await mkdtemp(path.join(dir, 'pdf-run-'));
  console.log('本次记录 %s', logs);
  const wiki = createWiki({root});
  await ingest(wiki, folder);
  const options = values['keep-separate'] ? {} : {semanticMerge: 0.83, semanticFinance: true};
  const {ids, merged} = await build(wiki, dir, options, logs);
  if (ids.size) await sanitizeCandidates(root, ids, logs, await createWikilinkResolver(root));
  const fullSample = Math.max(1, Number.parseInt(values['full-sample'] ?? '20', 10) || 20);
  const semanticHeld = ids.size ? await fullReview(root, ids, logs, fullSample) : new Set();
  const approvals = ids.size ? await select(root, ids, merged, logs, semanticHeld) : [];
  const published = await publish(root, approvals, logs);
  const lint = await wiki.lint();
  if (values['live-eval']) {
    const live = run(root, ['eval', '--suite', 'full', '--sample', String(fullSample)], 'ignore');
    await save(path.join(logs, 'live-eval.json'), {
      status: live.status, stderr: live.stderr.slice(-2000),
    });
  }
  const summary = {
    ids: ids.size, merged: [...merged], fullSample,
    semanticHeld: [...semanticHeld], approvals: approvals.length, published,
    held: ids.size - approvals.length, lint: { errors: lint.errors, warnings: lint.warnings, info: lint.info },
  };
  await save(path.join(logs, 'summary.json'), summary);
  console.log('本次发布=%d，筛选留审=%d，发布校验拦截=%d', published, ids.size-approvals.length, approvals.length-published);
  console.log('Lint 错误=%d，警告=%d，提示=%d', lint.errors, lint.warnings, lint.info);
  console.log('运行记录 %s', logs);
  if (lint.errors) process.exitCode = 1;
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
