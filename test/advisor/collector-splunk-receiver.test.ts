/**
 * The Receiver beside the OpenTelemetry Collector, compacting for Splunk: the
 * engine arguments, the Collector's return pipeline to Splunk, the steps
 * before the rollout and after it, and the wizard path that reaches them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';

import { adviseInstallSchema } from '../../src/tools/advise-install.js';

import { buildReporterPlan } from '../../src/lib/advisor/reporter.js';
import type { AdvisePlan, PlanFile } from '../../src/lib/advisor/types.js';
import type { DiscoverySnapshot } from '../../src/lib/discovery/types.js';
import { SNAPSHOT_SCHEMA_VERSION } from '../../src/lib/discovery/types.js';

function snapshot(id: string, opts: { existingRelease?: boolean; forwarder?: 'otel-collector' | 'fluentbit' | 'vector' } = {}): DiscoverySnapshot {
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
  sourcetype: 'kube:container',
  fieldProfile: 'windows-security-xml' as const,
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

/** Helm's merge of values files: maps merge key by key, anything else is replaced. */
function helmMerge(base: any, overlay: any): any {
  if (base && overlay && typeof base === 'object' && typeof overlay === 'object' && !Array.isArray(base) && !Array.isArray(overlay)) {
    const out: any = { ...base };
    for (const [k, v] of Object.entries(overlay)) out[k] = k in base ? helmMerge(base[k], v) : v;
    return out;
  }
  return overlay;
}

// Before the recipe: the original sourcetype kept as tenx_sourcetype, and no
// index on a compact event other than the exporter's.
const SOURCETYPE_AND_INDEX_STATEMENTS = (sourcetype: string) => [
  'set(attributes["tenx_sourcetype"], resource.attributes["com.splunk.sourcetype"]) where attributes["tenx_tag"] == nil and resource.attributes["com.splunk.sourcetype"] != nil',
  'set(attributes["tenx_sourcetype"], attributes["com.splunk.sourcetype"]) where attributes["tenx_tag"] == nil and attributes["com.splunk.sourcetype"] != nil',
  `set(attributes["tenx_sourcetype"], ${JSON.stringify(sourcetype)}) where attributes["tenx_tag"] == nil and attributes["tenx_sourcetype"] == nil`,
  'delete_key(attributes, "com.splunk.index") where attributes["tenx_tag"] == nil',
];

// The statements of the "Sending to Splunk" recipe in the otel-collector forwarder doc,
// with the source and the host of an event read from a log file.
const RECIPE_LOG_STATEMENTS = [
  'delete_key(attributes, "com.splunk.sourcetype") where attributes["tenx_tag"] == nil',
  'set(attributes["tenx_time"], "sender") where attributes["tenx_tag"] == nil',
  'merge_maps(attributes, attributes["fields"], "upsert") where attributes["fields"] != nil',
  'delete_key(attributes, "fields")',
  'set(attributes["com.splunk.source"], attributes["log.file.path"]) where attributes["tenx_tag"] == nil and attributes["log.file.path"] != nil and attributes["com.splunk.source"] == nil and resource.attributes["com.splunk.source"] == nil',
  'set(attributes["host.name"], "${env:TENX_NODE_NAME}") where attributes["tenx_tag"] == nil and attributes["log.file.path"] != nil and attributes["host.name"] == nil and resource.attributes["host.name"] == nil',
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
    '@run/fields/windows-security-xml.yaml',
  ]);
});

test('otel-collector to Splunk: the return pipeline runs the recipe processor into an exporter of its own', async () => {
  const config = values(await collectorPlan()).config;
  const transform = config.processors['transform/splunk'];
  assert.equal(transform.error_mode, 'ignore');
  assert.deepEqual(transform.log_statements, [
    { context: 'log', statements: [...SOURCETYPE_AND_INDEX_STATEMENTS('kube:container'), ...RECIPE_LOG_STATEMENTS] },
    {
      context: 'resource',
      statements: ['delete_key(attributes, "com.splunk.sourcetype")', 'delete_key(attributes, "com.splunk.index")'],
    },
  ]);
  assert.equal(config.exporters.splunk_hec, undefined);
  assert.deepEqual(config.exporters['splunk_hec/tenx'], {
    token: '${env:SPLUNK_HEC_TOKEN}',
    endpoint: 'https://splunk.example.com:8088/services/collector',
    sourcetype: 'tenx_encoded',
    index: 'k8s_compact',
    retry_on_failure: { enabled: true, max_elapsed_time: 0 },
    sending_queue: { enabled: true, storage: 'file_storage/tenx', block_on_overflow: true },
  });
  assert.deepEqual(config.service.pipelines['logs/from-tenx'], {
    receivers: ['otlp/tenx'],
    processors: ['memory_limiter', 'transform/splunk'],
    exporters: ['splunk_hec/tenx'],
  });
});

test('otel-collector to Splunk: the Splunk queue is on disk for the pod\'s life, so a Collector restart keeps template records', async () => {
  const plan = await collectorPlan();
  const v = values(plan);
  assert.deepEqual(v.config.extensions['file_storage/tenx'], { directory: '/var/lib/otelcol/tenx-splunk-queue' });
  assert.deepEqual(v.config.service.extensions, ['health_check', 'file_storage/tenx']);
  assert.deepEqual(v.extraVolumeMounts, [{ name: 'tenx-splunk-queue', mountPath: '/var/lib/otelcol/tenx-splunk-queue' }]);
  assert.ok(v.extraVolumes.some((vol: any) => vol.name === 'tenx-splunk-queue' && vol.emptyDir !== undefined));
  assert.ok(plan.notes.some((n) => /restart the pod/.test(n) && /template record/.test(n)), plan.notes.join(' | '));
  const mock = values(await collectorPlan({ destination: 'mock', optimize: false }));
  assert.equal(mock.extraVolumeMounts, undefined);
  assert.ok(!mock.extraVolumes.some((vol: any) => vol.name === 'tenx-splunk-queue'));
});

test('otel-collector to Splunk: an existing splunk_hec exporter in the release lends none of its settings to the plan\'s', async () => {
  const user = parse(`
config:
  exporters:
    splunk_hec:
      token: "\${env:MY_SPLUNK_TOKEN}"
      endpoint: "https://splunk.corp:8088/services/collector"
      index: k8s_logs
      tls:
        insecure_skip_verify: true
      otel_attrs_to_hec_metadata:
        index: k8s.namespace.index
`);
  const merged = helmMerge(user, values(await collectorPlan())).config.exporters;
  assert.deepEqual(Object.keys(merged['splunk_hec/tenx']).sort(), ['endpoint', 'index', 'retry_on_failure', 'sending_queue', 'sourcetype', 'token']);
  assert.equal(merged.splunk_hec.index, 'k8s_logs');
});

test('otel-collector Reporter with destination splunk: no Splunk Secret in teardown or steps', async () => {
  const plan = await collectorPlan({ app: 'reporter', splunkHecToken: 'tok' });
  assert.ok(!plan.teardown.flatMap((s) => s.commands).some((c) => c.includes('splunk-hec-token')));
  assert.ok(!plan.install.some((s) => s.title === 'Store the HEC token'));
});

test('otel-collector to Splunk: index and sourcetype values render as YAML strings', async () => {
  for (const index of ['123', 'true', 'null']) {
    const config = values(await collectorPlan({ splunk: { ...SPLUNK, compactIndex: index, sourcetype: 'on' } })).config;
    assert.equal(config.exporters['splunk_hec/tenx'].index, index);
    assert.ok(config.processors['transform/splunk'].log_statements[0].statements.includes(
      'set(attributes["tenx_sourcetype"], "on") where attributes["tenx_tag"] == nil and attributes["tenx_sourcetype"] == nil',
    ));
  }
});

test('advise_install: splunk.compact_index refuses names Splunk or the app reserve', () => {
  for (const name of ['_internal', '-x', 'tenx_dml', 'Upper', 'my_kvstore']) {
    assert.equal(adviseInstallSchema.splunk.safeParse({ compact_index: name }).success, false, name);
  }
  for (const name of ['k8s_compact', '123', 'true']) {
    assert.equal(adviseInstallSchema.splunk.safeParse({ compact_index: name }).success, true, name);
  }
});

test('otel-collector to Splunk: the kubernetes-json profile is refused, since the Collector keeps pod metadata out of the line', async () => {
  const plan = await collectorPlan({ splunk: { ...SPLUNK, fieldProfile: 'kubernetes-json' } });
  assert.ok(plan.blockers.some((b) => /kubernetes-json/.test(b) && /attributes/.test(b)), plan.blockers.join(' | '));
});

test('otel-collector to Splunk: a sourcetype Splunk cannot carry is refused', async () => {
  for (const sourcetype of ['a b', "it's:json"]) {
    const { blockers } = await collectorPlan({ splunk: { ...SPLUNK, sourcetype } });
    assert.ok(blockers.some((b) => b.startsWith(`${JSON.stringify(sourcetype)} holds a character other than`)), blockers.join(' | '));
  }
  assert.deepEqual((await collectorPlan({ splunk: { ...SPLUNK, sourcetype: 'kube:container' } })).blockers, []);
});

test('otel-collector to Splunk: events go to the engine with one consumer and come back on a pipeline that cannot reach it', async () => {
  const config = values(await collectorPlan()).config;
  assert.equal(config.exporters['otlp/tenx'].endpoint, '127.0.0.1:4319');
  assert.equal(config.exporters['otlp/tenx'].sending_queue.num_consumers, 1);
  assert.equal(config.receivers['otlp/tenx'].protocols.grpc.endpoint, '127.0.0.1:24225');
  const { logs, 'logs/from-tenx': fromTenx } = config.service.pipelines;
  assert.deepEqual(logs.exporters, ['otlp/tenx']);
  assert.ok(!logs.receivers.includes('otlp/tenx'));
  assert.ok(!fromTenx.exporters.includes('otlp/tenx'));
});

test('otel-collector to Splunk: the Collector reads the HEC token from the Secret the plan creates first', async () => {
  const plan = await collectorPlan();
  assert.deepEqual(values(plan).extraEnvs, [
    { name: 'SPLUNK_HEC_TOKEN', valueFrom: { secretKeyRef: { name: 'splunk-hec-token', key: 'token' } } },
    { name: 'TENX_NODE_NAME', valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } } },
  ]);
  const titles = plan.install.map((s) => s.title);
  const prepare = titles.indexOf('Prepare Splunk');
  const secret = titles.indexOf('Store the HEC token');
  const write = titles.indexOf('Write the Helm values file');
  assert.ok(prepare >= 0 && secret > prepare && write > secret, titles.join(' | '));
  assert.match(plan.install[prepare].rationale, /`tenx_dml`/);
  assert.match(plan.install[prepare].rationale, /`k8s_compact`/);
  const cmd = plan.install[secret].commands.join('\n');
  assert.doesNotMatch(cmd, /--from-literal/);
  assert.equal(
    cmd,
    `read -rs T && [ -n "$T" ] && printf '%s' "$T" | kubectl create secret generic splunk-hec-token -n otel --from-file=token=/dev/stdin; unset T`,
  );
  assert.match(plan.install[secret].rationale, /own terminal/);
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
  assert.equal(v.config.exporters['splunk_hec/tenx'].endpoint, 'https://<splunk host>:8088/services/collector');
  assert.equal(v.config.exporters['splunk_hec/tenx'].index, '<compact index>');
  const statements: string[] = v.config.processors['transform/splunk'].log_statements[0].statements;
  assert.ok(!statements.some((st) => st.includes('<')), statements.join('\n'));
  assert.ok(!statements.some((st) => st.includes('attributes["tenx_sourcetype"] == nil')));
  assert.ok(statements.some((st) => st.startsWith('set(attributes["tenx_sourcetype"], resource.attributes["com.splunk.sourcetype"])')));
  assert.deepEqual(plan.blockers, []);
  assert.match(plan.install.find((s) => s.title === 'Prepare Splunk')!.rationale, /`<compact index>`/);
});

test('otel-collector to Splunk: an upgrade keeps the release and adds only the overlay', async () => {
  const plan = await collectorPlan({ snapshot: snapshot('snap-otel-splunk-up', { existingRelease: true }), releaseName: undefined, namespace: undefined });
  assert.equal(plan.installMode, 'upgrade-existing');
  assert.deepEqual(Object.keys(values(plan)).sort(), ['config', 'extraContainers', 'extraEnvs', 'extraVolumeMounts', 'extraVolumes', 'image']);
  const helm = plan.install.flatMap((s) => s.commands).find((cmd) => cmd.startsWith('helm upgrade'));
  assert.match(helm ?? '', /helm upgrade otel open-telemetry\/opentelemetry-collector[\s\S]*--reuse-values/);
});

test('otel-collector to Splunk: verify needs records sent by the Splunk exporter, and looks for its errors', async () => {
  const verify = (await collectorPlan()).verify;
  const names = verify.map((p) => p.name);
  assert.ok(names.includes('splunk-hec-errors'));
  assert.ok(!names.includes('tenx-encoded-events'));
  const sent = verify.find((p) => p.name === 'splunk-hec-sent');
  assert.ok(sent, names.join(' | '));
  assert.equal(sent!.expectOutput, 'splunk_hec/tenx');
  assert.match(sent!.commands.join('\n'), /:8888\/proxy\/metrics/);
  assert.match(sent!.commands.join('\n'), /otelcol_exporter_sent_log_records/);
  assert.match(sent!.commands.join('\n'), /\$NF > 0/);
  const failed = verify.find((p) => p.name === 'splunk-hec-failed');
  assert.ok(failed, names.join(' | '));
  assert.match(failed!.commands.join('\n'), /otelcol_exporter_send_failed_log_records/);
  assert.match(failed!.commands.join('\n'), /exporter="splunk_hec\\\/tenx"/);
  assert.equal(failed!.expectOutput, 'no failed records');
  assert.match(failed!.commands.join('\n'), /"no exporter metrics"/);
  const expanded = verify.find((p) => p.name === 'splunk-expanded');
  assert.ok(expanded, names.join(' | '));
  const search = expanded!.commands.join('\n');
  assert.match(search, /index=k8s_compact/);
  assert.match(search, /`tx`/);
  assert.match(search, /tenx_expand_refused/);
  assert.match(search, /:8089\/services\/search\/jobs\/export/);
  assert.equal(expanded!.expectOutput, 'all expanded');
});

test('otel-collector to Splunk: teardown deletes the HEC token Secret', async () => {
  const cmds = (await collectorPlan()).teardown.flatMap((s) => s.commands);
  assert.ok(cmds.includes('kubectl -n otel delete secret splunk-hec-token --ignore-not-found'), cmds.join('\n'));
  const mock = (await collectorPlan({ destination: 'mock', optimize: false })).teardown.flatMap((s) => s.commands);
  assert.ok(!mock.some((c) => c.includes('splunk-hec-token')));
});

test('Receiver plans: teardown deletes the policy ConfigMap, Role and RoleBinding, and checks them by name', async () => {
  const deletes = [
    'kubectl -n otel delete configmap log10x-action-intent --ignore-not-found',
    'kubectl -n otel delete role,rolebinding log10x-policy-reader --ignore-not-found',
  ];
  const named = 'configmap/log10x-action-intent role/log10x-policy-reader rolebinding/log10x-policy-reader';
  for (const plan of [await collectorPlan(), await collectorPlan({ destination: 'mock', optimize: false })]) {
    const cmds = plan.teardown.find((s) => s.title === 'Delete the cluster objects the plan created')!.commands;
    for (const c of deletes) assert.ok(cmds.includes(c), cmds.join('\n'));
    const check = plan.teardown.find((s) => s.title === 'Verify the release and its objects are gone')!.commands;
    assert.ok(check.some((c) => c.includes(named) && c.endsWith('--ignore-not-found')), check.join('\n'));
  }
  const reporter = await collectorPlan({ app: 'reporter', destination: undefined, optimize: false });
  assert.ok(!reporter.teardown.flatMap((s) => s.commands).some((c) => c.includes('log10x-policy-reader')));
});

test('otel-collector to Splunk without compaction keeps its single exporter and no Splunk steps', async () => {
  const plan = await collectorPlan({ optimize: false, splunkHecToken: 'tok' });
  const v = values(plan);
  assert.equal(v.config.processors, undefined);
  assert.equal(v.extraEnvs, undefined);
  assert.deepEqual(v.extraContainers[0].args.slice(-2), ['groupJoinLines', 'false']);
  assert.deepEqual(v.config.service.pipelines['logs/from-tenx'], { receivers: ['otlp/tenx'], exporters: ['splunk_hec'] });
  assert.ok(!plan.install.some((s) => s.title === 'Prepare Splunk'));
  assert.ok(!plan.teardown.flatMap((s) => s.commands).some((c) => c.includes('splunk-hec-token')));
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
    splunk: { hec_url: 'https://splunk.example.com:8088/services/collector', compact_index: 'k8s_compact', sourcetype: 'kube:container', field_profile: 'windows-security-xml' },
  });
  assert.match(md, /helm upgrade otel open-telemetry\/opentelemetry-collector/);
  assert.match(md, /- "groupJoinLines"\n\s+- "false"\n\s+- "@run\/fields\/windows-security-xml\.yaml"/);
  assert.match(md, /transform\/splunk:/);
  assert.match(md, /index: "k8s_compact"/);
  assert.match(md, /set\(attributes\["tenx_sourcetype"\], "kube:container"\)/);
  assert.match(md, /Store the HEC token/);
});

test('advise_install: the splunk values carry to the next call of the same session', async () => {
  const id = 'snap-otel-memory';
  const snap = snapshot(id, { existingRelease: true });
  await wizard(id, snap, {
    log_destination: 'splunk',
    splunk: { hec_url: 'https://splunk.example.com:8088/services/collector', compact_index: 'k8s_compact', sourcetype: 'kube:container' },
  });
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  const out = await executeAdviseInstall({ snapshot_id: id, splunk: { compact_index: 'k8s_compact2' } } as never, {} as never);
  const md = String((out.data as Record<string, unknown>).markdown);
  assert.match(md, /index: "k8s_compact2"/);
  assert.match(md, /endpoint: "https:\/\/splunk\.example\.com:8088\/services\/collector"/);
  assert.match(md, /set\(attributes\["tenx_sourcetype"\], "kube:container"\)/);
});

test('advise_install: a refused kubernetes-json profile leaves the session, so the next call plans', async () => {
  const id = 'snap-otel-k8sjson';
  const snap = snapshot(id, { existingRelease: true });
  const first = await wizard(id, snap, { log_destination: 'splunk', splunk: { compact_index: 'k8s_compact', field_profile: 'kubernetes-json' } });
  assert.match(first, /kubernetes-json/);
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  const out = await executeAdviseInstall({ snapshot_id: id } as never, {} as never);
  const md = String((out.data as Record<string, unknown>).markdown);
  assert.doesNotMatch(md, /`kubernetes-json` field profile/);
  assert.match(md, /helm upgrade otel/);
  assert.match(md, /index: "k8s_compact"/);
});

test('advise_install: a refused sourcetype leaves the session, so the next call plans', async () => {
  const id = 'snap-otel-badsourcetype';
  const snap = snapshot(id, { existingRelease: true });
  const first = await wizard(id, snap, { log_destination: 'splunk', splunk: { compact_index: 'k8s_compact', sourcetype: 'a b' } });
  assert.match(first, /"a b" holds a character other than/);
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  const out = await executeAdviseInstall({ snapshot_id: id } as never, {} as never);
  const md = String((out.data as Record<string, unknown>).markdown);
  assert.doesNotMatch(md, /holds a character other than/);
  assert.match(md, /helm upgrade otel/);
  assert.match(md, /index: "k8s_compact"/);
});

test('advise_install: splunk values without log_destination splunk are refused, not ignored', async () => {
  const md = await wizard('snap-otel-nodest', snapshot('snap-otel-nodest', { existingRelease: true }), {
    splunk: { compact_index: 'k8s_compact' },
  });
  assert.match(md, /`splunk` values apply with `log_destination: "splunk"`/);
  assert.doesNotMatch(md, /helm upgrade otel/);
});

test('advise_install: an OTel Collector with no log destination keeps the mock plan', async () => {
  const md = await wizard('snap-otel-mock', snapshot('snap-otel-mock', { existingRelease: true }), {});
  assert.doesNotMatch(md, /splunk_hec/);
  assert.doesNotMatch(md, /receiverOptimize/);
});

test('advise_install: log_destination splunk on another forwarder is refused', async () => {
  const md = await wizard('snap-vector-splunk', snapshot('snap-vector-splunk', { existingRelease: true, forwarder: 'vector' }), {
    forwarder: 'vector',
    log_destination: 'splunk',
  });
  assert.match(md, /log_destination splunk plans the Receiver for Fluent Bit, Fluentd, the OpenTelemetry Collector, Cribl Stream and Cribl Edge, not vector/);
  assert.doesNotMatch(md, /helm upgrade otel/);
});

test('otel-collector to Splunk: a step sets the contrib image, and a new release also gets the chart mode and log collection', async () => {
  const fresh = await collectorPlan();
  assert.equal(fresh.installMode, 'fresh-release');
  const v = values(fresh);
  assert.deepEqual(v.image, { repository: 'otel/opentelemetry-collector-contrib' });
  assert.equal(v.mode, 'daemonset');
  assert.deepEqual(v.presets, { logsCollection: { enabled: true } });
  const titles = fresh.install.map((s) => s.title);
  const image = titles.indexOf('Set the Collector image');
  assert.ok(image >= 0 && image < titles.indexOf('Write the Helm values file'), titles.join(' | '));
  assert.match(fresh.install[image].rationale, /`image\.repository: otel\/opentelemetry-collector-contrib`/);
  assert.match(fresh.install[image].rationale, /`mode: daemonset`/);

  const up = await collectorPlan({ snapshot: snapshot('snap-otel-image-up', { existingRelease: true }), releaseName: undefined, namespace: undefined });
  const uv = values(up);
  assert.deepEqual(uv.image, { repository: 'otel/opentelemetry-collector-contrib' });
  assert.equal(uv.mode, undefined);
  assert.equal(uv.presets, undefined);
  const step = up.install.find((s) => s.title === 'Set the Collector image')!;
  assert.match(step.commands.join('\n'), /kubectl -n otel get pods -l app\.kubernetes\.io\/instance=otel -o jsonpath=/);
  assert.doesNotMatch(step.rationale, /mode: daemonset/);
});

test('otel-collector, new release to any destination: the values set the chart mode and an image', async () => {
  const v = values(await collectorPlan({ destination: 'mock', optimize: false }));
  assert.equal(v.mode, 'daemonset');
  assert.deepEqual(v.image, { repository: 'otel/opentelemetry-collector-contrib' });
});

test('otel-collector to Splunk: a result probe shows one compact event beside its expansion and the license bytes beside the expanded size', async () => {
  const probe = (await collectorPlan()).verify.find((p) => p.name === 'splunk-result');
  assert.ok(probe);
  const searches = [...probe!.commands.at(-1)!.matchAll(/search='(.*?)'(?= &&|$)/gm)].map((m) => m[1]);
  assert.deepEqual(searches, [
    'search index=k8s_compact NOT sourcetype=hec_token_check earliest=-60m | head 1 | eval compact=_raw | table _time compact | appendcols [search earliest=-60m `tx` index=k8s_compact | head 1 | eval expanded=_raw | table expanded]',
    'search earliest=-60m `tx` index=k8s_compact | stats count as events sum(eval(len(_raw))) as original_chars | appendcols [search index=k8s_compact NOT sourcetype=hec_token_check earliest=-60m | stats sum(eval(len(_raw))) as compact_chars] | appendcols [search index=tenx_dml NOT sourcetype=hec_token_check earliest=-60m | stats sum(eval(len(_raw))) as template_chars] | appendcols [search index=_internal source=*license_usage.log type=Usage (idx=k8s_compact OR idx=tenx_dml) earliest=-60m | stats sum(b) as license_bytes] | fillnull value=0 | eval events_smaller_pct=if(original_chars>0, round(100*(1-compact_chars/original_chars), 1), null()), smaller_pct_with_templates=if(original_chars>0, round(100*(1-(compact_chars+template_chars)/original_chars), 1), null()), verdict=if(events>0 AND compact_chars>0, "measured", "no figure")',
  ]);
  assert.equal(probe!.expectOutput, 'measured');
  assert.doesNotMatch(probe!.question, /What did the test save|curl asks/);
  assert.equal(probe!.question, 'How much smaller is the last hour of events in Splunk? The last row reads `measured`, and `events_smaller_pct` gives the answer in percent. `license_bytes` is what Splunk counted against the license.');
  const comment = probe!.commands.filter((l) => l.startsWith('# ')).join('\n');
  for (const column of ['original_chars', 'compact_chars', 'template_chars', 'license_bytes', 'events_smaller_pct', 'smaller_pct_with_templates']) {
    assert.match(comment, new RegExp(column), column);
  }
  const verify = (await collectorPlan()).verify;
  assert.equal(verify[verify.length - 1].name, 'splunk-result');
});

test('otel-collector to Splunk: reader-facing text glosses its terms and names each thing one way', async () => {
  const plan = await collectorPlan();
  const mine = plan.install.filter((s) => ['Prepare Splunk', 'Install the Log10x App', 'Store the HEC token', 'Set the Collector image'].includes(s.title));
  assert.equal(mine.length, 4);
  for (const s of mine) {
    assert.ok(s.title.split(' ').length <= 6, s.title);
    const sentences = s.rationale.replace(/https?:\/\/\S+/g, 'URL').split(/(?<=\.)\s+(?=[A-Z`])/).filter((x) => x.trim().length > 0);
    assert.ok(sentences.length <= 3, `${s.title}: ${sentences.length} sentences`);
  }
  const text = [
    ...mine.map((s) => s.rationale),
    ...plan.verify.map((p) => p.question),
    ...plan.notes.filter((n) => /template record/.test(n)),
  ].join('\n');
  assert.doesNotMatch(text, /sidecar|\bshell\b|OTel Collector/i);
  assert.doesNotMatch(text, /\bTenx\b/);
  const prepare = mine.find((s) => s.title === 'Prepare Splunk')!.rationale;
  assert.match(prepare, /The Log10x Receiver, which the plan adds to each OpenTelemetry Collector pod,/);
  assert.match(prepare, /template record/);
  assert.match(prepare, /as a compact event, its own values/);
  const app = mine.find((s) => s.title === 'Install the Log10x App')!.rationale;
  assert.match(app, /^The Log10x App from Splunkbase rebuilds the original events/);
  const expanded = plan.verify.find((p) => p.name === 'splunk-expanded')!.question;
  assert.match(expanded, /`tx` search macro .+\? .+ The Log10x App's macro rebuilds/);
  const values = planFiles(plan).find((f) => f.path.endsWith('-values.yaml'))!.contents;
  assert.doesNotMatch(values.split('\n').filter((l) => l.trim().startsWith('#')).join('\n'), /log10x sidecar|the sidecar\b|\bLog10x (listens|answers|returns|is unreachable)/);
});

test('otel-collector to Splunk: every tx search puts tx in the base search, with its time terms before it', async () => {
  const plan = await collectorPlan();
  const texts = [...plan.verify.flatMap((p) => p.commands), ...plan.notes, ...plan.install.flatMap((s) => [s.rationale, ...s.commands])];
  const withTx = texts.filter((t) => t.includes('`tx`') && /search/.test(t));
  assert.ok(withTx.length >= 3, String(withTx.length));
  for (const t of texts) {
    assert.doesNotMatch(t, /\|\s*`tx`/, t);
    assert.doesNotMatch(t, /`tx`[^|\]]*\b(earliest|latest)=/, t);
  }
  const expanded = plan.verify.find((p) => p.name === 'splunk-expanded')!.commands.at(-1)!;
  assert.match(expanded, /search='search earliest=-60m latest=-10m `tx` index=k8s_compact \| head 1000 \|/);
});

test('otel-collector to Splunk: Prepare Splunk names the compact index in the app\'s tenx-events macro', async () => {
  const app = (await collectorPlan()).install.find((s) => s.title === 'Install the Log10x App')!.rationale;
  assert.match(app, /set the app's `tenx-events` macro to `index=k8s_compact \(sourcetype::tenx_encoded OR tenx_sourcetype::\*\)`, or add this index with OR if the macro already names one, since `tx` reads only the indexes that macro names\./);
});

test('otel-collector to Splunk: teardown names what stays on the Splunk side', async () => {
  const step = (await collectorPlan()).teardown.find((s) => s.title === 'Remove the Splunk side');
  assert.ok(step);
  for (const part of ['`tenx_dml`', '`k8s_compact`', 'HEC token', 'Log10x App', '`tenx-events`']) assert.ok(step!.rationale.includes(part), part);
  const mock = (await collectorPlan({ destination: 'mock', optimize: false })).teardown;
  assert.ok(!mock.some((s) => s.title === 'Remove the Splunk side'));
});

test('otel-collector to Splunk: every verify question is a question, and every probe has an expected output', async () => {
  for (const p of (await collectorPlan()).verify) {
    assert.match(p.question, /^[^?]+\?( [A-Z][^?]+\.)?$/, p.name);
    assert.ok(p.expectOutput, p.name);
  }
});

test('otel-collector to Splunk: the verify commands run in bash as rendered', async () => {
  for (const p of (await collectorPlan()).verify) {
    for (const command of p.commands) {
      assert.doesNotMatch(command, /<splunk/, p.name);
      const check = spawnSync('bash', ['-n', '-c', command], { encoding: 'utf8' });
      assert.equal(check.status, 0, `${p.name}: ${check.stderr}`);
    }
  }
});

test('otel-collector to Splunk: the metrics and log probes fail when no Collector pod answers', async () => {
  const kubectl = 'kubectl() { return 1; }\n';
  const { verify } = await collectorPlan();
  for (const name of ['sidecar-alive', 'pipeline-wired', 'splunk-hec-sent', 'splunk-hec-failed', 'splunk-hec-errors']) {
    const probe = verify.find((p) => p.name === name)!;
    const out = spawnSync('bash', ['-c', kubectl + probe.commands.join('\n')], { encoding: 'utf8' }).stdout;
    assert.doesNotMatch(out, new RegExp(probe.expectOutput!), name);
  }
});

test('otel-collector to Splunk: every Splunk step carries commands, and the token command stands alone', async () => {
  for (const plan of [await collectorPlan(), await collectorPlan({ snapshot: snapshot('snap-otel-cmds', { existingRelease: true }), releaseName: undefined, namespace: undefined })]) {
    const commands = (title: string) => plan.install.find((s) => s.title === title)!.commands;
    for (const title of ['Prepare Splunk', 'Install the Log10x App', 'Store the HEC token', 'Set the Collector image']) assert.ok(commands(title).length > 0, title);
    assert.equal(commands('Store the HEC token').length, 1);
    assert.equal(commands('Store the HEC token')[0].split('\n').length, 1);
    assert.ok(commands('Prepare Splunk').includes('#    k8s_compact and tenx_dml.'));
    for (const index of ['k8s_compact', 'tenx_dml']) {
      assert.ok(commands('Prepare Splunk').some((c) => c.startsWith('curl -k https://localhost:8088/') && c.includes(`"index":"${index}"`)), index);
    }
    assert.ok(commands('Install the Log10x App').some((c) => c.includes('index=k8s_compact (sourcetype::tenx_encoded OR tenx_sourcetype::*)')));
    const teardown = plan.teardown.find((s) => s.title === 'Remove the Splunk side')!;
    assert.equal(teardown.commands.at(-1), `rm -rf "\${SPLUNK_HOME:?}/etc/apps/tenx-for-splunk" && find "$SPLUNK_HOME/etc/users" -type d -name tenx-for-splunk -prune -exec rm -rf {} + && "$SPLUNK_HOME/bin/splunk" restart && find "$SPLUNK_HOME/var/log/splunk" -name 'tenx_*.log*' -delete`);
    assert.ok(commands('Install the Log10x App').includes('tar -xzf tenx-for-splunk-<version>.tar.gz -C "${SPLUNK_HOME:?}/etc/apps" && "$SPLUNK_HOME/bin/splunk" restart'));
    assert.ok(commands('Install the Log10x App').some((c) => c.includes('(index=<existing index> OR index=k8s_compact) (sourcetype::tenx_encoded OR tenx_sourcetype::*)')));
    for (const { title, commands: block } of [...plan.install, ...plan.teardown]) {
      assert.ok(!block.some((c) => /splunk (install|remove) app|-u admin/.test(c)), title);
    }
    for (const { name, commands: block } of plan.verify) {
      const asking = block.findIndex((c) => c.startsWith('curl '));
      assert.ok(asking === -1 || asking === block.length - 1, name);
    }
  }
});

test('otel-collector to Splunk: the exporter log probe counts errors and passes over retries', async () => {
  const probe = (await collectorPlan()).verify.find((p) => p.name === 'splunk-hec-errors')!;
  const component = '{"otelcol.component.id": "splunk_hec/tenx"}';
  const run = (line: string) =>
    spawnSync('bash', ['-c', `kubectl() { printf '%s\\n' "$LINE"; }\n${probe.commands.join('\n')}`], { encoding: 'utf8', env: { ...process.env, LINE: line } }).stdout;
  assert.match(run(`t\tinfo\tinternal/retry_sender.go:136\tExporting failed. Will retry the request after interval.\t${component} "error": "503"`), /^no errors$/m);
  assert.doesNotMatch(run(`t\terror\tinternal/queue_sender.go:57\tExporting failed. Dropping data.\t${component}`), /no errors/);
});

test('otel-collector: the log files of the release\'s own pods are left out, whatever the destination', async () => {
  for (const destination of ['splunk', 'mock', 'datadog'] as const) {
    const v = values(await collectorPlan({ destination, optimize: destination === 'splunk' }));
    assert.deepEqual(v.config.receivers.filelog.exclude, ['/var/log/pods/otel_*/opentelemetry-collector/*.log', '/var/log/pods/otel_*/log10x/*.log'], destination);
  }
});

test('otel-collector to Splunk: the expansion check has a verdict of its own while no event is old enough', async () => {
  const probe = (await collectorPlan()).verify.find((p) => p.name === 'splunk-expanded')!;
  assert.match(probe.commands.at(-1)!, /eval verdict=case\(events==0, "no event that old yet", refused==0, "all expanded", true\(\), refused\." of "\.events\." refused"\) \| fields verdict'$/);
  assert.match(probe.commands[0], /While none is that old, it reads `no event that old yet`\.$/);
  assert.doesNotMatch('no event that old yet', new RegExp(probe.expectOutput!));
});
