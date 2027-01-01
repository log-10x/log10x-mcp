/**
 * Token matching between a log template and the pattern names it may carry.
 * Shared by log10x_resolve_batch and the tools that take a pattern argument.
 */

/** Split a snake_case identifier into its constituent tokens (length ≥ 2). */
export function tokenize(s: string): Set<string> {
  const parts = s.split(/[^A-Za-z0-9]+/).filter((t) => t.length >= 2).map((t) => t.toLowerCase());
  return new Set(parts);
}

/**
 * The candidate whose token set has the highest Jaccard similarity to `tokens`,
 * or null when none reaches `minSimilarity`. `tied` marks an equal best score.
 */
export function bestJaccardMatch<T>(
  tokens: Set<string>,
  candidates: Array<{ row: T; tokens: Set<string> }>,
  minSimilarity = 0.3,
): { row: T; similarity: number; tied: boolean } | null {
  let best: { row: T; similarity: number; tied: boolean } | null = null;
  for (const c of candidates) {
    const similarity = jaccard(tokens, c.tokens);
    if (similarity > (best?.similarity ?? 0)) best = { row: c.row, similarity, tied: false };
    else if (best && similarity === best.similarity) best.tied = true;
  }
  return best && best.similarity >= minSimilarity ? best : null;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersect = 0;
  for (const t of a) if (b.has(t)) intersect += 1;
  const union = a.size + b.size - intersect;
  return union === 0 ? 0 : intersect / union;
}

/**
 * Compute the `message_pattern` symbolMessage from a raw template body.
 *
 * Matches the Reporter pipeline convention used in
 * aggregated.csv's `message_pattern` column:
 *
 *   1. Strip `$(...)` format specs entirely (timestamps, typed formats)
 *   2. Drop the severity keyword if it leads the remaining text
 *   3. Drop tenant-value-style `word=value` variables → keep only the key
 *   4. Drop bare `$` placeholders entirely
 *   5. Replace non-alphanumeric runs with `_`
 *   6. Lowercase + collapse multiple underscores + trim `_` from the ends
 *
 * Example:
 *   in:  `$(yyyy-MM-dd'T'HH:mm:ss'Z') ERROR checkout-svc tenant=$ order=$ status=failed reason=payment_gateway_timeout`
 *   out: `checkout_svc_tenant_order_status_failed_reason_payment_gateway_timeout`
 *
 * This is a best-effort reverse of the Reporter's message_pattern synthesis
 * rule. It may drift on edge cases (nested format specs, unusual delimiters);
 * falls back to `undefined` on empty output so the caller can skip the match.
 */
export function canonicalizeToSymbolMessage(templateBody: string): string {
  // 1. Strip $(...) format specs
  let s = templateBody.replace(/\$\([^)]*\)/g, '');
  // 2. Trim + drop leading severity keyword
  s = s.trim().replace(/^(FATAL|ERROR|WARN(?:ING)?|INFO|DEBUG|TRACE|CRIT(?:ICAL)?)\b\s*/i, '');
  // 3. Collapse `word=$` patterns (drop the `=$` so we keep the key)
  s = s.replace(/([A-Za-z_][A-Za-z0-9_]*)=\$/g, '$1');
  // 4. Drop any remaining bare `$` placeholders
  s = s.replace(/\$/g, '');
  // 5. Replace non-alphanumerics with underscores
  s = s.replace(/[^A-Za-z0-9]+/g, '_');
  // 6. Lowercase + collapse underscores + trim
  s = s.toLowerCase().replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  return s;
}
