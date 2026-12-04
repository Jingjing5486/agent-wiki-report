/** Evidence selection must preserve source identity across merge, reuse and sparse citation checks. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindEvidence, evidenceHash, mergeEvidence, parseEvidenceRanges } from "../src/compiler/evidence-ranges.js";
import { buildEvidenceContext } from "../src/compiler/evidence-context.js";
import { conflictSourceInputs, parsePageWithConflicts } from "../src/compiler/page-conflicts.js";
import { pageCitationIssues } from "../src/compiler/page-write-validation.js";
import { buildExtractionPrompt, parseConceptExtraction } from "../src/compiler/prompts.js";
import { snapshotExtraction, reusableExtraction } from "../src/compiler/extraction-snapshot.js";
import { canonicalizeConcepts, withConceptMergePlan } from "../src/compiler/concept-merge-plan.js";
import { mergeExtractions } from "../src/compiler/extraction-merge.js";

const content = "# 财务\n\n增长20%。\n\n不相关信息。\n\n增长10%。\n\n尾部无关内容。";
const refs = [{source: "a.md", sourceHash: evidenceHash(content), ranges: [{start: 3, end: 3}, {start: 7, end: 7}]}];
const concept = { concept: "财务", summary: "摘要", is_new: false, evidenceRefs: refs };
afterEach(() => vi.unstubAllEnvs());
function context() { return buildEvidenceContext("财务", [{file: "a.md", content}], refs); }

describe("evidence source context", () => {
  it("numbers extraction input and binds parsed ranges to the source snapshot", () => {
    expect(buildExtractionPrompt("正文\n第二行", "")).toContain("1 | 正文\n2 | 第二行");
    const extracted = parseConceptExtraction(JSON.stringify({concepts:[{concept:"财务",summary:"摘要",is_new:true,evidence_ranges:[{start:3,end:3}]}]}));
    expect(bindEvidence(extracted,"a.md",content)?.[0].evidenceRefs).toEqual([{...refs[0],ranges:[{start:3,end:3}]}]);
  });
  it("retains original coordinates while excluding unrelated paragraphs", () => {
    const input = context();
    expect(input).toContain("3 | 增长20%");
    expect(input).toContain("7 | 增长10%");
    expect(input).not.toContain("不相关信息");
    const sources = conflictSourceInputs(input, "");
    expect(pageCitationIssues("对比。^[inferred: a.md:3, a.md:7]", sources)).toEqual([]);
    expect(pageCitationIssues("跨越省略部分。^[a.md:3-7]", sources)).not.toEqual([]);
    expect(pageCitationIssues("只引用文件。^[a.md]", sources)).not.toEqual([]);
    expect(pageCitationIssues("来源：^[a.md:5]", sources)).not.toEqual([]);
  });
  it("verifies conflict quotes against sparse original lines", () => {
    const raw = JSON.stringify({pageMarkdown: "冲突", factConflicts: [{subject:"公司",metric:"增速",period:"2025",reason:"差异",evidence:[
      {source:"a.md",lineStart:3,lineEnd:3,quote:"增长20%。"},
      {source:"a.md",lineStart:7,lineEnd:7,quote:"增长10%。"},
    ]}]});
    expect(parsePageWithConflicts(raw, conflictSourceInputs(context(), "")).factConflicts).toHaveLength(1);
    expect(() => parsePageWithConflicts(raw.replace('"lineStart":7','"lineStart":5'), conflictSourceInputs(context(), ""))).toThrow();
  });
  it("unions overlapping references but preserves gaps and source versions", () => {
    const merged = mergeEvidence(refs, [{...refs[0],ranges:[{start:2,end:3}]}]);
    expect(merged[0].ranges).toEqual([{start:2,end:3},{start:7,end:7}]);
    expect(mergeEvidence(refs, [{...refs[0],ranges:[]}])[0].ranges).toEqual([]);
    expect(mergeEvidence(refs, [{...refs[0],source:"b.md"}])).toHaveLength(2);
  });
  it("replaces invalid model coordinates with a full-source fallback", () => {
    expect(parseEvidenceRanges([{start:3,end:2}])).toEqual([]);
    const bound = bindEvidence([{...concept,evidenceRefs:[{...refs[0],ranges:[{start:99,end:100}]}]}],"a.md",content)!;
    expect(bound[0].evidenceRefs[0].ranges).toEqual([]);
    expect(buildEvidenceContext("财务",[{file:"a.md",content}],bound[0].evidenceRefs)).toContain("不相关信息");
  });
  it("rejects stale source coordinates on rewrite and falls back to updated content", () => {
    const updated = "新插入行\n" + content;
    const input = buildEvidenceContext("财务",[{file:"a.md",content:updated}],refs);
    expect(input).toContain("4 | 增长20%");
    expect(input).toContain("不相关信息");
  });
  it("persists references in snapshots and invalidates changed or legacy snapshots", () => {
    const state = {hash:evidenceHash(content),concepts:["财务"],compiledAt:"now",extraction:snapshotExtraction(content,[concept])};
    expect(reusableExtraction(state,content)?.[0].evidenceRefs).toEqual(refs);
    expect(reusableExtraction(state,content+"changed")).toBeUndefined();
    state.extraction = snapshotExtraction(content,[{concept:"财务",summary:"旧",is_new:false}]);
    expect(reusableExtraction(state,content)).toBeUndefined();
  });
  it("preserves both contributing sources through concept merging", () => {
    const results = ["a.md","b.md"].map(sourceFile => ({sourceFile,sourcePath:sourceFile,sourceContent:content,
      concepts:[{...concept,evidenceRefs:[{...refs[0],source:sourceFile}]}]}));
    const merged = mergeExtractions(results,new Set());
    expect(merged[0].concept.evidenceRefs).toHaveLength(2);
    expect(merged[0].combinedContent).toContain("--- SOURCE: b.md ---");
    expect(merged[0].combinedContent).not.toContain("不相关信息");
  });
  it("retains evidence when aliases from the same file converge", () => {
    const plan = JSON.stringify([{canonical:"财务",canonicalSlug:"财务",sources:["a.md"],aliases:[{title:"业绩",sources:["a.md"]}]}]);
    const concepts = [{...concept,evidenceRefs:[{...refs[0],ranges:[{start:3,end:3}]}]},
      {...concept,concept:"业绩",evidenceRefs:[{...refs[0],ranges:[{start:7,end:7}]}]}];
    const result = withConceptMergePlan(plan, () => canonicalizeConcepts("a.md",concepts));
    expect(result).toHaveLength(1);
    expect(result[0].evidenceRefs?.[0].ranges).toEqual(refs[0].ranges);
  });
  it("does not resurrect a removed source from old references", () => {
    const input = buildEvidenceContext("财务",[{file:"b.md",content}], [...refs,{...refs[0],source:"b.md"}]);
    expect(input).toContain("--- SOURCE: b.md ---");
    expect(input).not.toContain("--- SOURCE: a.md ---");
  });
  it("does not silently drop selected evidence to satisfy a small budget", () => {
    vi.stubEnv("LLMWIKI_PROMPT_BUDGET_CHARS", "10");
    expect(() => context()).toThrow("No evidence was silently discarded");
  });
  it("expands a table row to headers, caption and adjacent footnote", () => {
    const text = "开头\n\n表1：单位亿元\n\n|年度|收入|\n|---|---|\n|2025|20|\n\n注：预测值。\n\n无关尾部";
    const input = buildEvidenceContext("表格",[{file:"t.md",content:text}],[{source:"t.md",sourceHash:evidenceHash(text),ranges:[{start:7,end:7}]}]);
    expect(input).toContain("3 | 表1：单位亿元");
    expect(input).toContain("5 | |年度|收入|");
    expect(input).toContain("9 | 注：预测值。");
    expect(input).not.toContain("无关尾部");
  });
});
