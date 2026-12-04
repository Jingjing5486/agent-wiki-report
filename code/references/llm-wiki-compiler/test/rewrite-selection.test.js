/** Batch publication must not bypass human conflict triage or silently approve a stale draft. */
import { expect, it } from "vitest";
import { rewritePublicationDecision } from "../scripts/rewrite-selection.mjs";
const valid = () => ({ candidate: { id: "new", contradicted: false }, meta: {}, reference: { id: "new" },
  producedId: "new", row: { uncited: 0, broken: 0, changed: 0, paragraphs: 2 }, judgeUnavailable: false, semanticHeld: new Set() });
it("permits a current, conflict-free draft with passing checks", () => expect(rewritePublicationDecision(valid())).toBeNull());
it("holds conflicts even when every citation passes", () => {
  expect(rewritePublicationDecision({ ...valid(), meta: { factConflicts: [{ reason: "20 vs 10" }] } })).toBe("conflicts-require-human-review");
});
it("rejects an old candidate left behind after generation failure", () => {
  expect(rewritePublicationDecision({ ...valid(), producedId: "failed-new-id" })).toBe("not-generated-this-run");
});
it("holds unavailable and negative full judgements", () => {
  expect(rewritePublicationDecision({ ...valid(), judgeUnavailable: true })).toBe("full-judge-unavailable");
  expect(rewritePublicationDecision({ ...valid(), semanticHeld: new Set(["new"]) })).toBe("full-evaluation-not-supported");
});
it("holds uncited paragraphs and malformed conflict metadata", () => {
  expect(rewritePublicationDecision({ ...valid(), row: { uncited: 1 } })).toBe("evidence-check-failed");
  expect(rewritePublicationDecision({ ...valid(), meta: { factConflicts: {} } })).toBe("invalid-conflict-metadata");
});
