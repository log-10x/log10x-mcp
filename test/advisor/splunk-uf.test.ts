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
const HF_TRANSFORMS = "[tenx_route_file]\nINGEST_EVAL = $pd:_destinationKey$=if(index==\"<index>\" AND isnull(tenx_sourcetype), \"rfs:tenx\", null())\n";
const HF_FLUENT_BIT = "[SERVICE]\n    Flush                      1\n    Parsers_File               /fluent-bit/etc/parsers.conf\n    HTTP_Server                On\n    HTTP_Port                  2020\n    storage.path               /opt/tenx/fluent-bit-state/storage\n    storage.sync               normal\n    storage.backlog.mem_limit  16M\n\n[INPUT]\n    Name               tail\n    Path               /opt/tenx/rfs/*/*/*/sourcetype=XmlWinEventLog/*.ndjson\n    Tag                rfs.win.*\n    Parser             json\n    Read_from_Head     true\n    Refresh_Interval   1\n    Buffer_Chunk_Size  64k\n    Buffer_Max_Size    4M\n    DB                 /opt/tenx/fluent-bit-state/tail_win.db\n    Mem_Buf_Limit      16MB\n    storage.type       filesystem\n\n[OUTPUT]\n    Name         forward\n    Match        rfs.win.*\n    Host         127.0.0.1\n    Port         24224\n    Retry_Limit  False\n";
const HF_PARSERS = "[PARSER]\n    Name    json\n    Format  json\n";
const HF_FLUENT_BIT_BACK = "[SERVICE]\n    Flush                      1\n    HTTP_Server                On\n    HTTP_Port                  2021\n    storage.path               /opt/tenx/fluent-bit-state/storage-back\n    storage.sync               normal\n    storage.backlog.mem_limit  16M\n\n[INPUT]\n    Name          forward\n    Listen        0.0.0.0\n    Port          24225\n    Tag_Prefix    tenx.\n    storage.type  filesystem\n\n[OUTPUT]\n    Name         file\n    Match        tenx.rfs.win.*\n    Path         /opt/tenx/compact/events/win\n    Format       plain\n    Mkdir        On\n    Retry_Limit  False\n\n[OUTPUT]\n    Name         file\n    Match        tenx.tenx-template\n    Path         /opt/tenx/compact/templates\n    File         templates.ndjson\n    Format       plain\n    Mkdir        On\n    Retry_Limit  False\n";
const HF_MKDIR = "mkdir -p /opt/tenx/fluent-bit-state /opt/tenx/compact/events/win /opt/tenx/compact/templates\n";
const HF_DOCKER_RUN = "docker run -d --name tenx-fluentbit-back \\\n  -v /opt/tenx/fluent-bit-back:/fluent-bit/etc:ro -v /opt/tenx/fluent-bit-state:/opt/tenx/fluent-bit-state \\\n  -v /opt/tenx/compact:/opt/tenx/compact fluent/fluent-bit:5.1.5\ndocker run -d --name tenx-receiver-win --network container:tenx-fluentbit-back log10x/edge-10x:1.1.183 \\\n  @run/input/forwarder/fluentbit @apps/receiver receiverOptimize true varMaxRecurIndexes 0 timestampZone UTC \\\n  timestampMaxPerObject 1 groupJoinLines false fluentbitInputPort 24224 fluentbitOutputHost 127.0.0.1 \\\n  fluentbitOutputPort 24225 fluentbitInputMessageField event @run/fields/windows-security-xml.yaml\ndocker run -d --name tenx-fluentbit --network container:tenx-fluentbit-back \\\n  -v /opt/tenx/fluent-bit:/fluent-bit/etc:ro -v /opt/tenx/fluent-bit-state:/opt/tenx/fluent-bit-state \\\n  -v /opt/tenx/rfs:/opt/tenx/rfs:ro fluent/fluent-bit:5.1.5\n";
const HF_INPUTS = "[monitor:///opt/tenx/compact/events/win]\nsourcetype = tenx_encoded\nindex = <index>\ncrcSalt = <SOURCE>\n\n[monitor:///opt/tenx/compact/templates]\nsourcetype = tenx_dml_raw_json\nindex = tenx_dml\ncrcSalt = <SOURCE>\n";
// The clean-up script, which stops with a message when Splunk refuses the login.
const HF_COMPACT_CLEAN = "status=$(curl -skf -K /opt/tenx/splunk-auth \"https://localhost:8089/services/admin/inputstatus/TailingProcessor:FileStatus?output_mode=json\") || {\n  m=\"The clean-up deleted nothing: Splunk refused the login in /opt/tenx/splunk-auth or did not answer on port 8089.\"\n  echo \"$m\" >&2\n  logger -t tenx-compact-clean \"$m\" 2>/dev/null\n  exit 1\n}\nprintf '%s' \"$status\" | python3 -c 'import json, os, sys\nfor path, status in json.load(sys.stdin)[\"entry\"][0][\"content\"][\"inputs\"].items():\n    if (status.get(\"type\") in (\"open file\", \"finished reading\", \"done reading (batch)\") and os.path.isfile(path)\n            and status.get(\"file position\") == os.path.getsize(path)):\n        print(path)' > /opt/tenx/compact-finished.txt\nfind /opt/tenx/compact -type f -mmin +\"$MINUTES\" | grep -Fx -f /opt/tenx/compact-finished.txt |\n  while read -r f; do rm -f \"$f\"; done\n";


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
  assert.equal(f.transforms.contents, HF_TRANSFORMS);
  assert.equal(f.inputs.contents, HF_INPUTS);
  assert.equal(f.fluentBit.contents, HF_FLUENT_BIT);
  assert.equal(f.parsers.contents, HF_PARSERS);
  assert.equal(f.fluentBitBack.contents, HF_FLUENT_BIT_BACK);
  assert.equal(f.cleanScript.contents, HF_COMPACT_CLEAN);
  // The recipe's step 6: a Windows forwarder's sourcetype takes the same line.
  assert.equal(f.props.contents, HF_PROPS + '\n[XmlWinEventLog:Security]\nTRANSFORMS-zzz_tenx = tenx_route_file\n');
  assert.equal(f.cron.contents, "*/10 * * * * root find /opt/tenx/rfs -name '*.ndjson' -mmin +1440 -delete\n*/10 * * * * root MINUTES=1440 sh /opt/tenx/compact-clean.sh\n");
});

test('heavy forwarder plan: the mkdir and the three containers are the recipe commands on the pinned image', () => {
  const parts = splunkUfRecipe({ placement: 'heavy-forwarder', fieldProfile: 'windows-security-xml' });
  const cmds = commands(parts.install);
  const mkdir = words(cmds.find((c) => c.startsWith('mkdir -p /opt/tenx/'))!);
  for (const d of words(HF_MKDIR).slice(2)) assert.ok(mkdir.includes(d), d);
  const runs = cmds.filter((c) => c.startsWith('docker run'));
  const docs = HF_DOCKER_RUN.split(/\n(?=docker run)/);
  assert.equal(runs.length, docs.length);
  for (let i = 0; i < runs.length; i++) {
    assert.deepEqual(words(runs[i]), words(docs[i].replace(DOCS_IMAGE, EDGE_MANIFEST_IMAGE)));
  }
});

test('heavy forwarder files: a sourcetype and index fill the route, the tail, the tag and the folder', () => {
  const f = heavyForwarderFiles({ sourcetype: 'aws:cloudtrail', compactIndex: 'cloudtrail', cleanupMinutes: 90 });
  assert.equal(f.props.contents, '[aws:cloudtrail]\nTRANSFORMS-zzz_tenx = tenx_route_file\n');
  assert.equal(f.transforms.contents, HF_TRANSFORMS.replace('<index>', 'cloudtrail'));
  assert.equal(f.inputs.contents, HF_INPUTS.replace('events/win', 'events/aws-cloudtrail').replace('<index>', 'cloudtrail'));
  assert.equal(
    f.fluentBit.contents,
    HF_FLUENT_BIT.replace('sourcetype=XmlWinEventLog', 'sourcetype=aws*cloudtrail').replaceAll('rfs.win.*', 'rfs.aws-cloudtrail.*').replace('tail_win.db', 'tail_aws-cloudtrail.db'),
  );
  assert.equal(f.fluentBitBack.contents, HF_FLUENT_BIT_BACK.replace('tenx.rfs.win.*', 'tenx.rfs.aws-cloudtrail.*').replace('events/win', 'events/aws-cloudtrail'));
  assert.match(f.cron.contents, /-mmin \+90 -delete\n.*MINUTES=90 /);
});

// The Log10x App's [tenx-relay-line] rewrites a line Fluent Bit wrote with `Format out_file`
// ("<tag>: [<seconds>.<nanoseconds>, {record}]"); every other line is left as it is. Its regex, from
// splunk-app tenx-for-splunk/default/transforms.conf:
const RELAY_LINE = /^[^{\s]\S*?: \[(\d+)\.(\d{6})\d{3}, \{([\s\S]+)\}\]$/;

test('relay lines: neither placement writes the out_file form, so the app reads each line as written', () => {
  const ph = perHostFiles();
  // Per host: the compact text alone, one event per line, outside the folder the app's unwrap rules read.
  assert.match(ph.back.contents, /Format\s+template\n\s+Template\s+\{log\}\n/);
  assert.doesNotMatch(ph.back.contents, /out_file/);
  assert.doesNotMatch(ph.inputs.contents, /\/opt\/tenx\/compact\/events\//);
  // Beside a heavy forwarder: one JSON object per line under /opt/tenx/compact/events/, which
  // [tenx-record-unwrap] reads; a line that starts with "{" is never taken by the relay rule.
  const hf = heavyForwarderFiles();
  assert.match(hf.fluentBitBack.contents, /Path\s+\/opt\/tenx\/compact\/events\/win\n\s+Format\s+plain\n/);
  assert.doesNotMatch(hf.fluentBitBack.contents, /out_file/);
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
  assert.ok(splunkUfRecipe({ placement: 'heavy-forwarder' }).notes[0].includes(SPLUNK_UF_HF_DOC_URL));
});

test('plans: verify and teardown name the same containers the install starts', () => {
  for (const placement of SPLUNK_UF_PLACEMENTS) {
    const parts = splunkUfRecipe({ placement, route: 'file-relay' });
    const started = commands(parts.install)
      .filter((c) => c.startsWith('docker run'))
      .map((c) => /--name (\S+)/.exec(c)![1]);
    const removed = commands(parts.teardown).find((c) => c.startsWith('docker rm -f'))!.split(/\s+/).slice(3);
    assert.deepEqual([...removed].sort(), [...started].sort(), placement);
  }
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

test('advise_install: the heavy-forwarder plan fills the route, the Receiver and the clean-up minutes', async () => {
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
  assert.match(md, /INGEST_EVAL = \$pd:_destinationKey\$=if\(index=="wineventlog" AND isnull\(tenx_sourcetype\), "rfs:tenx", null\(\)\)/);
  assert.match(md, /\[monitor:\/\/\/opt\/tenx\/compact\/events\/win\]\nsourcetype = tenx_encoded\nindex = wineventlog\n/);
  assert.match(md, /groupJoinLines false fluentbitInputPort 24224 fluentbitOutputHost 127\.0\.0\.1 fluentbitOutputPort 24225 fluentbitInputMessageField event @run\/fields\/windows-security-xml\.yaml/);
  assert.match(md, /-mmin \+120 -delete\n\*\/10 \* \* \* \* root MINUTES=120 sh \/opt\/tenx\/compact-clean\.sh\n/);
  assert.ok(md.includes(EDGE_MANIFEST_IMAGE));
  assert.ok(md.includes(SPLUNK_UF_HF_DOC_URL));
  assert.match(md, /Log10x App package, version 1\.4\.8 or later, from Splunkbase/);
  assert.equal(plan.install_step_count, 6);
  assert.equal(plan.install_file_count, 11);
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
    if (placement === 'heavy-forwarder') assert.match(plan.blockers[0], /Linux hosts/);
    else assert.match(plan.blockers[0], /^The Log10x add-on runs on Linux only, .* does not write the events and does not report it\.$/);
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
