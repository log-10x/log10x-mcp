/**
 * Relative times and filter expressions in the forms the Retriever parses.
 */

/** Filter language summary used in the tool descriptions. */
export const RETRIEVER_FILTER_SYNTAX =
  'Name event fields directly, e.g. `customer_id == "acme-corp"` or `startsWith(http_code, "5")`. ' +
  'Operators: `!`, `&&`, `||`, `==`, `!=`, `<`, `<=`, `>`, `>=`. ' +
  'Functions: `startsWith`, `endsWith`, `includes`, `match`, `concat`, `drop`.';

type RetrieverUnit = 'ms' | 's' | 'm' | 'h' | 'd';

const UNIT_NAMES: Record<string, RetrieverUnit> = {
  ms: 'ms', milli: 'ms',
  s: 's', sec: 's',
  m: 'm', min: 'm',
  h: 'h', hour: 'h',
  d: 'd', day: 'd',
};

const UNIT_MS: Record<RetrieverUnit, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** The Retriever reads at most nine digits in an offset. */
const MAX_OFFSET = 999_999_999;

/**
 * Express a relative offset in the units the Retriever parses. Weeks become
 * days. Months and years have no fixed length and are refused, as is `M`,
 * which the Retriever would read as minutes.
 */
function toRetrieverOffset(amount: string, unit: string): { amount: number; unit: RetrieverUnit } {
  const name = unit.toLowerCase();
  const weeks = name === 'w';
  const known = unit === 'M' ? undefined : weeks ? 'd' : Object.hasOwn(UNIT_NAMES, name) ? UNIT_NAMES[name] : undefined;
  if (!known) {
    throw new Error(
      `Unsupported time unit "${unit}" in "${amount}${unit}". Use ms, s, m, h, d or w. ` +
        'Lower-case m is minutes; upper-case M is not accepted. For months or years give days, e.g. now-30d or now-365d.',
    );
  }
  const value = parseInt(amount, 10) * (weeks ? 7 : 1);
  if (value > MAX_OFFSET) throw new Error(`Time offset "${amount}${unit}" is too large. Use a larger unit.`);
  return { amount: value, unit: known };
}

/** A time relative to now: the expression the Retriever parses, and its signed offset. */
export interface RelativeTime {
  expression: string;
  offsetMs: number;
}

/**
 * Parse `now`, `now-1h`, `now()` and `now("-1h")`, the last two with or
 * without a `$=` prefix. Returns undefined for a time that is not relative and
 * throws for a relative time the Retriever cannot be given.
 */
export function parseRelativeTime(expr: string): RelativeTime | undefined {
  const text = expr.trim();
  if (!/^(?:\$=\s*)?now(?![A-Za-z0-9_])/.test(text)) return undefined;
  if (/^(?:now|(?:\$=\s*)?now\s*\(\s*\))$/.test(text)) return { expression: '$=now()', offsetMs: 0 };
  const m =
    text.match(/^now\s*([+-])\s*(\d+)\s*([A-Za-z]+)$/) ??
    text.match(/^(?:\$=\s*)?now\s*\(\s*(?:["']\s*)?([+-]?)\s*(\d+)\s*([A-Za-z]+)(?:\s*["'])?\s*\)$/);
  if (!m) throw new Error(`Cannot interpret time expression: ${text}. Use a form such as now-1h or now("-1h").`);
  const { amount, unit } = toRetrieverOffset(m[2], m[3]);
  return {
    expression: `$=now("${m[1]}${amount}${unit}")`,
    offsetMs: (m[1] === '-' ? -1 : 1) * amount * UNIT_MS[unit],
  };
}

const STRING_ESCAPES: Record<string, string> = { '"': '\\"', '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t' };

/**
 * Write a double-quoted string for a search or filter expression. Returns
 * undefined for a value with another control character or a lone surrogate,
 * which the Retriever's strings cannot hold.
 */
export function writeRetrieverString(value: string): string | undefined {
  const escaped = value.replace(/["\\\n\r\t]/g, (c) => STRING_ESCAPES[c]);
  return /[\p{Cc}\p{Cs}]/u.test(escaped) ? undefined : `"${escaped}"`;
}

/**
 * Build `<field> == "<value>"`, or return undefined when the slot name is not
 * an event field name or the value cannot be written as a string.
 */
export function buildFieldEqualsFilter(slotName: string, value: string): string | undefined {
  const field = filterFieldName(slotName);
  const quoted = writeRetrieverString(value);
  return field === undefined || quoted === undefined ? undefined : `${field} == ${quoted}`;
}

/** The slot's field name without its ` (inferred)` label, or undefined when it cannot be used in a filter. */
export function filterFieldName(slotName: string): string | undefined {
  const field = slotName.replace(/\s*\(inferred\)$/i, '');
  if (field === 'this' || field.startsWith('TenX')) return undefined;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(field) ? field : undefined;
}
