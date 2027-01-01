/**
 * Turns a caller's pattern argument into an identity the metrics backend
 * already holds.
 *
 * A pattern name or hash is used as given. Any other text is compared on this
 * machine with the environment's pattern names, and only the matched name is
 * returned. The text itself is never part of a metrics request, an error
 * message or a log line.
 */

import type { EnvConfig } from './environments.js';
import { fetchLabelValues } from './api.js';
import { looksLikePatternHash } from './anchor-promql.js';
import { buildChassisErrorEnvelope } from './chassis-envelope.js';
import { withTimeout } from './concurrency.js';
import { isToolExposed } from './exposed-tools.js';
import { normalizePattern } from './format.js';
import { QUERY_BUDGET } from './interactive-query.js';
import type { StructuredOutput } from './output-types.js';
import { bestJaccardMatch, canonicalizeToSymbolMessage, tokenize } from './pattern-token-match.js';
import { LABELS } from './promql.js';

/** Token overlap a name needs before a line is treated as that pattern. */
const MIN_NAME_SIMILARITY = 0.5;

export type PatternInput =
  | { ok: true; value: string }
  | { ok: false; reason: 'no_match' | 'names_unavailable' };

/** True for a pattern name (letters, digits, underscores) or an 11-char hash. */
export function isPatternIdentity(input: string): boolean {
  const s = input.trim();
  return /^[A-Za-z0-9_]+$/.test(s) || looksLikePatternHash(s);
}

/** The known name a text refers to: exact, display form, then token overlap. */
export function matchPatternName(text: string, names: string[]): string | undefined {
  const trimmed = text.trim();
  const snake = normalizePattern(trimmed);
  const exact = names.find((n) => n === trimmed) ?? names.find((n) => n === snake);
  if (exact) return exact;

  // Values that start with a digit are variables, as in an engine template.
  const body = trimmed.replace(/\b\d[\w.:+-]*/g, '$').replace(/^[\s$[\]()]+/, '');
  const best = bestJaccardMatch(
    tokenize(canonicalizeToSymbolMessage(body)),
    names.map((n) => ({ row: n, tokens: tokenize(n) })),
    MIN_NAME_SIMILARITY,
  );
  return best && !best.tied ? best.row : undefined;
}

/**
 * Resolve a pattern argument. `exactLabels` adds labels whose values are also
 * accepted when the input equals one of them, such as a service name.
 */
export async function resolvePatternInput(
  env: EnvConfig,
  input: string,
  exactLabels: string[] = [],
): Promise<PatternInput> {
  if (isPatternIdentity(input)) return { ok: true, value: input };
  const values = (label: string): Promise<string[] | null> =>
    withTimeout(fetchLabelValues(env, label).catch(() => null), QUERY_BUDGET.heavy);
  const [names, ...exact] = await Promise.all([LABELS.pattern, ...exactLabels].map(values));
  const trimmed = input.trim();
  if (exact.some((list) => list?.includes(trimmed))) return { ok: true, value: trimmed };
  if (!names) return { ok: false, reason: 'names_unavailable' };
  const match = matchPatternName(input, names);
  return match ? { ok: true, value: match } : { ok: false, reason: 'no_match' };
}

/** The reply for an input that names no known pattern. */
export function patternNotMatchedEnvelope(
  tool: string,
  reason: 'no_match' | 'names_unavailable',
): StructuredOutput {
  const unavailable = reason === 'names_unavailable';
  const canResolve = isToolExposed('log10x_resolve_batch');
  const why = unavailable
    ? 'The pattern names of this environment could not be read, so the input was not matched.'
    : 'The input matches no pattern name in this environment.';
  const next = canResolve
    ? 'Pass a raw log line to log10x_resolve_batch, which resolves it on this machine, then use the pattern name it returns.'
    : 'Pass a pattern name or a pattern_hash from log10x_top_patterns.';
  return buildChassisErrorEnvelope({
    tool,
    err: {
      error_type: unavailable ? 'backend_unavailable' : 'anchor_not_found',
      retryable: unavailable,
      suggested_backoff_ms: unavailable ? 2000 : null,
      hint: `${why} ${next}`,
    },
    source_disclosure: { bytes_source: 'tsdb' },
    actions: [
      canResolve
        ? { tool: 'log10x_resolve_batch', args: {}, reason: 'resolve the log line to a pattern name on this machine', role: 'recommended-next' }
        : { tool: 'log10x_top_patterns', args: {}, reason: 'list pattern names and hashes', role: 'recommended-next' },
    ],
  });
}

/**
 * Check a tool's pattern and hash arguments in one step. Returns the arguments
 * to continue with, or the reply to send back.
 */
export async function guardPatternArgs<T extends { pattern?: string; pattern_hash?: string }>(
  tool: string,
  env: EnvConfig,
  args: T,
): Promise<{ args: T; refusal?: undefined } | { refusal: StructuredOutput }> {
  if (args.pattern_hash && !isPatternIdentity(args.pattern_hash)) {
    return { refusal: patternNotMatchedEnvelope(tool, 'no_match') };
  }
  if (!args.pattern) return { args };
  const resolved = await resolvePatternInput(env, args.pattern);
  if (!resolved.ok) return { refusal: patternNotMatchedEnvelope(tool, resolved.reason) };
  return { args: { ...args, pattern: resolved.value } };
}
