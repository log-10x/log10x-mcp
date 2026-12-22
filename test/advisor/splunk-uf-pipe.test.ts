/** The per-host routes: the pipe add-on, the file relay beside it, and the choice between them. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

import * as splunkUf from '../../src/lib/advisor/splunk-uf.js';
import type { PlanStep } from '../../src/lib/advisor/types.js';
import { EDGE_MANIFEST_IMAGE } from '../../src/lib/runtime-image.js';

const LOG = '/var/log/shop/shop.log';
const OWN = { placement: 'per-host', logPath: LOG, compactIndex: 'shop_compact', sourcetype: 'shop:app' } as const;
const SAMPLE = { placement: 'per-host', compactIndex: 'lab_compact', sampleLog: true } as const;
const plan = (opts: splunkUf.SplunkUfPlanOptions): splunkUf.SplunkUfPlanParts => splunkUf.splunkUfPlanParts(opts)!;
const titles = (steps: PlanStep[]): string[] => steps.map((s) => s.title);
const step = (steps: PlanStep[], title: string): PlanStep => steps.find((s) => s.title === title)!;
const commands = (steps: PlanStep[]): string[] => steps.flatMap((s) => s.commands);

// Blocks of modules pipelines/run/modules/input/forwarder/splunkUF/doc.md, verbatim.
const DOC_RECEIVER =
  'tenx @run/input/forwarder/fluentbit @apps/receiver receiverOptimize true varMaxRecurIndexes 0 timestampZone UTC timestampMaxPerObject 1 groupJoinLines false fluentbitInputPort 24224 fluentbitOutputPort 24225 @run/fields/kubernetes-json.yaml';
const DOC_INPUTS = `[tenx_pipe://templates]
disabled = 0

[tenx_pipe://app]
path = /var/log/app/*.log
receiver = 24224
index = <compact index>
_meta = tenx_sourcetype::<original sourcetype>
disabled = 0
`;

test('route: the pipe add-on is the default, and the choices cover every route', () => {
  assert.equal(splunkUf.SPLUNK_UF_DEFAULT_ROUTE, 'pipe');
  assert.deepEqual(plan(OWN), plan({ ...OWN, route: 'pipe' }));
  assert.notDeepEqual(plan(OWN), plan({ ...OWN, route: 'file-relay' }));
  assert.deepEqual(splunkUf.SPLUNK_UF_ROUTE_CHOICES.map((c) => c.value), [...splunkUf.SPLUNK_UF_ROUTES]);
  for (const c of splunkUf.SPLUNK_UF_ROUTE_CHOICES) {
    assert.ok(c.label.length <= 24, c.label);
    assert.match(c.description, /^[A-Z][^.]*\.$/);
  }
  assert.match(splunkUf.SPLUNK_UF_ROUTE_CHOICES[0].description, /Linux host/);
});

test('route: a value outside the list is refused with a sentence and gets no plan', () => {
  for (const route of splunkUf.SPLUNK_UF_ROUTES) assert.equal(splunkUf.splunkUfRouteProblem(route), undefined);
  for (const route of ['', 'Pipe', 'relay']) {
    assert.match(splunkUf.splunkUfRouteProblem(route)!, /is not a route of the per-host plan/);
    assert.equal(splunkUf.splunkUfPlanParts({ ...OWN, route: route as splunkUf.SplunkUfRoute }), undefined);
  }
});

// The first half of the SHA-256 of each part, with the Receiver image left out.
const FILE_RELAY = [
  [OWN, { hosts: '2b8c5fe53cb25648', notes: 'bf2a26252f57728c', install: 'f9349ee4df701e4e', verify: '0d7e1ec4adec6772', teardown: 'c16ffe5c581236ce' }],
  [SAMPLE, { hosts: '2b8c5fe53cb25648', notes: '2116a388ec75ed2c', install: 'c1bde2c572a2f108', verify: '74790be599faf856', teardown: '56b17c41a6aa5936' }],
] as const;

test('file relay: the plan keeps its exact text', () => {
  for (const [opts, want] of FILE_RELAY) {
    const parts = plan({ ...opts, route: 'file-relay' });
    for (const [part, hash] of Object.entries(want)) {
      const text = JSON.stringify(parts[part as keyof typeof parts]).replaceAll(EDGE_MANIFEST_IMAGE, 'IMAGE');
      assert.equal(createHash('sha256').update(text).digest('hex').slice(0, 16), hash, part);
    }
  }
});

test('pipe: Splunk is prepared by the same step as on the file relay', () => {
  for (const opts of [OWN, SAMPLE]) {
    const pipe = step(plan(opts).install, 'Prepare Splunk');
    assert.ok(pipe.files?.some((f) => f.path.endsWith('indexes.conf')));
    assert.deepEqual(pipe, step(plan({ ...opts, route: 'file-relay' }).install, 'Prepare Splunk'));
  }
});

test('pipe: the sample log adds the download, drops the monitor switch and its check, and moves no other step', () => {
  const own = titles(plan(OWN).install);
  assert.deepEqual(own, [
    'Prepare Splunk',
    'Start the Receiver',
    'Install Fluent Bit',
    'Install the Log10x add-on on the Universal Forwarder',
    'Configure the Log10x add-on',
    'Switch the log to the Log10x add-on',
  ]);
  assert.deepEqual(titles(plan(SAMPLE).install), ['Download the sample log', ...own.slice(0, -1)]);
  assert.deepEqual(titles(plan({ ...OWN, fieldProfile: 'sysmon' }).install), own);
  assert.deepEqual(plan(SAMPLE).verify.map((v) => v.name), plan(OWN).verify.map((v) => v.name).filter((n) => n !== 'raw monitor off'));
  const text = JSON.stringify(plan(SAMPLE));
  for (const part of ['path = /opt/tenx-lab/otel-sample.log', 'start = head', '_meta = tenx_sourcetype::_json', '@run/fields/kubernetes-json.yaml']) assert.ok(text.includes(part), part);
  assert.ok(commands(plan(SAMPLE).install).at(-1)!.endsWith('/bin/splunk restart'));
  assert.ok(commands(plan(SAMPLE).teardown).some((c) => c.startsWith('rm -rf') && c.split(' ').includes('/opt/tenx-lab')));
  assert.doesNotMatch(text, / steps? \d/);
});

test('pipe: the stanzas and the Receiver arguments are those of the docs', () => {
  assert.equal(
    splunkUf.pipeFiles({ logPath: '/var/log/app/app.log', compactIndex: 'app_compact', sourcetype: 'app:log' }).inputs.contents,
    DOC_INPUTS.replace('*.log', 'app.log').replace('<compact index>', 'app_compact').replace('<original sourcetype>', 'app:log'),
  );
  const run = commands(plan({ ...OWN, fieldProfile: 'kubernetes-json' }).install).find((c) => c.startsWith('docker run'))!;
  const [before, args] = run.replace(/\\\n\s*/g, '').split(`${EDGE_MANIFEST_IMAGE} `);
  assert.equal(args, DOC_RECEIVER.replace('tenx ', ''));
  assert.match(before, /--restart unless-stopped .*--network host/);
  assert.equal(splunkUf.pipeFiles(OWN).outputs.contents, '[tcpout]\nuseACK = true\n');
});

test("pipe: a log's stanza never takes the name of the template stanza", () => {
  assert.match(splunkUf.pipeFiles({ logPath: '/srv/a/templates.txt' }).inputs.contents, /\[tenx_pipe:\/\/templates\.txt\]/);
  assert.match(splunkUf.pipeFiles({ logPath: '/srv/a/.log' }).inputs.contents, /\[tenx_pipe:\/\/\.log\]/);
});

test('pipe: the add-on comes from one commit of its repository', () => {
  const text = commands(plan(OWN).install).find((c) => c.includes('TA-tenx-pipe') && c.startsWith('curl'))!;
  const commit = /archive\/([0-9a-f]{40})\.tar\.gz/.exec(text)?.[1];
  assert.ok(commit, text);
  assert.ok(text.includes(` modules-${commit}/`));
  assert.doesNotMatch(text, /refs\/heads/);
});

test('pipe: one restart ends the monitor and starts the add-on, after the change made by hand', () => {
  const { install, teardown } = plan(OWN);
  assert.equal(commands(install).filter((c) => c.includes('splunkforwarder/bin/splunk restart')).length, 1);
  const edit = step(install, 'Switch the log to the Log10x add-on');
  assert.ok(edit.rationale.includes('Set `disabled = 1`'));
  assert.match(edit.commands[1], /btool inputs list --debug/);
  assert.match(edit.commands.at(-1)!, /splunk restart$/);
  assert.equal(install.at(-1), edit);
  const undo = teardown[0].commands[0];
  assert.match(undo, /^# In the forwarder's own monitor of .* undo the change/);
  assert.ok(!undo.includes('\n'));
  assert.doesNotMatch(JSON.stringify(plan(SAMPLE).teardown), /undo the change/);
});

test('pipe: the blacklist takes the log and its rotated copies alone', () => {
  const pattern = /add `([^`]+)` to its `blacklist`/.exec(step(plan(OWN).install, 'Switch the log to the Log10x add-on').rationale)![1];
  const re = new RegExp(pattern);
  for (const f of [LOG, `${LOG}.1`, `${LOG}-20261221.gz`, '/var/log/shop/shop.1.log']) assert.match(f, re);
  for (const f of ['/var/log/shop/other.log', `${LOG}.db`, '/var/log/tenx/shop.log']) assert.doesNotMatch(f, re);
});

test('pipe: the raw count leaves out the compact events, which carry the same source', () => {
  const raw = plan(OWN).verify.find((v) => v.name === 'raw monitor off')!;
  assert.match(raw.commands[0], /sourcetype!=tenx_encoded source="\/var\/log\/shop\/shop\.log"/);
});

test('pipe: the teardown removes the add-on, its checkpoint folder and the Receiver', () => {
  for (const opts of [OWN, SAMPLE]) {
    const cmds = commands(plan(opts).teardown);
    const rm = cmds.filter((c) => c.startsWith('rm -rf')).flatMap((c) => c.split(' '));
    assert.ok(rm.includes('/opt/splunkforwarder/etc/apps/TA-tenx-pipe'));
    assert.ok(rm.includes('/opt/splunkforwarder/var/lib/splunk/modinputs/tenx_pipe'));
    assert.ok(cmds.includes('docker rm -f tenx-receiver'));
  }
});

test('advise_install: the route defaults to the pipe add-on and stays an explicit option', async () => {
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  const advise = async (extra: Record<string, unknown>): Promise<string> => {
    const out = await executeAdviseInstall(
      { forwarder: 'splunk-uf', splunk_uf: { placement: 'per-host', host_os: 'linux', log_path: LOG, compact_index: 'shop_compact', sourcetype: 'shop:app', ...extra } } as never,
      {} as never,
    );
    return String((out.data as Record<string, unknown>).markdown);
  };
  assert.match(await advise({}), /\[tenx_pipe:\/\/shop\]/);
  const relay = await advise({ route: 'file-relay' });
  assert.match(relay, /\[monitor:\/\/\/var\/log\/tenx\/shop\.log\]/);
  assert.doesNotMatch(relay, /tenx_pipe/);
});

test('imports: what a browser bundle loads reaches no Node module or package', () => {
  const root = [process.cwd(), join(process.cwd(), '..')].find((d) => existsSync(join(d, 'src/lib/advisor/splunk-uf.ts')))!;
  const seen = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(join(root, file), 'utf8');
    for (const m of text.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;'"]*?from\s+['"]([^'"]+)['"]|(?:^|\n)\s*import\s+['"]([^'"]+)['"]|\b(?:import|require)\(\s*['"]([^'"]+)['"]/g)) {
      const target = m[1] ?? m[2] ?? m[3];
      assert.ok(target.startsWith('.'), `${file} imports ${target}`);
      walk(normalize(join(dirname(file), target)).replace(/\.js$/, '.ts'));
    }
  };
  for (const entry of ['advisor/splunk-uf', 'advisor/reporter', 'discovery/types']) walk(`src/lib/${entry}.ts`);
  assert.ok(seen.size > 5);
});
