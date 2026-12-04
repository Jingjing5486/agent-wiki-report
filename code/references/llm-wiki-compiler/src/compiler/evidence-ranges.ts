/** Evidence coordinates shared by extraction, merging and source-context assembly.
 * Empty ranges explicitly select the complete source after invalid/missing model output.
 * File identities and hashes are supplied by code, never trusted from model output.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { ConceptEvidenceRef, ExtractedConcept } from "../utils/types.js";
import * as output from "../utils/output.js";

const rangeSchema = z.object({ start: z.number().int().positive(), end: z.number().int().positive() }).strict()
  .refine(r => r.end >= r.start);
export const evidenceRefSchema = z.object({ source: z.string(), sourceHash: z.string(), ranges: z.array(rangeSchema) }).strict();
/** Preserve invalid selection as an explicit full-source fallback. */
export function parseEvidenceRanges(raw: unknown): ConceptEvidenceRef["ranges"] {
  const result = z.array(rangeSchema).safeParse(raw);
  return result.success ? result.data : [];
}
/** Source-version key uses the same UTF-8 snapshot as extraction state. */
export function evidenceHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}
/** Sort and union overlapping/adjacent ranges without filling omitted gaps. */
export function unionRanges(ranges: ConceptEvidenceRef["ranges"]): ConceptEvidenceRef["ranges"] {
  const result: ConceptEvidenceRef["ranges"] = [];
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    const last = result.at(-1);
    if (last && range.start <= last.end + 1) last.end = Math.max(last.end, range.end);
    else result.push({ ...range });
  }
  return result;
}
/** Bind each single-source extraction before canonicalization can merge concepts. */
export function bindEvidence(concepts: ExtractedConcept[] | undefined, source: string, content: string) {
  const sourceHash = evidenceHash(content);
  const length = content.split("\n").length;
  return concepts?.map(concept => {
    let ranges = concept.evidenceRefs?.[0]?.ranges ?? [];
    if (!ranges.length || ranges.some(r => r.end > length)) {
      output.status("!", output.warn(`${source}: ${concept.concept}: missing/invalid evidence ranges; using full source`));
      ranges = [];
    }
    return { ...concept, evidenceRefs: [{ source, sourceHash, ranges: unionRanges(ranges) }] };
  });
}
/** Full-source fallback dominates partial selections for the same source version. */
export function mergeEvidence(left: ConceptEvidenceRef[] = [], right: ConceptEvidenceRef[] = []): ConceptEvidenceRef[] {
  const merged = new Map<string, ConceptEvidenceRef>();
  for (const ref of [...left, ...right]) {
    const key = JSON.stringify([ref.source, ref.sourceHash]);
    const old = merged.get(key);
    const ranges = old && (!old.ranges.length || !ref.ranges.length) ? [] : unionRanges([...(old?.ranges ?? []), ...ref.ranges]);
    merged.set(key, { ...ref, ranges });
  }
  return [...merged.values()];
}
