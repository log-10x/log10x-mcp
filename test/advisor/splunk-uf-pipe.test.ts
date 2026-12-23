/** The per-host routes: the pipe add-on, the file relay beside it, and the choice between them. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

import { splunkResultProbe } from '../../src/lib/advisor/splunk-hec-plan.js';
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
  'tenx @run/input/forwarder/fluentbit @apps/receiver receiverOptimize true varMaxRecurIndexes 0 timestampZone UTC timestampMaxPerObject 1 groupJoinLines false fluentbitInputPath /run/tenx/app.sock fluentbitOutputPort 24225 @run/fields/kubernetes-json.yaml';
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
  [OWN, { hosts: '2b8c5fe53cb25648', notes: '3b5fb1a350600f25', install: '47732bd9b8e13fe1', verify: '99d8e000143c1484', teardown: '72c34b5ee746b82f' }],
  [SAMPLE, { hosts: '2b8c5fe53cb25648', notes: '2116a388ec75ed2c', install: 'd816d7153e07aaae', verify: '85013b192449ee45', teardown: '56b17c41a6aa5936' }],
] as const;

test('file relay: every field but `handEdit` keeps its exact text', () => {
  for (const [opts, want] of FILE_RELAY) {
    const parts = plan({ ...opts, route: 'file-relay' });
    for (const [part, hash] of Object.entries(want)) {
      const text = JSON.stringify(parts[part as keyof typeof parts], (key, value) => (key === 'handEdit' ? undefined : value)).replaceAll(EDGE_MANIFEST_IMAGE, 'IMAGE');
      assert.equal(createHash('sha256').update(text).digest('hex').slice(0, 16), hash, part);
    }
  }
});

test('per host: the checks in Splunk find compact events by the indexed field their stanza sets, whichever sourcetype they have', () => {
  for (const base of [OWN, SAMPLE]) {
    for (const route of ['pipe', 'file-relay'] as const) {
      for (const splunkDeployment of ['standalone', 'indexer-cluster', 'splunk-cloud'] as const) {
        const parts = plan({ ...base, route, splunkDeployment });
        const inputs = parts.install.flatMap((s) => s.files ?? []).find((f) => f.path.endsWith('inputs.conf'))!.contents;
        assert.match(inputs, new RegExp(`index = ${base.compactIndex}\\n(sourcetype = tenx_encoded\\n)?_meta = tenx_sourcetype::`));
        for (const name of ['compact events', 'expansion']) {
          const probe = parts.verify.find((v) => v.name === name)!;
          const text = [...probe.commands, ...(probe.webSearches ?? []).map((w) => w.search)].join('\n');
          assert.ok(text.includes(`index=${base.compactIndex} tenx_sourcetype=*`), text);
          assert.doesNotMatch(text, /sourcetype=tenx_encoded/);
        }
      }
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
  assert.deepEqual(plan(SAMPLE).verify.map((v) => v.name), plan(OWN).verify.map((v) => v.name).filter((n) => !['raw monitor off', 'splunk-result'].includes(n)));
  const text = JSON.stringify(plan(SAMPLE));
  for (const part of ['path = /opt/tenx-lab/otel-sample.log', 'start = head', '_meta = tenx_sourcetype::_json', '@run/fields/kubernetes-json.yaml']) assert.ok(text.includes(part), part);
  assert.ok(commands(plan(SAMPLE).install).at(-1)!.endsWith('/bin/splunk restart'));
  assert.ok(commands(plan(SAMPLE).teardown).some((c) => c.startsWith('rm -rf') && c.split(' ').includes('/opt/tenx-lab')));
  assert.doesNotMatch(text, / steps? \d/);
});

test('pipe: the stanzas and the Receiver arguments are those of the docs', () => {
  assert.equal(
    splunkUf.pipeFiles({ logPath: '/var/log/app/app.log', compactIndex: 'app_compact', sourcetype: 'app:log' }).inputs.contents,
    DOC_INPUTS.replace('*.log', 'app.log').replace('receiver = 24224', 'receiver = /run/tenx/app.sock').replace('<compact index>', 'app_compact').replace('<original sourcetype>', 'app:log'),
  );
  const run = commands(plan({ ...OWN, logPath: '/var/log/app/app.log', fieldProfile: 'kubernetes-json' }).install).find((c) => c.startsWith('docker run'))!;
  const [before, args] = run.replace(/\\\n\s*/g, '').split(`${EDGE_MANIFEST_IMAGE} `);
  assert.equal(args, DOC_RECEIVER.replace('tenx ', ''));
  assert.match(before, /--restart unless-stopped .*--network host/);
  assert.match(before, /--user "\$\(stat -c %u:%g \/opt\/splunkforwarder\/var\)" -v \/run\/tenx:\/run\/tenx /);
  assert.doesNotMatch(JSON.stringify(plan(OWN)), /24224/);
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

test('pipe: the add-on starts with its own restart, before the restart that turns the monitor off', () => {
  const { install, teardown } = plan(OWN);
  const restarts = install.filter((s) => s.commands.some((c) => c.includes('splunkforwarder/bin/splunk restart')));
  assert.deepEqual(titles(restarts), ['Configure the Log10x add-on', 'Switch the log to the Log10x add-on']);
  for (const s of restarts) assert.match(s.commands.at(-1)!, /splunk restart$/);
  assert.match(restarts[0].rationale, /each line twice, raw and compact, so that no line is lost at the switch\./);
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
  assert.match(raw.commands[0], /index=\* NOT tenx_sourcetype=\* source="\/var\/log\/shop\/shop\.log"/);
});

test('pipe: the teardown removes the add-on, its checkpoint folder and the Receiver', () => {
  for (const opts of [OWN, SAMPLE]) {
    const cmds = commands(plan(opts).teardown);
    const rm = cmds.filter((c) => c.startsWith('rm -rf')).flatMap((c) => c.split(' '));
    assert.ok(rm.includes('/opt/splunkforwarder/etc/apps/TA-tenx-pipe'));
    assert.ok(rm.includes('/opt/splunkforwarder/var/lib/splunk/modinputs/tenx_pipe'));
    assert.ok(cmds.includes('docker rm -f tenx-receiver'));
    for (const path of ['/run/tenx', '/etc/tmpfiles.d/tenx.conf']) assert.ok(rm.includes(path), path);
  }
});

test('pipe: the last removal step is one block that takes Fluent Bit off with the package manager of the host', () => {
  for (const opts of [OWN, SAMPLE]) {
    const last = plan(opts).teardown.at(-1)!;
    assert.equal(last.title, 'Remove Fluent Bit');
    assert.equal(last.commandGroups, undefined);
    assert.equal(last.commands.length, 2);
    assert.equal(last.commands[0], '# Skip this block if Fluent Bit was on the host before the install, or if anything else on the host uses it.');
    assert.doesNotMatch(last.rationale, /Skip/);
    assert.match(last.commands[1], /^if command -v apt-get .*; then\n {2}apt-get purge .*\nelif command -v dnf .*; then\n {2}dnf remove .*\nelif command -v yum .*; then\n {2}yum remove .*\nelse\n {2}echo .*\nfi$/);
  }
});

test('hand edit: before and after are the commands around the comments that describe it', () => {
  for (const route of splunkUf.SPLUNK_UF_ROUTES) {
    const { install, teardown } = plan({ ...OWN, route });
    const edited = [...install, ...teardown].filter((s) => s.handEdit);
    assert.equal(edited.length, 2, route);
    const [stop, back] = edited;
    assert.ok(stop.rationale.includes('Set `disabled = 1`'));
    assert.equal(back.title, 'Return the log file to the Universal Forwarder');
    for (const { commands: all, handEdit } of edited) {
      const { before, after } = handEdit!;
      assert.deepEqual(all.slice(0, before.length), before);
      assert.deepEqual(all.slice(-after.length), after);
      const edit = all.slice(before.length, -after.length);
      assert.ok(edit.length > 0 && edit.every((c) => c.startsWith('#')), edit.join('\n'));
      assert.equal(handEdit!.beforeLabel === '', before.length === 0);
      assert.ok(handEdit!.afterLabel);
    }
    assert.match(stop.handEdit!.before[1], /btool inputs list/);
    assert.deepEqual(stop.handEdit!.after, [stop.commands.at(-1)]);
    assert.match(stop.handEdit!.instruction, /^Set `disabled = 1` in the forwarder's own monitor stanza for `\/var\/log\/shop\/shop\.log`\.$/);
    assert.equal(back.commands[0], `# ${back.handEdit!.instruction.replace(/`/g, '')}`);
    const changeLine = 'Where the stanza already has a `disabled` line, change that line,';
    assert.ok(stop.handEdit!.more.includes(changeLine) && stop.rationale.includes(changeLine));
    assert.ok(stop.commands.some((c) => c.startsWith(`# In the monitor of ${LOG} itself, set disabled = 1. ${changeLine.replace(/`/g, '')}`)));
    for (const marked of [LOG, 'disabled = 1']) assert.ok(back.handEdit!.instruction.includes(`\`${marked}\``), marked);
    assert.match(back.handEdit!.more, /the lines written since then are sent again as original events\.$/);
    const sample = plan({ ...SAMPLE, route });
    assert.ok([...sample.install, ...sample.teardown].every((s) => s.handEdit === undefined));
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
  for (const md of [await advise({}), relay]) assert.doesNotMatch(md, /in the forwarder's own monitor stanza for|handEdit/);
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

test('file relay: the forwarder owns the app before its restart, and the template records are checked as on the pipe route', () => {
  for (const opts of [OWN, SAMPLE]) {
    const relay = plan({ ...opts, route: 'file-relay' });
    const send = commands([step(relay.install, 'Send the compact events with the Universal Forwarder')]);
    assert.equal(send.at(-2), 'chown -R "$(stat -c %U:%G /opt/splunkforwarder/var)" /opt/splunkforwarder/etc/apps/tenx_relay');
    assert.match(send.at(-1)!, /splunk restart$/);
    const shared = ['template records', 'compact events', 'expansion'];
    const probes = (p: typeof relay) => p.verify.filter((v) => shared.includes(v.name));
    assert.deepEqual(probes(relay), probes(plan(opts)));
    assert.deepEqual(probes(relay).map((v) => v.name), shared);
  }
});

test('per host: a plan for a log of the host ends its checks with the measured hour of the Kubernetes plans', () => {
  for (const route of splunkUf.SPLUNK_UF_ROUTES) {
    for (const splunkDeployment of ['standalone', 'indexer-cluster', 'splunk-cloud'] as const) {
      const at = `${route} ${splunkDeployment}`;
      const result = plan({ ...OWN, route, splunkDeployment }).verify.at(-1)!;
      assert.deepEqual(result, splunkResultProbe({ compactIndex: OWN.compactIndex, deployment: splunkDeployment }), at);
      const text = [...result.commands, ...(result.webSearches ?? []).map((w) => w.search)].join('\n');
      assert.ok(text.includes(`index=${OWN.compactIndex}`) && text.includes('events_smaller_pct'), at);
      // Most lines of the sample carry dates outside the last hour.
      assert.ok(plan({ ...SAMPLE, route, splunkDeployment }).verify.every((v) => v.name !== 'splunk-result'), at);
    }
  }
});

test('pipe: the comments say what the host needs, where the add-on starts to read and what the removal sends again', () => {
  const [own, sample] = [plan(OWN), plan(SAMPLE)];
  for (const p of [own, sample]) {
    assert.equal(step(p.install, 'Start the Receiver').commands[0], '# The Receiver runs as a Docker container, so this host needs Docker.');
    assert.doesNotMatch(JSON.stringify(p), /no files in between/);
  }
  const reads = (p: typeof own) => step(p.install, 'Configure the Log10x add-on').commands.at(-2);
  assert.match(reads(own)!, /reads only the lines written after this restart:$/);
  assert.match(reads(sample)!, /start = head makes the add-on read the sample from its start\.$/);
  const inputs = (p: typeof own) => step(p.install, 'Configure the Log10x add-on').files![0].contents;
  assert.doesNotMatch(inputs(own), /^start =/m);
  assert.match(inputs(sample), /^start = head$/m);
  assert.match(step(own.teardown, 'Return the log file to the Universal Forwarder').commands[1], /^# .* sent again as original events\.$/);
});
