/** The per-host routes: the pipe add-on, the file relay beside it, and the choice between them. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';

import { splunkResultProbe } from '../../src/lib/advisor/splunk-hec-plan.js';
import * as splunkUf from '../../src/lib/advisor/splunk-uf.js';
import type { PlanStep } from '../../src/lib/advisor/types.js';
import { manifestEngineVersion } from '../../src/lib/fleet-default-install.js';
import { EDGE_MANIFEST_IMAGE } from '../../src/lib/runtime-image.js';

const LOG = '/var/log/shop/shop.log';
const OWN = { placement: 'per-host', logPath: LOG, compactIndex: 'shop_compact', sourcetype: 'shop:app' } as const;
const SAMPLE = { placement: 'per-host', compactIndex: 'lab_compact', sampleLog: true } as const;
const plan = (opts: splunkUf.SplunkUfPlanOptions): splunkUf.SplunkUfPlanParts => splunkUf.splunkUfPlanParts(opts)!;
const titles = (steps: PlanStep[]): string[] => steps.map((s) => s.title);
const step = (steps: PlanStep[], title: string): PlanStep => steps.find((s) => s.title === title)!;
const commands = (steps: PlanStep[]): string[] => steps.flatMap((s) => s.commands);

// Blocks of modules pipelines/run/modules/input/forwarder/splunkUF/doc.md, verbatim.
const DOC_CURL = 'https://github.com/log-10x/pipeline-releases/releases/download/<version>/TA-tenx-pipe-<version>-linux-x86_64.tar.gz';
const { RESTART_UF } = splunkUf;
const DOC_INPUTS = `[tenx_pipe://templates]
disabled = 0

[tenx_pipe://app]
path = /var/log/app/*.log
index = app_compact
_meta = tenx_sourcetype::<original sourcetype>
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
  assert.match(splunkUf.SPLUNK_UF_ROUTE_CHOICES[0].description, /Linux x86_64 host/);
  assert.match(splunkUf.SPLUNK_UF_ROUTE_CHOICES[1].description, /another Linux host with Docker/);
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
  [OWN, { hosts: '2b8c5fe53cb25648', notes: '541549be6c336da1', install: 'ceb4ea608df44f58', verify: '168a17395f052f11', teardown: 'c57e631f49c0b02b' }],
  [SAMPLE, { hosts: '2b8c5fe53cb25648', notes: '3ba15ba0590e5ba8', install: '2c8680acb6d1546d', verify: 'b7ef3f1b6a2769d5', teardown: '4f7131adbb45b553' }],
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

test('pipe: Splunk is prepared as on the file relay, with an opening that names the add-on', () => {
  for (const opts of [OWN, SAMPLE]) {
    const pipe = step(plan(opts).install, 'Prepare Splunk');
    assert.ok(pipe.files?.some((f) => f.path.endsWith('indexes.conf')));
    const relay = step(plan({ ...opts, route: 'file-relay' }).install, 'Prepare Splunk');
    assert.deepEqual({ ...pipe, commands: [] }, { ...relay, commands: [] });
    assert.match(pipe.commands[0], /^# The Log10x add-on in the Universal Forwarder turns each event into a compact event/);
    assert.ok(pipe.commands.every((c) => c.startsWith('#')));
  }
});

test('pipe: the host needs no container, second forwarder or Java', () => {
  for (const base of [OWN, SAMPLE]) {
    for (const splunkDeployment of [undefined, 'standalone', 'indexer-cluster', 'splunk-cloud'] as const) {
      const parts = plan({ ...base, splunkDeployment });
      const text = JSON.stringify([parts.install, parts.verify, parts.teardown, parts.hosts]);
      assert.doesNotMatch(text, /docker|fluent.?bit|java\b|edge-10x/i);
      assert.match(parts.hosts, /^Linux hosts on x86_64 .* as a user other than root$/);
      for (const part of ['x86_64', '`file-relay`', splunkUf.SPLUNK_UF_FILE_RELAY_DOC_URL]) assert.ok(parts.notes[1].includes(part), part);
    }
  }
});

test('only the heavy forwarder plan states what a stop of its route does', () => {
  for (const opts of [OWN, SAMPLE, { ...OWN, route: 'file-relay' }, { placement: 'heavy-forwarder' }] as const) {
    const { notes } = plan(opts);
    assert.equal(notes.includes(splunkUf.HF_DELIVERY), 'placement' in opts && opts.placement === 'heavy-forwarder', JSON.stringify(opts));
  }
});

test('pipe: the sample log adds the download, drops the monitor switch and its check, and moves no other step', () => {
  const own = titles(plan(OWN).install);
  assert.deepEqual(own, [
    'Prepare Splunk',
    'Install the Log10x add-on on the Universal Forwarder',
    'Configure the Log10x add-on',
    'Switch the log to the Log10x add-on',
  ]);
  assert.deepEqual(titles(plan(SAMPLE).install), ['Download the sample log', ...own.slice(0, -1)]);
  assert.deepEqual(titles(plan({ ...OWN, fieldProfile: 'sysmon' }).install), own);
  assert.deepEqual(plan(SAMPLE).verify.map((v) => v.name), plan(OWN).verify.map((v) => v.name).filter((n) => !['raw monitor off', 'splunk-result'].includes(n)));
  const text = JSON.stringify(plan(SAMPLE));
  for (const part of ['path = /opt/splunkforwarder/var/tenx-lab/otel-sample.log', 'start = head', '_meta = tenx_sourcetype::_json', 'fields = kubernetes-json']) assert.ok(text.includes(part), part);
  assert.equal(commands(plan(SAMPLE).install).at(-1)!.endsWith(`&& {\n${RESTART_UF}\n}`), true);
  assert.ok(commands(plan(SAMPLE).teardown).some((c) => c.includes('else\n  rm -rf') && c.split(/[ ;]+/).includes('/opt/splunkforwarder/var/tenx-lab')));
  assert.doesNotMatch(text, / steps? \d/);
});

test('pipe: the stanzas are those of the docs, and a field profile adds its line', () => {
  const values = { logPath: '/var/log/app/app.log', compactIndex: 'app_compact', sourcetype: 'app:log' };
  const want = DOC_INPUTS.replace('*.log', 'app.log').replace('<original sourcetype>', 'app:log');
  const contents = (o: object) => splunkUf.pipeFiles({ ...values, ...o }).inputs.contents;
  const note = '# For another log, add a stanza to this file. Writing the file again removes the stanzas it has.\n';
  assert.equal(contents({}), note + want);
  assert.equal(contents({ fieldProfile: 'sysmon' }), `${note}${want}fields = sysmon\n`);
});

test("pipe: a log's stanza is a name the add-on takes, and never that of the template stanza", () => {
  assert.match(splunkUf.pipeFiles({ logPath: '/srv/a/templates.txt' }).inputs.contents, /\[tenx_pipe:\/\/templates\.txt\]/);
  assert.match(splunkUf.pipeFiles({ logPath: '/srv/a/.log' }).inputs.contents, /\[tenx_pipe:\/\/log\]/);
});

test('pipe: the add-on is the archive of the engine release the plans pin, and its local folder is made before the stanzas are written', () => {
  const { install } = plan(OWN);
  const add = step(install, 'Install the Log10x add-on on the Universal Forwarder').commands;
  const version = manifestEngineVersion()!;
  assert.ok(add.at(-1)!.includes(`curl -fL -o /tmp/TA-tenx-pipe-${version}-linux-x86_64.tar.gz ${DOC_CURL.replaceAll('<version>', version)}; }`), add.join('\n'));
  assert.match(add.at(-1)!, /\n  && echo "\$sum" \| sha256sum -c \\\n  && tar -xzf \S+ -C \/opt\/splunkforwarder\/etc\/apps \\\n  && mkdir -p \/opt\/splunkforwarder\/etc\/apps\/TA-tenx-pipe\/local \\\n/);
  assert.equal(install.indexOf(step(install, 'Configure the Log10x add-on')), install.indexOf(step(install, 'Install the Log10x add-on on the Universal Forwarder')) + 1);
});

test('pipe: the add-on starts with its own restart, before the restart that turns the monitor off', () => {
  const { install, teardown } = plan(OWN);
  const restarts = install.filter((s) => s.commands.some((c) => c.includes('splunkforwarder/bin/splunk restart')));
  assert.deepEqual(titles(restarts), ['Configure the Log10x add-on', 'Switch the log to the Log10x add-on']);
  assert.ok(restarts[0].commands.at(-1)!.endsWith(`&& {\n${RESTART_UF}\n}`));
  assert.match(restarts[0].rationale, /each line twice, raw and compact, so that no line is lost at the switch\./);
  const edit = step(install, 'Switch the log to the Log10x add-on');
  assert.match(edit.commands[2], /btool inputs list --debug/);
  assert.equal(edit.commands.at(-1), RESTART_UF);
  assert.equal(install.at(-1), edit);
  assert.match(edit.rationale, /^Turns off the forwarder's own monitor of `.*` once the add-on has saved its place in the log/);
  assert.match(edit.commands[4], /echo "The add-on runs\."/);
  assert.equal(edit.commands[3], '# Leave the monitor on until this prints "The add-on runs."');
  assert.match(edit.commands[4], /echo "The add-on does not run\. Where root restarts the forwarder, check first /);
  const undo = teardown[0].commands[0];
  assert.match(undo, /^# In the forwarder's own monitor of .* undo the change/);
  assert.ok(!undo.includes('\n'));
  assert.doesNotMatch(JSON.stringify(plan(SAMPLE).teardown), /undo the change/);
});

test('pipe: the blacklist takes the log and its rotated copies alone', () => {
  const pattern = step(plan(OWN).install, 'Switch the log to the Log10x add-on').commands.find((c) => c.startsWith('#    ^'))!.slice(5);
  const re = new RegExp(pattern);
  for (const f of [LOG, `${LOG}.1`, `${LOG}-20261221.gz`, '/var/log/shop/shop.1.log']) assert.match(f, re);
  for (const f of ['/var/log/shop/other.log', `${LOG}.db`, '/var/log/tenx/shop.log']) assert.doesNotMatch(f, re);
});

test('pipe: the engine check names the stanza it counts', () => {
  const check = plan(OWN).verify.find((v) => v.name === 'add-on')!;
  assert.ok(check.question.includes('The count is 1, for the stanza `[tenx_pipe://shop]`. Each further log stanza adds 1, and `[tenx_pipe://templates]` is not counted.'));
});

test('pipe: the raw count leaves out the compact events, which carry the same source', () => {
  const raw = plan(OWN).verify.find((v) => v.name === 'raw monitor off')!;
  assert.match(raw.commands[0], /index=\* NOT tenx_sourcetype=\* source="\/var\/log\/shop\/shop\.log"/);
});

test('pipe: the teardown turns the add-on off, restarts the forwarder, then deletes the add-on and its files', () => {
  for (const opts of [OWN, SAMPLE]) {
    const cmds = commands(plan(opts).teardown).filter((c) => !c.startsWith('#'));
    assert.deepEqual(cmds.slice(0, 2), ["printf '[install]\\nstate = disabled\\n' > /opt/splunkforwarder/etc/apps/TA-tenx-pipe/local/app.conf", RESTART_UF]);
    assert.ok(/^off=[^]* \|\| pgrep -f '\^\(\/bin\/sh \)\?\/opt\/splunkforwarder\/etc\/apps\/\[T\]A-tenx-pipe\/' [^]*\nelse\n  rm -rf \/opt\/splunkforwarder\/etc\/apps\/TA-tenx-pipe \/opt\/splunkforwarder\/var\/lib\/splunk\/modinputs\/tenx_pipe/.test(cmds[2]));
    assert.match(cmds[2], /\|\| echo "nothing left"\nfi$/);
    assert.equal(cmds.length, 3);
  }
});

test('hand edit: before and after are the commands around the comments that describe it', () => {
  for (const route of splunkUf.SPLUNK_UF_ROUTES) {
    const { install, teardown } = plan({ ...OWN, route });
    const edited = [...install, ...teardown].filter((s) => s.handEdit);
    assert.equal(edited.length, 2, route);
    const [stop, back] = edited;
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
    assert.ok(stop.handEdit!.before.some((c) => c.includes('btool inputs list')));
    assert.deepEqual(stop.handEdit!.after, [stop.commands.at(-1)]);
    const edit = "`disabled = 1` in the forwarder's own monitor stanza for `/var/log/shop/shop.log`.";
    assert.equal(stop.handEdit!.instruction, route === 'pipe' ? `After the check prints \`The add-on runs.\`, set ${edit}` : `Set ${edit}`);
    for (const e of [stop, back]) assert.match(e.handEdit!.more, /Where a deployment server manages the monitor, .* `etc\/deployment-apps`/);
    assert.match(stop.handEdit!.more, /to its `blacklist` instead, after a `\|` when it has one:/);
    assert.equal(back.commands[0], `# ${back.handEdit!.instruction.replace(/`/g, '')}`);
    const changeLine = 'Where the stanza already has a `disabled` line, change that line,';
    assert.ok(stop.handEdit!.more.includes(changeLine));
    assert.ok(stop.commands.some((c) => c.startsWith(`# In the monitor of ${LOG} itself, set disabled = 1${route === 'pipe' ? ', in place of any disabled line it has.' : `. ${changeLine.replace(/`/g, '')}`}`)));
    for (const marked of [LOG, 'disabled = 1']) assert.ok(back.handEdit!.instruction.includes(`\`${marked}\``), marked);
    assert.match(back.handEdit!.more, /so Splunk also gets the original events of the lines written since then\.$/m);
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

test('file relay: the user of the forwarder writes the app, and the template records are checked as on the pipe route', () => {
  for (const opts of [OWN, SAMPLE]) {
    const relay = plan({ ...opts, route: 'file-relay' });
    const send = commands([step(relay.install, 'Send the compact events with the Universal Forwarder')]);
    assert.ok(send.includes('# Write the file and run this block as the user the forwarder runs as.'));
    assert.equal(send.at(-1), RESTART_UF);
    const shared = ['template records', 'compact events', 'expansion'];
    const probes = (p: typeof relay) => p.verify.filter((v) => shared.includes(v.name));
    assert.deepEqual(probes(relay), probes(plan(opts)));
    assert.deepEqual(probes(relay).map((v) => v.name), shared);
  }
});

test('per host: a plan for a log of the host ends its checks with the Overview page, as the Kubernetes plans do', () => {
  for (const route of splunkUf.SPLUNK_UF_ROUTES) {
    for (const splunkDeployment of ['standalone', 'indexer-cluster', 'splunk-cloud'] as const) {
      const at = `${route} ${splunkDeployment}`;
      const result = plan({ ...OWN, route, splunkDeployment }).verify.at(-1)!;
      assert.deepEqual(result, splunkResultProbe({ compactIndex: OWN.compactIndex, deployment: splunkDeployment }), at);
      // Most lines of the sample carry dates older than the seven days the page opens on.
      assert.ok(plan({ ...SAMPLE, route, splunkDeployment }).verify.every((v) => v.name !== 'splunk-result'), at);
    }
  }
});

test('pipe: the comments say where the add-on starts to read and what the removal sends again', () => {
  const [own, sample] = [plan(OWN), plan(SAMPLE)];
  const reads = (p: typeof own) => step(p.install, 'Configure the Log10x add-on').commands.find((c) => /start = head|this restart/.test(c));
  assert.match(reads(own)!, /reads only the lines written after this restart\.$/);
  assert.match(reads(sample)!, /start = head makes the add-on read the sample from its start\.$/);
  const inputs = (p: typeof own) => step(p.install, 'Configure the Log10x add-on').files![0].contents;
  assert.doesNotMatch(inputs(own), /^start =/m);
  assert.match(inputs(sample), /^start = head$/m);
  assert.match(step(own.teardown, 'Return the log file to the Universal Forwarder').commands[1], /^# .* resumes from where it stopped, so Splunk also gets the original events of the lines written while the add-on ran\.$/);
});

test('file relay: each block on the host of the forwarder names its user, and Docker alone takes root', () => {
  for (const opts of [OWN, SAMPLE]) {
    const { install, teardown } = plan({ ...opts, route: 'file-relay' });
    for (const s of [...install, ...teardown].filter((s) => !s.commandGroups && !s.handActions)) {
      const text = s.commands.join('\n');
      const root = /^# Run this block as root\.$/m.test(text);
      assert.notEqual(root, /run this block as the user the forwarder runs as\.$/im.test(text), s.title);
      assert.equal(text.includes(RESTART_UF), !root && (s.commands.at(-1) ?? '').includes(RESTART_UF), s.title);
    }
  }
});

test('file relay: the forwarder owns the folder of the compact events, whatever the umask of root', () => {
  for (const [opts, folders] of [[OWN, '/var/log/tenx'], [SAMPLE, '/opt/tenx-lab /opt/tenx-lab/compact']] as const) {
    const cmds = step(plan({ ...opts, route: 'file-relay' }).install, 'Write the Fluent Bit configuration files').commands;
    assert.equal(cmds.at(-1), `chown "$(stat -c %U:%G /opt/splunkforwarder/var)" ${folders}`);
    assert.ok(cmds.some((c) => c.startsWith('mkdir -p ') && c.includes(folders.split(' ').at(-1)!)));
  }
});

test('pipe: the check before the switch needs the running engine, its saved place and an app that is not turned off', () => {
  const { install } = plan(OWN);
  const wait = step(install, 'Switch the log to the Log10x add-on').handEdit!.before.at(-1)!;
  const root = mkdtempSync(join(tmpdir(), 'tenx-runs-'));
  const [app, state] = ['etc/apps/TA-tenx-pipe', 'var/lib/splunk/modinputs/tenx_pipe/shop'].map((d) => join(root, d));
  for (const d of [join(app, 'local'), state]) mkdirSync(d, { recursive: true });
  const stub = (name: string, body: string) => writeFileSync(join(root, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('sleep', '[ "$1" = 5 ]');
  // The check looks until its time is over, so the stand-in for timeout replaces the pause of the loop by an end.
  stub('timeout', 'shift; shift; shift; sh -c "$(echo "$1" | sed "s/do sleep 1; done/do exit 1; done/")"');
  const run = (engine: boolean) => {
    stub('pgrep', `exit ${engine ? 0 : 1}`);
    return spawnSync('sh', ['-c', wait.replaceAll('/opt/splunkforwarder/', `${root}/`)], { encoding: 'utf8', env: { ...process.env, PATH: `${root}:${process.env.PATH}` } }).stdout;
  };
  assert.match(run(true), /^The add-on does not run\./);
  writeFileSync(join(state, 'positions'), 'x');
  assert.match(run(false), /^The add-on does not run\./);
  assert.equal(run(true), 'The add-on runs.\n');
  writeFileSync(join(app, 'local/app.conf'), '[install]\nstate = disabled\n');
  assert.match(run(true), /^The add-on does not run\./);
  const configure = step(install, 'Configure the Log10x add-on').commands.at(-1)!.replaceAll('/opt/splunkforwarder/', `${root}/`);
  const refused = spawnSync('sh', ['-c', configure], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /^Not restarted: the add-on is not in .*\n$/);
  assert.equal(refused.stderr, '');
  rmSync(root, { recursive: true, force: true });
});
