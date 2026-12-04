/** One citation marker is one claim: all spans in that marker are judged together. */
import { describe, expect, it } from "vitest";
import { candidateAssessments, evaluationHash } from "../src/eval/candidate-evidence.js";

const ref = { id: "c1", target: "concepts/topic", generatedAt: "2026-01-01T00:00:00Z", revision: "r1", contentHash: "h1" };
const a = "a1\na2\na3\na4\na5\na6";
const b = "b1\nb2\nb3\nb4\nb5\nb6";
const read = async (file: string) => file === "a.md" ? a : file === "b.md" ? b : null;
const hashes = { "a.md": evaluationHash(a), "b.md": evaluationHash(b) };

describe("claim groups", () => {
  it("keeps all spans of one marker in one assessment", async () => {
    const body = "句子A。^[a.md:1-2, b.md:3-4] 句子B。^[a.md:5-6]";
    const { assessments } = await candidateAssessments({ body, hashes }, ref, read);
    expect(assessments).toHaveLength(2);
    expect(assessments[0].claimText).toBe("句子A。");
    expect(assessments[0].spans?.map((span) => `${span.file}:${span.lineStart}-${span.lineEnd}`))
      .toEqual(["a.md:1-2", "b.md:3-4"]);
    expect(assessments[1].claimText).toBe("句子B。");
    expect(assessments[1].spans).toHaveLength(1);
  });

  it("marks an inferred marker on its own claim only", async () => {
    const body = "直接。^[a.md:1] 推断。^[inferred: a.md:2, b.md:3]";
    const { assessments } = await candidateAssessments({ body, hashes }, ref, read);
    expect(assessments.map((item) => item.kind)).toEqual(["cited", "inferred"]);
    expect(assessments[1].spans).toHaveLength(2);
  });

  it("skips source notes and lead-ins but keeps real claims", async () => {
    const body = "来源：a.md:1\n\n后续世代规划如下：\n\n真实句子。^[a.md:1]";
    const { assessments } = await candidateAssessments({ body, hashes }, ref, read);
    expect(assessments).toHaveLength(1);
    expect(assessments[0].claimText).toBe("真实句子。");
  });

  it("represents a conflict page as an explicit conflict, not as no prose", async () => {
    const body = [
      "---",
      "title: Conflicted",
      "factConflicts:",
      "  - subject: Company",
      "    metric: Share",
      "    period: 2023",
      "    reason: same value with different granularity",
      "    evidence: []",
      "---",
      "Some prose.",
    ].join("\n");
    const { assessments } = await candidateAssessments({ body, hashes }, ref, read);
    expect(assessments).toHaveLength(1);
    expect(assessments[0].status).toBe("conflict");
    expect(assessments[0].kind).toBe("conflict");
    expect(assessments[0].reason).toContain("Unresolved fact conflict");
  });

  it("marks a claim unjudgeable when any span is broken", async () => {
    const body = "句子。^[a.md:1-2, missing.md:1-2]";
    const { assessments } = await candidateAssessments({ body, hashes }, ref, read);
    expect(assessments).toHaveLength(1);
    expect(assessments[0].status).toBe("unjudgeable");
    expect(assessments[0].kind).toBe("broken");
  });
});
