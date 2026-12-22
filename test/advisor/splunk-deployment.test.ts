/**
 * Where Splunk runs, as a choice of the Splunk plans: the default leaves every
 * plan as it is, and Splunk Cloud turns the Splunk side into actions and
 * searches in Splunk Web, with no command for a Splunk host.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { parse as parseYaml } from 'yaml';

import {
  DEFAULT_SPLUNK_DEPLOYMENT,
  SPLUNK_DEPLOYMENTS,
  buildReporterPlan,
  splunkCloudHecProblem,
  splunkDeploymentProblem,
  type ReporterAdviseArgs,
  type SplunkDeployment,
} from '../../src/lib/advisor/reporter.js';
import { SPLUNK_UF_ROUTES, splunkUfDeploymentProblem, splunkUfPlanParts, type SplunkUfPlanOptions } from '../../src/lib/advisor/splunk-uf.js';
import { searchLines } from '../../src/lib/advisor/splunk-deployment.js';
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
    assert.ok([...today.install, ...today.teardown].every((s) => s.handActions === undefined));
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
        assert.match(more, /\bSplunk Web\b.*\.$/);
        assert.doesNotMatch(more, /New Index|New Token|Find More Apps|Manage Apps|Input Settings|\bchoose\b|restart/);
        assert.ok(md.includes(instruction.replace(/`/g, '')), instruction);
      }
    }
    const all = p.install.flatMap((s) => s.handActions?.actions ?? []).map((a) => `${a.instruction} ${a.more}`).join('\n');
    assert.match(all, /Create the indexes `app_compact` and `tenx_dml`/);
    assert.match(all, /Install the Log10x App/);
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
        // Fluent Bit and Fluentd check the token on the compact index alone, so their curl reads all of tenx_dml.
        const sameSpl = forwarder === 'otel-collector' ? oneLine(search) : oneLine(search).replace('index=tenx_dml NOT sourcetype=hec_token_check', 'index=tenx_dml');
        assert.ok(curls.includes(`search='search ${sameSpl}'`), 'the same search as the other deployments run');
        assert.ok(search.split('\n').every((line) => line.length <= 160 && line.trimEnd() === line), search);
        for (const [, read] of oneLine(search).matchAll(/(?:^|\[search )index=(?:app_compact|tenx_dml)( NOT sourcetype=hec_token_check)?/g)) assert.ok(read, search);
        assert.match(expect, /^One row.*\.$/);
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
      assert.match(values(trial).replace(/\n *# /g, ' '), /which a client cannot verify, so sending to it needs verification turned off, with [^.]*(\.Verify Off|mode none|_verify: true)[^.]*\. The address is then not checked/);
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
    assert.match(indexes.instruction, /`app_compact` and `tenx_dml`/);
    assert.match(app.instruction, /^Uninstall the Log10x App/);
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
  assert.match(markdown, /# 1\. Create the indexes zz_idx and tenx_dml\.\n# {4}In Splunk Web, create them under Settings > Indexes,/);
  assert.match(markdown, /curl https:\/\/acme\.splunkcloud\.com:8088\/services\/collector\/event /);
  assert.match(markdown, /```spl\nindex=zz_idx NOT sourcetype=hec_token_check earliest=-60m\n\| head 1\n/);
  assert.doesNotMatch(markdown, /:8089|SPLUNK_HOME/);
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

test('Universal Forwarder per host on Splunk Cloud: only the Splunk step and the checks in Splunk change', () => {
  for (const o of PER_HOST) {
    const [today, there] = [splunkUfPlanParts(o)!, splunkUfPlanParts({ ...o, splunkDeployment: 'splunk-cloud' })!];
    const others = (p: typeof today) => p.install.filter((s) => s.title !== 'Prepare Splunk');
    assert.deepEqual(others(there), others(today));
    assert.deepEqual(there.teardown, today.teardown);
    assert.deepEqual(there.install.map((s) => s.title), today.install.map((s) => s.title));
    assert.deepEqual(there.verify.map((v) => v.name), today.verify.map((v) => v.name));
    const step = there.install.find((s) => s.title === 'Prepare Splunk')!;
    assert.deepEqual(step.handActions!.actions.map((a) => a.id), ['indexes', 'app', 'macro']);
    assert.deepEqual([step.files, step.commandGroups, step.handActions!.after], [undefined, undefined, []]);
    there.verify.forEach((v, i) => {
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
    assert.match(text, /forwarder side against a standalone Splunk Enterprise instance/);
  }
});

test('a heavy forwarder has no plan for Splunk Cloud', async () => {
  assert.match(splunkUfDeploymentProblem('heavy-forwarder', 'splunk-cloud')!, /^The plan beside a heavy forwarder covers Splunk Enterprise, not Splunk Cloud\./);
  assert.equal(splunkUfPlanParts({ ...UF, placement: 'heavy-forwarder', splunkDeployment: 'splunk-cloud' }), undefined);
  assert.equal(splunkUfPlanParts({ ...UF, splunkDeployment: 'cloud' as never }), undefined);
  for (const { value } of SPLUNK_DEPLOYMENTS) assert.equal(splunkUfDeploymentProblem('per-host', value), undefined);

  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  const call = async (args: Record<string, unknown>) =>
    (await executeAdviseInstall({ forwarder: 'splunk-uf', splunk_deployment: 'splunk-cloud', ...args } as never, {} as never)).data as { mode: string; markdown: string; blockers?: string[] };
  const refused = await call({ splunk_uf: { placement: 'heavy-forwarder' } });
  assert.deepEqual([refused.mode, refused.blockers!.length], ['splunk_uf_plan', 1]);
  assert.match(refused.markdown, /covers Splunk Enterprise, not Splunk Cloud.* placement: "per-host"/);
  assert.doesNotMatch(splunkUfDeploymentProblem('heavy-forwarder', 'splunk-cloud')!, /per-host/);
  const { markdown } = await call({ splunk_uf: { placement: 'per-host', host_os: 'linux', log_path: '/var/log/shop/shop.log', compact_index: 'app_compact', sourcetype: 'shop:app' } });
  assert.match(markdown, /```spl\n\| tstats count where index=app_compact sourcetype=tenx_encoded earliest=0\n```/);
  assert.match(markdown, /# 3\. Add app_compact to the tenx-events macro/);
});

test('the Fluent Bit removal is one command whose branches stand on their own lines', () => {
  const removal = splunkUfPlanParts(UF)!.teardown.find((s) => s.title === 'Remove Fluent Bit')!.commands[1];
  assert.match(removal, /^if .*; then\n {2}apt-get .*\nelif .*; then\n {2}dnf .*\nelif .*; then\n {2}yum .*\nelse\n {2}echo .*\nfi$/);
  assert.equal(spawnSync('bash', ['-n', '-c', removal]).status, 0);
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

test('the result check leaves the event of the token check out, on every deployment', async () => {
  const curl = (search: string) =>
    `curl -sk -u "$SPLUNK_USER" "https://$SPLUNK_SEARCH_HEAD:8089/services/search/jobs/export" -d output_mode=csv --data-urlencode search='search ${search}'`;
  const NOT = ' NOT sourcetype=hec_token_check';
  const newest = `index=app_compact${NOT} earliest=-60m | head 1 | eval compact=_raw | table _time compact | appendcols [search earliest=-60m \`tx\` index=app_compact | head 1 | eval expanded=_raw | table expanded]`;
  const measured = (templates: string) =>
    `earliest=-60m \`tx\` index=app_compact | stats count as events sum(eval(len(_raw))) as original_chars | appendcols [search index=app_compact${NOT} earliest=-60m | stats sum(eval(len(_raw))) as compact_chars] | appendcols [search index=tenx_dml${templates} earliest=-60m | stats sum(eval(len(_raw))) as template_chars] | appendcols [search index=_internal source=*license_usage.log type=Usage (idx=app_compact OR idx=tenx_dml) earliest=-60m | stats sum(b) as license_bytes] | fillnull value=0 | eval events_smaller_pct=if(original_chars>0, round(100*(1-compact_chars/original_chars), 1), null()), smaller_pct_with_templates=if(original_chars>0, round(100*(1-(compact_chars+template_chars)/original_chars), 1), null()), verdict=if(events>0 AND compact_chars>0, "measured", "no figure")`;
  for (const [forwarder, templates] of [['fluentbit', ''], ['fluentd', ''], ['otel-collector', NOT]] as Array<[ForwarderKind, string]>) {
    const command = (await plan(forwarder)).verify.at(-1)!.commands.at(-1)!;
    assert.equal(command, `${curl(newest)} && \\\n${curl(measured(templates))}`, forwarder);
    assert.equal(spawnSync('bash', ['-n', '-c', command]).status, 0);
  }
});
