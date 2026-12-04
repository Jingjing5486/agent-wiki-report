/**
 * The wikilink targets a concept page may use, given to every concept-page
 * prompt in a compile.
 *
 * Pages are generated in parallel and written in one batch at the end, so
 * without this list a page never sees the titles of the pages written
 * alongside it and guesses link targets, which then fail to resolve. The list
 * is the same for every page in a compile (this compile's concepts first, then
 * existing pages, each sorted by title), so it adds no per-page variation.
 *
 * Each entry must resolve: a page whose slug is its slugified title is offered
 * by title, otherwise as an explicit `[[slug|Title]]` link. Titles come from
 * model extraction of untrusted sources, so they are reduced to one plain line
 * and any title that could form link syntax is dropped. The rendered list is
 * capped so a large wiki cannot crowd out the source.
 */

import type { MergedConcept } from "./types.js";
import { asCompileAccess, type CompileProject } from "./compile-access.js";
import { slugify } from "../utils/markdown.js";

/** Maximum characters of rendered link-target lines offered to one page prompt. */
export const LINK_TARGET_BUDGET_CHARS = 8_000;

/** Structured concept lists carry summaries, so they get a larger budget. */
export const CONCEPT_TARGET_BUDGET_CHARS = 20_000;

/** A page the writer may select as related: stable identity plus one-line summary. */
export interface ConceptTarget {
  slug: string;
  title: string;
  summary: string;
}

/** Longest summary offered to the relevance decision; longer text is clipped. */
const MAX_TARGET_SUMMARY_CHARS = 160;

/** One plain line, clipped for a prompt's concept list. */
function plainSummary(text: string): string {
  const line = plainLine(text);
  return line.length > MAX_TARGET_SUMMARY_CHARS ? `${line.slice(0, MAX_TARGET_SUMMARY_CHARS)}…` : line;
}

/** Longest title offered as a link target; longer ones are not page names. */
const MAX_TARGET_TITLE_CHARS = 200;

/** Characters that could open, close or split a wikilink. */
const LINK_SYNTAX = /[[\]|]/;

/** A candidate target before rendering. */
interface PageRef {
  slug: string;
  title: string;
}

/** One plain line of text: control characters and whitespace runs become single spaces. */
function plainLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Z}\s]+/gu, " ").trim();
}

/**
 * The text a page may use to link to `ref`, or null when the page cannot be
 * offered safely (link syntax in the title, an unusual slug, or no title).
 */
function renderTarget(ref: PageRef): string | null {
  const title = plainLine(ref.title);
  if (!title || title.length > MAX_TARGET_TITLE_CHARS || LINK_SYNTAX.test(title)) return null;
  // Links resolve through slugify, so only a canonical slug (unchanged by it)
  // names the page it points at; an uppercase or odd-hyphen file name would not.
  if (!ref.slug || slugify(ref.slug) !== ref.slug) return null;
  return slugify(title) === ref.slug ? title : `[[${ref.slug}|${title}]]`;
}

/** Rendered targets sorted by title, one per slug (the first seen wins). */
function renderSorted(refs: readonly PageRef[], seenSlugs: Set<string>): string[] {
  const rendered: string[] = [];
  for (const ref of [...refs].sort((a, b) => a.title.localeCompare(b.title))) {
    const key = ref.slug.toLowerCase();
    const target = seenSlugs.has(key) ? null : renderTarget(ref);
    if (target === null) continue;
    seenSlugs.add(key);
    rendered.push(target);
  }
  return rendered;
}

/**
 * Structured link targets for the page prompt's concept list and the
 * `relatedConcepts` output. Current concepts contribute their extraction
 * summary; existing pages contribute a title only (their summary lives in the
 * page frontmatter and is not read here, to keep this pass cheap).
 */
export async function buildConceptTargets(
  project: CompileProject,
  merged: readonly MergedConcept[],
): Promise<ConceptTarget[]> {
  const refs: ConceptTarget[] = merged.map((entry) => ({
    slug: entry.slug,
    title: entry.concept.concept,
    summary: entry.concept.summary ?? "",
  }));
  for (const page of await asCompileAccess(project).listConceptTitles()) {
    refs.push({ slug: page.slug, title: page.title, summary: "" });
  }

  const seen = new Set<string>();
  const targets: ConceptTarget[] = [];
  let used = 0;
  for (const ref of refs.sort((a, b) => a.title.localeCompare(b.title))) {
    const title = plainLine(ref.title);
    if (!title || title.length > MAX_TARGET_TITLE_CHARS || LINK_SYNTAX.test(title)) continue;
    if (!ref.slug || slugify(ref.slug) !== ref.slug) continue;
    const key = ref.slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const summary = plainSummary(ref.summary ?? "");
    const line = `- ${ref.slug} | ${title}${summary ? ` | ${summary}` : ""}`;
    if (used + line.length + 1 > CONCEPT_TARGET_BUDGET_CHARS) continue;
    used += line.length + 1;
    targets.push({ slug: ref.slug, title, summary });
  }
  return targets;
}

/**
 * Link targets for this compile's concept pages: every concept being generated
 * now, then every existing page, within {@link LINK_TARGET_BUDGET_CHARS}.
 * @param project - The project (access seam or local root) whose concept pages supply existing targets.
 * @param merged - The concepts this compile generates pages for.
 * @returns Targets in a stable order, identical for every page in the compile.
 */
export async function buildLinkTargets(project: CompileProject, merged: readonly MergedConcept[]): Promise<string[]> {
  const seen = new Set<string>();
  const current = renderSorted(merged.map((entry) => ({ slug: entry.slug, title: entry.concept.concept })), seen);
  const existing = renderSorted(await asCompileAccess(project).listConceptTitles(), seen);
  const targets: string[] = [];
  let used = 0;
  for (const target of [...current, ...existing]) {
    // Count the rendered "- target" line; skip one that does not fit rather
    // than cutting off every shorter target after it.
    const size = target.length + 3;
    if (used + size > LINK_TARGET_BUDGET_CHARS) continue;
    targets.push(target);
    used += size;
  }
  return targets;
}
