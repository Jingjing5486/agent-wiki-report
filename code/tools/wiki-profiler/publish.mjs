/** Preserve the existing pdf-to-wiki candidate selection and hash-pinned publication policy. */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { span } from './trace.mjs';

const json = async file => JSON.parse(await readFile(file, 'utf8'));
export const save = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + '\n');

/** Sanitize only known candidate links, using the repository's deterministic resolver. */
export async function sanitize(api, root, ids, logs) {
  const resolve = await api.createWikilinkResolver(root);
  const repairs = [];
  for (const id of ids) {
    const file = path.join(root, '.llmwiki/candidates', `${id}.json`);
    const candidate = await json(file);
    const result = api.sanitizeWikilinks(candidate.body, resolve);
    if (!result.repairs.length) continue;
    candidate.body = result.body;
    await save(file, candidate);
    repairs.push({ id, slug: candidate.slug, repairs: result.repairs });
  }
  await save(path.join(logs, 'sanitize.json'), repairs);
}

/** Keep separate semantic, structural and policy holds, including the script's merged-page hold. */
export async function select(root, ids, fast, full, merged, logs) {
  const semantic = new Set(full.assessments.filter(a => ['judge-error', 'unjudgeable', 'conflict'].includes(a.status)
    || (a.judgement && a.judgement.score < 2)).map(a => a.candidate.id));
  const blocked = new Set(fast.skippedCandidates.map(a => a.id));
  const evidenced = new Set();
  for (const a of fast.assessments) {
    if (a.status === 'eligible' && a.evidence?.status === 'matches-generation') evidenced.add(a.candidate.id);
    else blocked.add(a.candidate.id);
  }
  const approvals = [], inventory = [];
  for (const c of fast.candidates.filter(c => ids.has(c.id))) {
    const draft = await json(path.join(root, '.llmwiki/candidates', `${c.id}.json`));
    const ordinary = !draft.contradicted && draft.heldReasons?.length === 1
      && draft.heldReasons[0].code === 'manual-review-requested';
    const reasons = [semantic.has(c.id) && 'full-eval-held', blocked.has(c.id) && 'fast-eval-held',
      !evidenced.has(c.id) && 'no-generation-matched-evidence', merged.has(c.target) && 'merged-page-script-hold',
      !ordinary && 'review-policy-held', full.judgeUnavailable && 'judge-unavailable'].filter(Boolean);
    const assessments = full.assessments.filter(a => a.candidate.id === c.id);
    inventory.push({ id: c.id, target: c.target, reasons, automaticSemanticRewrites: 0,
      semanticChecked: assessments.filter(a => a.status === 'judged').length,
      notSampled: assessments.filter(a => a.status === 'not-sampled').length });
    if (!reasons.length) approvals.push({ id: c.id, draftContentHash: c.contentHash });
    await save(path.join(logs, 'candidates', `${c.id}.json`), draft);
  }
  await save(path.join(logs, 'selection.json'), inventory);
  return approvals;
}

/** Use the existing guarded batch executor, including embeddings and link finalization. */
export async function publish(api, root, approvals, logs) {
  const results = [];
  for (let i = 0; i < approvals.length; i += 100) {
    const manifest = { schemaVersion: 1, candidates: approvals.slice(i, i + 100) };
    await save(path.join(logs, `manifest-${i}.json`), manifest);
    const result = await span('publish.batch', { batch: i / 100 }, () => api.approveReviewBatch(root, manifest));
    await save(path.join(logs, `publication-${i}.json`), result);
    results.push(...result.results);
    if (result.status === 'failed') throw new Error('Approval batch failed; see publication report.');
  }
  return results;
}
