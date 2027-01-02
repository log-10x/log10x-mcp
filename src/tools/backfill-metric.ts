/**
 * log10x_backfill_metric: DEPRECATED, kept dark. Builds a TSDB metric from the
 * offloaded cohort in the customer's S3 overflow bucket. Not advertised: the live
 * routeState metric surface answers overflow-volume questions as a TSDB query.
 * Retained only for the narrow custom-dimension case.
 *
 * Reads the offloaded cohort for a pattern from the overflow bucket over a window,
 * aggregates it into a bucketed time series, and emits the result to the destination
 * TSDB with original timestamps preserved.
 *
 * Optionally wires forward emission via the live Reporter so the metric keeps
 * populating from current events. Coverage spans the window the offloaded bytes
 * were retained in S3, so the series reaches back as far as the bucket holds the
 * pattern, not further.
 *
 * Tier prerequisites: Retriever component required; Reporter required
 * only when emit_forward=true.
 */

import { z } from 'zod';
import type { EnvConfig } from '../lib/environments.js';
import {
  runRetrieverQuery,
  isRetrieverConfigured,
  parseTimeExpression,
  buildPatternSearch,
  type RetrieverQueryRequest,
} from '../lib/retriever-api.js';
import { aggregate, type AggregationType } from '../lib/aggregator.js';
import { emitSeries, type Destination } from '../lib/metric-emitters.js';
import { fmtCount, normalizePattern } from '../lib/format.js';
import { retrieverNotConfiguredMessage } from './retriever-query.js';
import { buildNotConfiguredEnvelope } from '../lib/not-configured.js';
import { getRetrieverState } from '../lib/retriever-state.js';
import { buildEnvelope, type StructuredOutput } from '../lib/output-types.js';
import { wrapBackendError } from '../lib/primitive-errors.js';
import { newChassisTelemetry, buildChassisErrorEnvelope } from '../lib/chassis-envelope.js';
import { RETRIEVER_FILTER_SYNTAX } from '../lib/retriever-expr.js';
import { requireWriteAccess } from '../lib/read-only-guard.js';
import { guardPatternArgs, patternNotMatchedEnvelope, withMatchNote } from '../lib/pattern-input.js';

export const backfillMetricSchema = {
  pattern: z
    .string()
    .describe('Pattern to backfill: the symbolMessage (pattern name) or its tenx_hash. Use log10x_resolve_batch first to resolve a raw log line.'),
  metric_name: z
    .string()
    .describe('Destination metric name. Follow the destination TSDB\'s naming convention (e.g., `log10x.payment_retry_by_tenant`).'),
  destination: z
    .enum(['datadog', 'prometheus', 'cloudwatch', 'elastic'])
    .describe('Destination TSDB. Datadog and Prometheus (via remote_write adapter) are wired in this build; CloudWatch/Elastic return a clear "not yet implemented" error.'),
  bucket_size: z
    .string()
    .default('5m')
    .describe('Time bucket size. `1m`, `5m`, `1h`, `1d` are typical.'),
  aggregation: z
    .enum(['count', 'sum_bytes', 'unique_values', 'rate_per_second'])
    .default('count')
    .describe('How to aggregate events within each bucket. `count` is the default and matches the "how many events happened" question.'),
  from: z
    .string()
    .describe('Start of the backfill window: ISO8601 (`2026-01-15T00:00:00Z`) or relative (`now-90d`; units `ms`, `s`, `m`, `h`, `d`, `w`).'),
  to: z
    .string()
    .default('now')
    .describe('End of the backfill window: ISO8601 or relative. Default `now`.'),
  group_by: z
    .array(z.string())
    .optional()
    .describe('Fields to group on: each unique combination becomes its own time series. Pass enriched-metric label names (`service`, `severity`, `tenant_id`, `http_code`, ...).'),
  filters: z
    .array(z.string())
    .optional()
    .describe(`Optional filter expressions over event payloads, passed through to the Retriever query. ${RETRIEVER_FILTER_SYNTAX}`),
  unique_field: z
    .string()
    .optional()
    .describe('For aggregation=unique_values: the field whose cardinality is counted per bucket (e.g., `tenant_id`).'),
  emit_forward: z
    .boolean()
    .default(false)
    .describe('When true, wire the live Reporter to continue emitting the same metric from current events going forward. Default false in this build: the forward-emission handoff path to the Reporter config file is not yet implemented. Set true only after installing the Reporter config update path.'),
  environment: z.string().optional().describe('Environment nickname: required if multi-env.'),
  view: z
    .literal('summary')
    .default('summary')
    .optional()
    .describe('summary returns the typed envelope (data.metric_name, data.events_retrieved, data.points_emitted, data.view_url, data.warnings, data.human_summary). data.human_summary carries the prose for chat rendering.'),
  dry_run: z
    .boolean()
    .default(false)
    .describe('When true, runs the Retriever fetch and aggregation but skips the emitSeries write. Returns the same envelope shape with dry_run=true and points_would_emit count so the caller can validate before committing the write. Use this to preview a backfill against a production TSDB endpoint without modifying it.'),
};

export async function executeBackfillMetric(
  args: {
    pattern: string;
    metric_name: string;
    destination: Destination;
    bucket_size?: string;
    aggregation?: AggregationType;
    from: string;
    to?: string;
    group_by?: string[];
    filters?: string[];
    unique_field?: string;
    emit_forward?: boolean;
    environment?: string;
    view?: 'summary';
    dry_run?: boolean;
  },
  env: EnvConfig
): Promise<string | StructuredOutput> {
  // Read-only mode guard — block the TSDB write when LOG10X_MCP_READ_ONLY is
  // set. dry_run=true still previews the aggregation without writing, so
  // skip the guard in that path.
  if (!args.dry_run) {
    requireWriteAccess(
      'writes backfilled metrics to the configured backend (log10x prom or customer Datadog)'
    );
  }
  // Demo-env write guard: backfill_metric emits to an external TSDB; that
  // write is irreversible. Block it on the public demo env so agents that
  // chain cost_options → backfill_metric don't accidentally write to a
  // production endpoint the user doesn't control.
  const DEMO_ENV_ID = '6aa99191-f827-4579-a96a-c0ebdfe73884';
  if (env.envId === DEMO_ENV_ID && !args.dry_run) {
    const chassisTelemetry = newChassisTelemetry();
    return buildChassisErrorEnvelope({
      tool: 'log10x_backfill_metric',
      err: {
        error_type: 'write_not_allowed',
        retryable: false,
        suggested_backoff_ms: null,
        hint: 'backfill_metric writes to an external TSDB and is not allowed on the read-only demo environment. Pass dry_run=true to preview the aggregation without writing, or sign in to your own environment first (call log10x_signin_start).',
      },
      telemetry: chassisTelemetry,
      source_disclosure: {},
      contextPayload: { env_id: env.envId, metric_name: args.metric_name, destination: args.destination },
    });
  }

  // Fix 83: resolve Retriever state for source_disclosure.
  const retrieverState = await getRetrieverState(null);
  if (!(await isRetrieverConfigured())) {
    const md = retrieverNotConfiguredMessage();
    // Typed not_configured (status + advise_retriever action) so an agent
    // branches on data.status, matching retriever_query and the framework.
    return buildNotConfiguredEnvelope({ tool: 'log10x_backfill_metric', kind: 'retriever', remediation: md });
  }
  const guarded = await guardPatternArgs(env, args, 'exact');
  if (guarded.miss) return patternNotMatchedEnvelope('log10x_backfill_metric', guarded.miss);
  if (guarded.matched) return withMatchNote(await executeBackfillMetric(guarded.args, env), guarded.matched);
  args = guarded.args;
  const sumOut: { data?: BackfillMetricSummary } = {};
  let innerMd: string;
  try {
    innerMd = await executeBackfillMetricInner(args, env, sumOut);
  } catch (innerErr) {
    // Structured network/backend error from the runRetrieverQuery try/catch.
    const tagged = innerErr as Error & { primitiveErr?: ReturnType<typeof wrapBackendError>; chassisError?: boolean };
    if (tagged.chassisError && tagged.primitiveErr) {
      const chassisTelemetry = newChassisTelemetry();
      return buildChassisErrorEnvelope({
        tool: 'log10x_backfill_metric',
        err: tagged.primitiveErr,
        telemetry: chassisTelemetry,
        source_disclosure: {},
        contextPayload: { pattern: args.pattern, metric_name: args.metric_name, destination: args.destination, from: args.from, to: args.to ?? 'now' },
      });
    }
    throw innerErr;
  }
  if (!sumOut.data) {
    // Zero-event early-return path: inner returned an explanation string
    // without populating sumOut.data. Emit a typed envelope with the prose
    // as human_summary so the agent can branch without parsing markdown.
    const headline = innerMd.split('\n').find((l) => l.trim().length > 0)?.slice(0, 200) ?? 'backfill_metric: no events retrieved';
    return buildEnvelope({
      tool: 'log10x_backfill_metric',
      view: 'summary',
      summary: { headline },
      data: {
        ok: false,
        precondition: 'no_events',
        human_summary: buildBackfillNoEventsHumanSummary(args),
        source_disclosure: { retriever_state_source: retrieverState.source },
      },
      warnings: ['backfill_metric: Retriever returned zero events matching this pattern + filter + window, nothing was emitted to the destination TSDB.'],
    });
  }
  const d = sumOut.data;
  return buildEnvelope({
    tool: 'log10x_backfill_metric',
    view: 'summary',
    summary: { headline: `Backfill ${d.metric_name} to ${d.destination}: ${d.events_retrieved} events → ${d.points_emitted} points (${d.series_count} series, ${d.bucket_seconds}s buckets), view at ${d.view_url ?? 'destination'}.` },
    data: { ...d, source_disclosure: { retriever_state_source: retrieverState.source } },
    warnings: d.warnings,
    actions: [
      { tool: 'log10x_pattern_trend', args: { pattern: d.pattern, timeRange: '30d' }, reason: 'verify the backfilled series; it now spans the offloaded history held in the bucket' },
      { tool: 'log10x_retriever_series', args: { pattern: d.pattern, from: d.window_from, to: d.window_to }, reason: 'sanity-check the backfilled buckets at finer granularity' },
    ],
  });
}

/**
 * Three-sentence plain-prose distillation of a successful backfill_metric
 * run. No markdown syntax, no dollar figures. Mirrors the canonical
 * buildHumanSummary pattern in src/tools/find-skew.ts:216.
 */
function buildBackfillHumanSummary(d: Omit<BackfillMetricSummary, 'human_summary'>): string {
  const first = `Backfilled metric ${d.metric_name} to ${d.destination} from pattern ${d.pattern} over ${d.window_from} to ${d.window_to}.`;
  const coverageClause =
    d.coverage_complete === false
      ? ` CAVEAT: the backfilled metric under-represents true volume (${
          typeof d.events_matched_total === 'number' && d.events_matched_total > d.events_retrieved
            ? `${d.events_matched_total} matched, ${d.events_retrieved} re-emitted: retriever cap; narrow the window and re-run`
            : 'worker files failed download or the engine truncated worker uploads: narrow the window and re-run'
        }).`
      : '';
  const second = `Retriever returned ${d.events_retrieved} events in ${d.retriever_wall_ms}ms; aggregator produced ${d.points_emitted} data points across ${d.series_count} series at ${d.bucket_seconds}s buckets (aggregation ${d.aggregation}).${coverageClause}`;
  const view = d.view_url ? ` View at ${d.view_url}.` : '';
  const warnPart = d.warnings.length > 0 ? ` ${d.warnings.length} warning${d.warnings.length === 1 ? '' : 's'} from the destination emitter.` : '';
  return `${first} ${second}${view}${warnPart}`;
}

function buildBackfillNoEventsHumanSummary(args: {
  pattern: string;
  metric_name: string;
  destination: Destination;
  from: string;
  to?: string;
}): string {
  return `Backfill of ${args.metric_name} to ${args.destination} skipped: the offload bucket held no events for pattern ${args.pattern} over ${args.from} to ${args.to ?? 'now'}. Verify the pattern identity via log10x_event_lookup, widen the window or filter, or confirm the Receiver is offloading this pattern to S3 rather than hard-dropping it (check log10x_overflow_contents).`;
}

interface BackfillMetricSummary {
  ok: boolean;
  dry_run?: boolean;
  points_would_emit?: number;
  pattern: string;
  metric_name: string;
  destination: string;
  window_from: string;
  window_to: string;
  bucket_size: string;
  bucket_seconds: number;
  aggregation: string;
  group_by: string[];
  filters: string[];
  events_retrieved: number;
  /** Full match count from the retriever; > events_retrieved means the cap bit. */
  events_matched_total?: number;
  /** False when the backfill re-emitted only a capped subset of the match. */
  coverage_complete?: boolean;
  retriever_wall_ms: number;
  points_emitted: number;
  series_count: number;
  emission_wall_ms: number;
  bytes_posted: number;
  view_url?: string;
  warnings: string[];
  forward_emission_note: string;
  human_summary: string;
}

async function executeBackfillMetricInner(
  args: {
    pattern: string;
    metric_name: string;
    destination: Destination;
    bucket_size?: string;
    aggregation?: AggregationType;
    from: string;
    to?: string;
    group_by?: string[];
    filters?: string[];
    unique_field?: string;
    emit_forward?: boolean;
    environment?: string;
    dry_run?: boolean;
  },
  env: EnvConfig,
  sumOut?: { data?: BackfillMetricSummary }
): Promise<string> {
  // Defensive defaults — match backfillMetricSchema for non-SDK callers.
  args.bucket_size = args.bucket_size ?? '5m';
  args.aggregation = args.aggregation ?? 'count';
  args.to = args.to ?? 'now';
  args.emit_forward = args.emit_forward ?? false;

  try {
    parseTimeExpression(args.from);
    parseTimeExpression(args.to);
  } catch (e) {
    throw new Error(`Invalid time window: ${(e as Error).message}`);
  }

  if (args.aggregation === 'unique_values' && !args.unique_field) {
    throw new Error('aggregation=unique_values requires a `unique_field` argument.');
  }

  // Reporter/Retriever pattern labels are snake_case. Normalize in case the
  // agent re-fed a display form (spaces) from top_patterns / whats_changing.
  const pattern = normalizePattern(args.pattern);

  // ── 1. Query the offload bucket for the offloaded cohort ──
  // Translate the user-facing pattern name into a Bloom-filter `search`
  // expression. The deprecated `pattern` field on RetrieverQueryRequest is
  // silently dropped by the body builder; without this translation the
  // engine runs unfiltered across the window and the resulting metric is
  // populated with every event in scope, not just the requested pattern.
  const started = Date.now();
  const retrieverReq: RetrieverQueryRequest = {
    search: buildPatternSearch(pattern),
    from: args.from,
    to: args.to,
    filters: args.filters,
    limit: 100_000,
  };
  let retrieverResp: Awaited<ReturnType<typeof runRetrieverQuery>>;
  try {
    retrieverResp = await runRetrieverQuery(env, retrieverReq, { timeoutMs: 300_000 });
  } catch (fetchErr) {
    const primitiveErr = wrapBackendError(fetchErr);
    const chassisTelemetry = newChassisTelemetry();
    // Return a string sentinel so the outer executeBackfillMetric wrapper
    // detects the error via sumOut.data being unpopulated and re-wraps it.
    // We throw here so the sumOut path is skipped cleanly.
    throw Object.assign(
      new Error(`retriever_fetch_failed: ${primitiveErr.hint}`),
      { primitiveErr, chassisError: true }
    );
  }
  const events = retrieverResp.events || [];
  // Coverage honesty: the retriever caps the materialized set at `limit`,
  // but eventsMatched reflects the full download. When they diverge, the
  // backfilled metric under-represents the true volume — the agent must
  // know the re-emit is a sample, not the population.
  const eventsMatchedTotal = retrieverResp.execution?.eventsMatched ?? events.length;
  // Coverage is incomplete on ANY of: the limit cap (matched > retrieved),
  // failed worker-file downloads (eventsMatched itself shrank — the cap
  // signature alone cannot see this), or engine-side per-worker truncation
  // (eventsMatched undercounts the true match before download).
  const failedDownloads = retrieverResp.execution?.failedWorkerFiles ?? 0;
  const engineTruncated = retrieverResp.execution?.truncated ?? false;
  const coverageComplete =
    events.length >= eventsMatchedTotal && failedDownloads === 0 && !engineTruncated;
  const retrieverWallMs = Date.now() - started;

  if (events.length === 0) {
    return [
      `## Backfill: ${args.metric_name}`,
      '',
      `**Result**: Retriever returned **zero events** matching this pattern + filter + window.`,
      '',
      `**Checked**: pattern=\`${pattern}\`, window=${args.from}→${args.to}, filters=${JSON.stringify(args.filters || [])}`,
      '',
      `No points were emitted to ${args.destination}. Verify the pattern identity (call log10x_event_lookup on a raw sample line), check the window, or widen the filter expressions. If the offload bucket holds fewer days than the requested window, or this pattern is hard-dropped rather than offloaded, the missing portion is invisible to this tool.`,
    ].join('\n');
  }

  // ── 2. Aggregate into the requested time series ──
  const aggregated = aggregate(events, {
    bucketSize: args.bucket_size,
    aggregation: args.aggregation,
    groupBy: args.group_by,
    uniqueField: args.unique_field,
  });

  // ── 3. Emit to the destination (skipped when dry_run=true) ──
  const oldestMs = aggregated.points[0] ? aggregated.points[0].timestamp * 1000 : Date.now();
  const isDryRun = args.dry_run === true;
  const emission = isDryRun
    ? { pointsEmitted: 0, seriesCount: 0, wallTimeMs: 0, bytesPosted: 0, viewUrl: undefined as string | undefined, warnings: ['dry_run=true: emitSeries skipped; no data was written to the destination TSDB.'] }
    : await emitSeries(aggregated.points, {
        destination: args.destination,
        metricName: args.metric_name,
        earliestTimestampMs: oldestMs,
        staticTags: { pattern: pattern.replace(/[^A-Za-z0-9_.-]/g, '_'), backfill: 'log10x' },
      });

  // ── 4. Forward-emission handoff (stub) ──
  const forwardNote = args.emit_forward
    ? 'Forward-emission handoff: **not yet implemented in this MCP build**. The Reporter config update path (writing a new metric definition into the Reporter\'s output module config and triggering a config reload) is gated on `config/modules/pipelines/run/modules/output/metric/<destination>/` being writable from the MCP server process. Until that path ships, set `emit_forward: false`, or run the backfill now and manually add the metric to the Reporter\'s output config yourself, then rerun the Reporter.'
    : 'Forward-emission not requested. This is a one-time historical backfill; the metric will stop at the end of the backfill window unless emit_forward is later enabled.';

  // ── 5. Render markdown result ──
  const lines: string[] = [];
  lines.push(`## Backfill: ${args.metric_name}`);
  lines.push('');
  lines.push(`**Pattern**: \`${pattern}\``);
  lines.push(`**Destination**: ${args.destination}`);
  lines.push(`**Window**: ${args.from} → ${args.to}`);
  lines.push(`**Bucket**: ${args.bucket_size} · **Aggregation**: ${args.aggregation}`);
  if (args.group_by && args.group_by.length > 0) {
    lines.push(`**Group by**: ${args.group_by.map((g) => `\`${g}\``).join(', ')}`);
  }
  if (args.filters && args.filters.length > 0) {
    lines.push(`**Filters**: ${args.filters.map((f) => `\`${f}\``).join(' AND ')}`);
  }
  lines.push('');
  lines.push('### Execution');
  lines.push('');
  lines.push(`- Retriever scan: ${fmtCount(events.length)} events retrieved in ${retrieverWallMs}ms`);
  lines.push(`- Aggregated: ${fmtCount(aggregated.points.length)} data points across ${aggregated.seriesCount} time series (${aggregated.bucketSeconds}s buckets)`);
  lines.push(`- ${args.destination} emission: ${fmtCount(emission.pointsEmitted)} points posted in ${emission.wallTimeMs}ms (${fmtBytes(emission.bytesPosted)})`);
  if (emission.viewUrl) {
    lines.push(`- View: ${emission.viewUrl}`);
  }
  lines.push('');

  if (emission.warnings.length > 0) {
    lines.push('### Warnings');
    lines.push('');
    for (const w of emission.warnings) {
      lines.push(`- ${w}`);
    }
    lines.push('');
  }

  lines.push('### Forward emission');
  lines.push('');
  lines.push(forwardNote);
  lines.push('');

  lines.push('---');
  lines.push(
    `**Next action**: create an alert on \`${args.metric_name}\` in ${args.destination}. ` +
      `The series now spans the offloaded history held in the bucket, so thresholds calibrate against real data rather than the first week alone.`
  );
  lines.push('');
  lines.push('**Other things you can do now**:');
  lines.push(`  - Verify the backfilled series: \`log10x_pattern_trend({ pattern: '${pattern}', timeRange: '30d' })\`. The time series now spans the offloaded history the bucket holds, not just from forward-emission start.`);
  lines.push(`  - Run the same pattern again over the offload bucket at finer granularity: \`log10x_retriever_series({ pattern: '${pattern}' })\`. Useful for sanity-checking the backfilled buckets.`);

  if (sumOut) {
    const base: Omit<BackfillMetricSummary, 'human_summary'> = {
      ok: true,
      ...(isDryRun ? { dry_run: true, points_would_emit: aggregated.points.length } : {}),
      pattern,
      metric_name: args.metric_name,
      destination: args.destination,
      window_from: args.from,
      window_to: args.to ?? 'now',
      bucket_size: args.bucket_size ?? '5m',
      bucket_seconds: aggregated.bucketSeconds,
      aggregation: args.aggregation ?? 'count',
      group_by: args.group_by ?? [],
      filters: args.filters ?? [],
      events_retrieved: events.length,
      events_matched_total: eventsMatchedTotal,
      coverage_complete: coverageComplete,
      retriever_wall_ms: retrieverWallMs,
      points_emitted: emission.pointsEmitted,
      series_count: aggregated.seriesCount,
      emission_wall_ms: emission.wallTimeMs,
      bytes_posted: emission.bytesPosted,
      view_url: emission.viewUrl,
      warnings: emission.warnings,
      forward_emission_note: forwardNote,
    };
    sumOut.data = { ...base, human_summary: buildBackfillHumanSummary(base) };
  }

  return lines.join('\n');
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
