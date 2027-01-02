/**
 * The Receiver beside each Worker of a Cribl Stream Worker Group and each
 * Edge Node of a Cribl Edge Fleet: the chart values, the Cribl objects for the
 * Leader, the Splunk step, detection, and the wizard path that reaches them.
 */

import '../helpers/no-aws.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, parseAllDocuments } from 'yaml';

import { buildReporterPlan } from '../../src/lib/advisor/reporter.js';
import { RECEIVER_FORWARDER_SPECS } from '../../src/lib/advisor/reporter-forwarders.js';
import { criblObjectFiles } from '../../src/lib/advisor/cribl.js';
import { classifyForwarderImage } from '../../src/lib/discovery/forwarder-detect.js';
import { EDGE_MANIFEST_IMAGE } from '../../src/lib/runtime-image.js';
import type { AdvisePlan, PlanFile } from '../../src/lib/advisor/types.js';
import type { DiscoverySnapshot } from '../../src/lib/discovery/types.js';
import { SNAPSHOT_SCHEMA_VERSION } from '../../src/lib/discovery/types.js';

function snapshot(id: string, opts: { existingRelease?: boolean } = {}): DiscoverySnapshot {
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    snapshotId: id,
    startedAt: '2026-12-01T00:00:00Z',
    finishedAt: '2026-12-01T00:01:00Z',
    kubectl: {
      available: true,
      context: 'test',
      namespaces: ['cribl'],
      probedNamespaces: ['cribl'],
      forwarders: [
        {
          kind: 'cribl-stream',
          namespace: 'cribl',
          workloadKind: 'Deployment',
          workloadName: 'wg-logstream-workergroup',
          image: 'cribl/cribl:4.21.2',
          containerName: 'logstream-workergroup',
          labels: { 'app.kubernetes.io/instance': 'wg', 'helm.sh/chart': 'logstream-workergroup-4.21.2' },
          readyReplicas: 2,
        },
      ],
      helmReleases: opts.existingRelease
        ? [{ name: 'wg', namespace: 'cribl', chart: 'logstream-workergroup-4.21.2', status: 'deployed' } as never]
        : [],
      log10xApps: [],
      storageClasses: [],
      ingressClasses: [],
      backendAgents: [],
      serviceAccountIrsa: [],
    },
    aws: { available: false, s3Buckets: [], sqsQueues: [], cwLogGroups: [] },
    recommendations: { suggestedNamespace: 'cribl', alreadyInstalled: {}, existingForwarder: 'cribl-stream' },
    probeLog: [],
  };
}

const CRIBL = {
  compactIndex: 'win_compact',
  sourceFilter: "sourcetype=='XmlWinEventLog'",
  splunkDestination: 'splunk_hec',
  fieldProfile: 'windows-security-xml' as const,
};

async function criblPlan(extra: Partial<Parameters<typeof buildReporterPlan>[0]> = {}): Promise<AdvisePlan> {
  return buildReporterPlan({
    snapshot: snapshot('snap-cribl'),
    app: 'receiver',
    forwarder: 'cribl-stream',
    releaseName: 'wg',
    namespace: 'cribl',
    destination: 'splunk',
    optimize: true,
    builtinLicense: true,
    cribl: CRIBL,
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

function sidecar(v: any): any {
  assert.equal(v.extraContainers.length, 1);
  return v.extraContainers[0];
}

test('cribl-stream spec: the Worker Group chart, the log10x container, the release selector', () => {
  const spec = RECEIVER_FORWARDER_SPECS['cribl-stream'];
  assert.equal(spec.chartRef, 'cribl/logstream-workergroup');
  assert.equal(spec.helmRepo, 'https://criblio.github.io/helm-charts');
  assert.equal(spec.helmRepoAlias, 'cribl');
  assert.equal(spec.primaryContainerName, 'log10x');
  assert.equal(spec.hasTenxSidecar, true);
  assert.equal(spec.selectorLabel('wg'), 'app.kubernetes.io/instance=wg');
});

test('cribl-stream values: one log10x container on the pinned image with the Splunk compact args and the profile last', async () => {
  const plan = await criblPlan();
  assert.deepEqual(plan.blockers, []);
  const c = sidecar(values(plan));
  assert.equal(c.name, 'log10x');
  assert.equal(c.image, EDGE_MANIFEST_IMAGE);
  assert.deepEqual(c.args, [
    '@run/input/forwarder/otel-collector',
    '@apps/receiver',
    'receiverOptimize', 'true',
    'varMaxRecurIndexes', '0',
    'timestampZone', 'UTC',
    'timestampMaxPerObject', '1',
    'groupJoinLines', 'false',
    '@run/fields/windows-security-xml.yaml',
  ]);
  assert.deepEqual(c.resources, { requests: { cpu: '500m', memory: '512Mi' }, limits: { memory: '1Gi' } });
  assert.equal(c.securityContext.runAsNonRoot, true);
  assert.ok(c.env.some((e: any) => e.name === 'K8S_CONFIGMAP'), 'the policy pull env is missing');
});

test('cribl-stream values: no field profile leaves groupJoinLines false as the last option', async () => {
  const c = sidecar(values(await criblPlan({ cribl: { ...CRIBL, fieldProfile: undefined } })));
  assert.deepEqual(c.args.slice(-2), ['groupJoinLines', 'false']);
  assert.ok(!c.args.some((a: string) => a.startsWith('@run/fields/')));
});

test('cribl-stream values: metric backends load before the receiver options', async () => {
  const c = sidecar(values(await criblPlan({ backends: ['prometheus'] })));
  assert.deepEqual(c.args.slice(0, 3), ['@run/input/forwarder/otel-collector', '@apps/receiver', '@run/output/metric/prometheus']);
  assert.ok(c.env.some((e: any) => e.name === 'PROMETHEUS_REMOTE_WRITE_URL'));
});

test('cribl-stream values: a fresh release carries the Leader placeholders, an upgrade only extraContainers', async () => {
  const fresh = values(await criblPlan());
  assert.deepEqual(Object.keys(fresh).sort(), ['config', 'extraContainers']);
  assert.deepEqual(fresh.config, { host: '<leader host>', group: '<worker group>', token: '<leader auth token>' });

  const upgradePlan = await criblPlan({ snapshot: snapshot('snap-cribl-up', { existingRelease: true }), releaseName: undefined });
  assert.equal(upgradePlan.installMode, 'upgrade-existing');
  assert.deepEqual(Object.keys(values(upgradePlan)), ['extraContainers']);
  const helm = upgradePlan.install.flatMap((s) => s.commands).find((cmd) => cmd.startsWith('helm upgrade'));
  assert.match(helm ?? '', /helm upgrade wg cribl\/logstream-workergroup[\s\S]*--reuse-values/);
});

test('cribl-stream values: a licence reaches the sidecar through extraSecretMounts', async () => {
  const v = values(await criblPlan({ builtinLicense: false, licenseJwt: 'eyJ.a.b', isDemoLicense: false }));
  const c = sidecar(v);
  assert.deepEqual(v.extraSecretMounts, [
    { name: 'tenx-license', secretName: 'log10x-license', mountPath: '/etc/tenx/license', defaultMode: 288, readOnly: true },
  ]);
  assert.deepEqual(c.volumeMounts, [
    { name: 'tenx-license', mountPath: '/etc/tenx/license/license.jwt', subPath: 'license-jwt', readOnly: true },
  ]);
  assert.ok(c.env.some((e: any) => e.name === 'TENX_LICENSE_FILE' && e.value === '/etc/tenx/license/license.jwt'));
});

test('cribl-stream plan: Splunk and the Leader objects follow the rollout, with the given values filled in', async () => {
  const plan = await criblPlan();
  const titles = plan.install.map((s) => s.title);
  const rollout = titles.findIndex((t) => t.startsWith('Wait for the '));
  assert.ok(rollout >= 0);
  assert.deepEqual(titles.slice(rollout + 1), ['Prepare Splunk', 'Add the Log10x objects to the Worker Group on the Leader']);

  const splunk = plan.install[rollout + 1];
  assert.match(splunk.rationale, /`tenx_dml`/);
  assert.match(splunk.rationale, /`win_compact`/);
  assert.match(splunk.rationale, /`splunk_hec`/);

  const files = plan.install[rollout + 2].files ?? [];
  assert.deepEqual(files.map((f) => f.path), [
    'cribl/inputs.yml',
    'cribl/outputs.yml',
    'cribl/pipelines/to_tenx/conf.yml',
    'cribl/pipelines/from_tenx/conf.yml',
    'cribl/pipelines/route.yml',
  ]);
  const byPath = Object.fromEntries(files.map((f) => [f.path, parse(f.contents)]));
  assert.equal(byPath['cribl/inputs.yml'].inputs.from_tenx.port, 24225);
  assert.equal(byPath['cribl/inputs.yml'].inputs.from_tenx.extractLogs, true);
  assert.equal(byPath['cribl/outputs.yml'].outputs.to_tenx.endpoint, '127.0.0.1:4317');
  assert.equal(byPath['cribl/outputs.yml'].outputs.to_tenx.preserveNativeAnyValue, true);
  const toTenx = byPath['cribl/pipelines/to_tenx/conf.yml'].functions;
  assert.deepEqual(toTenx.map((f: any) => f.id), ['code', 'otlp_logs']);
  assert.equal(toTenx[1].conf.preserveNativeAnyValue, true);
  assert.match(byPath['cribl/pipelines/from_tenx/conf.yml'].functions[0].conf.code, /index: 'win_compact',/);
  const routes = byPath['cribl/pipelines/route.yml'].routes;
  assert.deepEqual(routes.map((r: any) => r.id), ['from_tenx', 'to_tenx']);
  assert.equal(routes[0].filter, "__inputId=='open_telemetry:from_tenx'");
  assert.equal(routes[0].output, 'splunk_hec');
  assert.equal(routes[1].filter, "sourcetype=='XmlWinEventLog'");
  assert.ok(routes.every((r: any) => r.final === true));
});

test('cribl objects: values left out stay the recipe placeholders', () => {
  const files = criblObjectFiles();
  const from = files.find((f) => f.path === 'cribl/pipelines/from_tenx/conf.yml')!.contents;
  assert.match(from, /index: '<compact index>',/);
  const route = files.find((f) => f.path === 'cribl/pipelines/route.yml')!.contents;
  assert.match(route, /output: <Splunk HEC Destination>\n/);
  assert.match(route, /filter: <filter of the chosen sources, such as sourcetype=='XmlWinEventLog'>\n/);
  for (const f of files) assert.equal(parseAllDocuments(f.contents).every((d) => d.errors.length === 0), true, f.path);
});

test('cribl-stream plan: Splunk compact only, and no HEC token asked of the plan', async () => {
  const mock = await criblPlan({ destination: 'mock', optimize: false });
  assert.ok(mock.blockers.some((b) => b.includes('destination=splunk with optimize=true')), mock.blockers.join('\n'));
  assert.equal(mock.install.length, 0);

  const splunk = await criblPlan();
  assert.ok(!splunk.blockers.some((b) => b.includes('splunk_hec_token')));
});

test('cribl-stream verify probes target the log10x container', async () => {
  const plan = await criblPlan();
  const cmds = plan.verify.flatMap((p) => p.commands).join('\n');
  assert.match(cmds, /log10x ready=/);
  assert.match(cmds, /app\.kubernetes\.io\/instance=wg/);
});

test('detection: a cribl/cribl workload is a Stream Worker Group only under the workergroup chart', () => {
  assert.equal(classifyForwarderImage('cribl/cribl:4.21.2', { 'helm.sh/chart': 'logstream-workergroup-4.21.2' }), 'cribl-stream');
  assert.equal(classifyForwarderImage('docker.io/cribl/cribl:4.21.2', { 'app.kubernetes.io/name': 'logstream-workergroup' }), 'cribl-stream');
  assert.equal(classifyForwarderImage('cribl/cribl:4.21.2', {}, 'logstream-workergroup-4.21.2'), 'cribl-stream');
  assert.equal(classifyForwarderImage('cribl/cribl:4.21.2', { 'helm.sh/chart': 'logstream-leader-4.21.2' }), 'unknown');
  assert.equal(classifyForwarderImage('cribl/cribl:4.21.2'), 'unknown');
});

test('advise_install: a detected Cribl Worker Group gets the Splunk compact plan with the cribl values', async () => {
  const { putSnapshot } = await import('../../src/lib/discovery/snapshot-store.js');
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  putSnapshot(snapshot('snap-cribl-wizard', { existingRelease: true }));
  const out = await executeAdviseInstall(
    {
      snapshot_id: 'snap-cribl-wizard',
      app: 'receiver',
      backends: ['prometheus'],
      backend_credentials: { prometheus: { secretName: 'prom-creds' } },
      airgapped: false,
      license_source: 'builtin',
      cribl: { compact_index: 'win_compact', source_filter: "sourcetype=='XmlWinEventLog'", splunk_destination: 'splunk_hec', field_profile: 'windows-security-xml' },
    } as never,
    {} as never,
  );
  const d = out.data as Record<string, unknown>;
  assert.equal(d.mode, 'plan');
  const md = String(d.markdown);
  assert.match(md, /helm upgrade wg cribl\/logstream-workergroup/);
  assert.match(md, /- "groupJoinLines"\n\s+- "false"\n\s+- "@run\/fields\/windows-security-xml\.yaml"/);
  assert.match(md, /output: splunk_hec/);
  assert.match(md, /index: 'win_compact',/);
});

test('advise_install: a Cribl Worker Group with log_destination splunk gets the same plan', async () => {
  const { putSnapshot } = await import('../../src/lib/discovery/snapshot-store.js');
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  putSnapshot(snapshot('snap-cribl-splunk', { existingRelease: true }));
  const out = await executeAdviseInstall(
    {
      snapshot_id: 'snap-cribl-splunk',
      app: 'receiver',
      backends: ['prometheus'],
      backend_credentials: { prometheus: { secretName: 'prom-creds' } },
      airgapped: false,
      license_source: 'builtin',
      log_destination: 'splunk',
      cribl: { compact_index: 'win_compact', splunk_destination: 'splunk_hec' },
    } as never,
    {} as never,
  );
  const md = String((out.data as Record<string, unknown>).markdown);
  assert.match(md, /helm upgrade wg cribl\/logstream-workergroup/);
  assert.match(md, /output: splunk_hec/);
});

test('advise_install: a Cribl Worker Group with another log destination is refused', async () => {
  const { putSnapshot } = await import('../../src/lib/discovery/snapshot-store.js');
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  putSnapshot(snapshot('snap-cribl-dd', { existingRelease: true }));
  const out = await executeAdviseInstall(
    {
      snapshot_id: 'snap-cribl-dd',
      app: 'receiver',
      forwarder: 'cribl-stream',
      backends: ['prometheus'],
      backend_credentials: { prometheus: { secretName: 'prom-creds' } },
      airgapped: false,
      license_source: 'builtin',
      log_destination: 'datadog',
    } as never,
    {} as never,
  );
  const md = String((out.data as Record<string, unknown>).markdown);
  assert.match(md, /destination=splunk with optimize=true/);
  assert.doesNotMatch(md, /helm upgrade wg/);
});

// ── Cribl Edge ──

function edgeSnapshot(id: string, opts: { existingRelease?: boolean } = {}): DiscoverySnapshot {
  const snap = snapshot(id, opts);
  snap.kubectl.forwarders = [
    {
      kind: 'cribl-edge',
      namespace: 'cribl',
      workloadKind: 'DaemonSet',
      workloadName: 'edge',
      image: 'cribl/cribl:4.21.2',
      containerName: 'edge',
      labels: { 'app.kubernetes.io/instance': 'edge', 'app.kubernetes.io/name': 'edge', 'helm.sh/chart': 'edge-4.21.2' },
      readyReplicas: 3,
    },
  ];
  snap.kubectl.helmReleases = opts.existingRelease
    ? [{ name: 'edge', namespace: 'cribl', chart: 'edge-4.21.2', status: 'deployed' } as never]
    : [];
  snap.recommendations.existingForwarder = 'cribl-edge';
  return snap;
}

async function edgePlan(extra: Partial<Parameters<typeof buildReporterPlan>[0]> = {}): Promise<AdvisePlan> {
  return criblPlan({ snapshot: edgeSnapshot('snap-edge'), forwarder: 'cribl-edge', releaseName: 'edge', ...extra });
}

test('cribl-edge spec: the edge chart, the log10x container, the release selector', () => {
  const spec = RECEIVER_FORWARDER_SPECS['cribl-edge'];
  assert.equal(spec.chartRef, 'cribl/edge');
  assert.equal(spec.helmRepo, 'https://criblio.github.io/helm-charts');
  assert.equal(spec.helmRepoAlias, 'cribl');
  assert.equal(spec.primaryContainerName, 'log10x');
  assert.equal(spec.hasTenxSidecar, true);
  assert.equal(spec.selectorLabel('edge'), 'app.kubernetes.io/instance=edge');
});

test('cribl-edge values: the same log10x container as Stream, and no extraVolumeMounts', async () => {
  const plan = await edgePlan();
  assert.deepEqual(plan.blockers, []);
  const v = values(plan);
  assert.equal(v.extraVolumeMounts, undefined);
  const edge = sidecar(v);
  const stream = sidecar(values(await criblPlan()));
  assert.deepEqual(edge, stream);
  assert.deepEqual(edge.args.slice(-3), ['groupJoinLines', 'false', '@run/fields/windows-security-xml.yaml']);
});

test('cribl-edge values: a fresh release carries the Leader URL placeholder, an upgrade only extraContainers', async () => {
  const fresh = values(await edgePlan());
  assert.deepEqual(Object.keys(fresh).sort(), ['cribl', 'extraContainers']);
  assert.deepEqual(fresh.cribl, { leader: 'tcp://<leader auth token>@<leader host>:4200?group=<fleet>' });

  const upgradePlan = await edgePlan({ snapshot: edgeSnapshot('snap-edge-up', { existingRelease: true }), releaseName: undefined });
  assert.equal(upgradePlan.installMode, 'upgrade-existing');
  assert.deepEqual(Object.keys(values(upgradePlan)), ['extraContainers']);
  const helm = upgradePlan.install.flatMap((s) => s.commands).find((cmd) => cmd.startsWith('helm upgrade'));
  assert.match(helm ?? '', /helm upgrade edge cribl\/edge[\s\S]*--reuse-values/);
});

test('cribl-edge values: a licence reaches the sidecar through extraSecretMounts', async () => {
  const v = values(await edgePlan({ builtinLicense: false, licenseJwt: 'eyJ.a.b', isDemoLicense: false }));
  assert.deepEqual(v.extraSecretMounts, [
    { name: 'tenx-license', secretName: 'log10x-license', mountPath: '/etc/tenx/license', defaultMode: 288, readOnly: true },
  ]);
  assert.deepEqual(sidecar(v).volumeMounts, [
    { name: 'tenx-license', mountPath: '/etc/tenx/license/license.jwt', subPath: 'license-jwt', readOnly: true },
  ]);
  assert.equal(v.extraVolumeMounts, undefined);
});

test('cribl-edge plan: the Leader step names the Fleet and carries the same five files', async () => {
  const plan = await edgePlan();
  const titles = plan.install.map((s) => s.title);
  const rollout = titles.findIndex((t) => t.startsWith('Wait for the '));
  assert.deepEqual(titles.slice(rollout + 1), ['Prepare Splunk', 'Add the Log10x objects to the Fleet on the Leader']);
  const leaderStep = plan.install[rollout + 2];
  assert.match(leaderStep.rationale, /the Fleet's files of the same names/);
  assert.doesNotMatch(leaderStep.rationale, /Worker Group/);
  const streamStep = (await criblPlan()).install.find((s) => s.title.startsWith('Add the Log10x objects'))!;
  assert.deepEqual(leaderStep.files, streamStep.files);
});

test('cribl-edge plan: Splunk compact only, and no HEC token asked of the plan', async () => {
  const mock = await edgePlan({ destination: 'mock', optimize: false });
  assert.ok(mock.blockers.some((b) => b.includes("Fleet's Splunk HEC Destination")), mock.blockers.join('\n'));
  assert.equal(mock.install.length, 0);
  assert.ok(!(await edgePlan()).blockers.some((b) => b.includes('splunk_hec_token')));
});

test('detection: a cribl/cribl workload is Edge only under the edge chart', () => {
  assert.equal(classifyForwarderImage('cribl/cribl:4.21.2', { 'helm.sh/chart': 'edge-4.21.2' }), 'cribl-edge');
  assert.equal(classifyForwarderImage('docker.io/cribl/cribl:4.21.2', { 'app.kubernetes.io/name': 'edge' }), 'cribl-edge');
  assert.equal(classifyForwarderImage('cribl/cribl:4.21.2', {}, 'edge-4.21.2'), 'cribl-edge');
  assert.equal(classifyForwarderImage('cribl/cribl:4.21.2', { 'helm.sh/chart': 'logstream-workergroup-4.21.2' }), 'cribl-stream');
  assert.equal(classifyForwarderImage('cribl/cribl:4.21.2', { 'helm.sh/chart': 'logstream-leader-4.21.2' }), 'unknown');
  assert.equal(classifyForwarderImage('cribl/cribl:4.21.2', { 'app.kubernetes.io/name': 'my-edge-proxy' }), 'unknown');
  assert.equal(classifyForwarderImage('log10x/edge-10x:1.1.185', { 'helm.sh/chart': 'edge-4.21.2' }), 'unknown');
});

test('advise_install: a detected Cribl Edge Fleet gets the Splunk compact plan with the cribl values', async () => {
  const { putSnapshot } = await import('../../src/lib/discovery/snapshot-store.js');
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  putSnapshot(edgeSnapshot('snap-edge-wizard', { existingRelease: true }));
  const out = await executeAdviseInstall(
    {
      snapshot_id: 'snap-edge-wizard',
      app: 'receiver',
      backends: ['prometheus'],
      backend_credentials: { prometheus: { secretName: 'prom-creds' } },
      airgapped: false,
      license_source: 'builtin',
      cribl: { compact_index: 'win_compact', source_filter: "sourcetype=='XmlWinEventLog'", splunk_destination: 'splunk_hec', field_profile: 'windows-security-xml' },
    } as never,
    {} as never,
  );
  const d = out.data as Record<string, unknown>;
  assert.equal(d.mode, 'plan');
  const md = String(d.markdown);
  assert.match(md, /helm upgrade edge cribl\/edge/);
  assert.match(md, /Add the Log10x objects to the Fleet on the Leader/);
  assert.match(md, /output: splunk_hec/);
  assert.doesNotMatch(md, /extraVolumeMounts/);
});
