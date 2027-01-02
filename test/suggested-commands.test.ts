/** Suggested commands quote the values they carry, or print a placeholder for a name. */
import './helpers/no-aws.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { shArg, shName, shQuote } from '../src/lib/siem/export-plan/_shared.js';
import { renderAcuteSpikeReport, renderDriftReport } from '../src/lib/investigation-templates.js';
import { applyInstructions } from '../src/lib/forwarder-snippets.js';
import { lookupCommandCell } from '../src/lib/report/command-matrix.js';
import { buildVerificationHint } from '../src/lib/configure-engine/kubectl-writer.js';
import { storeListCommand } from '../src/lib/object-store.js';
import { _buildEnrichmentPromptForTest } from '../src/lib/poc-host-agent-enricher.js';
import { buildNextActions } from '../src/tools/resolve-batch.js';
import { renderBashFallback } from '../src/tools/dependency-check.js';
import { executeSetupRecurring } from '../src/tools/setup-recurring.js';
import { adviseInstallSchema } from '../src/tools/advise-install.js';
import { adviseRetrieverSchema } from '../src/tools/advise-retriever.js';
import { discoverEnvSchema } from '../src/tools/discover-env.js';
import { buildRetrieverPlan, buildAzureProvisionCommands, buildAzureTeardownCommand } from '../src/lib/advisor/retriever.js';
import { clickhouseOffloadRecipe } from '../src/lib/offload-recipes.js';
import { emitCrontab, type PolicyOptions } from '../src/lib/scheduler-manifest-emitter.js';
import type { DiscoverySnapshot } from '../src/lib/discovery/types.js';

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

const SHELL_TEXT = "a b'c`id`$(id)";

/** Shell text with its single-quoted parts taken out. */
const outsideQuotes = (text: string) => text.replace(/'[^']*'|\\'/g, '');

const install = z.object(adviseInstallSchema);
const retriever = z.object({ ...adviseRetrieverSchema, snapshot_id: z.string().optional() });
const discover = z.object(discoverEnvSchema);

const NAMES: Array<[string, z.ZodType, (value: string) => unknown, string[]]> = [
  ['install namespace', install, (v) => ({ namespace: v }), ['logging', 'team-1', 'a'.repeat(63)]],
  ['install release_name', install, (v) => ({ release_name: v }), ['my-reporter', 'web.logs-2', 'r'.repeat(53)]],
  ['install logs_namespace', install, (v) => ({ logs_namespace: v }), ['checkout', 'n'.repeat(63)]],
  ['install policy_git.repo', install, (v) => ({ policy_git: { repo: v } }), ['acme/log10x-config', 'a_b/c.d']],
  ['install policy_git.branch', install, (v) => ({ policy_git: { repo: 'a/b', branch: v } }), ['log10x-policy', 'team/logs_v1.2']],
  ['retriever namespace', retriever, (v) => ({ namespace: v }), ['logging', 'a'.repeat(63)]],
  ['retriever release_name', retriever, (v) => ({ release_name: v }), ['my-retriever', 'logs.eu-1']],
  ['retriever index_source_bucket', retriever, (v) => ({ index_source_bucket: v }), ['logs.acme.com', 'acme-logs-1', 'Acme_Old.Logs']],
  ['retriever storage_account', retriever, (v) => ({ storage_account: v }), ['acmelogs01', 'a'.repeat(24)]],
  ['retriever input_container', retriever, (v) => ({ input_container: v }), ['logs', 'app-logs-1']],
  ['retriever resource_group', retriever, (v) => ({ resource_group: v }), ['tenx-rg', 'RG_Logs.eu(prod)']],
  ['retriever location', retriever, (v) => ({ location: v }), ['eastus', 'westeurope', 'eastus2']],
  ['retriever aks_cluster_name', retriever, (v) => ({ aks_cluster_name: v }), ['tenx_aks-1', 'K'.repeat(63)]],
  ['retriever azure_queues.index', retriever, (v) => ({ azure_queues: { index: v } }), ['tenx-index', 'q01']],
  ['retriever azure_queues.query', retriever, (v) => ({ azure_queues: { query: v } }), ['tenx-query']],
  ['discover_env region', discover, (v) => ({ region: v }), ['us-east-1', 'us-gov-west-1', 'ap-southeast-4']],
  ['discover_env namespace_hint', discover, (v) => ({ namespace_hint: v }), ['logging', 'a'.repeat(63)]],
];

test('names that reach a command line are checked on input', () => {
  for (const [what, schema, args] of NAMES) {
    for (const bad of [SHELL_TEXT, 'a b', "a'b", 'a`id`', 'a$(id)', 'a;id', '-a', 'abc\n']) {
      assert.equal(schema.safeParse(args(bad)).success, false, `${what}: ${JSON.stringify(bad)}`);
    }
  }
  const refused = install.safeParse({ namespace: 'a b' });
  assert.equal(refused.error?.issues[0].message, 'a Kubernetes namespace name');
});

test('real names of each kind pass', () => {
  for (const [what, schema, args, good] of NAMES) {
    for (const name of good) assert.ok(schema.safeParse(args(name)).success, `${what}: ${name}`);
  }
});

function snapshot(): DiscoverySnapshot {
  return {
    snapshotId: 't',
    kubectl: {
      available: true, context: 'c', namespaces: ['logging'], probedNamespaces: ['logging'], forwarders: [], helmReleases: [],
      log10xApps: [], storageClasses: [], ingressClasses: [], backendAgents: [], serviceAccountIrsa: [],
    },
    aws: { available: false, region: 'us-east-1', s3Buckets: [], sqsQueues: [], cwLogGroups: [] },
    recommendations: { suggestedNamespace: 'logging', alreadyInstalled: {} },
    probeLog: [],
  } as unknown as DiscoverySnapshot;
}

type Plan = Awaited<ReturnType<typeof buildRetrieverPlan>>;
const planCommands = (plan: Plan) =>
  [...plan.install, ...plan.verify, ...plan.teardown].flatMap((step) => step.commands);

test('advise_retriever: bucket, queue address, account and container are quoted at the line', async () => {
  const names = { releaseName: 'my-retriever', namespace: 'logging', licenseJwt: 'j' };
  const aws = planCommands(
    await buildRetrieverPlan({ snapshot: snapshot(), ...names, inputBucket: SHELL_TEXT, sqsUrls: { index: SHELL_TEXT, query: 'q', subquery: 's', stream: 't' } } as Parameters<typeof buildRetrieverPlan>[0]),
  );
  assert.ok(aws.some((c) => c.includes(`aws s3 ls ${shQuote(`s3://${SHELL_TEXT}/app/`)} `)), aws.join('\n'));
  assert.ok(aws.some((c) => c.includes(`--queue-url ${shQuote(SHELL_TEXT)} `)), aws.join('\n'));
  const azure = planCommands(
    await buildRetrieverPlan({
      snapshot: snapshot(), ...names, storageProvider: 'azure', storageAccount: SHELL_TEXT, inputBucket: SHELL_TEXT,
      indexBucket: `acct/${SHELL_TEXT}/${SHELL_TEXT}`, resourceGroup: 'rg(prod)', location: 'eastus', aksCluster: 'aks_1',
      azureClientId: 'c', azureTenantId: 't',
    } as Parameters<typeof buildRetrieverPlan>[0]),
  );
  const carrying = [...aws, ...azure].filter((c) => c.includes('a b'));
  assert.ok(azure.filter((c) => c.includes('a b')).length >= 6, azure.join('\n'));
  for (const command of carrying) {
    assert.ok(command.includes(shQuote(SHELL_TEXT).slice(1, -1)), command);
    assert.ok(!outsideQuotes(command).includes('$(id)') && !outsideQuotes(command).includes('`id`'), command);
  }
  assert.ok(buildAzureTeardownCommand('rg(prod)').endsWith(`--resource-group 'rg(prod)'`));
  const provision = buildAzureProvisionCommands({
    resourceGroup: 'rg(prod)', location: 'eastus', account: '<storage-account>', aksCluster: 'aks_1', namespace: 'n', releaseName: 'r', valuesOut: 'v.yaml',
  }).join('\n');
  assert.ok(provision.includes(`--resource-group 'rg(prod)' `) && provision.includes('--account <storage-account> '), provision);
});

test('offload recipe: the bucket listing is quoted, a plain bucket is printed as it is', () => {
  const text = (bucket: string) => JSON.stringify(clickhouseOffloadRecipe({ bucket, region: 'us-east-1' }, 'otel-collector'));
  assert.ok(text('logs.acme.com').includes('aws s3 ls s3://logs.acme.com/ --recursive'));
  assert.ok(text('a b').includes(`aws s3 ls 's3://a b/' --recursive`));
  assert.equal(shArg(SHELL_TEXT), shQuote(SHELL_TEXT));
});

test('crontab: the wrapper script quotes the config plane and the environment id', () => {
  const { wrapper_script } = emitCrontab({
    target_services: [], scheduler: 'crontab', schedule: 'daily-03utc', config_plane: `/srv/${SHELL_TEXT}`, env_id: SHELL_TEXT,
  } as unknown as PolicyOptions);
  const dir = mkdtempSync(join(tmpdir(), 'tick-'));
  try {
    const file = join(dir, 'tick.sh');
    writeFileSync(file, wrapper_script);
    const parsed = spawnSync('sh', ['-n', file], { encoding: 'utf8' });
    assert.equal(parsed.status, 0, parsed.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const line of [
    `export LOG10X_ENV_ID=${shQuote(SHELL_TEXT)}`,
    `export LOG10X_GITOPS_REPO_PATH=${shQuote(`/srv/${SHELL_TEXT}`)}`,
    `--policy ${shQuote(`/srv/${SHELL_TEXT}/policy.yaml`)}`,
  ]) assert.ok(wrapper_script.includes(line), wrapper_script);
  assert.doesNotMatch(outsideQuotes(wrapper_script), /a b|\$\(id\)|`id`/);
});
