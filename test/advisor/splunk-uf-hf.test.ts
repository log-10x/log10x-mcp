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

import { splunkUfRecipe } from '../../src/lib/advisor/splunk-uf.js';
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

/** The output of a probe's commands run with /opt/tenx moved to `root`. */
function runProbe(p: VerifyProbe, root: string): string {
  return p.commands
    .map((c) => {
      try {
        return execFileSync('sh', ['-c', c.replaceAll('/opt/tenx/', `${root}/`)], { encoding: 'utf8' });
      } catch (e) {
        return String((e as { stdout?: string }).stdout ?? '');
      }
    })
    .join('');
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
  const [first, second] = step.commandGroups!;
  assert.deepEqual(step.commandGroups!.map((g) => g.label), ['Get the package, on the heavy forwarder or another machine with Splunk', 'Install the package on the heavy forwarder']);
  assert.match(first.commands[0], /^# .*this host needs it beside the app on the search head\.$/);
  assert.match(first.commands[1], /as the user Splunk runs as/);
  const build = { commands: first.commands.filter((c) => !c.startsWith('#') && c !== 'mkdir -p /tmp/tenx-app') };
  assert.ok(first.commands.indexOf('mkdir -p /tmp/tenx-app') < first.commands.indexOf(build.commands[0]));
  const install = second;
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
  for (const p of splunk) for (const c of p.commands) assert.match(c, /sourcetype=tenx_encoded/, p.name);
  const indexed = probe(probes, (p) => p.name === 'compact events', 'indexed count');
  assert.doesNotMatch('count\n-----\n    0\n', new RegExp(indexed.expectOutput!));
  assert.match('count\n-----\n   10\n', new RegExp(indexed.expectOutput!));
  for (const p of splunk) {
    const c = p.commands.join(' ');
    assert.ok(c.includes('index=wineventlog (sourcetype=tenx_encoded OR tenx_sourcetype::*) _index_earliest=-24h'), p.name);
  }
  assert.match(indexed.question, /indexed in the last 24 hours/);
  assert.match(indexed.question, /re-install within 24 hours of a removal/);
  assert.doesNotMatch(indexed.question, /equals/);
});

test('heavy forwarder: the compact folder probes fail on empty folders and pass once lines arrive', () => {
  const probes = splunkUfRecipe(HF).verify;
  const events = probe(probes, (p) => p.commands.some((c) => c.includes('/opt/tenx/compact/events/win')), 'compact events');
  const templates = probe(probes, (p) => p.commands.some((c) => c.includes('/opt/tenx/compact/templates')), 'template records');
  const root = mkdtempSync(join(tmpdir(), 'tenx-hf-'));
  mkdirSync(join(root, 'compact/events/win'), { recursive: true });
  mkdirSync(join(root, 'compact/templates'), { recursive: true });
  for (const p of [events, templates]) assert.doesNotMatch(runProbe(p, root), new RegExp(p.expectOutput!), `${p.name} on an empty folder`);
  writeFileSync(join(root, 'compact/events/win/a.ndjson'), '{"event":"~(Ab3dE5fG7h 1"}\n{"event":"~(Ab3dE5fG7h 2"}\n');
  writeFileSync(join(root, 'compact/templates/templates.ndjson'), '{"templateHash":"Ab3dE5fG7h","template":"x"}\n');
  for (const p of [events, templates]) assert.match(runProbe(p, root), new RegExp(p.expectOutput!), `${p.name} with lines`);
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

test('heavy forwarder: step 3 creates the file destination folder for the user Splunk runs as, before Docker mounts it', () => {
  const cmds = commands(splunkUfRecipe(HF).install);
  const mkdir = cmds.findIndex((c) => c.startsWith('mkdir') && c.split(/\s+/).includes('/opt/tenx/rfs'));
  const chown = cmds.findIndex((c) => c.startsWith('chown') && c.trim().endsWith(' /opt/tenx/rfs'));
  const mount = cmds.findIndex((c) => c.includes('-v /opt/tenx/rfs:'));
  assert.ok(mkdir >= 0, 'mkdir');
  assert.ok(chown > mkdir, 'chown after mkdir');
  assert.ok(mount > chown, 'mounted after chown');
  assert.match(cmds[chown], /\/opt\/splunk/);
});

test('heavy forwarder: the teardown removes every path the plan creates, after the route is off and the folder is read', () => {
  const parts = splunkUfRecipe(HF);
  const created = new Set<string>();
  for (const s of parts.install) {
    for (const f of s.files ?? []) if (f.path.startsWith('/opt/tenx/')) created.add(f.path.split('/').slice(0, 4).join('/'));
    for (const c of s.commands.filter((l) => !l.startsWith('#'))) for (const w of c.split(/[\s;]+/)) if (w.startsWith('/opt/tenx/') && !w.includes(':')) created.add(w.split('/').slice(0, 4).join('/'));
  }
  created.add('/opt/tenx/rfs');
  created.add('/opt/tenx/compact-finished.txt');
  const td = commands(parts.teardown);
  const removed = td.filter((c) => c.startsWith('rm ')).flatMap((c) => c.split(/\s+/));
  for (const p of created) assert.ok(removed.includes(p), p);
  assert.ok(td.some((c) => c === 'rmdir /opt/tenx'), 'rmdir /opt/tenx');
  const removeApp = td.findIndex((c) => c.startsWith('rm ') && c.split(/\s+/).includes('/opt/splunk/etc/apps/tenx-for-splunk'));
  const lastRestart = td.map((c) => c.endsWith('/opt/splunk/bin/splunk restart')).lastIndexOf(true);
  assert.ok(removeApp >= 0 && removeApp < lastRestart, 'the _indexers app goes before the last restart');
  const routeOff = td.findIndex((c) => c.includes('tenx_route/local/props.conf'));
  const drained = td.findIndex((c) => c.includes('compact-clean.sh') && c.includes('MINUTES=0'));
  const rmCompact = td.findIndex((c) => c.startsWith('rm ') && c.split(/\s+/).includes('/opt/tenx/compact'));
  assert.ok(routeOff >= 0 && drained > routeOff && rmCompact > drained, `${routeOff} ${drained} ${rmCompact}`);
});

test('heavy forwarder: the notes state the WRITE_META limit, and neither placement claims index-time fields', () => {
  const hf = splunkUfRecipe(HF);
  assert.ok(hf.notes.some((n) => /WRITE_META/.test(n)));
  for (const placement of ['per-host', 'heavy-forwarder'] as const) {
    for (const n of splunkUfRecipe({ placement }).notes) assert.doesNotMatch(n, /index-time fields/, placement);
  }
});

test('heavy forwarder: the hosts line names the Splunk versions and the add-ons with their inputs off', () => {
  const hosts = splunkUfRecipe(HF).hosts;
  assert.match(hosts, /9\.4 through 10\.6/);
  assert.match(hosts, /inputs disabled/);
});

test('heavy forwarder: a sourcetype with a colon is matched with a wildcard in the partition folder', () => {
  const parts = splunkUfRecipe({ ...HF, sourcetype: 'aws:cloudtrail' });
  const md = parts.install.flatMap((s) => (s.files ?? []).map((f) => f.contents)).join('\n');
  assert.match(md, /Path {15}\/opt\/tenx\/rfs\/\*\/\*\/\*\/sourcetype=aws\*cloudtrail\/\*\.ndjson/);
  const find = probe(parts.verify, (p) => p.name === 'file destination', 'file destination');
  assert.match(find.commands.join(' '), /-path '\*\/sourcetype=aws\*cloudtrail\/\*'/);
});

test('heavy forwarder: the teardown waits stop their block on a timeout and name what holds them', () => {
  const step = splunkUfRecipe(HF).teardown[1];
  const run = step.commands.filter((c) => !c.startsWith('#'));
  assert.equal(run.length, 1);
  const [quiet, drain] = run[0].split(/\s*\\\n\s*&& /);
  assert.ok(quiet && drain, run[0]);
  assert.match(quiet, /find \/opt\/tenx\/fluent-bit-state -name "\*\.flb"/);
  assert.match(quiet, /docker ps -q --filter name=\^tenx-receiver-win\$ --filter status=running/);
  const then = (w: string) => /then (.*?); exit 1; fi/.exec(w)![1];
  assert.match(then(quiet), /find \/opt\/tenx\/rfs \/opt\/tenx\/compact -type f -mmin -2/);
  assert.match(then(drain), /find \/opt\/tenx\/compact -type f/);
  for (const w of [quiet, drain]) assert.match(w, /^sh -c '/);
  assert.match(step.rationale, /splunk-auth/);
});

/** Runs a printed command that asks for the admin password against a stand-in curl, which logs its arguments and its standard input. */
function runAsked(command: string, answer: string, refuse: string) {
  const root = mkdtempSync(join(tmpdir(), 'tenx-auth-'));
  const file = join(root, 'splunk-auth');
  writeFileSync(
    join(root, 'curl'),
    `#!/bin/bash\necho "$*" >> ${root}/argv\nenv >> ${root}/env\ncase "$*" in *"-K -"*) { echo "## $*"; cat; } >> ${root}/stdin;; esac\nR='${refuse}'; [[ "$*" =~ $R ]] && exit 22\nexit 0\n`,
    { mode: 0o755 },
  );
  const line = command.replace(' -o root', '').replaceAll('/opt/tenx/splunk-auth', file);
  const r = spawnSync('bash', ['-c', line], { input: `${answer}\n`, encoding: 'utf8', env: { ...process.env, P: 'left over', N: 'left over', D: 'left over', PATH: `${root}:${process.env.PATH}` } });
  const read = (f: string) => (existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8') : '');
  const out = { stdout: r.stdout, all: r.stdout + r.stderr, argv: read('argv'), env: read('env'), stdin: read('stdin'), stored: existsSync(file) ? readFileSync(file, 'utf8') : null, mode: existsSync(file) ? statSync(file).mode & 0o777 : 0 };
  rmSync(root, { recursive: true, force: true });
  return out;
}

test('heavy forwarder: the admin password creates a user for the clean-up job, and only that user\'s login is stored', () => {
  const parts = splunkUfRecipe(HF);
  const cmds = parts.install.at(-1)!.commands;
  assert.match(cmds[0], /^# The clean-up job deletes a compact file only after Splunk reports it as read/);
  const login = cmds.at(-1)!;
  assert.match(login, /read -rs /);
  const admin = 'pa"s\\s %d$x';
  const ok = runAsked(login, admin, '^$');
  const password = /^user = "tenx_cleanup:([A-Za-z0-9-]{20,})"\n$/.exec(ok.stored ?? '')?.[1];
  assert.ok(password, ok.all);
  assert.equal(ok.mode, 0o600);
  assert.match(ok.stdout, /Splunk accepts the login of tenx_cleanup; it is stored\./);
  assert.ok(ok.stdin.includes('user = "admin:pa\\"s\\\\s %d$x"\n'));
  assert.ok(ok.stdin.includes(`data = "password=${password}"`));
  assert.ok(!ok.stdin.includes('left over'));
  for (const secret of [admin, password]) assert.ok(!ok.argv.includes(secret) && !ok.env.includes(secret) && !ok.all.includes(secret));
  assert.match(ok.argv, /-d capabilities=list_inputs \S+\/authorization\/roles\/tenx_cleanup\n/);

  const badAdmin = runAsked(login, 'wrong', 'current-context');
  assert.equal(badAdmin.stored, null);
  assert.match(badAdmin.stdout, /Nothing was changed/);
  assert.equal(badAdmin.argv.trim().split('\n').length, 1);

  for (const refuse of ['roles=tenx_cleanup', 'inputstatus']) {
    const r = runAsked(login, admin, refuse);
    assert.equal(r.stored, null, refuse);
    assert.match(r.stdout, /No login was stored/);
    assert.match(r.argv, /-X DELETE \S+users\/tenx_cleanup\n.*-X DELETE \S+roles\/tenx_cleanup\n$/);
  }
  assert.match(login, /install -m 600 -o root \/dev\/null \/opt\/tenx\/splunk-auth && printf/);
});

test('heavy forwarder: the removal deletes the user and the role, and the leftovers check names the login file', () => {
  const [host, user, { commands: last }] = splunkUfRecipe(HF).teardown.at(-1)!.commandGroups!;
  assert.match(host.commands.at(-1)!, /splunk restart$/, 'Splunk runs again before its user is removed');
  const remove = user.commands.at(-1)!;
  assert.match(remove, /read -rs /);
  const gone = runAsked(remove, 'pw', '-K - https.*tenx_cleanup$');
  assert.match(gone.stdout, /The user and the role tenx_cleanup are removed\./);
  assert.match(gone.argv, /-X DELETE \S+users\/tenx_cleanup\n.*-X DELETE \S+roles\/tenx_cleanup\n/);
  assert.match(runAsked(remove, 'pw', '^$').stdout, /still there/);
  assert.match(last.at(-2)!, /^# This prints "nothing left", .*\/opt\/tenx\/splunk-auth/);
  assert.match(last.at(-1)!, /find \/opt\/tenx$/);
});

test('heavy forwarder: a refused login stops the clean-up and the teardown wait, and no file is deleted', () => {
  const root = mkdtempSync(join(tmpdir(), 'tenx-clean-'));
  const script = splunkUfRecipe(HF).install.at(-1)!.files!.find((f) => f.path === '/opt/tenx/compact-clean.sh')!.contents;
  const events = join(root, 'compact/events/win');
  mkdirSync(events, { recursive: true });
  const read = join(events, 'read.ndjson');
  const batch = join(events, 'batch.ndjson');
  const open = join(events, 'open.ndjson');
  const unread = join(events, 'unread.ndjson');
  const grown = join(events, 'grown.ndjson');
  const grownBatch = join(events, 'grown-batch.ndjson');
  for (const f of [read, batch, open, unread, grown, grownBatch]) {
    writeFileSync(f, '~a\n');
    utimesSync(f, 1, 1);
  }
  writeFileSync(join(root, 'compact-clean.sh'), script.replaceAll('/opt/tenx', root));
  const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, MINUTES: '0' };
  const curl = (body: string) => writeFileSync(join(root, 'curl'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  curl('exit 22');
  const clean = spawnSync('sh', [join(root, 'compact-clean.sh')], { env, encoding: 'utf8' });
  assert.equal(clean.status, 1);
  assert.match(clean.stderr, /The clean-up deleted nothing: Splunk refused the login/);
  assert.ok(existsSync(read) && existsSync(unread));
  const wait = splunkUfRecipe(HF).teardown[1].commands.at(-1)!.split(/\s*\\\n\s*&& /)[1].replaceAll('/opt/tenx', root);
  assert.equal(spawnSync('bash', ['-c', wait], { env, encoding: 'utf8', timeout: 20000 }).status, 1);
  const at = (type: string, position: number) => ({ type, 'file position': position, 'file size': position, percent: 100 });
  const inputs = {
    [events]: { type: 'directory' },
    [join(events, 'gone.ndjson')]: at('finished reading', 3),
    [read]: at('finished reading', 3),
    [batch]: at('done reading (batch)', 3),
    [open]: at('open file', 3),
    [unread]: at('reading (batch)', 2),
    [grown]: at('finished reading', 2),
    [grownBatch]: at('done reading (batch)', 2),
  };
  curl(`cat <<'X'\n${JSON.stringify({ entry: [{ content: { inputs } }] })}\nX`);
  assert.equal(spawnSync('sh', [join(root, 'compact-clean.sh')], { env, encoding: 'utf8' }).status, 0);
  assert.deepEqual([read, batch, open, unread, grown, grownBatch].map((f) => existsSync(f)), [false, false, false, true, true, true]);
  rmSync(root, { recursive: true, force: true });
});

test('both plans: host restarts run as the owner of the Splunk files, and a login prompt ends its block', () => {
  const perHost = (['pipe', 'file-relay'] as const).flatMap((route) => [
    { placement: 'per-host', route } as const,
    { placement: 'per-host', route, sampleLog: true } as const,
  ]);
  for (const o of [HF, ...perHost]) {
    const parts = splunkUfRecipe(o);
    const steps = [...parts.install, ...parts.teardown];
    for (const c of steps.flatMap((s) => s.commands)) {
      if (!/bin\/splunk restart/.test(c) || c.startsWith('#')) continue;
      // The commands of the add-on's plan all run as that user.
      if ('route' in o && o.route === 'pipe') assert.equal(c, '/opt/splunkforwarder/bin/splunk restart');
      else assert.match(c, /^sudo -H -u "\$\(stat -c %U \/opt\/splunk(forwarder)?\/var\)" /);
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
    const [name, intro] = placement === 'per-host' ? ['add-on', 'The Log10x add-on in the Universal Forwarder'] : ['Receiver', 'The Log10x Receiver, a container'];
    assert.equal(shown.indexOf(name), shown.indexOf(intro) + 'The Log10x '.length, placement);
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
    assert.match(md, /Standalone instance:\n\n```bash\n\/opt\/splunk\/bin\/splunk restart\n```/, splunk_uf.placement);
    assert.match(md, /Indexer cluster, on the cluster manager:\n\n```bash\n\/opt\/splunk\/bin\/splunk apply cluster-bundle --answer-yes\n```/, splunk_uf.placement);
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
