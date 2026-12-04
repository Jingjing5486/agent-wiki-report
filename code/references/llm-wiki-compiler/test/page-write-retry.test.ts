/** End-to-end writer response validation: feedback, numeric tolerance, triage and exhaustion. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { callClaude } from "../src/utils/llm.js";
import { writePageWithFeedback } from "../src/compiler/page-write-retry.js";
import { matchesConflictQuote } from "../src/compiler/conflict-quote-match.js";
vi.mock("../src/utils/llm.js", () => ({ callClaude: vi.fn() }));
const input = () => ({ system: "中文写页规则", slug: "topic", title: "主题",
  sources: new Map([["a.md", "增长20.0%"], ["b.md", "增长10%"]]),
  sourceFiles: ["a.md", "b.md"], combinedContent: "", rebuild: false, recordFailure: vi.fn(),
});
const conflict = (quote = "增长20%") => ({ pageMarkdown: "双方数值不同，待人工审核。", factConflicts: [{
  subject: "公司", metric: "收入增速", period: "2025", reason: "相同口径数值不一致",
  evidence: [{ source: "a.md", lineStart: 1, lineEnd: 1, quote },
    { source: "b.md", lineStart: 1, lineEnd: 1, quote: "增长10%" }],
}] });
beforeEach(() => { vi.mocked(callClaude).mockReset(); });
describe("page writing feedback", () => {
  it("accepts equivalent numeric formatting but keeps the original quote and skips citation checks", async () => {
    vi.mocked(callClaude).mockResolvedValue(JSON.stringify(conflict()));
    const result = await writePageWithFeedback(input());
    expect(result.factConflicts[0].evidence[0].quote).toBe("增长20.0%");
    expect(callClaude).toHaveBeenCalledTimes(1);
  });
  it("feeds the exact uncited paragraph into the next request", async () => {
    vi.mocked(callClaude).mockResolvedValueOnce(JSON.stringify({ pageMarkdown: "据此推测需求增长。", factConflicts: [] }))
      .mockResolvedValueOnce(JSON.stringify({ pageMarkdown: "据此推测需求增长。 ^[inferred: a.md:1]", factConflicts: [] }));
    await writePageWithFeedback(input());
    const request = vi.mocked(callClaude).mock.calls[1][0];
    expect(request.messages[0].content).toContain("uncited");
    expect(request.messages[0].content).toContain("据此推测需求增长");
  });
  it("feeds both the incorrect and original quotations back for repair", async () => {
    vi.mocked(callClaude).mockResolvedValueOnce(JSON.stringify(conflict("增长30%")))
      .mockResolvedValueOnce(JSON.stringify(conflict()));
    await writePageWithFeedback(input());
    expect(vi.mocked(callClaude).mock.calls[1][0].messages[0].content).toContain("增长20.0%");
    expect(vi.mocked(callClaude).mock.calls[1][0].messages[0].content).toContain("增长30%");
  });
  it("downgrades a false rounding conflict and never traps the page", async () => {
    vi.mocked(callClaude).mockResolvedValue(JSON.stringify({
      pageMarkdown: "增长20%。 ^[a.md:1]",
      factConflicts: [{
        subject: "公司", metric: "收入增速", period: "2025",
        reason: "四舍五入差异，不构成实质冲突",
        evidence: [{ source: "a.md", lineStart: 1, lineEnd: 1, quote: "坏 quote" },
          { source: "b.md", lineStart: 1, lineEnd: 1, quote: "坏 quote" }],
      }],
    }));
    const result = await writePageWithFeedback(input());
    expect(result.factConflicts).toEqual([]);
    expect(result.comparisonNotes).toHaveLength(1);
    expect(callClaude).toHaveBeenCalledTimes(1);
  });

  it("returns a validated substantive conflict for human triage", async () => {
    vi.mocked(callClaude).mockResolvedValue(JSON.stringify(conflict()));
    const result = await writePageWithFeedback(input());
    expect(result.factConflicts).toHaveLength(1);
    expect(result.comparisonNotes).toEqual([]);
    expect(callClaude).toHaveBeenCalledTimes(1);
  });

  it("preserves all three failed drafts and does not emit an unchecked result", async () => {
    vi.mocked(callClaude).mockResolvedValue("bad JSON");
    const options = input();
    await expect(writePageWithFeedback(options)).rejects.toThrow("after 3 attempts");
    expect(options.recordFailure.mock.calls[0][0].attempts).toHaveLength(3);
  });
});
describe("limited numeric tolerance", () => {
  it.each([["20%", "20.0%"], ["收入20.00元", "收入20元"]])("accepts %s / %s", (a, b) => expect(matchesConflictQuote(a, b)).toBe(true));
  it.each([["20%", "20.1%"], ["20%", "-20%"], ["增长20%", "下降20%"], ["20%", "20个百分点"], ["v1.0", "v1"], ["2025.10", "2025.1"]])("rejects %s / %s", (a, b) => expect(matchesConflictQuote(a, b)).toBe(false));
});
