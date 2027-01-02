/**
 * Tests for the POC envelope's feasibility verdict + commitment artifact
 * stub (Item 3 of the cost-cutting close list).
 *
 * The envelope builder is hit directly with a synthetic enriched-pattern
 * list so we don't have to spin up a SIEM connector or the templater.
 * Covers four cases:
 *   1. No target → no feasibility, no commitment_artifact.
 *   2. Target supplied → feasibility populated; commitment_artifact carries
 *      the per-action breakdown.
 *   3. Exception services pin matching patterns to action=pass on the
 *      pattern outputs AND remove their bytes from the achievable pool.
 *   4. Datadog (level-1 = tier_down) and ClickHouse (level-1 = offload)
 *      route the same pattern set through different action coefficients.
 */

import './helpers/no-aws.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildPocEnvelopeV2 } from '../src/lib/poc-envelope-v2.js';
import type { RenderInput } from '../src/lib/poc-report-renderer.js';
import type { SiemId } from '../src/lib/siem/pricing.js';

// ── Synthetic enriched-pattern fixture ──
// Three patterns: one ERROR (kept), one big INFO (muted), one MEDIUM INFO
// (sampled). Bytes/costs are sized so the math is easy to spot-check.
type EnrichedFixture = Parameters<typeof buildPocEnvelopeV2>[1][number];

function fixturePattern(over: Partial<EnrichedFixture> & {
  identity: string;
  service: string;
  severity: string;
  bytes: number;
  count: number;
  recommendedAction: 'mute' | 'sample' | 'keep';
  refinedAction?: 'mute' | 'sample' | 'keep' | 'fix' | 'blocked';
  costPerWindow: number;
}): EnrichedFixture {
  const refined = over.refinedAction ?? over.recommendedAction;
  return {
    hash: over.identity,
    symbolMessage: over.identity,
    tenxHash: 'h' + over.identity,
    template: over.identity.replace(/_/g, ' '),
    severity: over.severity,
    service: over.service,
    count: over.count,
    bytes: over.bytes,
    encodedBytes: 0,
    sampleEvent: over.identity,
    variables: {},
    firstSeenMs: undefined,
    lastSeenMs: undefined,
    eventsByHour: undefined,
    costPerWindow: over.costPerWindow,
    costPerWeek: over.costPerWindow * 7,
    pctOfTotal: 0.33,
    poc: {
      incidentClusterId: null,
      topSlot: null,
      redundantWith: [],
      firstSeenAgeSeconds: null,
      refinedAction: refined,
      dependencyCount: null,
      dependencyChecked: false,
      emergence: null,
    },
    identity: over.identity,
    recommendedAction: over.recommendedAction,
    sampleRate: over.recommendedAction === 'sample' ? 10 : 1,
  } as EnrichedFixture;
}

function makeRenderInput(siem: SiemId): RenderInput {
  const now = Date.now();
  return {
    siem,
    window: '24h',
    extraction: {
      patterns: [],
      totalEvents: 30_000,
      totalBytes: 30_000_000,
      inputLineCount: 30_000,
      templaterWallTimeMs: 100,
      executionMode: 'local_cli',
      severityCoverage: 1,
      positionalBindingExact: true,
      inputLinesSubmitted: 0,
      inputLinesAccountedFor: 0,
    },
    targetEventCount: 100_000,
    pullWallTimeMs: 1000,
    templateWallTimeMs: 100,
    reasonStopped: 'target_reached',
    queryUsed: 'test',
    windowHours: 24,
    analyzerCostPerGb: 2.5,
    snapshotId: 'test-snapshot',
    startedAt: new Date(now - 3_600_000).toISOString(),
    finishedAt: new Date(now).toISOString(),
    mcpVersion: 'test',
    windowStartMs: now - 86_400_000,
    windowEndMs: now,
  };
}

function makePatterns(): EnrichedFixture[] {
  return [
    fixturePattern({
      identity: 'noisy_info_hot_loop',
      service: 'payments',
      severity: 'INFO',
      bytes: 20_000_000,
      count: 20_000,
      costPerWindow: 0.50,
      recommendedAction: 'mute',
      refinedAction: 'mute',
    }),
    fixturePattern({
      identity: 'medium_debug',
      service: 'auth',
      severity: 'INFO',
      bytes: 8_000_000,
      count: 8_000,
      costPerWindow: 0.20,
      recommendedAction: 'sample',
      refinedAction: 'sample',
    }),
    fixturePattern({
      identity: 'error_keepalive',
      service: 'orders',
      severity: 'ERROR',
      bytes: 2_000_000,
      count: 2_000,
      costPerWindow: 0.05,
      recommendedAction: 'keep',
      refinedAction: 'keep',
    }),
  ];
}

test('no target_percent_reduction → no feasibility / commitment_artifact', () => {
  const input = makeRenderInput('splunk');
  const patterns = makePatterns();
  const envelope = buildPocEnvelopeV2(input, patterns, [], [], 10);
  assert.equal(envelope.output.feasibility, undefined);
  assert.equal(envelope.output.commitment_artifact, undefined);
});

test('target_percent_reduction → feasibility + commitment artifact emitted', () => {
  const input = makeRenderInput('splunk');
  const patterns = makePatterns();
  const envelope = buildPocEnvelopeV2(input, patterns, [], [], 10, {
    targetPercentReduction: 50,
  });
  const f = envelope.output.feasibility;
  assert.ok(f, 'feasibility populated when target supplied');
  assert.equal(f.target_percent_reduction, 50);
  assert.ok(f.max_achievable_percent > 0, 'achievable > 0 when noisy_info dominates pool');
  assert.equal(typeof f.feasible, 'boolean');
  assert.ok(Array.isArray(f.achievable_by_action));
  assert.ok(f.achievable_by_action.length > 0);
  assert.deepEqual(f.exception_services, []);
  assert.equal(f.exception_monthly_cost_usd, 0);

  const a = envelope.output.commitment_artifact;
  assert.ok(a, 'commitment_artifact populated when target supplied');
  assert.match(a.markdown, /Projected commitment/);
  assert.match(a.markdown, /Target reduction.*50%/);
  assert.match(a.markdown, /Next step/);
  // Recommended next step is always one of the two install/configure tools.
  assert.ok(
    a.next_step.tool === 'log10x_advise_install' ||
      a.next_step.tool === 'log10x_configure_engine',
  );
});

test('exception_services pin patterns to action=pass and subtract from pool', () => {
  const input = makeRenderInput('splunk');
  const patterns = makePatterns();
  // Pin the dominant 'payments' service. With its bytes removed from the
  // achievable pool, max_achievable should collapse dramatically.
  const envelope = buildPocEnvelopeV2(input, patterns, [], [], 10, {
    targetPercentReduction: 50,
    exceptionServices: ['payments'],
  });
  const f = envelope.output.feasibility!;
  assert.ok(f.exception_services.includes('payments'));
  assert.ok(f.exception_monthly_cost_usd > 0, 'exception monthly cost > 0');

  // The payments pattern in the top-N output should be pinned to
  // recommended_action='pass' with the exception-list reason.
  const paymentsRow = envelope.output.patterns.find((p) => p.service === 'payments');
  assert.ok(paymentsRow, 'payments pattern present in output');
  assert.equal(paymentsRow.actions.recommended_action, 'pass');
  assert.equal(paymentsRow.actions.reason, 'service_pinned_by_exception_list');
  assert.equal(paymentsRow.actions.expected_savings_usd_per_month, 0);
  assert.equal(paymentsRow.actions.sample_n, null);

  // Same target → without the exception list the verdict should differ.
  const withoutException = buildPocEnvelopeV2(input, makePatterns(), [], [], 10, {
    targetPercentReduction: 50,
  });
  assert.ok(
    withoutException.output.feasibility!.max_achievable_percent >
      f.max_achievable_percent,
    'achievable shrinks when exceptions added',
  );

  // Commitment artifact should mark the exception in the consequence table.
  // (Per the consequence-led envelope migration: legacy "### Exception services"
  // section was replaced with "_(exception)_" tags on the per-service rows.)
  assert.match(envelope.output.commitment_artifact!.markdown, /_\(exception\)_/);
  assert.match(envelope.output.commitment_artifact!.markdown, /payments/);
});

test('destination level-1 action shifts the feasibility math', () => {
  const input = makeRenderInput('datadog');
  const ddEnvelope = buildPocEnvelopeV2(input, makePatterns(), [], [], 10, {
    targetPercentReduction: 50,
  });

  const chInput = makeRenderInput('clickhouse');
  const chEnvelope = buildPocEnvelopeV2(chInput, makePatterns(), [], [], 10, {
    targetPercentReduction: 50,
  });

  // Datadog's level-1 is tier_down to Flex, whose compute add-on is unpriced,
  // so no share of the Datadog bill is stated for it: the verdict counts the
  // VOLUME moved out of the Standard index, and Flex takes a row's whole
  // volume, as offload does on ClickHouse. (This used to assert Datadog below
  // ClickHouse on a modeled 0.6 Flex coefficient, the barred Flex percentage.)
  assert.equal(ddEnvelope.output.feasibility!.percent_basis, 'standard_index_volume');
  assert.equal(chEnvelope.output.feasibility!.percent_basis, 'bill');
  assert.equal(
    ddEnvelope.output.feasibility!.max_achievable_percent,
    chEnvelope.output.feasibility!.max_achievable_percent,
  );
  assert.match(ddEnvelope.output.feasibility!.reason, /of the volume out of the Datadog Standard index/);
  assert.match(ddEnvelope.output.feasibility!.reason, /not of the bill/);
  assert.match(
    ddEnvelope.output.commitment_artifact!.markdown,
    /Projected max achievable: \*\*[\d.]+%\*\* of the volume out of the Datadog Standard index/,
  );

  // Reason strings should mention the level-1 action.
  assert.match(ddEnvelope.output.feasibility!.reason, /tier_down/);
  assert.match(chEnvelope.output.feasibility!.reason, /offload/);
});

test('cap_csv emitted in 6-action vocab and parses back via cap-csv-parser', async () => {
  // Item 4 acceptance: POC envelope produces a cap_csv string that
  // matches the same row format configure_engine writes, and the
  // shared parser round-trips it without malformed_lines.
  const { parseCapCsv } = await import('../src/lib/cap-csv-parser.js');
  const input = makeRenderInput('splunk');
  const envelope = buildPocEnvelopeV2(input, makePatterns(), [], [], 10, {
    targetPercentReduction: 30,
    exceptionServices: ['orders'],
  });
  const capCsv = envelope.output.cap_csv;
  assert.ok(capCsv, 'cap_csv emitted when target_percent_reduction set');
  assert.match(capCsv, /^container,cap\n/, 'header row present');

  const parsed = parseCapCsv(capCsv);
  assert.equal(parsed.malformed_lines.length, 0, 'every row parses cleanly');
  // Container-level rows for each observed service.
  assert.ok(parsed.by_container.size >= 1, 'at least one container default row');
  // The exception service (orders) gets an exception-pinned container row.
  // Action attribution no longer lives in the cap CSV (it moved to
  // data/action-intent.json per the e057eb1 refactor), so the exception is
  // signaled via the reason field rather than a `:action` suffix.
  const orders = parsed.by_container.get('orders');
  assert.ok(orders, 'orders container row present (exception service)');
  assert.equal(orders.reason, 'service_pinned_by_exception_list');
  // The cap CSV no longer carries an action suffix on any row.
  for (const r of parsed.rows) {
    assert.equal(r.legacy_action_suffix, undefined, 'cap CSV carries no action suffix');
  }
});

test('no cap_csv when target_percent_reduction absent', () => {
  // Symmetric to the no-feasibility path: recommendation-only mode
  // produces no commitment artifact AND no cap_csv.
  const input = makeRenderInput('splunk');
  const envelope = buildPocEnvelopeV2(input, makePatterns(), [], [], 10);
  assert.equal(envelope.output.cap_csv, undefined);
});

// ---------------------------------------------------------------------------
// A pinned lever the destination does not have
// ---------------------------------------------------------------------------

test('pinning compact on clickhouse substitutes offload and says it substituted', () => {
  // pin_services and pin_patterns are caller-supplied, so nothing upstream
  // checks them against the destination. Unchecked, this priced a 30% compact
  // saving and described the bytes as losslessly compacted, on a destination
  // where compaction does not reach the billed measure at all.
  const envelope = buildPocEnvelopeV2(
    makeRenderInput('clickhouse'),
    makePatterns(),
    [],
    [],
    10,
    { pinServices: { payments: 'compact' } },
  );
  const row = envelope.output.patterns.find((p) => p.service === 'payments')!;
  assert.equal(row.actions.recommended_action, 'offload');
  assert.match(row.actions.reason, /no-op on clickhouse/);
  assert.match(row.actions.reason, /substituted offload/);
  assert.ok(
    !/losslessly compacted/.test(row.actions.consequence.destination_description),
    `describeDestination still promises compaction: ${row.actions.consequence.destination_description}`,
  );
});

test('pinning compact on splunk is honoured, because splunk compacts', () => {
  const envelope = buildPocEnvelopeV2(
    makeRenderInput('splunk'),
    makePatterns(),
    [],
    [],
    10,
    { pinServices: { payments: 'compact' } },
  );
  const row = envelope.output.patterns.find((p) => p.service === 'payments')!;
  assert.equal(row.actions.recommended_action, 'compact');
  assert.ok(!/substituted/.test(row.actions.reason));
});

test('a clickhouse envelope marks its dollars modeled, structurally and in the markdown', () => {
  const envelope = buildPocEnvelopeV2(
    makeRenderInput('clickhouse'),
    makePatterns(),
    [],
    [],
    10,
    { targetPercentReduction: 50 },
  );
  assert.equal(envelope.input.dollars_modeled, true);
  assert.match(envelope.input.dollars_modeled_note!, /MODELED/);
  assert.match(envelope.input.dollars_modeled_note!, /STORAGE rate/);
  assert.match(envelope.output.commitment_artifact!.markdown, /MODELED/);
});

test('a splunk envelope marks nothing modeled', () => {
  const envelope = buildPocEnvelopeV2(
    makeRenderInput('splunk'),
    makePatterns(),
    [],
    [],
    10,
    { targetPercentReduction: 50 },
  );
  assert.equal(envelope.input.dollars_modeled, false);
  assert.equal(envelope.input.dollars_modeled_note, undefined);
  assert.ok(!/MODELED/.test(envelope.output.commitment_artifact!.markdown));
});

test('destination text: splunk compact quotes the licence-meter figure with its source; datadog flex carries no percentage', () => {
  const pins = { payments: 'compact' as const, auth: 'compact' as const };
  const splunk = buildPocEnvelopeV2(makeRenderInput('splunk'), makePatterns(), [], [], 10, {
    targetPercentReduction: 50,
    pinServices: pins,
  });
  const compactRow = splunk.output.patterns.find((p) => p.actions.recommended_action === 'compact');
  assert.ok(compactRow, 'a compact row exists');
  assert.match(
    compactRow.actions.consequence.destination_description,
    /59% smaller, measured once in Splunk's licence meter on one OpenTelemetry capture, not on this estate/,
  );
  // Read-back in Splunk's own terms, not "queryable as-is".
  assert.match(compactRow.actions.consequence.destination_description, /exactly up to 256 KB/);
  assert.match(compactRow.actions.consequence.destination_description, /tx macro in front of its search terms/);
  // Priced on the same measured figure: 1 - 1,427,624 / 3,479,139.
  const compactSlot = splunk.output.feasibility!.achievable_by_action.find((a) => a.action === 'compact')!;
  const expectedAchievable = (compactSlot.monthly_cost_usd * (1 - 1_427_624 / 3_479_139) * 100) /
    splunk.output.feasibility!.achievable_by_action.reduce((s, a) => s + a.monthly_cost_usd, 0);
  assert.ok(
    Math.abs(splunk.output.feasibility!.max_achievable_percent - expectedAchievable) < 0.01,
    `${splunk.output.feasibility!.max_achievable_percent} vs ${expectedAchievable}`,
  );

  const datadog = buildPocEnvelopeV2(makeRenderInput('datadog'), makePatterns(), [], [], 10, {
    targetPercentReduction: 50,
    pinServices: { payments: 'tier_down', auth: 'tier_down' },
  });
  // tier_down is priced at each destination's own delta: CloudWatch IA is half
  // the Standard ingest rate, so its tier_down row saves half its cost.
  const cloudwatch = buildPocEnvelopeV2(makeRenderInput('cloudwatch'), makePatterns(), [], [], 10, {
    targetPercentReduction: 50,
    pinServices: { payments: 'tier_down', auth: 'tier_down' },
  });
  const cwSlot = cloudwatch.output.feasibility!.achievable_by_action.find((a) => a.action === 'tier_down')!;
  const cwTotal = cloudwatch.output.feasibility!.achievable_by_action.reduce((s, a) => s + a.monthly_cost_usd, 0);
  assert.ok(
    Math.abs(cloudwatch.output.feasibility!.max_achievable_percent - (cwSlot.monthly_cost_usd * 0.5 * 100) / cwTotal) < 0.01,
    `${cloudwatch.output.feasibility!.max_achievable_percent}`,
  );

  for (const p of datadog.output.patterns.filter((r) => r.actions.recommended_action === 'tier_down')) {
    assert.match(p.actions.consequence.destination_description, /Flex/);
    assert.ok(!/\d\s*%/.test(p.actions.consequence.destination_description), p.actions.consequence.destination_description);
  }
});
