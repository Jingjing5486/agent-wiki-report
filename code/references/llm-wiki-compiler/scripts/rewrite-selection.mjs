/** Pure publication decision shared by the batch rewriter and routing regression tests. */
export function rewritePublicationDecision({ candidate, meta, reference, producedId, row, judgeUnavailable, semanticHeld }) {
  if (candidate.id !== producedId || reference.id !== producedId) return "not-generated-this-run";
  if (meta.factConflicts !== undefined && !Array.isArray(meta.factConflicts)) return "invalid-conflict-metadata";
  if (meta.factConflicts?.length || candidate.contradicted) return "conflicts-require-human-review";
  if (judgeUnavailable) return "full-judge-unavailable";
  if (semanticHeld.has(candidate.id)) return "full-evaluation-not-supported";
  if (!row || row.uncited !== 0 || row.broken !== 0 || row.changed !== 0 || !Number.isSafeInteger(row.paragraphs) || row.paragraphs <= 0) return "evidence-check-failed";
  return null;
}
