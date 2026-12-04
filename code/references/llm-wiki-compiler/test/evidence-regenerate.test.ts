/** Exercise real candidate persistence with excerpt inputs; only the LLM is replaced. */
import { beforeEach, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { useLintTempRoot } from "./fixtures/lint-temp-root.js";
import { regenerateCandidates } from "../src/compiler/regenerate.js";
import { evidenceHash } from "../src/compiler/evidence-ranges.js";
import { callClaude } from "../src/utils/llm.js";
vi.mock("../src/utils/llm.js", () => ({callClaude:vi.fn()}));
const env = useLintTempRoot("evidence-regenerate");
const source = "无关开头\n\n实际增长20%。\n\n无关结尾";
const evidenceRefs = [{source:"a.md",sourceHash:evidenceHash(source),ranges:[{start:3,end:3}]}];
const input = {slug:"topic",title:"主题",summary:"摘要",sources:["a.md"],evidenceRefs};
beforeEach(async () => {
  vi.mocked(callClaude).mockReset();
  await env.writeSource("a.md",source);
});
it("sends excerpts and retains their version and inferred citations in the candidate", async () => {
  vi.mocked(callClaude).mockResolvedValue(JSON.stringify({pageMarkdown:"可能改善。^[inferred: a.md:3]",factConflicts:[]}));
  const [result] = await regenerateCandidates(env.dir,[input]);
  const request = vi.mocked(callClaude).mock.calls[0][0];
  expect(request.system).toContain("3 | 实际增长20%");
  expect(request.system).not.toContain("无关开头");
  const record = JSON.parse(await readFile(path.join(env.dir,".llmwiki/candidates",result.id+".json"),"utf8"));
  expect(record.body).toContain("inferred: a.md:3");
  expect(record.body).toContain(evidenceHash(source));
  expect(record.sourceStates["a.md"].hash).toBe(evidenceHash(source));
});
it("rewrites an unseen-line citation with feedback instead of accepting it", async () => {
  vi.mocked(callClaude)
    .mockResolvedValueOnce(JSON.stringify({pageMarkdown:"错误引用。^[a.md:1]",factConflicts:[]}))
    .mockResolvedValueOnce(JSON.stringify({pageMarkdown:"正确引用。^[a.md:3]",factConflicts:[]}));
  const results = await regenerateCandidates(env.dir,[input]);
  expect(results).toHaveLength(1);
  expect(callClaude).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(vi.mocked(callClaude).mock.calls[1][0].messages)).toContain("citation-invalid");
});
