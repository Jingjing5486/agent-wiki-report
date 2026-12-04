/** v13 contract: every prose sentence cites, and links stay inside relatedConcepts. */
import { describe, expect, it } from "vitest";
import { pageCitationIssues, pageRelatedIssues, pageWriteIssues } from "../src/compiler/page-write-validation.js";

const sources = new Map([
  ["a.md", "第一行\n第二行\n第三行"],
]);

describe("sentence-level citations", () => {
  it("rejects a paragraph that cites only its final sentence", () => {
    const issues = pageCitationIssues("第一句。第二句。 ^[a.md:1]", sources);
    expect(issues.some((issue) => issue.code === "uncited" && issue.actual === "第一句。")).toBe(true);
  });

  it("accepts one citation per sentence", () => {
    expect(pageCitationIssues("第一句。^[a.md:1] 第二句。^[a.md:2]", sources)).toEqual([]);
  });

  it("keeps punctuation inside a report title but still checks the next sentence", () => {
    const cited = "本页依据《中芯国际：指引超预期；上调目标价》整理。^[a.md:1]";
    expect(pageCitationIssues(cited, sources)).toEqual([]);
    expect(pageCitationIssues(cited + "未引用的另一句。", sources))
      .toEqual([expect.objectContaining({ code: "uncited", actual: "未引用的另一句。" })]);
  });

  it("rejects a citation whose range is outside the source", () => {
    const issues = pageCitationIssues("一句。^[a.md:9]", sources);
    expect(issues.map((issue) => issue.code)).toContain("citation-invalid");
  });

  it("accepts an inferred sentence with a premise citation", () => {
    expect(pageCitationIssues("由此推断。^[inferred: a.md:1-2]", sources)).toEqual([]);
  });
});

describe("related concepts and body links", () => {
  const options = {
    allowedSlugs: new Set(["a", "b"]),
    targetSlug: "t",
    relatedConcepts: [{ slug: "a" }],
  };

  it("accepts a selected related concept and its body link", () => {
    expect(pageRelatedIssues("参见 [[a|A]]。", options)).toEqual([]);
  });

  it("rejects a body link that was not selected", () => {
    const issues = pageRelatedIssues("参见 [[b|B]]。", options);
    expect(issues.map((issue) => issue.code)).toContain("link-unlisted");
  });

  it("rejects a selection outside the offered list", () => {
    const issues = pageRelatedIssues("正文。", { ...options, relatedConcepts: [{ slug: "c" }] });
    expect(issues.map((issue) => issue.code)).toContain("related-invalid");
  });

  it("rejects a self link and a self selection", () => {
    expect(pageRelatedIssues("自链接 [[t|T]]。", options).map((issue) => issue.code)).toContain("link-self");
    expect(pageRelatedIssues("正文。", { ...options, relatedConcepts: [{ slug: "t" }] }).map((issue) => issue.code))
      .toContain("related-self");
  });

  it("combines citation and related checks", () => {
    const issues = pageWriteIssues("无引用，参见 [[c|C]]。", sources, options);
    expect(issues.map((issue) => issue.code).sort()).toEqual(["link-unlisted", "uncited"]);
  });
});
