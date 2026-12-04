/**
 * Wiki page rendering for the llmwiki compile pipeline.
 *
 * Encapsulates the single-page generation step: gather related pages, call
 * the LLM, build frontmatter, and produce the final markdown blob. Splitting
 * this away from the orchestrator (`compiler/index.ts`) keeps the orchestrator
 * focused on phase sequencing and lets the review-candidate code path reuse
 * the exact same renderer used for direct writes.
 */

import {
  buildFrontmatter,
  extractClaimCitations,
  parseFrontmatter,
  splitProseParagraphs,
} from "../utils/markdown.js";
import { asCompileAccess, type CompileAccess, type CompileProject } from "./compile-access.js";
import { writePageWithFeedback } from "./page-write-retry.js";
import { conflictSourceInputs, type ComparisonNote, type FactConflict, type RelatedConcept } from "./page-conflicts.js";
import { buildPagePrompt, normalizeTargets } from "./prompts.js";
import type { ConceptTarget } from "./link-targets.js";
import { pageMergeAliases } from "./concept-merge-plan.js";
import { addObsidianMeta } from "./obsidian.js";
import { addModelProvenanceMeta, addProvenanceMeta, reportContradictionWarnings } from "./provenance.js";
import type { SchemaConfig } from "../schema/index.js";
import type { ExtractedConcept } from "../utils/types.js";

/** Maximum number of existing concept pages to include as cross-reference context. */
const RELATED_PAGE_CONTEXT_LIMIT = 5;

/** A merged-concept input from the orchestrator (multiple sources merged into one). */
interface RenderableConcept {
  slug: string;
  concept: ExtractedConcept;
  sourceFiles: string[];
  combinedContent: string;
  rebuild?: boolean;
  linkTargets?: readonly string[];
  /** Structured concepts list with slugs, titles and one-line summaries. */
  targets?: readonly ConceptTarget[];
}

/**
 * Render a wiki page (frontmatter + body) for a merged concept by calling
 * the LLM with cross-referencing context from existing concept pages.
 * @param project - The project, as its access seam or a local root directory.
 * @param entry - The merged concept to render.
 * @param schema - Resolved schema config, used to stamp `kind` on frontmatter.
 * @returns Full markdown content (frontmatter + body, trailing newline).
 */
export async function renderMergedPageContent(
  project: CompileProject,
  entry: RenderableConcept,
  schema: SchemaConfig,
): Promise<string> {
  const access = asCompileAccess(project);
  const existingPage = await access.readConceptPage(
    entry.slug, false /* new page — absence is normal */,
  );
  const relatedPages = await loadRelatedPages(access, entry.slug);

  const targets = entry.targets ?? normalizeTargets(entry.linkTargets ?? []);
  const system = buildPagePrompt(
    entry.concept.concept,
    entry.combinedContent,
    entry.rebuild ? "" : existingPage,
    relatedPages,
    targets,
    { targetSlug: entry.slug, contradictedBy: entry.concept.contradictedBy },
  );

  const result = await writePageWithFeedback({
    system,
    slug: entry.slug, title: entry.concept.concept,
    sources: conflictSourceInputs(entry.combinedContent, entry.rebuild ? "" : existingPage),
    sourceFiles: entry.sourceFiles, combinedContent: entry.combinedContent, rebuild: entry.rebuild === true,
    allowedSlugs: new Set(targets.map((target) => target.slug)),
    targetSlug: entry.slug,
    recordFailure: access.recordPageWriteFailure?.bind(access),
  });
  const pageBody = appendCompilerSections(
    stripCompilerSections(result.pageMarkdown),
    result.relatedConcepts,
    targets,
    entry.sourceFiles,
  );

  const frontmatter = buildMergedFrontmatter(
    entry, existingPage, schema, result.factConflicts,
    result.relatedConcepts.map((related) => related.slug),
    result.comparisonNotes,
  );
  reportContradictionWarnings(entry.concept.concept, entry.concept);
  return `${frontmatter}\n\n${pageBody}\n`;
}

/**
 * Construct the frontmatter block for a merged concept, preserving createdAt
 * and stamping the `kind` field from the schema's default kind.
 */
function buildMergedFrontmatter(
  entry: RenderableConcept,
  existingPage: string,
  schema: SchemaConfig,
  factConflicts: FactConflict[],
  relatedSlugs: string[],
  comparisonNotes: ComparisonNote[],
): string {
  const now = new Date().toISOString();
  const existing = existingPage ? parseFrontmatter(existingPage) : null;
  const createdAt = (existing?.meta.createdAt && typeof existing.meta.createdAt === "string")
    ? existing.meta.createdAt
    : now;
  const frontmatterFields: Record<string, unknown> = {
    title: entry.concept.concept,
    summary: entry.concept.summary,
    sources: entry.sourceFiles,
    kind: schema.defaultKind,
    createdAt,
    updatedAt: now,
  };
  addObsidianMeta(frontmatterFields, entry.concept.concept, entry.concept.tags ?? []);
  const aliases = pageMergeAliases(entry.slug, entry.sourceFiles);
  if (aliases.length) frontmatterFields.aliases = [...new Set([...(frontmatterFields.aliases as string[]), ...aliases])];
  addProvenanceMeta(frontmatterFields, entry.concept);
  if (entry.concept.evidenceRefs?.length) frontmatterFields.evidenceRefs = entry.concept.evidenceRefs;
  if (factConflicts.length) {
    frontmatterFields.factConflicts = factConflicts;
    frontmatterFields.conflictStatus = "open";
  }
  if (comparisonNotes.length) frontmatterFields.comparisonNotes = comparisonNotes;
  if (relatedSlugs.length) frontmatterFields.relatedConcepts = relatedSlugs;
  addModelProvenanceMeta(frontmatterFields);
  return buildFrontmatter(frontmatterFields);
}

/** Drop any model-written compiler sections so the deterministic versions are the only ones. */
function stripCompilerSections(body: string): string {
  return body.replace(/\n##\s*(相关概念|来源|Sources)\s*\n[\s\S]*$/iu, "").trimEnd();
}

/** Source files actually cited in the body, in first-use order. */
function citedSourceFiles(body: string): string[] {
  const files = new Set<string>();
  for (const paragraph of splitProseParagraphs(body)) {
    for (const citation of extractClaimCitations(paragraph)) {
      for (const span of citation.spans) files.add(span.file);
    }
  }
  return [...files];
}

/** Render the two sections the compiler owns, so the model cannot disagree with its fields. */
function appendCompilerSections(
  body: string,
  related: readonly RelatedConcept[],
  targets: readonly ConceptTarget[],
  sourceFiles: readonly string[],
): string {
  const titleBySlug = new Map(targets.map((target) => [target.slug, target.title]));
  const parts = [body.trimEnd()];
  if (related.length) {
    parts.push("", "## 相关概念", "", ...related.map((item) =>
      `- [[${item.slug}|${titleBySlug.get(item.slug) ?? item.slug}]]`));
  }
  const cited = citedSourceFiles(body);
  const files = cited.length ? cited : [...sourceFiles];
  if (files.length) parts.push("", "## 来源", "", ...files.map((file) => `- ${file}`));
  return parts.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

/**
 * Load related wiki pages to provide cross-referencing context.
 * Returns concatenated content of up to RELATED_PAGE_CONTEXT_LIMIT pages.
 * Each per-file read is confined to `wiki/concepts`: a symlinked entry whose
 * target escapes that dir is dropped (warned, skipped) so its bytes never enter
 * the generation prompt.
 * @param access - The project's access seam.
 * @param excludeSlug - Slug of the current page to exclude.
 * @returns Concatenated related page contents (empty when there are no concept pages).
 */
async function loadRelatedPages(access: CompileAccess, excludeSlug: string): Promise<string> {
  const files = await access.listConceptPageFiles();

  const related = files
    .filter((f) => f.endsWith(".md") && f !== `${excludeSlug}.md`)
    .slice(0, RELATED_PAGE_CONTEXT_LIMIT);

  const contents: string[] = [];
  for (const f of related) {
    const content = await access.readConceptPage(f.replace(/\.md$/, ""));
    if (!content) continue;
    const { meta } = parseFrontmatter(content);
    if (meta.orphaned) continue;
    contents.push(content);
  }

  return contents.join("\n\n---\n\n");
}
