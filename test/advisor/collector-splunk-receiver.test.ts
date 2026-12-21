/**
 * The Receiver beside the OpenTelemetry Collector, compacting for Splunk: the
 * engine arguments, the Collector's return pipeline to Splunk, the steps
 * before the rollout, and the wizard path that reaches them. The plan these
 * tests pin was applied as written on kind with chart 0.177.0, Splunk 10.4.3
 * and the Log10x App 1.4.4.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';

import { buildReporterPlan } from '../../src/lib/advisor/reporter.js';
import type { AdvisePlan, PlanFile } from '../../src/lib/advisor/types.js';
import type { DiscoverySnapshot } from '../../src/lib/discovery/types.js';
import { SNAPSHOT_SCHEMA_VERSION } from '../../src/lib/discovery/types.js';

function snapshot(id: string, opts: { existingRelease?: boolean; forwarder?: 'otel-collector' | 'fluentbit' } = {}): DiscoverySnapshot {
  const kind = opts.forwarder ?? 'otel-collector';
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    snapshotId: id,
    startedAt: '2026-12-01T00:00:00Z',
    finishedAt: '2026-12-01T00:01:00Z',
    kubectl: {
      available: true,
      context: 'test',
      namespaces: ['otel'],
      probedNamespaces: ['otel'],
      forwarders: [
        {
          kind,
          namespace: 'otel',
          workloadKind: 'DaemonSet',
          workloadName: 'otel-opentelemetry-collector-agent',
          image: kind === 'otel-collector' ? 'otel/opentelemetry-collector-contrib:0.151.0' : 'fluent/fluent-bit:4.0.0',
          containerName: kind === 'otel-collector' ? 'opentelemetry-collector' : 'fluent-bit',
          labels: { 'app.kubernetes.io/instance': 'otel' },
          readyReplicas: 3,
        },
      ],
      helmReleases: opts.existingRelease
        ? [{ name: 'otel', namespace: 'otel', chart: kind === 'otel-collector' ? 'opentelemetry-collector-0.130.0' : 'fluent-bit-0.50.0', status: 'deployed' } as never]
        : [],
      log10xApps: [],
      storageClasses: [],
      ingressClasses: [],
      backendAgents: [],
      serviceAccountIrsa: [],
    },
    aws: { available: false, s3Buckets: [], sqsQueues: [], cwLogGroups: [] },
    recommendations: { suggestedNamespace: 'otel', alreadyInstalled: {}, existingForwarder: kind },
    probeLog: [],
  };
}

const SPLUNK = {
  hecUrl: 'https://splunk.example.com:8088/services/collector',
  compactIndex: 'k8s_compact',
  fieldProfile: 'kubernetes-json' as const,
};

async function collectorPlan(extra: Partial<Parameters<typeof buildReporterPlan>[0]> = {}): Promise<AdvisePlan> {
  return buildReporterPlan({
    snapshot: snapshot('snap-otel-splunk'),
    app: 'receiver',
    forwarder: 'otel-collector',
    releaseName: 'otel',
    namespace: 'otel',
    destination: 'splunk',
    optimize: true,
    builtinLicense: true,
    splunk: SPLUNK,
    ...extra,
  });
}

function planFiles(plan: AdvisePlan): PlanFile[] {
  return plan.install.flatMap((s) => s.files ?? (s.file ? [s.file] : []));
}

function values(plan: AdvisePlan): any {
  const f = planFiles(plan).find((p) => p.path.endsWith('-values.yaml'));
  assert.ok(f, 'no values file');
  return parse(f!.contents);
}

// The statements of the "Sending to Splunk" recipe in the otel-collector forwarder doc.
const RECIPE_LOG_STATEMENTS = [
  'delete_key(attributes, "com.splunk.sourcetype") where attributes["tenx_tag"] == nil',
  'set(attributes["tenx_time"], "sender") where attributes["tenx_tag"] == nil',
  'merge_maps(attributes, attributes["fields"], "upsert") where attributes["fields"] != nil',
  'delete_key(attributes, "fields")',
  'set(body, {"templateHash": attributes["templateHash"], "template": attributes["template"]}) where attributes["tenx_tag"] == "tenx-template"',
  'set(body["templateEncoding"], attributes["templateEncoding"]) where attributes["tenx_tag"] == "tenx-template" and attributes["templateEncoding"] != nil',
  'set(body["timestampFormat"], attributes["timestampFormat"]) where attributes["tenx_tag"] == "tenx-template" and attributes["timestampFormat"] != nil',
  'set(body["timestampZone"], attributes["timestampZone"]) where attributes["tenx_tag"] == "tenx-template" and attributes["timestampZone"] != nil',
  'set(attributes["com.splunk.index"], "tenx_dml") where attributes["tenx_tag"] == "tenx-template"',
  'set(attributes["com.splunk.sourcetype"], "tenx_dml_raw_json") where attributes["tenx_tag"] == "tenx-template"',
  'keep_keys(attributes, ["com.splunk.index", "com.splunk.sourcetype"]) where attributes["com.splunk.sourcetype"] == "tenx_dml_raw_json"',
];

test('otel-collector to Splunk: the engine runs with the Splunk app options, groupJoinLines false and the profile last', async () => {
  const plan = await collectorPlan();
  assert.deepEqual(plan.blockers, []);
  const v = values(plan);
  assert.equal(v.extraContainers.length, 1);
  assert.deepEqual(v.extraContainers[0].args, [
    '@run/input/forwarder/otel-collector',
    '@apps/receiver',
    'receiverOptimize', 'true',
    'varMaxRecurIndexes', '0',
    'timestampZone', 'UTC',
    'timestampMaxPerObject', '1',
    'otelCollectorInputPort', '4319',
    'groupJoinLines', 'false',
    '@run/fields/kubernetes-json.yaml',
  ]);
});

test('otel-collector to Splunk: the return pipeline runs the recipe processor into the splunk_hec exporter', async () => {
  const config = values(await collectorPlan()).config;
  const transform = config.processors['transform/splunk'];
  assert.equal(transform.error_mode, 'ignore');
  assert.deepEqual(transform.log_statements, [
    { context: 'resource', statements: ['delete_key(attributes, "com.splunk.sourcetype")'] },
    { context: 'log', statements: RECIPE_LOG_STATEMENTS },
  ]);
  assert.deepEqual(config.exporters.splunk_hec, {
    token: '${env:SPLUNK_HEC_TOKEN}',
    endpoint: 'https://splunk.example.com:8088/services/collector',
    sourcetype: 'tenx_encoded',
    index: 'k8s_compact',
  });
  assert.deepEqual(config.service.pipelines['logs/from-tenx'], {
    receivers: ['otlp/tenx'],
    processors: ['transform/splunk'],
    exporters: ['splunk_hec'],
  });
});

test('otel-collector to Splunk: events go to the engine with one consumer and come back on a pipeline that cannot reach it', async () => {
  const config = values(await collectorPlan()).config;
  assert.equal(config.exporters['otlp/tenx'].endpoint, '127.0.0.1:4319');
  assert.equal(config.exporters['otlp/tenx'].sending_queue.num_consumers, 1);
  assert.equal(config.receivers['otlp/tenx'].protocols.grpc.endpoint, '0.0.0.0:24225');
  const { logs, 'logs/from-tenx': fromTenx } = config.service.pipelines;
  assert.deepEqual(logs.exporters, ['otlp/tenx']);
  assert.ok(!logs.receivers.includes('otlp/tenx'));
  assert.ok(!fromTenx.exporters.includes('otlp/tenx'));
});

test('otel-collector to Splunk: the Collector reads the HEC token from the Secret the plan creates first', async () => {
  const plan = await collectorPlan();
  assert.deepEqual(values(plan).extraEnvs, [
    { name: 'SPLUNK_HEC_TOKEN', valueFrom: { secretKeyRef: { name: 'splunk-hec-token', key: 'token' } } },
  ]);
  const titles = plan.install.map((s) => s.title);
  const prepare = titles.indexOf('Prepare Splunk');
  const secret = titles.indexOf('Store the HEC token in a Secret');
  const write = titles.indexOf('Write Helm values');
  assert.ok(prepare >= 0 && secret === prepare + 1 && write > secret, titles.join(' | '));
  assert.match(plan.install[prepare].rationale, /`tenx_dml`/);
  assert.match(plan.install[prepare].rationale, /`k8s_compact`/);
  assert.match(plan.install[secret].commands.join('\n'), /kubectl create secret generic splunk-hec-token \\\n\s+-n otel \\\n\s+--from-literal=token='<HEC token>'/);
  assert.match(plan.install[secret].rationale, /printf '%s'/);
  assert.ok(!plan.blockers.some((b) => b.includes('splunk_hec_token')));
});

test('otel-collector, any destination: the engine listens on 4319, clear of the chart\'s otlp receiver on 4317', async () => {
  const v = values(await collectorPlan({ destination: 'mock', optimize: false }));
  const args: string[] = v.extraContainers[0].args;
  assert.equal(args[args.indexOf('otelCollectorInputPort') + 1], '4319');
  assert.equal(v.config.exporters['otlp/tenx'].endpoint, '127.0.0.1:4319');
});

test('otel-collector to Splunk: values left out stay placeholders, and no profile leaves groupJoinLines last', async () => {
  const plan = await collectorPlan({ splunk: undefined });
  const v = values(plan);
  assert.deepEqual(v.extraContainers[0].args.slice(-2), ['groupJoinLines', 'false']);
  assert.equal(v.config.exporters.splunk_hec.endpoint, 'https://<splunk host>:8088/services/collector');
  assert.equal(v.config.exporters.splunk_hec.index, '<compact index>');
  assert.match(plan.install.find((s) => s.title === 'Prepare Splunk')!.rationale, /`<compact index>`/);
});

test('otel-collector to Splunk: an upgrade keeps the release and adds only the overlay', async () => {
  const plan = await collectorPlan({ snapshot: snapshot('snap-otel-splunk-up', { existingRelease: true }), releaseName: undefined, namespace: undefined });
  assert.equal(plan.installMode, 'upgrade-existing');
  assert.deepEqual(Object.keys(values(plan)).sort(), ['config', 'extraContainers', 'extraEnvs', 'extraVolumes']);
  const helm = plan.install.flatMap((s) => s.commands).find((cmd) => cmd.startsWith('helm upgrade'));
  assert.match(helm ?? '', /helm upgrade otel open-telemetry\/opentelemetry-collector[\s\S]*--reuse-values/);
});

test('otel-collector to Splunk: verify looks for exporter errors in place of compact text in the logs', async () => {
  const names = (await collectorPlan()).verify.map((p) => p.name);
  assert.ok(names.includes('splunk-hec-errors'));
  assert.ok(!names.includes('tenx-encoded-events'));
});

test('otel-collector to Splunk without compaction keeps its single exporter and no Splunk steps', async () => {
  const plan = await collectorPlan({ optimize: false, splunkHecToken: 'tok' });
  const v = values(plan);
  assert.equal(v.config.processors, undefined);
  assert.equal(v.extraEnvs, undefined);
  assert.ok(!v.extraContainers[0].args.includes('groupJoinLines'));
  assert.deepEqual(v.config.service.pipelines['logs/from-tenx'], { receivers: ['otlp/tenx'], exporters: ['splunk_hec'] });
  assert.ok(!plan.install.some((s) => s.title === 'Prepare Splunk'));
});

async function wizard(id: string, snap: DiscoverySnapshot, extra: Record<string, unknown>): Promise<string> {
  const { putSnapshot } = await import('../../src/lib/discovery/snapshot-store.js');
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  putSnapshot(snap);
  const out = await executeAdviseInstall(
    {
      snapshot_id: id,
      app: 'receiver',
      backends: ['prometheus'],
      backend_credentials: { prometheus: { secretName: 'prom-creds' } },
      airgapped: false,
      license_source: 'builtin',
      ...extra,
    } as never,
    {} as never,
  );
  const d = out.data as Record<string, unknown>;
  assert.equal(d.mode, 'plan');
  return String(d.markdown);
}

test('advise_install: an OTel Collector with log_destination splunk gets the Splunk compact plan with the splunk values', async () => {
  const md = await wizard('snap-otel-wizard', snapshot('snap-otel-wizard', { existingRelease: true }), {
    log_destination: 'splunk',
    splunk: { hec_url: 'https://splunk.example.com:8088/services/collector', compact_index: 'k8s_compact', field_profile: 'kubernetes-json' },
  });
  assert.match(md, /helm upgrade otel open-telemetry\/opentelemetry-collector/);
  assert.match(md, /- "groupJoinLines"\n\s+- "false"\n\s+- "@run\/fields\/kubernetes-json\.yaml"/);
  assert.match(md, /transform\/splunk:/);
  assert.match(md, /index: k8s_compact/);
  assert.match(md, /Store the HEC token in a Secret/);
});

test('advise_install: an OTel Collector with no log destination keeps the mock plan', async () => {
  const md = await wizard('snap-otel-mock', snapshot('snap-otel-mock', { existingRelease: true }), {});
  assert.doesNotMatch(md, /splunk_hec/);
  assert.doesNotMatch(md, /receiverOptimize/);
});

test('advise_install: log_destination splunk on another forwarder is refused with the setup page', async () => {
  const md = await wizard('snap-fb-splunk', snapshot('snap-fb-splunk', { existingRelease: true, forwarder: 'fluentbit' }), {
    forwarder: 'fluentbit',
    log_destination: 'splunk',
  });
  assert.match(md, /log_destination splunk plans the Receiver for the OpenTelemetry Collector, Cribl Stream and Cribl Edge, not fluentbit/);
  assert.match(md, /For Fluent Bit and Fluentd, the Log10x App setup page gives the outputs/);
  assert.doesNotMatch(md, /helm upgrade otel/);
});
