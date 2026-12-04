/** Conservative quote matching: tolerate trailing decimal zeroes only before explicit numeric units. */
const DECIMAL_WITH_UNIT = /(?<![\w.])([+-]?\d+)\.(\d+)(?=%|％|亿元|万元|元|吨|人|倍)/g;
/** Preserve all wording, signs, units and significant digits; never round numbers. */
function canonicalNumericFormat(text: string): string {
  return text.replace(DECIMAL_WITH_UNIT, (_match, integer: string, fraction: string) => {
    const significant = fraction.replace(/0+$/, "");
    return significant ? `${integer}.${significant}` : integer;
  });
}
/** An accepted model quote is always replaced by the original source slice. */
export function matchesConflictQuote(source: string, model: string): boolean {
  return source === model || canonicalNumericFormat(source) === canonicalNumericFormat(model);
}
