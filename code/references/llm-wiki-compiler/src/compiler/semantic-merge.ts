/** Build a source-scoped plan over distinct extracted slugs and published concepts. */
import { createHash } from "node:crypto";
import path from "node:path";
import { slugify, parseFrontmatter } from "../utils/markdown.js";
import { getEmbeddingProvider } from "../utils/embedding-provider.js";
import { resolveEmbeddingFingerprint } from "../utils/embeddings-store.js";
import { embedTextBatch } from "../utils/embeddings-batch.js";
import { cosineSimilarity } from "../utils/embeddings-search.js";
import { readPrivateLeafTextOrThrow } from "../storage/disk-private-leaves.js";
import { replaceLeafAtomic } from "../storage/disk-guarded-leaves.js";
import { resolveConfinedPrivateDir } from "../utils/private-dir.js";
import type { CompileAccess } from "./compile-access.js";
import type { ExtractionResult } from "./deps.js";
import { rejectFinancialSemanticMerge } from "./semantic-merge-rules.js";

interface Topic { title: string; slug: string; summary: string; sources: Set<string>; live: boolean }
export interface SemanticOptions { root: string; threshold: number; finance: boolean }
interface Group { canonical: string; canonicalSlug: string; aliases: Array<{ title: string; sources: string[] }>; sources: string[] }
interface Edge { i: number; j: number; score: number }
interface RuleRejection {
  left: string;
  right: string;
  score: number;
  code: string;
  detail: string;
}
interface PairEvaluation {
  left: string;
  right: string;
  score: number;
  passesThreshold: boolean;
  passesRules: boolean;
  /** True exactly when this pair becomes an edge in the merge graph. */
  connected: boolean;
  rule?: { code: string; detail: string };
  /** Existing published pages are never auto-merged with each other. */
  skipped?: "both-published";
}

/** Read published identities and then fold each new source into its exact slug. */
async function topicsFor(access: CompileAccess, results: ExtractionResult[]) {
  const topics = new Map<string, Topic>();
  for (const file of await access.listConceptPageFiles()) {
    if (!file.endsWith(".md")) continue;
    const slug = file.slice(0, -3);
    const {meta} = parseFrontmatter(await access.readConceptPage(slug));
    if (typeof meta.title !== "string" || slugify(meta.title) !== slug || meta.orphaned) continue;
    topics.set(slug, {slug, title: meta.title, summary: String(meta.summary ?? ""), sources: new Set(), live: true});
  }
  for (const result of results) for (const c of result.concepts) {
    const slug = slugify(c.concept);
    if (!slug) continue;
    const topic = topics.get(slug) ?? {slug, title: c.concept, summary: c.summary, sources: new Set<string>(), live: false};
    // Prefer the current extraction text when the published page also has a fresh contributor.
    if (!topic.sources.size) topic.summary = c.summary;
    topic.sources.add(result.sourceFile);
    topics.set(slug, topic);
  }
  return [...topics.values()].sort((a,b) => Number(b.live)-Number(a.live) || a.slug.localeCompare(b.slug));
}

/** Each cache leaf binds the exact input to the configured model and backend. */
async function vectors(dir: string, topics: Topic[]) {
  const fingerprint = resolveEmbeddingFingerprint();
  const texts = topics.map(t => t.title + "\n" + t.summary);
  const files = texts.map(text => path.join(dir, "concept-vector-" + createHash("sha256").update(JSON.stringify([fingerprint,text])).digest("hex") + ".json"));
  const rows: number[][] = [];
  const missing: number[] = [];
  for (const [i,file] of files.entries()) {
    const raw = await readPrivateLeafTextOrThrow(file, 1024*1024);
    const row = raw && JSON.parse(raw);
    if (Array.isArray(row) && row.length && row.every(Number.isFinite)) rows[i] = row;
    else missing.push(i);
  }
  if (missing.length) {
    const generated = await embedTextBatch(getEmbeddingProvider(), missing.map(i => texts[i]), 16, rows.find(Boolean)?.length);
    for (const [j,i] of missing.entries()) {
      rows[i] = generated[j];
      await replaceLeafAtomic(dir, files[i], JSON.stringify(rows[i]));
    }
  }
  if (new Set(rows.map(row => row.length)).size > 1) throw new Error("Inconsistent concept vector dimensions");
  return rows;
}

/**
 * Score every pair, run scope rules, then create only eligible graph edges.
 *
 * Keeping the pair audit separate from the edges is intentional: operators can
 * later see why a high-similarity pair was not connected.
 */
function evaluatePairs(topics: Topic[], rows: number[][], options: SemanticOptions) {
  const edges: Edge[] = [];
  const evaluations: PairEvaluation[] = [];
  const rejected: RuleRejection[] = [];
  for (let i=0;i<topics.length;i++) for (let j=i+1;j<topics.length;j++) {
    const score = cosineSimilarity(rows[i],rows[j]);
    const passesThreshold = score >= options.threshold;
    const skipped = topics[i].live && topics[j].live;
    const decision = options.finance ? rejectFinancialSemanticMerge(topics[i], topics[j]) : undefined;
    const passesRules = !decision;
    const connected = passesThreshold && passesRules && !skipped;
    const evaluation: PairEvaluation = {
      left: topics[i].title, right: topics[j].title, score, passesThreshold,
      passesRules, connected,
      ...(decision ? {rule: decision} : {}),
      ...(skipped ? {skipped: "both-published" as const} : {}),
    };
    evaluations.push(evaluation);
    if (decision && passesThreshold && !skipped) {
      rejected.push({left: evaluation.left, right: evaluation.right, score, ...decision});
    }
    if (connected) edges.push({i,j,score});
  }
  return {edges, evaluations, rejected};
}

/** Greedy complete-link: every cross-group pair must remain eligible. */
function cluster(topics: Topic[], edges: Edge[]): Set<number>[] {
  const groups = topics.map((_,i) => new Set([i]));
  const owners = groups.slice();
  const eligible = topics.map(() => new Set<number>());
  for (const {i,j} of edges) {
    eligible[i].add(j); eligible[j].add(i);
  }
  for (const {i,j} of edges.sort((a,b) => b.score-a.score)) {
    const left = owners[i], right = owners[j];
    if (left === right || ![...left].every(x => [...right].every(y => eligible[x].has(y)))) continue;
    for (const item of right) {left.add(item); owners[item] = left;}
  }
  return [...new Set(owners)].filter(g => g.size > 1);
}

/** Render cluster members into the established executable merge-plan format. */
function groupsFor(topics: Topic[], clusters: Set<number>[]): Group[] {
  return clusters.map(g => {
    const [head,...rest] = [...g].sort((a,b) => a-b).map(i => topics[i]);
    return {canonical:head.title, canonicalSlug:head.slug, aliases:rest.map(t => ({title:t.title,sources:[...t.sources]})),
      sources:[...new Set([head,...rest].flatMap(t => [...t.sources]))]};
  });
}

/** Write the full pair audit, final merge graph, and applied groups. */
async function writeReport(
  dir: string,
  topics: Topic[],
  options: SemanticOptions,
  evaluations: PairEvaluation[],
  applied: Group[],
  rejected: RuleRejection[],
): Promise<void> {
  const report = {
    schemaVersion: 2,
    inputConcepts: topics.filter(topic => !topic.live).length,
    threshold: options.threshold,
    financeRules: options.finance,
    // One item for every scored title pair. `connected` is the final edge decision.
    pairEvaluations: evaluations,
    // Kept as concise views for people and existing report consumers.
    candidatePairs: evaluations.filter(pair => pair.passesThreshold).map(({left,right,score}) => ({left,right,score})),
    connectedPairs: evaluations.filter(pair => pair.connected).map(({left,right,score}) => ({left,right,score})),
    candidateGroups: applied,
    rejectedPairs: rejected,
    appliedGroups: applied,
    outputConcepts: topics.filter(topic => !topic.live).length - applied.reduce((total, group) => total + group.aliases.length, 0),
  };
  await replaceLeafAtomic(dir,path.join(dir,"semantic-merge-report.json"),JSON.stringify(report,null,2));
}

export async function generateSemanticPlan(access: CompileAccess, results: ExtractionResult[], options: SemanticOptions) {
  const dir = await resolveConfinedPrivateDir(options.root);
  const topics = await topicsFor(access,results);
  const rows = await vectors(dir,topics);
  // Rules are evaluated before graph construction: an ineligible pair never
  // becomes an edge and therefore cannot influence a cluster.
  const {edges,evaluations,rejected} = evaluatePairs(topics,rows,options);
  const plan = groupsFor(topics,cluster(topics,edges));
  const json = JSON.stringify(plan,null,2);
  await replaceLeafAtomic(dir,path.join(dir,"semantic-merge-plan.json"),json);
  await writeReport(dir,topics,options,evaluations,plan,rejected);
  return json;
}
