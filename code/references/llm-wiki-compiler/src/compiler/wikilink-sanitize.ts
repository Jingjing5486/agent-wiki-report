/**
 * Deterministic wikilink sanitizer.
 *
 * Approval refuses a page whose `[[links]]` do not resolve. That is the right
 * fail-closed rule, but page writers occasionally link a salient entity that
 * has no page at all (`[[MOSFET]]`, `[[Horizon Mono]]`). This module keeps the
 * approval definition of "resolvable" and gives the pipeline a repair that
 * never calls a model:
 *
 *   - a link that resolves exactly (slug, title, alias, pending candidate)
 *     is left untouched;
 *   - a link that only needs a case/space normalization is rewritten to the
 *     page slug, keeping its visible label;
 *   - a link that matches exactly one retained page by slug prefix is
 *     rewritten to that page, keeping its visible label;
 *   - anything else becomes plain text (the label when present, otherwise the
 *     target). The repair is recorded for audit.
 *
 * The resolver is built from the same citation index and prefix repair rule
 * the approval check uses, so a sanitized body cannot fail that check for a
 * reason the sanitizer could have removed.
 */
import { collectAnswerCitationIndex } from "../citations/answer-index.js";
import { resolveBareSlug } from "../viewer/collect.js";
import { createRepairResolver } from "./link-repair.js";
import { listLinkResolvablePendingSlugs } from "./candidate-read.js";
import { rewriteWikilinks } from "../wiki/wikilinks.js";
import { slugify } from "../utils/markdown.js";

/** One link that the sanitizer changed. */
export interface WikilinkRepair {
  /** Target as written inside `[[...]]`. */
  target: string;
  /** What happened to it. */
  action: "resolved-prefix" | "delinked";
  /** Canonical slug when a prefix/normalization repair found one. */
  resolved?: string;
  /** One-based line of the opening `[[`. */
  line: number;
}

/** A sanitized body plus every change made to it. */
export interface SanitizedBody {
  body: string;
  repairs: WikilinkRepair[];
}

/** Whether a target is resolvable, and the canonical slug when it was repaired. */
export type WikilinkVerdict =
  | { resolved: true; replacement?: string }
  | { resolved: false };

/** Resolve one target using the project's current pages and pending queue. */
export type WikilinkResolver = (target: string) => WikilinkVerdict;

/**
 * Build the same resolution rules approval uses, once for a whole run.
 *
 * Exact resolution uses `resolveBareSlug` over retained pages (slug, title,
 * alias precedence) and then the pending candidate slugs. A case/space-only
 * difference is normalized to the page slug. Prefix repair is delegated to
 * the production `createRepairResolver`, which only returns an unambiguous
 * retained prefix.
 */
export async function createWikilinkResolver(root: string): Promise<WikilinkResolver> {
  const index = await collectAnswerCitationIndex(root);
  const pending = await listLinkResolvablePendingSlugs(root, { strictIo: true });
  const retainedSlugs = index.retained.map((page) => page.slug.toLowerCase());
  const repair = createRepairResolver(retainedSlugs, pending);
  const pendingTargets = new Set(index.pending.map((entry) => entry.target));

  return (target: string): WikilinkVerdict => {
    // Try the target exactly as written first: a page slug may carry case
    // (`中芯国际1Q26业绩表现`) that slugify() would lowercase. Then try the
    // slugified form so titles/aliases written with spaces resolve too.
    if (resolveBareSlug(target, index.retained)) return { resolved: true };
    const slugged = slugify(target);
    if (slugged !== target && resolveBareSlug(slugged, index.retained)) return { resolved: true };
    if (pendingTargets.has(target) || pendingTargets.has(slugged)) return { resolved: true };

    const repaired = repair(slugged);
    return repaired ? { resolved: true, replacement: repaired } : { resolved: false };
  };
}

/**
 * Rewrite every link in `body` according to `resolve`.
 *
 * Markdown the renderer does not treat as a link (code spans/fences, escaped
 * brackets, frontmatter) is left untouched by `rewriteWikilinks`.
 */
export function sanitizeWikilinks(body: string, resolve: WikilinkResolver): SanitizedBody {
  const repairs: WikilinkRepair[] = [];
  const next = rewriteWikilinks(body, (link) => {
    const verdict = resolve(link.target);
    if (!verdict.resolved) {
      repairs.push({ target: link.target, action: "delinked", line: link.line });
      return link.label ?? link.target;
    }
    if (verdict.replacement === undefined) return undefined;
    repairs.push({
      target: link.target, action: "resolved-prefix", resolved: verdict.replacement, line: link.line,
    });
    return `[[${verdict.replacement}|${link.label ?? link.target}]]`;
  });
  return { body: next, repairs };
}

/** Resolve once for a project and sanitize one body. */
export async function sanitizeProjectBody(root: string, body: string): Promise<SanitizedBody> {
  return sanitizeWikilinks(body, await createWikilinkResolver(root));
}
