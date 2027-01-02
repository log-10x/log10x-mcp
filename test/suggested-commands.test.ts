/** Suggested commands quote the values they carry, or print a placeholder for a name. */
import './helpers/no-aws.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shName } from '../src/lib/siem/export-plan/_shared.js';
import { renderAcuteSpikeReport, renderDriftReport } from '../src/lib/investigation-templates.js';
import { applyInstructions } from '../src/lib/forwarder-snippets.js';
import { lookupCommandCell } from '../src/lib/report/command-matrix.js';
import { buildVerificationHint } from '../src/lib/configure-engine/kubectl-writer.js';
import { storeListCommand } from '../src/lib/object-store.js';
import { _buildEnrichmentPromptForTest } from '../src/lib/poc-host-agent-enricher.js';
import { buildNextActions } from '../src/tools/resolve-batch.js';
import { renderBashFallback } from '../src/tools/dependency-check.js';
import { executeSetupRecurring } from '../src/tools/setup-recurring.js';

const BAD_NAMES = ['web app', 'web;id'];

test('shName keeps a plain name and replaces anything else', () => {
  assert.equal(shName('cart-svc_1.b', '<service>'), 'cart-svc_1.b');
  for (const bad of [...BAD_NAMES, '-n', '', undefined, null]) assert.equal(shName(bad, '<service>'), '<service>');
});

test('resolve_batch: the dog query is one shell argument', () => {
  const actions = buildNextActions({
    templateHash: 'h1',
    symbolMessage: 'login_failed',
    template: 'login failed user=$',
    count: 10,
    severityDistribution: {},
    maxConcentration: 1,
    slots: [
      { slot: 0, inferredName: 'user', namingConfidence: 'high', distinctCount: 1, topValues: [{ value: `o'neil`, count: 10, pct: 1 }] },
    ],
  });
  assert.ok(actions.some((a) => a.includes(`dog log search '@user:"o'\\''neil"' --from now-24h`)), actions.join('\n'));
});

function spikeReport(service: string): string {
  return renderAcuteSpikeReport({
    investigationId: 'i', anchor: 'a', startingPoint: 'a', inputType: 'pattern', service, environment: 'e',
    inflectionTimestamp: 1_700_000_000, windowLabel: '1h', metricsEnv: 'edge', reporterTier: 'edge',
    metricPrimitive: 'bytes', noiseFloor: 0.1, modeDetection: 'm', retrieverFallback: 'not_run', depth: 'normal',
    correlation: {
      status: 'success', human_summary: '', anchor: 'a', anchorRateChange: 1, chain: [], coMovers: [],
      metadata: { patternsAnalyzed: 0, queriesExecuted: 0, wallTimeMs: 0, softTimeoutHit: false, hardTimeoutHit: false },
    } as Parameters<typeof renderAcuteSpikeReport>[0]['correlation'],
  });
}

function driftReport(service: string): string {
  return renderDriftReport({
    investigationId: 'i', anchor: 'a', startingPoint: 'a', inputType: 'pattern', service, environment: 'e',
    windowLabel: '90d', metricsEnv: 'edge', reporterTier: 'edge', metricPrimitive: 'bytes', driftThresholdApplied: 0.05,
    drift: { anchor: 'a', anchorSlopePerWeek: 0.1, cohort: [], metadata: { patternsAnalyzed: 0, queriesExecuted: 0, wallTimeMs: 0 } },
  });
}

/** Lines inside the report's bash blocks. */
function commands(report: string): string[] {
  return [...report.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap((m) => m[1].trim().split('\n'));
}

test('investigate: the gh api address is one quoted argument', () => {
  const spike = commands(spikeReport('cart')).filter((c) => c.startsWith('gh api'));
  const drift = commands(driftReport('cart')).filter((c) => c.startsWith('gh api'));
  assert.equal(spike.length, 1);
  assert.equal(drift.length, 2);
  for (const c of [...spike, ...drift]) assert.match(c, /^gh api "\/repos\/\$GH_OWNER\/cart\/[^"]+"$/);
});

test('investigate: a service that is not a plain name prints the placeholder', () => {
  for (const bad of BAD_NAMES) {
    for (const report of [spikeReport(bad), driftReport(bad)]) {
      const lines = commands(report);
      assert.ok(lines.some((l) => l.includes('<service>')));
      assert.ok(!lines.some((l) => l.includes(bad)), lines.join('\n'));
    }
  }
});

test('dependency_check: script arguments are quoted', () => {
  const args = { pattern: 'p', service: `a'$(id)`, severity: 'info' } as Parameters<typeof renderBashFallback>[4];
  const text = renderBashFallback('splunk', 'no credentials', 'p', ['payment', '$(id)'], args, true, undefined);
  assert.ok(text.includes(`--service 'a'\\''$(id)' --severity 'info' --keywords 'payment,$(id)'`), text);
});

test('kubectl, helm and storage commands print a placeholder for a bad name', () => {
  for (const bad of BAD_NAMES) {
    const cell = lookupCommandCell('cloudwatch', 'fluentd', 'k8s')!;
    const ctx = { namespace: bad, workload: bad, capsFileName: 'caps.csv' };
    const finding = {
      identity: 'p', service: bad, severity: 'INFO', metrics: {}, actions: {},
      emergence: { category: 'growing', acceleration_ratio: 2 },
    };
    const prompt = _buildEnrichmentPromptForTest(
      {
        input: { siem: 'splunk', window: {}, scale: { events_pulled: {}, distinct_patterns_surfaced: {} } },
        output: { aggregates: { totals: { monthly_cost_usd: 0 } } },
      } as unknown as Parameters<typeof _buildEnrichmentPromptForTest>[0],
      [finding] as unknown as Parameters<typeof _buildEnrichmentPromptForTest>[1],
    );
    assert.ok(prompt.includes('helm history <release> -n <namespace>'), prompt);
    for (const text of [
      applyInstructions('fluent-bit', { namespace: bad, isK8s: true }).steps,
      [...cell.applyCaps(ctx), ...cell.undoCaps(ctx), ...(cell.checkDns?.(ctx) ?? [])].join('\n'),
      buildVerificationHint(bad, bad),
      storeListCommand({ kind: 'azure_blob', container: bad, storageAccount: bad }),
    ]) {
      assert.match(text, /<[A-Za-z-]+>/);
      assert.ok(!text.includes(bad), text);
    }
  }
  assert.equal(storeListCommand({ kind: 's3', container: `b'c` }, 'app/'), `aws s3 ls 's3://b'\\''c/app/'`);
});

test('setup_recurring: names become placeholders and the S3 address is quoted', async () => {
  const run = async (args: Record<string, unknown>) => {
    const first = (await executeSetupRecurring({ target_services: [] })) as { data: Record<string, unknown> };
    const session_id = first.data.session_id as string;
    await executeSetupRecurring({ session_id, ...args });
    const out = (await executeSetupRecurring({ session_id, confirm: true })) as { data: Record<string, unknown> };
    assert.equal(out.data.mode, 'emit', String(out.data.markdown));
    return out.data;
  };
  const hot = await run({ hot_tier_gb: 400, scheduler: 'k8s_cron', namespace: 'a;id', elasticsearch_secret_name: 'b c' });
  const create = 'kubectl -n <namespace> create secret generic <secret> ';
  assert.ok(String(hot.apply_instructions).includes(create));
  assert.ok(!String(hot.apply_instructions).includes('a;id'));
  assert.ok(String(hot.scheduler_manifest).includes(`# Before applying: ${create}`));
  const s3 = await run({
    target_percent: 25, severity_rules: { DEBUG: 'drop' }, schedule: 'every-6h', scheduler: 'eventbridge', config_plane: `s3://b/a'b`,
  });
  assert.ok(String(s3.apply_instructions).includes(`aws s3 cp policy.yaml 's3://b/a'\\''b/policy.yaml'`));
});
