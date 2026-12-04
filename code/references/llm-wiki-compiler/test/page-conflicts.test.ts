/** Evidence validation must fail closed before a conflicted draft can publish. */
import { describe, expect, it } from "vitest";
import { conflictSourceInputs, parsePageWithConflicts } from "../src/compiler/page-conflicts.js";

const report = {
  relatedConcepts: [],
  pageMarkdown: "来源 A 称增长20%，来源 B 称增长10%，差异待核实。",
  factConflicts: [{ subject: "公司", metric: "收入增速", period: "2025",
    reason: "相同口径数值不同", evidence: [
      { source: "a.md", lineStart: 1, lineEnd: 1, quote: "增长20%" }, { source: "b.md", lineStart: 1, lineEnd: 1, quote: "增长10%" },
    ] }],
};
describe("joint page and conflict output", () => {
  it("retains conflicting claims with verifiable source excerpts", () => {
    const inputs = conflictSourceInputs("--- SOURCE: a.md ---\n\n1 | 增长20%\n--- SOURCE: b.md ---\n\n1 | 增长10%", "");
    expect(parsePageWithConflicts(JSON.stringify(report), inputs)).toMatchObject(report);
  });
  it("blocks mismatched or missing evidence rather than creating a review candidate", () => {
    expect(() => parsePageWithConflicts(JSON.stringify(report), new Map([["a.md", "增长30%"]]))).toThrow();
  });
  it("rejects an out-of-range line and preserves numeric formatting", () => {
    expect(() => parsePageWithConflicts(JSON.stringify(report), new Map([["a.md", "增长20.1%"], ["b.md", "增长10%"]]))).toThrow();
    const invalid = structuredClone(report);
    invalid.factConflicts[0].evidence[0].lineEnd = 9;
    expect(() => parsePageWithConflicts(JSON.stringify(invalid), new Map([["a.md", "增长20%"], ["b.md", "增长10%"]]))).toThrow();
  });
  it("rejects missing audit output instead of treating it as no conflicts", () => {
    expect(() => parsePageWithConflicts('{"pageMarkdown":"body"}', new Map())).toThrow();
    expect(() => parsePageWithConflicts("plain markdown", new Map())).toThrow();
  });
  it("accepts an explicitly empty conflict report", () => {
    expect(parsePageWithConflicts('{"pageMarkdown":"body","factConflicts":[]}', new Map()).factConflicts).toEqual([]);
  });
  it("downgrades a self-declared rounding non-conflict to comparisonNotes", () => {
    const falseConflict = {
      pageMarkdown: "正文。",
      factConflicts: [{
        subject: "公司", metric: "净利润", period: "2024A",
        reason: "两处为四舍五入差异，不构成实质冲突",
        evidence: [{ source: "a.md", lineStart: 1, lineEnd: 1, quote: "不匹配也没关系" },
          { source: "b.md", lineStart: 1, lineEnd: 1, quote: "同样不匹配" }],
      }],
    };
    const result = parsePageWithConflicts(JSON.stringify(falseConflict), new Map([["a.md", "x"], ["b.md", "y"]]));
    expect(result.factConflicts).toEqual([]);
    expect(result.comparisonNotes).toHaveLength(1);
    expect(result.comparisonNotes[0].classification).toBe("rounding");
  });
});
