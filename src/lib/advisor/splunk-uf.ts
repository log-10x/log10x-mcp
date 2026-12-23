/**
 * The Receiver for hosts that run the Splunk Universal Forwarder, in the two
 * placements of the docs: on each host, through the pipe add-on or as a file
 * relay, or beside a heavy forwarder.
 *
 * Source of truth: modules pipelines/run/modules/input/forwarder/splunkUF/doc.md
 * (published at SPLUNK_UF_DOC_URL). The files below are that recipe with the
 * user's values filled in; with the recipe's own values they are equal to its
 * blocks. Fluent Bit and the Receiver run as containers on the host, the
 * Receiver on the pinned edge image.
 */

import type { HandEdit, PlanFile, PlanStep, VerifyProbe } from './types.js';
import {
  APP_TIERS_URL,
  createIndexesAction,
  cloudTeardownStep,
  cloudTemplateTeardownStep,
  createTemplateIndexAction,
  handActionStep,
  installAppAction,
  setMacroAction,
  splunkDeploymentProblem,
  webProbe,
  type SplunkDeployment,
} from './splunk-deployment.js';
import { splunkResultProbe } from './splunk-hec-plan.js';
import { fieldProfileModule, type SplunkFieldProfile } from './cribl.js';
import { EDGE_MANIFEST_IMAGE } from '../runtime-image.js';

export const SPLUNK_UF_PLACEMENTS = ['per-host', 'heavy-forwarder'] as const;
export type SplunkUfPlacement = (typeof SPLUNK_UF_PLACEMENTS)[number];

export const SPLUNK_UF_ROUTES = ['pipe', 'file-relay'] as const;
export type SplunkUfRoute = (typeof SPLUNK_UF_ROUTES)[number];
export const SPLUNK_UF_DEFAULT_ROUTE: SplunkUfRoute = 'pipe';

/** The per-host routes as a caller shows them. */
export const SPLUNK_UF_ROUTE_CHOICES: ReadonlyArray<{ value: SplunkUfRoute; label: string; description: string }> = [
  {
    value: 'pipe',
    label: 'Log10x add-on',
    description: 'On a Linux host, the Log10x add-on reads the log, passes each line through the Receiver and gives the compact events to the Universal Forwarder.',
  },
  {
    value: 'file-relay',
    label: 'File relay',
    description: 'Fluent Bit writes the compact events to a second folder, which the Universal Forwarder monitors.',
  },
];

/** Why a value cannot be the per-host route, or undefined when it can. */
export function splunkUfRouteProblem(route: string): string | undefined {
  if ((SPLUNK_UF_ROUTES as readonly string[]).includes(route)) return undefined;
  return `${JSON.stringify(route)} is not a route of the per-host plan: use \`pipe\` for the Log10x add-on or \`file-relay\` for a second folder.`;
}

/** Why a placement has no plan for the place Splunk runs, or undefined when it has one. */
export function splunkUfDeploymentProblem(_placement: SplunkUfPlacement, deployment: string): string | undefined {
  return splunkDeploymentProblem(deployment) || undefined;
}

export const SPLUNK_UF_HOST_OS = ['linux', 'windows'] as const;
export type SplunkUfHostOs = (typeof SPLUNK_UF_HOST_OS)[number];

export const SPLUNK_UF_DOC_URL = 'https://doc.log10x.com/run/input/forwarder/splunkUF/';
export const SPLUNK_UF_FILE_RELAY_DOC_URL = `${SPLUNK_UF_DOC_URL}#file-relay`;
export const SPLUNK_UF_HF_DOC_URL = `${SPLUNK_UF_DOC_URL}#receiver-beside-a-heavy-forwarder`;
const SPLUNK_APP_SETUP_URL = 'https://doc.log10x.com/apps/receiver/compact/splunk/';
const ORIGINAL_SOURCETYPE_URL =
  'https://github.com/log-10x/splunk-app/blob/main/tenx-for-splunk/README.md#compact-events-under-the-original-sourcetype';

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
  /** Per-host: how the compact events reach the Universal Forwarder. The pipe add-on when left out. */
  route?: SplunkUfRoute;
  /** Where Splunk runs. When left out, the index step holds the files of a standalone instance and of an indexer cluster. */
  splunkDeployment?: SplunkDeployment;
  /** Per-host: the Splunk index of the compact events. Heavy forwarder: the index the forwarders give the chosen sourcetype. */
  compactIndex?: string;
  /** Per-host: the sourcetype the events have when sent raw. Heavy forwarder: the sourcetype routed to the Receiver. */
  sourcetype?: string;
  /** Per-host: the application's log file (in folder A). */
  logPath?: string;
  /** Per-host: test with the public sample log, downloaded to its own folder, in place of `logPath`. */
  sampleLog?: boolean;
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

/** Restarts Splunk on a host as the user that owns its files, from a root terminal or through sudo. */
const restartAsOwner = (home: string): string => `sudo -H -u "$(stat -c %U ${home}/var)" ${home}/bin/splunk restart`;
const RESTART_HF = restartAsOwner('/opt/splunk');
const RESTART_UF = restartAsOwner('/opt/splunkforwarder');

const STANDALONE = 'Standalone instance';
const CLUSTER_MANAGER = 'Indexer cluster, on the cluster manager';

/** The indexes as a standalone instance's file and as the cluster manager's, whose `repFactor = auto` makes the peers replicate them. */
function indexFiles(indexes: string[]): PlanFile[] {
  return [
    { path: '/opt/splunk/etc/apps/tenx_indexes/local/indexes.conf', language: 'ini', contents: indexesConf(indexes, false), label: STANDALONE },
    { path: '/opt/splunk/etc/manager-apps/tenx_indexes/local/indexes.conf', language: 'ini', contents: indexesConf(indexes, true), label: CLUSTER_MANAGER },
  ];
}

/** The files or commands of the place Splunk runs, or of both when the caller names none. */
function ofDeployment<T extends { label?: string }>(all: T[], deployment: SplunkDeployment | undefined): T[] {
  if (deployment === undefined) return all;
  return all.filter((x) => x.label === (deployment === 'indexer-cluster' ? CLUSTER_MANAGER : STANDALONE));
}

const INDEX_FILES_COMMANDS = [
  { label: STANDALONE, commands: ['/opt/splunk/bin/splunk restart'] },
  { label: CLUSTER_MANAGER, commands: ['/opt/splunk/bin/splunk apply cluster-bundle --answer-yes'] },
];

/** What the Receiver is, before any step or check names it. */
function receiverIntro(where: string): string[] {
  return [
    `# The Log10x Receiver, a container that runs ${where}, turns each event into a compact event: a short template id and the event's own values.`,
    '# A template is the text that all events of one kind share. The Receiver sends it as a template record, which goes to the index tenx_dml.',
    `# Run the Splunk commands below as the user Splunk runs as, and the commands on the host of the ${where.replace(/^beside the /, '')} as root.`,
    '# Where systemd runs Splunk, restart its unit, Splunkd or SplunkForwarder, in place of each splunk restart of the plan.',
  ];
}

const SEARCH_HEAD = 'Search head, or the standalone instance';

/** The Log10x App and its `tenx-events` macro on the search head. */
function searchHeadGroup(index: string, before: string[], after: string[]): { label: string; commands: string[] } {
  return {
    label: SEARCH_HEAD,
    commands: [
      ...before,
      '# Download the Log10x App package from Splunkbase and save it as /tmp/tenx-for-splunk.tgz, then run the command below, which asks for the Splunk admin login.',
      "# After the restart, in Splunk Web, Settings > Advanced search > Search macros, set the Log10x App's tenx-events macro to:",
      `#    index=${index} (sourcetype::tenx_encoded OR tenx_sourcetype::*)`,
      "#    The app's tx macro, dashboards and Field Replay read only the compact events this macro selects. Where it already names another index, keep that one and add this one with OR.",
      ...after,
      `# The rest of the app's setup: ${SPLUNK_APP_SETUP_URL}`,
      '/opt/splunk/bin/splunk install app /tmp/tenx-for-splunk.tgz -update 1 && /opt/splunk/bin/splunk restart',
    ],
  };
}

const expansionQuestion = (where: string): string =>
  'Does the `tx` search macro return the original events? ' +
  `Run it on ${where}; the count of expanded events is above 0. The Log10x App's macro rebuilds the original events from the compact ones.`;

const CLOUD_EXPANSION_QUESTION =
  "Does the `tx` search macro return the original events? Run the search in Splunk Web. The Log10x App's macro rebuilds the original events from the compact ones.";
const CLOUD_EXPANSION_EXPECT =
  'One row whose `count` is above 0. The app loads new templates every five minutes, so run the search again after five minutes when the count is 0.';

const INDEX_FILES_WHERE_CHOSEN: Partial<Record<SplunkDeployment, string>> = {
  standalone: 'Write the file on the instance and restart it.',
  'indexer-cluster':
    'Write the file on the cluster manager (`master-apps` before Splunk 9.0), where `repFactor = auto` makes the peers replicate the indexes, ' +
    'and push the configuration bundle; the manager restarts the peers when the bundle needs it.',
};

const INDEX_FILES_WHERE =
  'Write the first file on a standalone instance and restart it. ' +
  'On an indexer cluster, write the second file on the cluster manager instead (`master-apps` before Splunk 9.0), where `repFactor = auto` makes the peers replicate the indexes, ' +
  'and push the configuration bundle from the cluster manager; the manager restarts the peers when the bundle needs it. ' +
  'On Splunk Cloud, create the indexes in Splunk Web or with the Admin Config Service.';

// ── Per-host file relay ──

const PH_DEFAULT_LOG = '/var/log/app/app.log';
const PH_DEFAULT_INDEX = 'your_logs_index';
const PH_DEFAULT_SOURCETYPE = 'your:original:sourcetype';
const PH_FOLDER_B = '/var/log/tenx';

const onCloud = (opts: Pick<SplunkUfPlanOptions, 'splunkDeployment'>): boolean => opts.splunkDeployment === 'splunk-cloud';

/** What a forwarder needs before it can send to a stack, as the comment that opens the commands for its host. */
const sendsToStack = (opts: SplunkUfPlanOptions, forwarder: string): string[] =>
  !onCloud(opts) ? [] : [`# The ${forwarder} must already send to the stack through the stack's forwarder credentials package, the app downloaded from the Universal Forwarder page of Splunk Web.`];

/** The Splunk side of the per-host plans on Splunk Cloud. The forwarder keeps the credentials it sends to the stack with. */
function cloudPrepareStep(index: string): PlanStep {
  return handActionStep({
    title: 'Prepare Splunk',
    rationale:
      'Splunk needs two indexes and the Log10x App before the Universal Forwarder sends compact events to it. ' +
      'Set them up in Splunk Web as an admin of the stack. ' +
      'The forwarder sends with the credentials it already has for the stack, so no HEC token is needed. ' +
      `Where it sends through a heavy forwarder, install the app on that one too: ${APP_TIERS_URL}`,
    actions: [createIndexesAction(index), installAppAction(), setMacroAction(index)],
  });
}

const CLOUD_NOTES = [
  'Run the commands on each host as root. Where systemd runs the Universal Forwarder, restart its unit, SplunkForwarder, in place of each splunk restart of the plan.',
];
const CLOUD_SCOPE = 'The Splunk side of this plan has been run on a Splunk Cloud trial stack of one node, and the forwarder side against a standalone Splunk Enterprise instance.';
const CLOUD_SCOPE_ONE_LOG = 'The install and the removal of this plan have been run on a Linux host against a Splunk Cloud trial stack of one node.';

/** Selects compact events by the indexed field each of them carries, whichever sourcetype the app indexes them under. */
const COMPACT_EVENTS = 'tenx_sourcetype=*';

/** Selects the raw events of a log. Its compact events carry the same source, and the original sourcetype where the app's transform sets it. */
const rawEvents = (log: string): string => `index=* NOT ${COMPACT_EVENTS} source="${log}"`;

/** What the forwarder's own monitor does when a per-host plan is removed, and how to find the lines it sends twice. */
const sentTwice = (log: string, ran: string): string =>
  `The monitor resumes \`${log}\` where it stopped when the install turned it off and sends raw the lines written since, which Splunk already holds compact. ` +
  'Those lines are then indexed twice, and the second copy counts as ingest. ' +
  `To find the raw copies, run \`| tstats count where ${rawEvents(log)}\` over the time ${ran} ran; the search misses lines whose timestamp Splunk cannot parse. ` +
  'A user with the `delete_by_keyword` capability, which Splunk grants through the `can_delete` role and not to admin, can remove such lines from search with `| delete`. ' +
  'They stay on disk: `| delete` frees no disk space and does not undo the license usage of their indexing.';

/** The check that the raw log no longer reaches Splunk. */
function rawMonitorOff(opts: SplunkUfPlanOptions, log: string): VerifyProbe {
  const where = rawEvents(log);
  const first = 'Has the forwarder stopped sending the log raw?';
  if (onCloud(opts)) {
    return webProbe({
      name: 'raw monitor off',
      question: `${first} Run the search in Splunk Web ten minutes after the forwarder restart.`,
      searches: [{ search: `| tstats count where ${where} earliest=-5m`, expect: `One row whose \`count\` is 0: no raw event of \`${log}\` arrived in the last five minutes. A log that wrote nothing in that time also gives 0, so run the search while the log is being written.` }],
      timeoutSec: 900,
    });
  }
  return {
    name: 'raw monitor off',
    question: `${first} Run it on a search head ten minutes after the forwarder restart; the count of raw events from \`${log}\` is 0. A log that wrote nothing in the last five minutes also gives 0, so run the check while the log is being written.`,
    commands: [`/opt/splunk/bin/splunk search '| tstats count where ${where}' -earliest_time -5m`],
    expectOutput: COUNT_ZERO,
    timeoutSec: 900,
  };
}

/** The public sample log: Kubernetes container logs of the OpenTelemetry demo, one JSON record a line. */
const SAMPLE_URL = 'https://github.com/log-10x/config/releases/download/otel-sample-v1/otel-sample-200mb.log';
const SAMPLE_LINES = '197,430';
const SAMPLE_DATES =
  'Search the sample over All time: about two thirds of its lines carry dates of October 2025, and nearly all others have no timestamp and get the time they are indexed.';
const SAMPLE_FOLDER = '/opt/tenx-lab';
const SAMPLE_LOG = `${SAMPLE_FOLDER}/otel-sample.log`;
const SAMPLE_SOURCETYPE = '_json';
const SAMPLE_FIELD_PROFILE: SplunkFieldProfile = 'kubernetes-json';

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
    return `\`${path}\` is in \`${PH_FOLDER_B}\`, the folder the relay writes and the removal deletes.`;
  }
  if (path === '/opt/tenx' || path.startsWith('/opt/tenx/')) {
    return `\`${path}\` is in \`/opt/tenx\`, which holds the Fluent Bit files and which the removal deletes.`;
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

const LIST_MONITORS = [
  '# List every monitor with the file that sets it:',
  "/opt/splunkforwarder/bin/splunk btool inputs list --debug | grep -F '[monitor://'",
];

const escapeRegex = (s: string): string => s.replace(/[.^$|?*+()[\]{}\\]/g, '\\$&');

/** The parts of a Splunk `blacklist` regex that take a log and its rotated copies. */
function logPatterns(log: string): string[] {
  const { dir, file } = splitPath(log);
  const compressed = '(\\.(gz|bz2|xz))?$';
  const rotated = `(\\.[0-9]+|-[0-9]+(-[0-9]+)*)?${compressed}`;
  const dot = file.lastIndexOf('.');
  const numbered = dot > 0 ? [`^${escapeRegex(`${dir}/${file.slice(0, dot)}`)}\\.[0-9]+${escapeRegex(file.slice(dot))}${compressed}`] : [];
  return [`^${escapeRegex(log)}${rotated}`, ...numbered];
}

/**
 * A Splunk `blacklist` regex for the files the plan adds or relays: the log and its
 * rotated copies, the tail database beside it, the Fluent Bit buffers in its folder,
 * and the second folder.
 */
function blacklistRegex(log: string): string {
  const { dir } = splitPath(log);
  return [
    ...logPatterns(log),
    `^${escapeRegex(log)}\\.db(-wal|-shm)?$`,
    `^${escapeRegex(dir)}/flb-storage(-back)?/`,
    `^${PH_FOLDER_B}/`,
  ].join('|');
}

/** The rotated names of a log the blacklist covers, as examples. */
function rotatedNames(file: string): string {
  const dot = file.lastIndexOf('.');
  const names = [`\`${file}.1\``, `\`${file}-20261221\``, `\`${file}-2026-12-21\``];
  if (dot > 0) names.push(`\`${file.slice(0, dot)}.1${file.slice(dot)}\``);
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** `splunk add monitor` writes `disabled = false` into the stanza, and of two such lines Splunk applies the later one. */
const DISABLED_LINE = 'Where the stanza already has a `disabled` line, change that line, because Splunk applies the later of two.';

/** The edit that turns off the forwarder's own monitor of the log, as data beside the commands of its step. */
function stopMonitorEdit(log: string, pattern: string, around: Pick<HandEdit, 'before' | 'beforeLabel' | 'after'>, more: string[] = []): HandEdit {
  return {
    ...around,
    instruction: `Set \`disabled = 1\` in the forwarder's own monitor stanza for \`${log}\`.`,
    more: [
      `The list shows each stanza beside the file that sets it. ${DISABLED_LINE}`,
      'Where a stanza for a folder above the log, or one with a wildcard, takes the log together with other files, add this to its `blacklist` instead:',
      `\`${pattern}\``,
      ...more,
    ].join('\n\n'),
    afterLabel: 'Restart the forwarder',
  };
}

/** The edit that turns the monitor on again, as the comment that opens the removal. */
const undoMonitorEdit = (log: string): string =>
  `In the forwarder's own monitor of ${log}, undo the change that stopped it: remove disabled = 1, or the pattern added to blacklist.`;

/** The same edit as data, with the commands that follow it. */
function returnMonitorEdit(log: string, after: string[], afterLabel: string): HandEdit {
  return {
    before: [],
    beforeLabel: '',
    instruction: `In the forwarder's own monitor of \`${log}\`, undo the change that stopped it: remove \`disabled = 1\`, or the pattern added to \`blacklist\`.`,
    more: 'The stanza is the one the install changed. After its restart, the forwarder reads on from where the monitor stopped, so the lines written since then are sent again as original events.',
    after,
    afterLabel,
  };
}

/**
 * The values of a per-host plan, with the defaults for those not given. The sample log has its own
 * second folder, outside `/var/log`, where a monitor of the forwarder may already read.
 */
function perHostValues(opts: Omit<SplunkUfPlanOptions, 'placement'>) {
  const sample = opts.sampleLog === true;
  return {
    sample,
    log: sample ? SAMPLE_LOG : opts.logPath ?? PH_DEFAULT_LOG,
    index: opts.compactIndex ?? PH_DEFAULT_INDEX,
    sourcetype: opts.sourcetype ?? (sample ? SAMPLE_SOURCETYPE : PH_DEFAULT_SOURCETYPE),
    fieldProfile: opts.fieldProfile ?? (sample ? SAMPLE_FIELD_PROFILE : undefined),
    folderB: sample ? `${SAMPLE_FOLDER}/compact` : PH_FOLDER_B,
  };
}

export function perHostFiles(opts: Omit<SplunkUfPlanOptions, 'placement'> = {}): {
  front: PlanFile;
  back: PlanFile;
  inputs: PlanFile;
} {
  const { log, index, sourcetype, folderB } = perHostValues(opts);
  const { dir, file } = splitPath(log);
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
    Path            ${folderB}
    File            ${file}
    Format          template
    Template        {log}

[OUTPUT]
    Name            file
    Match           tenx.tenx-template
    Path            ${folderB}
    File            templates.log
    Format          plain
`;
  const inputs = `[monitor://${folderB}/${file}]
source = ${log}
index = ${index}
sourcetype = tenx_encoded
_meta = tenx_sourcetype::${sourcetype}

[monitor://${folderB}/templates.log]
index = tenx_dml
sourcetype = tenx_dml_raw_json
`;
  return {
    front: { path: '/opt/tenx/fluent-bit/fluent-bit.conf', language: 'ini', contents: front },
    back: { path: '/opt/tenx/fluent-bit-back/fluent-bit.conf', language: 'ini', contents: back },
    inputs: { path: '/opt/splunkforwarder/etc/apps/tenx_relay/local/inputs.conf', language: 'ini', contents: inputs },
  };
}

function fileRelayParts(opts: SplunkUfPlanOptions): SplunkUfPlanParts {
  const { sample, log, index, fieldProfile, folderB } = perHostValues(opts);
  const { dir, file } = splitPath(log);
  const files = perHostFiles(opts);
  const relayed = `${folderB}/${file}`;
  const install: PlanStep[] = [
    ...(sample
      ? [
          {
            title: 'Download the sample log',
            rationale:
              'The sample is the container logs of the OpenTelemetry demo, as Kubernetes JSON records. ' +
              'Run it on one host. The sample is 215 MB, ' + SAMPLE_LINES + ' lines. ' +
              'Splunk receives it as compact events and template records, which add less than 215 MB to license use.',
            commands: [`mkdir -p ${dir}`, `curl -fL -o ${log} ${SAMPLE_URL}`],
          },
        ]
      : []),
    onCloud(opts) ? cloudPrepareStep(index) : {
      title: 'Prepare Splunk',
      rationale:
        'Splunk needs two indexes and the Log10x App before the Universal Forwarder sends compact events to it. ' +
        `On the indexers, create the index \`tenx_dml\` for template records and the compact index \`${index}\`, leaving out the compact index when it exists. ` +
        `${(opts.splunkDeployment && INDEX_FILES_WHERE_CHOSEN[opts.splunkDeployment]) ?? INDEX_FILES_WHERE} ` +
        `Install the Log10x App on the search heads and on the instances that parse the events, the indexers or the heavy forwarder the Universal Forwarder sends to, as its page shows: ${SPLUNK_APP_SETUP_URL}`,
      files: ofDeployment(indexFiles(['tenx_dml', index]), opts.splunkDeployment),
      commands: receiverIntro('beside the Universal Forwarder'),
      commandGroups: [
        ...ofDeployment(INDEX_FILES_COMMANDS, opts.splunkDeployment),
        searchHeadGroup(index, [], [
          '# Install the app also where the events are parsed: on the indexers, or on the heavy forwarder the Universal Forwarder sends to.',
        ]),
      ],
    },
    {
      title: 'Write the Fluent Bit configuration files',
      rationale:
        'Fluent Bit runs twice beside the forwarder: once to read the log for the Log10x Receiver, and once to write the compact events to files. ' +
        `The first Fluent Bit reads \`${log}\` and sends each line to the Receiver. ` +
        `The second writes the compact events to \`${relayed}\` and the template records to \`${folderB}/templates.log\`. ` +
        `With \`Read_from_Head true\` the first Fluent Bit reads the whole file once, from its start${sample ? '' : ', including any lines the forwarder has already sent raw. Splunk receives those lines again as compact events, and they count as ingest'}.`,
      files: [files.front, files.back],
      commands: [
        ...sendsToStack(opts, 'Universal Forwarder'),
        `# Fluent Bit reads the log in ${dir} and writes the compact events and the template records to ${folderB}.`,
        `mkdir -p ${folderB} /opt/tenx/fluent-bit /opt/tenx/fluent-bit-back`,
      ],
    },
    ...(sample
      ? []
      : [
          {
            title: 'Stop the forwarder from reading the log',
            rationale:
              `While the forwarder's own monitor of \`${log}\` runs, Splunk receives each line twice, raw and compact. ` +
              'Stop that monitor before the containers start. ' +
              'The btool command lists every monitor stanza with the file that sets it. ' +
              `Set \`disabled = 1\` on a stanza for the log file itself. ${DISABLED_LINE} ` +
              `A stanza for a folder above it, or a wildcard that matches it, keeps its other files: add \`${blacklistRegex(log)}\` to its \`blacklist\`. The pattern also takes the log's rotated copies named like ${rotatedNames(file)}, with or without \`.gz\`, \`.bz2\` or \`.xz\`, the Fluent Bit tail database beside it and the Fluent Bit buffers in its folder. ` +
              `Add the same pattern to a stanza for \`/var/log\` or another folder above \`${folderB}\`, so the forwarder reads \`${folderB}\` only through the app \`tenx_relay\`. ` +
              'Then restart the forwarder.',
            commands: [
              ...LIST_MONITORS,
              `# In the monitor of ${log} itself, set disabled = 1. ${DISABLED_LINE.replace(/`/g, '')}`,
              `# In a monitor of a folder above it or above ${folderB}, or with a wildcard that matches either, add this pattern to blacklist:`,
              `#    ${blacklistRegex(log)}`,
              RESTART_UF,
            ],
            handEdit: stopMonitorEdit(
              log,
              blacklistRegex(log),
              { before: LIST_MONITORS, beforeLabel: "List the forwarder's monitor stanzas", after: [RESTART_UF] },
              [`Add it also to a stanza for \`/var/log\` or another folder above \`${folderB}\`, so that the app \`tenx_relay\` alone reads that folder.`],
            ),
          },
        ]),
    {
      title: 'Start Fluent Bit and the Receiver',
      rationale:
        'Runs the Log10x Receiver between the two Fluent Bit containers, so that each line is compact before the forwarder reads it. ' +
        'Start the Fluent Bit that writes the compact events first, then the Receiver and the Fluent Bit that reads the log, both in its network. ' +
        'Those two join the network `tenx-fluentbit-back` has when they start, so restart them whenever `tenx-fluentbit-back` restarts; the probe `one network` shows when they need it.',
      commands: [
        `docker run -d --restart unless-stopped --name tenx-fluentbit-back \\\n  -v /opt/tenx/fluent-bit-back:/fluent-bit/etc:ro -v ${dir}:${dir} -v ${folderB}:${folderB} ${FLUENT_BIT_IMAGE}`,
        `docker run -d --restart unless-stopped --name tenx-receiver --network container:tenx-fluentbit-back ${EDGE_MANIFEST_IMAGE} \\\n  ${receiverArgs(fieldProfile)}`,
        `docker run -d --restart unless-stopped --name tenx-fluentbit --network container:tenx-fluentbit-back \\\n  -v /opt/tenx/fluent-bit:/fluent-bit/etc:ro -v ${dir}:${dir} ${FLUENT_BIT_IMAGE}`,
      ],
    },
    {
      title: 'Send the compact events with the Universal Forwarder',
      rationale:
        `The Universal Forwarder reads the compact events and template records in \`${folderB}\` and sends them to Splunk. ` +
        'Add a monitor for both files of the folder and restart the forwarder. ' +
        `The \`source\` setting gives the compact events the path of the original log, \`${log}\`, so that a search on that source finds them.`,
      files: [files.inputs],
      commands: [
        ...(sample
          ? [
              "# With the forwarder's default rate limit, maxKBps = 256, the whole sample takes about 11 minutes to arrive.",
              `# ${SAMPLE_DATES}`,
            ]
          : []),
        '# Give the app to the user the forwarder runs as:',
        `chown -R "$(stat -c %U:%G /opt/splunkforwarder/var)" /opt/splunkforwarder/etc/apps/tenx_relay`,
        RESTART_UF,
      ],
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
      question: 'Do the three containers run in one network? Run it with sudo. The output is one line: the count 3, then the network name.',
      commands: [
        `sudo sh -c 'for c in tenx-fluentbit-back tenx-receiver tenx-fluentbit; do readlink /proc/$(docker inspect -f "{{.State.Pid}}" $c)/ns/net; done' | sort | uniq -c`,
      ],
      expectOutput: '^\\s*3 net:\\[[0-9]+\\]\\s*$',
      timeoutSec: 60,
    },
    {
      name: 'second folder',
      question: `Are compact events and template records written on the host? The last two compact events in \`${folderB}\` start with \`~\`.`,
      commands: [`tail -n 2 ${relayed}`, `wc -l ${relayed} ${folderB}/templates.log`],
      expectOutput: '^~',
      timeoutSec: 120,
    },
    onCloud(opts) ? webProbe({
      name: 'template records',
      question: 'Are the template records indexed? Run the search in Splunk Web.',
      searches: [{ search: '| tstats count where index=tenx_dml sourcetype=tenx_dml_raw_json earliest=0', expect: 'One row whose `count` is above 0.' }],
      timeoutSec: 600,
    }) : {
      name: 'template records',
      question: 'Are the template records indexed? Run on a search head; the count is above 0.',
      commands: ["/opt/splunk/bin/splunk search '| tstats count where index=tenx_dml sourcetype=tenx_dml_raw_json' -earliest_time 0"],
      expectOutput: COUNT_ABOVE_ZERO,
      timeoutSec: 600,
    },
    onCloud(opts) ? webProbe({
      name: 'compact events',
      question: 'Are the compact events indexed? Run the search in Splunk Web.',
      searches: [{
        search: `| tstats count where index=${index} ${COMPACT_EVENTS} earliest=0`,
        expect: sample
          ? `One row whose \`count\` is ${SAMPLE_LINES}. A lower count above 0 means events are still arriving.`
          : 'One row whose `count` is above 0.',
      }],
      timeoutSec: 600,
    }) : {
      name: 'compact events',
      question: sample
        ? `Are the compact events indexed? Run on a search head; the full count is ${SAMPLE_LINES}, and a lower count above 0 means events are still arriving.`
        : 'Are the compact events indexed? Run on a search head; the count is above 0.',
      commands: [`/opt/splunk/bin/splunk search '| tstats count where index=${index} ${COMPACT_EVENTS}' -earliest_time 0`],
      expectOutput: COUNT_ABOVE_ZERO,
      timeoutSec: 600,
    },
    onCloud(opts) ? webProbe({
      name: 'expansion',
      question: CLOUD_EXPANSION_QUESTION,
      searches: [{
        search: `index=${index} ${COMPACT_EVENTS} earliest=0 \`tx\` | head 100 | where NOT match(_raw, "^~") | stats count`,
        expect: CLOUD_EXPANSION_EXPECT,
      }],
      timeoutSec: 600,
    }) : {
      name: 'expansion',
      question:
        expansionQuestion('a search head') +
        (sample ? ' The app loads new templates every 5 minutes, so rerun this after 5 minutes when the count is 0.' : ''),
      commands: [
        `/opt/splunk/bin/splunk search 'index=${index} ${COMPACT_EVENTS} \`tx\` | head 100 | where NOT match(_raw, "^~") | stats count' -earliest_time 0`,
      ],
      expectOutput: COUNT_ABOVE_ZERO,
      timeoutSec: 600,
    },
    ...(sample
      ? []
      : [rawMonitorOff(opts, log), splunkResultProbe({ compactIndex: index, deployment: opts.splunkDeployment })]),
  ];
  const removeRelay = [
    'rm -rf /opt/splunkforwarder/etc/apps/tenx_relay',
    RESTART_UF,
    'docker rm -f tenx-fluentbit tenx-receiver tenx-fluentbit-back',
    `rm -rf ${folderB} /opt/tenx/fluent-bit /opt/tenx/fluent-bit-back ${dir}/flb-storage ${dir}/flb-storage-back ${log}.db ${log}.db-shm ${log}.db-wal`,
    'rmdir /opt/tenx',
  ];
  const teardown: PlanStep[] = [
    {
      title: 'Stop the Fluent Bit that reads the log',
      rationale: `No new line of \`${log}\` may reach the Receiver while the forwarder sends the last compact events. Wait until the files of \`${folderB}\` stop growing.`,
      commands: ['docker stop tenx-fluentbit'],
    },
    sample
      ? {
          title: 'Remove the containers and the sample log',
          rationale:
            'Removes what the test added to the host, and restarts the Universal Forwarder without it. ' +
            `Remove the app \`tenx_relay\` from the Universal Forwarder and restart it, then remove the containers, their files and \`${dir}\` with the sample log. ` +
            `The indexed events stay in \`${index}\` and \`tenx_dml\`.`,
          commands: [
            'rm -rf /opt/splunkforwarder/etc/apps/tenx_relay',
            RESTART_UF,
            'docker rm -f tenx-fluentbit tenx-receiver tenx-fluentbit-back',
            `rm -rf ${dir} /opt/tenx/fluent-bit /opt/tenx/fluent-bit-back`,
            'rmdir /opt/tenx',
          ],
        }
      : {
          title: 'Return the log file to the Universal Forwarder',
          rationale:
            `Returns \`${log}\` to the forwarder's own monitor, and removes the containers and files the install added to the host. ` +
            `Remove the app \`tenx_relay\` from the Universal Forwarder, undo the change that stopped the forwarder's own monitor of \`${log}\`, then restart it. ` +
            'Remove the containers and the folder of compact events. ' +
            sentTwice(log, 'the relay'),
          commands: [
            `# ${undoMonitorEdit(log)}`,
            ...removeRelay,
          ],
          handEdit: returnMonitorEdit(log, removeRelay, 'Restart the forwarder and remove the relay'),
        },
    ...(onCloud(opts) ? [cloudTeardownStep(index, 'none')] : []),
  ];
  return {
    hosts: 'Linux hosts that run the Splunk Universal Forwarder, each with Docker',
    notes: [
      `Each host runs Fluent Bit and the Receiver beside its Universal Forwarder: ${SPLUNK_UF_DOC_URL}`,
      ...(sample
        ? [SAMPLE_DATES]
        : [
            'The plan reads one log file. Each further file takes its own `tail` input, its own `file` output and its own monitor stanza with its path as `source`, and a source of another field profile takes its own set of containers.',
            `Rotate the files of \`${folderB}\` with the host's log rotation, as for the application's log.`,
          ]),
      ...(onCloud(opts) ? [...CLOUD_NOTES, sample ? CLOUD_SCOPE : CLOUD_SCOPE_ONE_LOG] : []),
      'On each host the heavy forwarder\'s index-time rules (index overrides, masks, `nullQueue` filters) do not apply to compact events.' +
        (onCloud(opts) ? '' : ` To keep them, place the Receiver beside the heavy forwarder: ${SPLUNK_UF_HF_DOC_URL}`),
    ],
    install,
    verify,
    teardown,
  };
}

// ── Per-host pipe add-on ──

const UF_HOME = '/opt/splunkforwarder';
const PIPE_APP = `${UF_HOME}/etc/apps/TA-tenx-pipe`;
/** The folder splunkd keeps for the add-on's state: its file positions and buffers. */
const PIPE_CHECKPOINT = `${UF_HOME}/var/lib/splunk/modinputs/tenx_pipe`;
/** The commit of log-10x/modules the plan installs the add-on from. */
const PIPE_COMMIT = 'e6dabe80fb7271e9d7eb55807228bfbbbcf2df84';
const PIPE_ARCHIVE = `https://github.com/log-10x/modules/archive/${PIPE_COMMIT}.tar.gz`;
const PIPE_ARCHIVE_FOLDER = `modules-${PIPE_COMMIT}/pipelines/run/modules/input/forwarder/splunkUF/addon/TA-tenx-pipe`;
/** The folder of the Receiver's Unix socket, on `/run`, which a boot empties. */
const PIPE_SOCKET_FOLDER = '/run/tenx';
const PIPE_TMPFILES = '/etc/tmpfiles.d/tenx.conf';
const pipeSocket = (log: string): string => `${PIPE_SOCKET_FOLDER}/${pipeStanza(log).slice(0, 80)}.sock`;
const FLUENT_BIT_VERSION = FLUENT_BIT_IMAGE.split(':')[1];
const FLUENT_BIT_BIN = '/opt/fluent-bit/bin/fluent-bit';

/** The stanza name of a log: its file name without the extension. `templates` is the add-on's own stanza. */
function pipeStanza(log: string): string {
  const { file } = splitPath(log);
  const dot = file.lastIndexOf('.');
  const name = dot > 0 ? file.slice(0, dot) : file;
  return name === 'templates' ? file : name;
}

/** The add-on's local settings: its stanzas, and indexer acknowledgement for the forwarder's outputs. */
export function pipeFiles(opts: Omit<SplunkUfPlanOptions, 'placement'> = {}): { inputs: PlanFile; outputs: PlanFile } {
  const { sample, log, index, sourcetype } = perHostValues(opts);
  const inputs = `[tenx_pipe://templates]
disabled = 0

[tenx_pipe://${pipeStanza(log)}]
path = ${log}
receiver = ${pipeSocket(log)}
${sample ? 'start = head\n' : ''}index = ${index}
_meta = tenx_sourcetype::${sourcetype}
disabled = 0
`;
  return {
    inputs: { path: `${PIPE_APP}/local/inputs.conf`, language: 'ini', contents: inputs },
    outputs: { path: `${PIPE_APP}/local/outputs.conf`, language: 'ini', contents: '[tcpout]\nuseACK = true\n' },
  };
}

function pipeParts(opts: SplunkUfPlanOptions): SplunkUfPlanParts {
  const { sample, log, index, fieldProfile } = perHostValues(opts);
  const { dir, file } = splitPath(log);
  const files = pipeFiles(opts);
  const relay = fileRelayParts(opts);
  const sharedStep = (title: string): PlanStep => relay.install.find((s) => s.title === title)!;
  const sharedProbe = (name: string): VerifyProbe => relay.verify.find((p) => p.name === name)!;
  const blacklist = logPatterns(log).join('|');
  const listAndWait = [
    ...LIST_MONITORS,
    '# Leave the monitor on until the add-on runs. This waits for it for up to a minute:',
    `timeout 60 sh -c "until pgrep -f '[m]odinputs/tenx_pipe/fluent-bit.conf' >/dev/null; do sleep 1; done" && echo "The add-on runs." || echo "The add-on does not run: leave the monitor on and read ${UF_HOME}/var/log/splunk/splunkd.log."`,
  ];
  const install: PlanStep[] = [
    ...(sample ? [sharedStep('Download the sample log')] : []),
    sharedStep('Prepare Splunk'),
    {
      title: 'Start the Receiver',
      rationale:
        'Runs the Log10x Receiver that makes each line of the log compact. ' +
        `It takes the lines on the Unix socket \`${pipeSocket(log)}\`, which accepts no connections from other hosts. ` +
        "It returns its records to the add-on on 127.0.0.1, so it runs in the host's network. " +
        'It runs as the user the forwarder runs as, so that the add-on can write to the socket.',
      commands: [
        ...sendsToStack(opts, 'Universal Forwarder'),
        '# The Receiver runs as a Docker container, so this host needs Docker.',
        '# The add-on in the forwarder sends each log line to the Receiver through a socket.',
        '# Create the folder of the socket for the user the forwarder runs as, now and at each boot:',
        `stat -c 'd ${PIPE_SOCKET_FOLDER} 0750 %U %G -' ${UF_HOME}/var > ${PIPE_TMPFILES}`,
        `systemd-tmpfiles --create ${PIPE_TMPFILES}`,
        `docker run -d --restart unless-stopped --name tenx-receiver --network host \\\n  --user "$(stat -c %u:%g ${UF_HOME}/var)" -v ${PIPE_SOCKET_FOLDER}:${PIPE_SOCKET_FOLDER} ${EDGE_MANIFEST_IMAGE} \\\n  ${receiverArgs(fieldProfile, [`fluentbitInputPath ${pipeSocket(log)}`, 'fluentbitOutputPort 24225'])}`,
      ],
    },
    {
      title: 'Install Fluent Bit',
      rationale:
        'Fluent Bit reads the log for the add-on, which starts and stops it with the forwarder. ' +
        "The Fluent Bit project's script adds its apt or yum source, as the distribution needs, and installs the package; the command then turns off the package's own service. " +
        `Where \`${FLUENT_BIT_BIN}\` already exists, it changes nothing, and the add-on runs that Fluent Bit. ` +
        'The Linux distributions with a package: https://docs.fluentbit.io/manual/installation/downloads/linux',
      commands: [
        `[ -x ${FLUENT_BIT_BIN} ] || { curl -fsSL https://raw.githubusercontent.com/fluent/fluent-bit/v${FLUENT_BIT_VERSION}/install.sh | FLUENT_BIT_RELEASE_VERSION=${FLUENT_BIT_VERSION} bash && systemctl disable --now fluent-bit; }`,
      ],
    },
    {
      title: 'Install the Log10x add-on on the Universal Forwarder',
      rationale:
        'The add-on passes the compact events to the Universal Forwarder with no second folder to monitor, and its limited buffers on disk outlast a forwarder restart. ' +
        'The add-on, `TA-tenx-pipe`, runs on Linux and needs no Python. ' +
        'Its archive keeps the execute bit of `bin/tenx_pipe.sh`, which the forwarder needs to start it.',
      commands: [
        `curl -fsSL ${PIPE_ARCHIVE} \\\n  | tar -xz -C ${UF_HOME}/etc/apps --strip-components=8 ${PIPE_ARCHIVE_FOLDER}`,
      ],
    },
    {
      title: 'Configure the Log10x add-on',
      rationale:
        `Tells the add-on to read \`${log}\` and send its compact events to the index \`${index}\`. ` +
        'The stanza `templates` sends the template records to `tenx_dml`. ' +
        (sample
          ? '`start = head` reads the sample from its start. '
          : "The add-on reads only the lines written after it starts, while the forwarder's own monitor still reads the log. " +
            'From that restart until the monitor is turned off, Splunk receives each line twice, raw and compact, so that no line is lost at the switch. ') +
        'With `useACK = true`, a restarting forwarder waits until the indexers confirm the events it has sent. The setting applies to everything this forwarder sends over its TCP outputs; ' +
        'when a confirmation is lost, the forwarder sends those events again and Splunk indexes them twice. ' +
        `The user the forwarder runs as needs read access to \`${log}\` and to its folders.`,
      files: [files.inputs, files.outputs],
      commands: [
        '# Give the add-on to the user the forwarder runs as:',
        `chown -R "$(stat -c %U:%G ${UF_HOME}/var)" ${PIPE_APP}`,
        ...(sample ? ["# The forwarder's rate limit, maxKBps = 256 by default, sets how long the sample takes to arrive.", `# ${SAMPLE_DATES}`] : []),
        sample
          ? '# The setting start = head makes the add-on read the sample from its start.'
          : '# The add-on starts at the end of the log and reads only the lines written after this restart:',
        RESTART_UF,
      ],
    },
    ...(sample
      ? []
      : [
          {
            title: 'Switch the log to the Log10x add-on',
            rationale:
              `Turns off the forwarder's own monitor of \`${log}\`, so that Splunk receives each line once, compact. ` +
              'The btool command lists every monitor stanza with the file that sets it. ' +
              'The next command waits until the add-on runs, because the monitor is what sends the log until then. ' +
              `Set \`disabled = 1\` on a stanza for the log file itself. ${DISABLED_LINE} ` +
              `A stanza for a folder above it, or a wildcard that matches it, keeps its other files: add \`${blacklist}\` to its \`blacklist\`. The pattern also takes the log's rotated copies named like ${rotatedNames(file)}, with or without \`.gz\`, \`.bz2\` or \`.xz\`. ` +
              'Then restart the forwarder; the add-on reads on from its saved position.',
            commands: [
              ...listAndWait,
              `# In the monitor of ${log} itself, set disabled = 1. ${DISABLED_LINE.replace(/`/g, '')}`,
              '# In a monitor of a folder above it, or with a wildcard that matches it, add this pattern to blacklist:',
              `#    ${blacklist}`,
              RESTART_UF,
            ],
            handEdit: stopMonitorEdit(log, blacklist, {
              before: listAndWait,
              beforeLabel: "List the forwarder's monitor stanzas and check the add-on",
              after: [RESTART_UF],
            }),
          },
        ]),
  ];
  const verify: VerifyProbe[] = [
    {
      name: 'receiver',
      question: 'Does the Receiver run? The count is 1.',
      commands: ["docker ps --filter name=tenx-receiver --filter status=running --format '{{.Names}}' | grep -cx tenx-receiver"],
      expectOutput: '^1\\s*$',
      timeoutSec: 60,
    },
    {
      name: 'add-on',
      question: `Does the add-on run Fluent Bit? The count is 1. When it is 0, the add-on's errors are in \`${UF_HOME}/var/log/splunk/splunkd.log\`, on lines with \`ExecProcessor\` and \`tenx_pipe\`.`,
      commands: ["pgrep -fc '[m]odinputs/tenx_pipe/fluent-bit.conf'"],
      expectOutput: '^1\\s*$',
      timeoutSec: 60,
    },
    {
      name: 'acknowledgement',
      question: 'Does the forwarder wait for indexer acknowledgement? Each line printed is `useACK = true`; a group that sets `false` keeps it off for its indexers.',
      commands: [`${UF_HOME}/bin/splunk btool outputs list tcpout | grep useACK`],
      expectOutput: '^\\s*(useACK = (true|1)\\s*)+$',
      timeoutSec: 60,
    },
    sharedProbe('template records'),
    sharedProbe('compact events'),
    sharedProbe('expansion'),
    ...(sample
      ? []
      : [rawMonitorOff(opts, log), splunkResultProbe({ compactIndex: index, deployment: opts.splunkDeployment })]),
  ];
  // The restart comes before the checkpoint folder is removed: a forwarder that has the add-on creates that folder again.
  const stopAddOn = [`rm -rf ${PIPE_APP}`, RESTART_UF];
  const removeAll = (more: string[]): string[] => [
    'docker rm -f tenx-receiver',
    `rm -rf ${[PIPE_CHECKPOINT, PIPE_SOCKET_FOLDER, PIPE_TMPFILES, ...more].join(' ')}`,
  ];
  const removeFluentBit: PlanStep = {
    title: 'Remove Fluent Bit',
    rationale:
      'Removes the Fluent Bit package the install added, with its settings and its apt or yum source.',
    commands: [
      '# Skip this block if Fluent Bit was on the host before the install, or if anything else on the host uses it.',
      [
        'if command -v apt-get >/dev/null; then',
        '  apt-get purge -y fluent-bit && rm -rf /etc/fluent-bit /etc/apt/sources.list.d/fluent-bit.list /usr/share/keyrings/fluentbit-keyring.gpg',
        'elif command -v dnf >/dev/null; then',
        '  dnf remove -y fluent-bit && rm -rf /etc/fluent-bit /etc/yum.repos.d/fluent-bit.repo',
        'elif command -v yum >/dev/null; then',
        '  yum remove -y fluent-bit && rm -rf /etc/fluent-bit /etc/yum.repos.d/fluent-bit.repo',
        'else',
        '  echo "Remove the package fluent-bit with the package manager of the host."',
        'fi',
      ].join('\n'),
    ],
  };
  const splunkSide = onCloud(opts) ? [cloudTeardownStep(index, 'none')] : [];
  const teardown: PlanStep[] = sample
    ? [
        {
          title: 'Remove the Log10x add-on',
          rationale: 'Deletes the add-on and restarts the forwarder, which stops the Fluent Bit the add-on runs.',
          commands: stopAddOn,
        },
        {
          title: 'Remove the Receiver and the sample log',
          rationale:
            'Deletes the Receiver, its socket folder, the files the add-on kept and the sample log. ' +
            `The checkpoint folder \`${PIPE_CHECKPOINT}\` holds the add-on's file positions and buffers. ` +
            `The indexed events stay in \`${index}\` and \`tenx_dml\`.`,
          commands: removeAll([dir]),
        },
        removeFluentBit,
        ...splunkSide,
      ]
    : [
        {
          title: 'Return the log file to the Universal Forwarder',
          rationale:
            `Returns \`${log}\` to the forwarder's own monitor and stops the add-on, in one restart. ` +
            'Undo the change to the monitor, delete the add-on, then restart the forwarder. ' +
            'Where the add-on reads other logs as well, delete the stanza of this log alone, keep the add-on and leave out the blocks that remove the rest. ' +
            'Acknowledgement goes back to the setting the forwarder had. ' +
            sentTwice(log, 'the add-on'),
          commands: [
            `# ${undoMonitorEdit(log)}`,
            '# When the monitor is turned back on, the lines written while the add-on ran are sent again as original events.',
            ...stopAddOn,
          ],
          handEdit: returnMonitorEdit(log, stopAddOn, 'Remove the add-on and restart the forwarder'),
        },
        {
          title: 'Remove the Receiver and the files of the add-on',
          rationale:
            'Deletes the Receiver, its socket folder and the files the add-on kept. ' +
            `The checkpoint folder \`${PIPE_CHECKPOINT}\` holds the add-on's file positions and buffers.`,
          commands: removeAll([]),
        },
        removeFluentBit,
        ...splunkSide,
      ];
  return {
    hosts: relay.hosts,
    notes: [
      `The Log10x add-on runs Fluent Bit inside the Universal Forwarder's own process tree, beside a Receiver on the same host: ${SPLUNK_UF_DOC_URL}`,
      ...(sample
        ? [SAMPLE_DATES]
        : [
            'The plan reads one log file, and each line is one event. Each further source takes its own stanza and its own Receiver on another socket; `event_start` in a stanza joins the lines of a multi-line event.',
            'Where a deployment server manages the forwarders, install the add-on in its `deployment-apps` folder: a push replaces the whole app on the forwarder, `local` included.',
          ]),
      ...(onCloud(opts) ? [...CLOUD_NOTES, sample ? CLOUD_SCOPE : CLOUD_SCOPE_ONE_LOG] : []),
      relay.notes[relay.notes.length - 1],
    ],
    install,
    verify,
    teardown,
  };
}

// ── Beside a heavy forwarder ──

const HF_DEFAULT_SOURCETYPE = 'XmlWinEventLog';
const HF_DEFAULT_INDEX = '<index>';
/** The login the clean-up job reads, as a curl config file. */
const HF_AUTH = '/opt/tenx/splunk-auth';
/** The Splunk user of the clean-up job, and the role of the same name. `list_inputs` is the capability the file status asks for. */
const HF_CLEAN_USER = 'tenx_cleanup';
/** Splunk's status of each monitored file; the clean-up deletes those whose reported position is their
 * size on disk. The size in the status lags behind a file that grows, and a large file that grew can keep the type
 * `open file` after Splunk has read and closed it. */
const HF_STATUS_URL = 'https://localhost:8089/services/admin/inputstatus/TailingProcessor:FileStatus?output_mode=json';
/**
 * Opens a command that asks for the admin password: `api` calls Splunk with it. The parentheses make the shell read the
 * whole command before the prompt, and the passwords reach curl on its standard input,
 * from variables that are not exported, so none is in the process list or in the environment of a process.
 */
const HF_ASK_ADMIN = [
  '(',
  '  unset P N D; S=https://localhost:8089/services',
  `  printf 'Splunk admin password: '; read -rs P; echo`,
  `  api() { printf 'user = "admin:%s"\\n%s\\n' "$(printf '%s' "$P" | sed 's/[\\\\"]/\\\\&/g')" "$D" | curl -skf -o /dev/null -K - "$@"; }`,
  '  api $S/authentication/current-context || { echo "Nothing was changed: Splunk refused the admin password or did not answer on port 8089. Run this again."; exit 1; }',
];
const HF_USER_URL = `$S/authentication/users/${HF_CLEAN_USER}`;
const HF_ROLE_URL = `$S/authorization/roles/${HF_CLEAN_USER}`;
/** A new role also gets Splunk's default capabilities; the second call for the role leaves the one named. */
const HF_CREATE_LOGIN = [
  ...HF_ASK_ADMIN,
  `  N="Tx1-$(head -c 30 /dev/urandom | base64 | tr -d '+/=\\n')"`,
  `  api -X DELETE ${HF_USER_URL}`,
  `  api -d name=${HF_CLEAN_USER} $S/authorization/roles`,
  `  if api -d capabilities=list_inputs ${HF_ROLE_URL} \\`,
  `    && D="data = \\"password=$N\\"" && api -d name=${HF_CLEAN_USER} -d roles=${HF_CLEAN_USER} $S/authentication/users && D= \\`,
  `    && install -m 600 -o root /dev/null ${HF_AUTH} && printf 'user = "${HF_CLEAN_USER}:%s"\\n' "$N" > ${HF_AUTH} \\`,
  `    && curl -skf -o /dev/null -K ${HF_AUTH} '${HF_STATUS_URL}'`,
  `  then echo "Splunk accepts the login of ${HF_CLEAN_USER}; it is stored."`,
  `  else D=; rm -f ${HF_AUTH}; api -X DELETE ${HF_USER_URL}; api -X DELETE ${HF_ROLE_URL}; echo "No login was stored: Splunk did not create the user ${HF_CLEAN_USER} or refused its login. Run this again."; fi`,
  ')',
].join('\n');
const HF_REMOVE_LOGIN = [
  ...HF_ASK_ADMIN,
  `  api -X DELETE ${HF_USER_URL}; api -X DELETE ${HF_ROLE_URL}`,
  `  if api ${HF_USER_URL} || api ${HF_ROLE_URL}; then echo "The user or the role ${HF_CLEAN_USER} is still there. Run this again."; else echo "The user and the role ${HF_CLEAN_USER} are removed."; fi`,
  ')',
].join('\n');
/** The app folder the `_indexers` package installs into. */
const HF_INDEXERS_APP = '/opt/splunk/etc/apps/tenx-for-splunk';
const HF_ROUTE_APP = '/opt/splunk/etc/apps/tenx_route/local';

/** The folder and tag name of a sourcetype: `win` for Windows XML, as the recipe names it. */
export function hfSourceName(sourcetype: string): string {
  if (sourcetype === 'XmlWinEventLog') return 'win';
  return sourcetype.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'src';
}

/**
 * The partition folder name of a sourcetype in the file destination's path, as a glob: each run of
 * characters other than letters, digits, `_`, `.` and `-` matches with `*`.
 */
export function hfPartitionGlob(sourcetype: string): string {
  return sourcetype.replace(/[^A-Za-z0-9_.-]+/g, '*');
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
    Path               /opt/tenx/rfs/*/*/*/sourcetype=${hfPartitionGlob(sourcetype)}/*.ndjson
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
  const cleanScript = `status=$(curl -skf -K ${HF_AUTH} "${HF_STATUS_URL}") || {
  m="The clean-up deleted nothing: Splunk refused the login in ${HF_AUTH} or did not answer on port 8089."
  echo "$m" >&2
  logger -t tenx-compact-clean "$m" 2>/dev/null
  exit 1
}
printf '%s' "$status" | python3 -c 'import json, os, sys
for path, status in json.load(sys.stdin)["entry"][0]["content"]["inputs"].items():
    if (status.get("type") in ("open file", "finished reading", "done reading (batch)") and os.path.isfile(path)
            and status.get("file position") == os.path.getsize(path)):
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

/** The Splunk side of the heavy forwarder plan on Splunk Cloud. The heavy forwarder keeps the credentials it sends to the stack with. */
function cloudPrepareForHeavyForwarder(index: string): PlanStep {
  return handActionStep({
    title: 'Prepare Splunk',
    rationale:
      'Splunk needs an index for template records and the Log10x App before the heavy forwarder sends compact events to it. ' +
      'Set them up in Splunk Web as an admin of the stack. ' +
      'The heavy forwarder sends through its `[tcpout]` groups with the credentials it already has for the stack, so no HEC token is needed and those credentials stay as they are. ' +
      `They must be able to write to \`${index}\` and to \`tenx_dml\`.`,
    actions: [createTemplateIndexAction(index), installAppAction(), setMacroAction(index)],
  });
}

const HF_CLOUD_NOTES = [
  'This plan has been run with one heavy forwarder against a Splunk Cloud trial stack of one node.',
  'Run the commands on the heavy forwarder\'s host as root, except where a block names the user Splunk runs as. Where systemd runs Splunk there, restart its unit, Splunkd, in place of each splunk restart of the plan.',
  'The Splunk admin login the commands ask for is the heavy forwarder\'s own, for its management port on localhost. The plan never asks for a login of the stack.',
];

function heavyForwarderParts(opts: SplunkUfPlanOptions): SplunkUfPlanParts {
  const sourcetype = opts.sourcetype ?? HF_DEFAULT_SOURCETYPE;
  const index = opts.compactIndex ?? HF_DEFAULT_INDEX;
  const name = hfSourceName(sourcetype);
  const minutes = opts.cleanupMinutes ?? 1440;
  const f = heavyForwarderFiles(opts);
  const receiver = `tenx-receiver-${name}`;
  const events = `/opt/tenx/compact/events/${name}`;
  const created = [
    '/opt/tenx/rfs',
    '/opt/tenx/compact',
    '/opt/tenx/fluent-bit',
    '/opt/tenx/fluent-bit-back',
    '/opt/tenx/fluent-bit-state',
    '/opt/tenx/compact-clean.sh',
    '/opt/tenx/compact-finished.txt',
    HF_AUTH,
  ];
  const appWork = '/tmp/tenx-app';
  const appPackage = `${appWork}/tenx-for-splunk.tgz`;
  const recent = '_index_earliest=-24h';
  const compactFilter = `index=${index} (sourcetype=tenx_encoded OR tenx_sourcetype::*) ${recent}`;
  const chosen = opts.splunkDeployment;
  // A search head apart from the indexers takes the plain file as well, which a cluster plan labels for it.
  const searchHeadFile = chosen === 'indexer-cluster' ? 'Search head' : STANDALONE;
  const indexFilesHere = [
    ...ofDeployment(indexFiles(['tenx_dml']), chosen),
    ...(chosen === 'indexer-cluster' ? ofDeployment(indexFiles(['tenx_dml']), 'standalone').map((f) => ({ ...f, label: searchHeadFile })) : []),
  ];
  const install: PlanStep[] = [
    onCloud(opts) ? cloudPrepareForHeavyForwarder(index) : {
      title: 'Prepare the indexers and the search head',
      rationale:
        'Splunk needs an index for template records and the Log10x App before the heavy forwarder sends compact events to it. ' +
        `On the indexers, create the index \`tenx_dml\` for template records. The compact events stay in \`${index}\`, the index the forwarders give the events. ` +
        (chosen === undefined
          ? `${INDEX_FILES_WHERE} Create \`tenx_dml\` on the search head as well, with the first file, since the app writes copies of the templates there. `
          : chosen === 'indexer-cluster'
            ? `${INDEX_FILES_WHERE_CHOSEN[chosen]!.replace('Write the file', 'Write the first file')} Write the second file on the search head, since the app writes copies of the templates there. `
            : `${INDEX_FILES_WHERE_CHOSEN[chosen]} `) +
        `Install the Log10x App on the search head as its page shows: ${SPLUNK_APP_SETUP_URL}`,
      files: indexFilesHere,
      commands: receiverIntro('beside the heavy forwarder'),
      commandGroups: [
        ...ofDeployment(INDEX_FILES_COMMANDS, chosen),
        searchHeadGroup(index, chosen === 'standalone' ? [] : [
          `# On a search head apart from the indexers, write the file labelled "${searchHeadFile}" as well: the app keeps copies of the templates in tenx_dml there.`,
        ], []),
      ],
    },
    {
      title: 'Install the Log10x App\'s _indexers package on the heavy forwarder',
      rationale:
        'The heavy forwarder needs the rules of the `_indexers` package to index the compact events it reads from files. ' +
        `The Log10x App's page shows what to install on each Splunk tier: ${APP_TIERS_URL}. ` +
        'In the first block, run `mkdir`, then download the Log10x App package, version 1.4.5 or later, from Splunkbase and save it as `' + appPackage + '`. ' +
        'The next command reads the version in the package and stops with a message below 1.4.5; otherwise it runs `slim partition` on the package and unpacks its `_indexers` package. ' +
        'The second block installs that package. Run both as the user Splunk runs as, since `slim` makes its output folder readable by its owner only. ' +
        `For a heavy forwarder with no outbound route, run the first block on another machine with Splunk, then copy the folder \`${appWork}/out\` to the same path on the heavy forwarder and run the second there.`,
      commands: [],
      commandGroups: [
        {
          label: 'Get the package, on the heavy forwarder or another machine with Splunk',
          commands: [
            ...sendsToStack(opts, 'heavy forwarder'),
            "# The heavy forwarder reads the compact events and template records back from files. The app's _indexers package has the rules that index them, so this host needs it beside the app on the search head.",
            '# Run this block and the next as the user Splunk runs as. If the heavy forwarder has no outbound route, run this block on another machine with Splunk.',
            `mkdir -p ${appWork}`,
            `# Download the Log10x App package, version 1.4.5 or later, from Splunkbase and save it as ${appPackage}, then run the next command. slim's warnings about unknown settings can be ignored.`,
            `tar -xzOf ${appPackage} tenx-for-splunk/default/app.conf | awk -F' *= *' '/^version *=/ && !seen { seen = 1; split($2, v, "."); ` +
              `if (v[1] * 1000000 + v[2] * 1000 + v[3] < 1004005) { print "Found Log10x App " $2 "; version 1.4.5 or later is needed."; bad = 1 } else print "Found Log10x App " $2 "." } ` +
              `END { if (!seen) print "No version in the package."; exit (bad || !seen) }' \\` +
              `\n  && /opt/splunk/bin/slim partition ${appPackage} -o ${appWork}/out \\` +
              `\n  && tar -xzf ${appWork}/out/tenx-for-splunk-*-_indexers.tar.gz -C ${appWork}/out`,
          ],
        },
        {
          label: 'Install the package on the heavy forwarder',
          commands: [
            `# If the first block ran on another machine, copy ${appWork}/out to the same path here. The command asks for the Splunk admin login.`,
            `/opt/splunk/bin/splunk install app ${appWork}/out/tenx-for-splunk-*-_indexers/tenx-for-splunk-*-_indexers.tar.gz -update 1 && rm -rf ${appWork}`,
          ],
        },
      ],
    },
    {
      title: 'Write the Fluent Bit files on the heavy forwarder\'s host',
      rationale:
        'Fluent Bit runs twice on the host: once to read the events for the Log10x Receiver, and once to write the compact events to files. ' +
        `The first Fluent Bit reads the files the heavy forwarder writes for \`${sourcetype}\` under \`/opt/tenx/rfs\` and sends each event to the Receiver. ` +
        `The second writes what comes back to \`${events}\`, one JSON line per event, and the template records to \`/opt/tenx/compact/templates\`. ` +
        '`/opt/tenx/rfs` belongs to the user Splunk runs as, the owner of `/opt/splunk/var`, so the heavy forwarder can write it when it runs as a user other than root.' +
        (hfPartitionGlob(sourcetype) !== sourcetype
          ? ` The \`tail\` path matches each character of \`${sourcetype}\` other than a letter, digit, \`_\`, \`.\` or \`-\` with \`*\`; the file destination check shows the folder Splunk writes.`
          : ''),
      files: [f.fluentBit, f.parsers, f.fluentBitBack],
      commands: [
        `mkdir -p /opt/tenx/rfs /opt/tenx/fluent-bit /opt/tenx/fluent-bit-back /opt/tenx/fluent-bit-state ${events} /opt/tenx/compact/templates`,
        'chown "$(stat -c %U:%G /opt/splunk/var)" /opt/tenx/rfs',
      ],
    },
    {
      title: 'Start Fluent Bit and the Receiver on the heavy forwarder\'s host',
      rationale:
        'Runs the Log10x Receiver between the two Fluent Bit containers, so that each event is compact before the heavy forwarder reads it back. ' +
        'Start the Fluent Bit that writes the compact events first, then the Receiver and the Fluent Bit that reads the files, both in its network. ' +
        'Restart those two whenever `tenx-fluentbit-back` restarts.',
      commands: [
        `docker run -d --name tenx-fluentbit-back \\\n  -v /opt/tenx/fluent-bit-back:/fluent-bit/etc:ro -v /opt/tenx/fluent-bit-state:/opt/tenx/fluent-bit-state \\\n  -v /opt/tenx/compact:/opt/tenx/compact ${FLUENT_BIT_IMAGE}`,
        `docker run -d --name ${receiver} --network container:tenx-fluentbit-back ${EDGE_MANIFEST_IMAGE} \\\n  ${receiverArgs(opts.fieldProfile, ['fluentbitInputPort 24224', 'fluentbitOutputHost 127.0.0.1', 'fluentbitOutputPort 24225', 'fluentbitInputMessageField event'])}`,
        `docker run -d --name tenx-fluentbit --network container:tenx-fluentbit-back \\\n  -v /opt/tenx/fluent-bit:/fluent-bit/etc:ro -v /opt/tenx/fluent-bit-state:/opt/tenx/fluent-bit-state \\\n  -v /opt/tenx/rfs:/opt/tenx/rfs:ro ${FLUENT_BIT_IMAGE}`,
      ],
    },
    {
      title: 'Route the sourcetype through the Receiver',
      rationale:
        `The heavy forwarder writes the events of \`${sourcetype}\` to files for the Receiver, and reads the compact events back for Splunk. ` +
        `In an app on the heavy forwarder, beside its existing \`[tcpout]\` groups, the route writes the events of \`${sourcetype}\` in \`${index}\` to \`/opt/tenx/rfs\`, and the monitors read the compact events and template records back. ` +
        'Restart the heavy forwarder. Splunk writes the folders under `/opt/tenx/rfs` for the user it runs as, so Fluent Bit runs as root.',
      files: [f.outputs, f.props, f.transforms, f.inputs],
      commands: [RESTART_HF],
    },
    {
      title: 'Schedule the clean-up of the files already read',
      rationale:
        'Two scheduled jobs delete the event files and the compact files after use, so that they do not fill the disk. ' +
        `The jobs run every ten minutes and delete files older than ${minutes} minutes, the second job only those the heavy forwarder has read to the end. ` +
        'Keep the minutes above the longest time the Receiver may be stopped. ' +
        `The second job signs in to Splunk as the user \`${HF_CLEAN_USER}\`, whose role has the one capability \`list_inputs\`.`,
      files: [f.cleanScript, f.cron],
      commands: [
        `# The clean-up job deletes a compact file only after Splunk reports it as read, and Splunk reports that only to a logged-in user.`,
        `# This asks for the heavy forwarder's admin password once, creates the user ${HF_CLEAN_USER} for the job, and does not store the admin password.`,
        `# The login of ${HF_CLEAN_USER} goes to ${HF_AUTH}, which only root can read.`,
        '# Run it as root in your own terminal.',
        HF_CREATE_LOGIN,
      ],
    },
  ];
  const cleaned = `The clean-up deletes files older than ${minutes} minutes that Splunk has read, so a working setup gives 0`;
  const verify: VerifyProbe[] = [
    {
      name: 'containers',
      question: 'Do the two Fluent Bit containers and the Receiver run? The count is 3.',
      commands: [
        `docker ps --filter name=tenx- --filter status=running --format '{{.Names}}' | grep -cxE 'tenx-fluentbit|${receiver}|tenx-fluentbit-back'`,
      ],
      expectOutput: '^3\\s*$',
      timeoutSec: 60,
    },
    {
      name: 'file destination',
      question: `Does the heavy forwarder write the routed events to files? The output lists files with the events of \`${sourcetype}\`. The clean-up deletes these files after ${minutes} minutes, so a working setup lists none when no event arrived in that time.`,
      commands: [`find /opt/tenx/rfs -path '*/sourcetype=${hfPartitionGlob(sourcetype)}/*' -name '*.ndjson' | head -3`],
      expectOutput: '\\.ndjson',
      timeoutSec: 120,
    },
    {
      name: 'compact folder',
      question: `Are compact events written for the heavy forwarder to read? The line count of the files in \`${events}\` is above 0. ${cleaned} when no event arrived in that time.`,
      commands: [`find ${events} -type f -exec cat {} + | wc -l`],
      expectOutput: COUNT_ABOVE_ZERO,
      timeoutSec: 120,
    },
    {
      name: 'template records',
      question: `Do template records reach \`/opt/tenx/compact/templates\`? The line count is above 0. ${cleaned} when no new template arrived in that time.`,
      commands: ['find /opt/tenx/compact/templates -type f -exec cat {} + | wc -l'],
      expectOutput: COUNT_ABOVE_ZERO,
      timeoutSec: 120,
    },
    onCloud(opts) ? webProbe({
      name: 'compact events',
      question:
        'Are compact events indexed in the last 24 hours? Run the search in Splunk Web within a day of starting the Receiver. ' +
        "It also finds events that the app's `tenx-original-sourcetype` transform indexes under their own sourcetype. " +
        'After a re-install within 24 hours of a removal, the count includes events of the earlier install.',
      searches: [{ search: `${compactFilter} earliest=0 | stats count`, expect: 'One row whose `count` is above 0.' }],
      timeoutSec: 600,
    }) : {
      name: 'compact events',
      question:
        'Are compact events indexed in the last 24 hours? Run it on the search head within a day of starting the Receiver; the count is above 0. ' +
        "The search also finds events that the app's `tenx-original-sourcetype` transform indexes under their own sourcetype. " +
        'After a re-install within 24 hours of a removal, the count includes events of the earlier install.',
      commands: [`/opt/splunk/bin/splunk search '${compactFilter} | stats count' -earliest_time 0`],
      expectOutput: COUNT_ABOVE_ZERO,
      timeoutSec: 600,
    },
    onCloud(opts) ? webProbe({
      name: 'expansion',
      question: CLOUD_EXPANSION_QUESTION,
      searches: [{
        search: `${compactFilter} earliest=0 \`tx\` | head 100 | where NOT match(_raw, "^~") | stats count`,
        expect: CLOUD_EXPANSION_EXPECT,
      }],
      timeoutSec: 600,
    }) : {
      name: 'expansion',
      question: expansionQuestion('the search head'),
      commands: [
        `/opt/splunk/bin/splunk search '${compactFilter} \`tx\` | head 100 | where NOT match(_raw, "^~") | stats count' -earliest_time 0`,
      ],
      expectOutput: COUNT_ABOVE_ZERO,
      timeoutSec: 600,
    },
  ];
  const teardown: PlanStep[] = [
    {
      title: 'Stop routing the sourcetype to the Receiver',
      rationale:
        `Removes the route from the heavy forwarder, so that the events of \`${sourcetype}\` go to the indexers raw. ` +
        'After the restart no new file reaches `/opt/tenx/rfs`. ' +
        'The monitors of the compact folder keep reading.',
      commands: [`rm ${HF_ROUTE_APP}/props.conf`, RESTART_HF],
    },
    {
      title: 'Wait until Splunk has read the last compact events',
      rationale:
        'Waits until the Receiver has processed every routed event and Splunk has read every compact file, so that no event is lost. ' +
        `The first command waits until the Receiver runs, Fluent Bit holds no unsent chunk in \`/opt/tenx/fluent-bit-state\`, and no file of \`/opt/tenx/rfs\` or \`/opt/tenx/compact\` has changed for two minutes. ` +
        'The second runs the clean-up script with zero minutes until the compact folder is empty: it deletes each file the heavy forwarder has read to the end. ' +
        'Each stops with status 1 after 30 minutes and lists what holds it, and the second does not start when the first stops. ' +
        'It stops at once when Splunk refuses the login in `' + HF_AUTH + '`. ' +
        'Remove the containers and files once both end with status 0, or once each file left is accounted for.',
      commands: [
        '# The first wait is for the Receiver, the second for Splunk. Each stops after 30 minutes and lists what is left. Continue once both end without a list.',
        `sh -c 'n=0; until [ -z "$(find /opt/tenx/rfs /opt/tenx/compact -type f -mmin -2)" ] && [ -z "$(find /opt/tenx/fluent-bit-state -name "*.flb")" ] && [ -n "$(docker ps -q --filter name=^${receiver}$ --filter status=running)" ]; ` +
          `do n=$((n+1)); if [ $n -gt 60 ]; then echo "Still waiting after 30 minutes. Changed in the last two minutes:"; find /opt/tenx/rfs /opt/tenx/compact -type f -mmin -2; ` +
          `echo "Unsent Fluent Bit chunks:"; find /opt/tenx/fluent-bit-state -name "*.flb"; echo "Receiver container:"; docker ps -a --filter name=^${receiver}$ --format "{{.Names}} {{.Status}}"; exit 1; fi; sleep 30; done' \\` +
          `\n  && sh -c 'n=0; until MINUTES=0 sh /opt/tenx/compact-clean.sh || exit 1; [ -z "$(find /opt/tenx/compact -type f)" ]; do n=$((n+1)); if [ $n -gt 60 ]; then echo "Not reported as read to the end after 30 minutes:"; find /opt/tenx/compact -type f; exit 1; fi; sleep 30; done'`,
      ],
    },
    {
      title: 'Remove Fluent Bit, the Receiver and the files',
      rationale:
        'Removes what the install added to the host of the heavy forwarder, and restarts the heavy forwarder without it. ' +
        'Remove the containers, the jobs, the route app and the `_indexers` package of the Log10x App, restart the heavy forwarder, then delete the paths the install created under `/opt/tenx` and the folder itself. ' +
        'Where another Receiver sends compact events through this heavy forwarder, leave `' + HF_INDEXERS_APP + '` in place. ' +
        'Keep the Log10x App on the search head and the `tenx_dml` index for the compact events already indexed.',
      commands: [],
      commandGroups: [
        {
          label: 'Remove the containers, the clean-up job and the apps, and restart the heavy forwarder',
          commands: [
            `docker rm -f tenx-fluentbit ${receiver} tenx-fluentbit-back`,
            'rm -f /etc/cron.d/tenx-rfs',
            `rm -rf ${HF_ROUTE_APP.replace(/\/local$/, '')} ${HF_INDEXERS_APP}`,
            'find /opt/splunk/etc/users -type d -name tenx-for-splunk -prune -exec rm -rf {} +',
            RESTART_HF,
          ],
        },
        {
          label: 'Remove the Splunk user of the clean-up job, as root in your own terminal',
          commands: [`# This asks for the heavy forwarder's admin password and removes the user and the role ${HF_CLEAN_USER}.`, HF_REMOVE_LOGIN],
        },
        {
          label: 'Delete the files of the install',
          commands: [
            `rm -rf ${created.join(' ')}`,
            'rmdir /opt/tenx',
            `# This prints "nothing left", or the files that remain, such as ${HF_AUTH}:`,
            '[ ! -e /opt/tenx ] && echo "nothing left" || find /opt/tenx',
          ],
        },
      ],
    },
    ...(onCloud(opts) ? [cloudTemplateTeardownStep(index)] : []),
  ];
  return {
    hosts:
      'the Linux host of a heavy forwarder on Splunk 9.4 through 10.6 that Universal Forwarders send to, ' +
      'with the add-ons that parse the sourcetype installed and their inputs disabled, Docker, and Python 3.9 or later',
    notes: [
      `The Receiver runs beside the heavy forwarder, and the Universal Forwarders stay as they are: ${SPLUNK_UF_HF_DOC_URL}`,
      'The heavy forwarder\'s own index-time rules apply before compaction. Fields one of its rules writes with `WRITE_META` are not on the compact events. ' +
        'Every other event goes to the indexers unchanged.',
      ...(onCloud(opts) ? HF_CLOUD_NOTES : []),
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
  if (opts.placement !== 'per-host') return heavyForwarderParts(opts);
  return (opts.route ?? SPLUNK_UF_DEFAULT_ROUTE) === 'file-relay' ? fileRelayParts(opts) : pipeParts(opts);
}

/** The plan parts of a placement, for callers that bundle the advisor library. Undefined for a route `splunkUfRouteProblem` refuses or a deployment `splunkUfDeploymentProblem` refuses. */
export function splunkUfPlanParts(opts: SplunkUfPlanOptions): SplunkUfPlanParts | undefined {
  if (opts.route !== undefined && splunkUfRouteProblem(opts.route)) return undefined;
  if (opts.splunkDeployment !== undefined && splunkUfDeploymentProblem(opts.placement, opts.splunkDeployment)) return undefined;
  return splunkUfRecipe(opts);
}

/** The docs anchor of a placement. */
export function splunkUfPlacementUrl(placement: SplunkUfPlacement): string {
  return placement === 'per-host' ? SPLUNK_UF_DOC_URL : SPLUNK_UF_HF_DOC_URL;
}
