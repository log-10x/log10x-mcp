/**
 * Reader-facing text of the Kubernetes plans that buildReporterPlan returns:
 * one name per thing, short step text, the Splunk preparation on the HEC
 * routes, verify probes that can fail, the probe that shows the result of the
 * test, and a teardown that removes what the plan created.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse as parseYaml } from 'yaml';

import { buildReporterPlan, RECEIVER_POLICY_STEP_TITLE } from '../../src/lib/advisor/reporter.js';
import type { AdvisePlan } from '../../src/lib/advisor/types.js';
import type { DiscoverySnapshot, ForwarderKind } from '../../src/lib/discovery/types.js';
import { SNAPSHOT_SCHEMA_VERSION } from '../../src/lib/discovery/types.js';

function snapshot(): DiscoverySnapshot {
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    snapshotId: 'plan-text',
    startedAt: '2026-12-01T00:00:00Z',
    finishedAt: '2026-12-01T00:01:00Z',
    kubectl: {
      available: true, context: 'test', namespaces: ['logging'], probedNamespaces: ['logging'],
      forwarders: [], helmReleases: [], log10xApps: [], storageClasses: [], ingressClasses: [], backendAgents: [], serviceAccountIrsa: [],
    },
    aws: { available: false, s3Buckets: [], sqsQueues: [], cwLogGroups: [] },
    recommendations: { suggestedNamespace: 'logging', alreadyInstalled: {} },
    probeLog: [],
  } as DiscoverySnapshot;
}

function upgradeSnapshot(kind: ForwarderKind, containerName: string, chart: string): DiscoverySnapshot {
  const snap = snapshot();
  snap.kubectl.forwarders = [{ kind, namespace: 'logging', workloadKind: 'DaemonSet', workloadName: 'fb', image: 'img', containerName, labels: { 'app.kubernetes.io/instance': 'fb' }, readyReplicas: 1 }] as DiscoverySnapshot['kubectl']['forwarders'];
  snap.kubectl.helmReleases = [{ name: 'fb', namespace: 'logging', chart, status: 'deployed' }] as DiscoverySnapshot['kubectl']['helmReleases'];
  snap.recommendations.existingForwarder = kind;
  return snap;
}

const SPLUNK_OPTS = {
  destination: 'splunk' as const, optimize: true, builtinLicense: true, splunkHecToken: '<HEC token>', outputHost: 'splunk.example.com',
  splunk: { hecUrl: 'https://splunk.example.com:8088/services/collector', compactIndex: 'app_compact' }, backends: [],
};

function splunkUpgradePlan(forwarder: 'fluentbit' | 'fluentd'): Promise<AdvisePlan> {
  const [container, chart] = forwarder === 'fluentbit' ? ['fluent-bit', 'fluent-bit-0.50.0'] : ['fluentd', 'fluentd-0.5.0'];
  return buildReporterPlan({ snapshot: upgradeSnapshot(forwarder, container, chart), app: 'receiver', forwarder, existingReleaseRoute: 'in-place', ...SPLUNK_OPTS });
}

function splunkPlan(forwarder: ForwarderKind): Promise<AdvisePlan> {
  return buildReporterPlan({
    snapshot: snapshot(), app: 'receiver', forwarder, releaseName: 'tenx-lab', namespace: 'logging',
    destination: 'splunk', optimize: true, builtinLicense: true, splunkHecToken: '<HEC token>', outputHost: 'splunk.example.com',
    splunk: { hecUrl: 'https://splunk.example.com:8088/services/collector', compactIndex: 'app_compact' }, backends: [],
  });
}

/** Every string a reader sees: titles, rationales, probe questions and notes. */
function readerText(plan: AdvisePlan): string[] {
  return [
    ...[...plan.install, ...plan.teardown].flatMap((s) => [s.title, s.rationale]),
    ...plan.verify.map((v) => v.question),
    ...plan.notes,
  ];
}

const SPLUNK_FORWARDERS: ForwarderKind[] = ['fluentbit', 'fluentd', 'otel-collector'];
const BANNED = [
  /Tenx/, /10x (Receiver |Reporter )?sidecar/i, /log10x sidecar/i, /\blane\b/, /idempotent/, /by design/, /legacy/i, /—/, /compact encoded/, /no output expected/,
  /\breceiver\b/, /\bengine\b/, /(?<![Ll]og)10x/, /Log10x container/, /encoded events/, /compacted lines/, /encode\(\)/, /licence/, /log10x_configure_engine/,
  /\blines\b/, /the action for the lines above it/, /`\|\| true` lets/, /keepalive true/, /restarts the container/,
];

/** Step text the homepage shows alone and large: a short title and one or two sentences. */
function assertShortSteps(plan: AdvisePlan): void {
  for (const st of [...plan.install, ...plan.teardown]) {
    assert.ok(st.title.length <= 45, st.title);
    const sentences = st.rationale.split(/(?<=[.?!])\s+(?=[A-Z`])/).filter((x) => x.trim() !== '');
    assert.ok(sentences.length <= 2, `${st.title}: ${st.rationale}`);
  }
}

for (const fw of SPLUNK_FORWARDERS) {
  test(`${fw} to Splunk: the Receiver plan names the Receiver, never the Reporter`, async () => {
    const plan = await splunkPlan(fw);
    for (const t of readerText(plan)) {
      assert.doesNotMatch(t, /Reporter/, t);
    }
    const ns = plan.install.find((s) => s.title === 'Create the Kubernetes namespace');
    assert.match(ns?.rationale ?? '', /^The .+ pods run in the namespace `logging`, each with the Log10x Receiver in it\./);
  });

  test(`${fw} to Splunk: reader text carries no tool wording or name variants`, async () => {
    const plan = await splunkPlan(fw);
    // The Collector's verify probes belong to its own Splunk plan code.
    const texts = fw === 'otel-collector' ? readerText({ ...plan, verify: [] }) : readerText(plan);
    for (const t of texts.map((x) => x.replace(/https?:\/\/\S+/g, '<url>'))) {
      for (const b of BANNED) assert.doesNotMatch(t, b, t);
    }
  });

  test(`${fw} to Splunk: the policy step says what the placeholder row does, and its manifest names no MCP tool`, async () => {
    const plan = await splunkPlan(fw);
    const seed = plan.install.find((s) => s.title === RECEIVER_POLICY_STEP_TITLE);
    assert.ok(seed);
    assert.match(seed!.rationale, /^The Log10x Receiver needs a policy to start, and the placeholder policy limits no service, so every event passes and is compacted\./);
    assert.match(seed!.rationale, /The ConfigMap `log10x-action-intent` stores the policy, and a Role lets the pods in `logging` read it\./);
    assert.doesNotMatch(seed!.commands.join('\n'), /log10x_configure_engine/);
    assert.match(seed!.commands.join('\n'), /tenx-seed,1::install seed\n/);
  });

  test(`${fw} to Splunk: the fresh-install teardown deletes what the install created, and verify can see it`, async () => {
    const plan = await splunkPlan(fw);
    const all = plan.teardown.flatMap((s) => s.commands).join('\n');
    assert.doesNotMatch(all, /-credentials/);
    const del = plan.teardown.find((s) => s.title === 'Delete the cluster objects of the install')!;
    assert.ok(del.commands.includes('kubectl -n logging delete configmap log10x-action-intent --ignore-not-found'));
    assert.ok(del.commands.includes('kubectl -n logging delete role,rolebinding log10x-policy-reader --ignore-not-found'));
    const alias = plan.install[0].commands[0].split(' ')[3];
    assert.ok(del.commands.includes(`helm repo remove ${alias}`), del.commands.join('\n'));
    const check = plan.teardown.find((s) => s.title === 'Verify the release and its objects are gone')!.commands;
    assert.ok(check.some((c) => c.includes('configmap/log10x-action-intent role/log10x-policy-reader rolebinding/log10x-policy-reader') && c.endsWith('--ignore-not-found')));
    assert.ok(check.includes(`helm repo list 2>/dev/null | awk '$1 == "${alias}"'`));
    const created = plan.install.flatMap((s) => s.commands).flatMap((c) => [...c.matchAll(/kubectl create secret generic (\S+)/g)].map((m) => m[1]));
    for (const name of created) {
      assert.ok(del.commands.some((c) => c.includes('delete secret') && c.includes(name)), name);
      assert.ok(check.some((c) => c.includes(`secret/${name}`)), name);
    }
    const splunkSide = plan.teardown[plan.teardown.length - 1];
    assert.equal(splunkSide.title, 'Remove the Splunk side');
    assert.match(splunkSide.rationale, /`app_compact` and `tenx_dml`, the HEC token and the Log10x App/);
    assert.ok(splunkSide.commands.includes('# On the Splunk instance:'));
    assert.deepEqual(splunkSide.commands.filter((c) => !c.startsWith('#')), [`rm -rf "\${SPLUNK_HOME:?}/etc/apps/tenx-for-splunk" && find "$SPLUNK_HOME/etc/users" -type d -name tenx-for-splunk -prune -exec rm -rf {} + && "$SPLUNK_HOME/bin/splunk" restart && find "$SPLUNK_HOME/var/log/splunk" -name 'tenx_*.log*' -delete`]);
    assert.ok(!splunkSide.commands[splunkSide.commands.length - 1].startsWith('#'), 'the command ends the block');
  });
}

test('otel-collector to Splunk: teardown deletes the HEC token Secret its install creates', async () => {
  const plan = await splunkPlan('otel-collector');
  const del = plan.teardown.find((s) => s.title === 'Delete the cluster objects of the install')!;
  assert.ok(del.commands.includes('kubectl -n logging delete secret splunk-hec-token --ignore-not-found'), del.commands.join('\n'));
});

test('a license Secret the install creates is deleted in teardown, and none is deleted on the built-in license', async () => {
  const withJwt = await buildReporterPlan({
    snapshot: snapshot(), app: 'receiver', forwarder: 'fluentbit', releaseName: 'tenx-lab', namespace: 'logging',
    destination: 'mock', licenseJwt: 'eyJ.test.jwt', isDemoLicense: false, backends: [],
  });
  const del = withJwt.teardown.find((s) => s.title === 'Delete the cluster objects of the install')!;
  assert.ok(del.commands.includes('kubectl -n logging delete secret log10x-license --ignore-not-found'), del.commands.join('\n'));
  const builtin = await buildReporterPlan({
    snapshot: snapshot(), app: 'receiver', forwarder: 'fluentbit', releaseName: 'tenx-lab', namespace: 'logging', destination: 'mock', builtinLicense: true, backends: [],
  });
  assert.doesNotMatch(builtin.teardown.flatMap((s) => s.commands).join('\n'), /delete secret/);
});

for (const fw of ['fluentbit', 'fluentd'] as const) {
  test(`${fw} to Splunk: step titles are short and each rationale is one or two sentences`, async () => {
    assertShortSteps(await splunkPlan(fw));
    assertShortSteps(await splunkUpgradePlan(fw));
  });

  test(`${fw} to Splunk: Splunk is prepared before the values, with the app, the indexes, the token and the macro`, async () => {
    const plan = await splunkPlan(fw);
    const titles = plan.install.map((s) => s.title);
    const prep = titles.indexOf('Prepare Splunk');
    const values = titles.findIndex((t) => t.startsWith('Write the Helm values'));
    assert.ok(prep >= 0 && prep < values, titles.join(' | '));
    const cmds = plan.install[prep].commands;
    const text = cmds.join('\n');
    assert.ok(text.indexOf('template') < text.indexOf('tenx_sourcetype::*'), 'template is explained before the macro names tenx_sourcetype');
    assert.match(text, /download its package, tenx-for-splunk, from Splunkbase/);
    assert.ok(cmds.includes('tar -xzf tenx-for-splunk-<version>.tar.gz -C "${SPLUNK_HOME:?}/etc/apps" && "$SPLUNK_HOME/bin/splunk" restart'));
    assert.match(text, /Settings > Indexes > New Index, create .+:\n#    app_compact and tenx_dml\./);
    assert.match(text, /Settings > Data inputs > HTTP Event Collector/);
    assert.match(text, /allowed indexes app_compact and tenx_dml\.\n#    The .+ outputs name both indexes, so the token must be allowed to write to each\./);
    assert.match(text, /Settings > Advanced search > Search macros, set the Log10x App's tenx-events macro to:\n#    index=app_compact \(sourcetype::tenx_encoded OR tenx_sourcetype::\*\)\n.+ add this one with OR:\n#    \(index=<existing index> OR index=app_compact\) \(sourcetype::tenx_encoded OR tenx_sourcetype::\*\)/);
    // No command asks for a login: in a pasted block it would read the next line.
    for (const c of cmds) assert.ok(c.startsWith('#') || c.startsWith('tar -xzf ') || c.startsWith('curl -k https://localhost:8088/services/collector/event '), c);
    const tls = fw === 'fluentbit' ? '`TLS.Verify Off`' : '`tls_verify_mode none`';
    assert.equal(
      plan.install[values].rationale.split('. ')[1],
      `In both Splunk outputs, replace \`splunk.example.com\` with the HEC host and \`<HEC token>\` with the HEC token created in Splunk Web, and for a lab HEC with Splunk's self-signed certificate set ${tls}; production keeps verification on.`
    );
    const valuesText = plan.install[values].files!.map((f) => f.contents).join('\n');
    if (fw === 'fluentbit') {
      assert.equal(valuesText.match(/^ {8}TLS\.Verify {8}On$/gm)?.length, 2);
      assert.match(valuesText, /set\n {4}# TLS\.Verify Off in both Splunk outputs\. Production keeps On\./);
    } else {
      assert.equal(valuesText.match(/^ {8}tls_verify_mode peer$/gm)?.length, 2);
      assert.match(valuesText, /set tls_verify_mode none in both\. Production keeps peer\./);
    }
  });

  test(`${fw} to Splunk: the install step says what reaches Splunk and how to see it`, async () => {
    const plan = await splunkPlan(fw);
    const install = plan.install.find((s) => s.title === `Install ${fw === 'fluentbit' ? 'Fluent Bit' : 'Fluentd'} with the Receiver`)!;
    assert.match(install.rationale, /`app_compact`/);
    assert.match(install.rationale, /counts? against the (Splunk )?license while the test runs/);
    assert.match(install.rationale, /a search of `app_compact` without `tx` shows the compact events, and through `tx` the original ones\.$/);
  });

  for (const mode of ['fresh', 'upgrade'] as const) {
    test(`${fw} to Splunk (${mode}): the result probe is the last verify entry`, async () => {
      const plan = mode === 'fresh' ? await splunkPlan(fw) : await splunkUpgradePlan(fw);
      assert.equal(plan.verify[plan.verify.length - 1].name, 'splunk-result');
      assert.equal(plan.verify.filter((v) => v.name === 'splunk-result').length, 1);
    });
  }

  test(`${fw} to Splunk: every verify probe has an expected line, and none ends in a pipe that always exits 0`, async () => {
    const plan = await splunkPlan(fw);
    for (const v of plan.verify) {
      assert.ok(v.expectOutput, v.name);
      assert.doesNotThrow(() => new RegExp(v.expectOutput!), v.name);
      assert.match(v.question, /^[^?]+\?( [A-Z][^?]+\.)?$/, v.question);
      for (const c of v.commands) {
        assert.doesNotMatch(c, /\| head -\d+$/, c);
        assert.doesNotMatch(c, /\\\\/, `no doubled backslash in ${c}`);
      }
    }
    for (const v of plan.verify) assert.match(v.question, /\? [A-Z]/, `${v.name} says what a passing check shows`);
    const sidecar = plan.verify.find((v) => v.name === 'sidecar-alive')!;
    assert.match(sidecar.commands[0], /\.status\.containerStatuses\[\?\(@\.name=="log10x"\)\]\.ready/);
    assert.ok(new RegExp(sidecar.expectOutput!).test('tenx-lab-x log10x ready=true\n'));
    assert.ok(!new RegExp(sidecar.expectOutput!).test('tenx-lab-x log10x ready=\n'));
    assert.ok(!new RegExp(sidecar.expectOutput!).test('tenx-lab-x log10x ready=false\n'));
    const handoff = plan.verify.find((v) => v.name === 'forwarder-handoff')!;
    const re = new RegExp(handoff.expectOutput!);
    if (fw === 'fluentbit') {
      assert.ok(re.test('tenx-lab-x fluentbit_output_proc_records_total{name="forward.0"} 1234 1700000000000\n'));
      assert.ok(!re.test('tenx-lab-x fluentbit_output_proc_records_total{name="forward.0"} 0 1700000000000\n'));
      assert.ok(!re.test('tenx-lab-x \n'));
    } else {
      assert.ok(re.test('pod/tenx-lab-x connected to the Receiver\n'));
      assert.ok(!re.test('pod/tenx-lab-x no connection to the Receiver\n'));
    }
  });

  test(`${fw} to Splunk: the result probe pins the searches and keeps its question to one sentence`, async () => {
    const plan = await splunkPlan(fw);
    const result = plan.verify.find((v) => v.name === 'splunk-result')!;
    assert.equal(result.question, 'How much smaller is the last hour of events in Splunk? The last row reads `measured`, and `events_smaller_pct` gives the answer in percent. `license_bytes` is what Splunk counted against the license.');
    assert.ok(result.commands.some((c) => /^# Expected: one row whose verdict reads measured, with compact_chars, .+ beside original_chars, /.test(c)));
    assert.ok(result.commands.some((c) => /^# A short run counts every template record in full, .+ can be below zero/.test(c)));
    const re = new RegExp(result.expectOutput!);
    assert.ok(re.test('events,original_chars,compact_chars,template_chars,license_bytes,events_smaller_pct,smaller_pct_with_templates,verdict\n12,4000,1500,300,1800,62.5,55,measured\n'));
    assert.ok(!re.test('events,original_chars,compact_chars,template_chars,license_bytes,events_smaller_pct,smaller_pct_with_templates,verdict\n0,0,0,0,0,,,"no figure"\n'));
    const commands = result.commands.filter((c) => !c.startsWith('#'));
    assert.deepEqual(commands, result.commands.slice(-1), 'one command, at the end');
    const searches = commands[0].split(' && \\\n');
    assert.equal(searches.length, 2);
    assert.ok(searches.every((c) => c.startsWith(`curl -sS -u "$SPLUNK_USER" "https://$SPLUNK_SEARCH_HEAD:8089/services/search/jobs/export" -d output_mode=csv`)));
    assert.ok(searches[0].includes("--data-urlencode search='search index=app_compact NOT sourcetype=hec_token_check earliest=-60m | head 1 | eval compact=_raw | table _time compact | appendcols [search earliest=-60m `tx` index=app_compact | head 1 | eval expanded=_raw | table expanded]'"));
    assert.ok(searches[1].endsWith(
      "--data-urlencode search='search earliest=-60m `tx` index=app_compact | stats count as events sum(eval(len(_raw))) as original_chars | appendcols [search index=app_compact NOT sourcetype=hec_token_check earliest=-60m | stats sum(eval(len(_raw))) as compact_chars] | appendcols [search index=tenx_dml NOT sourcetype=hec_token_check earliest=-60m | stats sum(eval(len(_raw))) as template_chars] | appendcols [search index=_internal source=*license_usage.log type=Usage (idx=app_compact OR idx=tenx_dml) earliest=-60m | stats sum(b) as license_bytes] | fillnull value=0 | eval events_smaller_pct=if(original_chars>0, round(100*(1-compact_chars/original_chars), 1), null()), smaller_pct_with_templates=if(original_chars>0, round(100*(1-(compact_chars+template_chars)/original_chars), 1), null()), verdict=if(events>0 AND compact_chars>0, \"measured\", \"no figure\")'"
    ));
    const comments = result.commands.filter((c) => c.startsWith('#')).join('\n');
    for (const col of ['events', 'original_chars', 'compact_chars', 'template_chars', 'license_bytes', 'events_smaller_pct', 'verdict']) {
      assert.match(comments, new RegExp(`#\\s+${col}[:,]`), col);
    }
    assert.match(comments, /original_chars: their length after `tx` expands them/);
    assert.match(comments, /one per template \(again after it restarts\), so their share falls as events arrive/);
    assert.match(comments, /license_bytes: what Splunk counted against the license for both indexes/);
    for (const c of searches) {
      // `tx` opens a base search: it cannot follow a pipe, and the app refuses earliest= or latest= after it.
      assert.ok(!c.includes('| `tx`'), c);
      for (const search of c.split('[')) {
        const at = search.indexOf('`tx`');
        if (at >= 0) assert.doesNotMatch(search.slice(at).split(' | ')[0], /\b(earliest|latest)=/, search);
      }
    }
  });
}

for (const fw of ['fluentbit', 'fluentd'] as const) {
  test(`${fw} to Splunk: the compact index passed in reaches the values, Prepare Splunk, the result probe and teardown, and no other does`, async () => {
    const plan = await buildReporterPlan({
      snapshot: snapshot(), app: 'receiver', forwarder: fw, releaseName: 'tenx-lab', namespace: 'logging',
      ...SPLUNK_OPTS, splunk: { hecUrl: 'https://splunk.example.com:8088/services/collector', compactIndex: 'zz_idx' },
    });
    const values = plan.install.find((s) => s.title.startsWith('Write the Helm values'))!.files![0].contents;
    assert.match(values, fw === 'fluentbit' ? /^ {8}event_index {7}zz_idx$/m : /^ +index zz_idx$/m);
    assert.ok(plan.install.find((s) => s.title === 'Prepare Splunk')!.commands.join('\n').includes('index=zz_idx (sourcetype::tenx_encoded OR tenx_sourcetype::*)'));
    assert.ok(plan.verify.find((v) => v.name === 'splunk-result')!.commands.every((c) => !c.startsWith('curl') || c.includes('index=zz_idx')));
    assert.match(plan.teardown.find((s) => s.title === 'Remove the Splunk side')!.rationale, /`zz_idx`/);
    const all = JSON.stringify(plan);
    assert.doesNotMatch(all, /app_compact|<compact index>/);
  });

  test(`${fw} to Splunk: without a compact index the output names none and the token's default index takes the events`, async () => {
    const plan = await buildReporterPlan({
      snapshot: snapshot(), app: 'receiver', forwarder: fw, releaseName: 'tenx-lab', namespace: 'logging', ...SPLUNK_OPTS, splunk: undefined,
    });
    const values = plan.install.find((s) => s.title.startsWith('Write the Helm values'))!.files![0].contents;
    assert.equal(values.match(fw === 'fluentbit' ? /event_index/g : /^ +index /gm)?.length, 1, 'only the template output names an index');
    assert.match(plan.install.find((s) => s.title === 'Prepare Splunk')!.commands.join('\n'), /default index <compact index>\./);
  });

  test(`${fw} to Splunk: step order does not depend on option values`, async () => {
    const a = (await splunkPlan(fw)).install.map((s) => s.title);
    const b = (await buildReporterPlan({
      snapshot: snapshot(), app: 'receiver', forwarder: fw, releaseName: 'zz-rel', namespace: 'zz-ns',
      ...SPLUNK_OPTS, splunkHecToken: 'zz-token', outputHost: 'zz.host', splunk: { hecUrl: 'https://zz.host:8088/services/collector', compactIndex: 'zz_idx' },
    })).install.map((s) => s.title);
    assert.deepEqual(b, a);
  });
}

test('fluentd: the kustomize patch reaches a DaemonSet as well as a Deployment', async () => {
  const plan = await splunkPlan('fluentd');
  const kz = plan.install.flatMap((s) => s.files ?? []).find((f) => f.path === 'tenx-kustomize/kustomization.yaml')!;
  assert.match(kz.contents, /target: \{ kind: Deployment\|DaemonSet, name: tenx-lab-fluentd \}/);
});

test('a fresh Fluent Bit install says what an existing forwarder means for the test', async () => {
  const plan = await splunkPlan('fluentbit');
  assert.ok(plan.notes.some((n) => n.startsWith("If a forwarder already sends this cluster's container logs to Splunk, each log arrives twice while both run.")));
  const align = plan.preflight.find((p) => p.name === 'forwarder alignment')!;
  assert.equal(align.detail, 'no Fluent Bit release found in the cluster: the plan installs a new one');
  const upgrade = await splunkUpgradePlan('fluentbit');
  assert.ok(!upgrade.notes.some((n) => n.startsWith('If a forwarder already sends')));
});

test('a token passed in full leaves no replace instruction for it in the values step', async () => {
  const plan = await buildReporterPlan({
    snapshot: snapshot(), app: 'receiver', forwarder: 'fluentbit', releaseName: 'tenx-lab', namespace: 'logging',
    destination: 'splunk', optimize: true, builtinLicense: true, splunkHecToken: '11111111-2222-3333-4444-555555555555', outputHost: 'hec.corp.internal', backends: [],
  });
  const values = plan.install.find((s) => s.title === 'Write the Helm values file');
  assert.doesNotMatch(values?.rationale ?? '', /replace/);
  assert.match(values?.rationale ?? '', /In both Splunk outputs, for a lab HEC/);
});

test('a non-Splunk destination has its own delivery probe and no Splunk step', async () => {
  const plan = await buildReporterPlan({
    snapshot: snapshot(), app: 'receiver', forwarder: 'fluentbit', releaseName: 'tenx-lab', namespace: 'logging',
    destination: 'elasticsearch', optimize: false, builtinLicense: true, backends: [],
  });
  assert.ok(!plan.install.some((s) => s.title === 'Prepare Splunk'));
  assert.ok(!plan.teardown.some((s) => s.title === 'Remove the Splunk side'));
  assert.equal(plan.verify[plan.verify.length - 1].name, 'destination-delivery');
  assert.match(plan.install.find((s) => s.title === 'Write the Helm values file')!.rationale, /send the events it returns to Elasticsearch\./);
});

test('every text the plan shows uses one name per thing, and events are sent', async () => {
  for (const forwarder of ['fluentbit', 'fluentd', 'otel-collector', 'vector', 'filebeat', 'logstash'] as ForwarderKind[]) {
    for (const [destination, optimize] of [['splunk', true], ['mock', false], ['elasticsearch', false]] as const) {
      const plan = await buildReporterPlan({
        snapshot: snapshot(), app: 'receiver', forwarder, releaseName: 'tenx-lab', namespace: 'logging', destination, optimize,
        builtinLicense: true, splunkHecToken: '<HEC token>', outputHost: 'splunk.example.com',
        splunk: { hecUrl: 'https://splunk.example.com:8088/services/collector', compactIndex: 'app_compact' }, backends: [],
      });
      const steps = [...plan.install, ...plan.verify, ...plan.teardown] as Array<{ title?: string; rationale?: string; question?: string; commands?: string[]; files?: Array<{ contents: string }> }>;
      const text = steps
        .flatMap((s) => [s.title, s.rationale, s.question, ...(s.commands ?? []), ...(s.files ?? []).map((f) => f.contents)])
        .join('\n')
        .replace(/sidecar-patch\.yaml/g, '');
      for (const word of [/sidecar/i, /\bhand(s|ed|ing)? (its|them|it|off|every)\b/i, /handoff/i, /10x engine/, /Splunk app\b/, /OTel Collector/]) {
        assert.doesNotMatch(text, word, `${forwarder} to ${destination}`);
      }
    }
  }
});

test('the Reporter plan names the Reporter and deletes no Secret it did not create', async () => {
  const plan = await buildReporterPlan({
    snapshot: snapshot(), app: 'reporter', forwarder: 'fluentbit', releaseName: 'tenx-reporter', namespace: 'logging', builtinLicense: true, backends: [],
  });
  const ns = plan.install.find((s) => s.title === 'Create the Kubernetes namespace');
  assert.match(ns?.rationale ?? '', /^Creates the namespace `logging` for the Reporter, a Log10x DaemonSet/);
  for (const t of readerText(plan)) {
    assert.doesNotMatch(t, /sidecar/, t);
  }
  assert.doesNotMatch(plan.teardown.flatMap((s) => s.commands).join('\n'), /delete secret/);
});

test('the teardown of an upgrade rolls the release back and uninstalls nothing', async () => {
  const plan = await buildReporterPlan({ snapshot: upgradeSnapshot('fluentbit', 'fluent-bit', 'fluent-bit-0.50.0'), app: 'receiver', forwarder: 'fluentbit', existingReleaseRoute: 'in-place', destination: 'mock', builtinLicense: true, backends: [] });
  assert.equal(plan.installMode, 'upgrade-existing');
  const upgrade = plan.install.find((s) => s.title === 'Upgrade the Fluent Bit release')!.commands.join('\n');
  assert.match(upgrade, /\[ -s fb-revision-before-receiver \] \|\| helm -n logging status fb .* > fb-revision-before-receiver/);
  assert.ok(upgrade.indexOf('fb-revision-before-receiver') < upgrade.indexOf('helm upgrade fb'), 'the revision is recorded before the upgrade');
  const teardown = plan.teardown.flatMap((s) => s.commands).join('\n');
  assert.match(teardown, /^helm -n logging rollback fb "\$\(cat fb-revision-before-receiver\)"/m);
  assert.doesNotMatch(teardown, /uninstall|delete pvc/);
  assert.ok(!plan.teardown.flatMap((s) => s.commands).some((c) => c.startsWith('helm repo remove')));
  const seed = plan.install.find((s) => s.title === RECEIVER_POLICY_STEP_TITLE);
  assert.match(seed!.rationale, /^The Log10x Receiver needs a policy to start/);
});

test('advise_install: a Fluent Bit Receiver with log_destination splunk gets the Splunk compact plan', async () => {
  const { putSnapshot } = await import('../../src/lib/discovery/snapshot-store.js');
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  const snap = upgradeSnapshot('fluentbit', 'fluent-bit', 'fluent-bit-0.50.0');
  snap.snapshotId = 'plan-text-fb-splunk';
  putSnapshot(snap);
  const out = await executeAdviseInstall(
    {
      snapshot_id: 'plan-text-fb-splunk', app: 'receiver', forwarder: 'fluentbit', existing_release_route: 'in-place', log_destination: 'splunk',
      splunk: { hec_url: 'https://hec.corp.internal:8088/services/collector', compact_index: 'zz_idx', sourcetype: 'zz:type' },
      backends: ['prometheus'], backend_credentials: { prometheus: { secretName: 'prom-creds' } }, airgapped: false, license_source: 'builtin',
    } as never,
    {} as never,
  );
  const d = out.data as Record<string, unknown>;
  assert.equal(d.mode, 'plan');
  const md = String(d.markdown);
  assert.doesNotMatch(md, /log_destination splunk plans the Receiver for/);
  assert.match(md, /### \d+\. Prepare Splunk/);
  assert.match(md, /event_index {7}zz_idx/);
  assert.match(md, /tenx_sourcetype zz:type/);
  assert.match(md, /Host {14}hec\.corp\.internal/);
  assert.match(md, /splunk-result/);
});

for (const fw of ['fluentbit', 'fluentd'] as const) {
  for (const destination of ['mock', 'elasticsearch'] as const) {
    test(`${fw} to ${destination}: every verify question is one question`, async () => {
      const plan = await buildReporterPlan({
        snapshot: snapshot(), app: 'receiver', forwarder: fw, releaseName: 'tenx-lab', namespace: 'logging', destination, optimize: true, builtinLicense: true, backends: [],
      });
      for (const v of plan.verify) assert.match(v.question, /^[^?]+\?( [A-Z][^?]+\.)?$/, v.question);
    });
  }
}

const valuesOf = (plan: AdvisePlan) =>
  parseYaml(plan.install.flatMap((s) => s.files ?? []).find((f) => f.path.endsWith('-values.yaml'))!.contents);

test('fluentbit: the container runtime time crosses the Receiver in a field and is restored', async () => {
  const { config } = valuesOf(await splunkPlan('fluentbit'));
  assert.match(config.service, /Parsers_File \/fluent-bit\/etc\/conf\/tenx_parsers\.conf/);
  assert.match(config.extraFiles['tenx_parsers.conf'], /Name tenx_record_time\n[\s\S]*Time_Key time\n\s+Time_Format %Y-%m-%dT%H:%M:%S\.%L%z/);
  const at = (re: RegExp) => { const i = config.filters.search(re); assert.ok(i >= 0, String(re)); return i; };
  // The copy precedes the kubernetes filter, which can merge a field named time from a JSON line.
  assert.ok(at(/Name modify\n\s+Match kube\.\*\n\s+Copy time tenx_record_time/) < at(/Name kubernetes/));
  at(/Name parser\n\s+Match tenx\.\*\n\s+Key_Name tenx_record_time\n\s+Parser tenx_record_time\n\s+Reserve_Data On/);
});

test('fluentd: the container runtime time crosses the Receiver in a field and is restored', async () => {
  const files = valuesOf(await splunkPlan('fluentd')).fileConfigs;
  const ingest: string = files['02_filters.conf'];
  const out: string = files['04_outputs.conf'];
  assert.ok(ingest.indexOf('tenx_record_time ${time.strftime("%s.%N")}') > 0);
  assert.ok(ingest.indexOf('tenx_record_time') < ingest.indexOf('@id out_to_tenx'));
  assert.match(out, /renew_time_key tenx_record_time\n\s+remove_keys tenx_record_time/);
  assert.ok(out.indexOf('renew_time_key') < out.indexOf('time ${time.to_f}'), 'the time is restored before an envelope reads it');
});

test('empty lines leave before the handoff, since the Receiver returns them as compact events', async () => {
  const fb = valuesOf(await splunkPlan('fluentbit')).config;
  assert.match(fb.filters, /Name grep\n\s+Match kube\.\*\n\s+Exclude log \\A\[\\r\\n\]\*\\z\n/);
  assert.doesNotMatch(fb.filters, /log \^\$/);
  const fd = valuesOf(await splunkPlan('fluentd')).fileConfigs;
  assert.match(fd['02_filters.conf'], /key log\n\s+pattern \/\\A\[\\r\\n\]\*\\z\/[\s\S]*@id out_to_tenx/);
  assert.doesNotMatch(fd['04_outputs.conf'], /@type grep/);
});

for (const destination of ['splunk', 'mock'] as const) {
  test(`the Receiver's connection notice is dropped on the return path to ${destination}`, async () => {
    const plan = (forwarder: 'fluentbit' | 'fluentd') =>
      destination === 'splunk'
        ? splunkPlan(forwarder)
        : buildReporterPlan({ snapshot: snapshot(), app: 'receiver', forwarder, releaseName: 'tenx-lab', namespace: 'logging', destination, builtinLicense: true, backends: [] });
    assert.match(valuesOf(await plan('fluentbit')).config.filters, /Name grep\n\s+Match tenx\.tenx-stdout\n\s+Regex log \./);
    assert.match(valuesOf(await plan('fluentd')).fileConfigs['04_outputs.conf'], /<match tenx-stdout>\n\s+@type null/);
  });
}

/** Matches a shell glob whose only wildcard is `*`. */
function matchesGlob(path: string, glob: string): boolean {
  const parts = glob.split('*');
  const last = parts.pop()!;
  if (!path.startsWith(parts[0]) || !path.endsWith(last)) return false;
  let at = parts[0].length;
  for (const part of parts.slice(1)) {
    const found = path.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return at <= path.length - last.length;
}

test('both forwarders skip their own log files by namespace and container, not by a name any pod may have', async () => {
  const fb: string = valuesOf(await splunkPlan('fluentbit')).config.inputs;
  const fd: string = valuesOf(await splunkPlan('fluentd')).fileConfigs['01_sources.conf'];
  const globs = {
    fluentbit: /Exclude_Path (\S+)/.exec(fb)![1].split(','),
    fluentd: JSON.parse(/exclude_path (\[.*\])/.exec(fd)![1]) as string[],
  };
  const id = 'a'.repeat(64);
  for (const [fw, list] of Object.entries(globs)) {
    const container = fw === 'fluentbit' ? 'fluent-bit' : 'fluentd';
    const skips = (file: string) =>
      list.some((g) => matchesGlob(`/var/log/containers/${file}`, g));
    assert.ok(skips(`tenx-lab-${container}-x1_logging_${container}-${id}.log`));
    assert.ok(skips(`tenx-lab-${container}-x1_logging_log10x-${id}.log`));
    assert.ok(!skips(`feed-mock-${container}_logging_feed-${id}.log`));
    assert.ok(!skips(`${container}-dashboard-1_shop_web-${id}.log`));
  }
});

test('empty lines are dropped before the handoff to every destination', async () => {
  const mock = (forwarder: 'fluentbit' | 'fluentd') =>
    buildReporterPlan({ snapshot: snapshot(), app: 'receiver', forwarder, releaseName: 'tenx-lab', namespace: 'logging', destination: 'mock', builtinLicense: true, backends: [] });
  assert.match(valuesOf(await mock('fluentbit')).config.filters, /Match kube\.\*\n\s+Exclude log /);
  assert.match(valuesOf(await mock('fluentd')).fileConfigs['02_filters.conf'], /@type grep\n\s+<exclude>\n\s+key log/);
});

test('the uninstall step waits for the pods to be gone, for a bounded time', async () => {
  const plan = await splunkPlan('fluentbit');
  assert.match(
    plan.teardown[0].commands.join('\n'),
    /helm -n logging uninstall tenx-lab\n[\s\S]*kubectl -n logging wait --for=delete pod -l app\.kubernetes\.io\/instance=tenx-lab --timeout=180s$/,
  );
});

test('fluentd to Splunk: the outputs post HEC envelopes with the built-in http output', async () => {
  const plan = await splunkPlan('fluentd');
  const values = parseYaml(plan.install.flatMap((s) => s.files ?? []).find((f) => f.path.endsWith('-values.yaml'))!.contents);
  const out: string = values.fileConfigs['04_outputs.conf'];
  assert.doesNotMatch(out, /splunk_hec/);
  assert.equal(out.match(/@type http$/gm)?.length, 2);
  assert.equal(out.match(/endpoint https:\/\/splunk\.example\.com:8088\/services\/collector\/event$/gm)?.length, 2);
  assert.equal(out.match(/headers \{"Authorization":"Splunk <HEC token>"\}$/gm)?.length, 2);
  assert.match(out, /time \$\{time\.to_f\}\n\s+index tenx_dml\n\s+sourcetype tenx_dml_raw_json\n\s+event \$\{record\}\n/);
  assert.match(out, /time \$\{time\.to_f\}\n\s+index app_compact\n\s+sourcetype tenx_encoded\n\s+host "#\{ENV\['K8S_NODE_NAME'\]\}"\n\s+source \$\{record\["source"\]\}\n\s+event \$\{record\["log"\]\}\n\s+fields \$\{record\.slice\("tenx_time", "stream", .*"k8s_host"\)\.compact\}\n/);
  assert.ok(out.indexOf('<match tenx-template>') < out.indexOf('event ${record["log"]}'), 'template records leave before the compact-event filters');
  assert.match(out, /k8s_docker_id \$\{record\.dig\("docker", "container_id"\)\}/);
});

for (const fw of ['fluentbit', 'fluentd'] as const) {
  const build = (splunk: Record<string, unknown>) =>
    buildReporterPlan({
      snapshot: snapshot(), app: 'receiver', forwarder: fw, releaseName: 'tenx-lab', namespace: 'logging', ...SPLUNK_OPTS,
      splunk: { ...SPLUNK_OPTS.splunk, ...splunk } as never,
    });
  const filesText = (plan: AdvisePlan) => plan.install.flatMap((s) => s.files ?? []).map((f) => f.contents).join('\n');

  test(`${fw} to Splunk: compact events carry the original sourcetype, the log file as source and the node as host`, async () => {
    const plan = await build({ sourcetype: 'kube:container' });
    assert.deepEqual(plan.blockers, []);
    const text = filesText(plan);
    if (fw === 'fluentbit') {
      assert.match(text, /^ {8}Path_Key source$/m);
      assert.match(text, /Add {11}tenx_sourcetype kube:container\n/);
      assert.match(text, /event_host {8}\$k8s_host\n {8}event_source {6}\$source\n/);
      assert.match(text, /event_field {7}tenx_sourcetype \$tenx_sourcetype\n/);
      assert.equal(text.match(/event_source /g)?.length, 1, 'template records keep the source of the token');
      assert.equal(text.match(/^ {8}Retry_Limit {7}False$/gm)?.length, 2);
    } else {
      assert.match(text, /^ {6}path_key source$/m);
      assert.match(text, /^ {10}tenx_sourcetype kube:container$/m);
      assert.match(text, /host "#\{ENV\['K8S_NODE_NAME'\]\}"\n\s+source \$\{record\["source"\]\}\n/);
      assert.match(text, /fields \$\{record\.slice\("tenx_sourcetype", "tenx_time", "stream"/);
      assert.equal(text.match(/retryable_response_codes 401,403,/g)?.length, 2);
    }
    assert.ok(!plan.notes.some((n) => n.startsWith('The plan names no original sourcetype')));
  });

  test(`${fw} to Splunk: compact events alone carry tenx_time=sender, so the Log10x App keeps their time`, async () => {
    for (const splunk of [{ sourcetype: 'kube:container' }, {}]) {
      const text = filesText(await build(splunk));
      if (fw === 'fluentbit') {
        assert.match(text, /Match_Regex {3}\^tenx\\\.\(\?!tenx-template\)\.\*\n {8}Add {11}tenx_time sender\n/);
        const [templates, events] = text.slice(text.indexOf('# Template records go to')).split('# Compact events.');
        assert.doesNotMatch(templates, /tenx_time/);
        assert.match(events, /event_field {7}tenx_time \$tenx_time\n/);
      } else {
        const [templates, events] = text.slice(text.indexOf('# Template records go to')).split('# Lift the Kubernetes metadata');
        assert.doesNotMatch(templates, /tenx_time/);
        assert.match(events, /^ {10}tenx_time sender$/m);
        assert.match(events, /fields \$\{record\.slice\([^)]*"tenx_time"/);
      }
    }
  });

  test(`${fw} to Splunk: without a sourcetype the outputs send none and a note says how to pass it`, async () => {
    const plan = await build({});
    assert.doesNotMatch(filesText(plan), /tenx_sourcetype/);
    assert.ok(plan.notes.some((n) => /Pass `splunk\.sourcetype`/.test(n)));
  });

  test(`${fw} to Splunk: the field profile is the engine's last argument, after groupJoinLines false`, async () => {
    const text = filesText(await build({ fieldProfile: 'fortigate' }));
    assert.match(text, /- "groupJoinLines"\n\s+- "false"\n\s+- "@run\/fields\/fortigate\.yaml"\n\s+env:/);
  });

  test(`${fw} to Splunk: a profile that reads nothing here and a sourcetype outside Splunk's names are refused`, async () => {
    for (const fieldProfile of ['kubernetes-json', 'stream-dns']) {
      const plan = await build({ fieldProfile });
      assert.ok(plan.blockers.some((b) => b.includes(`\`${fieldProfile}\``)), fieldProfile);
      assert.equal(plan.install.length, 0);
    }
    assert.ok((await build({ sourcetype: 'a b\n[OUTPUT]' })).blockers.length > 0);
  });

  test(`${fw} to Splunk: empty lines are dropped, and the token is checked before the install`, async () => {
    const plan = await build({});
    assert.match(filesText(plan), fw === 'fluentbit' ? /Exclude log \\A\[\\r\\n\]\*\\z\n/ : /pattern \/\\A\[\\r\\n\]\*\\z\//);
    const titles = plan.install.map((s) => s.title);
    const check = plan.install[titles.indexOf('Prepare Splunk')].commands.find((c) => c.startsWith('curl -k https://localhost:8088/'))!;
    assert.match(check, /-H "Authorization: Splunk <HEC token>" -d '\{"event":"token check","sourcetype":"hec_token_check","index":"app_compact"\}'$/);
    assert.ok(titles.indexOf('Prepare Splunk') < titles.indexOf(`Install ${fw === 'fluentbit' ? 'Fluent Bit' : 'Fluentd'} with the Receiver`));
  });
}

test('fluentd: a fresh install tails the container logs and answers the chart probes', async () => {
  const plan = await splunkPlan('fluentd');
  const values = parseYaml(plan.install.flatMap((s) => s.files ?? []).find((f) => f.path.endsWith('-values.yaml'))!.contents);
  assert.equal(values.kind, 'DaemonSet');
  assert.equal(values.image.repository, 'fluent/fluentd-kubernetes-daemonset');
  assert.equal(values.rbac.create, true);
  assert.equal(values.mountVarLogDirectory, true);
  assert.deepEqual(values.livenessProbe, { initialDelaySeconds: 90 });
  const sources: string = values.fileConfigs['01_sources.conf'];
  assert.ok(sources.includes('exclude_path ["/var/log/containers/*_logging_fluentd-*.log","/var/log/containers/*_logging_log10x-*.log"]'), sources);
  assert.match(sources, /@type prometheus\n\s+bind 0\.0\.0\.0\n\s+port 24231\n\s+metrics_path \/metrics/);
  assert.match(values.fileConfigs['02_filters.conf'], /@type kubernetes_metadata/);
  assert.match(values.fileConfigs['02_filters.conf'], /separator ""\n\s+partial_key logtag\n\s+partial_value P\n\s+stream_identity_key stream/);
});

test('fluentd: a plan for an existing release is refused, and a new release name installs beside it', async () => {
  const refused = await splunkUpgradePlan('fluentd');
  assert.equal(refused.install.length, 0);
  assert.ok(refused.blockers.some((b) => /would replace its sources, filters and outputs\. Pass a new `release_name`/.test(b)));
  const beside = await buildReporterPlan({
    snapshot: upgradeSnapshot('fluentd', 'fluentd', 'fluentd-0.5.0'), app: 'receiver', forwarder: 'fluentd', releaseName: 'tenx-lab', logsNamespace: 'shop', ...SPLUNK_OPTS,
  });
  assert.deepEqual(beside.blockers, []);
  assert.equal(beside.installMode, 'beside-existing');
});

test('advise_install: a Fluentd Receiver with log_destination splunk gets the Splunk compact plan', async () => {
  const { putSnapshot } = await import('../../src/lib/discovery/snapshot-store.js');
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  const snap = snapshot();
  snap.snapshotId = 'plan-text-fd-splunk';
  putSnapshot(snap);
  const out = await executeAdviseInstall(
    {
      snapshot_id: 'plan-text-fd-splunk', app: 'receiver', forwarder: 'fluentd', log_destination: 'splunk',
      splunk: { hec_url: 'https://hec.corp.internal:8088/services/collector', compact_index: 'zz_idx', sourcetype: 'zz:type' },
      backends: ['prometheus'], backend_credentials: { prometheus: { secretName: 'prom-creds' } }, airgapped: false, license_source: 'builtin',
    } as never,
    {} as never,
  );
  const d = out.data as Record<string, unknown>;
  assert.equal(d.mode, 'plan');
  assert.deepEqual(d.blockers, []);
  const md = String(d.markdown);
  assert.match(md, /### \d+\. Prepare Splunk/);
  assert.match(md, /index zz_idx/);
  assert.match(md, /tenx_sourcetype zz:type/);
  assert.match(md, /endpoint https:\/\/hec\.corp\.internal:8088\/services\/collector\/event/);
  assert.match(md, /splunk-result/);
  assert.match(md, /Remove the Splunk side/);
});

for (const [name, splunk, refusal] of [
  ['profile', { field_profile: 'kubernetes-json' }, /`kubernetes-json` field profile/],
  ['sourcetype', { sourcetype: 'a b' }, /holds a character other than/],
] as const) {
  test(`advise_install: a refused ${name} leaves a Fluent Bit session, so the next call plans`, async () => {
    const { putSnapshot } = await import('../../src/lib/discovery/snapshot-store.js');
    const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
    const snap = upgradeSnapshot('fluentbit', 'fluent-bit', 'fluent-bit-0.50.0');
    snap.snapshotId = `plan-text-fb-refused-${name}`;
    putSnapshot(snap);
    const call = async (extra: Record<string, unknown>) =>
      String(((await executeAdviseInstall({ snapshot_id: snap.snapshotId, ...extra } as never, {} as never)).data as Record<string, unknown>).markdown);
    const first = await call({
      app: 'receiver', forwarder: 'fluentbit', existing_release_route: 'in-place', log_destination: 'splunk', splunk: { compact_index: 'zz_idx', ...splunk },
      backends: ['prometheus'], backend_credentials: { prometheus: { secretName: 'prom-creds' } }, airgapped: false, license_source: 'builtin',
    });
    assert.match(first, refusal);
    const next = await call({});
    assert.doesNotMatch(next, refusal);
    assert.match(next, /helm upgrade fb/);
    assert.match(next, /zz_idx/);
  });
}

test('the teardown deletes a namespace the install created, and leaves one the cluster had', async () => {
  const cluster = (namespaces: string[]) => ({ ...snapshot(), kubectl: { ...snapshot().kubectl, namespaces } }) as DiscoverySnapshot;
  for (const forwarder of ['fluentbit', 'fluentd', 'otel-collector'] as const) {
    const build = (namespaces: string[], over: { skipInstall?: boolean; skipVerify?: boolean } = {}) =>
      buildReporterPlan({
        snapshot: cluster(namespaces), app: 'receiver', forwarder, namespace: 'trial', builtinLicense: true, backends: [], destination: 'splunk', optimize: true,
        splunkHecToken: '<HEC token>', splunk: { compactIndex: 'app_compact' }, ...over,
      });
    const parts = (p: AdvisePlan) => ({ text: p.teardown.map((s) => s.rationale).join(' '), commands: p.teardown.flatMap((s) => s.commands).join('\n') });
    const remove = /^kubectl delete namespace trial --ignore-not-found$/m;

    const absent = await build(['default', 'kube-system']);
    const [created, before, unread] = [parts(absent), parts(await build(['default', 'trial'])), parts(await build([]))];
    assert.match(created.commands, remove);
    assert.match(created.commands, /^kubectl get namespace trial --ignore-not-found$/m);
    assert.match(created.text, /the namespace `trial`, which the install created\./);
    assert.doesNotMatch(before.commands, remove);
    assert.match(before.text, /The namespace `trial` was there when the cluster was read, so it stays\./);
    assert.doesNotMatch(unread.commands, remove);
    assert.match(unread.text, /The namespace `trial` stays: where the install created it and nothing else uses it, `kubectl delete namespace trial` removes it\./);
    for (const { text } of [created, before, unread]) assert.equal(text.split('namespace `trial`').length, 2);
    assert.deepEqual((await build(['default', 'kube-system'], { skipInstall: true, skipVerify: true })).teardown, absent.teardown);
  }
});
