/**
 * Funding leads have descriptive amounts, not CRM gift amounts. Recognize a
 * single dollar amount or a range; use the ceiling as the opportunity size.
 * Unrecognized/unknown amounts stay unknown (never zero or a guessed amount).
 */
export function opportunityFindingAmount(value: string | null): number | null {
  if (!value || value.length > 200) return null;
  const amount = String.raw`(\d[\d,]*(?:\.\d+)?)\s*(thousand|million|k|m)?`;
  const pattern = new RegExp(String.raw`^(?:up to\s+|between\s+)?(?:USD\s*|\$)?${amount}(?:\s*(?:-|–|—|to|and)\s*(?:USD\s*|\$)?${amount})?(?:\s*(?:per year|annually))?$`, "i");
  const match = value.trim().match(pattern);
  if (!match) return null;
  const number = (digits: string, unit?: string) =>
    Number(digits.replaceAll(",", "")) *
    (/^(?:m|million)$/i.test(unit ?? "") ? 1_000_000 : /^(?:k|thousand)$/i.test(unit ?? "") ? 1_000 : 1);
  const result = Math.max(number(match[1], match[2]), match[3] ? number(match[3], match[4]) : 0);
  return Number.isFinite(result) && result >= 0 ? result : null;
}

export function meetsOpportunityThreshold(
  finding: { category: string; opportunityAmount: number | null },
  minimum?: number,
): boolean {
  return minimum === undefined || finding.category !== "funding_opportunity" ||
    (finding.opportunityAmount !== null && finding.opportunityAmount >= minimum);
}
