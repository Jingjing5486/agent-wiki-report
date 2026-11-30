/** Exercise semantic identity across source ownership, rendering, and subsequent compiles. */
import { expect, it, vi } from "vitest";
import { withConceptMergePlan, canonicalizeConcepts, pageMergeAliases } from "../src/compiler/concept-merge-plan.js";
import { activePromptModifiers } from "../src/compiler/prompt-modifiers.js";
import { mergeExtractions } from "../src/compiler/extraction-merge.js";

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

it("applies the plan through compile, records both owners, then skips an unchanged rerun", async () => {
  await writeFile(path.join(ctx.dir, "sources/b.md"), "Second source.");
  const extraction = vi.spyOn(AnthropicProvider.prototype, "toolCall").mockImplementation(async system =>
    JSON.stringify({ concepts: [concept(system.endsWith("Second source.") ? "年度财报" : group.canonical)] }));
  vi.spyOn(AnthropicProvider.prototype, "complete").mockResolvedValue("Annual results.");
  const options = { conceptMergePlan: JSON.stringify([group]), embeddings: false };
  const result = await compileAndReport(ctx.dir, options);
  expect(result.errors).toEqual([]);
  expect(result.pages).toEqual([group.canonicalSlug]);
  const state = await readState(ctx.dir);
  expect(state.sources["b.md"].concepts).toEqual([group.canonicalSlug]);
  const body = await readFile(path.join(ctx.dir, "wiki/concepts", group.canonicalSlug + ".md"), "utf8");
  expect(parseFrontmatter(body).meta).toMatchObject({ aliases: ["年度财报"], sources: ["b.md", "sample.md"] });
  await compileAndReport(ctx.dir, options);
  expect(extraction).toHaveBeenCalledTimes(2);
});
