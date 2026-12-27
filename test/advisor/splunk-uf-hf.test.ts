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

/** Runs a step 2 command with /tmp/tenx-app moved to `root` and slim replaced by an echo. */
function runStep2(cmd: string, root: string): { status: number; out: string } {
  const c = cmd.replaceAll('/tmp/tenx-app', root).replace('/opt/splunk/bin/slim partition', 'echo SLIM').replace(/&& tar -xzf .*$/s, '');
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

test('heavy forwarder: step 2 makes the folder, then stops below version 1.4.8 before slim runs', () => {
  const step = splunkUfRecipe(HF).install[1];
  assert.deepEqual(step.commands, []);
  const [first, second, third] = step.commandGroups!;
  assert.deepEqual(step.commandGroups!.map((g) => g.label), [
    'Download the Log10x App package, on the heavy forwarder or another machine with Splunk, as root',
    'Get the _indexers package from it, on the same machine, as the user Splunk runs as',
    'Install the package on the heavy forwarder, as the user Splunk runs as',
  ]);
  assert.match(first.commands[0], /^# .*this host needs it beside the app on the search head\.$/);
  assert.deepEqual(first.commands.filter((c) => !c.startsWith('#')), ['mkdir -p /tmp/tenx-app', 'chown "$(stat -c %U:%G /opt/splunk/var)" /tmp/tenx-app /tmp/tenx-app/tenx-for-splunk.tgz']);
  const build = { commands: second.commands.filter((c) => !c.startsWith('#')) };
  const install = third;
  assert.ok(step.rationale.indexOf('mkdir') < step.rationale.indexOf('save it as `/tmp/tenx-app/tenx-for-splunk.tgz`'));
  assert.equal(build.commands.length, 1);
  assert.match(build.commands[0], /slim partition \/tmp\/tenx-app\/tenx-for-splunk\.tgz -o \/tmp\/tenx-app\/out/);
  for (const [version, passes] of [['1.4.7', false], ['1.3.9', false], ['0.9.9', false], ['1.4.8', true], ['1.10.0', true], ['2.0.0', true]] as const) {
    const root = mkdtempSync(join(tmpdir(), 'tenx-app-'));
    appPackage(root, version);
    const r = runStep2(build.commands[0], root);
    assert.equal(r.status === 0, passes, `${version}: ${r.out}`);
    assert.equal(r.out.includes('SLIM'), passes, `${version}: ${r.out}`);
    assert.ok(r.out.includes(version), `${version}: ${r.out}`);
    if (!passes) assert.ok(r.out.includes('1.4.8 or later'), r.out);
  }
  assert.match(install.commands.join('\n'), /splunk install app \/tmp\/tenx-app\/out\/tenx-for-splunk-\*-_indexers\/tenx-for-splunk-\*-_indexers\.tar\.gz -update 1/);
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

test('heavy forwarder: the event folder belongs to the user Splunk runs as, and one restart starts the route and the add-on', () => {
  const { install } = splunkUfRecipe(HF);
  const cmds = commands(install.slice(2)).filter((c) => !c.startsWith('#'));
  const mkdir = cmds.indexOf('mkdir -p /opt/tenx/rfs');
  assert.ok(mkdir >= 0);
  assert.equal(cmds[mkdir + 1], 'chmod 755 /opt/tenx && chown "$(stat -c %U:%G /opt/splunk/var)" /opt/tenx/rfs');
  assert.equal(cmds.filter((c) => c === RESTART_HF).length, 1);
  const route = install.find((s) => s.title === 'Route the sourcetype to the Log10x add-on')!;
  assert.deepEqual(route.files!.map((f) => f.path.split('/').slice(-3).join('/')), [
    'tenx_route/local/outputs.conf', 'tenx_route/local/props.conf', 'tenx_route/local/transforms.conf', 'tenx_route/local/limits.conf', 'TA-tenx-pipe/local/inputs.conf',
  ]);
  assert.equal(route.commandGroups![0].commands.at(-1), RESTART_HF);
});

test('heavy forwarder: the teardown takes the route off, waits, and removes every path the plan creates', () => {
  const parts = splunkUfRecipe(HF);
  const td = commands(parts.teardown).filter((c) => !c.startsWith('#'));
  assert.equal(td[0], 'rm /opt/splunk/etc/apps/tenx_route/local/props.conf');
  assert.equal(td[1], RESTART_HF);
  assert.match(td[2], /unread; unsent/);
  const removed = td.slice(3).filter((c) => c.startsWith('rm ')).flatMap((c) => c.split(/\s+/));
  const files = parts.install.slice(2).flatMap((s) => s.files ?? []).map((f) => f.path.replace(/\/local\/.*$/, ''));
  for (const p of [...files, '/opt/tenx/rfs', '/opt/splunk/var/lib/splunk/modinputs/tenx_pipe']) assert.ok(removed.includes(p), p);
  const restart = td.lastIndexOf(RESTART_HF);
  assert.ok(td.findIndex((c) => c.includes(' /opt/splunk/etc/apps/TA-tenx-pipe')) < restart);
  assert.ok(restart < td.findIndex((c) => c.startsWith('rm ') && c.includes('modinputs/tenx_pipe')), 'the add-on creates its folder again until the restart');
  assert.match(td.at(-2)!, /echo "nothing left"$/);
});

test('heavy forwarder: the notes state the index-time rules, the condition, the disk and the hosts with no plan', () => {
  const { notes, install } = splunkUfRecipe(HF);
  const text = notes.join('\n');
  assert.match(text, /`SEDCMD` masks, `nullQueue` filters and index routing set for the sourcetype take effect before the events are written to the files\./);
  assert.match(text, /WRITE_META/);
  assert.match(text, /Name every index the events can be routed to in the route's condition\. Events in an index it does not name go to the indexers raw\./);
  assert.match(text, /file destination .* guard turns the route off when the disk of the event files .* until `rfs\.sh on` is run\. Where the guard does not run, or .* Splunk loses events and may not report it/);
  assert.match(text, /no plan for a heavy forwarder on Windows or on another processor/);
  assert.match(commands(install).join('\n'), /\(index=="wineventlog" OR index=="<other index>"\)/);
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
  /** End each file with a newline. */
  line?: boolean;
}

/** Runs the wait of the removal on such a state, with stand-ins for GNU find and stat. */
function runWait(o: WaitState) {
  const root = mkdtempSync(join(tmpdir(), 'tenx-wait-'));
  const [rfs, state, bin] = ['rfs', 'state/files', 'bin'].map((d) => join(root, d));
  for (const d of [rfs, join(state, 'spool'), bin]) mkdirSync(d, { recursive: true });
  const script = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  script('find', `[[ "$*" == *'-mmin -'* ]] && exit 0\nfor f in ${rfs}/*.ndjson; do echo $(wc -c < "$f") "$f"; done`);
  script('stat', '[ -e "$3" ] && echo $(wc -c < "$3")');
  script('sleep', '[ "$1" = 30 ]');
  for (const [name, size] of Object.entries(o.files)) writeFileSync(join(rfs, name), size && (o.line ?? !o.clean) ? 'x'.repeat(size - 1) + '\n' : 'x'.repeat(size));
  for (const [name, size] of Object.entries(o.spool)) writeFileSync(join(state, 'spool', name), 'x'.repeat(size));
  writeFileSync(join(state, 'spool/sent'), `0 1 0 .\n${o.sent}\n`);
  writeFileSync(join(state, 'positions'), ['tenx-positions 1', ...Object.entries(o.read).map(([name, n]) => `69:1 ${n} aa bb ${rfs}/${name}`), ''].join('\n'));
  const here = (text: string) => text
    .replaceAll('/opt/splunk/var/lib/splunk/modinputs/tenx_pipe/files', state)
    .replaceAll('/opt/tenx/rfs', rfs);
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
  assert.match(shown, /no outbound route, download the archive on another machine[^\n]*\ncurl /);
  assert.match(shown, /The macro tells the Log10x App where the compact events are/);
  for (const cmds of [commands(parts.install.slice(2)), commands(parts.teardown)]) {
    cmds.forEach((c, i) => { if (c === RESTART_HF) assert.match(cmds[i - 1], /Every source that passes .* pauses/); });
  }
  assert.match(parts.teardown[1].commands.slice(0, 2).join('\n'), /only after it prints:\n#    The add-on has read every file and sent every event\.$/);
});

test('heavy forwarder: the whole Log10x App is neither replaced by the install nor deleted by the removal', () => {
  const parts = splunkUfRecipe(HF);
  const group = parts.teardown[2].commandGroups!.at(-1)!;
  assert.match(group.label, /^Optional, only where nobody searches on this instance and no other host sends compact events through it/);
  const remove = group.commands.at(-1)!;
  const install = parts.install[1].commandGroups![2].commands.at(-1)!;
  for (const c of commands(parts.teardown)) if (c.includes('tenx-for-splunk')) assert.equal(c, remove);
  for (const whole of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), 'tenx-hf-'));
    const app = join(root, 'tenx-for-splunk');
    mkdirSync(join(app, 'default'), { recursive: true });
    writeFileSync(join(app, 'default', whole ? 'macros.conf' : 'props.conf'), '');
    const run = (c: string) => execFileSync('sh', ['-c', c.replaceAll('/opt/splunk/etc/apps', root).replaceAll('/tmp/tenx-app', join(root, 'work')).replace('/opt/splunk/bin/splunk', 'echo INSTALL')], { encoding: 'utf8' });
    assert.equal(run(install).includes('INSTALL'), !whole);
    run(remove);
    assert.equal(existsSync(app), whole);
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
    const unpack = commands(splunkUfRecipe({ placement }).install).find((c) => c.includes('TA-tenx-pipe') && c.includes('tar -xzf'))!;
    assert.match(unpack, /^echo "[0-9a-f]{64}  \/tmp\/TA-tenx-pipe-\d+\.\d+\.\d+-linux-x86_64\.tar\.gz" \| sha256sum -c && tar /);
  }
});

test('heavy forwarder: the guard turns the route off below the floor, logs it, and stays off until it is turned on', () => {
  const root = mkdtempSync(join(tmpdir(), 'tenx-guard-'));
  const [rfs, bin, script, csv, log] = ['rfs', 'bin', 'rfs.sh', 'app/lookups/tenx_route.csv', 'tenx_route.log'].map((d) => join(root, d));
  for (const d of [rfs, bin]) mkdirSync(d);
  writeFileSync(script, heavyForwarderFiles(HF).script.contents
    .replaceAll('/opt/splunk/etc/apps/tenx_route', join(root, 'app')).replace('/opt/splunk/var/log/splunk/tenx_route.log', log).replace('files=/opt/tenx/rfs', `files=${rfs}`));
  writeFileSync(join(bin, 'sleep'), '#!/bin/sh\n', { mode: 0o755 });
  const run = (free: number, ...args: string[]) => {
    writeFileSync(join(bin, 'df'), `#!/bin/sh\necho Filesystem\necho disk 9999 1 ${free} 1% /x\n`, { mode: 0o755 });
    return spawnSync('sh', [script, ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  };
  const probeOut = new RegExp(probe(splunkUfRecipe(HF).verify, (p) => p.name === 'guard', 'guard').expectOutput!);
  assert.equal(run(2047, 'on').status, 1);
  assert.equal(existsSync(csv), false);
  assert.match(run(2048, 'on').stdout, probeOut);
  assert.equal(readFileSync(csv, 'utf8'), 'route,state\ntenx,on\n');
  run(2048, 'guard');
  assert.equal(run(2048, 'state').status, 0);
  const stamp = join(root, 'app/lookups/tenx_route.stamp');
  const stopped = () => {
    const r = run(2048, 'state');
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^The guard has not run for 3 minutes\. Check the cron job in \/etc\/cron\.d\/tenx-rfs\./);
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
  rmSync(root, { recursive: true, force: true });
});

test('heavy forwarder: the removal deletes the work folder of the engine only when no engine runs', () => {
  const root = mkdtempSync(join(tmpdir(), 'tenx-work-'));
  const work = join(root, 'tenx');
  const line = commands(splunkUfRecipe(HF).teardown).find((c) => c.endsWith('rm -rf /tmp/tenx'))!;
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

test('heavy forwarder: the switch is on and the guard runs before the route is written', () => {
  const { install } = splunkUfRecipe(HF);
  const guard = install.findIndex((s) => commands([s]).some((c) => c.endsWith('rfs.sh on')));
  assert.ok(guard > 0 && guard < install.findIndex((s) => s.files?.some((f) => f.path.endsWith('tenx_route/local/props.conf'))));
});

test('both plans: no text addresses the reader', () => {
  for (const o of [HF, { ...HF, splunkDeployment: 'splunk-cloud' }, { placement: 'per-host' }, { placement: 'per-host', sampleLog: true }] as const) {
    const text = JSON.stringify(splunkUfRecipe(o)).replaceAll('your:original:sourcetype', '').replaceAll('your_logs_index', '');
    assert.equal(text.match(/.{0,40}\byour?s?\b.{0,40}/i)?.[0], undefined);
  }
});

test('both plans: every restart takes the unit or runs as the owner of the Splunk files, and a login prompt ends its block', () => {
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
    assert.match(md, /Standalone instance:\n\n```bash\n(?:[^`]*\n)?[^\n`]*\/opt\/splunk\/bin\/splunk restart(?:; fi)?\n```/, splunk_uf.placement);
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

test('heavy forwarder: every block names the user that runs it', () => {
  for (const splunkDeployment of [undefined, 'standalone', 'indexer-cluster', 'splunk-cloud'] as const) {
    const { install, teardown } = splunkUfRecipe({ ...HF, splunkDeployment });
    for (const step of [...install, ...teardown]) {
      if (step.commandGroups === undefined && !step.commands.some((c) => c.includes('/opt/'))) continue;
      for (const g of (step.commandGroups ?? []).filter((g) => g.commands.some((c) => !c.startsWith('#')))) assert.match(g.label + g.commands.join('\n'), /as root$|as root\n?|as the user Splunk runs as/m, g.label);
      if (!step.commandGroups) assert.match(step.commands[0], /^# Run (it|this block) as root\./, step.title);
    }
  }
});

test('heavy forwarder: the alert block follows the restart that starts the route', () => {
  const route = splunkUfRecipe(HF).install.at(-1)!;
  assert.equal(route.commandGroups![0].commands.at(-1), RESTART_HF);
  assert.match(route.commandGroups![1].label, /^Alert on the guard and on the add-on/);
});

test('heavy forwarder: the user Splunk runs as can read what root writes under umask 077', () => {
  const { install } = splunkUfRecipe(HF);
  const folder = install.find((s) => s.title.startsWith('Install the Log10x add-on'))!.commandGroups![0].commands.filter((c) => !c.startsWith('#'));
  const guard = install.find((s) => s.title.startsWith('Set up the guard'))!.commandGroups![0].commands.filter((c) => !c.startsWith('#'));
  assert.match(guard[0], /^chown root: \/opt\/tenx\/rfs\.sh \/etc\/cron\.d\/tenx-rfs && chmod 644 \/opt\/tenx\/rfs\.sh \/etc\/cron\.d\/tenx-rfs$/);
  assert.match(guard[1], /rfs\.sh on$/);
  assert.equal(guard.length, 2);
  const root = mkdtempSync(join(tmpdir(), 'tenx-umask-'));
  const sh = (c: string) => execFileSync('sh', ['-c', `umask 077; ${c.replaceAll('/opt/tenx', join(root, 'tenx')).replaceAll('/etc/cron.d', root).replaceAll(/chown \S+(?: -c %U:%G \/opt\/splunk\/var\)")? [^&]*/g, 'true ')}`]);
  for (const c of folder) sh(c);
  sh('umask 077; touch /opt/tenx/rfs.sh /etc/cron.d/tenx-rfs');
  sh(guard[0]);
  const mode = (f: string) => (statSync(join(root, f)).mode & 0o777).toString(8);
  assert.deepEqual(['tenx', 'tenx/rfs.sh', 'tenx-rfs'].map(mode), ['755', '644', '644']);
  rmSync(root, { recursive: true, force: true });
});

test('both plans: every file root writes for Splunk is given to its user before Splunk reads it', () => {
  for (const splunkDeployment of ['standalone', 'indexer-cluster'] as const) {
    for (const step of [HF, { placement: 'per-host' } as const].flatMap((o) => splunkUfRecipe({ ...o, splunkDeployment }).install)) {
      for (const f of step.files ?? []) {
        if (!/^\/opt\/splunk(forwarder)?\/etc\//.test(f.path)) continue;
        const app = f.path.replace(/\/local\/.*$/, '');
        const cmds = commands([step]);
        const chown = cmds.findIndex((c) => c.includes('chown -R ') && c.includes(app));
        const use = cmds.findIndex((c, i) => i > chown && (c.includes(RESTART_HF) || c.includes(RESTART_UF) || c.includes('apply cluster-bundle')));
        assert.ok(chown >= 0 && use > chown, f.path);
      }
    }
  }
});

test('both plans: a restart takes the systemd unit splunk-launch.conf names when systemctl knows it, else splunk restart', () => {
  const root = mkdtempSync(join(tmpdir(), 'tenx-unit-'));
  const conf = join(root, 'splunk-launch.conf');
  const stub = (name: string, body: string) => writeFileSync(join(root, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('sudo', 'echo "sudo restart"');
  stub('stat', 'echo splunk');
  const run = (launch: string, units: string, restart = RESTART_HF) => {
    writeFileSync(conf, launch);
    stub('systemctl', `case "$1" in cat) [ -n "$2" ] && [ "$2" = "${units}" ] ;; restart) echo "unit $2" ;; esac`);
    return execFileSync('sh', ['-c', restart.replace(/\/opt\/splunk(forwarder)?\/etc\/splunk-launch\.conf/, conf)], { encoding: 'utf8', env: { ...process.env, PATH: `${root}:${process.env.PATH}` } }).trim();
  };
  assert.equal(run('# SPLUNK_SERVER_NAME=Old\nSPLUNK_SERVER_NAME=Splunkd\n', 'Splunkd'), 'unit Splunkd');
  assert.equal(run('SPLUNK_SERVER_NAME=edge-hf\n', 'edge-hf'), 'unit edge-hf');
  assert.equal(run('SPLUNK_SERVER_NAME=Splunkd\n', ''), 'sudo restart');
  assert.equal(run('SPLUNK_HOME=/opt/splunk\n', 'Splunkd'), 'sudo restart');
  assert.equal(run('SPLUNK_SERVER_NAME=SplunkForwarder\n', 'SplunkForwarder', RESTART_UF), 'unit SplunkForwarder');
  assert.equal(run('SPLUNK_SERVER_NAME=SplunkForwarder\n', '', RESTART_UF), 'sudo restart');
  rmSync(root, { recursive: true, force: true });
});

test('heavy forwarder: the search example for alerts returns the raw and the compact events', () => {
  const lines = splunkUfRecipe({ ...HF, compactIndex: 'shop', sourcetype: 'shop:app' }).install.at(-1)!.commandGroups!.at(-1)!.commands;
  assert.ok(lines.includes('#    index=shop `tx` sourcetype=shop:app "connection refused" | stats count by host'));
  assert.ok(lines.includes('#    (index=shop sourcetype::shop:app)'));
  // The app refuses a search that names the original sourcetype before `tx`.
  for (const l of lines) assert.doesNotMatch(l, /[ (]sourcetype=\S+.*`tx`/);
});
