/**
 * Relative times and filter expressions in the forms the Retriever parses.
 */

/** Filter language summary used in the tool descriptions. */
export const RETRIEVER_FILTER_SYNTAX =
  'Name event fields directly, e.g. `customer_id == "acme-corp"` or `startsWith(http_code, "5")`. ' +
  'Operators: `!`, `&&`, `||`, `==`, `!=`, `<`, `<=`, `>`, `>=`. ' +
  'Functions: `startsWith`, `endsWith`, `includes`, `match`, `concat`, `drop`.';

/**
 * Express a relative offset in the units the Retriever parses: s, m, h and d.
 * Weeks become days. Months and years have no fixed length and are refused;
 * the Retriever would read `M` as minutes.
 */
export function toRetrieverOffset(amount: string, unit: string): { amount: string; unit: 's' | 'm' | 'h' | 'd' } {
  switch (unit) {
    case 's':
    case 'm':
    case 'h':
    case 'd':
      return { amount, unit };
    case 'w':
      return { amount: String(parseInt(amount, 10) * 7), unit: 'd' };
    default:
      throw new Error(
        `Unsupported time unit "${unit}" in "${amount}${unit}". Use s, m (minutes), h, d or w; for months or years give days, e.g. now-30d or now-365d.`,
      );
  }
}

/**
 * Build `<field> == "<value>"`, or return undefined when the slot name is not
 * a field name the filter language can hold (e.g. it contains `-` or `.`).
 */
export function buildFieldEqualsFilter(slotName: string, value: string): string | undefined {
  const field = filterFieldName(slotName);
  return field === undefined ? undefined : `${field} == ${JSON.stringify(value)}`;
}

/** The slot's field name without its ` (inferred)` label, or undefined when it cannot be used in a filter. */
export function filterFieldName(slotName: string): string | undefined {
  const field = slotName.replace(/\s*\(inferred\)$/i, '');
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(field) ? field : undefined;
}
