/**
 * Where Splunk runs, as a choice of the Splunk plans: the default leaves every
 * plan as it is, and Splunk Cloud turns the Splunk side into actions and
 * searches in Splunk Web, with no command for a Splunk host.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';

import {
  DEFAULT_SPLUNK_DEPLOYMENT,
  DEFAULT_SPLUNK_HEC_CERTIFICATE,
  SPLUNK_DEPLOYMENTS,
  SPLUNK_HEC_CERTIFICATES,
  buildReporterPlan,
  splunkCloudHecProblem,
  splunkDeploymentProblem,
  splunkHecCertificateProblem,
  splunkHecCertificateWarning,
  type ReporterAdviseArgs,
  type SplunkDeployment,
  type SplunkHecForwarder,
} from '../../src/lib/advisor/reporter.js';
import { SPLUNK_UF_ROUTES, splunkUfDeploymentProblem, splunkUfPlanParts, type SplunkUfPlanOptions } from '../../src/lib/advisor/splunk-uf.js';
import { splunkResultProbe } from '../../src/lib/advisor/splunk-hec-plan.js';
import { searchLines } from '../../src/lib/advisor/splunk-deployment.js';
import { COLLECTOR_SPLUNK_EXPORTER } from '../../src/lib/advisor/collector-splunk.js';
import { renderPlan } from '../../src/lib/advisor/render.js';
import { buildPlanSummary } from '../../src/lib/advisor/envelope.js';
import type { AdvisePlan } from '../../src/lib/advisor/types.js';
import { SNAPSHOT_SCHEMA_VERSION, type DiscoverySnapshot, type ForwarderKind } from '../../src/lib/discovery/types.js';

const FORWARDERS: ForwarderKind[] = ['fluentbit', 'fluentd', 'otel-collector', 'cribl-stream', 'cribl-edge'];
const HEC_FORWARDERS: ForwarderKind[] = ['fluentbit', 'fluentd', 'otel-collector'];
const HEC_URL = 'https://acme.splunkcloud.com:8088';

const snapshot = {
  schemaVersion: SNAPSHOT_SCHEMA_VERSION, snapshotId: 'cloud', startedAt: '2026-12-01T00:00:00Z', finishedAt: '2026-12-01T00:01:00Z',
  kubectl: {
    available: true, context: 'test', namespaces: ['logging'], probedNamespaces: ['logging'],
    forwarders: [], helmReleases: [], log10xApps: [], storageClasses: [], ingressClasses: [], backendAgents: [], serviceAccountIrsa: [],
  },
  aws: { available: false, s3Buckets: [], sqsQueues: [], cwLogGroups: [] },
  recommendations: { suggestedNamespace: 'logging', alreadyInstalled: {} },
  probeLog: [],
} as unknown as DiscoverySnapshot;

const plan = (forwarder: ForwarderKind, over: Partial<ReporterAdviseArgs> = {}): Promise<AdvisePlan> =>
  buildReporterPlan({
    snapshot, app: 'receiver', forwarder, builtinLicense: true, backends: [], destination: 'splunk', optimize: true, splunkHecToken: '<HEC token>',
    splunk: { hecUrl: HEC_URL, compactIndex: 'app_compact', sourcetype: 'app:log' },
    cribl: { compactIndex: 'app_compact', splunkDestination: 'splunk_hec' },
    ...over,
  });
const cloud = (forwarder: ForwarderKind, over: Partial<ReporterAdviseArgs> = {}) => plan(forwarder, { splunkDeployment: 'splunk-cloud', ...over });
/** A search as the curl commands carry it. */
const oneLine = (search: string) => search.replace(/\n */g, ' ');
const step = (steps: AdvisePlan['install'], title: string) => steps.find((s) => s.title === title)!;
const values = (p: AdvisePlan) => p.install.flatMap((s) => s.files ?? []).find((f) => f.path.endsWith('-values.yaml'))!.contents;

test('the choice is data, and its check names every value', () => {
  assert.deepEqual(SPLUNK_DEPLOYMENTS.map((d) => d.value), ['standalone', 'indexer-cluster', 'splunk-cloud']);
  assert.equal(DEFAULT_SPLUNK_DEPLOYMENT, 'standalone');
  for (const { value, label, does } of SPLUNK_DEPLOYMENTS) {
    assert.equal(splunkDeploymentProblem(value), '');
    assert.ok(label.length <= 25);
    assert.match(does, /^[A-Z][^.]*\.$/);
    assert.match(splunkDeploymentProblem('cloud'), new RegExp(`\`${value}\``));
  }
});

test('the default is the plan of a standalone instance, and an indexer cluster adds one note', async () => {
  for (const forwarder of FORWARDERS) {
    const today = await plan(forwarder);
    assert.deepEqual(await plan(forwarder, { splunkDeployment: 'standalone' }), today, forwarder);
    const cluster = await plan(forwarder, { splunkDeployment: 'indexer-cluster' });
    assert.equal(cluster.notes.length, today.notes.length + 1, forwarder);
    assert.ok(cluster.notes.some((n) => n.includes('repFactor = auto')), forwarder);
    assert.deepEqual({ ...cluster, notes: [] }, { ...today, notes: [] }, forwarder);
    assert.ok(today.verify.every((v) => v.webSearches === undefined && v.commands.length > 0));
  }
});

test('Splunk Cloud keeps the steps and the checks of the plan, and their order', async () => {
  for (const forwarder of FORWARDERS) {
    const [today, there] = [await plan(forwarder), await cloud(forwarder)];
    assert.deepEqual(there.blockers, [], forwarder);
    for (const part of ['install', 'teardown'] as const) assert.deepEqual(there[part].map((s) => s.title), today[part].map((s) => s.title), forwarder);
    assert.deepEqual(there.verify.map((v) => v.name), today.verify.map((v) => v.name), forwarder);
  }
});

test('no text of a Splunk Cloud plan needs a Splunk host, its management port or its files', async () => {
  for (const forwarder of FORWARDERS) {
    const p = await cloud(forwarder);
    for (const word of [/SPLUNK_HOME/, /:8089/, /btool/, /\/opt\/splunk/, /splunk" restart/, /tar -xzf/, /localhost:8088/, /SPLUNK_SEARCH_HEAD/, /Admin Config Service/]) {
      assert.doesNotMatch(renderPlan(p, 'all'), word, forwarder);
      assert.doesNotMatch(JSON.stringify(p), word, forwarder);
    }
  }
});

test('Splunk Cloud: the Splunk steps carry their actions as data, and the text shows the same ones', async () => {
  for (const forwarder of FORWARDERS) {
    const p = await cloud(forwarder);
    const md = renderPlan(p, 'all').replace(/`/g, '');
    const steps = [...p.install, ...p.teardown].filter((s) => s.handActions);
    assert.deepEqual(
      steps.map((s) => s.title),
      ['Prepare Splunk', ...(forwarder === 'otel-collector' ? ['Install the Log10x App'] : []), 'Remove the Splunk side'],
      forwarder,
    );
    for (const { commands, handActions } of steps) {
      const { actions, after, afterLabel } = handActions!;
      assert.equal(afterLabel === '', after.length === 0);
      assert.deepEqual(commands.slice(commands.length - after.length), after);
      assert.ok(commands.slice(0, commands.length - after.length).every((c) => c.startsWith('#')), forwarder);
      for (const { id } of actions) assert.ok(['indexes', 'app', 'hec-token', 'macro'].includes(id), id);
      assert.equal(new Set(actions.map((a) => a.id)).size, actions.length);
      for (const { instruction, more } of actions) {
        assert.match(instruction, /^[A-Z][^.]*\.$/);
        assert.match(more, /\bSplunk Web\b.*\.$/s);
        assert.doesNotMatch(more, /(^|\.\s+|- )It /);
        assert.doesNotMatch(more, /New Index|New Token|Find More Apps|Manage Apps|Input Settings|\bchoose\b|restart/);
        assert.ok(md.includes(instruction.replace(/`/g, '')), instruction);
      }
    }
    const all = p.install.flatMap((s) => s.handActions?.actions ?? []).map((a) => `${a.instruction} ${a.more}`).join('\n');
    assert.match(all, /Create the indexes `app_compact` and `tenx_dml`/);
    assert.match(all, /Install the Log10x App/);
    if (!forwarder.startsWith('cribl')) assert.match(all, /Leave indexer acknowledgement off/);
    assert.equal(all.split('`sc_admin`').length, 3);
    assert.match(all, /HEC token/);
    assert.match(all, /\(index=<existing index> OR index=app_compact\) \(sourcetype::tenx_encoded OR tenx_sourcetype::\*\)/);
  }
});

test('Splunk Cloud: the checks in Splunk are searches with the result to expect', async () => {
  for (const forwarder of HEC_FORWARDERS) {
    const p = await cloud(forwarder);
    const web = p.verify.filter((v) => v.webSearches);
    assert.deepEqual(web.map((v) => v.name), [...(forwarder === 'otel-collector' ? ['splunk-expanded'] : []), 'splunk-result']);
    assert.equal(p.verify.at(-1)!.name, 'splunk-result');
    const today = (await plan(forwarder)).verify;
    for (const v of web) {
      assert.deepEqual(v.commands, []);
      assert.equal(v.expectOutput, undefined);
      const curls = today.find((t) => t.name === v.name)!.commands.join('\n');
      for (const { search, expect } of v.webSearches!) {
        assert.ok(curls.includes(`search='search ${oneLine(search)}'`), 'the same search as the other deployments run');
        assert.ok(search.split('\n').every((line) => line.length <= 160 && line.trimEnd() === line), search);
        for (const [, read] of oneLine(search).matchAll(/(?:^|\[search )index=(?:app_compact|tenx_dml)( NOT sourcetype=hec_token_check)?/g)) assert.ok(read, search);
        assert.match(expect, /^One row.*\.$/s);
        assert.ok(renderPlan(p, 'verify').includes(`\`\`\`spl\n${search}\n\`\`\``));
      }
    }
    assert.deepEqual(buildPlanSummary(p, 'verify').verify_probes.at(-1)!.webSearches, web.at(-1)!.webSearches);
  }
});

test('Splunk Cloud: every sender writes the HEC address as given, and checks its certificate', async () => {
  for (const [hecUrl, host, port, base] of [
    [HEC_URL, 'acme.splunkcloud.com', 8088, HEC_URL],
    [`${HEC_URL}/services/collector/event`, 'acme.splunkcloud.com', 8088, HEC_URL],
    ['https://hec.acme.example/services/collector', 'hec.acme.example', 443, 'https://hec.acme.example'],
  ] as const) {
    const splunk = { hecUrl, compactIndex: 'app_compact' };
    const fluentbit = await cloud('fluentbit', { splunk });
    const outputs = (parseYaml(values(fluentbit)) as { config: { outputs: string } }).config.outputs;
    const splunkOutputs = outputs.split('[OUTPUT]').map((o) => new Map(o.split('\n').map((l) => l.trim().split(/ +/) as [string, string]))).filter((o) => o.get('Name') === 'splunk');
    assert.deepEqual(splunkOutputs.map((o) => ['Host', 'Port', 'TLS', 'TLS.Verify'].map((k) => o.get(k))), [[host, String(port), 'On', 'On'], [host, String(port), 'On', 'On']]);
    const fluentd = values(await cloud('fluentd', { splunk }));
    assert.equal(fluentd.split(`endpoint ${base}/services/collector/event\n`).length, 3);
    assert.equal(fluentd.split('tls_verify_mode peer').length, 3);
    const collector = parseYaml(values(await cloud('otel-collector', { splunk }))) as { config: { exporters: Record<string, { endpoint: string; tls?: unknown }> } };
    assert.equal(collector.config.exporters['splunk_hec/tenx'].endpoint, `${base}/services/collector`);
    assert.equal(collector.config.exporters['splunk_hec/tenx'].tls, undefined);
    for (const forwarder of HEC_FORWARDERS) {
      const check = step((await cloud(forwarder, { splunk })).install, 'Prepare Splunk').handActions!.after;
      const curls = check.filter((c) => c.startsWith('curl'));
      assert.ok(curls.length > 0 && curls.every((c) => c.startsWith(`curl ${base}/services/collector/event -H `)), forwarder);
      assert.match(check[0], /^# Check the token/);
      assert.ok(curls.every((c) => !/ -k\b|--insecure/.test(c)), forwarder);
      const trial = await cloud(forwarder, { splunk });
      assert.match(values(trial).replace(/\n *# /g, ' '), /(Both Splunk outputs of Fluent(d| Bit)|The splunk_hec\/tenx exporter) verif(y|ies) the stack's HEC certificate\. The HEC certificate of a Splunk Cloud trial stack cannot be verified, so the connection to a trial stack is refused\./);
      const text = JSON.stringify([trial.install, trial.verify, trial.teardown, trial.notes]);
      assert.doesNotMatch(text, /Verify Off|tls_verify_mode none|insecure_skip_verify| -k on|verification turned off/i, forwarder);
      assert.equal(check[1], "#    These commands and the forwarder verify the stack's HEC certificate.");
      assert.match(check.join('\n'), /#    The HEC certificate of a Splunk Cloud trial stack cannot be verified/);
      const token = trial.install.flatMap((s) => s.handActions?.actions ?? []).find((a) => a.id === 'hec-token')!.more;
      assert.ok(token.includes('On AWS it is `https://http-inputs-<stack>.splunkcloud.com:443`.'), token);
      assert.ok(token.includes('On Google Cloud and Azure it is `https://http-inputs.<stack>.splunkcloud.com:443`.'), token);
      assert.ok(token.includes('On a trial stack it is `https://<stack>.splunkcloud.com:8088`.'), token);
    }
  }
});

test('Splunk Cloud: an address that is not whole, or none, is a blocker and leaves no install step', async () => {
  for (const bad of [
    'acme.splunkcloud.com', 'http://acme.splunkcloud.com:8088', 'https://<stack>.splunkcloud.com:8088', 'https://user@acme.splunkcloud.com', 'https://acme.splunkcloud.com:99999',
    'https://acme.splunkcloud.com:8088/services/collector/raw', 'https://acme.splunkcloud.com:8088?x=1', "https://a'.example", 'https://a$(id).example', 'https://a.example\n', '',
  ]) {
    assert.notEqual(splunkCloudHecProblem(bad), '', bad);
    const p = await cloud('fluentbit', { splunk: { hecUrl: bad } });
    assert.deepEqual([p.blockers.length, p.install.length], [1, 0], bad);
  }
  for (const forwarder of HEC_FORWARDERS) assert.match((await cloud(forwarder, { splunk: undefined })).blockers.join(), /needs the HEC address of the stack/);
  for (const forwarder of ['cribl-stream', 'cribl-edge'] as ForwarderKind[]) assert.deepEqual((await cloud(forwarder, { splunk: undefined })).blockers, []);
  assert.deepEqual((await cloud('fluentbit', { splunk: undefined, skipInstall: true })).blockers, []);
});

test('an unknown deployment, or raw events to Splunk Cloud, is a blocker', async () => {
  assert.match((await plan('fluentbit', { splunkDeployment: 'cloud' as never })).blockers.join(), /is not a place where Splunk runs/);
  assert.match((await cloud('fluentbit', { optimize: false })).blockers.join(), /send compact events/);
  assert.deepEqual(await plan('fluentbit', { destination: 'mock', optimize: false, splunkDeployment: 'splunk-cloud' }), await plan('fluentbit', { destination: 'mock', optimize: false }));
});

test('Splunk Cloud: a teardown alone removes what the install created', async () => {
  for (const forwarder of FORWARDERS) {
    const [whole, alone] = [await cloud(forwarder), await cloud(forwarder, { skipInstall: true, skipVerify: true })];
    assert.deepEqual(alone.teardown, whole.teardown, forwarder);
    const [token, indexes, app] = whole.teardown.at(-1)!.handActions!.actions;
    assert.match(token.instruction, forwarder.startsWith('cribl') ? /^Remove `app_compact` and `tenx_dml` from the allowed indexes/ : /^Delete the HEC token/);
    assert.match(indexes.instruction, /^Delete the indexes `app_compact` and `tenx_dml` when no other source sends compact events to them\.$/);
    assert.match(indexes.more, /leave both indexes and the app\.$/);
    assert.equal(app.instruction, 'Uninstall the Log10x App once both indexes are deleted.');
  }
});

test('advise_install: Splunk Cloud asks for the HEC address, then gives the plan with its searches', async () => {
  const { putSnapshot } = await import('../../src/lib/discovery/snapshot-store.js');
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  putSnapshot({ ...snapshot, snapshotId: 'cloud-wizard' });
  const call = async (args: Record<string, unknown>) =>
    (await executeAdviseInstall({ snapshot_id: 'cloud-wizard', ...args } as never, {} as never)).data as { mode: string; markdown: string; plan?: unknown };
  const first = await call({
    app: 'receiver', forwarder: 'fluentbit', log_destination: 'splunk', splunk_deployment: 'splunk-cloud', splunk: { compact_index: 'zz_idx' },
    backends: ['prometheus'], backend_credentials: { prometheus: { secretName: 'prom-creds' } }, airgapped: false, license_source: 'builtin',
  });
  assert.match(first.markdown, /## Blockers[\s\S]*needs the HEC address of the stack, given whole in `splunk\.hec_url`/);
  const { markdown } = await call({ splunk: { hec_url: HEC_URL } });
  assert.match(markdown, /# 1\. Create the indexes zz_idx and tenx_dml\.\n# {4}As a user with the role sc_admin, which the admin account of a trial has, create them in Splunk Web under Settings > Indexes,/);
  assert.match(markdown, /curl https:\/\/acme\.splunkcloud\.com:8088\/services\/collector\/event /);
  assert.match(markdown, /```spl\nindex=zz_idx NOT sourcetype=hec_token_check earliest=-60m\n\| head 1\n/);
  assert.doesNotMatch(markdown, /:8089|SPLUNK_HOME/);
  assert.doesNotMatch(markdown, /curl -k /);
  const trial = await call({ splunk: { hec_certificate: 'unverified' } });
  assert.match(trial.markdown, /curl -k https:\/\/acme\.splunkcloud\.com:8088\//);
  assert.match(trial.markdown, /TLS\.Verify {8}Off/);
});

test('the certificate of the HEC address: the choice is data, and verification is on unless the caller turns it off', async () => {
  assert.equal(DEFAULT_SPLUNK_HEC_CERTIFICATE, 'verified');
  assert.deepEqual(SPLUNK_HEC_CERTIFICATES.map((c) => c.value), ['verified', 'unverified']);
  for (const { value, label, does } of SPLUNK_HEC_CERTIFICATES) {
    assert.equal(splunkHecCertificateProblem(value, 'splunk-cloud'), '');
    assert.ok(label.length <= 25);
    assert.match(does, /^[A-Z][^.]*\.$/);
  }
  assert.match(splunkHecCertificateProblem('off', 'splunk-cloud'), /`verified` or `unverified`/);
  assert.equal(splunkHecCertificateProblem('verified'), '');
  const options = (hecCertificate: string) => ({ hecUrl: HEC_URL, compactIndex: 'app_compact', sourcetype: 'app:log', hecCertificate: hecCertificate as 'verified' });
  for (const forwarder of FORWARDERS) {
    assert.deepEqual(await cloud(forwarder, { splunk: options('verified') }), await cloud(forwarder), forwarder);
    assert.doesNotMatch(renderPlan(await cloud(forwarder), 'all'), /curl -k |TLS\.Verify {8}Off|tls_verify_mode none$|^ +insecure_skip_verify: true/m, forwarder);
    for (const splunkDeployment of [undefined, 'standalone', 'indexer-cluster'] as const) {
      const refused = await plan(forwarder, { splunkDeployment, splunk: options('unverified') });
      assert.match(refused.blockers.join(), /Splunk Cloud trial stack only/, forwarder);
      assert.equal(refused.install.length, 0);
    }
    assert.match((await cloud(forwarder, { splunk: options('off') })).blockers.join(), /is not a certificate choice/);
  }
});

test('the certificate choice `unverified` is refused for a HEC address on port 443', async () => {
  const refusal = 'A stack that answers on port 443, the default when the address gives no port, has a certificate that verifies, so verification can be turned off only for the port 8088 address of a trial stack.';
  const at443 = ['https://http-inputs-acme.splunkcloud.com:443', 'https://http-inputs-acme.splunkcloud.com', 'https://http-inputs-acme.splunkcloud.com/services/collector', 'https://http-inputs-acme.splunkcloud.com:0443'];
  for (const forwarder of HEC_FORWARDERS) {
    for (const hecUrl of at443) {
      const splunk = { hecUrl, compactIndex: 'app_compact' };
      const refused = await cloud(forwarder, { splunk: { ...splunk, hecCertificate: 'unverified' } });
      assert.deepEqual([refused.blockers, refused.install.length], [[refusal], 0], `${forwarder} ${hecUrl}`);
      assert.deepEqual((await cloud(forwarder, { splunk: { ...splunk, hecCertificate: 'verified' } })).blockers, []);
    }
    const trial = await cloud(forwarder, { splunk: { hecUrl: 'https://acme.splunkcloud.com:8088', compactIndex: 'app_compact', hecCertificate: 'unverified' } });
    assert.deepEqual(trial.blockers, []);
    assert.ok(trial.install.length > 0);
  }
  for (const hecUrl of at443) assert.equal(splunkHecCertificateProblem('unverified', 'splunk-cloud', hecUrl), refusal);
  assert.equal(splunkHecCertificateProblem('unverified', 'splunk-cloud', 'https://acme.splunkcloud.com:8088'), '');
});

test('Splunk Cloud, certificate not verified: the token check and both outputs carry the setting, and nothing else moves', async () => {
  const setting = { fluentbit: [/TLS\.Verify {8}Off\n/g, 2], fluentd: [/tls_verify_mode none\n/g, 2], 'otel-collector': [/^ +tls:\n +insecure_skip_verify: true\n/gm, 1] } as Record<string, [RegExp, number]>;
  for (const forwarder of HEC_FORWARDERS) {
    const splunk = { hecUrl: HEC_URL, compactIndex: 'app_compact', sourcetype: 'app:log' };
    const [checked, open] = [await cloud(forwarder), await cloud(forwarder, { splunk: { ...splunk, hecCertificate: 'unverified' } })];
    assert.deepEqual(open.blockers, []);
    const [pattern, count] = setting[forwarder];
    const text = values(open);
    assert.equal([...text.matchAll(pattern)].length, count, forwarder);
    assert.doesNotMatch(text, /TLS\.Verify {8}On|tls_verify_mode peer/);
    parseYaml(text);
    const after = step(open.install, 'Prepare Splunk').handActions!.after;
    const curls = after.filter((c) => c.startsWith('curl'));
    assert.deepEqual(curls.map((c) => c.replace('curl -k ', 'curl ')), step(checked.install, 'Prepare Splunk').handActions!.after.filter((c) => c.startsWith('curl')));
    assert.equal(curls.filter((c) => c.startsWith(`curl -k ${HEC_URL}/`)).length, 2);
    assert.deepEqual(tokenCheckBlock(after), after);
    const warning = /The HEC certificate of a Splunk Cloud trial stack cannot be verified, so this plan has verification turned off, with [^ ].*?\. Someone on the network path could pose as the stack and read the token and the log lines\. Use a token that can write only to the two indexes of the trial, send only logs that can be exposed, and delete the token when the trial ends\./g;
    const flat = (t: string) => t.replace(/\n *# */g, ' ');
    assert.equal([...flat(after.join('\n')).matchAll(warning)].length, 1, forwarder);
    assert.equal([...flat(text).matchAll(warning)].length, 1, forwarder);
    assert.equal([...flat(renderPlan(open, 'all')).matchAll(warning)].length, forwarder === 'otel-collector' ? 2 : 3, forwarder);
    assert.doesNotMatch(renderPlan(open, 'all').replace(/\n *# */g, ' '), /verif(y|ies) the stack's HEC certificate|trial stack is refused/, forwarder);
    const scope = 'This plan has been run against a Splunk Cloud trial stack of one node with certificate verification off.';
    assert.ok(open.notes.includes(scope) && !checked.notes.includes(scope));
    assert.deepEqual([open.verify, open.teardown, open.notes.filter((n) => n !== scope)], [checked.verify, checked.teardown, checked.notes]);
    assert.deepEqual(open.install.map((s) => s.title), checked.install.map((s) => s.title));
  }
  const collector = parseYaml(values(await cloud('otel-collector', { splunk: { hecUrl: HEC_URL, compactIndex: 'a', hecCertificate: 'unverified' } }))) as { config: { exporters: Record<string, { tls?: unknown }> } };
  assert.deepEqual(collector.config.exporters['splunk_hec/tenx'].tls, { insecure_skip_verify: true });
});

test('the warning of the choice `unverified` is the text that the plan of each forwarder prints', async () => {
  for (const forwarder of ['fluentbit', 'fluentd', 'otel-collector'] as SplunkHecForwarder[]) {
    const warning = splunkHecCertificateWarning(forwarder);
    assert.ok(warning.startsWith('The HEC certificate of a Splunk Cloud trial stack cannot be verified'));
    const open = await cloud(forwarder, { splunk: { hecUrl: HEC_URL, compactIndex: 'app_compact', hecCertificate: 'unverified' } });
    const printed = forwarder === 'otel-collector' ? values(open).replace(/\n *# */g, ' ') : open.install.map((s) => s.rationale).join('\n');
    assert.equal(printed.split(warning).length, 2, forwarder);
    // A page shows the text beside the choice, away from the settings it names.
    assert.doesNotMatch(warning, /\bhere\b/);
    if (forwarder === 'otel-collector') assert.ok(warning.includes(`in the \`${COLLECTOR_SPLUNK_EXPORTER}\` exporter. `));
    if (forwarder === 'otel-collector') assert.match(values(open), /# .*`tls: \{ insecure_skip_verify: true \}`/);
  }
});

const UF: SplunkUfPlanOptions = { placement: 'per-host', logPath: '/var/log/shop/shop.log', compactIndex: 'app_compact', sourcetype: 'shop:app' };
const PER_HOST: SplunkUfPlanOptions[] = SPLUNK_UF_ROUTES.flatMap((route) => [{ ...UF, route }, { ...UF, route, logPath: undefined, sampleLog: true }]);
const prepare = (o: SplunkUfPlanOptions) => splunkUfPlanParts(o)!.install.find((s) => s.title.startsWith('Prepare'))!;

test('Universal Forwarder: a named deployment gives its own index file and command, and no name gives both', () => {
  const [ONE, MANAGER] = ['Standalone instance', 'Indexer cluster, on the cluster manager'];
  for (const o of [...PER_HOST, { ...UF, placement: 'heavy-forwarder' as const }]) {
    const labels = (deployment?: SplunkDeployment) => {
      const s = prepare({ ...o, splunkDeployment: deployment });
      return [s.files!.map((f) => f.label), s.commandGroups!.map((g) => g.label)];
    };
    const HEAD = 'Search head, or the standalone instance';
    const alsoOnHead = o.placement === 'heavy-forwarder' ? ['Search head'] : [];
    assert.deepEqual(labels(), [[ONE, MANAGER], [ONE, MANAGER, HEAD]]);
    assert.deepEqual(labels('standalone'), [[ONE], [ONE, HEAD]]);
    assert.deepEqual(labels('indexer-cluster'), [[MANAGER, ...alsoOnHead], [MANAGER, HEAD]]);
    for (const deployment of ['standalone', 'indexer-cluster'] as const) {
      const [today, there] = [splunkUfPlanParts(o)!, splunkUfPlanParts({ ...o, splunkDeployment: deployment })!];
      const rest = (p: typeof today) => ({ ...p, install: p.install.filter((s) => !s.title.startsWith('Prepare')) });
      assert.deepEqual(rest(there), rest(today));
      const text = JSON.stringify(prepare({ ...o, splunkDeployment: deployment }));
      assert.doesNotMatch(text, deployment === 'standalone' ? /cluster|Admin Config/ : /On an indexer cluster|Admin Config/);
      for (const [, label] of text.matchAll(/file labelled \\"([^"\\]+)/g)) assert.ok(there.install.some((s) => s.files?.some((f) => f.label === label)), label);
    }
  }
});

/** The steps for the host less the comment on the forwarder's credentials, which opens their first block of commands. */
function withoutCredentials(steps: AdvisePlan['install'], forwarder: string): AdvisePlan['install'] {
  const comment = `# The ${forwarder} must already send to the stack through the stack's forwarder credentials package, the app downloaded from the Universal Forwarder page of Splunk Web.`;
  const copy = structuredClone(steps);
  const [first] = copy.filter((s) => s.title !== 'Download the sample log');
  const block = first.commandGroups?.[0].commands ?? first.commands;
  assert.equal(block.shift(), comment);
  assert.ok(!JSON.stringify(copy).includes('credentials package'));
  return copy;
}

/** The removal of the Splunk side for a forwarder that sends with its own credentials. */
function assertSplunkSide(step: AdvisePlan['teardown'][number]): void {
  assert.equal(step.title, 'Remove the Splunk side');
  assert.deepEqual(step.handActions!.actions.map((a) => a.id), ['indexes', 'app']);
  assert.ok(step.commands.every((c) => c.startsWith('#')));
  assert.doesNotMatch(JSON.stringify(step), /token/i);
}

test('Universal Forwarder per host on Splunk Cloud: only the Splunk step and the checks in Splunk change', () => {
  for (const o of PER_HOST) {
    const [today, there] = [splunkUfPlanParts(o)!, splunkUfPlanParts({ ...o, splunkDeployment: 'splunk-cloud' })!];
    const others = (p: typeof today) => p.install.filter((s) => s.title !== 'Prepare Splunk');
    assert.deepEqual(withoutCredentials(others(there), 'Universal Forwarder'), others(today));
    assert.deepEqual(there.teardown.slice(0, -1), today.teardown);
    assertSplunkSide(there.teardown.at(-1)!);
    assert.deepEqual(there.install.map((s) => s.title), today.install.map((s) => s.title));
    assert.deepEqual(there.verify.map((v) => v.name), today.verify.map((v) => v.name));
    const step = there.install.find((s) => s.title === 'Prepare Splunk')!;
    assert.deepEqual(step.handActions!.actions.map((a) => a.id), ['indexes', 'app', 'macro']);
    assert.deepEqual([step.files, step.commandGroups, step.handActions!.after], [undefined, undefined, []]);
    assert.match(step.handActions!.actions[0].more, /^In Splunk Web, .* This needs the `sc_admin` role/);
    there.verify.forEach((v, i) => {
      if (v.name === 'splunk-result') return assert.deepEqual(v, splunkResultProbe({ compactIndex: o.compactIndex, deployment: 'splunk-cloud' }));
      const inSplunk = today.verify[i].commands.some((c) => c.startsWith('/opt/splunk/bin/splunk search'));
      if (!inSplunk) return assert.deepEqual(v, today.verify[i]);
      assert.deepEqual(v.commands, []);
      const [{ search: lines, expect }] = v.webSearches!;
      const search = oneLine(lines);
      const [, spl, earliest] = /^\S+ search '(.*)' -earliest_time (\S+)$/.exec(today.verify[i].commands[0])!;
      assert.ok(search.includes(` earliest=${earliest}`));
      assert.equal(search.replace(` earliest=${earliest}`, ''), spl);
      assert.match(expect, /^One row whose `count`.*\.$/);
    });
    const text = JSON.stringify(there);
    assert.doesNotMatch(text, /\/opt\/splunk\/|:8089|:8088|services\/collector|Admin Config Service|beside the heavy forwarder|HEC on port/);
    const scope = there.notes.filter((n) => n.includes('trial stack'));
    assert.deepEqual(scope, [
      !o.sampleLog
        ? 'The install and the removal of this plan have been run on a Linux host against a Splunk Cloud trial stack of one node.'
        : 'The Splunk side of this plan has been run on a Splunk Cloud trial stack of one node, and the forwarder side against a standalone Splunk Enterprise instance.',
    ]);
  }
});

const HF: SplunkUfPlanOptions = { placement: 'heavy-forwarder', compactIndex: 'wineventlog', sourcetype: 'XmlWinEventLog', fieldProfile: 'windows-security-xml' };

test('heavy forwarder on Splunk Cloud: only the Splunk step and the checks in Splunk change', () => {
  for (const o of [HF, { ...HF, compactIndex: undefined, fieldProfile: undefined }, { ...HF, sourcetype: 'aws:cloudtrail', cleanupMinutes: 60 }]) {
    const index = o.compactIndex ?? '<index>';
    const [today, there] = [splunkUfPlanParts(o)!, splunkUfPlanParts({ ...o, splunkDeployment: 'splunk-cloud' })!];
    assert.equal(today.install[0].title, 'Prepare the indexers and the search head');
    assert.deepEqual(withoutCredentials(there.install.slice(1), 'heavy forwarder'), today.install.slice(1));
    assert.deepEqual(there.teardown.slice(0, -1), today.teardown);
    assertSplunkSide(there.teardown.at(-1)!);
    const [dml, app] = there.teardown.at(-1)!.handActions!.actions;
    assert.equal(dml.instruction, `Delete the index \`tenx_dml\` once nobody searches the compact events in \`${index}\`.`);
    assert.ok(dml.more.includes(`Leave \`${index}\`, which has the other events`));
    assert.equal(app.instruction, 'Uninstall the Log10x App once `tenx_dml` is deleted.');
    assert.match(there.install[0].handActions!.actions[0].more, /^In Splunk Web, .* This needs the `sc_admin` role/);
    assert.equal(there.hosts, today.hosts);
    assert.deepEqual(there.notes.filter((n) => !today.notes.includes(n)).length, 3);
    assert.deepEqual(today.notes.filter((n) => !there.notes.includes(n)), []);

    const [step] = there.install;
    assert.equal(step.title, 'Prepare Splunk');
    assert.deepEqual([step.files, step.commandGroups, step.handActions!.after], [undefined, undefined, []]);
    assert.deepEqual(step.handActions!.actions.map((a) => a.id), ['indexes', 'app', 'macro']);
    assert.equal(step.handActions!.actions[0].instruction, `Create the index \`tenx_dml\`, and \`${index}\` where the stack does not have it.`);
    assert.ok(step.commands.every((c) => c.startsWith('#')));
    assert.ok(step.rationale.endsWith(`They must be able to write to \`${index}\` and to \`tenx_dml\`.`));

    assert.deepEqual(there.verify.map((v) => v.name), today.verify.map((v) => v.name));
    const inWeb = there.verify.filter((v, i) => {
      if (!today.verify[i].commands.some((c) => c.startsWith('/opt/splunk/bin/splunk search'))) {
        assert.deepEqual(v, today.verify[i]);
        return false;
      }
      assert.deepEqual(v.commands, []);
      const search = oneLine(v.webSearches![0].search);
      const [, spl] = /^\S+ search '(.*)' -earliest_time 0$/.exec(today.verify[i].commands[0])!;
      assert.ok(search.includes(' earliest=0 '));
      assert.equal(search.replace(' earliest=0', ''), spl);
      return true;
    });
    assert.deepEqual(inWeb.map((v) => v.name), ['compact events', 'expansion']);
  }
});

test('heavy forwarder on Splunk Cloud: every management port is that of its own host, and no output group is written', () => {
  const plan = splunkUfPlanParts({ ...HF, splunkDeployment: 'splunk-cloud' })!;
  const text = JSON.stringify(plan);
  for (const [address] of text.matchAll(/https:\/\/[^\s"'\\]+:8089/g)) assert.equal(address, 'https://localhost:8089');
  assert.doesNotMatch(text, /:8088|services\/collector|HEC on port|Admin Config Service|cluster manager/);
  const outputs = plan.install.flatMap((s) => s.files ?? []).filter((f) => f.path.endsWith('outputs.conf'));
  assert.equal(outputs.length, 1);
  assert.doesNotMatch(outputs[0].contents, /tcpout/);
  assert.ok(plan.notes.includes('This plan has been run with one heavy forwarder against a Splunk Cloud trial stack of one node.'));
  assert.match(plan.notes.join('\n'), /is the heavy forwarder's own, for its management port on localhost\. The plan never asks for a login of the stack\./);
});

test('each placement has a plan for each place Splunk runs', async () => {
  for (const placement of ['per-host', 'heavy-forwarder'] as const) {
    for (const { value } of SPLUNK_DEPLOYMENTS) assert.equal(splunkUfDeploymentProblem(placement, value), undefined);
    assert.match(splunkUfDeploymentProblem(placement, 'cloud')!, /^"cloud" is not a place where Splunk runs/);
    assert.equal(splunkUfPlanParts({ ...UF, placement, splunkDeployment: 'cloud' as never }), undefined);
  }
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  const call = async (splunk_uf: Record<string, unknown>) =>
    (await executeAdviseInstall({ forwarder: 'splunk-uf', splunk_deployment: 'splunk-cloud', splunk_uf } as never, {} as never)).data as { mode: string; markdown: string; blockers?: string[] };
  const { markdown } = await call({ placement: 'per-host', host_os: 'linux', log_path: '/var/log/shop/shop.log', compact_index: 'app_compact', sourcetype: 'shop:app' });
  assert.match(markdown, /```spl\n\| tstats count where index=app_compact tenx_sourcetype=\* earliest=0\n```/);
  assert.match(markdown, /# 3\. Add app_compact to the tenx-events macro/);
  const heavy = await call({ placement: 'heavy-forwarder', host_os: 'linux', compact_index: 'wineventlog', sourcetype: 'XmlWinEventLog' });
  assert.equal(heavy.mode, 'splunk_uf_plan');
  assert.match(heavy.markdown, /# 1\. Create the index tenx_dml, and wineventlog where the stack does not have it\./);
  assert.match(heavy.markdown, /```spl\nindex=wineventlog \(sourcetype=tenx_encoded OR tenx_sourcetype::\*\) _index_earliest=-24h earliest=0\n\| stats count\n```/);
});

test('the Fluent Bit removal is one command whose branches stand on their own lines', () => {
  const removal = splunkUfPlanParts(UF)!.teardown.find((s) => s.title === 'Remove Fluent Bit')!.commands[1];
  assert.match(removal, /^if .*; then\n {2}apt-get .*\nelif .*; then\n {2}dnf .*\nelif .*; then\n {2}yum .*\nelse\n {2}echo .*\nfi$/);
  assert.equal(spawnSync('bash', ['-n', '-c', removal]).status, 0);
});

/** The token check as the homepage lifts it out of the entries of a step. */
function tokenCheckBlock(entries: string[]): string[] {
  const start = entries.findIndex((c) => /^# (\d+\. )?Check the token/.test(c));
  if (start < 0) return [];
  const rest = entries.slice(start + 1);
  const end = rest.findIndex((c) => !c.includes('services/collector') && !c.startsWith('#    '));
  return [entries[start], ...(end < 0 ? rest : rest.slice(0, end))];
}

test('the token check is one block with a request for each index, on every deployment', async () => {
  for (const forwarder of HEC_FORWARDERS) {
    for (const splunkDeployment of [undefined, ...SPLUNK_DEPLOYMENTS.map((d) => d.value)]) {
      for (const compactIndex of ['app_compact', undefined]) {
        const { commands, handActions } = step((await plan(forwarder, { splunkDeployment, splunk: { hecUrl: HEC_URL, compactIndex } })).install, 'Prepare Splunk');
        const block = tokenCheckBlock(commands);
        assert.deepEqual(block, handActions!.after);
        assert.ok(block[0].includes(', with the token in place of <HEC token>'));
        const requests = block.filter((c) => c.includes('services/collector'));
        assert.deepEqual(requests, commands.filter((c) => c.includes('hec_token_check')));
        assert.equal(block.indexOf(requests[1]), block.indexOf(requests[0]) + 1);
        // With no compact index named, the first request of Fluent Bit and Fluentd goes to the token's default index.
        const first = compactIndex ?? (forwarder === 'otel-collector' ? '<compact index>' : undefined);
        assert.deepEqual(requests.map((c) => (JSON.parse(/ -d '(.*)'$/.exec(c)![1]) as { index?: string }).index), [first, 'tenx_dml']);
        assert.match(block.at(-1)!, /^# {4}.*, so continue once each answer is Success\.$/);
      }
    }
  }
});

test('per-host plans: compact events carry the source of the log, so the raw searches leave them out', () => {
  const log = UF.logPath!;
  for (const splunkDeployment of [undefined, ...SPLUNK_DEPLOYMENTS.map((d) => d.value)]) {
    for (const route of SPLUNK_UF_ROUTES) {
      const parts = splunkUfPlanParts({ ...UF, route, splunkDeployment })!;
      const probe = parts.verify.find((v) => v.name === 'raw monitor off')!;
      const search = probe.webSearches?.[0].search ?? probe.commands[0];
      const raw = `index=* NOT tenx_sourcetype=* source="${log}"`;
      assert.ok(search.includes(raw), search);
      const returned = parts.teardown.find((s) => s.title === 'Return the log file to the Universal Forwarder')!.rationale;
      assert.ok(returned.includes(`\`| tstats count where ${raw}\``), returned);
      assert.ok(returned.includes(`The monitor resumes \`${log}\` where it stopped`), returned);
      assert.doesNotMatch(returned, /\bmay\b/);
      const inputs = parts.install.flatMap((s) => s.files ?? []).find((f) => f.path.endsWith('inputs.conf'))!.contents;
      assert.match(inputs, /^_meta = tenx_sourcetype::\S+$/m);
      if (route === 'file-relay') {
        assert.deepEqual([...inputs.matchAll(/^source = (.*)$/gm)].map((m) => m[1]), [log]);
      }
    }
  }
});

// The first half of the SHA-256 of the Splunk steps, with `handActions` left out.
const HOST_STEPS: Array<[ForwarderKind, string | undefined, string]> = [
  ['fluentbit', 'app_compact', '0944427272ded3b1'],
  ['fluentbit', undefined, 'f613f42ebbb88879'],
  ['fluentd', 'app_compact', 'f0a70e6b7b469baa'],
  ['fluentd', undefined, 'bc71ce27a08307ec'],
  ['otel-collector', 'app_compact', 'b0e9f80e4fef5e80'],
  ['otel-collector', undefined, 'aa41176cc24e9a18'],
];

test('standalone and indexer cluster: the acts in Splunk Web are data beside the same commands', async () => {
  for (const [forwarder, compactIndex, hash] of HOST_STEPS) {
    const index = compactIndex ?? '<compact index>';
    for (const splunkDeployment of [undefined, 'standalone', 'indexer-cluster'] as const) {
      const p = await plan(forwarder, { splunkDeployment, splunk: { hecUrl: HEC_URL, compactIndex, sourcetype: 'app:log' } });
      const steps = p.install.filter((s) => s.title === 'Prepare Splunk' || s.title === 'Install the Log10x App');
      const text = JSON.stringify(steps, (key, value) => (key === 'handActions' ? undefined : value));
      assert.equal(createHash('sha256').update(text).digest('hex').slice(0, 16), hash, `${forwarder} ${index}`);
      assert.deepEqual([...p.install, ...p.teardown].filter((s) => s.handActions), steps);
      assert.deepEqual(steps.map((s) => s.handActions!.actions.map((a) => a.id)), forwarder === 'otel-collector' ? [['hec-token'], ['macro']] : [['hec-token', 'macro']]);

      const { after, afterLabel } = steps[0].handActions!;
      assert.deepEqual(after, tokenCheckBlock(steps[0].commands));
      assert.ok(after[0].includes(', with the token in place of <HEC token>'));
      assert.notEqual(afterLabel, '');
      if (steps[1]) assert.deepEqual([steps[1].handActions!.after, steps[1].handActions!.afterLabel], [[], '']);

      const comments = steps.flatMap((s) => s.commands).join('\n');
      const [token, macro] = steps.flatMap((s) => s.handActions!.actions);
      assert.equal(token.instruction, `Create an HEC token that may write to \`${index}\` and \`tenx_dml\`.`);
      assert.match(token.more, /^In Splunk Web, under Settings > Data inputs > HTTP Event Collector, enable HEC under Global Settings, then create the token\.\n\n/);
      assert.ok(token.more.includes(`\n- Its allowed indexes are \`${index}\` and \`tenx_dml\`.\n- Its default index is \`${index}\`.\n`));
      const acknowledgement = token.more.split('\n- ').at(-1)!;
      assert.match(acknowledgement, /^Leave indexer acknowledgement off/);
      assert.ok(comments.includes(`#    ${acknowledgement}`));
      assert.equal(macro.instruction, `Add \`${index}\` to the \`tenx-events\` macro of the Log10x App.`);
      const definitions = [...macro.more.matchAll(/`([^`]*sourcetype::tenx_encoded[^`]*)`/g)].map((m) => m[1]);
      assert.equal(definitions.length, 2);
      for (const definition of definitions) assert.ok(comments.includes(`#    ${definition}\n`), definition);

      const bare = { ...p, install: p.install.map(({ handActions: _, ...s }) => s) };
      assert.equal(renderPlan(p, 'all'), renderPlan(bare, 'all'));
    }
  }
});

test('the ids of the actions, step by step', async () => {
  const ids = (p: Pick<AdvisePlan, 'install' | 'teardown'>) => [...p.install, ...p.teardown].filter((s) => s.handActions).map((s) => s.handActions!.actions.map((a) => a.id));
  const teardown = ['hec-token', 'indexes', 'app'];
  for (const forwarder of ['fluentbit', 'fluentd'] as ForwarderKind[]) assert.deepEqual(ids(await cloud(forwarder)), [['indexes', 'app', 'hec-token', 'macro'], teardown]);
  for (const forwarder of ['cribl-stream', 'cribl-edge'] as ForwarderKind[]) assert.deepEqual(ids(await cloud(forwarder)), [['indexes', 'app', 'hec-token', 'macro'], teardown]);
  assert.deepEqual(ids(await cloud('otel-collector')), [['indexes', 'hec-token'], ['app', 'macro'], teardown]);
});

test('a search in lines is the same search', () => {
  for (const search of ['| tstats count where index=a earliest=0', 'index=a | eval x=if(a>0, "b | c, [d]", null()), y=1 | append [search index=b | stats count]']) {
    assert.equal(oneLine(searchLines(search)), search);
  }
  assert.equal(searchLines('index=a | eval x=1, y="p, q" | append [search b | head 1]'), 'index=a\n| eval x=1,\n    y="p, q"\n| append\n    [search b\n    | head 1]');
});

test('a search on the search head checks its certificate, and each block says once what to do when curl refuses it', async () => {
  const line = '# If curl refuses the certificate, run this on the search head itself with `-k` and `localhost` as the host, or run the search in Splunk Web.';
  for (const forwarder of [...new Set([...HEC_FORWARDERS, 'otel-collector' as const])]) {
    const p = await plan(forwarder);
    const blocks = [...p.install, ...p.verify, ...p.teardown].map((s) => s.commands.join('\n')).filter((c) => c.includes('$SPLUNK_SEARCH_HEAD:8089'));
    assert.ok(blocks.length >= (forwarder === 'otel-collector' ? 2 : 1), forwarder);
    for (const block of blocks) {
      assert.equal(block.split(line).length, 2, forwarder);
      assert.ok(block.indexOf(line) < block.indexOf('curl -sS'), forwarder);
      for (const [options] of block.matchAll(/^curl [^"]*/gm)) assert.equal(options, 'curl -sS -u ', forwarder);
      assert.match(block, /# Set SPLUNK_USER and SPLUNK_SEARCH_HEAD first; .*asks for the password\./, forwarder);
    }
  }
});

test('the result check says what to do while the templates are not loaded, on every deployment', async () => {
  for (const forwarder of HEC_FORWARDERS) {
    for (const splunkDeployment of ['standalone', 'indexer-cluster', 'splunk-cloud'] as const) {
      const result = (await plan(forwarder, { splunkDeployment })).verify.at(-1)!;
      const text = [...result.commands, ...(result.webSearches ?? []).map((w) => w.expect)].join('\n');
      assert.equal(text.match(/When `expanded` starts with `~` too, run (both searches|the search) again after five minutes, because the app loads new templates every five minutes/g)?.length, 1, `${forwarder} ${splunkDeployment}`);
    }
  }
});

test('the result check leaves the event of the token check out, on every deployment', async () => {
  const curl = (search: string) =>
    `curl -sS -u "$SPLUNK_USER" "https://$SPLUNK_SEARCH_HEAD:8089/services/search/jobs/export" -d output_mode=csv --data-urlencode search='search ${search}'`;
  const NOT = ' NOT sourcetype=hec_token_check';
  const newest = `index=app_compact${NOT} earliest=-60m | head 1 | eval compact=_raw | table _time compact | appendcols [search earliest=-60m \`tx\` index=app_compact | head 1 | eval expanded=_raw | table expanded]`;
  const measured =
    `earliest=-60m \`tx\` index=app_compact | stats count as events sum(eval(len(_raw))) as original_chars | appendcols [search index=app_compact${NOT} earliest=-60m | stats sum(eval(len(_raw))) as compact_chars] | appendcols [search index=tenx_dml${NOT} earliest=-60m | stats sum(eval(len(_raw))) as template_chars] | appendcols [search index=_internal source=*license_usage.log type=Usage (idx=app_compact OR idx=tenx_dml) earliest=-60m | stats sum(b) as license_bytes] | fillnull value=0 | eval events_smaller_pct=if(original_chars>0, round(100*(1-compact_chars/original_chars), 1), null()), smaller_pct_with_templates=if(original_chars>0, round(100*(1-(compact_chars+template_chars)/original_chars), 1), null()), verdict=if(events>0 AND compact_chars>0, "measured", "no figure")`;
  for (const forwarder of HEC_FORWARDERS) {
    const command = (await plan(forwarder)).verify.at(-1)!.commands.at(-1)!;
    assert.equal(command, `${curl(newest)} && \\\n${curl(measured)}`, forwarder);
    assert.equal(spawnSync('bash', ['-n', '-c', command]).status, 0);
  }
});
