/** Exercise real rendering, failure storage, candidate emission and live-write routing with only the LLM stubbed. */
import { beforeEach, expect, it, vi } from "vitest";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { useLintTempRoot } from "./fixtures/lint-temp-root.js";
import { generateMergedPage } from "../src/compiler/review-pipeline.js";
import { diskCompileAccess } from "../src/compiler/compile-access.js";
import { buildDefaultSchema } from "../src/schema/index.js";
import { callClaude } from "../src/utils/llm.js";
vi.mock("../src/utils/llm.js", () => ({ callClaude: vi.fn() }));
const env = useLintTempRoot("page-write-chain");
const entry = { slug: "topic", concept: { concept: "主题", summary: "摘要", is_new: false }, sourceFiles: ["a.md", "b.md"],
  combinedContent: "--- SOURCE: a.md ---\n\n1 | 增长20.0%\n\n--- SOURCE: b.md ---\n\n1 | 增长10%" };
const policy = { hold: [] as [], lowConfidenceThreshold: 0.5, treatMissingConfidenceAs: "low" as const };
beforeEach(async () => {
  vi.mocked(callClaude).mockReset();
  await env.writeSource("a.md", "增长20.0%");
  await env.writeSource("b.md", "增长10%");
  await env.writeConcept("topic", "已有页面不得被失败草稿覆盖");
});
it("emits matched conflicts as pending candidates without publishing or requiring citations", async () => {
  vi.mocked(callClaude).mockResolvedValue(JSON.stringify({ pageMarkdown: "两份来源存在差异。", factConflicts: [{
    subject: "公司", metric: "增速", period: "2025", reason: "数值不同", evidence: [
      { source: "a.md", lineStart: 1, lineEnd: 1, quote: "增长20%" },
      { source: "b.md", lineStart: 1, lineEnd: 1, quote: "增长10%" },
    ],
  }] }));
  const result = await generateMergedPage(diskCompileAccess(env.dir), entry, buildDefaultSchema(), {}, {}, policy);
  expect(result.candidate).toBeDefined();
  expect(result.liveWrite).toBeUndefined();
  const candidate = JSON.parse(await readFile(path.join(env.dir, ".llmwiki/candidates", `${result.candidate!.id}.json`), "utf8"));
  expect(candidate.body).toContain("增长20.0%");
  expect(candidate.contradicted).toBe(true);
  expect(await readFile(path.join(env.dir, "wiki/concepts/topic.md"), "utf8")).toBe("已有页面不得被失败草稿覆盖");
});
it("stores all exhausted drafts outside the candidate queue and leaves the old page intact", async () => {
  vi.mocked(callClaude).mockResolvedValue(JSON.stringify({ pageMarkdown: "缺少引用的段落", factConflicts: [] }));
  const result = await generateMergedPage(diskCompileAccess(env.dir), entry, buildDefaultSchema(), {}, {}, policy);
  expect(result.error).toContain("after 3 attempts");
  expect(result.candidate).toBeUndefined();
  const directory = path.join(env.dir, ".llmwiki/write-failures");
  const files = await readdir(directory);
  const failure = JSON.parse(await readFile(path.join(directory, files[0]), "utf8"));
  expect(failure.attempts).toHaveLength(3);
  expect(failure.attempts[0].issues[0].code).toBe("uncited");
  expect(await readFile(path.join(env.dir, "wiki/concepts/topic.md"), "utf8")).toBe("已有页面不得被失败草稿覆盖");
});
