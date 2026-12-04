/** Build page context from version-bound evidence, preserving original source coordinates.
 * Selection expands to complete Markdown paragraphs/tables, with nearby table explanations.
 * Selected evidence is never silently clipped to meet a budget: oversize inputs fail explicitly.
 */
import type { ConceptEvidenceRef } from "../utils/types.js";
import { evidenceHash, evidenceRefSchema, unionRanges } from "./evidence-ranges.js";
import { buildBudgetedCombinedContent, resolvePromptBudgetChars, type SourceSlice } from "./prompt-budget.js";
import * as output from "../utils/output.js";

type Range = ConceptEvidenceRef["ranges"][number];
/** Extend into the complete nonblank Markdown block surrounding a selection. */
function paragraph(lines: string[], range: Range): Range {
  let { start, end } = range;
  while (start > 1 && lines[start - 2].trim() && !/^#{1,6} /.test(lines[start - 1])) start--;
  while (end < lines.length && lines[end].trim() && !/^#{1,6} /.test(lines[end])) end++;
  return { start, end };
}
/** Complete the immediately adjacent block on either side of a table. */
function adjacentBlock(lines: string[], position: number, direction: number): Range[] {
  while (position > 0 && position <= lines.length && !lines[position - 1].trim()) position += direction;
  if (position < 1 || position > lines.length) return [];
  return [paragraph(lines, { start: position, end: position })];
}
/** Include section titles as original text, not model-generated context. */
function precedingHeading(lines: string[], start: number): Range[] {
  for (let i = start - 2; i >= 0; i--) {
    if (/^#{1,6} /.test(lines[i])) return [{ start: i + 1, end: i + 1 }];
  }
  return [];
}
/** Keep tables intact with adjacent captions/footnotes. */
function expandBlock(lines: string[], range: Range): Range[] {
  const block = paragraph(lines, range);
  const expanded = [block, ...precedingHeading(lines, block.start)];
  if (lines.slice(block.start - 1, block.end).some(line => line.includes("|"))) {
    expanded.push(...adjacentBlock(lines, block.start - 1, -1), ...adjacentBlock(lines, block.end + 1, 1));
  }
  return expanded;
}
/** Expand selections then deduplicate overlapping context. */
function expandRanges(lines: string[], ranges: Range[]): Range[] {
  return unionRanges(ranges.flatMap(range => expandBlock(lines, range)));
}
/** Missing, stale or invalid references select the full source, never an empty contribution. */
function selectedRanges(slice: SourceSlice, refs: ConceptEvidenceRef[]): Range[] {
  const lines = slice.content.split("\n");
  const matches = refs.filter(ref => ref?.source === slice.file);
  const valid = matches.length && matches.every(ref => evidenceRefSchema.safeParse(ref).success &&
    ref.sourceHash === evidenceHash(slice.content) && ref.ranges.length && ref.ranges.every(r => r.end <= lines.length));
  if (!valid) {
    output.status("!", output.warn(`${slice.file}: missing/stale/invalid evidence; full-source fallback`));
    return [{ start: 1, end: lines.length }];
  }
  return expandRanges(lines, matches.flatMap(ref => ref.ranges));
}
/** Format snippets with original line numbers; omission markers are not source text. */
function formatEvidence(slice: SourceSlice, refs: ConceptEvidenceRef[]): string {
  const lines = slice.content.split("\n");
  const ranges = selectedRanges(slice, refs);
  const partial = ranges.length !== 1 || ranges[0].start !== 1 || ranges[0].end !== lines.length;
  const snippets = ranges.map(r => lines.slice(r.start - 1, r.end).map((line, i) => `${r.start + i} | ${line}`).join("\n"));
  return `--- SOURCE: ${slice.file} ---\n\n${partial ? "[SOURCE EXCERPTS: only supplied original lines may be cited]\n" : ""}${snippets.join("\n\n[omitted source lines]\n\n")}`;
}
/** Shared by normal compile and candidate regeneration; legacy inputs retain full-source behavior. */
export function buildEvidenceContext(concept: string, slices: SourceSlice[], refs?: ConceptEvidenceRef[]): string {
  const unique = [...new Map(slices.map(slice => [slice.file, slice])).values()];
  if (!Array.isArray(refs) || !refs.length) return buildBudgetedCombinedContent(concept, unique);
  const content = unique.map(slice => formatEvidence(slice, refs)).join("\n\n");
  if (content.length > resolvePromptBudgetChars()) {
    throw new Error(`Evidence context exceeds prompt budget for ${concept}; increase LLMWIKI_PROMPT_BUDGET_CHARS. No evidence was silently discarded.`);
  }
  return content;
}
