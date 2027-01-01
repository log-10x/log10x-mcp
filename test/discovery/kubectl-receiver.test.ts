/** Discovery of a forwarder that already runs the Receiver, against a stub kubectl. */
import '../helpers/no-aws.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { probeKubectl } from '../../src/lib/discovery/kubectl.js';
import { buildReporterPlan } from '../../src/lib/advisor/reporter.js';
import type { DiscoverySnapshot, KubectlProbes } from '../../src/lib/discovery/types.js';

type Container = { name: string; image: string; args?: string[]; env?: Array<{ name: string; value: string }> };

async function discover(release: string, name: string, containers: Container[]): Promise<KubectlProbes> {
  const dir = mkdtempSync(join(tmpdir(), 'kubectl-stub-'));
  const labels = { 'app.kubernetes.io/instance': release, 'app.kubernetes.io/name': name };
  const daemonsets = {
    items: [{ metadata: { name: `${release}-${name}`, labels }, spec: { template: { spec: { containers } } }, status: { numberReady: 1 } }],
  };
  writeFileSync(join(dir, 'daemonsets.json'), JSON.stringify(daemonsets));
  writeFileSync(
    join(dir, 'kubectl'),
    `#!/bin/sh
case "$*" in
  version*) echo '{}' ;;
  *current-context*) echo lab ;;
  "get namespaces"*) echo '{"items":[{"metadata":{"name":"logging"}}]}' ;;
  "get daemonsets"*) cat '${dir}/daemonsets.json' ;;
  *) echo '{"items":[]}' ;;
esac
`
  );
  writeFileSync(join(dir, 'helm'), `#!/bin/sh\necho '[{"name":"${release}","namespace":"logging","revision":"1","status":"deployed","chart":"${name}-1.0.0","app_version":"1"}]'\n`);
  for (const f of ['kubectl', 'helm']) chmodSync(join(dir, f), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${path}`;
  try {
    return (await probeKubectl({ namespaces: ['logging'] })).probes;
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  }
}

const EDGE = 'log10x/edge-10x:1.1.185';

test('a forwarder with the Receiver sidecar is found as a forwarder and as the Receiver', async () => {
  const p = await discover('tenx-lab', 'opentelemetry-collector', [
    { name: 'opentelemetry-collector', image: 'otel/opentelemetry-collector-contrib:0.140.0' },
    { name: 'log10x', image: EDGE, args: ['@run/input/forwarder/otel-collector', '@apps/receiver'] },
  ]);
  assert.equal(p.log10xApps[0].kind, 'receiver');
  assert.equal(p.forwarders.length, 1);
  assert.equal(p.forwarders[0].kind, 'otel-collector');
  assert.equal(p.forwarders[0].runsReceiver, true);
});

test('Filebeat with the Receiver in its own container is found as both', async () => {
  const p = await discover('tenx-lab', 'filebeat', [
    { name: 'filebeat', image: 'log10x/filebeat-10x:1.1.183-native', env: [{ name: 'TENX_RUN_ARGS', value: '@run/input/forwarder/filebeat @apps/receiver' }] },
  ]);
  assert.equal(p.log10xApps[0].kind, 'receiver');
  assert.equal(p.forwarders[0].kind, 'filebeat');
});

test("the Reporter's own Fluent Bit is not a forwarder of the reader's", async () => {
  const p = await discover('my-reporter', 'reporter-10x', [
    { name: 'fluent-bit', image: 'fluent/fluent-bit:5.1.5' },
    { name: 'log10x', image: EDGE, args: ['@run/input/forwarder/fluentbit', '@apps/reporter'] },
  ]);
  assert.equal(p.log10xApps[0].kind, 'reporter');
  assert.deepEqual(p.forwarders, []);
});

test('a second plan for such a release changes it in place and its teardown keeps the Secrets the earlier revision uses', async () => {
  const kubectl = await discover('tenx-lab', 'opentelemetry-collector', [
    { name: 'opentelemetry-collector', image: 'otel/opentelemetry-collector-contrib:0.140.0' },
    { name: 'log10x', image: EDGE, args: ['@apps/receiver'] },
  ]);
  const snapshot = {
    snapshotId: 's', startedAt: '', finishedAt: '', kubectl,
    aws: { available: false, s3Buckets: [], sqsQueues: [], cwLogGroups: [] },
    recommendations: { suggestedNamespace: 'logging', alreadyInstalled: { receiver: 'logging' } },
    probeLog: [],
  } as unknown as DiscoverySnapshot;
  const plan = await buildReporterPlan({
    snapshot, app: 'receiver', forwarder: 'otel-collector', destination: 'datadog', outputHost: 'datadoghq.eu', builtinLicense: true, backends: [],
  });
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.installMode, 'upgrade-existing');
  assert.equal(plan.releaseName, 'tenx-lab');
  assert.ok(plan.notes.some((n) => n.includes('already runs the Receiver')));
  assert.ok(!plan.notes.some((n) => n.includes('second release')));
  const teardown = plan.teardown.flatMap((s) => s.commands).join('\n');
  assert.match(teardown, /helm -n logging rollback tenx-lab/);
  assert.doesNotMatch(teardown, /delete secret|uninstall/);
});
