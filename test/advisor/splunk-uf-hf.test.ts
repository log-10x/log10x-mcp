/**
 * The heavy-forwarder placement of the Splunk Universal Forwarder wizard: the
 * app version check, verify probes that pass only on delivered events, the
 * values the wizard asks before it writes the plan, the folders the plan
 * creates and the teardown that removes them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { heavyForwarderFiles, RESTART_HF, RESTART_UF, splunkUfRecipe } from '../../src/lib/advisor/splunk-uf.js';
import { getWizardSession } from '../../src/lib/discovery/snapshot-store.js';
import type { PlanStep, VerifyProbe } from '../../src/lib/advisor/types.js';

const HF = { placement: 'heavy-forwarder' as const, sourcetype: 'XmlWinEventLog', compactIndex: 'wineventlog', fieldProfile: 'windows-security-xml' as const };

function commands(steps: PlanStep[]): string[] {
  return steps.flatMap((s) => [...s.commands, ...(s.commandGroups ?? []).flatMap((g) => g.commands)]);
}

function probe(probes: VerifyProbe[], test: (p: VerifyProbe) => boolean, what: string): VerifyProbe {
  const p = probes.find(test);
  assert.ok(p, what);
  return p!;
}

async function advise(args: Record<string, unknown>): Promise<Record<string, any>> {
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  const out = await executeAdviseInstall(args as never, {} as never);
  return out.data as Record<string, any>;
}

/** Runs a step 2 command with the package and /tmp/tenx-app moved to `root` and slim replaced by an echo. */
function runStep2(cmd: string, root: string): { status: number; out: string } {
  const c = cmd.replaceAll('/tmp/tenx-app', root).replaceAll('/tmp/tenx-for-splunk.tgz', join(root, 'tenx-for-splunk.tgz')).replace('/opt/splunk/bin/slim partition', 'echo SLIM').replace(/&& tar -xzf .*$/s, '');
  try {
    return { status: 0, out: execFileSync('sh', ['-c', c], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (e) {
    const x = e as { status: number; stdout?: string };
    return { status: x.status, out: String(x.stdout ?? '') };
  }
}

function appPackage(root: string, version: string): void {
  mkdirSync(join(root, 'src/tenx-for-splunk/default'), { recursive: true });
  writeFileSync(join(root, 'src/tenx-for-splunk/default/app.conf'), `[launcher]\nversion = ${version}\n\n[id]\nname = tenx-for-splunk\nversion = ${version}\n`);
  execFileSync('tar', ['-czf', join(root, 'tenx-for-splunk.tgz'), '-C', join(root, 'src'), 'tenx-for-splunk']);
}

test('heavy forwarder: step 2 stops without a readable package and below version 1.4.8, before slim runs', () => {
  const step = splunkUfRecipe(HF).install[1];
  assert.deepEqual(step.commands, []);
  const [first, install] = step.commandGroups!;
  assert.deepEqual(step.commandGroups!.map((g) => g.label), [
    'Check the Log10x App package, and unpack the _indexers package from it',
    'Install the package on the heavy forwarder',
  ]);
  const build = { commands: first.commands.filter((c) => !c.startsWith('#')) };
  assert.ok(first.commands.some((c) => /^# Download the Log10x App package, .* save it as \/tmp\/tenx-for-splunk\.tgz\.$/.test(c)));
  assert.ok(first.commands.includes('# The login that saves it lets the Splunk user read it: chmod a+r /tmp/tenx-for-splunk.tgz'));
  const empty = mkdtempSync(join(tmpdir(), 'tenx-app-'));
  const none = runStep2(build.commands[0], empty);
  assert.notEqual(none.status, 0);
  assert.match(none.out, /^Save the package as .* first, readable to .+\.$/m);
  assert.ok(step.rationale.includes('save it as `/tmp/tenx-for-splunk.tgz`'));
  assert.equal(build.commands.length, 1);
  assert.match(build.commands[0], /slim partition \/tmp\/tenx-for-splunk\.tgz -o \/tmp\/tenx-app\/out/);
  for (const [version, passes] of [['1.4.7', false], ['1.3.9', false], ['0.9.9', false], ['1.4.8', true], ['1.10.0', true], ['2.0.0', true]] as const) {
    const root = mkdtempSync(join(tmpdir(), 'tenx-app-'));
    appPackage(root, version);
    const r = runStep2(build.commands[0], root);
    assert.equal(r.status === 0, passes, `${version}: ${r.out}`);
    assert.equal(r.out.includes('SLIM'), passes, `${version}: ${r.out}`);
    assert.ok(r.out.includes(version), `${version}: ${r.out}`);
    if (!passes) assert.ok(r.out.includes('1.4.8 or later'), r.out);
  }
  assert.match(install.commands.join('\n'), /^package=\$\(ls \/tmp\/tenx-app\/out\/tenx-for-splunk-\*-_indexers\/tenx-for-splunk-\*-_indexers\.tar\.gz [^]*splunk install app \"\$package\" -update 1/m);
  assert.match(step.rationale, /copy the folder `\/tmp\/tenx-app\/out` to the same path on the heavy forwarder/);
  assert.match(step.rationale, /Splunkbase/);
  const all = step.rationale + JSON.stringify(step.commandGroups);
  for (const stale of ['main.tar.gz', 'splunk-app-main', 'main branch', 'curl']) assert.ok(!all.includes(stale), stale);
});

test('heavy forwarder: every verify probe states its pass, and the Splunk probes read compact events only', () => {
  const probes = splunkUfRecipe(HF).verify;
  for (const p of probes) assert.ok(p.expectOutput, p.name);
  const splunk = probes.filter((p) => p.commands.some((c) => c.includes('/opt/splunk/bin/splunk search')));
  assert.ok(splunk.length >= 2);
  for (const p of splunk) for (const c of p.commands) assert.match(c, p.name === 'template records' ? /index=tenx_dml/ : p.name === 'raw and compact' ? /count\(tenx_sourcetype\) as compact/ : /sourcetype=tenx_encoded/, p.name);
  const indexed = probe(probes, (p) => p.name === 'compact events', 'indexed count');
  assert.doesNotMatch('count\n-----\n    0\n', new RegExp(indexed.expectOutput!));
  assert.match('count\n-----\n   10\n', new RegExp(indexed.expectOutput!));
  for (const p of splunk.filter((p) => !['template records', 'raw and compact'].includes(p.name))) {
    const c = p.commands.join(' ');
    assert.ok(c.includes('index=wineventlog (sourcetype=tenx_encoded OR tenx_sourcetype::*) _index_earliest=-24h'), p.name);
  }
  assert.match(indexed.question, /indexed in the last 24 hours/);
  assert.match(indexed.question, /re-install within 24 hours of a removal/);
  assert.doesNotMatch(indexed.question, /equals/);
});

test('heavy forwarder: the wizard asks the sourcetype and the index before it writes a plan', async () => {
  const q1 = await advise({ forwarder: 'splunk-uf', splunk_uf: { placement: 'heavy-forwarder', host_os: 'linux' } });
  assert.equal(q1.mode, 'next_question');
  assert.equal(q1.question_id, 'splunk-uf-hf-sourcetype');
  assert.equal(q1.shape.answer_field, 'splunk_uf.sourcetype');
  const q2 = await advise({ snapshot_id: q1.snapshot_id, splunk_uf: { sourcetype: 'XmlWinEventLog' } });
  assert.equal(q2.question_id, 'splunk-uf-hf-index');
  assert.equal(q2.shape.answer_field, 'splunk_uf.compact_index');
  const plan = await advise({ snapshot_id: q1.snapshot_id, splunk_uf: { compact_index: 'wineventlog' } });
  assert.equal(plan.mode, 'splunk_uf_plan');
  assert.equal(plan.ok, true);
  assert.ok(!String(plan.markdown).includes('<index>'));
  const noIndex = await advise({ forwarder: 'splunk-uf', splunk_uf: { placement: 'heavy-forwarder', host_os: 'linux', sourcetype: 'aws:cloudtrail' } });
  assert.equal(noIndex.question_id, 'splunk-uf-hf-index');
});

test('heavy forwarder: switching from per-host drops the per-host answers', async () => {
  const q1 = await advise({
    forwarder: 'splunk-uf',
    splunk_uf: { placement: 'per-host', host_os: 'linux', compact_index: 'k8s_compact', sourcetype: '_json', log_path: '/var/log/pods/app.log' },
  });
  assert.equal(q1.mode, 'splunk_uf_plan');
  const q2 = await advise({ snapshot_id: q1.snapshot_id, splunk_uf: { placement: 'heavy-forwarder' } });
  assert.equal(q2.question_id, 'splunk-uf-host-os');
  const uf = getWizardSession(q1.snapshot_id)?.splunkUf;
  assert.equal(uf?.compactIndex, undefined);
  assert.equal(uf?.sourcetype, undefined);
  assert.equal(uf?.logPath, undefined);
  const q3 = await advise({ snapshot_id: q1.snapshot_id, splunk_uf: { host_os: 'linux', sourcetype: 'XmlWinEventLog' } });
  assert.equal(q3.question_id, 'splunk-uf-hf-index');
  const same = await advise({ snapshot_id: q1.snapshot_id, splunk_uf: { placement: 'heavy-forwarder', compact_index: 'wineventlog' } });
  assert.equal(same.mode, 'splunk_uf_plan');
  assert.match(String(same.markdown), /index = wineventlog\n/);
  assert.ok(!String(same.markdown).includes('k8s_compact'));
});

test('heavy forwarder: the add-on is the archive the per-host plan installs, and no container, Java or stored login is needed', () => {
  const parts = splunkUfRecipe(HF);
  const archive = (cmds: string[]) => cmds.find((c) => c.startsWith('curl '));
  assert.equal(archive(commands(parts.install)), archive(commands(splunkUfRecipe({ placement: 'per-host' }).install)));
  assert.doesNotMatch(JSON.stringify(parts), /docker|fluent.?bit|\bjava\b|edge-10x|:8089|splunk-auth/i);
  assert.doesNotMatch(JSON.stringify(parts), /\bReceiver\b/);
});

test('heavy forwarder: the event folder is in the folder of Splunk, and one restart starts the route, the add-on and the guard', () => {
  const { install } = splunkUfRecipe(HF);
  const cmds = commands(install.slice(2)).filter((c) => !c.startsWith('#'));
  assert.ok(cmds.includes('mkdir -p /opt/splunk/var/tenx_rfs && df -h /opt/splunk/var/tenx_rfs'));
  assert.equal(cmds.filter((c) => c.includes(RESTART_HF)).length, 1);
  const route = install.find((s) => s.title === 'Route the sourcetype to the Log10x add-on')!;
  assert.deepEqual(route.files!.map((f) => f.path.split('/').slice(-3).join('/')), [
    'tenx_route/lookups/tenx_route.csv', 'tenx_route/local/outputs.conf', 'tenx_route/local/props.conf', 'tenx_route/local/transforms.conf', 'tenx_route/local/limits.conf', 'TA-tenx-pipe/local/inputs.conf',
  ]);
  assert.equal(route.commandGroups![0].commands.at(-1), `sh /opt/splunk/etc/apps/tenx_route/bin/rfs.sh on && {\n${RESTART_HF}\n}`);
});

test('heavy forwarder: the teardown takes the route off, waits, and removes every path the plan creates', () => {
  const parts = splunkUfRecipe(HF);
  const td = commands(parts.teardown).filter((c) => !c.startsWith('#'));
  assert.deepEqual(td.slice(0, 2), ['off', 'wait'].map((c) => `sh /opt/splunk/etc/apps/tenx_route/bin/rfs.sh ${c}`));
  const deletion = td.findIndex((c) => c.startsWith('off=/opt/splunk/etc/apps/TA-tenx-pipe/local/app.conf; '));
  const removed = td[deletion].split(/[\s;]+/);
  const files = parts.install.slice(2).flatMap((s) => s.files ?? []).map((f) => f.path.replace(/\/(local|bin|lookups)\/.*$/, ''));
  for (const p of [...files, '/opt/splunk/var/tenx_rfs', '/opt/splunk/var/lib/splunk/modinputs/tenx_pipe']) assert.ok(removed.includes(p), p);
  const restart = td.lastIndexOf(RESTART_HF);
  assert.deepEqual(td.slice(2, restart), ['tenx_route', 'TA-tenx-pipe'].map((app) => `printf '[install]\\nstate = disabled\\n' > /opt/splunk/etc/apps/${app}/local/app.conf`));
  assert.ok(restart < deletion, 'Splunk runs the add-on until the restart');
  assert.match(td.at(-2)!, /echo "nothing left"\nfi$/);
  assert.doesNotMatch(td.join('\n'), /\brm (?!-r?f)/);
});

test('heavy forwarder: the notes state the index-time rules, the condition, the disk and the hosts with no plan', () => {
  const { notes, install } = splunkUfRecipe(HF);
  const text = notes.join('\n');
  assert.match(text, /`SEDCMD` masks, `nullQueue` filters and index routing set for the sourcetype take effect before the events are written to the files\./);
  assert.match(text, /WRITE_META/);
  assert.match(text, /Name every index the events can be routed to in the route's condition\. Events in an index it does not name go to the indexers raw\./);
  assert.match(text, /file destination .* guard turns the route off when the disk of the event files .* until `rfs\.sh on` is run\. Where the guard does not run, or .* Splunk loses events and may not report it/);
  assert.match(text, /no plan for a heavy forwarder on Windows or on another processor/);
  assert.match(install.at(-1)!.rationale, /\(index=="wineventlog" OR index=="<other index>"\)/);
  for (const placement of ['per-host', 'heavy-forwarder'] as const) {
    for (const n of splunkUfRecipe({ placement }).notes) assert.doesNotMatch(n, /index-time fields/, placement);
  }
});

test('heavy forwarder: the hosts line names the platform, the Splunk version and the add-ons with their inputs off', () => {
  const hosts = splunkUfRecipe(HF).hosts;
  assert.match(hosts, /Linux x86_64 .* on Splunk 10\.4\.3 .* as a user other than root/);
  assert.match(hosts, /inputs disabled/);
});

test('heavy forwarder: a sourcetype with a colon is matched with a wildcard in the partition folder', () => {
  const parts = splunkUfRecipe({ ...HF, sourcetype: 'aws:cloudtrail' });
  const find = probe(parts.verify, (p) => p.name === 'file destination', 'file destination');
  assert.match(find.commands.join(' '), /-path '\*\/sourcetype=aws\*cloudtrail\/\*'/);
});

/** The event files, the bytes the add-on read of each, its last place in the spool, and the pieces of the spool. */
interface WaitState {
  files: Record<string, number>;
  read: Record<string, string>;
  sent: string;
  spool: Record<string, number>;
  /** False when the add-on has saved no positions. */
  positions?: boolean;
  /** Run the clean-up job in place of the wait, and list the files it leaves. */
  clean?: boolean;
  /** What a further stanza has read of the files, with its last place in its spool and the pieces of it. */
  further?: Pick<WaitState, 'read' | 'sent' | 'spool'>;
  /** End each file with a newline. */
  line?: boolean;
}

/** Runs the wait of the removal on such a state, with stand-ins for GNU find and stat. */
function runWait(o: WaitState) {
  const root = mkdtempSync(join(tmpdir(), 'tenx-wait-'));
  const [rfs, state, bin] = ['rfs', 'state/files', 'bin'].map((d) => join(root, d));
  for (const d of [rfs, bin]) mkdirSync(d, { recursive: true });
  const script = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  script('find', `[[ "$*" == *'-mmin -'* ]] && exit 0\nfor f in ${rfs}/*.ndjson; do echo $(wc -c < "$f") "$f"; done`);
  script('stat', '[ -e "$3" ] && echo $(wc -c < "$3")');
  script('sleep', '[ "$1" = 30 ]');
  for (const [name, size] of Object.entries(o.files)) writeFileSync(join(rfs, name), size && (o.line ?? !o.clean) ? 'x'.repeat(size - 1) + '\n' : 'x'.repeat(size));
  for (const [dir, stanza] of [[state, o], [join(root, 'state/sysmon'), o.further]] as const) {
    if (!stanza) continue;
    mkdirSync(join(dir, 'spool'), { recursive: true });
    for (const [name, size] of Object.entries(stanza.spool)) writeFileSync(join(dir, 'spool', name), 'x'.repeat(size));
    writeFileSync(join(dir, 'spool/sent'), `0 1 0 .\n${stanza.sent}\n`);
    writeFileSync(join(dir, 'positions'), ['tenx-positions 1', ...Object.entries(stanza.read).map(([name, n]) => `69:1 ${n} aa bb ${rfs}/${name}`), ''].join('\n'));
  }
  const here = (text: string) => text
    .replaceAll('/opt/splunk/var/lib/splunk/modinputs/tenx_pipe', join(root, 'state'))
    .replaceAll('/opt/splunk/etc/apps/tenx_route/bin/rfs.sh', `${rfs}.sh`)
    .replaceAll('/opt/splunk/var/tenx_rfs', rfs);
  writeFileSync(`${rfs}.sh`, here(heavyForwarderFiles(HF).script.contents));
  if (o.positions === false) rmSync(join(state, 'positions'));
  const wait = o.clean ? `sh ${rfs}.sh clean 60; ls ${rfs}` : here(splunkUfRecipe(HF).teardown[1].commands.at(-1)!);
  const r = spawnSync('bash', ['-c', wait], { encoding: 'utf8', timeout: 60000, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  rmSync(root, { recursive: true, force: true });
  return r;
}

test('heavy forwarder: the wait of the removal ends when every file is read and every event is sent', () => {
  const read = { files: { 'a.ndjson': 30, 'b c.ndjson': 40, 'empty.ndjson': 0 }, read: { 'a.ndjson': '30!', 'b c.ndjson': '40' } };
  const done: WaitState[] = [
    { ...read, sent: '9 1 50 .', spool: { events: 50 } },
    { ...read, sent: '9 2 50 .', spool: { 'events.1': 70, events: 50 } },
    { ...read, sent: '9 2 50 .', spool: { 'events.2': 50 } },
    { ...read, read: { 'a.ndjson': '30!', 'b c.ndjson': '5' }, sent: '9 1 50 .', spool: { events: 50 }, further: { read: { 'b c.ndjson': '40' }, sent: '9 1 7 .', spool: { events: 7 } } },
  ];
  for (const o of done) {
    const r = runWait(o);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /read every file and sent every event\.\n$/);
  }
  const waiting: Array<[WaitState, RegExp]> = [
    [{ ...read, read: { 'a.ndjson': '30' }, sent: '9 1 50 .', spool: { events: 50 } }, /b c\.ndjson/],
    [{ ...read, read: { ...read.read, 'a.ndjson': '29' }, sent: '9 1 50 .', spool: { events: 50 } }, /a\.ndjson/],
    [{ ...read, sent: '9 1 40 .', spool: { events: 50 } }, /events in .*spool/],
    [{ ...read, sent: '9 2 50 .', spool: { 'events.2': 50, events: 5 } }, /events in .*spool/],
    [{ ...read, read: { 'a.ndjson': '30!' }, sent: '9 1 50 .', spool: { events: 50 }, further: { read: { 'b c.ndjson': '39' }, sent: '9 1 7 .', spool: { events: 7 } } }, /b c\.ndjson/],
    [{ ...read, sent: '9 1 50 .', spool: { events: 50 }, further: { read: {}, sent: '9 1 6 .', spool: { events: 7 } } }, /events in .*sysmon\/spool/],
  ];
  for (const [o, left] of waiting) {
    const r = runWait(o);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /Still waiting after 30 minutes/);
    assert.match(r.stdout, left);
  }
});

test('heavy forwarder: the clean-up deletes only the files the add-on has read to the end', () => {
  const state: WaitState = {
    files: { 'read.ndjson': 30, 'b c.ndjson': 40, 'part.ndjson': 50, 'new.ndjson': 60, 'empty.ndjson': 0 },
    read: { 'read.ndjson': '30!', 'b c.ndjson': '40', 'part.ndjson': '20' },
    sent: '9 1 50 .', spool: { events: 50 }, clean: true,
  };
  assert.equal(runWait({ ...state, line: true }).stdout, 'new.ndjson\npart.ndjson\n');
  assert.equal(runWait({ ...state, line: true, further: { read: { 'new.ndjson': '60', 'part.ndjson': '49' }, sent: '9 1 0 .', spool: {} } }).stdout, 'part.ndjson\n');
  // With no newline after the read position, the rest is a line a full disk cut.
  assert.equal(runWait(state).stdout, '');
  const none = runWait({ ...state, positions: false }).stdout;
  assert.match(none, /^Cannot read .*positions, so no file counts as read\.\n/);
  assert.equal(none.match(/\.ndjson/g)!.length, 5);
  const wait = runWait({ ...state, clean: false, positions: false });
  assert.equal(wait.status, 1);
});

test('heavy forwarder: the route names the index the events have, and main covers events sent with no index', () => {
  const route = (compactIndex: string) => heavyForwarderFiles({ ...HF, compactIndex }).transforms.contents;
  assert.match(route('main'), /=if\(\(index=="main" OR index=="default"\) AND isnull\(tenx_sourcetype\)/);
  assert.match(route('wineventlog'), /=if\(index=="wineventlog" AND isnull\(tenx_sourcetype\)/);
});

test('heavy forwarder: the shown commands carry the index check, the offline download, the pause and the end of the wait', () => {
  const parts = splunkUfRecipe(HF);
  const shown = commands(parts.install).join('\n');
  assert.match(shown, /tstats count where index=\* sourcetype="XmlWinEventLog" by index/);
  assert.match(shown, /no outbound route, download the archive on another machine[^\n]*\n# The login that saves it lets the Splunk user read it: chmod a\+r \/tmp\/TA-tenx-pipe-[^\n]*\nsum=/);
  for (const cmds of [commands(parts.install.slice(2)), commands(parts.teardown)]) {
    cmds.forEach((c, i) => { if (c.includes(RESTART_HF)) assert.match(cmds[i - 1], /Every source that passes .* pauses/); });
  }
  assert.match(parts.teardown[1].commands.slice(0, 2).join('\n'), /only after it prints:\n#    The add-on has read every file and sent every event\.$/);
});

test('heavy forwarder: the whole Log10x App is neither replaced by the install nor deleted by the removal', () => {
  const parts = splunkUfRecipe(HF);
  const group = parts.teardown[2].commandGroups!.at(-1)!;
  assert.match(group.label, /^Optional: remove the _indexers package$/);
  assert.match(group.commands[0], /^# Only where nobody searches on this instance and no other host sends compact events through it\./);
  const remove = group.commands.at(-1)!;
  const install = parts.install[1].commandGroups![1].commands.at(-1)!;
  for (const c of commands(parts.teardown)) if (!c.startsWith('#') && c.includes('tenx-for-splunk')) assert.equal(c, remove);
  for (const [version, copied, out] of [
    ['1.4.8', true, /has the whole Log10x App/], ['1.4.7', true, /^Found Log10x App 1\.4\.7; version 1\.4\.8 or later is needed\.\nUpdate the whole app /],
    [undefined, true, /^INSTALL install app .*_indexers\.tar\.gz -update 1\n$/], [undefined, false, /finds no package it can read in .* that login runs: chmod -R a\+rX /],
  ] as const) {
    const root = mkdtempSync(join(tmpdir(), 'tenx-hf-'));
    const app = join(root, 'tenx-for-splunk');
    mkdirSync(join(app, 'default'), { recursive: true });
    writeFileSync(join(app, 'default', version ? 'macros.conf' : 'props.conf'), '');
    if (version) writeFileSync(join(app, 'default/app.conf'), `[launcher]\nversion = ${version}\n`);
    const name = 'tenx-for-splunk-1.4.8-_indexers';
    mkdirSync(join(root, 'work/out', name), { recursive: true });
    if (copied) writeFileSync(join(root, 'work/out', name, `${name}.tar.gz`), '');
    const run = (c: string) => spawnSync('sh', ['-c', c.replaceAll('/opt/splunk/etc/apps', root).replaceAll('/tmp/tenx-app', join(root, 'work')).replaceAll('/opt/splunk/bin/splunk', 'echo INSTALL')], { encoding: 'utf8' });
    const r = run(install);
    assert.match(r.stdout, out);
    assert.equal(r.status === 0, copied && version !== '1.4.7');
    assert.equal(run(remove).status, 0);
    assert.equal(existsSync(app), version !== undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test('heavy forwarder: the raw and compact check passes only when no index has raw events', () => {
  const { expectOutput } = probe(splunkUfRecipe(HF).verify, (p) => p.name === 'raw and compact', 'raw and compact');
  const table = (...rows: string[]) => ['   index    compact raw', '----------- ------- ---', ...rows, ''].join('\n');
  const passes = (out: string) => new RegExp(expectOutput!).test(out);
  assert.ok(passes(table('wineventlog     120   0')));
  assert.ok(!passes(table('wineventlog     120   3')));
  assert.ok(!passes(table('wineventlog       0  12')));
  assert.ok(!passes(table('main              0  12', 'wineventlog     120   0')));
  assert.ok(!passes(''));
});

test('both plans: the add-on is unpacked only when its checksum matches the pinned one', () => {
  for (const placement of ['per-host', 'heavy-forwarder'] as const) {
    const unpack = commands(splunkUfRecipe({ placement }).install).find((c) => c.startsWith('sum='))!;
    assert.match(unpack, /^sum="[0-9a-f]{64}  \/tmp\/TA-tenx-pipe-\d+\.\d+\.\d+-linux-x86_64\.tar\.gz"\n/);
    const bin = mkdtempSync(join(tmpdir(), 'tenx-add-on-'));
    const stub = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    for (const c of ['tar', 'mkdir', 'rm']) stub(c, `echo ${c}`);
    const run = (curl: string, sum: string) => {
      stub('curl', curl);
      stub('sha256sum', sum);
      const r = spawnSync('sh', ['-c', unpack], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
      return [r.status, r.stdout.trim().split('\n').join(' ')];
    };
    assert.deepEqual(run('exit 22', 'exit 1'), [22, '']);
    assert.deepEqual(run('echo curl', 'exit 1'), [1, 'curl']);
    assert.deepEqual(run('echo curl', 'exit 0'), [0, 'tar mkdir rm rm']);
    rmSync(bin, { recursive: true, force: true });
  }
});

test('heavy forwarder: the guard turns the route off below the floor, logs it, and stays off until it is turned on', () => {
  const root = mkdtempSync(join(tmpdir(), 'tenx-guard-'));
  const [rfs, bin, script, csv, log] = ['rfs', 'bin', 'rfs.sh', 'app/lookups/tenx_route.csv', 'tenx_route.log'].map((d) => join(root, d));
  for (const d of [rfs, bin]) mkdirSync(d);
  writeFileSync(script, heavyForwarderFiles(HF).script.contents
    .replaceAll('/opt/splunk/etc/apps/tenx_route', join(root, 'app')).replace(/=\/opt\/splunk\/etc\/apps\/(TA-tenx-pipe|tenx-for-splunk)/g, `=${root}/$1`).replace('/opt/splunk/var/log/splunk/tenx_route.log', log).replace('/opt/splunk/bin/splunk', join(bin, 'splunk')).replace('files=/opt/splunk/var/tenx_rfs', `files=${rfs}`));
  writeFileSync(join(bin, 'sleep'), '#!/bin/sh\n', { mode: 0o755 });
  let splunkDisk = 'other 9999 1 9999 1% /y';
  const run = (free: number, ...args: string[]) => {
    writeFileSync(join(bin, 'df'), `#!/bin/sh\necho Filesystem\ncase "$2" in ${rfs}) echo disk 9999 1 ${free} 1% /x ;; *) echo ${splunkDisk} ;; esac\n`, { mode: 0o755 });
    return spawnSync('sh', [script, ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  };
  const probeOut = new RegExp(probe(splunkUfRecipe(HF).verify, (p) => p.name === 'guard', 'guard').expectOutput!);
  let engine = true;
  const pgrep = () => writeFileSync(join(bin, 'pgrep'), `#!/bin/sh\nexit ${engine ? 0 : 1}\n`, { mode: 0o755 });
  pgrep();
  const put = (path: string, text: string, mode = 0o644) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), text, { mode }); };
  for (const [missing, path, text] of [
    ['the add-on in ', 'TA-tenx-pipe/engine/tenx', ''],
    ['the stanza [tenx_pipe://files] in ', 'TA-tenx-pipe/local/inputs.conf', heavyForwarderFiles(HF).inputs.contents],
    ['the _indexers package of the Log10x App in ', 'tenx-for-splunk/default/props.conf', '[tenx_encoded]\n'],
  ]) {
    const r = run(9000, 'on');
    assert.equal(r.status, 1);
    assert.ok(r.stdout.startsWith(`Not turned on. Install this first:\n${missing}`), r.stdout);
    assert.equal(existsSync(csv), false);
    put(path, text, 0o755);
  }
  rmSync(rfs, { recursive: true });
  assert.equal(run(9000, 'on').stdout, `Not turned on. Install this first:\nthe folder ${rfs}\n`);
  mkdirSync(rfs);
  assert.equal(run(2047, 'on').status, 1);
  assert.equal(existsSync(csv), false);
  assert.match(run(2048, 'on').stdout, probeOut);
  assert.equal(readFileSync(csv, 'utf8'), 'route,state\ntenx,on\n');
  run(2048, 'guard');
  assert.equal(run(2048, 'state').status, 0);
  engine = false;
  pgrep();
  const idle = run(2048, 'state');
  assert.equal(idle.status, 1);
  assert.match(idle.stdout, /^The add-on does not run, so new event files wait on the disk\./);
  // splunkd has run longer than the stanza of the add-on has been there.
  writeFileSync(join(bin, 'ps'), '#!/bin/sh\necho 900\n', { mode: 0o755 });
  writeFileSync(join(bin, 'stat'), '#!/bin/sh\necho $(($(date +%s) - 60))\n', { mode: 0o755 });
  const early = run(2048, 'state');
  assert.equal(early.status, 1);
  assert.match(early.stdout, /^Splunk has not restarted since the add-on's inputs\.conf was written\. .* The route is on\.\n$/);
  for (const c of ['ps', 'stat']) rmSync(join(bin, c));
  engine = true;
  pgrep();
  const stamp = join(root, 'app/lookups/tenx_route.stamp');
  const stopped = () => {
    const r = run(2048, 'state');
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^The guard has not run for 3 minutes\. splunkd runs it as a scripted input of the app tenx_route: /);
    assert.doesNotMatch(r.stdout, new RegExp(probeOut.source, 'm'));
  };
  const old = new Date(Date.now() - 5 * 60_000);
  utimesSync(stamp, old, old);
  stopped();
  run(2048, 'guard');
  assert.match(run(2048, 'state').stdout, probeOut);
  rmSync(stamp);
  stopped();
  run(2047, 'guard');
  assert.equal(readFileSync(csv, 'utf8'), 'route,state\ntenx,off\n');
  run(9000, 'guard');
  const off = run(9000, 'state');
  assert.equal(off.status, 1);
  assert.doesNotMatch(off.stdout, probeOut);
  const lines = readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[1], / level=ERROR route=off free_mb=2047 floor_mb=2048 message="/);
  assert.equal(run(9000, 'on').status, 0);
  // On the disk of the indexes, the floor lies above the free space below which Splunk pauses indexing.
  splunkDisk = 'disk 9999 1 1 1% /x';
  for (const [min, floor] of [['5000', 7048], ['20%', 4047], ['', 7048]] as const) {
    writeFileSync(join(bin, 'splunk'), `#!/bin/sh\necho "[diskUsage]"\n${min && `echo "minFreeSpace = ${min}"`}\n`, { mode: 0o755 });
    assert.equal(run(floor - 1, 'on').stdout, `Not turned on: ${floor - 1} MB free, and the floor is ${floor} MB.\n`);
    assert.equal(run(floor, 'on').status, 0);
  }
  rmSync(root, { recursive: true, force: true });
});

test('heavy forwarder: the removal deletes the work folder of the engine only when no engine runs', () => {
  const root = mkdtempSync(join(tmpdir(), 'tenx-work-'));
  const work = join(root, 'tenx');
  const line = commands(splunkUfRecipe(HF).teardown).find((c) => c.startsWith('off='))!.split('\n').find((l) => l.endsWith('rm -rf /tmp/tenx'))!;
  const run = (engines: number) => {
    writeFileSync(join(root, 'pgrep'), `#!/bin/sh\nexit ${engines ? 0 : 1}\n`, { mode: 0o755 });
    return execFileSync('sh', ['-c', line.replaceAll('/tmp/tenx', work)], { encoding: 'utf8', env: { ...process.env, PATH: `${root}:${process.env.PATH}` } });
  };
  mkdirSync(join(work, '1234'), { recursive: true });
  assert.match(run(1), /^Kept /);
  assert.equal(existsSync(work), true);
  run(0);
  assert.equal(existsSync(work), false);
  rmSync(root, { recursive: true, force: true });
});

test('heavy forwarder: the route is turned on after its files and those of the add-on are written, and nothing restarts when it refuses', () => {
  const { install } = splunkUfRecipe(HF);
  const on = install.filter((s) => commands([s]).some((c) => /^sh .*rfs\.sh on\b/.test(c)));
  assert.deepEqual(on, [install.at(-1)]);
  assert.ok(on[0].files!.some((f) => f.path.endsWith('TA-tenx-pipe/local/inputs.conf')));
  // Splunk drops the events of the sourcetype when the rule cannot read the lookup file, so the file comes before the rule.
  assert.deepEqual([on[0].files![0].path, on[0].files![0].contents], ['/opt/splunk/etc/apps/tenx_route/lookups/tenx_route.csv', 'route,state\ntenx,off\n']);
});

test('both plans: no text addresses the reader', () => {
  for (const o of [HF, { ...HF, splunkDeployment: 'splunk-cloud' }, { placement: 'per-host' }, { placement: 'per-host', sampleLog: true }] as const) {
    const text = JSON.stringify(splunkUfRecipe(o)).replaceAll('your:original:sourcetype', '').replaceAll('your_logs_index', '');
    assert.equal(text.match(/.{0,40}\byour?s?\b.{0,40}/i)?.[0], undefined);
  }
});

test('both plans: every restart is the one block, and a login prompt ends its block', () => {
  const perHost = (['pipe', 'file-relay'] as const).flatMap((route) => [
    { placement: 'per-host', route } as const,
    { placement: 'per-host', route, sampleLog: true } as const,
  ]);
  for (const o of [HF, ...perHost]) {
    const parts = splunkUfRecipe(o);
    const steps = [...parts.install, ...parts.teardown];
    for (const c of steps.flatMap((s) => [...s.commands, ...(s.commandGroups ?? []).flatMap((g) => g.commands)])) {
      if (!/bin\/splunk restart/.test(c) || c.startsWith('#')) continue;
      assert.ok(c.includes(RESTART_HF) || c.includes(RESTART_UF), c);
    }
    for (const b of steps.flatMap((s) => [s.commands, ...(s.commandGroups ?? []).map((g) => g.commands)])) {
      const asks = b.findIndex((c) => /splunk ((install|remove) app|search|login) |curl .*-u |\bread -r/.test(c) && !c.startsWith('#'));
      if (asks >= 0) assert.equal(asks, b.length - 1, b[asks]);
    }
  }
});

test('both plans: the commands introduce what makes events compact, set the macro and explain tx without the rationale', () => {
  for (const placement of ['per-host', 'heavy-forwarder'] as const) {
    const parts = splunkUfRecipe({ placement, logPath: '/srv/shop/logs/shop.log', compactIndex: 'shop_compact', sourcetype: 'shop:app' });
    const shown = parts.install.flatMap((s) => [...s.commands, ...(s.commandGroups ?? []).flatMap((g) => g.commands)]).join('\n');
    const intro = `The Log10x add-on in the ${placement === 'per-host' ? 'Universal Forwarder' : 'heavy forwarder'}`;
    assert.equal(shown.indexOf('add-on'), shown.indexOf(intro) + 'The Log10x '.length, placement);
    const head = parts.install[0].commandGroups!.at(-1)!;
    assert.equal(head.label, 'Search head, or the standalone instance');
    const text = head.commands.join('\n');
    assert.match(text, /tenx-events macro to:\n#    index=shop_compact \(sourcetype::tenx_encoded OR tenx_sourcetype::\*\)\n#    The app's tx macro, dashboards and Field Replay read only/, placement);
    assert.ok(parts.verify.some((p) => /^Does the `tx` search macro return the original events\? .+ The Log10x App's macro rebuilds the original events from the compact ones\./.test(p.question)), placement);
    const all = JSON.stringify(parts);
    assert.doesNotMatch(all, /Splunk app\b|\bshell\b|\bsidecar\b/, placement);
  }
  const folder = splunkUfRecipe({ placement: 'per-host', route: 'file-relay' }).verify.find((p) => p.name === 'second folder')!;
  assert.match(folder.question, /`\/var\/log\/tenx`/);
});

test('both plans: the index step shows the standalone and the cluster commands as two labelled blocks', async () => {
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  for (const splunk_uf of [
    { placement: 'heavy-forwarder', host_os: 'linux', sourcetype: 'XmlWinEventLog', compact_index: 'wineventlog' },
    { placement: 'per-host', host_os: 'linux', log_path: '/srv/shop/logs/shop.log', compact_index: 'shop_compact', sourcetype: 'shop:app' },
  ]) {
    const out = await executeAdviseInstall({ forwarder: 'splunk-uf', splunk_uf } as never, {} as never);
    const md = String((out.data as Record<string, any>).markdown);
    assert.match(md, /Standalone instance:\n\n```bash\n(?:[^`]*\n)?[^\n`]*\/opt\/splunk\/bin\/splunk restart\nelif [^`]*\nfi\n```/, splunk_uf.placement);
    assert.match(md, /Indexer cluster, on the cluster manager:\n\n```bash\n(?:[^`]*\n)?[^\n`]*\/opt\/splunk\/bin\/splunk apply cluster-bundle --answer-yes\n```/, splunk_uf.placement);
    assert.doesNotMatch(md, /splunk restart\n\/opt\/splunk\/bin\/splunk apply cluster-bundle/, splunk_uf.placement);
  }
});

test('both plans: the two indexes.conf files carry the setup they belong to, and no other file is labelled', async () => {
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  for (const [placement, splunk_uf] of [
    ['heavy-forwarder', { placement: 'heavy-forwarder', host_os: 'linux', sourcetype: 'XmlWinEventLog', compact_index: 'wineventlog' }],
    ['per-host', { placement: 'per-host', host_os: 'linux', log_path: '/srv/shop/logs/shop.log', compact_index: 'shop_compact', sourcetype: 'shop:app' }],
  ] as const) {
    const parts = splunkUfRecipe({ placement, compactIndex: 'x_compact', sourcetype: 'XmlWinEventLog' });
    assert.deepEqual(
      parts.install[0].files!.map((f) => [f.label, f.path]),
      [
        ['Standalone instance', '/opt/splunk/etc/apps/tenx_indexes/local/indexes.conf'],
        ['Indexer cluster, on the cluster manager', '/opt/splunk/etc/manager-apps/tenx_indexes/local/indexes.conf'],
      ],
      placement,
    );
    for (const s of parts.install.slice(1)) for (const f of s.files ?? []) assert.equal(f.label, undefined, f.path);
    const out = await executeAdviseInstall({ forwarder: 'splunk-uf', splunk_uf } as never, {} as never);
    const md = String((out.data as Record<string, any>).markdown);
    assert.match(md, /Standalone instance:\n\nWrite `\/opt\/splunk\/etc\/apps\/tenx_indexes\/local\/indexes\.conf`:/, placement);
    assert.match(md, /Indexer cluster, on the cluster manager:\n\nWrite `\/opt\/splunk\/etc\/manager-apps\/tenx_indexes\/local\/indexes\.conf`:/, placement);
  }
});

test('heavy forwarder and add-on: one line names the user, and no command needs root', () => {
  for (const splunkDeployment of [undefined, 'standalone', 'indexer-cluster', 'splunk-cloud'] as const) {
    for (const o of [HF, { placement: 'per-host' }, { placement: 'per-host', sampleLog: true }] as const) {
      const { install, teardown, verify, notes } = splunkUfRecipe({ ...o, splunkDeployment });
      const steps = [...install, ...teardown];
      const all = JSON.stringify([steps, verify, notes]);
      assert.equal(all.split('Run every command of the plan, checks included, as the user').length - 1, 1);
      assert.doesNotMatch(all, /sudo|# Run (this|it)|cron|\/opt\/tenx/);
      for (const c of [...commands(steps), ...verify.flatMap((v) => v.commands)]) {
        if (!c.startsWith('#')) assert.doesNotMatch(c, /\bchown\b|\bmount\b/);
      }
      for (const g of steps.flatMap((s) => s.commandGroups ?? [])) if (/root/.test(g.label)) assert.match(g.label, /^Optional, as root: a disk of its own for the event files$/);
    }
  }
});

test('heavy forwarder: the alert block follows the restart that starts the route', () => {
  const route = splunkUfRecipe(HF).install.at(-1)!;
  assert.equal(route.commandGroups![0].commands.at(-1), `sh /opt/splunk/etc/apps/tenx_route/bin/rfs.sh on && {\n${RESTART_HF}\n}`);
  assert.match(route.commandGroups![1].label, /^Alert on the guard and on the add-on/);
});

test('heavy forwarder: splunkd runs the guard and the clean-up as scripted inputs of the route app', () => {
  const guard = splunkUfRecipe(HF).install.find((s) => s.title.startsWith('Set up the guard'))!;
  assert.deepEqual(guard.files!.map((f) => f.path), ['/opt/splunk/etc/apps/tenx_route/bin/rfs.sh', '/opt/splunk/etc/apps/tenx_route/local/inputs.conf']);
  assert.match(guard.files![1].contents, /^\[script:\/\/\.\/bin\/rfs\.sh guard\]\ninterval = 60\n/m);
  assert.match(guard.files![1].contents, /^\[script:\/\/\.\/bin\/rfs\.sh clean 60\]\ninterval = 600\n/m);
  const cmds = guard.commandGroups![0].commands.filter((c) => !c.startsWith('#'));
  assert.deepEqual(cmds, ['chmod u+x /opt/splunk/etc/apps/tenx_route/bin/rfs.sh']);
});

test('both plans: a restart takes the systemd unit, prints the line for root when the host refuses it, and else runs splunk restart', () => {
  const root = mkdtempSync(join(tmpdir(), 'tenx-unit-'));
  const conf = join(root, 'splunk-launch.conf');
  const stub = (name: string, body: string) => writeFileSync(join(root, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('splunk', 'echo "splunk $1"');
  stub('id', 'echo splunk');
  const run = (launch: string, units: string, restart = RESTART_HF, allowed = true) => {
    writeFileSync(conf, launch);
    stub('systemctl', `case "$1" in show) [ -n "$4" ] && [ "$4" = "${units}" ] && echo LoadState=loaded || echo LoadState=not-found ;; cat) exit 1 ;; --no-ask-password) ${allowed ? 'echo "unit $3"' : 'exit 1'} ;; esac`);
    return spawnSync('sh', ['-c', restart.replace(/\/opt\/splunk(forwarder)?\/etc\/splunk-launch\.conf/, conf).replace(/\/opt\/splunk(forwarder)?\/bin/, root)], { encoding: 'utf8', env: { ...process.env, PATH: `${root}:${process.env.PATH}` } }).stdout.trim();
  };
  assert.equal(run('# SPLUNK_SERVER_NAME=Old\nSPLUNK_SERVER_NAME=Splunkd\n', 'Splunkd'), 'unit Splunkd');
  assert.equal(run('SPLUNK_SERVER_NAME=edge-hf\n', 'edge-hf'), 'unit edge-hf');
  assert.equal(run('SPLUNK_SERVER_NAME=Splunkd\n', ''), 'splunk restart');
  assert.equal(run('SPLUNK_HOME=/opt/splunk\n', 'Splunkd'), 'splunk restart');
  assert.equal(run('SPLUNK_SERVER_NAME=SplunkForwarder\n', 'SplunkForwarder', RESTART_UF), 'unit SplunkForwarder');
  assert.equal(
    run('SPLUNK_SERVER_NAME=Splunkd\n', 'Splunkd', RESTART_HF, false),
    'This host did not let splunk restart the systemd unit Splunkd. Run this line as root, then go on: systemctl restart Splunkd',
  );
  assert.equal(run('SPLUNK_SERVER_NAME=SplunkForwarder\n', '', RESTART_UF), 'splunk restart');
  rmSync(root, { recursive: true, force: true });
});

test('heavy forwarder: the search example for alerts returns the raw and the compact events', () => {
  const lines = splunkUfRecipe({ ...HF, compactIndex: 'shop', sourcetype: 'shop:app' }).install.at(-1)!.commandGroups!.at(-1)!.commands;
  assert.ok(lines.includes('#    index=shop `tx` sourcetype=shop:app "connection refused" | stats count by host'));
  assert.ok(lines.includes('#    (index=shop sourcetype::shop:app)'));
  // The app refuses a search that names the original sourcetype before `tx`.
  for (const l of lines) assert.doesNotMatch(l, /[ (]sourcetype=\S+.*`tx`/);
});

test('heavy forwarder: the notes and the route step give the search form of the last block', () => {
  const { install, notes } = splunkUfRecipe({ ...HF, sourcetype: 'shop:app' });
  assert.ok(install.at(-1)!.rationale.includes('need the `tx` macro before `sourcetype=shop:app`, as the last block shows.'));
  assert.ok(notes.some((n) => n.includes('With `sourcetype=shop:app` after `tx`, it returns them, and also the raw events once the macro is set')));
  assert.ok(notes.some((n) => n.startsWith('With `tenx_sourcetype=shop:app` before `tx`, a search returns the compact events only.')));
  const all = JSON.stringify([install, notes]);
  assert.equal(all.split('tenx-raw-events').length - 1, 1);
});

test('both plans: the files of the add-on are deleted only after Splunk has restarted without it, and with no event left', () => {
  for (const o of [HF, { placement: 'per-host' }] as const) {
    const root = mkdtempSync(join(tmpdir(), 'tenx-delete-'));
    const hf = o.placement === 'heavy-forwarder';
    const home = hf ? '/opt/splunk' : '/opt/splunkforwarder';
    const line = commands(splunkUfRecipe(o).teardown).find((c) => c.startsWith('off='))!.replaceAll('/tmp/tenx', join(root, 'work')).replaceAll(`${home}/`, `${root}/`);
    const [app, off, pid, script] = ['etc/apps/TA-tenx-pipe', 'etc/apps/TA-tenx-pipe/local/app.conf', 'var/run/splunk/splunkd.pid', 'etc/apps/tenx_route/bin/rfs.sh'].map((p) => join(root, p));
    for (const p of [off, pid, script]) mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(pid, '1');
    // splunkd has run for `up` seconds, and the add-on was turned off 60 seconds ago.
    writeFileSync(join(root, 'stat'), `#!/bin/sh\n[ -e ${off} ] && echo $(($(date +%s) - 60))\n`, { mode: 0o755 });
    const run = (engine: boolean, up: number) => {
      writeFileSync(join(root, 'ps'), `#!/bin/sh\necho "   ${up}"\n`, { mode: 0o755 });
      writeFileSync(join(root, 'pgrep'), `#!/bin/sh\nexit ${engine ? 0 : 1}\n`, { mode: 0o755 });
      return spawnSync('bash', ['-c', line], { encoding: 'utf8', env: { ...process.env, PATH: `${root}:${process.env.PATH}` } }).stdout;
    };
    const running = /^Nothing deleted: Splunk still runs the add-on\./;
    writeFileSync(script, 'echo /event/file');
    assert.match(run(false, 5), running);
    writeFileSync(off, '[install]\nstate = disabled\n');
    assert.match(run(false, 300), running);
    assert.match(run(true, 5), running);
    if (hf) assert.match(run(false, 5), /^Nothing deleted: these events are not in Splunk yet\. .*\n\/event\/file\n$/);
    assert.equal(existsSync(off), true);
    writeFileSync(script, '');
    assert.equal(run(false, 5), 'nothing left\n');
    assert.equal(existsSync(app), false);
    assert.equal(run(false, 300), 'nothing left\n');
    rmSync(root, { recursive: true, force: true });
  }
});

test('every plan creates the folder of each file it writes, or says to create it', () => {
  for (const splunkDeployment of [undefined, 'standalone', 'indexer-cluster'] as const) {
    for (const o of [HF, { placement: 'per-host' }, { placement: 'per-host', route: 'file-relay' }] as const) {
      let made = '';
      for (const s of splunkUfRecipe({ ...o, splunkDeployment }).install) {
        if (!/ is new, so create it /.test(s.rationale)) {
          for (const f of s.files ?? []) {
            const dir = f.path.replace(/\/[^/]*$/, '');
            assert.ok(made.split(/[\s;]+/).includes(dir), `${s.title}: ${dir}`);
          }
        }
        made += commands([s]).join('\n').replace(/\\\n/g, ' ').split('\n').filter((l) => /mkdir -p/.test(l) && !l.startsWith('#')).join(' ') + ' ';
      }
    }
  }
});
