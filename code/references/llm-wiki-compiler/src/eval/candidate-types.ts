/**
 * Advisory pending-candidate report contract. Identity names the exact loaded
 * record and page body; evidence names current source bytes, not a retained
 * generation snapshot. A score exists only for a successfully judged pair.
 */
import type { CitationJudgement } from "./types.js";

export interface CandidateReference {
  id: string;
  target: string;
  generatedAt: string;
  revision: string;
  contentHash: string;
}

export interface CandidateEvidence {
  file: string;
  sourceHash?: string;
  generationHash?: string;
  status: "matches-generation" | "unrecorded" | "changed" | "unavailable";
  lineStart?: number;
  lineEnd?: number;
  spanText?: string;
}

export interface CandidateAssessment {
  id: string;
  candidate: CandidateReference;
  paragraph: number;
  claimText: string;
  /** First span, kept for display/backward compatibility; the full group is in `spans`. */
  evidence?: CandidateEvidence;
  /** Every span in this claim's citation marker, judged together. */
  spans?: CandidateEvidence[];
  status: "eligible" | "not-sampled" | "judged" | "unjudgeable" | "judge-error" | "conflict";
  reason?: string;
  /**
   * Structured classification of this prose observation, so callers do not have
   * to parse English reasons: a directly supported paragraph (`cited`), an
   * inference over its spans (`inferred`), a paragraph with no marker at all
   * (`uncited`), or a marker that could not be used (`broken` / `changed`).
   */
  kind?: "cited" | "inferred" | "uncited" | "broken" | "changed" | "conflict";
  judgement?: CitationJudgement;
}

export interface CandidateEvalReport {
  selection: "candidates";
  suite: "fast" | "full";
  timestamp: string;
  evidencePolicy: "current-sources";
  judgeUnavailable?: string;
  candidates: CandidateReference[];
  skippedCandidates: Array<{ id: string; reason: string }>;
  coverage: {
    proseParagraphs: number;
    citedParagraphs: number;
    eligibleClaims: number;
    selectedClaims: number;
    judgedClaims: number;
    /** Legacy aliases; equal to the claim counts after the claim-group change. */
    eligiblePairs: number;
    selectedPairs: number;
    judgedPairs: number;
    unjudgeable: number;
    judgeErrors: number;
  };
  meanScore: number | null;
  assessments: CandidateAssessment[];
}
