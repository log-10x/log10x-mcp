/**
 * The Receiver for Splunk Universal Forwarder hosts: the files and commands of
 * both placements against the docs recipe, the wizard path that reaches them
 * without a cluster snapshot, and the records the Log10x App reads back.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  heavyForwarderFiles,
  perHostFiles,
  splunkUfRecipe,
  SPLUNK_UF_PLACEMENTS,
  SPLUNK_UF_DOC_URL,
  SPLUNK_UF_HF_DOC_URL,
} from '../../src/lib/advisor/splunk-uf.js';
import { EDGE_MANIFEST_IMAGE } from '../../src/lib/runtime-image.js';
import type { PlanStep } from '../../src/lib/advisor/types.js';

// Blocks of modules pipelines/run/modules/input/forwarder/splunkUF/doc.md, verbatim.
const PH_TENX_COMMAND = "tenx @run/input/forwarder/fluentbit @apps/receiver receiverOptimize true varMaxRecurIndexes 0 timestampZone UTC timestampMaxPerObject 1 groupJoinLines false\n";
const PH_FLUENT_BIT = "[SERVICE]\n    HTTP_Server     On\n    HTTP_Port       2020\n    storage.path    /var/log/app/flb-storage\n\n[INPUT]\n    Name            tail\n    Path            /var/log/app/app.log\n    DB              /var/log/app/app.log.db\n    Tag             app.logs\n    Read_from_Head  true\n    storage.type    filesystem\n\n[OUTPUT]\n    Name            forward\n    Match           app.*\n    Host            127.0.0.1\n    Port            24224\n    Retry_Limit     False\n";
const PH_FLUENT_BIT_BACK = "[SERVICE]\n    HTTP_Server     On\n    HTTP_Port       2021\n    storage.path    /var/log/app/flb-storage-back\n\n[INPUT]\n    Name            forward\n    Listen          0.0.0.0\n    Port            24225\n    Tag_Prefix      tenx.\n    storage.type    filesystem\n\n[OUTPUT]\n    Name            file\n    Match           tenx.app.logs\n    Path            /var/log/tenx\n    File            app.log\n    Format          template\n    Template        {log}\n\n[OUTPUT]\n    Name            file\n    Match           tenx.tenx-template\n    Path            /var/log/tenx\n    File            templates.log\n    Format          plain\n";
const PH_INPUTS = "[monitor:///var/log/tenx/app.log]\nsource = /var/log/app/app.log\nindex = your_logs_index\nsourcetype = tenx_encoded\n_meta = tenx_sourcetype::your:original:sourcetype\n\n[monitor:///var/log/tenx/templates.log]\nindex = tenx_dml\nsourcetype = tenx_dml_raw_json\n";
const HF_OUTPUTS = "[rfs:tenx]\npath = file:///opt/tenx/rfs\nformat = ndjson\ncompression = none\npartitionBy = day, sourcetype\nbatchTimeout = 5\nfs.timeBeforeClosingFileSecs = 30\n";
const HF_PROPS = "[XmlWinEventLog]\nTRANSFORMS-zzz_tenx = tenx_route_file\n";
const HF_TRANSFORMS = "# The index in the condition is the one the events of <sourcetype> already have. The compact events stay in it.\n# $pd:_destinationKey$ names the destination of an event. Splunk's ingest actions write the same key in the route rules they generate in transforms.conf.\n[tenx_route_file]\nINGEST_EVAL = $pd:_destinationKey$=if(index==\"<index>\" AND isnull(tenx_sourcetype) AND json_extract(lookup(\"tenx_route\", json_object(\"route\", \"tenx\"), json_array(\"state\")), \"state\")==\"on\", \"rfs:tenx\", null())\n\n# The lookup that says whether the route is on. When Splunk cannot read it, the events go to the indexers raw.\n[tenx_route]\nfilename = tenx_route.csv\n";
const HF_INPUTS = "[tenx_pipe://templates]\ndisabled = 0\n\n# Each compact event keeps the index of its original event. Splunk uses the index below only when a line of the event files names no index.\n[tenx_pipe://files]\nformat = rfs\nindex = <index>\n";
const HF_CRON = '* * * * * root sudo -u "$(stat -c \\%U /opt/splunk/var)" sh /opt/tenx/rfs.sh guard\n*/10 * * * * root sudo -u "$(stat -c \\%U /opt/splunk/var)" sh /opt/tenx/rfs.sh clean <minutes>\n';


const DOCS_IMAGE = 'log10x/edge-10x:1.1.183';

/** A shell command as its words, line continuations removed. */
function words(cmd: string): string[] {
  return cmd.replace(/\\\n/g, ' ').trim().split(/\s+/);
}

function commands(steps: PlanStep[]): string[] {
  return steps.flatMap((s) => [...s.commands, ...(s.commandGroups ?? []).flatMap((g) => g.commands)]);
}

test('per-host files: with the recipe values they equal the recipe blocks', () => {
  const f = perHostFiles();
  assert.equal(f.front.contents, PH_FLUENT_BIT);
  assert.equal(f.back.contents, PH_FLUENT_BIT_BACK);
  assert.equal(f.inputs.contents, PH_INPUTS);
});

test('per-host files: the log path, index and sourcetype fill the recipe slots', () => {
  const f = perHostFiles({ logPath: '/var/log/nginx/access.log', compactIndex: 'web_compact', sourcetype: 'nginx:plus:kv' });
  assert.equal(
    f.front.contents,
    PH_FLUENT_BIT.replace('/var/log/app/flb-storage', '/var/log/nginx/flb-storage')
      .replace('/var/log/app/app.log.db', '/var/log/nginx/access.log.db')
      .replace('/var/log/app/app.log', '/var/log/nginx/access.log'),
  );
  assert.equal(
    f.back.contents,
    PH_FLUENT_BIT_BACK.replace('/var/log/app/flb-storage-back', '/var/log/nginx/flb-storage-back').replace('File            app.log', 'File            access.log'),
  );
  assert.equal(
    f.inputs.contents,
    PH_INPUTS.replace('/var/log/tenx/app.log', '/var/log/tenx/access.log')
      .replace('/var/log/app/app.log', '/var/log/nginx/access.log')
      .replace('your_logs_index', 'web_compact')
      .replace('your:original:sourcetype', 'nginx:plus:kv'),
  );
});

test('per-host plan: the Receiver runs the recipe arguments on the pinned image, the profile last', () => {
  const parts = splunkUfRecipe({ placement: 'per-host', route: 'file-relay', fieldProfile: 'kubernetes-json' });
  const run = commands(parts.install).find((c) => c.includes('--name tenx-receiver '))!;
  const w = words(run);
  assert.ok(w.includes(EDGE_MANIFEST_IMAGE));
  const args = w.slice(w.indexOf(EDGE_MANIFEST_IMAGE) + 1);
  assert.deepEqual(args, [...words(PH_TENX_COMMAND).slice(1), '@run/fields/kubernetes-json.yaml']);
  const noProfile = splunkUfRecipe({ placement: 'per-host', route: 'file-relay' });
  const w2 = words(commands(noProfile.install).find((c) => c.includes('--name tenx-receiver '))!);
  assert.deepEqual(w2.slice(w2.indexOf(EDGE_MANIFEST_IMAGE) + 1), words(PH_TENX_COMMAND).slice(1));
});

test('per-host plan: the containers mount the folders the Fluent Bit files read and write', () => {
  const parts = splunkUfRecipe({ placement: 'per-host', route: 'file-relay', logPath: '/srv/app/logs/app.log' });
  const runs = commands(parts.install).filter((c) => c.startsWith('docker run'));
  assert.equal(runs.length, 3);
  assert.match(runs[0], /--name tenx-fluentbit-back /);
  assert.match(runs[0], /-v \/opt\/tenx\/fluent-bit-back:\/fluent-bit\/etc:ro -v \/srv\/app\/logs:\/srv\/app\/logs -v \/var\/log\/tenx:\/var\/log\/tenx /);
  assert.match(runs[1], /--name tenx-receiver --network container:tenx-fluentbit-back /);
  assert.match(runs[2], /--name tenx-fluentbit --network container:tenx-fluentbit-back /);
  assert.match(runs[2], /-v \/opt\/tenx\/fluent-bit:\/fluent-bit\/etc:ro -v \/srv\/app\/logs:\/srv\/app\/logs /);
  for (const r of [runs[0], runs[2]]) assert.match(r, /fluent\/fluent-bit:5\.1\.5$/);
});

test('per-host plan: the teardown removes the tail database with its write-ahead files', () => {
  const rm = commands(splunkUfRecipe({ placement: 'per-host', route: 'file-relay', logPath: '/srv/app/logs/app.log' }).teardown).filter((c) => c.startsWith('rm -rf')).at(-1)!;
  for (const f of ['app.log.db', 'app.log.db-shm', 'app.log.db-wal']) assert.ok(rm.split(' ').includes(`/srv/app/logs/${f}`), f);
});

test('heavy forwarder files: with the recipe values they equal the recipe blocks', () => {
  const f = heavyForwarderFiles();
  assert.equal(f.outputs.contents, HF_OUTPUTS);
  assert.equal(f.transforms.contents, HF_TRANSFORMS.replace('<sourcetype>', 'XmlWinEventLog'));
  assert.equal(f.inputs.contents, HF_INPUTS);
  // A Windows forwarder's sourcetype takes the same line.
  assert.equal(f.props.contents, HF_PROPS + '\n[XmlWinEventLog:Security]\nTRANSFORMS-zzz_tenx = tenx_route_file\n');
  assert.equal(f.cron.contents, HF_CRON.replace('<minutes>', '60'));
});

test('heavy forwarder files: the values fill the route, the stanza and the clean-up job', () => {
  const f = heavyForwarderFiles({ sourcetype: 'aws:cloudtrail', compactIndex: 'cloudtrail', cleanupMinutes: 90, fieldProfile: 'windows-security-xml' });
  assert.equal(f.props.contents, '[aws:cloudtrail]\nTRANSFORMS-zzz_tenx = tenx_route_file\n');
  assert.equal(f.transforms.contents, HF_TRANSFORMS.replace('<sourcetype>', 'aws:cloudtrail').replace('<index>', 'cloudtrail'));
  assert.equal(f.inputs.contents, `${HF_INPUTS.replace('<index>', 'cloudtrail')}fields = windows-security-xml\n`);
  assert.equal(f.cron.contents, HF_CRON.replace('<minutes>', '90'));
});

// The Log10x App's [tenx-relay-line] rewrites a line Fluent Bit wrote with `Format out_file`
// ("<tag>: [<seconds>.<nanoseconds>, {record}]"); every other line is left as it is. Its regex, from
// splunk-app tenx-for-splunk/default/transforms.conf:
const RELAY_LINE = /^[^{\s]\S*?: \[(\d+)\.(\d{6})\d{3}, \{([\s\S]+)\}\]$/;

test('relay lines: the file relay does not write the out_file form, so the app reads each line as written', () => {
  const ph = perHostFiles();
  // Per host: the compact text alone, one event per line, outside the folder the app's unwrap rules read.
  assert.match(ph.back.contents, /Format\s+template\n\s+Template\s+\{log\}\n/);
  assert.doesNotMatch(ph.back.contents, /out_file/);
  assert.doesNotMatch(ph.inputs.contents, /\/opt\/tenx\/compact\/events\//);
  for (const line of [
    '~(Ab3dE5fG7h 1797825032123 shop cart',
    '{"time":1797825032.123456,"event":"~(Ab3dE5fG7h 1797825032123","host":"dc1","source":"XmlWinEventLog:Security","sourcetype":"XmlWinEventLog","index":"win"}',
  ]) {
    assert.doesNotMatch(line, RELAY_LINE);
  }
  assert.match('tenx.app.logs: [1794013200.448351000, {"event":"~x"}]', RELAY_LINE);
});

test('placements: every placement returns its plan parts, and its recipe links its docs anchor', () => {
  for (const placement of SPLUNK_UF_PLACEMENTS) assert.ok(splunkUfRecipe({ placement }).install.length > 0, placement);
  assert.ok(splunkUfRecipe({ placement: 'per-host', route: 'file-relay' }).notes[0].includes(SPLUNK_UF_DOC_URL));
  assert.ok(splunkUfRecipe({ placement: 'heavy-forwarder' }).notes[1].includes(SPLUNK_UF_HF_DOC_URL));
});

test('file relay: verify and teardown name the same containers the install starts', () => {
  const parts = splunkUfRecipe({ placement: 'per-host', route: 'file-relay' });
  const started = commands(parts.install)
    .filter((c) => c.startsWith('docker run'))
    .map((c) => /--name (\S+)/.exec(c)![1]);
  const removed = commands(parts.teardown).find((c) => c.startsWith('docker rm -f'))!.split(/\s+/).slice(3);
  assert.deepEqual([...removed].sort(), [...started].sort());
});

// ── The wizard path ──

async function advise(args: Record<string, unknown>): Promise<Record<string, any>> {
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  const out = await executeAdviseInstall(args as never, {} as never);
  return out.data as Record<string, any>;
}

/** The question that follows the placement answer. */
function assertHostOsQuestion(out: Record<string, any>): void {
  assert.equal(out.mode, 'next_question');
  assert.equal(out.question_id, 'splunk-uf-host-os');
}

test('advise_install: splunk-uf starts without a snapshot and asks placement, then host OS, one at a time', async () => {
  const q1 = await advise({ forwarder: 'splunk-uf' });
  assert.equal(q1.mode, 'next_question');
  assert.equal(q1.question_id, 'splunk-uf-placement');
  assert.match(q1.snapshot_id, /^disc-/);
  assert.equal(q1.shape.answer_field, 'splunk_uf.placement');
  assert.deepEqual(q1.shape.choices.map((c: any) => c.value), ['per-host', 'heavy-forwarder']);

  const q2 = await advise({ snapshot_id: q1.snapshot_id, splunk_uf: { placement: 'heavy-forwarder' } });
  assertHostOsQuestion(q2);
});

/** A Linux plan with its files, and its markdown. */
function linuxPlan(plan: Record<string, any>, placement: string): string {
  assert.equal(plan.mode, 'splunk_uf_plan');
  assert.equal(plan.placement, placement);
  assert.equal(plan.forwarder, 'splunk-uf');
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.blockers, []);
  const md = String(plan.markdown);
  assert.doesNotMatch(md, /helm|namespace/i);
  return md;
}

test('advise_install: the heavy-forwarder plan fills the route, the add-on and the clean-up minutes', async () => {
  const q1 = await advise({ forwarder: 'splunk-uf', splunk_uf: { placement: 'heavy-forwarder' } });
  assertHostOsQuestion(q1);
  const plan = await advise({
    snapshot_id: q1.snapshot_id,
    splunk_uf: {
      host_os: 'linux',
      sourcetype: 'XmlWinEventLog',
      compact_index: 'wineventlog',
      field_profile: 'windows-security-xml',
      cleanup_minutes: 120,
    },
  });
  const md = linuxPlan(plan, 'heavy-forwarder');
  assert.match(md, /INGEST_EVAL = \$pd:_destinationKey\$=if\(index=="wineventlog" AND isnull\(tenx_sourcetype\) AND json_extract\(lookup\(.*=="on", "rfs:tenx", null\(\)\)/);
  assert.match(md, /\[tenx_pipe:\/\/files\]\nformat = rfs\nindex = wineventlog\nfields = windows-security-xml\n/);
  assert.match(md, /rfs\.sh clean 120\n/);
  assert.ok(md.includes(SPLUNK_UF_HF_DOC_URL));
  assert.match(md, /Log10x App package, version 1\.4\.8 or later, from Splunkbase/);
  assert.equal(plan.install_step_count, 5);
  assert.equal(plan.install_file_count, 9);
});

test('advise_install: the plan keeps answers across calls and fills the per-host values', async () => {
  const q1 = await advise({ forwarder: 'splunk-uf', splunk_uf: { placement: 'per-host' } });
  assertHostOsQuestion(q1);
  await advise({ snapshot_id: q1.snapshot_id, splunk_uf: { compact_index: 'k8s_compact', log_path: '/var/log/pods/app.log' } });
  const plan = await advise({ snapshot_id: q1.snapshot_id, splunk_uf: { host_os: 'linux', route: 'file-relay', sourcetype: '_json', field_profile: 'kubernetes-json' } });
  const md = linuxPlan(plan, 'per-host');
  assert.match(md, /\[monitor:\/\/\/var\/log\/tenx\/app\.log\]\nsource = \/var\/log\/pods\/app\.log\nindex = k8s_compact\nsourcetype = tenx_encoded\n_meta = tenx_sourcetype::_json\n/);
  assert.match(md, /Path            \/var\/log\/pods\/app\.log\n/);
  assert.match(md, /groupJoinLines false @run\/fields\/kubernetes-json\.yaml/);
  assert.equal(plan.install_step_count, 5);
  assert.equal(plan.install_file_count, 5);
});

test('advise_install: Windows hosts get the docs link and no files', async () => {
  for (const placement of SPLUNK_UF_PLACEMENTS) {
    const plan = await advise({ forwarder: 'splunk-uf', splunk_uf: { placement, host_os: 'windows' } });
    assert.equal(plan.mode, 'splunk_uf_plan');
    assert.equal(plan.ok, false);
    assert.equal(plan.install_step_count, 0);
    assert.equal(plan.install_file_count, 0);
    assert.equal(plan.blockers.length, 1);
    if (placement === 'heavy-forwarder') assert.match(plan.blockers[0], /^The Log10x add-on runs on Linux x86_64 only, so there is no plan for a heavy forwarder on Windows or on another processor\./);
    else assert.match(plan.blockers[0], /^The Log10x add-on runs on Linux only, .* loses events and may not report it\.$/);
    assert.ok(plan.blockers[0].includes(placement === 'per-host' ? SPLUNK_UF_DOC_URL : SPLUNK_UF_HF_DOC_URL));
    assert.doesNotMatch(String(plan.markdown), /```/);
  }
});

test('advise_install: a snapshot from discover_env takes the splunk-uf path when asked', async () => {
  const { putSnapshot } = await import('../../src/lib/discovery/snapshot-store.js');
  const { SNAPSHOT_SCHEMA_VERSION } = await import('../../src/lib/discovery/types.js');
  putSnapshot({
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    snapshotId: 'snap-uf-hosts',
    startedAt: '2026-12-20T00:00:00Z',
    finishedAt: '2026-12-20T00:01:00Z',
    kubectl: {
      available: false,
      namespaces: [],
      probedNamespaces: [],
      forwarders: [],
      helmReleases: [],
      log10xApps: [],
      storageClasses: [],
      ingressClasses: [],
      backendAgents: [],
      serviceAccountIrsa: [],
    },
    aws: { available: false, s3Buckets: [], sqsQueues: [], cwLogGroups: [] },
    recommendations: { suggestedNamespace: 'default', alreadyInstalled: {}, estateShape: 'unknown' },
    probeLog: [],
  } as never);
  const q = await advise({ snapshot_id: 'snap-uf-hosts', forwarder: 'splunk-uf' });
  assert.equal(q.question_id, 'splunk-uf-placement');
  const q2 = await advise({ snapshot_id: 'snap-uf-hosts', splunk_uf: { placement: 'per-host' } });
  assertHostOsQuestion(q2);
});

test('advise_install: the next_question action nests the dotted answer field', async () => {
  const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
  const out = (await executeAdviseInstall({ forwarder: 'splunk-uf' } as never, {} as never)) as any;
  const action = out.next_actions?.[0] ?? out.actions?.[0];
  assert.ok(action, JSON.stringify(Object.keys(out)));
  assert.deepEqual(Object.keys(action.args).sort(), ['snapshot_id', 'splunk_uf']);
  assert.deepEqual(action.args.splunk_uf, { placement: '<user answer>' });
});

test('advise_install: without a snapshot the wizard names the splunk-uf entry', async () => {
  const d = await advise({});
  assert.equal(d.mode, 'missing_snapshot_id');
  assert.match(String(d.markdown), /`\{ "forwarder": "splunk-uf" \}`/);
});
