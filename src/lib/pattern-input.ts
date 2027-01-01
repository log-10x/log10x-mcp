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
import { QUERY_BUDGET } from './interactive-query.js';
import type { StructuredOutput } from './output-types.js';
import { LABELS } from './promql.js';

/** Backends whose label listing is cut to a recent window or a fixed count. */
const LIMITED_LISTING = new Set([
  'datadog', 'log10x_demo', 'cloudwatch_metrics', 'elastic_metrics', 'opensearch_metrics',
]);

const MAX_CANDIDATES = 10;

/**
 * `lookup` also accepts part of a name when one name holds it. `exact` is for
 * tools whose answer leads to a change: the whole name only.
 */
export type MatchMode = 'exact' | 'lookup';

export type PatternMiss =
  | { ok: false; reason: 'no_match'; limited: boolean }
  | { ok: false; reason: 'names_unavailable' }
  | { ok: false; reason: 'ambiguous'; candidates: string[] };

/** `othersPossible`: part of a name matched, and the list of names was not complete. */
export interface PatternMatch {
  name: string;
  othersPossible: boolean;
}

/** `matched` is set when the value differs from the input. */
export type PatternInput = { ok: true; value: string; matched?: PatternMatch } | PatternMiss;

/**
 * True for the shapes the engine writes: a name (symbol words joined by
 * underscores, or `template_` and 16 hex digits), or an 11-character base64url
 * hash.
 */
export function isPatternIdentity(input: string): boolean {
  const s = input.trim();
  return /^[A-Za-z0-9_]+$/.test(s) || looksLikePatternHash(s);
}

/** A pattern identity, or a service name of at most 100 characters. */
export function isPatternOrServiceName(input: string): boolean {
  return isPatternIdentity(input) || /^[A-Za-z0-9._/-]{1,100}$/.test(input.trim());
}

const displayForm = (s: string): string => s.trim().replace(/[\s_]+/g, '_');

/** The known names a text refers to: exact, display form, then part of a name. */
export function matchPatternNames(text: string, names: string[], mode: MatchMode): string[] {
  const trimmed = text.trim();
  if (names.includes(trimmed)) return [trimmed];
  const form = displayForm(trimmed);
  const same = names.filter((n) => displayForm(n) === form);
  if (same.length > 0 || mode === 'exact') return same;
  const words = form.replace(/^_|_$/g, '');
  if (!words) return [];
  // Whole words only, so "connect to" is not found inside "disconnect_to".
  return names.filter((n) => `_${displayForm(n)}_`.includes(`_${words}_`));
}

/** Resolve text that is not an identity against the environment's names. */
export async function resolvePatternInput(
  env: EnvConfig,
  input: string,
  mode: MatchMode,
): Promise<PatternInput> {
  if (isPatternIdentity(input)) return { ok: true, value: input };
  const names = await withTimeout(
    fetchLabelValues(env, LABELS.pattern).catch(() => null),
    QUERY_BUDGET.heavy,
  );
  if (!names) return { ok: false, reason: 'names_unavailable' };
  const found = [...new Set(matchPatternNames(input, names, mode))];
  if (found.length > 1) return { ok: false, reason: 'ambiguous', candidates: found.sort() };
  const limited = LIMITED_LISTING.has(env.metricsBackend.kind);
  if (found.length === 0) return { ok: false, reason: 'no_match', limited };
  const name = found[0];
  if (name === input) return { ok: true, value: input };
  const othersPossible = limited && displayForm(name) !== displayForm(input);
  return { ok: true, value: name, matched: { name, othersPossible } };
}

/** The reply for an input that does not name one known pattern. */
export function patternNotMatchedEnvelope(tool: string, miss: PatternMiss): StructuredOutput {
  if (miss.reason === 'ambiguous') {
    const shown = miss.candidates.slice(0, MAX_CANDIDATES);
    const more = miss.candidates.length - shown.length;
    return buildChassisErrorEnvelope({
      tool,
      err: {
        error_type: 'anchor_not_found',
        retryable: false,
        suggested_backoff_ms: null,
        hint: `The input fits ${miss.candidates.length} pattern names. Pass one of them: ${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}.`,
      },
      contextPayload: { candidate_patterns: shown, candidate_count: miss.candidates.length },
      source_disclosure: { bytes_source: 'tsdb' },
    });
  }
  const unavailable = miss.reason === 'names_unavailable';
  const canResolve = isToolExposed('log10x_resolve_batch');
  const why = unavailable
    ? 'The pattern names of this environment could not be read, so the input was not matched.'
    : 'The input matches no pattern name in this environment.';
  const limited = miss.reason === 'no_match' && miss.limited
    ? ' The list of names covers only recent patterns: for another one, pass the exact pattern name or hash.'
    : '';
  const next = canResolve
    ? 'Pass a raw log line to log10x_resolve_batch, which resolves it on this machine, then use the pattern name it returns.'
    : 'Pass a pattern name or a pattern_hash from log10x_top_patterns.';
  return buildChassisErrorEnvelope({
    tool,
    err: {
      error_type: unavailable ? 'backend_unavailable' : 'anchor_not_found',
      retryable: unavailable,
      suggested_backoff_ms: unavailable ? 2000 : null,
      hint: `${why}${limited} ${next}`,
    },
    source_disclosure: { bytes_source: 'tsdb' },
    actions: [
      canResolve
        ? { tool: 'log10x_resolve_batch', args: {}, reason: 'resolve the log line to a pattern name on this machine', role: 'recommended-next' }
        : { tool: 'log10x_top_patterns', args: {}, reason: 'list pattern names and hashes', role: 'recommended-next' },
    ],
  });
}

/** Say in the reply which pattern name was used for the caller's text. */
export function withMatchNote<R extends string | StructuredOutput>(reply: R, matched: PatternMatch): R {
  const note = `Matched to pattern ${matched.name}.` + (matched.othersPossible
    ? ' The list of names covers only recent patterns, so another pattern may also contain this text.'
    : '');
  if (typeof reply === 'string') return `${note}\n\n${reply}` as R;
  const envelope = reply as StructuredOutput;
  const data: Record<string, unknown> = { ...(envelope.data as Record<string, unknown>), matched_pattern: matched.name };
  if (typeof data.human_summary === 'string') data.human_summary = `${note} ${data.human_summary}`;
  for (const field of ['must_render_verbatim', 'markdown']) {
    if (typeof data[field] === 'string') data[field] = `${note}\n\n${data[field]}`;
  }
  return { ...envelope, data } as R;
}

/**
 * Check a tool's pattern and hash arguments in one step. Returns the arguments
 * to continue with, or the miss. A valid hash wins over text that is not an
 * identity; that text is dropped.
 */
export async function guardPatternArgs<T extends { pattern?: string; pattern_hash?: string }>(
  env: EnvConfig,
  args: T,
  mode: MatchMode,
): Promise<{ args: T; matched?: PatternMatch; miss?: undefined } | { miss: PatternMiss }> {
  if (args.pattern_hash) {
    if (!isPatternIdentity(args.pattern_hash)) return { miss: { ok: false, reason: 'no_match', limited: false } };
    if (args.pattern && !isPatternIdentity(args.pattern)) return { args: { ...args, pattern: undefined } };
  }
  if (!args.pattern) return { args };
  const resolved = await resolvePatternInput(env, args.pattern, mode);
  if (!resolved.ok) return { miss: resolved };
  return { args: { ...args, pattern: resolved.value }, matched: resolved.matched };
}
