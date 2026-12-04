/** Verified conflicts must bypass citation lint, and exhausted writers must never emit candidates or live writes. */
import { beforeEach, expect, it, vi } from "vitest";
import { generateMergedPage } from "../src/compiler/review-pipeline.js";
import { renderMergedPageContent } from "../src/compiler/page-renderer.js";
import { PageWriteExhaustedError } from "../src/compiler/page-write-issues.js";
import { buildDefaultSchema } from "../src/schema/index.js";
import type { CompileAccess } from "../src/compiler/compile-access.js";
vi.mock("../src/compiler/page-renderer.js", () => ({ renderMergedPageContent: vi.fn() }));
const entry = { slug: "topic", concept: { concept: "主题", summary: "摘要", is_new: false }, sourceFiles: ["a.md"], combinedContent: "材料" };
const policy = { hold: [] as [], lowConfidenceThreshold: 0.5, treatMissingConfidenceAs: "low" as const };
beforeEach(() => { vi.mocked(renderMergedPageContent).mockReset(); });
it("forces verified conflicts into review with policy off and skips citation lint", async () => {
  vi.mocked(renderMergedPageContent).mockResolvedValue("---\ntitle: 主题\nfactConflicts:\n  - reason: 数值冲突\n---\n无引用正文");
  const emitCandidate = vi.fn().mockResolvedValue({ id: "pending-1" });
  const checkBrokenCitations = vi.fn();
  const discardCandidatesForSlug = vi.fn();
  const access = { emitCandidate, checkBrokenCitations, discardCandidatesForSlug } as unknown as CompileAccess;
  const result = await generateMergedPage(access, entry, buildDefaultSchema(), {}, {}, policy);
  expect(result.candidate?.id).toBe("pending-1");
  expect(result.liveWrite).toBeUndefined();
  expect(checkBrokenCitations).not.toHaveBeenCalled();
  expect(discardCandidatesForSlug).not.toHaveBeenCalled();
  expect(emitCandidate.mock.calls[0][0]).toMatchObject({ reviewMode: "forced", contradicted: true });
});
it("returns a page error on exhaustion without emitting or overwriting anything", async () => {
  vi.mocked(renderMergedPageContent).mockRejectedValue(new PageWriteExhaustedError({ slug: "topic", attempts: [] }));
  const emitCandidate = vi.fn();
  const access = { emitCandidate } as unknown as CompileAccess;
  const result = await generateMergedPage(access, entry, buildDefaultSchema(), {}, {}, policy);
  expect(result.error).toContain("Page writing failed");
  expect(result.liveWrite).toBeUndefined();
  expect(emitCandidate).not.toHaveBeenCalled();
});
