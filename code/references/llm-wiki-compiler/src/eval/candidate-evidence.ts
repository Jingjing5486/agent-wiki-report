/**
 * Extract pending prose against a per-run snapshot of current source text.
 * Missing and changed generation evidence stays visible and is never judged as
 * fresh. Uses the existing citation parser and source confinement boundary.
 *
 * The evidence reader has ONE body, {@link currentEvidenceReaderFrom}, over the
 * source resolver's reads. `currentEvidenceReader` hands it the local disk's.
 */
import { createHash } from "node:crypto";
import { parseFrontmatter, extractClaimCitations, splitProseParagraphs } from "../utils/markdown.js";
import { diskSourceFileReads, resolveSourceFileFrom, type SourceFileReads } from "./source-path.js";
import type { SourceSpan } from "../utils/types.js";
import type { CandidateAssessment, CandidateEvidence, CandidateReference } from "./candidate-types.js";

/** SHA-256 fingerprint of the UTF-8 text actually consumed. */
export function evaluationHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Read each cited source once, so hash comparison and judged lines agree. */
export function currentEvidenceReader(root: string) {
  return currentEvidenceReaderFrom(diskSourceFileReads(root));
}

/**
 * {@link currentEvidenceReader} over {@link SourceFileReads}: THE ONE BODY. One
 * promise is kept per cited file NAME AS WRITTEN, an unavailable answer
 * included, so two names for one file are read twice.
 */
export function currentEvidenceReaderFrom(reads: SourceFileReads) {
  const sources = new Map<string, Promise<string | null>>();
  return (file: string): Promise<string | null> => {
    if (!sources.has(file)) sources.set(file, readEvidence(reads, file));
    return sources.get(file)!;
  };
}

/** Missing, unreadable, and rejected paths are all unavailable evidence. */
async function readEvidence(reads: SourceFileReads, file: string): Promise<string | null> {
  const resolved = await resolveSourceFileFrom(reads.locations, file);
  if (!resolved) return null;
  try { return await reads.readText(resolved); }
  catch { return null; }
}

/** Describe source identity before deciding whether its range is judgeable. */
function evidenceStatus(sourceHash: string | undefined, generationHash: string | undefined): CandidateEvidence["status"] {
  if (!sourceHash) return "unavailable";
  if (!generationHash) return "unrecorded";
  return sourceHash === generationHash ? "matches-generation" : "changed";
}

/** Validate a range before slicing: truncation would hide out-of-bounds evidence. */
function rangeIsValid(start: number, end: number, count: number): boolean {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start && end <= count;
}

/** Materialize only usable excerpts from the captured source, never another read. */
function excerptReason(evidence: CandidateEvidence, text: string): string | undefined {
  if (evidence.status === "changed") return "Source changed since candidate generation; regenerate or review the new evidence.";
  const { lineStart: start, lineEnd: end } = evidence;
  if (start === undefined || end === undefined) return "Citation has no usable line range.";
  const lines = text.split("\n");
  if (!rangeIsValid(start, end, lines.length)) return "Citation line range is outside the current source.";
  evidence.spanText = lines.slice(start - 1, end).join("\n");
  return evidence.spanText.trim() ? undefined : "Cited excerpt is empty.";
}

/** Bind a parsed span to its current and generation-time source fingerprints. */
async function inspectSpan(
  hashes: Record<string, string>, span: SourceSpan, read: ReturnType<typeof currentEvidenceReader>,
): Promise<{ evidence: CandidateEvidence; reason?: string }> {
  const text = await read(span.file);
  const generationHash = Object.hasOwn(hashes, span.file) ? hashes[span.file] : undefined;
  const sourceHash = text === null ? undefined : evaluationHash(text);
  const status = evidenceStatus(sourceHash, generationHash);
  const evidence: CandidateEvidence = { file: span.file, sourceHash, generationHash, status,
    lineStart: span.lines?.start, lineEnd: span.lines?.end };
  if (text === null) return { evidence, reason: "Source is missing, unreadable, or outside sources/." };
  return { evidence, reason: excerptReason(evidence, text) };
}

/** A table/list source note is metadata, not a claim. */
function isSourceNote(text: string): boolean {
  return /^(来源|资料来源|Source)\s*[:：]/iu.test(text.trim());
}

/** A short "如下：" lead-in belongs to the following list/table, not a claim. */
function isLeadInOnly(text: string): boolean {
  const trimmed = text.trim();
  return /[：:][\s\u200b]*$/u.test(trimmed) && trimmed.length <= 80 && !/[。！？]/u.test(trimmed);
}

/** True when the text carries an actual statement worth judging. */
function isSubstantive(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text) && !isSourceNote(text) && !isLeadInOnly(text);
}

/** Inspect all spans of one citation marker; any broken span blocks the claim. */
async function inspectSpans(
  hashes: Record<string, string>, spans: SourceSpan[], read: ReturnType<typeof currentEvidenceReader>,
): Promise<{ evidence: CandidateEvidence[]; reason?: string }> {
  const evidence: CandidateEvidence[] = [];
  let reason: string | undefined;
  for (const span of spans) {
    const inspected = await inspectSpan(hashes, span, read);
    evidence.push(inspected.evidence);
    reason ??= inspected.reason;
  }
  return { evidence, reason: reason ?? (evidence.length ? undefined : "Citation marker has no usable span.") };
}

/**
 * Extract every prose claim group, retaining unjudgeable cases in the report.
 *
 * One citation marker (`^[a.md:1-2, b.md:3-4]`) is one claim: the text before
 * the marker and every span inside it are judged together. Multiple markers in
 * a paragraph are separate claims. Source notes and table/list lead-ins are
 * skipped because they are not claims.
 */
export async function candidateAssessments(
  snapshot: { body: string; hashes: Record<string, string> }, reference: CandidateReference, read: ReturnType<typeof currentEvidenceReader>,
): Promise<{ assessments: CandidateAssessment[]; prose: number; cited: number }> {
  const { meta, body } = parseFrontmatter(snapshot.body);
  if (Array.isArray(meta.factConflicts) && meta.factConflicts.length > 0) {
    // A conflict is a content-review state, not "no prose". Keep one explicit
    // assessment so the page remains visible in the review queue and is never
    // silently scored or reported as prose-less.
    return { assessments: [{
      candidate: reference, paragraph: 0,
      claimText: "（页面存在未解决的事实冲突，未进行引用判定）",
      id: evaluationHash(JSON.stringify([reference, "conflict", meta.factConflicts])),
      status: "conflict", kind: "conflict",
      reason: "Unresolved fact conflict; not scored. Review and resolve or explicitly accept it.",
    }], prose: 0, cited: 0 };
  }
  const paragraphs = splitProseParagraphs(body);
  const assessments: CandidateAssessment[] = [];
  let cited = 0;
  for (const [index, paragraph] of paragraphs.entries()) {
    const groups: Array<{ claimText: string; spans: SourceSpan[]; inferred: boolean }> = [];
    const marker = /\^\[[^\]]+\]/gu;
    let cursor = 0;
    for (let match = marker.exec(paragraph); match; match = marker.exec(paragraph)) {
      const before = paragraph.slice(cursor, match.index).replace(/\^\[[^\]]+\]/gu, "").trim();
      const citations = extractClaimCitations(match[0]);
      const spans = citations.flatMap((citation) => citation.spans);
      const inferred = citations.some((citation) => citation.inferred === true);
      if (!before) {
        // A marker immediately after another marker belongs to the same claim.
        const previous = groups.at(-1);
        if (previous) { previous.spans.push(...spans); previous.inferred ||= inferred; }
      } else if (!isSourceNote(before) && !isLeadInOnly(before)) {
        groups.push({ claimText: before, spans, inferred });
      }
      cursor = match.index + match[0].length;
    }
    if (groups.length) cited++;
    const base = { candidate: reference, paragraph: index + 1 };
    if (!groups.length) {
      if (!isSubstantive(paragraph)) continue;
      assessments.push({ ...base, claimText: paragraph.replace(/\^\[[^\]]+\]/gu, "").trim(),
        id: evaluationHash(JSON.stringify([reference, index])), status: "unjudgeable",
        kind: "uncited", reason: "Prose has no usable citation." });
      continue;
    }
    const trailing = paragraph.slice(cursor).replace(/\^\[[^\]]+\]/gu, "").trim();
    if (isSubstantive(trailing)) {
      assessments.push({ ...base, claimText: trailing,
        id: evaluationHash(JSON.stringify([reference, index, "trailing", trailing])),
        status: "unjudgeable", kind: "uncited", reason: "Prose after the last citation has no citation." });
    }
    for (const [claimIndex, group] of groups.entries()) {
      const inspected = await inspectSpans(snapshot.hashes, group.spans, read);
      const kind = inspected.reason
        ? (inspected.evidence.some((item) => item.status === "changed") ? "changed" : "broken")
        : (group.inferred ? "inferred" : "cited");
      assessments.push({ ...base, claimText: group.claimText, evidence: inspected.evidence[0],
        spans: inspected.evidence, status: inspected.reason ? "unjudgeable" : "eligible",
        kind, reason: inspected.reason,
        id: evaluationHash(JSON.stringify([reference, index, claimIndex, group.claimText, inspected.evidence])) });
    }
  }
  return { assessments, prose: paragraphs.length, cited };
}
