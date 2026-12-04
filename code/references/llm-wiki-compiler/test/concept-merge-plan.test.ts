/** Exercise semantic identity across source ownership, rendering, and subsequent compiles. */
import { expect, it, vi } from "vitest";
import { withConceptMergePlan, canonicalizeConcepts, pageMergeAliases } from "../src/compiler/concept-merge-plan.js";
import { activePromptModifiers } from "../src/compiler/prompt-modifiers.js";
import { mergeExtractions } from "../src/compiler/extraction-merge.js";
import { rejectFinancialSemanticMerge } from "../src/compiler/semantic-merge-rules.js";

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { compileAndReport } from "../src/compiler/index.js";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { readState } from "../src/utils/state.js";
import { parseFrontmatter } from "../src/utils/markdown.js";
import { useReconciliationProject } from "./fixtures/reconciliation-project.js";

const ctx = useReconciliationProject({ dirSuffix: "semantic-merge", sourceContent: "First source." });
const group = { canonical: "美团年度业绩", canonicalSlug: "美团年度业绩",
  aliases: [{ title: "年度财报", sources: ["b.md"] }], sources: ["a.md", "b.md"] };
const concept = (concept: string) => ({ concept, summary: concept, is_new: true });
const data = (file: string, names: string[]) => ({ sourceFile: file, sourcePath: file, sourceContent: file,
  concepts: canonicalizeConcepts(file, names.map(concept)) });

it("uses one stable identity and keeps both sources and the scoped alias", () => {
  withConceptMergePlan(JSON.stringify([group]), () => {
    const merged = mergeExtractions([data("a.md", [group.canonical]), data("b.md", ["年度财报", group.canonical])], new Set());
    expect(merged).toHaveLength(1);
    expect(merged[0].sourceFiles).toEqual(["a.md", "b.md"]);
    expect(pageMergeAliases(merged[0].slug, merged[0].sourceFiles)).toEqual(["年度财报"]);
    expect(data("other.md", ["年度财报"]).concepts[0].concept).toBe("年度财报");
    expect(activePromptModifiers().conceptMerge).toBeTruthy();
  });
  expect(activePromptModifiers().conceptMerge).toBeUndefined();
});
it("rejects ambiguous and chained identities", () => {
  expect(() => withConceptMergePlan(JSON.stringify([group, group]), () => {})).toThrow();
  expect(() => withConceptMergePlan(JSON.stringify([{ ...group, aliases: [{ title: group.canonical, sources: ["a"] }] }]), () => {})).toThrow();
});

it("pulls back financial periods, guidance, and metric scope from BGE proposals", () => {
  const reject = (left: string, right: string) => rejectFinancialSemanticMerge(
    { title: left, summary: left }, { title: right, summary: right },
  )?.code;
  expect(reject("中芯国际1Q26业绩表现", "中芯国际2Q26业绩指引")).toBe("financial-period-mismatch");
  expect(reject("华虹半导体1Q26业绩指引", "华虹半导体4Q25业绩表现")).toBe("financial-period-mismatch");
  expect(reject("腾讯2025Q4业绩", "腾讯2026年第一季度业绩")).toBe("financial-period-mismatch");
  expect(reject("半导体解决方案（SEMI）业务", "订单收入比（BB-ratio）")).toBe("business-versus-metric");
  expect(reject("美团2024年度业绩", "美团2024年度财务业绩")).toBeUndefined();
});

it("writes the BGE proposal but sends the finance-pulled-back concepts to page generation", async () => {
  await writeFile(path.join(ctx.dir, "sources/b.md"), "Second source.");
  vi.spyOn(AnthropicProvider.prototype, "toolCall").mockImplementation(async (system, _messages, tools) => {
    if (tools[0].name === "write_page") return pageResult("有来源支持的页面。", system);
    const title = system.endsWith("First source.") ? "中芯国际1Q26业绩表现" : "中芯国际2Q26业绩指引";
    return JSON.stringify({ concepts: [concept(title)] });
  });
  vi.spyOn(AnthropicProvider.prototype, "embedBatch").mockImplementation(async texts => texts.map(() => [1, 0]));

  const result = await compileAndReport(ctx.dir, { semanticMerge: 0.83, semanticFinance: true, embeddings: false });
  expect(result.pages).toHaveLength(2);

  const plan = JSON.parse(await readFile(path.join(ctx.dir, ".llmwiki/semantic-merge-plan.json"), "utf8"));
  const report = JSON.parse(await readFile(path.join(ctx.dir, ".llmwiki/semantic-merge-report.json"), "utf8"));
  expect(plan).toEqual([]);
  expect(report).toMatchObject({ schemaVersion: 2, inputConcepts: 2, candidateGroups: [], outputConcepts: 2 });
  expect(report.rejectedPairs[0].code).toBe("financial-period-mismatch");
  expect(report.pairEvaluations).toEqual([expect.objectContaining({
    passesThreshold: true, passesRules: false, connected: false,
    rule: expect.objectContaining({code: "financial-period-mismatch"}),
  })]);
});

it("applies the plan through compile, records both owners, then skips an unchanged rerun", async () => {
  await writeFile(path.join(ctx.dir, "sources/b.md"), "Second source.");
  const extraction = vi.spyOn(AnthropicProvider.prototype, "toolCall").mockImplementation(async (system, _messages, tools) =>
    tools[0].name === "write_page"
      ? pageResult("Annual results.", system)
      : JSON.stringify({ concepts: [concept(system.endsWith("Second source.") ? "年度财报" : group.canonical)] }));
  const options = { conceptMergePlan: JSON.stringify([group]), embeddings: false };
  const result = await compileAndReport(ctx.dir, options);
  expect(result.errors).toEqual([]);
  expect(result.pages).toEqual([group.canonicalSlug]);
  const state = await readState(ctx.dir);
  expect(state.sources["b.md"].concepts).toEqual([group.canonicalSlug]);
  const body = await readFile(path.join(ctx.dir, "wiki/concepts", group.canonicalSlug + ".md"), "utf8");
  expect(parseFrontmatter(body).meta).toMatchObject({ aliases: ["年度财报"], sources: ["b.md", "sample.md"] });
  await compileAndReport(ctx.dir, options);
  expect(extraction.mock.calls.filter(([, , tools]) => tools[0].name === "extract_concepts")).toHaveLength(2);
});

it("automatically groups policy concepts before rendering and reuses vectors on a changed source", async () => {
  await writeFile(path.join(ctx.dir, "sources/b.md"), "Second source.");
  vi.spyOn(AnthropicProvider.prototype, "toolCall").mockImplementation(async (system, _messages, tools) =>
    tools[0].name === "write_page"
      ? pageResult("员工提交申请。", system)
      : JSON.stringify({ concepts: [concept(system.endsWith("First source.") ? "休假申请" : "请假申请")] }));
  const embed = vi.spyOn(AnthropicProvider.prototype, "embedBatch").mockImplementation(async texts => texts.map(() => [1,0]));
  const options = {semanticMerge:0.83, embeddings:false};
  const first = await compileAndReport(ctx.dir,options);
  expect(first.errors).toEqual([]);
  expect(first.pages).toHaveLength(1);
  expect(embed.mock.calls.flatMap(([texts]) => texts)).toHaveLength(2);
  const readPage = async () => parseFrontmatter(await readFile(path.join(ctx.dir,"wiki/concepts",first.pages[0]+".md"),"utf8")).meta;
  expect((await readPage()).sources).toEqual(["b.md","sample.md"]);
  await writeFile(path.join(ctx.dir,"sources/b.md"),"Second source updated.");
  expect((await compileAndReport(ctx.dir,options)).errors).toEqual([]);
  expect(embed.mock.calls.flatMap(([texts]) => texts)).toHaveLength(2);
  expect((await readPage()).sources).toEqual(["b.md","sample.md"]);
  extractionForNewSource();
  await writeFile(path.join(ctx.dir, "sources/c.md"), "Third source.");
  const update = await compileAndReport(ctx.dir, options);
  expect(update.pages).toEqual(first.pages);
  expect((await readPage()).sources).toEqual(["c.md","b.md","sample.md"]);
  expect(embed.mock.calls.flatMap(([texts]) => texts)).toContain("员工请假流程\n员工请假流程");

  function extractionForNewSource() {
    vi.spyOn(AnthropicProvider.prototype, "toolCall").mockImplementation(async (system, _messages, tools) => {
      if (tools[0].name === "write_page") return pageResult("员工提交申请。", system);
      const title = system.endsWith("Third source.") ? "员工请假流程" : system.endsWith("First source.") ? "休假申请" : "请假申请";
      return JSON.stringify({concepts:[concept(title)]});
    });
  }

});

function pageResult(pageMarkdown: string, system: string): string {
  const source = system.match(/--- SOURCE: ([^\n]+?\.md) ---/u)?.[1] ?? "sample.md";
  const citation = `^[${source}:1]`;
  const cited = /[。！？]$/u.test(pageMarkdown)
    ? pageMarkdown.replace(/([。！？])$/u, `${citation}$1`)
    : `${pageMarkdown}${citation}`;
  return JSON.stringify({ pageMarkdown: cited, relatedConcepts: [], factConflicts: [] });
}
