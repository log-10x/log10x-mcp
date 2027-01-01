/**
 * The Splunk Universal Forwarder entry of the install wizard as a session:
 * when a call takes the splunk-uf path and when it leaves it, the values the
 * per-host plan needs before it is written, the log paths it refuses, and the
 * checks the plan hands the operator.
 */

import '../helpers/no-aws.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { putSnapshot, getWizardSession } from '../../src/lib/discovery/snapshot-store.js';
import { SNAPSHOT_SCHEMA_VERSION, type DiscoverySnapshot } from '../../src/lib/discovery/types.js';
import { splunkUfRecipe } from '../../src/lib/advisor/splunk-uf.js';

async function advise(args: Record<string, unknown>): Promise<Record<string, any>> {
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  const out = await executeAdviseInstall(args as never, {} as never);
  return { ...(out.data as Record<string, any>), _actions: (out as any).actions ?? [] };
}

let seq = 0;
/** A cluster snapshot with one Fluent Bit DaemonSet, as discover_env returns it. */
function k8sSnapshot(): string {
  const snapshotId = `disc-k8s-${process.pid}-${++seq}`;
  const snap: DiscoverySnapshot = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    snapshotId,
    startedAt: '2026-12-21T00:00:00Z',
    finishedAt: '2026-12-21T00:01:00Z',
    kubectl: {
      available: true,
      namespaces: ['logging'],
      probedNamespaces: ['logging'],
      forwarders: [
        { kind: 'fluentbit', namespace: 'logging', name: 'fluent-bit', workloadKind: 'DaemonSet', image: 'fluent/fluent-bit:3.0', labels: {}, containers: [] },
      ],
      helmReleases: [],
      log10xApps: [],
      storageClasses: [],
      ingressClasses: [],
      serviceAccountIrsa: [],
      backendAgents: [],
    },
    aws: { available: false, s3Buckets: [], sqsQueues: [], cwLogGroups: [] },
    recommendations: { suggestedNamespace: 'logging', alreadyInstalled: {}, estateShape: 'k8s' },
    probeLog: [],
  } as never;
  putSnapshot(snap);
  return snapshotId;
}

/** The parts of a wizard answer that a session's path decides. */
function step(d: Record<string, any>): string {
  return `${d.mode}:${d.question_id ?? ''}:${d.app ?? ''}:${d.forwarder ?? ''}`;
}

async function run(calls: Array<Record<string, unknown>>): Promise<string[]> {
  const id = k8sSnapshot();
  const out: string[] = [];
  for (const c of calls) out.push(step(await advise({ snapshot_id: id, ...c })));
  return out;
}

// ── Kubernetes sessions ──

test('kubernetes session: a plain session walks app, forwarder and backends', async () => {
  const steps = await run([{}, { app: 'receiver' }, { forwarder: 'fluentbit' }, { backends: ['prometheus'] }]);
  assert.match(steps[0], /^next_question:app:/);
  for (const s of steps) assert.doesNotMatch(s, /splunk/);
  assert.match(steps[3], /^(plan|next_question):/);
});

test('kubernetes session: after one splunk-uf call, choosing the Reporter continues as if it never happened', async () => {
  const id = k8sSnapshot();
  await advise({ snapshot_id: id });
  const uf = await advise({ snapshot_id: id, forwarder: 'splunk-uf' });
  assert.equal(uf.question_id, 'splunk-uf-placement');
  const after = await advise({ snapshot_id: id, app: 'reporter' });
  const control = await run([{}, { app: 'reporter' }]);
  assert.equal(step(after), control[1]);
  assert.equal(getWizardSession(id)?.splunkUf, undefined);
  assert.equal(getWizardSession(id)?.app, 'reporter');
});

test('kubernetes session: a named Kubernetes forwarder leaves the splunk-uf path, and later answers stay off it', async () => {
  const id = k8sSnapshot();
  await advise({ snapshot_id: id, forwarder: 'splunk-uf' });
  await advise({ snapshot_id: id, splunk_uf: { placement: 'per-host' } });
  const fb = await advise({ snapshot_id: id, forwarder: 'fluentbit' });
  const be = await advise({ snapshot_id: id, backends: ['datadog'] });
  const control = await run([{ forwarder: 'fluentbit' }, { backends: ['datadog'] }]);
  assert.deepEqual([step(fb), step(be)], control);
  assert.equal(getWizardSession(id)?.splunkUf, undefined);
});

test('kubernetes session: after a splunk-uf call, the Collector with log_destination splunk gets its own plan', async () => {
  const collector = { forwarder: 'otel-collector', log_destination: 'splunk' };
  const id = k8sSnapshot();
  await advise({ snapshot_id: id, forwarder: 'splunk-uf' });
  const d = await advise({ snapshot_id: id, ...collector });
  assert.equal(step(d), (await run([collector]))[0]);
  assert.doesNotMatch(step(d), /splunk-uf/);

  const full = {
    ...collector,
    app: 'receiver',
    backends: ['prometheus'],
    backend_credentials: { prometheus: { secretName: 'prom-creds' } },
    airgapped: false,
    splunk: { compact_index: 'k8s_compact' },
  };
  const id2 = k8sSnapshot();
  await advise({ snapshot_id: id2, forwarder: 'splunk-uf' });
  const plan = await advise({ snapshot_id: id2, ...full });
  assert.equal(plan.mode, 'plan');
  assert.equal(plan.forwarder, 'otel-collector');
  assert.match(String(plan.markdown), /transform\/splunk:/);
  assert.match(String(plan.markdown), /index: "?k8s_compact"?\n/);
});

test('kubernetes session: the splunk-uf path writes no app to the session', async () => {
  const id = k8sSnapshot();
  await advise({ snapshot_id: id, forwarder: 'splunk-uf' });
  assert.equal(getWizardSession(id)?.app, undefined);
  const next = await advise({ snapshot_id: id, splunk_uf: { placement: 'per-host' } });
  assert.equal(next.question_id, 'splunk-uf-host-os');
});

// ── Arguments that do not go together ──

test('kubernetes session: with app and forwarder stored, one stray splunk-uf call leaves later answers on the cluster path', async () => {
  const later = [{ backends: ['datadog'] }, { namespace: 'logging' }, {}];
  const id = k8sSnapshot();
  await advise({ snapshot_id: id, app: 'receiver' });
  await advise({ snapshot_id: id, forwarder: 'fluentbit' });
  await advise({ snapshot_id: id, forwarder: 'splunk-uf' });
  const steps: string[] = [];
  for (const c of later) steps.push(step(await advise({ snapshot_id: id, ...c })));
  const control = (await run([{ app: 'receiver' }, { forwarder: 'fluentbit' }, ...later])).slice(2);
  assert.deepEqual(steps, control);
  for (const st of steps) assert.doesNotMatch(st, /splunk-uf/);
});

test('host session: a Kubernetes forwarder is refused and the host answers stay', async () => {
  for (const extra of [{ forwarder: 'fluentbit' }, { forwarder: 'otel-collector', log_destination: 'splunk' }]) {
    const q1 = await advise({ forwarder: 'splunk-uf', splunk_uf: { ...PER_HOST, log_path: '/srv/a/a.log' } });
    const d = await advise({ snapshot_id: q1.snapshot_id, ...extra });
    assert.equal(d.mode, 'conflicting_args', JSON.stringify(extra));
    assert.match(String(d.markdown), /log10x_discover_env/);
    const uf = getWizardSession(q1.snapshot_id)!;
    assert.equal(uf.forwarder, undefined);
    assert.deepEqual(
      [uf.splunkUf?.placement, uf.splunkUf?.hostOs, uf.splunkUf?.logPath],
      ['per-host', 'linux', '/srv/a/a.log'],
    );
  }
});

test('host session: a call with the snapshot alone continues the splunk-uf path', async () => {
  const q1 = await advise({ forwarder: 'splunk-uf' });
  const again = await advise({ snapshot_id: q1.snapshot_id });
  assert.equal(again.question_id, 'splunk-uf-placement');
});

test('splunk_uf with another forwarder is refused', async () => {
  for (const args of [
    { forwarder: 'fluentbit', splunk_uf: { placement: 'per-host' } },
    { snapshot_id: k8sSnapshot(), forwarder: 'fluentbit', splunk_uf: { placement: 'per-host' } },
  ]) {
    const d = await advise(args);
    assert.equal(d.mode, 'conflicting_args');
    assert.match(String(d.markdown), /`splunk_uf`/);
    assert.match(String(d.human_summary), /splunk_uf/);
  }
});

test('the Reporter with splunk-uf gets a clear answer', async () => {
  for (const args of [
    { forwarder: 'splunk-uf', app: 'reporter', splunk_uf: { placement: 'per-host', host_os: 'linux' } },
    { snapshot_id: k8sSnapshot(), forwarder: 'splunk-uf', app: 'reporter' },
  ]) {
    const d = await advise(args);
    assert.equal(d.mode, 'conflicting_args');
    assert.equal(d.ok, false);
    assert.match(String(d.markdown), /Reporter/);
    assert.match(String(d.markdown), /makes events compact on hosts that run the Universal Forwarder/);
  }
});

test('an expired host session, called with its id alone, says to start again with forwarder splunk-uf', async () => {
  const q1 = await advise({ forwarder: 'splunk-uf' });
  const gone = String(q1.snapshot_id).replace(/[0-9a-f]{12}$/, '000000000000');
  assert.notEqual(gone, q1.snapshot_id);
  const d = await advise({ snapshot_id: gone });
  assert.equal(d.mode, 'missing_snapshot');
  assert.match(String(d.markdown), /"forwarder": "splunk-uf"/);
  assert.doesNotMatch(String(d.markdown), /discover_env/);
});

test('an expired splunk-uf session says to start again with forwarder splunk-uf', async () => {
  const d = await advise({ snapshot_id: 'disc-gone', forwarder: 'splunk-uf' });
  assert.equal(d.mode, 'missing_snapshot');
  assert.match(String(d.markdown), /"forwarder": "splunk-uf"/);
  assert.doesNotMatch(String(d.markdown), /discover_env/);
  assert.match(String(d.human_summary), /splunk-uf/);
  assert.doesNotMatch(String(d.human_summary), /discover_env/);
  assert.deepEqual(d._actions[0]?.args, { forwarder: 'splunk-uf' });
});

// ── The per-host values ──

const PER_HOST = { placement: 'per-host', host_os: 'linux' };

test('per-host: the wizard asks the log path, the index and the sourcetype before it writes a plan', async () => {
  const q1 = await advise({ forwarder: 'splunk-uf', splunk_uf: PER_HOST });
  assert.equal(q1.mode, 'next_question');
  assert.equal(q1.question_id, 'splunk-uf-log-path');
  assert.equal(q1.shape.answer_field, 'splunk_uf.log_path');
  const q2 = await advise({ snapshot_id: q1.snapshot_id, splunk_uf: { log_path: '/srv/shop/logs/shop.log' } });
  assert.equal(q2.question_id, 'splunk-uf-compact-index');
  const q3 = await advise({ snapshot_id: q1.snapshot_id, splunk_uf: { compact_index: 'shop_compact' } });
  assert.equal(q3.question_id, 'splunk-uf-sourcetype');
  const plan = await advise({ snapshot_id: q1.snapshot_id, splunk_uf: { sourcetype: 'shop:app' } });
  assert.equal(plan.mode, 'splunk_uf_plan');
  assert.equal(plan.ok, true);
  const md = String(plan.markdown);
  for (const placeholder of ['your_logs_index', 'your:original:sourcetype', '/var/log/app/app.log']) {
    assert.ok(!md.includes(placeholder), placeholder);
  }
});

test('per-host: log paths that collide with the relay or the containers are refused with the reason', async () => {
  const refused: Array<[string, RegExp]> = [
    ['/var/log/app/templates.log', /templates\.log/],
    ['/var/log/tenx/app.log', /\/var\/log\/tenx/],
    ['/var/log/tenx/sub/app.log', /\/var\/log\/tenx/],
    ['/var/log/tenx', /\/var\/log\/tenx/],
    ['/app.log', /folder/],
    ['/var/log/..', /\.\./],
    ['/var/log/../app.log', /\.\./],
    ['/var/log/./app.log', /\./],
    ['/var//log/app.log', /\/\//],
  ];
  for (const [path, reason] of refused) {
    const d = await advise({ forwarder: 'splunk-uf', splunk_uf: { ...PER_HOST, log_path: path, compact_index: 'x', sourcetype: 'y' } });
    assert.equal(d.mode, 'next_question', path);
    assert.equal(d.question_id, 'splunk-uf-log-path', path);
    assert.match(String(d.markdown), reason, path);
    assert.equal(getWizardSession(d.snapshot_id)?.splunkUf?.logPath, undefined, path);
  }
  const ok = await advise({ forwarder: 'splunk-uf', splunk_uf: { ...PER_HOST, log_path: '/var/log/syslog', compact_index: 'x', sourcetype: 'y' } });
  assert.equal(ok.mode, 'splunk_uf_plan');
});

test('per-host: a refused log path replaces the stored one with the question and its reason', async () => {
  const q1 = await advise({
    forwarder: 'splunk-uf',
    splunk_uf: { ...PER_HOST, log_path: '/srv/a/a.log', compact_index: 'x', sourcetype: 'y' },
  });
  assert.equal(q1.mode, 'splunk_uf_plan');
  const d = await advise({ snapshot_id: q1.snapshot_id, splunk_uf: { log_path: '/var/log/tenx/b.log' } });
  assert.equal(d.mode, 'next_question');
  assert.equal(d.question_id, 'splunk-uf-log-path');
  assert.match(String(d.markdown), /\/var\/log\/tenx\/b\.log/);
  const after = await advise({ snapshot_id: q1.snapshot_id });
  assert.equal(after.question_id, 'splunk-uf-log-path');
});

test('per-host: values the plan cannot write safely are refused with the question and its reason', async () => {
  const cases: Array<[Record<string, string>, string]> = [
    [{ log_path: '/var/log/app/*.log' }, 'splunk-uf-log-path'],
    [{ log_path: '/var/log/app/a.log\n' }, 'splunk-uf-log-path'],
    [{ log_path: '/var/log/my app/a.log' }, 'splunk-uf-log-path'],
    [{ log_path: "/var/log/o'x/a.log" }, 'splunk-uf-log-path'],
    [{ log_path: '/opt/tenx/fluent-bit/a.log' }, 'splunk-uf-log-path'],
    [{ log_path: '/opt/tenx/a.log' }, 'splunk-uf-log-path'],
    [{ compact_index: 'tenx_dml' }, 'splunk-uf-compact-index'],
    [{ compact_index: '_internal' }, 'splunk-uf-compact-index'],
    [{ compact_index: 'a b' }, 'splunk-uf-compact-index'],
    [{ compact_index: "x'y" }, 'splunk-uf-compact-index'],
    [{ compact_index: 'Shop' }, 'splunk-uf-compact-index'],
    [{ compact_index: 'kvstore' }, 'splunk-uf-compact-index'],
    [{ sourcetype: 'a::b' }, 'splunk-uf-sourcetype'],
    [{ sourcetype: 'my type' }, 'splunk-uf-sourcetype'],
    [{ sourcetype: "a'b" }, 'splunk-uf-sourcetype'],
  ];
  for (const [bad, question] of cases) {
    const d = await advise({
      forwarder: 'splunk-uf',
      splunk_uf: { ...PER_HOST, log_path: '/srv/a/a.log', compact_index: 'x', sourcetype: 'y', ...bad },
    });
    const label = JSON.stringify(bad);
    assert.equal(d.mode, 'next_question', label);
    assert.equal(d.question_id, question, label);
    assert.match(String(d.markdown), /cannot (relay|use)/, label);
  }
});

// ── The per-host plan ──

async function perHostPlan(): Promise<Record<string, any>> {
  return advise({
    forwarder: 'splunk-uf',
    splunk_uf: { ...PER_HOST, route: 'file-relay', log_path: '/srv/shop/logs/shop.log', compact_index: 'shop_compact', sourcetype: 'shop:app' },
  });
}

test('per-host plan: every verify probe states its pass, and one checks the raw monitor is off', async () => {
  const plan = await perHostPlan();
  const probes = plan.verify_probes as Array<{ name: string; commands: string[]; expectOutput?: string; webPage?: { expect: string } }>;
  for (const p of probes) assert.ok(p.expectOutput ?? p.webPage?.expect, p.name);
  const containers = probes.find((p) => p.name === 'containers')!;
  assert.match(containers.commands.join('\n'), /grep -cx/);
  assert.match('3', new RegExp(containers.expectOutput!));
  assert.doesNotMatch('2', new RegExp(containers.expectOutput!));
  const raw = probes.find((p) => p.commands.some((c) => c.includes('source="/srv/shop/logs/shop.log"')));
  assert.ok(raw, 'no probe checks the raw monitor');
  assert.match('count\n-----\n    0\n', new RegExp(raw!.expectOutput!));
  assert.doesNotMatch('count\n-----\n   12\n', new RegExp(raw!.expectOutput!));
  const compact = probes.find((p) => p.commands.some((c) => c.includes('index=shop_compact tenx_sourcetype=*') && c.includes('tstats')))!;
  assert.doesNotMatch('count\n-----\n    0\n', new RegExp(compact.expectOutput!));
  assert.match('count\n-----\n   10\n', new RegExp(compact.expectOutput!));
});

test('per-host plan: the raw monitor stops before the containers start, and the check covers folder and wildcard stanzas', async () => {
  const plan = await perHostPlan();
  const md = String(plan.markdown);
  const stop = md.indexOf('### 3. Stop the forwarder from reading the log');
  const start = md.indexOf('### 4. Start Fluent Bit and the Receiver');
  assert.ok(stop > 0 && start > stop, 'step order');
  assert.doesNotMatch(md, /grep -F '\/srv\/shop\/logs\/shop\.log'/);
  assert.match(md, /btool inputs list --debug \| grep -F '\[monitor:\/\/'/);
  assert.match(md, /blacklist/);
  assert.doesNotMatch(md, /reaches Splunk once/);
});

test('per-host plan: the guidance covers the files the plan adds, a cluster of indexers, the shared network and a resumed monitor', async () => {
  const plan = await perHostPlan();
  const md = String(plan.markdown);
  assert.match(md, /cluster manager/);
  assert.match(md, /Splunk Cloud/);
  assert.match(md, /The monitor resumes `\/srv\/shop\/logs\/shop\.log` where it stopped/);
});

test('per-host plan: the blacklist takes the log, its rotated copies and the plan\'s own files, and leaves their neighbours', async () => {
  const md = String((await perHostPlan()).markdown);
  const m = /add `([^`]+)` to its `blacklist`/.exec(md);
  assert.ok(m, 'no blacklist pattern');
  const re = new RegExp(m![1]);
  for (const f of [
    '/srv/shop/logs/shop.log',
    '/srv/shop/logs/shop.log.1',
    '/srv/shop/logs/shop.log.2.gz',
    '/srv/shop/logs/shop.log-20261221',
    '/srv/shop/logs/shop.log-20261221.gz',
    '/srv/shop/logs/shop.log-2026-12-21',
    '/srv/shop/logs/shop.log-2026-12-21.gz',
    '/srv/shop/logs/shop.log.1.bz2',
    '/srv/shop/logs/shop.log-2026-12-21.xz',
    '/srv/shop/logs/shop.2.log.bz2',
    '/srv/shop/logs/shop.1.log',
    '/srv/shop/logs/shop.3.log.gz',
    '/srv/shop/logs/shop.log.db',
    '/srv/shop/logs/shop.log.db-wal',
    '/srv/shop/logs/shop.log.db-shm',
    '/srv/shop/logs/flb-storage/tail.0/1-123.flb',
    '/srv/shop/logs/flb-storage-back/forward.0/1-123.flb',
    '/var/log/tenx/shop.log',
  ]) {
    assert.match(f, re, f);
  }
  for (const f of [
    '/srv/shop/logs/shop.log_access',
    '/srv/shop/logs/shop.logger.out',
    '/srv/shop/logs/shop.log.json',
    '/srv/shop/logs/flb-storage-notes.txt',
    '/srv/shop/logs/other.log',
    '/srv/shop/logs/shop.x.log',
    '/srv/shop/logs/shop.log-2026-12-21.txt',
    '/srv/shop/logs/shop.log.zip',
    '/srv/shop/logs/shop.log.bz2.tmp',
    '/srv/shop/logs/shop.log-old',
    '/srv/shop/logs/shop.log--1',
  ]) {
    assert.doesNotMatch(f, re, f);
  }
  assert.match(md, /`shop\.log\.1`, `shop\.log-20261221`, `shop\.log-2026-12-21` and `shop\.1\.log`, with or without `\.gz`, `\.bz2` or `\.xz`/);
});

test('per-host plan: the one network probe needs all three containers in one network, run with sudo', async () => {
  const plan = await perHostPlan();
  const probes = plan.verify_probes as Array<{ name: string; question: string; commands: string[]; expectOutput?: string }>;
  const net = probes.find((p) => p.name === 'one network')!;
  assert.match(net.commands[0], /^sudo /);
  assert.match(net.commands[0], /\| sort \| uniq -c$/);
  assert.match(net.question, /sudo/);
  const re = new RegExp(net.expectOutput!);
  assert.match('      3 net:[4026532481]\n', re);
  assert.doesNotMatch('      2 net:[4026532481]\n', re);
  assert.doesNotMatch('      2 net:[4026532481]\n      1 net:[4026532999]\n', re);
  assert.doesNotMatch('', re);
});

test('per-host plan: the indexes step shows the cluster stanzas with repFactor auto beside the standalone file', async () => {
  const plan = await perHostPlan();
  const md = String(plan.markdown);
  const files = [...md.matchAll(/Write `([^`]*indexes\.conf)`[^\n]*\n\n```ini\n([\s\S]*?)```/g)].map((m) => ({ path: m[1], body: m[2] }));
  assert.equal(files.length, 2, JSON.stringify(files.map((f) => f.path)));
  const [standalone, cluster] = files;
  assert.doesNotMatch(standalone.body, /repFactor/);
  assert.match(cluster.path, /manager-apps/);
  for (const index of ['tenx_dml', 'shop_compact']) {
    assert.match(cluster.body, new RegExp(`\\[${index}\\]\\nhomePath = [^\\n]+\\ncoldPath = [^\\n]+\\nthawedPath = [^\\n]+\\nrepFactor = auto\\n`));
  }
  assert.match(md, /repFactor = auto/);
});

test('both plans: the index step restarts a standalone instance and pushes the bundle on a cluster manager', () => {
  for (const placement of ['per-host', 'heavy-forwarder'] as const) {
    const step = splunkUfRecipe({ placement, compactIndex: 'shop_compact', sourcetype: 'shop:app' }).install[0];
    assert.deepEqual(
      step.commandGroups?.slice(0, 2).map((g) => [g.label, /splunk (restart|apply cluster-bundle --answer-yes)(?:\nelif [^]*\nfi)?$/.exec(g.commands.at(-1)!)?.[1]]),
      [
        ['Standalone instance', 'restart'],
        ['Indexer cluster, on the cluster manager', 'apply cluster-bundle --answer-yes'],
      ],
      placement,
    );
  }
});

test('per-host plan: the teardown says what to check and who can remove re-read lines', async () => {
  const md = String((await perHostPlan()).markdown);
  assert.match(md, /`delete_by_keyword` capability/);
  assert.match(md, /`can_delete` role/);
  assert.match(md, /remove such lines from search/);
  assert.match(md, /no disk space/);
  assert.doesNotMatch(md, /raw index/);
  assert.match(md, /timestamp Splunk cannot parse/);
});

test('per-host plan: the containers restart with the host', async () => {
  const plan = await perHostPlan();
  const runs = String(plan.markdown).split('\n').filter((l) => l.startsWith('docker run'));
  assert.equal(runs.length, 3);
  for (const r of runs) assert.match(r, /--restart unless-stopped/);
});

test('per-host plan: the summary and the markdown read as one document', async () => {
  const plan = await perHostPlan();
  assert.doesNotMatch(String(plan.human_summary), /all plan|\b1 teardown steps/);
  const md = String(plan.markdown);
  assert.equal(md.replace(/^\s*```[\s\S]*?^\s*```/gm, '').split('\n').filter((l) => l.startsWith('# ')).length, 1);
  assert.doesNotMatch(md, /Plan built from snapshot/);
});
