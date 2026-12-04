/** Structured validation feedback retained across bounded page-writing attempts. */
export interface PageWriteIssue {
  code: string;
  message: string;
  actual?: string;
  expected?: string;
}
export interface PageWriteAttempt { raw: string; issues: PageWriteIssue[] }
export interface PageWriteFailure { slug: string; attempts: PageWriteAttempt[] }
/** Validation failure carries exact corrective feedback, not just a generic retry. */
export class PageWriteValidationError extends Error {
  constructor(public readonly issues: PageWriteIssue[]) {
    super(issues.map(issue => issue.message).join("; "));
  }
}
/** Exhausted attempts are neither review candidates nor publishable pages. */
export class PageWriteExhaustedError extends Error {
  constructor(public readonly failure: PageWriteFailure) {
    super(`Page writing failed after ${failure.attempts.length} attempts: ${failure.slug}`);
  }
}
