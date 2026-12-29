/**
 * The heavy-forwarder placement of the Splunk Universal Forwarder wizard: the
 * app version check, verify probes that pass only on delivered events, the
 * values the wizard asks before it writes the plan, the folders the plan
 * creates and the teardown that removes them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RESTART_HF, RESTART_UF, splunkUfRecipe } from '../../src/lib/advisor/splunk-uf.js';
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
  const all = step.rationale + JSON.stringify(step.commandGroups);
  for (const stale of ['main.tar.gz', 'splunk-app-main', 'main branch', 'curl']) assert.ok(!all.includes(stale), stale);
});

test('heavy forwarder: the one check counts compact events and states its pass', () => {
  const { verify } = splunkUfRecipe(HF);
  assert.deepEqual(verify.map((p) => p.name), ['compact events']);
  assert.ok(verify[0].commands[0].includes('index=wineventlog (sourcetype=tenx_encoded OR tenx_sourcetype::*) _index_earliest=-24h'));
  assert.doesNotMatch('count\n-----\n    0\n', new RegExp(verify[0].expectOutput!));
  assert.match('count\n-----\n   10\n', new RegExp(verify[0].expectOutput!));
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
  assert.match(String(same.markdown), /index=wineventlog \(sourcetype::tenx_encoded/);
  assert.ok(!String(same.markdown).includes('k8s_compact'));
});

test('heavy forwarder: the add-on is the archive the per-host plan installs, and no container, Java or stored login is needed', () => {
  const parts = splunkUfRecipe(HF);
  const archive = (cmds: string[]) => cmds.find((c) => c.startsWith('curl '));
  assert.equal(archive(commands(parts.install)), archive(commands(splunkUfRecipe({ placement: 'per-host' }).install)));
  assert.doesNotMatch(JSON.stringify(parts), /docker|fluent.?bit|\bjava\b|edge-10x|:8089|splunk-auth/i);
  assert.doesNotMatch(JSON.stringify(parts), /\bReceiver\b/);
});

test('heavy forwarder: the human writes two lines for a sourcetype and restarts Splunk once', () => {
  const { install } = splunkUfRecipe({ ...HF, sourcetype: 'aws:cloudtrail', fieldProfile: undefined });
  assert.deepEqual(install.map((s) => s.title), [
    'Prepare the indexers and the search head',
    'Install the Log10x add-on on the heavy forwarder',
    'Route the sourcetype to the Log10x add-on',
  ]);
  const profile = splunkUfRecipe(HF);
  assert.equal(profile.install[1].title, "Get and install the Log10x App's _indexers package");
  assert.equal(profile.install.length, install.length + 1);
  assert.doesNotMatch(JSON.stringify(splunkUfRecipe({ ...HF, fieldProfile: undefined })), /_indexers package/);
  const route = install.at(-1)!;
  assert.deepEqual(route.files, [
    { path: '/opt/splunk/etc/apps/TA-tenx-pipe/local/props.conf', language: 'ini', contents: '[aws:cloudtrail]\nTRANSFORMS-zzz_tenx = tenx_compact\n' },
  ]);
  assert.equal(route.commands.length, 1);
  assert.ok(route.commands[0].endsWith(`&& {\n${RESTART_HF}\n}`));
  const refused = spawnSync('sh', ['-c', route.commands[0].replaceAll('/opt/splunk/', join(tmpdir(), 'tenx-none/'))], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /^Not restarted: the add-on is not in \S+TA-tenx-pipe\. Run the step that installs it first\.\n$/);
  assert.equal(commands(install.slice(1)).filter((c) => c.includes(RESTART_HF)).length, 1);
});

test('heavy forwarder: the plan has no script to paste, guard, clean-up, monitoring or secret', () => {
  for (const splunkDeployment of [undefined, 'splunk-cloud'] as const) {
    const parts = splunkUfRecipe({ ...HF, splunkDeployment });
    const all = JSON.stringify(parts);
    assert.doesNotMatch(all, /rfs\.sh|guard|clean-up|tenx_rfs|tenx_route|file:\/\/|lookup|access_key|secret|\buntil \[|\bsleep\b|chown|\bmount\b/i);
    for (const f of [...parts.install, ...parts.teardown].flatMap((s) => s.files ?? [])) assert.match(f.path, /\.conf$/);
  }
});

test('heavy forwarder: the removal deletes the lines, restarts, and deletes the add-on only once its events are sent', () => {
  const td = commands(splunkUfRecipe(HF).teardown);
  assert.equal(td[0], `rm -f /opt/splunk/etc/apps/TA-tenx-pipe/local/props.conf && {\n${RESTART_HF}\n}`);
  const root = mkdtempSync(join(tmpdir(), 'tenx-remove-'));
  const [app, state, work] = ['etc/apps/TA-tenx-pipe', 'var/lib/splunk/modinputs/tenx_pipe', 'work'].map((p) => join(root, p));
  for (const d of [app, join(state, 'routed'), work]) mkdirSync(d, { recursive: true });
  const run = (engine: boolean) => {
    writeFileSync(join(root, 'pgrep'), `#!/bin/sh\nexit ${engine ? 0 : 1}\n`, { mode: 0o755 });
    return spawnSync('sh', ['-c', td[1].replaceAll('/tmp/tenx', work).replaceAll('/opt/splunk/', `${root}/`)], { encoding: 'utf8', env: { ...process.env, PATH: `${root}:${process.env.PATH}` } });
  };
  assert.match(run(true).stdout, /^Nothing deleted: the add-on still has events to send/);
  assert.equal(existsSync(app), true);
  rmSync(join(state, 'routed'), { recursive: true });
  assert.equal(run(true).status, 0);
  assert.deepEqual([app, state, work].map((p) => existsSync(p)), [false, false, true]);
  assert.equal(run(false).status, 0);
  assert.equal(existsSync(work), false);
  rmSync(root, { recursive: true, force: true });
});

test('heavy forwarder: the notes state what a stop does, the index-time rules, the port and the hosts with no plan', () => {
  const parts = splunkUfRecipe(HF);
  const text = parts.notes.join('\n');
  const delivery = "The same as Splunk's own S3 output: while the engine is down, Splunk keeps the events in its memory and sends them again. A restart of Splunk loses the events still in its memory: those that reached it in its last seconds, or all that wait while the engine is down.";
  assert.equal(JSON.stringify(parts).split(delivery).length - 1, 1);
  assert.match(text, /^The plan has been run on /);
  assert.match(text, /`SEDCMD` masks, `nullQueue` filters and index routing set for the sourcetype take effect before the engine gets the events\./);
  assert.match(text, /WRITE_META/);
  for (const part of ['gets the whole batch again', 'could take the port', 'many lines a second to `splunkd.log`']) assert.equal(text.split(part).length - 1, 1, part);
  assert.match(text, /127\.0\.0\.1:9710.* names the conflict\. Only then set `remote\.s3\.endpoint` .*TA-tenx-pipe\/local\/outputs\.conf/);
  assert.match(text, /write the `tx` macro after the index and time terms and before the search terms/);
  assert.match(text, /no plan for a heavy forwarder on Windows or on another processor/);
  for (const placement of ['per-host', 'heavy-forwarder'] as const) {
    for (const n of splunkUfRecipe({ placement }).notes) assert.doesNotMatch(n, /index-time fields/, placement);
  }
});

test('heavy forwarder: the hosts line names the platform, the Splunk version and the add-ons with their inputs off', () => {
  const hosts = splunkUfRecipe(HF).hosts;
  assert.match(hosts, /Linux x86_64 .* on Splunk 10\.4\.3 .* as a user other than root/);
  assert.match(hosts, /inputs disabled/);
});

test('heavy forwarder: the shown commands carry the index check and the offline download', () => {
  const shown = commands(splunkUfRecipe(HF).install).join('\n');
  assert.match(shown, /tstats count where index=\* sourcetype="XmlWinEventLog" by index/);
  assert.match(shown, /no outbound route, download the archive on another machine[^\n]*\n# The login that saves it lets the Splunk user read it: chmod a\+r \/tmp\/TA-tenx-pipe-[^\n]*\nsum=/);
});

test('heavy forwarder: the whole Log10x App is neither replaced by the install nor deleted by the removal', () => {
  const parts = splunkUfRecipe(HF);
  const group = parts.teardown[1].commandGroups!.at(-1)!;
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
    assert.deepEqual(run('echo curl', 'exit 0'), [0, placement === 'per-host' ? 'tar mkdir rm rm' : 'tar mkdir rm']);
    rmSync(bin, { recursive: true, force: true });
  }
});

test('add-on per host: the removal deletes the work folder of the engine only when no engine runs', () => {
  const root = mkdtempSync(join(tmpdir(), 'tenx-work-'));
  const work = join(root, 'tenx');
  const line = commands(splunkUfRecipe({ placement: 'per-host' }).teardown).find((c) => c.startsWith('off='))!.split('\n').find((l) => l.endsWith('rm -rf /tmp/tenx'))!;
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
    if (placement === 'per-host') assert.ok(parts.verify.some((p) => /^Does the `tx` search macro return the original events\? .+ The Log10x App's macro rebuilds the original events from the compact ones\./.test(p.question)), placement);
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
      for (const g of steps.flatMap((s) => s.commandGroups ?? [])) assert.doesNotMatch(g.label, /root/);
    }
  }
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

test('add-on per host: its files are deleted only after Splunk has restarted without it', () => {
  const root = mkdtempSync(join(tmpdir(), 'tenx-delete-'));
  const home = '/opt/splunkforwarder';
  const line = commands(splunkUfRecipe({ placement: 'per-host' }).teardown).find((c) => c.startsWith('off='))!.replaceAll('/tmp/tenx', join(root, 'work')).replaceAll(`${home}/`, `${root}/`);
  const [app, off, pid] = ['etc/apps/TA-tenx-pipe', 'etc/apps/TA-tenx-pipe/local/app.conf', 'var/run/splunk/splunkd.pid'].map((p) => join(root, p));
  for (const p of [off, pid]) mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(pid, '1');
  // splunkd has run for `up` seconds, and the add-on was turned off 60 seconds ago.
  writeFileSync(join(root, 'stat'), `#!/bin/sh\n[ -e ${off} ] && echo $(($(date +%s) - 60))\n`, { mode: 0o755 });
  const run = (engine: boolean, up: number) => {
    writeFileSync(join(root, 'ps'), `#!/bin/sh\necho "   ${up}"\n`, { mode: 0o755 });
    writeFileSync(join(root, 'pgrep'), `#!/bin/sh\nexit ${engine ? 0 : 1}\n`, { mode: 0o755 });
    return spawnSync('bash', ['-c', line], { encoding: 'utf8', env: { ...process.env, PATH: `${root}:${process.env.PATH}` } }).stdout;
  };
  const running = /^Nothing deleted: Splunk still runs the add-on\./;
  assert.match(run(false, 5), running);
  writeFileSync(off, '[install]\nstate = disabled\n');
  assert.match(run(false, 300), running);
  assert.match(run(true, 5), running);
  assert.equal(existsSync(off), true);
  assert.equal(run(false, 5), 'nothing left\n');
  assert.equal(existsSync(app), false);
  assert.equal(run(false, 300), 'nothing left\n');
  rmSync(root, { recursive: true, force: true });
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

test('add-on plans: no text names the Receiver, and the file relay names it', async () => {
  for (const splunk_uf of [{ placement: 'heavy-forwarder' }, { placement: 'per-host', log_path: '/srv/shop/shop.log' }]) {
    const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
    const out = await executeAdviseInstall({ forwarder: 'splunk-uf', splunk_uf: { host_os: 'linux', sourcetype: 'shop:app', compact_index: 'shop', ...splunk_uf } } as never, {} as never);
    assert.doesNotMatch(JSON.stringify(out), /\bReceiver\b/);
  }
  for (const splunkDeployment of [undefined, 'standalone', 'indexer-cluster', 'splunk-cloud'] as const) {
    for (const o of [HF, { placement: 'per-host' }, { placement: 'per-host', sampleLog: true }] as const) {
      assert.doesNotMatch(JSON.stringify(splunkUfRecipe({ ...o, splunkDeployment })), /\bReceiver\b/);
    }
  }
  const relay = splunkUfRecipe({ placement: 'per-host', route: 'file-relay', splunkDeployment: 'splunk-cloud' });
  assert.match(relay.install[0].commands.join('\n'), /The Log10x Receiver, which makes the events compact/);
});
