/**
 * Deterministic scope guards for automatic semantic merges of financial reports.
 *
 * Embedding similarity proposes possible identity matches. These guards keep
 * separately meaningful reporting periods and concept kinds from collapsing
 * into one page. They are deliberately opt-in through --semantic-finance.
 */

export interface SemanticRuleTopic {
  title: string;
  summary: string;
}

export interface SemanticRuleRejection {
  code: "financial-period-mismatch" | "actual-versus-guidance" | "business-versus-metric";
  detail: string;
}

const financialTerms = /业绩|指引|收入|盈利|利润|毛利|现金流|资本开支|股息|回购|估值/;
const guidanceTerms = /指引|预测|预期|展望/;
const actualTerms = /业绩表现|业绩回顾|实际业绩|季度业绩/;
const businessTerms = /业务|分部|解决方案|产品线|平台/;
const metricTerms = /比率|比例|率|倍数|ratio|margin|multiple|bb-ratio/i;

/** Normalize the punctuation and common Traditional Chinese finance vocabulary. */
function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase()
    .replace(/業績/g, "业绩").replace(/現金流/g, "现金流")
    .replace(/資本開支/g, "资本开支").replace(/回購/g, "回购");
}

/** Return the explicit fiscal period in a title or summary when one is present. */
function reportingPeriod(text: string): string | undefined {
  const value = normalize(text);
  const compact = value.match(/([1-4])q(\d{2})(?!\d)/i);
  if (compact) return `20${compact[2]}q${compact[1]}`;
  const yearFirst = value.match(/(20\d{2})\s*q\s*([1-4])/i);
  if (yearFirst) return `${yearFirst[1]}q${yearFirst[2]}`;
  const quarter = value.match(/(20\d{2})\s*(?:年|q)?\s*(?:第)?([一二三四1-4])季度|(?:第)?([一二三四1-4])季度\s*(20\d{2})/);
  if (quarter) {
    const year = quarter[1] ?? quarter[4];
    const number = quarter[2] ?? quarter[3];
    const quarters: Record<string, string> = { 一: "1", 二: "2", 三: "3", 四: "4" };
    return year + "q" + (quarters[number] ?? number);
  }
  const annual = value.match(/(20\d{2})\s*(?:财年|年度|全年|fy)/i);
  return annual?.[1];
}

/** Identify an incompatible financial-period or actual-versus-guidance pair. */
function financialRejection(left: SemanticRuleTopic, right: SemanticRuleTopic): SemanticRuleRejection | undefined {
  const leftText = normalize(left.title + " " + left.summary.slice(0, 80));
  const rightText = normalize(right.title + " " + right.summary.slice(0, 80));
  if (!financialTerms.test(leftText) || !financialTerms.test(rightText)) return undefined;
  const leftPeriod = reportingPeriod(leftText);
  const rightPeriod = reportingPeriod(rightText);
  if (leftPeriod && rightPeriod && leftPeriod !== rightPeriod) {
    return { code: "financial-period-mismatch", detail: `${leftPeriod} and ${rightPeriod}` };
  }
  if ((guidanceTerms.test(leftText) && actualTerms.test(rightText)) ||
      (guidanceTerms.test(rightText) && actualTerms.test(leftText))) {
    return { code: "actual-versus-guidance", detail: "one title is guidance and the other reports actual results" };
  }
  return undefined;
}

/** Keep a business topic and a measurement of that business as separate pages. */
function kindRejection(left: SemanticRuleTopic, right: SemanticRuleTopic): SemanticRuleRejection | undefined {
  const leftBusiness = businessTerms.test(normalize(left.title));
  const rightBusiness = businessTerms.test(normalize(right.title));
  const leftMetric = metricTerms.test(left.title);
  const rightMetric = metricTerms.test(right.title);
  if ((leftBusiness && rightMetric) || (rightBusiness && leftMetric)) {
    return { code: "business-versus-metric", detail: "a business topic and an operating metric have different page scope" };
  }
  return undefined;
}

/** Return the first finance-profile rule that prevents the proposed merge. */
export function rejectFinancialSemanticMerge(
  left: SemanticRuleTopic,
  right: SemanticRuleTopic,
): SemanticRuleRejection | undefined {
  return financialRejection(left, right) ?? kindRejection(left, right);
}
