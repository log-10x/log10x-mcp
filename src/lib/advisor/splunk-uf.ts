/**
 * The Receiver for hosts that run the Splunk Universal Forwarder, in the two
 * placements of the docs: on each host as a file relay, or beside a heavy
 * forwarder.
 *
 * Source of truth: modules pipelines/run/modules/input/forwarder/splunkUF/doc.md
 * (published at SPLUNK_UF_DOC_URL). The files below are that recipe with the
 * user's values filled in; with the recipe's own values they are equal to its
 * blocks. Fluent Bit and the Receiver run as containers on the host, the
 * Receiver on the pinned edge image.
 */

import type { PlanFile, PlanStep, VerifyProbe } from './types.js';
import { fieldProfileModule, type SplunkFieldProfile } from './cribl.js';
import { EDGE_MANIFEST_IMAGE } from '../runtime-image.js';

export const SPLUNK_UF_PLACEMENTS = ['per-host', 'heavy-forwarder'] as const;
export type SplunkUfPlacement = (typeof SPLUNK_UF_PLACEMENTS)[number];

export const SPLUNK_UF_HOST_OS = ['linux', 'windows'] as const;
export type SplunkUfHostOs = (typeof SPLUNK_UF_HOST_OS)[number];

export const SPLUNK_UF_DOC_URL = 'https://doc.log10x.com/run/input/forwarder/splunkUF/';
export const SPLUNK_UF_HF_DOC_URL = `${SPLUNK_UF_DOC_URL}#receiver-beside-a-heavy-forwarder`;
const SPLUNK_APP_SETUP_URL = 'https://doc.log10x.com/apps/receiver/compact/splunk/';
const APP_TIERS_URL = 'https://github.com/log-10x/splunk-app/blob/main/tenx-for-splunk/README.md#what-to-install-on-each-tier';
const ORIGINAL_SOURCETYPE_URL =
  'https://github.com/log-10x/splunk-app/blob/main/tenx-for-splunk/README.md#compact-events-under-the-original-sourcetype';

/** The placements the wizard writes files for; any other placement returns its docs link. */
export const SPLUNK_UF_PLACEMENTS_WITH_PLAN: ReadonlySet<SplunkUfPlacement> = new Set<SplunkUfPlacement>(['per-host']);

export const FLUENT_BIT_IMAGE = 'fluent/fluent-bit:5.1.5';

/** The five options the Log10x App needs on every Receiver, before the field profile. */
const SPLUNK_RECEIVER_OPTIONS = [
  'receiverOptimize true',
  'varMaxRecurIndexes 0',
  'timestampZone UTC',
  'timestampMaxPerObject 1',
  'groupJoinLines false',
];

export interface SplunkUfPlanOptions {
  placement: SplunkUfPlacement;
  /** Per-host: the Splunk index of the compact events. Heavy forwarder: the index the forwarders give the chosen sourcetype. */
  compactIndex?: string;
  /** Per-host: the sourcetype the events have when sent raw. Heavy forwarder: the sourcetype routed to the Receiver. */
  sourcetype?: string;
  /** Per-host: the application's log file (in folder A). */
  logPath?: string;
  /** Field profile of the source, loaded as the Receiver's last argument. */
  fieldProfile?: SplunkFieldProfile;
  /** Heavy forwarder: minutes a read file is kept before the clean-up jobs delete it. */
  cleanupMinutes?: number;
}

export interface SplunkUfPlanParts {
  hosts: string;
  notes: string[];
  install: PlanStep[];
  verify: VerifyProbe[];
  teardown: PlanStep[];
}

function receiverArgs(fieldProfile: SplunkFieldProfile | undefined, extra: string[] = []): string {
  const parts = ['@run/input/forwarder/fluentbit @apps/receiver', ...SPLUNK_RECEIVER_OPTIONS, ...extra];
  if (fieldProfile) parts.push(fieldProfileModule(fieldProfile));
  return parts.join(' ');
}

function indexesConf(indexes: string[], cluster: boolean): string {
  return indexes
    .map(
      (i) =>
        `[${i}]\nhomePath = $SPLUNK_DB/${i}/db\ncoldPath = $SPLUNK_DB/${i}/colddb\nthawedPath = $SPLUNK_DB/${i}/thaweddb\n` +
        (cluster ? 'repFactor = auto\n' : ''),
    )
    .join('\n');
}

/** The indexes as a standalone instance's file and as the cluster manager's, whose `repFactor = auto` makes the peers replicate them. */
function indexFiles(indexes: string[]): PlanFile[] {
  return [
    { path: '/opt/splunk/etc/apps/tenx_indexes/local/indexes.conf', language: 'ini', contents: indexesConf(indexes, false) },
    { path: '/opt/splunk/etc/manager-apps/tenx_indexes/local/indexes.conf', language: 'ini', contents: indexesConf(indexes, true) },
  ];
}

const INDEX_FILES_WHERE =
  'Write the first file on a standalone instance and restart it. ' +
  'On an indexer cluster, write the second file on the cluster manager instead (`master-apps` before Splunk 9.0), where `repFactor = auto` makes the peers replicate the indexes, and push the configuration bundle. ' +
  'On Splunk Cloud, create the indexes in Splunk Web or with the Admin Config Service.';

// ── Per-host file relay ──

const PH_DEFAULT_LOG = '/var/log/app/app.log';
const PH_DEFAULT_INDEX = 'your_logs_index';
const PH_DEFAULT_SOURCETYPE = 'your:original:sourcetype';
const PH_FOLDER_B = '/var/log/tenx';
/** Output of a `splunk search` count whose last line is a number above 0, or exactly 0. */
const COUNT_ABOVE_ZERO = '(^|\\n)\\s*[1-9][0-9]*\\s*$';
const COUNT_ZERO = '(^|\\n)\\s*0\\s*$';

function splitPath(path: string): { dir: string; file: string } {
  const i = path.lastIndexOf('/');
  return { dir: path.slice(0, i) || '/', file: path.slice(i + 1) };
}

/** Why a per-host log path cannot be relayed as the recipe writes it, or undefined when it can. */
export function perHostLogPathProblem(path: string): string | undefined {
  if (!/^[A-Za-z0-9_./-]+$/.test(path)) return `${JSON.stringify(path)} holds a character other than letters, digits, \`_\`, \`.\`, \`-\` and \`/\`.`;
  if (!path.startsWith('/')) return `\`${path}\` is not an absolute path.`;
  if (path.includes('//')) return `\`${path}\` holds an empty folder name (\`//\`).`;
  const segments = path.split('/').slice(1);
  if (segments.some((s) => s === '.' || s === '..')) return `\`${path}\` holds a \`.\` or \`..\` folder; give the file's own path.`;
  if (path.endsWith('/')) return `\`${path}\` names a folder; give the log file.`;
  if (path === PH_FOLDER_B || path.startsWith(`${PH_FOLDER_B}/`)) {
    return `\`${path}\` is in \`${PH_FOLDER_B}\`, the folder the relay writes and the teardown deletes.`;
  }
  if (path === '/opt/tenx' || path.startsWith('/opt/tenx/')) {
    return `\`${path}\` is in \`/opt/tenx\`, which holds the Fluent Bit files and which the teardown deletes.`;
  }
  const { dir, file } = splitPath(path);
  if (dir === '/') return `\`${path}\` sits in the root folder, which the containers would mount whole; give a file inside a folder.`;
  if (file === 'templates.log') return `\`templates.log\` is the file the relay writes the template records to in \`${PH_FOLDER_B}\`; the application's log needs another name.`;
  return undefined;
}

/** Why a value cannot be the compact index, or undefined when it can. */
export function splunkIndexProblem(index: string): string | undefined {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(index)) {
    return `${JSON.stringify(index)} is not a Splunk index name: lowercase letters, digits, \`_\` and \`-\`, starting with a letter or digit.`;
  }
  if (index === 'tenx_dml') return '`tenx_dml` keeps the template records; the compact events take an index of their own.';
  if (index.includes('kvstore')) return 'Splunk does not allow `kvstore` in an index name.';
  return undefined;
}

/** Why a value cannot be the original sourcetype, or undefined when it can. */
export function splunkSourcetypeProblem(sourcetype: string): string | undefined {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_:.-]*$/.test(sourcetype)) {
    return `${JSON.stringify(sourcetype)} holds a character other than letters, digits, \`_\`, \`:\`, \`.\` and \`-\`.`;
  }
  if (sourcetype.includes('::')) return `\`${sourcetype}\` holds \`::\`, which separates the field from its value in the forwarder's \`_meta\`.`;
  return undefined;
}

const escapeRegex = (s: string): string => s.replace(/[.^$|?*+()[\]{}\\]/g, '\\$&');

/**
 * A Splunk `blacklist` regex for the files the plan adds or relays: the log and its
 * rotated copies, the tail database beside it, the Fluent Bit buffers in its folder,
 * and the second folder.
 */
function blacklistRegex(log: string): string {
  const { dir, file } = splitPath(log);
  const rotated = '(\\.[0-9]+|-[0-9]+)?(\\.gz)?$';
  const dot = file.lastIndexOf('.');
  const numbered = dot > 0 ? [`^${escapeRegex(`${dir}/${file.slice(0, dot)}`)}\\.[0-9]+${escapeRegex(file.slice(dot))}(\\.gz)?$`] : [];
  return [
    `^${escapeRegex(log)}${rotated}`,
    ...numbered,
    `^${escapeRegex(log)}\\.db(-wal|-shm)?$`,
    `^${escapeRegex(dir)}/flb-storage(-back)?/`,
    `^${PH_FOLDER_B}/`,
  ].join('|');
}

/** The rotated names of a log the blacklist covers, as examples. */
function rotatedNames(file: string): string {
  const dot = file.lastIndexOf('.');
  const names = [`\`${file}.1\``, `\`${file}-20261221\``];
  if (dot > 0) names.push(`\`${file.slice(0, dot)}.1${file.slice(dot)}\``);
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export function perHostFiles(opts: Omit<SplunkUfPlanOptions, 'placement'> = {}): {
  front: PlanFile;
  back: PlanFile;
  inputs: PlanFile;
} {
  const log = opts.logPath ?? PH_DEFAULT_LOG;
  const { dir, file } = splitPath(log);
  const index = opts.compactIndex ?? PH_DEFAULT_INDEX;
  const sourcetype = opts.sourcetype ?? PH_DEFAULT_SOURCETYPE;
  const front = `[SERVICE]
    HTTP_Server     On
    HTTP_Port       2020
    storage.path    ${dir}/flb-storage

[INPUT]
    Name            tail
    Path            ${log}
    DB              ${log}.db
    Tag             app.logs
    Read_from_Head  true
    storage.type    filesystem

[OUTPUT]
    Name            forward
    Match           app.*
    Host            127.0.0.1
    Port            24224
    Retry_Limit     False
`;
  const back = `[SERVICE]
    HTTP_Server     On
    HTTP_Port       2021
    storage.path    ${dir}/flb-storage-back

[INPUT]
    Name            forward
    Listen          0.0.0.0
    Port            24225
    Tag_Prefix      tenx.
    storage.type    filesystem

[OUTPUT]
    Name            file
    Match           tenx.app.logs
    Path            ${PH_FOLDER_B}
    File            ${file}
    Format          template
    Template        {log}

[OUTPUT]
    Name            file
    Match           tenx.tenx-template
    Path            ${PH_FOLDER_B}
    File            templates.log
    Format          plain
`;
  const inputs = `[monitor://${PH_FOLDER_B}/${file}]
index = ${index}
sourcetype = tenx_encoded
_meta = tenx_sourcetype::${sourcetype}

[monitor://${PH_FOLDER_B}/templates.log]
index = tenx_dml
sourcetype = tenx_dml_raw_json
`;
  return {
    front: { path: '/opt/tenx/fluent-bit/fluent-bit.conf', language: 'ini', contents: front },
    back: { path: '/opt/tenx/fluent-bit-back/fluent-bit.conf', language: 'ini', contents: back },
    inputs: { path: '/opt/splunkforwarder/etc/apps/tenx_relay/local/inputs.conf', language: 'ini', contents: inputs },
  };
}

function perHostParts(opts: SplunkUfPlanOptions): SplunkUfPlanParts {
  const log = opts.logPath ?? PH_DEFAULT_LOG;
  const { dir, file } = splitPath(log);
  const index = opts.compactIndex ?? PH_DEFAULT_INDEX;
  const files = perHostFiles(opts);
  const relayed = `${PH_FOLDER_B}/${file}`;
  const install: PlanStep[] = [
    {
      title: 'Prepare Splunk',
      rationale:
        `On the indexers, create the index \`tenx_dml\` for template records and the compact index \`${index}\`, leaving out the compact index when it exists. ` +
        `${INDEX_FILES_WHERE} ` +
        `Install the Log10x App on the search heads and on the instances that parse the events, the indexers or the heavy forwarder the Universal Forwarder sends to, as its page shows: ${SPLUNK_APP_SETUP_URL}`,
      files: indexFiles(['tenx_dml', index]),
      commands: ['/opt/splunk/bin/splunk restart'],
    },
    {
      title: 'Write the Fluent Bit files on each host',
      rationale:
        `The first Fluent Bit reads \`${log}\` and hands each line to the Receiver. ` +
        `The second writes the compact events to \`${relayed}\` and the template records to \`${PH_FOLDER_B}/templates.log\`. ` +
        `With \`Read_from_Head true\` the first Fluent Bit reads the whole file once, from its start, including any lines the forwarder has already sent raw.`,
      files: [files.front, files.back],
      commands: [`mkdir -p ${PH_FOLDER_B} /opt/tenx/fluent-bit /opt/tenx/fluent-bit-back`],
    },
    {
      title: 'Stop the forwarder reading the log',
      rationale:
        `Before the containers start, stop the forwarder's own monitor of \`${log}\`, so the forwarder no longer sends it raw. ` +
        'The btool command lists every monitor stanza with the file that sets it. ' +
        'Set `disabled = 1` on a stanza for the log file itself. ' +
        `A stanza for a folder above it, or a wildcard that matches it, keeps its other files: add \`${blacklistRegex(log)}\` to its \`blacklist\`. The pattern also takes the log's rotated copies named like ${rotatedNames(file)}, with or without \`.gz\`, the Fluent Bit tail database beside it and the Fluent Bit buffers in its folder. ` +
        `Add the same pattern to a stanza for \`/var/log\` or another folder above \`${PH_FOLDER_B}\`, so the forwarder reads the second folder only through step 5. ` +
        'Then restart the forwarder.',
      commands: [
        "/opt/splunkforwarder/bin/splunk btool inputs list --debug | grep -F '[monitor://'",
        '/opt/splunkforwarder/bin/splunk restart',
      ],
    },
    {
      title: 'Start Fluent Bit and the Receiver on each host',
      rationale:
        'Start the Fluent Bit that writes the second folder first, then the Receiver and the Fluent Bit that reads the log, both in its network. ' +
        'Those two join the network `tenx-fluentbit-back` has when they start, so restart them whenever `tenx-fluentbit-back` restarts; the probe `one network` shows when they need it.',
      commands: [
        `docker run -d --restart unless-stopped --name tenx-fluentbit-back \\\n  -v /opt/tenx/fluent-bit-back:/fluent-bit/etc:ro -v ${dir}:${dir} -v ${PH_FOLDER_B}:${PH_FOLDER_B} ${FLUENT_BIT_IMAGE}`,
        `docker run -d --restart unless-stopped --name tenx-receiver --network container:tenx-fluentbit-back ${EDGE_MANIFEST_IMAGE} \\\n  ${receiverArgs(opts.fieldProfile)}`,
        `docker run -d --restart unless-stopped --name tenx-fluentbit --network container:tenx-fluentbit-back \\\n  -v /opt/tenx/fluent-bit:/fluent-bit/etc:ro -v ${dir}:${dir} ${FLUENT_BIT_IMAGE}`,
      ],
    },
    {
      title: 'Monitor the second folder with the Universal Forwarder',
      rationale:
        'Add both files of the second folder and restart the forwarder. ' +
        'The forwarder reads a file once its size reaches 256 bytes.',
      files: [files.inputs],
      commands: ['/opt/splunkforwarder/bin/splunk restart'],
    },
  ];
  const verify: VerifyProbe[] = [
    {
      name: 'containers',
      question: 'Do the two Fluent Bit containers and the Receiver run? The count is 3.',
      commands: [
        "docker ps --filter name=tenx- --filter status=running --format '{{.Names}}' | grep -cxE 'tenx-fluentbit|tenx-receiver|tenx-fluentbit-back'",
      ],
      expectOutput: '^3\\s*$',
      timeoutSec: 60,
    },
    {
      name: 'one network',
      question: 'Do the three containers run in one network? Run it with sudo; the output is one line, 3 and the network.',
      commands: [
        `sudo sh -c 'for c in tenx-fluentbit-back tenx-receiver tenx-fluentbit; do readlink /proc/$(docker inspect -f "{{.State.Pid}}" $c)/ns/net; done' | sort | uniq -c`,
      ],
      expectOutput: '^\\s*3 net:\\[[0-9]+\\]\\s*$',
      timeoutSec: 60,
    },
    {
      name: 'second folder',
      question: 'Does the second folder receive compact events and template records? The last lines start with `~`.',
      commands: [`tail -n 2 ${relayed}`, `wc -l ${relayed} ${PH_FOLDER_B}/templates.log`],
      expectOutput: '^~',
      timeoutSec: 120,
    },
    {
      name: 'compact events',
      question: 'Are the compact events indexed? Run on a search head; the count is above 0.',
      commands: [`/opt/splunk/bin/splunk search '| tstats count where index=${index} sourcetype=tenx_encoded' -earliest_time 0`],
      expectOutput: COUNT_ABOVE_ZERO,
      timeoutSec: 600,
    },
    {
      name: 'expansion',
      question: 'Does `tx` expand them? Run on a search head; the count of expanded events is above 0.',
      commands: [
        `/opt/splunk/bin/splunk search 'index=${index} sourcetype=tenx_encoded \`tx\` | head 100 | where NOT match(_raw, "^~") | stats count' -earliest_time 0`,
      ],
      expectOutput: COUNT_ABOVE_ZERO,
      timeoutSec: 600,
    },
    {
      name: 'raw monitor off',
      question: `Has the forwarder stopped sending \`${log}\` raw? Run on a search head once step 3 is ten minutes old; the count is 0.`,
      commands: [`/opt/splunk/bin/splunk search '| tstats count where index=* source="${log}"' -earliest_time -5m`],
      expectOutput: COUNT_ZERO,
      timeoutSec: 900,
    },
  ];
  const teardown: PlanStep[] = [
    {
      title: 'Stop reading the log through Log10x',
      rationale: `Stop the Fluent Bit that reads \`${log}\`, and wait until the files of \`${PH_FOLDER_B}\` stop growing.`,
      commands: ['docker stop tenx-fluentbit'],
    },
    {
      title: 'Give the log back to the forwarder',
      rationale:
        `Remove the app \`tenx_relay\` from the Universal Forwarder, undo the change of step 3 to its monitor of \`${log}\`, then restart it. ` +
        'Remove the containers and the files of the second folder. ' +
        `The forwarder may resume \`${log}\` where it stopped in step 3 of the install and send raw the lines written since, which Splunk already holds compact. ` +
        `To check, run \`| tstats count where index=* source="${log}"\` over the time the relay ran: a count above 0 means those lines are indexed twice, and the search misses lines whose timestamp Splunk cannot parse. ` +
        'Someone with the `delete` capability can remove such lines from the raw index.',
      commands: [
        '/opt/splunkforwarder/bin/splunk remove app tenx_relay',
        '/opt/splunkforwarder/bin/splunk restart',
        'docker rm -f tenx-fluentbit tenx-receiver tenx-fluentbit-back',
        `rm -rf ${PH_FOLDER_B} /opt/tenx/fluent-bit /opt/tenx/fluent-bit-back ${dir}/flb-storage ${dir}/flb-storage-back ${log}.db ${log}.db-shm ${log}.db-wal`,
      ],
    },
  ];
  return {
    hosts: 'Linux hosts that run the Splunk Universal Forwarder, each with Docker',
    notes: [
      `Each host runs Fluent Bit and the Receiver beside its Universal Forwarder: ${SPLUNK_UF_DOC_URL}`,
      'The plan reads one log file. Each further file takes its own `tail` input and `file` output, and a source of another field profile takes its own set of containers.',
      `Rotate the files of \`${PH_FOLDER_B}\` with the host's log rotation, as for the application's log.`,
      'On each host the heavy forwarder\'s index-time rules (index overrides, masks, `nullQueue` filters, index-time fields) do not apply to compact events. ' +
        `To keep them, place the Receiver beside the heavy forwarder: ${SPLUNK_UF_HF_DOC_URL}`,
    ],
    install,
    verify,
    teardown,
  };
}

// ── Beside a heavy forwarder ──

const HF_DEFAULT_SOURCETYPE = 'XmlWinEventLog';
const HF_DEFAULT_INDEX = '<index>';
const HF_ROUTE_APP = '/opt/splunk/etc/apps/tenx_route/local';

/** The folder and tag name of a sourcetype: `win` for Windows XML, as the recipe names it. */
export function hfSourceName(sourcetype: string): string {
  if (sourcetype === 'XmlWinEventLog') return 'win';
  return sourcetype.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'src';
}

/** Sourcetypes a Windows Universal Forwarder sends before the Windows add-on renames them on the heavy forwarder. */
const HF_RECEIVED_SOURCETYPES: Record<string, string> = {
  XmlWinEventLog: 'XmlWinEventLog:Security',
  WinEventLog: 'WinEventLog:Security',
};

export function heavyForwarderFiles(opts: Omit<SplunkUfPlanOptions, 'placement'> = {}): {
  outputs: PlanFile;
  props: PlanFile;
  transforms: PlanFile;
  inputs: PlanFile;
  fluentBit: PlanFile;
  parsers: PlanFile;
  fluentBitBack: PlanFile;
  cleanScript: PlanFile;
  cron: PlanFile;
} {
  const sourcetype = opts.sourcetype ?? HF_DEFAULT_SOURCETYPE;
  const index = opts.compactIndex ?? HF_DEFAULT_INDEX;
  const name = hfSourceName(sourcetype);
  const minutes = opts.cleanupMinutes ?? 1440;
  const outputs = `[rfs:tenx]
path = file:///opt/tenx/rfs
format = ndjson
compression = none
partitionBy = day, sourcetype
batchTimeout = 5
fs.timeBeforeClosingFileSecs = 30
`;
  const stanzas = [sourcetype, ...(HF_RECEIVED_SOURCETYPES[sourcetype] ? [HF_RECEIVED_SOURCETYPES[sourcetype]] : [])];
  const props = stanzas.map((s) => `[${s}]\nTRANSFORMS-zzz_tenx = tenx_route_file\n`).join('\n');
  const transforms = `[tenx_route_file]
INGEST_EVAL = $pd:_destinationKey$=if(index=="${index}" AND isnull(tenx_sourcetype), "rfs:tenx", null())
`;
  const inputs = `[monitor:///opt/tenx/compact/events/${name}]
sourcetype = tenx_encoded
index = ${index}
crcSalt = <SOURCE>

[monitor:///opt/tenx/compact/templates]
sourcetype = tenx_dml_raw_json
index = tenx_dml
crcSalt = <SOURCE>
`;
  const fluentBit = `[SERVICE]
    Flush                      1
    Parsers_File               /fluent-bit/etc/parsers.conf
    HTTP_Server                On
    HTTP_Port                  2020
    storage.path               /opt/tenx/fluent-bit-state/storage
    storage.sync               normal
    storage.backlog.mem_limit  16M

[INPUT]
    Name               tail
    Path               /opt/tenx/rfs/*/*/*/sourcetype=${sourcetype}/*.ndjson
    Tag                rfs.${name}.*
    Parser             json
    Read_from_Head     true
    Refresh_Interval   1
    Buffer_Chunk_Size  64k
    Buffer_Max_Size    4M
    DB                 /opt/tenx/fluent-bit-state/tail_${name}.db
    Mem_Buf_Limit      16MB
    storage.type       filesystem

[OUTPUT]
    Name         forward
    Match        rfs.${name}.*
    Host         127.0.0.1
    Port         24224
    Retry_Limit  False
`;
  const parsers = `[PARSER]
    Name    json
    Format  json
`;
  const fluentBitBack = `[SERVICE]
    Flush                      1
    HTTP_Server                On
    HTTP_Port                  2021
    storage.path               /opt/tenx/fluent-bit-state/storage-back
    storage.sync               normal
    storage.backlog.mem_limit  16M

[INPUT]
    Name          forward
    Listen        0.0.0.0
    Port          24225
    Tag_Prefix    tenx.
    storage.type  filesystem

[OUTPUT]
    Name         file
    Match        tenx.rfs.${name}.*
    Path         /opt/tenx/compact/events/${name}
    Format       plain
    Mkdir        On
    Retry_Limit  False

[OUTPUT]
    Name         file
    Match        tenx.tenx-template
    Path         /opt/tenx/compact/templates
    File         templates.ndjson
    Format       plain
    Mkdir        On
    Retry_Limit  False
`;
  const cleanScript = `curl -sk -K /opt/tenx/splunk-auth \\
  "https://localhost:8089/services/admin/inputstatus/TailingProcessor:FileStatus?output_mode=json" |
  python3 -c 'import json, sys
for path, status in json.load(sys.stdin)["entry"][0]["content"]["inputs"].items():
    if status.get("type") == "finished reading":
        print(path)' > /opt/tenx/compact-finished.txt
find /opt/tenx/compact -type f -mmin +"$MINUTES" | grep -Fx -f /opt/tenx/compact-finished.txt |
  while read -r f; do rm -f "$f"; done
`;
  const cron = `*/10 * * * * root find /opt/tenx/rfs -name '*.ndjson' -mmin +${minutes} -delete
*/10 * * * * root MINUTES=${minutes} sh /opt/tenx/compact-clean.sh
`;
  return {
    outputs: { path: `${HF_ROUTE_APP}/outputs.conf`, language: 'ini', contents: outputs },
    props: { path: `${HF_ROUTE_APP}/props.conf`, language: 'ini', contents: props },
    transforms: { path: `${HF_ROUTE_APP}/transforms.conf`, language: 'ini', contents: transforms },
    inputs: { path: `${HF_ROUTE_APP}/inputs.conf`, language: 'ini', contents: inputs },
    fluentBit: { path: '/opt/tenx/fluent-bit/fluent-bit.conf', language: 'ini', contents: fluentBit },
    parsers: { path: '/opt/tenx/fluent-bit/parsers.conf', language: 'ini', contents: parsers },
    fluentBitBack: { path: '/opt/tenx/fluent-bit-back/fluent-bit.conf', language: 'ini', contents: fluentBitBack },
    cleanScript: { path: '/opt/tenx/compact-clean.sh', language: 'bash', contents: cleanScript },
    cron: { path: '/etc/cron.d/tenx-rfs', language: 'conf', contents: cron },
  };
}

function heavyForwarderParts(opts: SplunkUfPlanOptions): SplunkUfPlanParts {
  const sourcetype = opts.sourcetype ?? HF_DEFAULT_SOURCETYPE;
  const index = opts.compactIndex ?? HF_DEFAULT_INDEX;
  const name = hfSourceName(sourcetype);
  const minutes = opts.cleanupMinutes ?? 1440;
  const f = heavyForwarderFiles(opts);
  const receiver = `tenx-receiver-${name}`;
  const install: PlanStep[] = [
    {
      title: 'Prepare the indexers and the search head',
      rationale:
        `On the indexers, create the index \`tenx_dml\` for template records. The compact events stay in \`${index}\`, the index the forwarders give the events. ` +
        `${INDEX_FILES_WHERE} ` +
        'Create `tenx_dml` on the search head as well, with the first file, since the app writes copies of the templates there. ' +
        `Install the Log10x App on the search head as its page shows: ${SPLUNK_APP_SETUP_URL}`,
      files: indexFiles(['tenx_dml']),
      commands: ['/opt/splunk/bin/splunk restart'],
    },
    {
      title: 'Install the Log10x App\'s _indexers package on the heavy forwarder',
      rationale:
        'Run `slim partition` on a clean copy of the app package and install its `_indexers` package on the heavy forwarder: ' +
        `${APP_TIERS_URL}. The package carries the rule that reads the compact folder back.`,
      commands: [],
    },
    {
      title: 'Write the Fluent Bit files on the heavy forwarder\'s host',
      rationale:
        `The first Fluent Bit reads the files the heavy forwarder writes for \`${sourcetype}\` under \`/opt/tenx/rfs\` and hands each event to the Receiver. ` +
        `The second writes what comes back to \`/opt/tenx/compact/events/${name}\`, one JSON line per event, and the template records to \`/opt/tenx/compact/templates\`.`,
      files: [f.fluentBit, f.parsers, f.fluentBitBack],
      commands: [`mkdir -p /opt/tenx/fluent-bit /opt/tenx/fluent-bit-back /opt/tenx/fluent-bit-state /opt/tenx/compact/events/${name} /opt/tenx/compact/templates`],
    },
    {
      title: 'Start Fluent Bit and the Receiver on the heavy forwarder\'s host',
      rationale:
        'Start the Fluent Bit that writes the second folder first, then the Receiver and the Fluent Bit that reads the files, both in its network. ' +
        'Restart those two whenever `tenx-fluentbit-back` restarts.',
      commands: [
        `docker run -d --name tenx-fluentbit-back \\\n  -v /opt/tenx/fluent-bit-back:/fluent-bit/etc:ro -v /opt/tenx/fluent-bit-state:/opt/tenx/fluent-bit-state \\\n  -v /opt/tenx/compact:/opt/tenx/compact ${FLUENT_BIT_IMAGE}`,
        `docker run -d --name ${receiver} --network container:tenx-fluentbit-back ${EDGE_MANIFEST_IMAGE} \\\n  ${receiverArgs(opts.fieldProfile, ['fluentbitInputPort 24224', 'fluentbitOutputHost 127.0.0.1', 'fluentbitOutputPort 24225', 'fluentbitInputMessageField event'])}`,
        `docker run -d --name tenx-fluentbit --network container:tenx-fluentbit-back \\\n  -v /opt/tenx/fluent-bit:/fluent-bit/etc:ro -v /opt/tenx/fluent-bit-state:/opt/tenx/fluent-bit-state \\\n  -v /opt/tenx/rfs:/opt/tenx/rfs:ro ${FLUENT_BIT_IMAGE}`,
      ],
    },
    {
      title: 'Route the sourcetype to the file destination and read the compact folder',
      rationale:
        `In an app on the heavy forwarder, beside its existing \`[tcpout]\` groups, the route writes the events of \`${sourcetype}\` in \`${index}\` to \`/opt/tenx/rfs\`, and the monitors read the compact events and template records back. ` +
        'Restart the heavy forwarder. Splunk writes the folders under `/opt/tenx/rfs` for the user it runs as, so Fluent Bit runs as root.',
      files: [f.outputs, f.props, f.transforms, f.inputs],
      commands: ['/opt/splunk/bin/splunk restart'],
    },
    {
      title: 'Delete the files that have been read',
      rationale:
        `The jobs run every ten minutes and delete files older than ${minutes} minutes, the second job only those the heavy forwarder reports as finished reading. ` +
        'Keep the minutes above the longest time the Receiver may be stopped. ' +
        'Write the heavy forwarder\'s admin login to `/opt/tenx/splunk-auth` as `user = "admin:<password>"`, readable by root only.',
      files: [f.cleanScript, f.cron],
      commands: ['install -m 600 -o root /dev/null /opt/tenx/splunk-auth'],
    },
  ];
  const verify: VerifyProbe[] = [
    {
      name: 'containers',
      question: 'Do the two Fluent Bit containers and the Receiver run?',
      commands: ["docker ps --filter name=tenx- --format '{{.Names}} {{.Status}}'"],
      expectOutput: `${receiver} Up`,
      timeoutSec: 60,
    },
    {
      name: 'file destination',
      question: `Does the heavy forwarder write the events of \`${sourcetype}\` to the file destination?`,
      commands: [`find /opt/tenx/rfs -path '*sourcetype=${sourcetype}*' -name '*.ndjson' | head -3`],
      expectOutput: '\\.ndjson',
      timeoutSec: 120,
    },
    {
      name: 'compact folder',
      question: 'Do compact events and template records reach the second folder?',
      commands: [`find /opt/tenx/compact -type f | head -5`, `cat /opt/tenx/compact/events/${name}/* | wc -l`],
      timeoutSec: 120,
    },
    {
      name: 'splunk',
      question: 'Are the compact events indexed, and does `tx` expand them? Run on the search head.',
      commands: [
        `/opt/splunk/bin/splunk search '| tstats count where index=${index} by sourcetype' -earliest_time 0`,
        `/opt/splunk/bin/splunk search 'index=${index} \`tx\` | head 5 | table _raw' -earliest_time 0`,
      ],
      timeoutSec: 600,
    },
  ];
  const teardown: PlanStep[] = [
    {
      title: 'Stop the route',
      rationale:
        `Remove the route from the heavy forwarder and restart it. \`${sourcetype}\` then goes to the indexers raw, and no new file reaches \`/opt/tenx/rfs\`.`,
      commands: [`rm ${HF_ROUTE_APP}/props.conf`, '/opt/splunk/bin/splunk restart'],
    },
    {
      title: 'Remove Fluent Bit, the Receiver and the app',
      rationale:
        `Once the files in \`/opt/tenx/compact/events/${name}\` stop changing and the heavy forwarder reports them as finished reading, remove the containers, the jobs and the route app. ` +
        'Keep the Log10x App on the search head for the compact events already indexed.',
      commands: [
        `docker rm -f tenx-fluentbit ${receiver} tenx-fluentbit-back`,
        'rm -f /etc/cron.d/tenx-rfs /opt/tenx/splunk-auth',
        `rm -rf ${HF_ROUTE_APP.replace(/\/local$/, '')}`,
        '/opt/splunk/bin/splunk restart',
      ],
    },
  ];
  return {
    hosts: 'the Linux host of a heavy forwarder that Universal Forwarders send to, with Docker and Python 3.9 or later',
    notes: [
      `The Receiver runs beside the heavy forwarder, and the Universal Forwarders stay as they are: ${SPLUNK_UF_HF_DOC_URL}`,
      'The heavy forwarder\'s own index-time rules apply before compaction. Every other event goes to the indexers unchanged.',
      `The plan routes one sourcetype. Further sourcetypes, several sources of one sourcetype and a sourcetype an add-on renames take the steps in "Choose the sourcetypes" of the docs.`,
      `To index each compact event under its original sourcetype for data models, see ${ORIGINAL_SOURCETYPE_URL}`,
    ],
    install,
    verify,
    teardown,
  };
}

/** The docs recipe of a placement as plan steps, with the given values filled in. */
export function splunkUfRecipe(opts: SplunkUfPlanOptions): SplunkUfPlanParts {
  return opts.placement === 'per-host' ? perHostParts(opts) : heavyForwarderParts(opts);
}

/** The plan parts the wizard returns for a placement, or undefined when it writes no files for it. */
export function splunkUfPlanParts(opts: SplunkUfPlanOptions): SplunkUfPlanParts | undefined {
  return SPLUNK_UF_PLACEMENTS_WITH_PLAN.has(opts.placement) ? splunkUfRecipe(opts) : undefined;
}

/** The docs anchor of a placement. */
export function splunkUfPlacementUrl(placement: SplunkUfPlacement): string {
  return placement === 'per-host' ? SPLUNK_UF_DOC_URL : SPLUNK_UF_HF_DOC_URL;
}
