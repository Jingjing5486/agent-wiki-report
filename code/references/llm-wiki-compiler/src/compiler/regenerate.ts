/**
 * Regenerate pages for a fixed concept list.
 *
 * Normal compiles are source-driven: extraction, merge and page generation run
 * together. This module exists for the migration/re-run path where the concept
 * identities are already fixed and only the page-writing step should run again.
 * It deliberately reuses the same renderer, prompt and candidate store as the
 * compile pipeline, so regenerated pages are byte-shaped like compiled ones.
 */
import { parseFrontmatter } from "../utils/markdown.js";
import { createHash } from "node:crypto";
import { asCompileAccess, type CompileAccess } from "./compile-access.js";
import { buildConceptTargets, buildLinkTargets, type ConceptTarget } from "./link-targets.js";
import { normalizeTargets } from "./prompts.js";
import { renderMergedPageContent } from "./page-renderer.js";
import { writeCandidate } from "./candidates.js";
import { promptModifiersDigest } from "./prompt-modifiers.js";
import { buildDefaultSchema } from "../schema/index.js";
import { buildEvidenceContext } from "./evidence-context.js";
import type { ExtractedConcept, SourceState } from "../utils/types.js";
import type { MergedConcept } from "./types.js";

/** One page identity to rewrite, plus the metadata its frontmatter should carry. */
export interface ConceptInput {
  slug: string;
  title: string;
  summary: string;
  sources: string[];
  tags?: string[];
  evidenceRefs?: ExtractedConcept["evidenceRefs"];
  confidence?: number;
  contradictedBy?: ExtractedConcept["contradictedBy"];
  provenanceState?: ExtractedConcept["provenanceState"];
}

/** A candidate written for one input. */
export interface RegeneratedCandidate {
  id: string;
  target: string;
  slug: string;
}

/** Options for a regeneration run. */
export interface RegenerateOptions {
  /** Called after each page is written; useful for progress logs. */
  onProgress?: (done: number, total: number, slug: string) => void;
  /**
   * Link targets computed once for the whole batch. Pass this on a retry so a
   * one-page retry still offers the same targets as the first run.
   */
  linkTargets?: readonly string[];
  /** Structured concepts list; preferred over `linkTargets`. */
  targets?: readonly ConceptTarget[];
}

/** Shape the extraction metadata the page frontmatter expects. */
function toConcept(input: ConceptInput): ExtractedConcept {
  return {
    concept: input.title,
    summary: input.summary,
    is_new: false,
    tags: input.tags,
    evidenceRefs: input.evidenceRefs,
    confidence: input.confidence,
    contradictedBy: input.contradictedBy,
    provenanceState: input.provenanceState,
  };
}

/** Capture source text and hashes together before any model call or rewrite. */
async function sourceSnapshot(access: CompileAccess, input: ConceptInput) {
  const slices: Array<{ file: string; content: string }> = [];
  const states: Record<string, SourceState> = {};
  for (const file of input.sources) {
    const content = await access.readSource(file);
    slices.push({ file, content });
    states[file] = { hash: createHash("sha256").update(content).digest("hex"),
      concepts: [input.slug], compiledAt: new Date().toISOString() };
  }
  return { combinedContent: buildEvidenceContext(input.title, slices, input.evidenceRefs), sourceStates: states };
}

/**
 * Rewrite every input as a forced review candidate under `root`.
 *
 * Extraction and semantic merge are deliberately not run: the caller owns the
 * concept identities. Page generation still uses the live page prompt and the
 * same link-target list a compile would offer.
 */
/**
 * Compute the link-target list once for a batch of fixed concepts.
 *
 * Retries pass the result back through {@link RegenerateOptions.linkTargets}
 * so a one-page retry is not offered a smaller list than the first run.
 */
export async function buildConceptLinkTargets(
  root: string,
  inputs: readonly ConceptInput[],
): Promise<string[]> {
  const merged: MergedConcept[] = inputs.map((input) => ({
    slug: input.slug,
    concept: toConcept(input),
    sourceFiles: [...input.sources],
    combinedContent: "",
  }));
  return buildLinkTargets(root, merged);
}

/** Structured target list for a batch of fixed concepts. */
export async function buildConceptTargetsForInputs(
  root: string,
  inputs: readonly ConceptInput[],
): Promise<ConceptTarget[]> {
  const merged: MergedConcept[] = inputs.map((input) => ({
    slug: input.slug,
    concept: toConcept(input),
    sourceFiles: [...input.sources],
    combinedContent: "",
  }));
  return buildConceptTargets(root, merged);
}

/**
 * Rewrite every input as a forced review candidate under `root`.
 *
 * Extraction and semantic merge are deliberately not run: the caller owns the
 * concept identities. Page generation still uses the live page prompt and the
 * same link-target list a compile would offer.
 */
export async function regenerateCandidates(
  root: string,
  inputs: readonly ConceptInput[],
  options: RegenerateOptions = {},
): Promise<RegeneratedCandidate[]> {
  const access = asCompileAccess(root);
  const schema = buildDefaultSchema();
  const targets = options.targets
    ?? (options.linkTargets ? normalizeTargets(options.linkTargets) : await buildConceptTargetsForInputs(root, inputs));
  const results: RegeneratedCandidate[] = [];

  for (const input of inputs) {
    const snapshot = await sourceSnapshot(access, input);
    const entry = {
      slug: input.slug,
      concept: toConcept(input),
      sourceFiles: [...input.sources],
      combinedContent: snapshot.combinedContent,
      targets,
    };
    const body = await renderMergedPageContent(root, entry, schema);
    const conflicts = parseFrontmatter(body).meta.factConflicts;
    const candidate = await writeCandidate(root, {
      title: input.title,
      slug: input.slug,
      summary: input.summary,
      sources: [...input.sources],
      body,
      sourceStates: snapshot.sourceStates,
      promptModifiers: promptModifiersDigest(),
      reviewMode: "forced",
      heldReasons: [{ code: "manual-review-requested" }],
      confidence: input.confidence,
      contradicted: Boolean((Array.isArray(conflicts) && conflicts.length > 0) || input.contradictedBy?.length),
    });
    results.push({ id: candidate.id, target: `concepts/${input.slug}`, slug: input.slug });
    options.onProgress?.(results.length, inputs.length, input.slug);
  }

  return results;
}
