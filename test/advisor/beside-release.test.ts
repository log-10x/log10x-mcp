/**
 * The Receiver plan where a Fluent Bit or Fluentd Helm release already runs:
 * a second release beside it by default, and the upgrade in place on request.
 */

import '../helpers/no-aws.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';

import {
  DEFAULT_EXISTING_RELEASE_ROUTE,
  EXISTING_RELEASE_ROUTES,
  buildReporterPlan,
  existingReleaseProblem,
  existingReleaseRouteProblem,
  logsNamespaceProblem,
  type ReporterAdviseArgs,
} from '../../src/lib/advisor/reporter.js';
import { manifestEngineVersion } from '../../src/lib/fleet-default-install.js';
import type { AdvisePlan } from '../../src/lib/advisor/types.js';
import type { DiscoverySnapshot, ForwarderKind } from '../../src/lib/discovery/types.js';

/** The snapshot a caller with no cluster access builds. */
function emptySnapshot(id = 'beside'): DiscoverySnapshot {
  return {
    snapshotId: id, startedAt: '', finishedAt: '',
    kubectl: {
      available: true, context: 'lab', namespaces: ['logging'], probedNamespaces: [], forwarders: [], helmReleases: [],
      log10xApps: [], storageClasses: [], ingressClasses: [], backendAgents: [], serviceAccountIrsa: [],
    },
    aws: { available: false, s3Buckets: [], sqsQueues: [], cwLogGroups: [] },
    recommendations: { suggestedNamespace: 'logging', alreadyInstalled: {} },
    probeLog: [],
  } as unknown as DiscoverySnapshot;
}

/** The fewest fields of a snapshot that show an existing release. */
function minimalSnapshot(kind: ForwarderKind, id?: string): DiscoverySnapshot {
  const snap = emptySnapshot(id);
  snap.kubectl.forwarders = [{ kind, namespace: 'logging', labels: { 'app.kubernetes.io/instance': 'fb' } }] as never;
  snap.kubectl.helmReleases = [{ name: 'fb', namespace: 'logging' }] as never;
  return snap;
}

const FB = { name: 'fb', namespace: 'logging' };
const OUTPUTS = {
  mock: {},
  elasticsearch: { outputHost: 'es.corp.example' },
  datadog: { outputHost: 'datadoghq.eu' },
  cloudwatch: { outputHost: '/corp/logs' },
  splunk: { outputHost: 'splunk.example.com', optimize: true, splunkHecToken: '<HEC token>', splunk: { compactIndex: 'app_compact' } },
} as const;
type Destination = keyof typeof OUTPUTS;
const DESTINATIONS = Object.keys(OUTPUTS) as Destination[];
const COVERED = ['fluentbit', 'fluentd'] as const;

function plan(forwarder: ForwarderKind, destination: Destination, over: Partial<ReporterAdviseArgs> = {}): Promise<AdvisePlan> {
  return buildReporterPlan({ snapshot: emptySnapshot(), app: 'receiver', forwarder, destination, builtinLicense: true, backends: [], ...OUTPUTS[destination], ...over });
}
const beside = (forwarder: ForwarderKind, destination: Destination, over: Partial<ReporterAdviseArgs> = {}) =>
  plan(forwarder, destination, { existingRelease: FB, logsNamespace: 'shop', ...over });

const values = (p: AdvisePlan) => p.install.flatMap((s) => s.files ?? []).find((f) => f.path.endsWith('-values.yaml'))!.contents;
const commands = (p: AdvisePlan) => [...p.install, ...p.verify, ...p.teardown].flatMap((s) => s.commands);

test('an existing release gets a second release beside it, named directly or shown by a minimal snapshot', async () => {
  assert.equal(DEFAULT_EXISTING_RELEASE_ROUTE, 'beside');
  for (const fw of COVERED) {
    const named = await beside(fw, 'datadog');
    assert.deepEqual(named.blockers, []);
    assert.equal(named.installMode, 'beside-existing');
    assert.deepEqual(named.existingHelmRelease, FB);
    assert.equal(`${named.releaseName} ${named.namespace}`, 'tenx-trial tenx-trial');
    assert.deepEqual(await beside(fw, 'datadog', { existingReleaseRoute: 'beside' }), named);
    assert.deepEqual(await plan(fw, 'datadog', { snapshot: minimalSnapshot(fw), logsNamespace: 'shop' }), named);
    const own = await beside(fw, 'datadog', { releaseName: 'trial-a', namespace: 'trial-ns' });
    assert.equal(`${own.releaseName} ${own.namespace}`, 'trial-a trial-ns');
  }
});

test('with no existing release the route changes nothing', async () => {
  for (const fw of COVERED) {
    for (const destination of DESTINATIONS) {
      const p = await plan(fw, destination);
      assert.equal(p.installMode, 'fresh-release');
      for (const existingReleaseRoute of ['beside', 'in-place'] as const) {
        assert.deepEqual(await plan(fw, destination, { existingReleaseRoute }), p);
      }
    }
  }
});

test('the upgrade in place gives the recorded plan, whichever way the release is named', async () => {
  // The fixture holds the in-place plans, with the engine image as `<engine image>`. A change of their text changes it.
  const file = resolve('test/fixtures/in-place-plans.json');
  const recorded = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  const engine = manifestEngineVersion()!;
  const normal = (p: AdvisePlan) =>
    JSON.parse(JSON.stringify(p).replace(/log10x\/edge-10x:[\w.@:-]+/g, '<engine image>').split(engine).join('<engine>'));
  for (const destination of DESTINATIONS) {
    const p = await plan('fluentbit', destination, { snapshot: minimalSnapshot('fluentbit'), existingReleaseRoute: 'in-place' });
    assert.deepEqual(normal(p), recorded[destination], destination);
    const named = await plan('fluentbit', destination, { existingRelease: FB, existingReleaseRoute: 'in-place' });
    for (const part of ['install', 'verify', 'teardown', 'notes', 'blockers', 'installMode', 'releaseName', 'namespace'] as const) {
      assert.deepEqual(named[part], p[part], `${destination} ${part}`);
    }
  }
});

test('no command of the plan changes the existing release, its namespace or the Helm repositories', async () => {
  for (const fw of COVERED) {
    for (const destination of DESTINATIONS) {
      const p = await beside(fw, destination);
      for (const c of commands(p)) {
        const lines = c.split('\n').filter((l) => !l.startsWith('#')).join('\n');
        assert.doesNotMatch(lines, /\bhelm repo\b/, c);
        assert.doesNotMatch(lines, /-n logging\b|namespace: logging\b/, c);
        assert.doesNotMatch(lines, /helm\b.*\b(upgrade|rollback|uninstall)\b.*\bfb\b/, c);
        for (const [, ns] of lines.matchAll(/kubectl(?: -n (\S+))? (?:apply|delete|create|patch|annotate|label)/g)) {
          if (ns) assert.equal(ns, 'tenx-trial', c);
        }
      }
      const state = p.install[0].files![0];
      assert.equal(state.path, 'fb-state.sh');
      assert.doesNotMatch(state.contents, /\b(apply|delete|patch|upgrade|rollback|uninstall|edit|create)\b/);
      assert.equal(spawnSync('bash', ['-n'], { input: state.contents }).status, 0);
      assert.match(p.teardown.flatMap((s) => s.commands).join('\n'), /diff fb-before-tenx-trial\.txt - && echo 'fb is unchanged'/);
    }
  }
});

test('the comparison reports an unchanged release, a changed one and a missing record', async () => {
  const [compare] = (await beside('fluentbit', 'mock')).verify.find((v) => v.name === 'existing-release-unchanged')!.commands.slice(-1);
  const run = (before: string, now: string) =>
    spawnSync('bash', ['-c', `cd "$(mktemp -d)" && printf '%s' "$1" > fb-before-tenx-trial.txt && printf "printf '%%s' '%s'" "$2" > fb-state.sh && ${compare}`, 'x', before, now], { encoding: 'utf8' }).stdout;
  assert.match(run('REVISION: 1\n', 'REVISION: 1\n'), /^fb is unchanged$/m);
  assert.doesNotMatch(run('REVISION: 1\n', 'REVISION: 2\n'), /unchanged/);
  assert.doesNotMatch(run('', ''), /unchanged/);
});

test('the second release reads one namespace and skips the logs of forwarders in it', async () => {
  const fb = values(await beside('fluentbit', 'elasticsearch'));
  assert.match(fb, /\n {8}Path \/var\/log\/containers\/\*_shop_\*\.log\n/);
  assert.match(fb, /Exclude_Path \/var\/log\/containers\/\*_shop_fluent-bit-\*\.log,\/var\/log\/containers\/\*_shop_log10x-\*\.log/);
  assert.equal(parseYaml(fb).podAnnotations['fluentbit.io/exclude'], 'true');
  const fd = parseYaml(values(await beside('fluentd', 'elasticsearch')));
  assert.match(fd.fileConfigs['01_sources.conf'], /\n {2}path \/var\/log\/containers\/\*_shop_\*\.log\n/);
  assert.match(fd.fileConfigs['01_sources.conf'], /pos_file \/fluentd\/log\//);
  for (const text of [fb, JSON.stringify(fd)]) assert.doesNotMatch(text, /hostPath|hostNetwork|hostPort|priorityClass/);
});

test('each destination can tell the second copy from the first', async () => {
  const marks: Record<Exclude<Destination, 'mock'>, Record<(typeof COVERED)[number], RegExp>> = {
    elasticsearch: { fluentbit: /Logstash_Prefix tenx-trial\n/, fluentd: /logstash_prefix tenx-trial\n/ },
    datadog: { fluentbit: /dd_tags log10x_release:tenx-trial\n/, fluentd: /ddtags log10x_release:tenx-trial\n/ },
    cloudwatch: { fluentbit: /log_stream_prefix tenx-trial-\$\{K8S_NODE_NAME\}-/, fluentd: /log_stream_name "tenx-trial-#\{ENV/ },
    splunk: { fluentbit: /event_index +app_compact/, fluentd: /index app_compact/ },
  };
  for (const [destination, by] of Object.entries(marks) as Array<[Exclude<Destination, 'mock'>, (typeof marks)['splunk']]>) {
    for (const fw of COVERED) assert.match(values(await beside(fw, destination)), by[fw], `${fw} ${destination}`);
  }
  const full = await beside('fluentbit', 'splunk', { optimize: false });
  assert.match(full.blockers.join('\n'), /nothing that tells them from those of `fb`/);
  assert.equal(full.install.length, 0);
});

test('the reader is told that the logs are sent twice and who bills them', async () => {
  for (const fw of COVERED) {
    for (const destination of DESTINATIONS) {
      const p = await beside(fw, destination);
      if (destination === 'mock') {
        assert.match(p.notes[0], /both releases read the container logs of `shop`/);
        continue;
      }
      assert.match(p.notes[0], /the container logs of `shop` are sent twice: once by `fb`, as today, and once by `tenx-trial`/);
      assert.match(p.notes[0], /stores both copies/);
      assert.match(p.notes[0], /A forwarder that collects the output of every pod sends the status lines of the `tenx-trial` pods as well\./);
      assert.equal(/The pods carry the annotation/.test(p.notes[0]), fw === 'fluentbit');
      assert.match(p.install.find((s) => /^Install /.test(s.title))!.rationale, /sent twice, once by each release/);
      assert.ok(!p.notes.some((n) => n.startsWith('If a forwarder already sends')));
    }
  }
});

test('no sentence of the plan counts steps', async () => {
  for (const fw of COVERED) {
    for (const destination of DESTINATIONS) {
      const p = await beside(fw, destination);
      for (const t of [...[...p.install, ...p.teardown].map((s) => s.rationale), ...p.notes]) assert.doesNotMatch(t, /\bstep \d/);
    }
  }
});

test('the step order is the same for every value within a destination', async () => {
  const titles = (p: AdvisePlan) => [...p.install, ...p.teardown].map((s) => s.title);
  for (const fw of COVERED) {
    const base = titles(await beside(fw, 'splunk'));
    assert.equal(base[0], 'Record the state of the existing release');
    assert.equal(base[base.length - 2], 'Compare the existing release with its record');
    assert.equal(base[base.length - 1], 'Remove the Splunk side');
    assert.deepEqual(titles(await beside(fw, 'splunk', { releaseName: 'b', namespace: 'c', logsNamespace: 'd', splunk: { compactIndex: 'e', sourcetype: 'f' } })), base);
    assert.equal((await beside(fw, 'splunk')).verify.at(-1)!.name, 'splunk-result');
  }
});

test('a teardown on its own is the teardown of the full plan', async () => {
  for (const fw of COVERED) {
    const full = await beside(fw, 'elasticsearch');
    const only = await beside(fw, 'elasticsearch', { logsNamespace: undefined, skipInstall: true, skipVerify: true });
    assert.deepEqual(only.blockers, []);
    assert.deepEqual(only.teardown, full.teardown);
  }
});

test('what cannot run beside the existing release is a blocker, never another name', async () => {
  const cases: Array<[Partial<ReporterAdviseArgs>, RegExp]> = [
    [{ logsNamespace: undefined }, /needs the namespace whose container logs/],
    [{ logsNamespace: 'Shop!' }, /"Shop!" is not a Kubernetes namespace name/],
    [{ logsNamespace: 'tenx-trial' }, /the namespace of the second release itself/],
    [{ namespace: 'logging' }, /needs a namespace of its own: `logging`/],
    [{ releaseName: 'fb', namespace: 'logging' }, /needs another name: `fb`/],
    [{ releaseName: 'fb' }, /ClusterRole `fb-fluent-bit`/],
    [{ releaseName: 'fb-fluent-bit' }, /ClusterRole `fb-fluent-bit`/],
    [{ existingRelease: { name: 'Bad Name', namespace: 'logging' } }, /"Bad Name" is not a Helm release name/],
    [{ existingReleaseRoute: 'replace' as never }, /"replace" is no way to treat the existing release/],
    [{ existingReleaseRoute: 'in-place', releaseName: 'tenx-lab' }, /upgrades the existing release `fb`, and the release name given is `tenx-lab`/],
  ];
  for (const [over, sentence] of cases) {
    const p = await beside('fluentbit', 'datadog', over);
    assert.match(p.blockers.join('\n'), sentence);
    assert.equal(p.install.length, 0);
    if (over.releaseName) assert.ok(p.releaseName === over.releaseName || p.releaseName === 'fb');
  }
  assert.match((await beside('vector', 'datadog', { existingReleaseRoute: 'beside' })).blockers.join('\n'), /covers Fluent Bit and Fluentd, not Vector/);
  assert.equal((await beside('vector', 'datadog')).installMode, 'upgrade-existing');
});

test('the second release that already runs is not taken for the existing one', async () => {
  const snap = minimalSnapshot('fluentbit');
  snap.kubectl.forwarders.unshift({ kind: 'fluentbit', namespace: 'tenx-trial', labels: { 'app.kubernetes.io/instance': 'tenx-trial' }, runsReceiver: true } as never);
  snap.kubectl.helmReleases.unshift({ name: 'tenx-trial', namespace: 'tenx-trial' } as never);
  const p = await plan('fluentbit', 'datadog', { snapshot: snap, skipInstall: true });
  assert.deepEqual(p.existingHelmRelease, FB);
  assert.match(p.teardown[0].commands[0], /^helm -n tenx-trial uninstall tenx-trial$/);
});

test('the choice is exported as data, and each value has a check that returns a sentence or nothing', () => {
  assert.deepEqual(EXISTING_RELEASE_ROUTES.map((r) => r.value), ['beside', 'in-place']);
  const [second, inPlace] = EXISTING_RELEASE_ROUTES;
  assert.match(second.does, /sent twice, once by each release, so the destination stores both copies and bills for both\.$/);
  assert.match(inPlace.does, /the inputs, filters and outputs of that release are replaced/);
  for (const r of EXISTING_RELEASE_ROUTES) {
    assert.ok(r.label.length <= 60);
    assert.equal(r.does.match(/[.!?](\s|$)/g)!.length, 1);
    assert.equal(existingReleaseRouteProblem(r.value), '');
  }
  assert.equal(logsNamespaceProblem('shop'), '');
  assert.equal(existingReleaseProblem(FB), '');
  for (const p of [existingReleaseRouteProblem(''), logsNamespaceProblem(''), logsNamespaceProblem('a'.repeat(64)), existingReleaseProblem({ name: 'fb', namespace: 'a_b' }), existingReleaseProblem({ name: '', namespace: 'a' })]) {
    assert.match(p, /\.$/);
  }
});

test('the plan builders load no Node module, so a browser can run them', () => {
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, from] of readFileSync(file, 'utf8').matchAll(/^(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]/gm)) {
      if (!from.startsWith('.')) assert.fail(`${file} imports ${from}`);
      const next = resolve(dirname(file), from);
      if (existsSync(next)) walk(next);
    }
  };
  for (const entry of ['advisor/reporter.js', 'advisor/splunk-uf.js', 'discovery/types.js']) walk(resolve('test-build/src/lib', entry));
  assert.ok([...seen].some((f) => f.endsWith('existing-release.js')));
});

test('advise_install asks for the namespace, then plans the second release, or upgrades in place on request', async () => {
  const { putSnapshot } = await import('../../src/lib/discovery/snapshot-store.js');
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  const call = async (args: Record<string, unknown>) => {
    const out = await executeAdviseInstall(args as never, {} as never);
    return { data: out.data as Record<string, unknown>, text: JSON.stringify(out) };
  };
  const answers = {
    app: 'receiver', forwarder: 'fluentbit', backends: ['prometheus'], backend_credentials: { prometheus: { secretName: 'prom-creds' } }, airgapped: false, license_source: 'builtin',
  };
  putSnapshot(minimalSnapshot('fluentbit', 'beside-wizard'));
  const asked = (await call({ snapshot_id: 'beside-wizard', ...answers })).data;
  assert.equal(asked.question_id, 'logs-namespace');
  for (const r of EXISTING_RELEASE_ROUTES) assert.ok(String(asked.markdown).includes(r.does));
  const planned = await call({ snapshot_id: 'beside-wizard', logs_namespace: 'shop' });
  assert.equal(planned.data.install_mode, 'beside-existing');
  assert.deepEqual(planned.data.blockers, []);
  assert.match(planned.text, /installs a SECOND fluentbit release beside/);
  const inPlace = (await call({ snapshot_id: 'beside-wizard', existing_release_route: 'in-place' })).data;
  assert.equal(inPlace.install_mode, 'upgrade-existing');

  putSnapshot(minimalSnapshot('fluentbit', 'beside-wizard-down'));
  assert.equal((await call({ snapshot_id: 'beside-wizard-down', ...answers, action: 'teardown' })).data.mode, 'plan');
});
