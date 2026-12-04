/**
 * Optional source-scoped semantic merge decisions. The offline experiment emits
 * the plan; applying it before dependency discovery makes state, page generation
 * and incremental rebuilds agree on the same canonical identity.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { z } from "zod";
import { slugify } from "../utils/markdown.js";
import type { ExtractedConcept } from "../utils/types.js";
import { reconcileConceptMetadata } from "./extraction-merge.js";

const title = z.string().min(1);
const group = z.object({
  canonical: title, canonicalSlug: title,
  aliases: z.array(z.object({ title, sources: z.array(title).min(1) })).min(1),
  sources: z.array(title),
});
type Group = z.infer<typeof group>;
import { resolveEmbeddingFingerprint } from "../utils/embeddings-store.js";
import type { SemanticOptions } from "./semantic-merge.js";
interface Plan {
  auto?: SemanticOptions;
  digest: string;
  groups: Group[];
  targets: Map<string, Map<string, string>>;
}
const scope = new AsyncLocalStorage<Plan | undefined>();

/** Reject chains and conflicting targets before any source work. */
function parsePlan(json: string): Plan {
  const groups = z.array(group).parse(JSON.parse(json));
  const targets: Plan["targets"] = new Map();
  const canonical = new Set(groups.map(g => g.canonicalSlug));
  if (canonical.size !== groups.length) throw new Error("Duplicate canonical slug in merge plan");
  for (const g of groups) {
    if (slugify(g.canonical) !== g.canonicalSlug) throw new Error("Canonical slug disagrees with title");
    registerAliases(g, canonical, targets);
  }
  return { groups, targets, digest: createHash("sha256").update(JSON.stringify(groups)).digest("hex") };
}

/** Index the alias only for the exact sources recorded in the plan. */
function registerAliases(g: Group, canonical: Set<string>, targets: Plan["targets"]): void {
  for (const alias of g.aliases) {
    const slug = slugify(alias.title);
    if (!slug || canonical.has(slug)) throw new Error("Empty alias or chained merge plan");
    for (const file of alias.sources) {
      const bySlug = targets.get(file) ?? new Map<string, string>();
      if (bySlug.has(slug)) throw new Error("Conflicting source alias in merge plan");
      bySlug.set(slug, g.canonical);
      targets.set(file, bySlug);
    }
  }
}

/** Scope one selected plan to the current compile, including concurrent SDK callers. */
export function withConceptMergePlan<T>(json: string | undefined, run: () => T, auto?: SemanticOptions): T {
  if (auto) {
    if (json !== undefined || !Number.isFinite(auto.threshold) || auto.threshold < 0 || auto.threshold > 1) throw new Error("Select a manual plan or a semantic threshold between 0 and 1");
    const plan = parsePlan("[]");
    plan.auto = auto;
    plan.digest = createHash("sha256").update(JSON.stringify(["semantic-v2",auto.threshold,auto.finance,resolveEmbeddingFingerprint()])).digest("hex");
    return scope.run(plan,run);
  }
  return scope.run(json === undefined ? undefined : parsePlan(json), run);
}

export function automaticMergeOptions() { return scope.getStore()?.auto; }

/** Whether this compile resolves identities through any selected merge plan. */
export function conceptMergePlanActive(): boolean {
  return scope.getStore() !== undefined;
}

export function installSemanticPlan(json: string) {
  const current = scope.getStore();
  if (!current?.auto) throw new Error("No automatic merge scope");
  const {groups,targets} = parsePlan(json);
  Object.assign(current,{groups,targets});
}

/** Fingerprint an active plan for invalidation and snapshot reuse. */
export function conceptMergeDigest(): string | undefined {
  return scope.getStore()?.digest;
}

/** Retain alias titles with evidence contributing to this canonical page. */
export function pageMergeAliases(slug: string, sources: string[]): string[] {
  const aliases = scope.getStore()?.groups.find(g => g.canonicalSlug === slug)?.aliases ?? [];
  return aliases.filter(a => a.sources.some(f => sources.includes(f))).map(a => a.title);
}

/** Resolve per-source titles and collapse converging assignments before merging source slices. */
export function canonicalizeConcepts(file: string, concepts: ExtractedConcept[]): ExtractedConcept[];
export function canonicalizeConcepts(file: string, concepts: ExtractedConcept[] | undefined): ExtractedConcept[] | undefined;
export function canonicalizeConcepts(file: string, concepts: ExtractedConcept[] | undefined): ExtractedConcept[] | undefined {
  if (!concepts) return undefined;
  const targets = scope.getStore()?.targets.get(file);
  if (!targets || !concepts.some(c => targets.has(slugify(c.concept)))) return concepts;
  const output = new Map<string, ExtractedConcept>();
  for (const c of concepts) {
    const name = targets.get(slugify(c.concept)) ?? c.concept;
    const slug = slugify(name);
    const previous = output.get(slug);
    const next = { ...c, concept: name };
    output.set(slug, previous ? reconcileConceptMetadata(previous, next) : next);
  }
  return [...output.values()];
}
