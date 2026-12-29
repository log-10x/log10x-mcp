/**
 * Compact events for hosts that run the Splunk Universal Forwarder, in the two
 * placements: on each host, through the pipe add-on or as a file relay, or on a
 * heavy forwarder, through the add-on.
 *
 * Source of truth of the add-on: modules
 * pipelines/run/modules/input/forwarder/splunkUF/doc.md (published at
 * SPLUNK_UF_DOC_URL). Its stanzas below are those of the page with the user's
 * values filled in. The add-on holds the engine. In the file relay, Fluent Bit
 * and the Receiver run as containers on the host, the Receiver on the pinned
 * edge image.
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
import { RESULT_APP_VERSION } from './collector-splunk.js';
import { splunkResultProbe } from './splunk-hec-plan.js';
import { RESTART_NOTE, restartLines, splunkOwner } from './splunk-restart.js';
import { fieldProfileModule, type SplunkFieldProfile } from './cribl.js';
import { ADD_ON_ARCHIVE_SHA256, EDGE_MANIFEST_IMAGE } from '../runtime-image.js';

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
    description: 'On a Linux x86_64 host, the Log10x add-on reads the log and gives compact events to the Universal Forwarder, which starts and stops it.',
  },
  {
    value: 'file-relay',
    label: 'File relay',
    description: 'On another Linux host with Docker, Fluent Bit writes the compact events to a second folder, which the Universal Forwarder monitors.',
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
export const SPLUNK_UF_HF_DOC_URL = `${SPLUNK_UF_DOC_URL}#heavy-forwarder`;
const SPLUNK_APP_SETUP_URL = 'https://doc.log10x.com/apps/receiver/compact/splunk/';
const OUTBOUND_URL = 'https://doc.log10x.com/security/outbound/';
const SEARCH_REPORT_URL =
  'https://github.com/log-10x/splunk-app/blob/main/tenx-for-splunk/README.md#which-searches-change-when-a-source-moves';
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
  /** Per-host: the sourcetype the events have when sent raw. Heavy forwarder: the sourcetype routed to the add-on. */
  sourcetype?: string;
  /** Per-host: the application's log file (in folder A). */
  logPath?: string;
  /** Per-host: test with the public sample log, downloaded to its own folder, in place of `logPath`. */
  sampleLog?: boolean;
  /** Field profile of the source, loaded as the Receiver's last argument. */
  fieldProfile?: SplunkFieldProfile;
  /** Heavy forwarder: minutes an event file is kept before the clean-up job deletes it. */
  cleanupMinutes?: number;
}

export interface SplunkUfPlanParts {
  hosts: string;
  notes: string[];
  install: PlanStep[];
  verify: VerifyProbe[];
  teardown: PlanStep[];
}

function receiverArgs(fieldProfile: SplunkFieldProfile | undefined): string {
  const parts = ['@run/input/forwarder/fluentbit @apps/receiver', ...SPLUNK_RECEIVER_OPTIONS];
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

/** Restarts Splunk in /opt/splunk, as the user it runs as. */
export const RESTART_HF = restartLines('/opt/splunk');
/** Restarts the Universal Forwarder, as the user it runs as. */
export const RESTART_UF = restartLines('/opt/splunkforwarder');
/** The blocks of the file relay name their user: Docker takes root, and the forwarder's files belong to its user. */
const AS_ROOT = '# Run this block as root.';
const AS_FORWARDER = '# Run this block as the user the forwarder runs as.';
/** Who runs the commands of the plans that need no root. */
const RUN_AS = 'Run every command of the plan, checks included, as the user that Splunk, or the Universal Forwarder, runs as on that host. None needs root, except the restart of a systemd unit on a host that keeps it to root.';
/** How many restarts a plan has on the host of the forwarder. */
const restarts = (host: string, install: string): string =>
  `The plan restarts the ${host} ${install}, and once in the removal. On Splunk itself, each block with a restart restarts its own instance once.`;
const HF_RESTARTS = restarts('heavy forwarder', 'once in the install');
const ufRestarts = (opts: SplunkUfPlanOptions): string => restarts('Universal Forwarder', opts.sampleLog ? 'once in the install' : 'twice in the install');
const HF_RUN_AS = 'Run every command of the plan, checks included, as the user Splunk runs as on that host. None needs root, except the optional mount of a disk, and the restart of a systemd unit on a host that keeps it to root.';
const ASKS_LOGIN = '# The commands with splunk install app and the checks with splunk search ask for the Splunk admin login.';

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

/** The commands that load the index file, for each place Splunk runs. */
const INDEX_FILES_COMMANDS = [
  { label: STANDALONE, commands: [RESTART_HF] },
  { label: CLUSTER_MANAGER, commands: ['/opt/splunk/bin/splunk apply cluster-bundle --answer-yes'] },
];
/** Where the package of the Log10x App is saved: a folder every login of the host can write to. */
const APP_TGZ = '/tmp/tenx-for-splunk.tgz';
const APP_READABLE = `# The login that saves it lets the Splunk user read it: chmod a+r ${APP_TGZ}`;
const APP_INSTALL =
  `/opt/splunk/bin/splunk install app ${APP_TGZ} -update 1 && {\n${RESTART_HF}\n}`;

/** The risk of the route through a heavy forwarder, for every plan that names it. */
export const HF_DISK_WARNING =
  'The file destination of the route writes the events to files. A guard turns the route off when the disk of the event files runs low: the route stays off, and new events arrive raw, until `rfs.sh on` is run. Where the guard does not run, or that disk fills faster than the guard works, Splunk loses events and may not report it.';

/** What the add-on does and who runs the blocks, before any step or check names it. */
function addOnIntro(where: string, runAs: string[]): string[] {
  return [
    `# The Log10x add-on in the ${where} turns each event into a compact event: a short template id and the event's own values.`,
    '# A template is the text that all events of one kind share. The add-on sends it as a template record, which goes to the index tenx_dml.',
    ...runAs,
  ];
}

/** What the Receiver is, before any step or check names it. */
function receiverIntro(where: string): string[] {
  return [
    `# The Log10x Receiver, a container that runs ${where}, turns each event into a compact event: a short template id and the event's own values.`,
    '# A template is the text that all events of one kind share. The Receiver sends it as a template record, which goes to the index tenx_dml.',
    '# Run the commands on Splunk as the user Splunk runs as. On the host of the forwarder, each block names its user: the containers take root.',
    `# ${RESTART_NOTE}`,
  ];
}

const SEARCH_HEAD = 'Search head, or the standalone instance';

/** The Log10x App and its `tenx-events` macro on the search head. `minimum` is the app version the checks of the plan need. */
function searchHeadGroup(index: string, before: string[], after: string[], minimum?: string): { label: string; commands: string[] } {
  return {
    label: SEARCH_HEAD,
    commands: [
      ...before,
      `# Download the Log10x App package${minimum ? `, version ${minimum} or later,` : ''} from Splunkbase and save it as ${APP_TGZ}.`,
      APP_READABLE,
      '# The command below installs the package, asks for the Splunk admin login and restarts Splunk.',
      "# After the restart, in Splunk Web, Settings > Advanced search > Search macros, set the Log10x App's tenx-events macro to:",
      `#    index=${index} (sourcetype::tenx_encoded OR tenx_sourcetype::*)`,
      "#    The app's tx macro, dashboards and Field Replay read only the compact events this macro selects. Where it already names another index, keep that one and add this one with OR.",
      ...after,
      `# The rest of the app's setup: ${SPLUNK_APP_SETUP_URL}`,
      '# Splunk takes a moment to start after a restart. When the command says that splunkd is unreachable, run it again.',
      APP_INSTALL,
    ],
  };
}

const expansionQuestion = (where: string): string =>
  'Does the `tx` search macro return the original events? ' +
  `Run it on ${where}; the count of expanded events is above 0. The Log10x App's macro rebuilds the original events from the compact ones. ` +
  'When the count is 0, run it again after six minutes, since the app loads new templates every five minutes.';

const CLOUD_EXPANSION_QUESTION =
  "Does the `tx` search macro return the original events? Run the search in Splunk Web. The Log10x App's macro rebuilds the original events from the compact ones.";
const CLOUD_EXPANSION_EXPECT =
  'One row whose `count` is above 0. The app loads new templates every five minutes, so run the search again after five minutes when the count is 0.';

const INDEX_FILES_WHERE_CHOSEN: Partial<Record<SplunkDeployment, string>> = {
  standalone: 'Write the file on the instance and restart it. The folder of each index file is new, so create it first.',
  'indexer-cluster':
    'Write the file on the cluster manager (`master-apps` before Splunk 9.0), where `repFactor = auto` makes the peers replicate the indexes, ' +
    'and push the configuration bundle; the manager restarts the peers when the bundle needs it. The folder of each index file is new, so create it first.',
};

const INDEX_FILES_WHERE =
  'Write the first file on a standalone instance, or on each indexer outside a cluster, and restart it. ' +
  'On an indexer cluster, write the second file on the cluster manager instead (`master-apps` before Splunk 9.0), where `repFactor = auto` makes the peers replicate the indexes, ' +
  'and push the configuration bundle from the cluster manager; the manager restarts the peers when the bundle needs it. The folder of each index file is new, so create it first. ' +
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
  'Each block names the user that runs it: the containers take root, and the files of the Universal Forwarder belong to its user.',
  RESTART_NOTE,
];
const PIPE_CLOUD_NOTES = [
  RUN_AS,
  RESTART_NOTE,
];
const CLOUD_SCOPE = 'The Splunk side of this plan has been run on a Splunk Cloud trial stack of one node, and the forwarder side against a standalone Splunk Enterprise instance.';
const CLOUD_SCOPE_ONE_LOG = 'The install and the removal of this plan have been run on a Linux host against a Splunk Cloud trial stack of one node.';

/** Selects compact events by the indexed field each of them carries, whichever sourcetype the app indexes them under. */
const COMPACT_EVENTS = 'tenx_sourcetype=*';

/** Selects the raw events of a log. Its compact events carry the same source, and the original sourcetype where the app's transform sets it. */
const rawEvents = (log: string): string => `index=* NOT ${COMPACT_EVENTS} source="${log}"`;

/** What the removal leaves in Splunk. */
const keepIndexed = (index: string): string => ` Keep the Log10x App and the indexes \`${index}\` and \`tenx_dml\` as long as the compact events already indexed are searched.`;

/** What the forwarder's own monitor does when a per-host plan is removed, and how to find the lines it sends twice. */
const sentTwice = (log: string, ran: string): string =>
  `The monitor resumes \`${log}\` where it stopped when the install turned it off and sends raw the lines written since, which Splunk already holds compact. ` +
  'Those lines are then indexed twice, and the second copy counts as ingest. ' +
  `To find the raw copies, run \`| tstats count where ${rawEvents(log)}\` over the time ${ran} ran; the search misses lines whose timestamp Splunk cannot parse. ` +
  'A user with the `delete_by_keyword` capability, which Splunk grants through the `can_delete` role and not to admin, can remove such lines from search with `| delete`. ' +
  'They stay on disk: `| delete` frees no disk space and does not undo the license usage of their indexing.';

/** What per-host compaction leaves out, and the placement that keeps it. */
const indexTimeRulesNotes = (opts: SplunkUfPlanOptions): string[] => [
  'On each host the heavy forwarder\'s index-time rules (index overrides, masks, `nullQueue` filters) do not apply to compact events.',
  ...(onCloud(opts) ? [] : [`To keep those rules, compact the events on the heavy forwarder: ${SPLUNK_UF_HF_DOC_URL} ${HF_DISK_WARNING}`]),
];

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
    question: `${first} Run it on the search head ten minutes after the forwarder restart; the count of raw events from \`${log}\` is 0. A log that wrote nothing in the last five minutes also gives 0, so run the check while the log is being written.`,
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
/** The folder of the sample on the add-on's route: the user the forwarder runs as can create it. */
const PIPE_SAMPLE_FOLDER = '/opt/splunkforwarder/var/tenx-lab';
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

/** Where the monitor is changed when a deployment server manages it: a push replaces the forwarder's copy. */
const DEPLOYMENT_SERVER_COPY = "Where a deployment server manages the monitor, change the app's copy under `etc/deployment-apps` on that server.";
/** What the overlap of the add-on and the monitor does to a count. */
const BOTH_WAYS = 'From the restart that started the add-on to the restart that ends this step, each new line reaches Splunk raw and compact, so a count over that window counts it twice. Where root runs that last restart, the window lasts until root has run it.';

/** The edit that turns off the forwarder's own monitor of the log, as data beside the commands of its step. `once` is the condition it waits for. */
function stopMonitorEdit(log: string, pattern: string, around: Pick<HandEdit, 'before' | 'beforeLabel' | 'after'>, more: string[] = [], once = ''): HandEdit {
  return {
    ...around,
    instruction: `${once ? `${once}, set` : 'Set'} \`disabled = 1\` in the forwarder's own monitor stanza for \`${log}\`.`,
    more: [
      `The list shows the file that sets each stanza. ${DISABLED_LINE}`,
      DEPLOYMENT_SERVER_COPY,
      'Where a stanza takes the log together with other files, add this to its `blacklist` instead, after a `|` when it has one:',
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
    more: 'The stanza is the one the install changed. After its restart, the forwarder reads on from where the monitor stopped, so the lines written since then are sent again as original events.\n\n' + DEPLOYMENT_SERVER_COPY,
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

/** The Splunk side of the per-host plans. `intro` opens its commands with what the plan installs on the host. */
function prepareStep(opts: SplunkUfPlanOptions, index: string, intro: string[]): PlanStep {
  if (onCloud(opts)) return cloudPrepareStep(index);
  return {
    title: 'Prepare Splunk',
    rationale:
      'Splunk needs two indexes and the Log10x App before the Universal Forwarder sends compact events to it. ' +
      `On the indexers, create the index \`tenx_dml\` for template records and the compact index \`${index}\`, leaving out the compact index when it exists. ` +
      `${(opts.splunkDeployment && INDEX_FILES_WHERE_CHOSEN[opts.splunkDeployment]) ?? INDEX_FILES_WHERE} ` +
      `Install the Log10x App on the search heads and on the instances that parse the events, the indexers or the heavy forwarder the Universal Forwarder sends to, as its page shows: ${SPLUNK_APP_SETUP_URL}`,
    files: ofDeployment(indexFiles(['tenx_dml', index]), opts.splunkDeployment),
    commands: intro,
    commandGroups: [
      ...ofDeployment(INDEX_FILES_COMMANDS, opts.splunkDeployment),
      searchHeadGroup(index, [], [
        `# Where the events are parsed on another instance, an indexer or a heavy forwarder in front of the indexers, install the app or its _indexers package there: ${APP_TIERS_URL}`,
      ], RESULT_APP_VERSION),
    ],
  };
}

function downloadStep(log: string, runAs: string[] = []): PlanStep {
  return {
    title: 'Download the sample log',
    rationale:
      'The sample is the container logs of the OpenTelemetry demo, as Kubernetes JSON records. ' +
      'Run it on one host. The sample is 215 MB, ' + SAMPLE_LINES + ' lines. ' +
      'Splunk receives it as compact events and template records, which add less than 215 MB to license use.',
    commands: [...runAs, `mkdir -p ${splitPath(log).dir}`, `curl -fL -o ${log} ${SAMPLE_URL}`],
  };
}

function fileRelayParts(opts: SplunkUfPlanOptions): SplunkUfPlanParts {
  const { sample, log, index, fieldProfile, folderB } = perHostValues(opts);
  const { dir, file } = splitPath(log);
  const files = perHostFiles(opts);
  const relayed = `${folderB}/${file}`;
  const install: PlanStep[] = [
    ...(sample ? [downloadStep(log, [AS_ROOT])] : []),
    prepareStep(opts, index, [...receiverIntro('beside the Universal Forwarder'), `# ${ufRestarts(opts)}`]),
    {
      title: 'Write the Fluent Bit configuration files',
      rationale:
        'Fluent Bit runs twice beside the forwarder: once to read the log for the Log10x Receiver, and once to write the compact events to files. ' +
        `The first Fluent Bit reads \`${log}\` and sends each line to the Receiver. ` +
        `The second writes the compact events to \`${relayed}\` and the template records to \`${folderB}/templates.log\`. ` +
        `With \`Read_from_Head true\` the first Fluent Bit reads the whole file once, from its start${sample ? '' : ', including any lines the forwarder has already sent raw. Splunk receives those lines again as compact events, and they count as ingest'}. ` +
        'The folder of each file is new, so create it first.',
      files: [files.front, files.back],
      commands: [
        ...sendsToStack(opts, 'Universal Forwarder'),
        AS_ROOT,
        `# Fluent Bit reads the log in ${dir} and writes the compact events and the template records to ${folderB}.`,
        `mkdir -p ${folderB} /opt/tenx/fluent-bit /opt/tenx/fluent-bit-back`,
        '# The user the forwarder runs as must be able to enter the folder of the compact events, whatever the umask of root:',
        `chown ${splunkOwner('/opt/splunkforwarder')} ${sample ? `${dir} ` : ''}${folderB}`,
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
              AS_FORWARDER,
              ...LIST_MONITORS,
              `# In the monitor of ${log} itself, set disabled = 1. ${DISABLED_LINE.replace(/`/g, '')}`,
              `# In a monitor of a folder above it or above ${folderB}, or with a wildcard that matches either, add this pattern to blacklist:`,
              `#    ${blacklistRegex(log)}`,
              RESTART_UF,
            ],
            handEdit: stopMonitorEdit(
              log,
              blacklistRegex(log),
              { before: [AS_FORWARDER, ...LIST_MONITORS], beforeLabel: "List the forwarder's monitor stanzas", after: [RESTART_UF] },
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
        AS_ROOT,
        `docker run -d --restart unless-stopped --name tenx-fluentbit-back \\\n  -v /opt/tenx/fluent-bit-back:/fluent-bit/etc:ro -v ${dir}:${dir} -v ${folderB}:${folderB} ${FLUENT_BIT_IMAGE}`,
        `docker run -d --restart unless-stopped --name tenx-receiver --network container:tenx-fluentbit-back ${EDGE_MANIFEST_IMAGE} \\\n  ${receiverArgs(fieldProfile)}`,
        `docker run -d --restart unless-stopped --name tenx-fluentbit --network container:tenx-fluentbit-back \\\n  -v /opt/tenx/fluent-bit:/fluent-bit/etc:ro -v ${dir}:${dir} ${FLUENT_BIT_IMAGE}`,
      ],
    },
    {
      title: 'Send the compact events with the Universal Forwarder',
      rationale:
        `The Universal Forwarder reads the compact events and template records in \`${folderB}\` and sends them to Splunk. ` +
        'Add a monitor for both files of the folder and restart the forwarder. The folder of the app is new, so create it before the file. ' +
        `The \`source\` setting gives the compact events the path of the original log, \`${log}\`, so that a search on that source finds them.`,
      files: [files.inputs],
      commands: [
        ...(sample
          ? [
              "# With the forwarder's default rate limit, maxKBps = 256, the whole sample takes about 11 minutes to arrive.",
              `# ${SAMPLE_DATES}`,
            ]
          : []),
        '# Write the file and run this block as the user the forwarder runs as.',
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
      question: 'Are the template records indexed? Run it on the search head, where it asks for the Splunk admin login; the count is above 0.',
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
        ? `Are the compact events indexed? Run it on the search head; the full count is ${SAMPLE_LINES}, and a lower count above 0 means events are still arriving.`
        : 'Are the compact events indexed? Run it on the search head; the count is above 0.',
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
        expansionQuestion('the search head') +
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
  const kept = keepIndexed(index);
  const removeRelay = ['rm -rf /opt/splunkforwarder/etc/apps/tenx_relay', RESTART_UF];
  const removeContainers = (files: string): string[] => [
    AS_ROOT,
    'docker rm -f tenx-fluentbit tenx-receiver tenx-fluentbit-back',
    `rm -rf ${files} /opt/tenx/fluent-bit /opt/tenx/fluent-bit-back`,
    'rmdir /opt/tenx',
  ];
  const teardown: PlanStep[] = [
    {
      title: 'Stop the Fluent Bit that reads the log',
      rationale: `No new line of \`${log}\` may reach the Receiver while the forwarder sends the last compact events. Wait until the files of \`${folderB}\` stop growing.`,
      commands: [AS_ROOT, 'docker stop tenx-fluentbit'],
    },
    ...(sample
      ? [
          {
            title: 'Remove the relay from the Universal Forwarder',
            rationale: 'Removes the app `tenx_relay` from the Universal Forwarder and restarts it without the app.',
            commands: [AS_FORWARDER, ...removeRelay],
          },
          {
            title: 'Remove the containers and the sample log',
            rationale: `Removes the containers, their files and \`${dir}\` with the sample log. The indexed events stay in \`${index}\` and \`tenx_dml\`.${kept}`,
            commands: removeContainers(dir),
          },
        ]
      : [
          {
            title: 'Return the log file to the Universal Forwarder',
            rationale:
              `Returns \`${log}\` to the forwarder's own monitor. ` +
              `Undo the change that stopped the forwarder's own monitor of \`${log}\`, remove the app \`tenx_relay\` from the Universal Forwarder, then restart it. ` +
              sentTwice(log, 'the relay'),
            commands: [`# ${undoMonitorEdit(log)}`, AS_FORWARDER, ...removeRelay],
            handEdit: returnMonitorEdit(log, removeRelay, 'Remove the relay and restart the forwarder'),
          },
          {
            title: 'Remove the containers and their files',
            rationale: `Removes the containers, their files and the folder of compact events.${kept}`,
            commands: removeContainers(`${folderB} ${dir}/flb-storage ${dir}/flb-storage-back ${log}.db ${log}.db-shm ${log}.db-wal`),
          },
        ]),
    ...(onCloud(opts) ? [cloudTeardownStep(index, 'none')] : []),
  ];
  return {
    hosts: 'Linux hosts that run the Splunk Universal Forwarder, each with Docker',
    notes: [
      `Each host runs Fluent Bit and the Receiver beside its Universal Forwarder. A Linux x86_64 host can take the Log10x add-on instead, which needs no containers: ${SPLUNK_UF_DOC_URL}`,
      ...(sample
        ? [SAMPLE_DATES]
        : [
            'The plan reads one log file. Each further file takes its own `tail` input, its own `file` output and its own monitor stanza with its path as `source`, and a source of another field profile takes its own set of containers.',
            `Rotate the files of \`${folderB}\` with the host's log rotation, as for the application's log.`,
          ]),
      ...(onCloud(opts) ? [...CLOUD_NOTES, ufRestarts(opts), sample ? CLOUD_SCOPE : CLOUD_SCOPE_ONE_LOG] : []),
      ...indexTimeRulesNotes(opts),
    ],
    install,
    verify,
    teardown,
  };
}

// ── Per-host pipe add-on ──

const UF_HOME = '/opt/splunkforwarder';
const PIPE_APPS = `${UF_HOME}/etc/apps`;
const PIPE_APP = `${PIPE_APPS}/TA-tenx-pipe`;
/** The folder splunkd keeps for the add-on's state: its read positions and the events that wait for the forwarder. */
const PIPE_CHECKPOINT = `${UF_HOME}/var/lib/splunk/modinputs/tenx_pipe`;
/** The add-on is a file of the engine release the plans pin, and takes its version. */
const PIPE_VERSION = /:(\d+\.\d+\.\d+)@/.exec(EDGE_MANIFEST_IMAGE)![1];
const PIPE_ARCHIVE = `TA-tenx-pipe-${PIPE_VERSION}-linux-x86_64.tar.gz`;
const PIPE_ARCHIVE_URL = `https://github.com/log-10x/pipeline-releases/releases/download/${PIPE_VERSION}/${PIPE_ARCHIVE}`;
/**
 * Downloads the archive when `/tmp` has no good copy, checks it, unpacks it and creates `folders`. A line that fails stops the block.
 * `turnedOff` names the files with which a removal that was not finished keeps the apps off.
 */
const installAddOn = (apps: string, folders: string, turnedOff: string): string =>
  [
    `sum="${ADD_ON_ARCHIVE_SHA256[PIPE_VERSION]}  /tmp/${PIPE_ARCHIVE}"`,
    `{ [ ! -e /tmp/${PIPE_ARCHIVE} ] || [ -r /tmp/${PIPE_ARCHIVE} ] || { echo "$(id -un) cannot read /tmp/${PIPE_ARCHIVE}. The login that saved it runs: chmod a+r /tmp/${PIPE_ARCHIVE}"; false; }; } \\`,
    `  && { echo "$sum" | sha256sum -c > /dev/null 2>&1 || curl -fL -o /tmp/${PIPE_ARCHIVE} ${PIPE_ARCHIVE_URL}; } \\`,
    '  && echo "$sum" | sha256sum -c \\',
    `  && tar -xzf /tmp/${PIPE_ARCHIVE} -C ${apps} \\`,
    `  && mkdir -p ${folders} \\`,
    `  && rm -f ${turnedOff} \\`,
    `  && { rm -f /tmp/${PIPE_ARCHIVE} 2> /dev/null || echo "The add-on is installed. The login that saved /tmp/${PIPE_ARCHIVE} can delete it."; }`,
  ].join('\n');
const PIPE_HOSTS = 'Linux hosts on x86_64 that run the Splunk Universal Forwarder 10.4.3 as a user other than root';

/** The values of the add-on's plan. The sample log has a folder the user of the forwarder can create. */
function pipeValues(opts: Omit<SplunkUfPlanOptions, 'placement'>) {
  const values = perHostValues(opts);
  return { ...values, log: values.sample ? `${PIPE_SAMPLE_FOLDER}/${splitPath(SAMPLE_LOG).file}` : values.log };
}

/** The stanza name of a log: its file name without the extension. `templates` is the add-on's own stanza, and a name may not begin with a dot. */
function pipeStanza(log: string): string {
  const { file } = splitPath(log);
  const dot = file.lastIndexOf('.');
  const name = (dot > 0 ? file.slice(0, dot) : file).replace(/^\.+/, '') || 'log';
  return name === 'templates' ? file : name;
}

const PIPE_SECOND_LOG = '# For another log, add a stanza to this file. Writing the file again removes the stanzas it has.\n';

/** The add-on's local settings: the template stanza and the stanza of the log. */
export function pipeFiles(opts: Omit<SplunkUfPlanOptions, 'placement'> = {}): { inputs: PlanFile } {
  const { sample, log, index, sourcetype, fieldProfile } = pipeValues(opts);
  const inputs = `${sample ? '' : PIPE_SECOND_LOG}[tenx_pipe://templates]
disabled = 0

[tenx_pipe://${pipeStanza(log)}]
path = ${log}
index = ${index}
_meta = tenx_sourcetype::${sourcetype}
${sample ? 'start = head\n' : ''}${fieldProfile ? `fields = ${fieldProfile}\n` : ''}`;
  return { inputs: { path: `${PIPE_APP}/local/inputs.conf`, language: 'ini', contents: inputs } };
}

/** Turns an app off at the next restart. Its files stay until then, because Splunk still runs it. */
const turnOffApp = (app: string): string => `printf '[install]\\nstate = disabled\\n' > ${app}/local/app.conf`;

/**
 * Deletes `paths` once Splunk in `home` has restarted without the add-on `app`. The add-on can be away for a moment while Splunk
 * starts it again, so the time splunkd has run is compared with the time since the app was turned off.
 * `left` prints what the add-on has not read or not sent. Then it deletes the folder the add-on works in, and lists what is left.
 */
const deleteOnceStopped = (home: string, app: string, paths: string, left?: string): string[] => [
  '# This deletes nothing until Splunk has restarted without the add-on. It ends with "nothing left", or with the files that remain.',
  [
    `off=${app}/local/app.conf; age=$(( $(date +%s) - $(stat -c %Y $off 2> /dev/null || date +%s) ))`,
    `up=$(ps -o etimes= -p "$(head -n 1 ${home}/var/run/splunk/splunkd.pid 2> /dev/null)" 2> /dev/null)`,
    `if [ -d ${app} ] && [ \${up:-0} -ge $age ] || pgrep -f '^(/bin/sh )?${app.replace('/TA-', '/[T]A-')}/' > /dev/null; then`,
    '  echo "Nothing deleted: Splunk still runs the add-on. Turn it off and restart Splunk first. Where root restarts Splunk, root\'s line comes first."',
    ...(left
      ? [
          `elif left=$(${left}); [ -n "$left" ]; then`,
          '  echo "Nothing deleted: these events are not in Splunk yet. Delete $off, restart Splunk, and go back to the step that waits for the add-on."; echo "$left"',
        ]
      : []),
    'else',
    `  rm -rf ${paths}`,
    // The add-on works in /tmp/tenx, which a second Splunk on the host may use too.
    `  pgrep -f '^(/bin/sh )?/[^ ]*/[T]A-tenx-pipe/' > /dev/null && echo "Kept /tmp/tenx: another add-on on the host uses it." || rm -rf /tmp/tenx`,
    `  find ${paths} /tmp/tenx 2> /dev/null | grep . || echo "nothing left"`,
    'fi',
  ].join('\n'),
];

function pipeParts(opts: SplunkUfPlanOptions): SplunkUfPlanParts {
  const { sample, log, index } = pipeValues(opts);
  const { dir, file } = splitPath(log);
  const relay = fileRelayParts(opts);
  const sharedProbe = (name: string): VerifyProbe => relay.verify.find((p) => p.name === name)!;
  const blacklist = logPatterns(log).join('|');
  const engine = `^${PIPE_APP.replace('/TA-', '/[T]A-')}/engine/tenx .*/${pipeStanza(log).replace(/[^A-Za-z0-9_-]/g, '.')}/engine.conf`;
  const listAndWait = [
    ...LIST_MONITORS,
    '# Leave the monitor on until this prints "The add-on runs."',
    // An engine that cannot read its settings ends within seconds, so a second look follows the first.
    `timeout 60 sh -c "runs() { [ -s ${PIPE_CHECKPOINT}/${pipeStanza(log)}/positions ] && ! grep -qs '^state *= *disabled' ${PIPE_APP}/local/app.conf && pgrep -f '${engine}' > /dev/null; }; until runs && sleep 5 && runs; do sleep 1; done" && echo "The add-on runs." || echo "The add-on does not run. Where root restarts the forwarder, check first that root has run the line the last restart printed. Otherwise read the lines with tenx_pipe in ${UF_HOME}/var/log/splunk/splunkd.log."`,
  ];
  const install: PlanStep[] = [
    ...(sample ? [downloadStep(log)] : []),
    prepareStep(opts, index, addOnIntro('Universal Forwarder', [
      `# ${RUN_AS}`, `# ${RESTART_NOTE}`, `# ${ufRestarts(opts)}`, ASKS_LOGIN,
    ])),
    {
      title: 'Install the Log10x add-on on the Universal Forwarder',
      rationale:
        'The add-on, `TA-tenx-pipe`, reads the log and gives compact events to the Universal Forwarder, which sends them with its own outputs. ' +
        'The add-on holds the engine it runs, so the host needs no other package.',
      commands: [
        ...sendsToStack(opts, 'Universal Forwarder'),
        ...(sample ? [] : [`# The user the forwarder runs as needs read access to ${log} and to its folders.`]),
        installAddOn(PIPE_APPS, `${PIPE_APP}/local`, `${PIPE_APP}/local/app.conf`),
      ],
    },
    {
      title: 'Configure the Log10x add-on',
      rationale:
        `Tells the add-on to read \`${log}\` and send its compact events to the index \`${index}\`. ` +
        'The stanza `templates` sends the template records to `tenx_dml`. ' +
        'With the `_meta` line, the Log10x App applies the field extractions of the original sourcetype to the expanded events. ' +
        (sample
          ? '`start = head` reads the sample from its start.'
          : "The add-on reads only the lines written after it starts, while the forwarder's own monitor still reads the log. " +
            'From that restart until the monitor is turned off, Splunk receives each line twice, raw and compact, so that no line is lost at the switch.'),
      files: [pipeFiles(opts).inputs],
      commands: [
        ...(sample ? ["# The forwarder's rate limit, maxKBps = 256 by default, sets how long the sample takes to arrive.", `# ${SAMPLE_DATES}`] : []),
        sample
          ? '# The setting start = head makes the add-on read the sample from its start.'
          : '# The add-on starts at the end of the log and reads only the lines written after this restart.',
        `{ [ -x ${PIPE_APP}/engine/tenx ] || { echo "Not restarted: the add-on is not in ${PIPE_APP}. Run the step that installs it first."; false; }; } && {\n${RESTART_UF}\n}`,
      ],
    },
    ...(sample
      ? []
      : [
          {
            title: 'Switch the log to the Log10x add-on',
            rationale:
              `Turns off the forwarder's own monitor of \`${log}\` once the add-on has saved its place in the log, which it does also while nothing writes to it. ` +
              'The btool command shows each monitor with the file that sets it. ' +
              `The pattern for \`blacklist\` takes the log and its rotated copies named like ${rotatedNames(file)}, with or without \`.gz\`, \`.bz2\` or \`.xz\`. ` +
              'After the restart, the add-on reads on from its saved place.',
            commands: [
              `# ${BOTH_WAYS}`,
              ...listAndWait,
              `# In the monitor of ${log} itself, set disabled = 1, in place of any disabled line it has.`,
              '# In a monitor of a folder above it, or with a wildcard that matches it, add this pattern to blacklist, after a | where it has one:',
              `#    ${blacklist}`,
              `# ${DEPLOYMENT_SERVER_COPY.replace(/`/g, '')}`,
              RESTART_UF,
            ],
            handEdit: stopMonitorEdit(log, blacklist, {
              before: [`# ${BOTH_WAYS}`, ...listAndWait],
              beforeLabel: "List the forwarder's monitor stanzas and check the add-on",
              after: [RESTART_UF],
            }, [], 'After the check prints `The add-on runs.`'),
          },
        ]),
  ];
  const verify: VerifyProbe[] = [
    {
      name: 'add-on',
      question: `Is the add-on running? The count is 1, for the stanza \`[tenx_pipe://${pipeStanza(log)}]\`. Each further log stanza adds 1, and \`[tenx_pipe://templates]\` is not counted. When the count is 0, the add-on's errors are in \`${UF_HOME}/var/log/splunk/splunkd.log\`, on lines with \`tenx_pipe\`.`,
      commands: ["pgrep -fc '[T]A-tenx-pipe/engine/tenx '"],
      expectOutput: '^[1-9][0-9]*\\s*$',
      timeoutSec: 60,
    },
    sharedProbe('template records'),
    sharedProbe('compact events'),
    sharedProbe('expansion'),
    ...(sample
      ? []
      : [rawMonitorOff(opts, log), splunkResultProbe({ compactIndex: index, deployment: opts.splunkDeployment })]),
  ];
  // The files go after the restart: until then the forwarder runs the add-on, and creates its checkpoint folder again.
  const stopAddOn = [turnOffApp(PIPE_APP), RESTART_UF];
  const kept = keepIndexed(index);
  const splunkSide = onCloud(opts) ? [cloudTeardownStep(index, 'none')] : [];
  const checkpoint = `The checkpoint folder \`${PIPE_CHECKPOINT}\` holds the add-on's read positions and the events that wait for the forwarder.`;
  const teardown: PlanStep[] = sample
    ? [
        {
          title: 'Stop the Log10x add-on',
          rationale: 'Turns the add-on off and restarts the forwarder, which stops the engine of the add-on.',
          commands: [...stopAddOn],
        },
        {
          title: 'Remove the Log10x add-on and the sample log',
          rationale: `Deletes the add-on, the files it kept and the sample log. ${checkpoint} The indexed events stay in \`${index}\` and \`tenx_dml\`.${kept}`,
          commands: [...deleteOnceStopped(UF_HOME, PIPE_APP, `${PIPE_APP} ${PIPE_CHECKPOINT} ${dir}`)],
        },
        ...splunkSide,
      ]
    : [
        {
          title: 'Return the log file to the Universal Forwarder',
          rationale:
            `Returns \`${log}\` to the forwarder's own monitor and stops the add-on, in one restart. ` +
            'Undo the change to the monitor, turn the add-on off, then restart the forwarder. ' +
            'Where the add-on reads other logs as well, delete the stanza of this log from its `inputs.conf` in place of turning it off, and leave out the block that removes the add-on. ' +
            sentTwice(log, 'the add-on'),
          commands: [
            `# ${undoMonitorEdit(log)}`,
            '# When the monitor is turned back on, the lines written while the add-on ran are sent again as original events.',
            ...stopAddOn,
          ],
          handEdit: returnMonitorEdit(log, stopAddOn, 'Turn the add-on off and restart the forwarder'),
        },
        {
          title: 'Remove the Log10x add-on',
          rationale:
            `Deletes the add-on and the files it kept. ${checkpoint} ` +
            `Events that still wait there are of lines that the monitor sends raw after the same restart, as long as the lines are still in \`${log}\`. ` +
            `Where the log has rotated while the forwarder could not reach its indexers, delete \`${PIPE_APP}/local/app.conf\` and restart the forwarder first, so that the add-on sends them.${kept}`,
          commands: [...deleteOnceStopped(UF_HOME, PIPE_APP, `${PIPE_APP} ${PIPE_CHECKPOINT}`)],
        },
        ...splunkSide,
      ];
  return {
    hosts: PIPE_HOSTS,
    notes: [
      `The Universal Forwarder starts and stops the Log10x add-on: ${SPLUNK_UF_DOC_URL}`,
      `The add-on covers Linux on x86_64. Another Linux host with Docker takes the route \`file-relay\`, and Windows hosts take the route in the docs: ${SPLUNK_UF_FILE_RELAY_DOC_URL}`,
      'The plan has been run with the Universal Forwarder 10.4.3 and with no other version.',
      'Each source stanza runs an engine of its own, whose heap can grow to 1 GB. Events that wait for the forwarder take up to 1 GB of disk for each source stanza.',
      ...(sample
        ? [SAMPLE_DATES]
        : [
            'The plan reads one log file, and each line is one event. Each further log takes its own stanza in the same `inputs.conf`; `event_start` in a stanza joins the lines of a multi-line event.',
            'Where a deployment server manages the forwarders, install the add-on in its `deployment-apps` folder and set `restartSplunkd = true` for it in `serverclass.conf`: a push replaces the whole app on the forwarder, `local` included.',
          ]),
      ...(onCloud(opts) ? [...PIPE_CLOUD_NOTES, ufRestarts(opts), CLOUD_SCOPE] : []),
      ...indexTimeRulesNotes(opts),
    ],
    install,
    verify,
    teardown,
  };
}

// ── On a heavy forwarder ──

const HF_DEFAULT_SOURCETYPE = 'XmlWinEventLog';
const HF_DEFAULT_INDEX = '<index>';
const HF_HOME = '/opt/splunk';
const HF_PIPE_APP = `${HF_HOME}/etc/apps/TA-tenx-pipe`;
const HF_CHECKPOINT = `${HF_HOME}/var/lib/splunk/modinputs/tenx_pipe`;
/** The folder of the file destination, which the add-on reads. */
const HF_RFS = `${HF_HOME}/var/tenx_rfs`;
/** The name of the add-on's stanza, and of its folder below the checkpoint. */
const HF_STANZA = 'files';
/** Matches the command line of the add-on's engine. */
const HF_ENGINE = `^${HF_HOME}/etc/apps/[T]A-tenx-pipe/engine/tenx `;
/** The add-on writes the events of a file to its spool, and syncs it to disk, before it saves the file as read. */
const HF_CLEANUP_MINUTES = 60;
/** The app folder the `_indexers` package installs into. */
const HF_INDEXERS_APP = '/opt/splunk/etc/apps/tenx-for-splunk';
/** True where the whole Log10x App is installed: its `_indexers` package holds no search macros. */
/** The oldest app whose rules read the fields the add-on writes by name. */
const HF_APP_VERSION = '1.4.8';
/** Prints the version in the app.conf it reads, and fails below the oldest one. */
const appVersion = (where: string): string =>
  `awk -F' *= *' '/^version *=/ && !seen { seen = 1; split($2, v, "."); ` +
  `if (v[1] * 1000000 + v[2] * 1000 + v[3] < ${HF_APP_VERSION.split('.').reduce((n, x) => n * 1000 + Number(x), 0)}) { print "Found Log10x App " $2 "; version ${HF_APP_VERSION} or later is needed."; bad = 1 } else print "Found Log10x App " $2 "." } ` +
  `END { if (!seen) print "No version in the ${where}."; exit (bad || !seen) }'`;
const HF_WHOLE_APP = `[ -f ${HF_INDEXERS_APP}/default/macros.conf ]`;
const HF_ROUTE_APP = '/opt/splunk/etc/apps/tenx_route';

/** The free space, in MB, below which the guard turns the route off. It holds twice what arrives in the half minute of the switch at 34 MB a second. */
const HF_FLOOR_MB = 2048;
/** The switch the route's condition reads at index time, and how often Splunk reads it again. */
const HF_SWITCH = `${HF_ROUTE_APP}/lookups/tenx_route.csv`;
const HF_SWITCH_SECONDS = 10;
/** The guard touches this file on each pass, so its age shows whether the guard runs. */
const HF_GUARD_STAMP = `${HF_ROUTE_APP}/lookups/tenx_route.stamp`;
const HF_GUARD_STALE_MINUTES = 3;
/** Splunk sends the files of this folder to `_internal`. */
const HF_GUARD_LOG = `${HF_HOME}/var/log/splunk/tenx_route.log`;
/** What `rfs.sh wait` prints at its end. It compares the last place in `sent` with the pieces of the spool. */
const HF_WAIT_DONE = 'The add-on has read every file and sent every event.';
/** Lists the event files the add-on has not read to the end, deletes the old ones it has, and switches the route: it compares each file's size with the bytes read in `positions`, and the free space with the floor. */
const HF_FILES_SCRIPT = `${HF_ROUTE_APP}/bin/rfs.sh`;
const HF_FILES_SCRIPT_CONTENTS = `#!/bin/sh
# Turns the route to the Log10x add-on on and off, and deletes the event files the add-on has read. splunkd runs guard and clean as scripted inputs.
#   guard            for a minute, turns the route off when the disk has less than the floor free
#   on, off          turns the route on or off, with no restart. It stays off while the add-on or the index rules are not installed
#   state            prints whether the route is on, and fails when it is off, or the guard or the add-on has stopped
#   unread           lists the files the add-on has not read to the end, and the events it has not sent
#   wait             waits until the add-on has read every file and sent every event, with the route off
#   clean <minutes>  deletes the files the add-on has read that are older than <minutes>
# The floor in MB. Splunk pauses indexing and starts no search when the disk of its indexes has less free than minFreeSpace, so on that disk the floor is counted from there.
floor=${HF_FLOOR_MB}
files=${HF_RFS}
switch=${HF_SWITCH}
stamp=${HF_GUARD_STAMP}
log=${HF_GUARD_LOG}
# The add-on keeps a folder here for each of its stanzas. The script reads all of them, so one copy of it serves every stanza.
stanzas=${HF_CHECKPOINT}
addon=${HF_PIPE_APP}
rules=${HF_INDEXERS_APP}
cd / || exit 1
free() { df -Pm "$files" 2>/dev/null | awk 'END { print $4 + 0 }'; }
disk() { df -Pm "$1" 2>/dev/null | awk 'END { print $1, $NF }'; }
set_floor() {
  [ "$(disk "$files")" = "$(disk ${HF_HOME}/var/lib/splunk)" ] || return
  min=$(${HF_HOME}/bin/splunk btool server list diskUsage 2>/dev/null | awk '$1 == "minFreeSpace" { print $3 }')
  size=$(df -Pm "$files" | awk 'END { print $2 + 0 }')
  floor=$(echo "\${min:-5000}" | awk -v floor="$floor" -v size="$size" '{ print int(floor + (/%$/ ? size * $1 / 100 : $1)) }')
}
low() { [ "$(free)" -lt "$floor" ]; }
missing() {
  [ -d "$files" ] || echo "the folder $files"
  [ -x "$addon/engine/tenx" ] || echo "the add-on in $addon"
  grep -qxF '[tenx_pipe://${HF_STANZA}]' "$addon/local/inputs.conf" 2>/dev/null || echo "the stanza [tenx_pipe://${HF_STANZA}] in $addon/local/inputs.conf"
  grep -qxF '[tenx_encoded]' "$rules/default/props.conf" 2>/dev/null || echo "the _indexers package of the Log10x App in $rules"
}
# After a restart of Splunk the engine takes a moment to start, so a second look follows the first.
engine_runs() { pgrep -f '${HF_ENGINE}' > /dev/null || { sleep 15; pgrep -f '${HF_ENGINE}' > /dev/null; }; }
# Before that restart splunkd has loaded neither the route nor the guard.
not_restarted() {
  up=$(ps -o etimes= -p "$(head -n 1 ${HF_HOME}/var/run/splunk/splunkd.pid 2>/dev/null)" 2>/dev/null)
  [ "\${up:-0}" -gt $(( $(date +%s) - $(stat -c %Y "$addon/local/inputs.conf" 2>/dev/null || echo 0) )) ] || return
  echo "Splunk has not restarted since the add-on's inputs.conf was written. Where root restarts Splunk, root's line comes first. The route is $now."
}
is_on() { grep -qx 'tenx,on' "$switch" 2>/dev/null; }
turn() {
  mkdir -p "\${switch%/*}" && printf 'route,state\\ntenx,%s\\n' "$1" > "$switch.new" && mv -f "$switch.new" "$switch" || exit 1
  echo "$(date '+%Y-%m-%d %H:%M:%S %z') level=$2 route=$1 free_mb=$(free) floor_mb=$floor message=\\"$3\\"" >> "$log"
}
positions() { for p in "$stanzas"/*/positions; do [ ! -r "$p" ] || { cat "$p"; echo; }; done; }
# A last line that a full disk cut short counts as read.
list() {
  want=$1; shift
  { positions; echo files; find "$files" -name '*.ndjson' "$@" -printf '%s %p\\n' 2>/dev/null; } | awk '
    $0 == "files" { files = 1; next }
    !files { n = $2; sub(/!$/, "", n); f = substr($0, index($0, "/")); if (n + 0 > read[f] + 0) read[f] = n; next }
    { n = $1; sub(/^[0-9]+ /, ""); print n - read[$0], $0 }' |
  while read -r rest f; do
    done=0
    if [ "$rest" -eq 0 ]; then done=1
    elif [ "$rest" -gt 0 ] && [ "$rest" -lt 1048576 ] && [ "$(tail -c "$rest" "$f" | wc -l)" -eq 0 ]; then done=1; fi
    [ $done -ne "$want" ] || printf '%s\\n' "$f"
  done
}
has_files() { [ -n "$(find "$files" -name '*.ndjson' 2>/dev/null | head -n 1)" ]; }
unread() {
  has_files || return
  if [ -n "$(positions)" ]; then list 0; else echo "Cannot read $stanzas/*/positions, so no file in $files counts as read."; fi
}
# With no spool the add-on has read nothing. The last line of sent names the piece of the spool and the bytes of it that are sent.
unsent() { for d in "$stanzas"/*/spool; do unsent_in "$d"; done; }
unsent_in() (
  cd "$1" 2>/dev/null || exit 0
  [ -s sent ] || { find "$PWD" -name 'events*'; exit 0; }
  tail -n 1 sent | {
    read -r _ piece bytes _; f=events; [ -e "$f.$piece" ] && f=$f.$piece
    [ "$(stat -c %s "$f" 2>/dev/null || echo 0)" = "$bytes" ] && { [ "$f" = events ] || [ ! -s events ]; } || echo "events in $PWD"
  }
)
case $1 in guard | on | off | state) set_floor ;; esac
case $1 in
  guard) mkdir -p "\${stamp%/*}"
    for i in 1 2 3 4 5 6; do
      if is_on && low; then turn off ERROR "The disk of the event files is low, so new events go to the indexers raw."; fi
      touch "$stamp"
      [ $i = 6 ] || sleep 10
    done ;;
  on) lack=$(missing)
    if [ -n "$lack" ]; then echo "Not turned on. Install this first:"; echo "$lack"; exit 1; fi
    if low; then echo "Not turned on: $(free) MB free, and the floor is $floor MB."; exit 1; fi
    turn on INFO "New events go to the Log10x add-on."; touch "$stamp"
    echo "The route is on. $(free) MB free, and the guard turns it off below $floor MB." ;;
  off) turn off WARN "Turned off by hand, so new events go to the indexers raw."; sh "$0" state || true ;;
  state) is_on && now=on || now=off
    if [ -z "$(find "$stamp" -mmin -${HF_GUARD_STALE_MINUTES} 2>/dev/null)" ]; then
      not_restarted && exit 1
      echo "The guard has not run for ${HF_GUARD_STALE_MINUTES} minutes. splunkd runs it as a scripted input of the app tenx_route: check that Splunk runs, that the input is not disabled, and the lines with rfs.sh in ${HF_HOME}/var/log/splunk/splunkd.log. The route is $now."; exit 1
    fi
    if [ $now = on ] && ! engine_runs; then
      not_restarted && exit 1
      echo "The add-on does not run, so new event files wait on the disk. The lines with tenx_pipe in ${HF_HOME}/var/log/splunk/splunkd.log give the reason. The route is on."; exit 1
    fi
    echo "The route is $now. $(free) MB free, and the guard turns it off below $floor MB."; [ $now = on ] ;;
  unread) unread; unsent ;;
  wait) if is_on; then echo "The route is still on. Run this first: sh $0 off"; exit 1; fi
    n=0
    until [ -z "$(find "$files" "$switch" -type f -mmin -2 2>/dev/null; unread; unsent)" ]; do
      n=$((n+1))
      if [ $n -gt 60 ]; then echo "Still waiting after 30 minutes. Not read or not sent:"; unread; unsent; exit 1; fi
      sleep 30
    done
    echo "${HF_WAIT_DONE}" ;;
  clean) has_files || exit 0
    [ -n "$(positions)" ] || { echo "Cannot read $stanzas/*/positions, so no file counts as read."; exit 1; }
    list 1 -mmin "+$2" | while IFS= read -r f; do rm -f -- "$f"; done ;;
  *) echo "Usage: $0 guard | on | off | state | unread | wait | clean <minutes>"; exit 2 ;;
esac
`;

/** Finds the lines of the guard. */
const HF_GUARD_SEARCH = 'index=_internal source=*tenx_route.log route=off';

/** What a restart of the heavy forwarder does to the other sources. */
const HF_RESTART_PAUSE = '# Every source that passes through this heavy forwarder pauses during the restart.';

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

/** The route's test of the index. An event with no index setting reaches the heavy forwarder with the index name `default`, which the indexers store in `main`. */
function hfIndexCondition(index: string): string {
  return index === 'main' ? '(index=="main" OR index=="default")' : `index=="${index}"`;
}

/** The files of the heavy forwarder's route and of the add-on's stanzas, and the clean-up job. */
export function heavyForwarderFiles(opts: Omit<SplunkUfPlanOptions, 'placement'> = {}): {
  state: PlanFile;
  outputs: PlanFile;
  props: PlanFile;
  transforms: PlanFile;
  inputs: PlanFile;
  limits: PlanFile;
  script: PlanFile;
  schedule: PlanFile;
} {
  const sourcetype = opts.sourcetype ?? HF_DEFAULT_SOURCETYPE;
  const index = opts.compactIndex ?? HF_DEFAULT_INDEX;
  const minutes = opts.cleanupMinutes ?? HF_CLEANUP_MINUTES;
  const outputs = `[rfs:tenx]
path = file://${HF_RFS}
format = ndjson
compression = none
partitionBy = day, sourcetype
batchTimeout = 5
fs.timeBeforeClosingFileSecs = 30
`;
  const stanzas = [sourcetype, ...(HF_RECEIVED_SOURCETYPES[sourcetype] ? [HF_RECEIVED_SOURCETYPES[sourcetype]] : [])];
  const props = stanzas.map((s) => `[${s}]\nTRANSFORMS-zzz_tenx = tenx_route_file\n`).join('\n');
  const transforms = `# The index in the condition is the one the events of ${sourcetype} already have. The compact events stay in it.
${index === 'main' ? '# Events a forwarder sends with no index setting have the index name default on this host and go to main.\n' : ''}# $pd:_destinationKey$ names the destination of an event. Splunk's ingest actions write the same key in the route rules they generate in transforms.conf.
[tenx_route_file]
INGEST_EVAL = $pd:_destinationKey$=if(${hfIndexCondition(index)} AND isnull(tenx_sourcetype) AND json_extract(lookup("tenx_route", json_object("route", "tenx"), json_array("state")), "state")=="on", "rfs:tenx", null())

# The lookup that says whether the route is on. Its file must be there while the rule is: without it, Splunk drops the events of ${sourcetype}.
[tenx_route]
filename = tenx_route.csv
`;
  const limits = `# How often, in seconds, Splunk reads the lookup files of index-time rules again. One of them is tenx_route.csv, which says whether the route is on.
# The setting applies to the whole forwarder: every lookup file that an index-time rule reads with lookup() is then read again every ${HF_SWITCH_SECONDS} seconds.
[lookup]
ingest_lookup_refresh_period_secs = ${HF_SWITCH_SECONDS}
`;
  const inputs = `[tenx_pipe://templates]
disabled = 0

# Each compact event keeps the index of its original event. Splunk uses the index below only when a line of the event files names no index.
[tenx_pipe://${HF_STANZA}]
format = rfs
path = ${HF_RFS}/year=*/month=*/day=*/sourcetype=*/*.ndjson
index = ${index}
${opts.fieldProfile ? `fields = ${opts.fieldProfile}\n` : ''}`;
  const script = './bin/rfs.sh';
  const schedule = `# splunkd runs the guard, which looks at the disk every 10 seconds.
[script://${script} guard]
interval = 60
index = _internal
sourcetype = tenx_route
disabled = 0

# splunkd runs the clean-up every ten minutes.
[script://${script} clean ${minutes}]
interval = 600
index = _internal
sourcetype = tenx_route
disabled = 0
`;
  return {
    state: { path: HF_SWITCH, language: 'conf', contents: 'route,state\ntenx,off\n' },
    outputs: { path: `${HF_ROUTE_APP}/local/outputs.conf`, language: 'ini', contents: outputs },
    props: { path: `${HF_ROUTE_APP}/local/props.conf`, language: 'ini', contents: props },
    transforms: { path: `${HF_ROUTE_APP}/local/transforms.conf`, language: 'ini', contents: transforms },
    inputs: { path: `${HF_PIPE_APP}/local/inputs.conf`, language: 'ini', contents: inputs },
    limits: { path: `${HF_ROUTE_APP}/local/limits.conf`, language: 'ini', contents: limits },
    script: { path: HF_FILES_SCRIPT, language: 'bash', contents: HF_FILES_SCRIPT_CONTENTS },
    schedule: { path: `${HF_ROUTE_APP}/local/inputs.conf`, language: 'ini', contents: schedule },
  };
}

/** What a heavy forwarder the add-on does not run on gets. */
export const HF_OTHER_HOSTS =
  'The Log10x add-on runs on Linux x86_64 only, so there is no plan for a heavy forwarder on Windows or on another processor. ' +
  'Send its events through a heavy forwarder on Linux x86_64, or make them compact on each Linux host with the placement `per-host`.';

/** Lists the indexes that hold a sourcetype. */
const indexSearch = (sourcetype: string): string => `| tstats count where index=* sourcetype="${sourcetype}" by index`;

/** The Splunk side of the heavy forwarder plan on Splunk Cloud. The heavy forwarder keeps the credentials it sends to the stack with. */
function cloudPrepareForHeavyForwarder(index: string, sourcetype: string): PlanStep {
  return handActionStep({
    title: 'Prepare Splunk',
    rationale:
      'Splunk needs an index for template records and the Log10x App before the heavy forwarder sends compact events to it. ' +
      'Set them up in Splunk Web as an admin of the stack. ' +
      'The heavy forwarder sends through its `[tcpout]` groups with the credentials it already has for the stack, so no HEC token is needed and those credentials stay as they are. ' +
      `They must be able to write to \`${index}\` and to \`tenx_dml\`.`,
    actions: [
      createTemplateIndexAction(index),
      installAppAction(),
      setMacroAction(index),
      {
        id: 'event-index',
        instruction: `Check that \`${index}\` holds the events of \`${sourcetype}\`.`,
        more: `In Splunk Web, run this search over the last day:\n\n\`${indexSearch(sourcetype)}\`\n\nWhen it lists another index, use that one in place of \`${index}\` in the macro and in the rest of the plan.`,
        comments: `In Splunk Web, run ${indexSearch(sourcetype)} over the last day. When it lists another index, use that one in place of \`${index}\` in the macro and in the rest of the plan.`,
      },
    ],
  });
}

const HF_CLOUD_NOTES = [
  'The Splunk side of this plan has been run on a Splunk Cloud trial stack of one node, and the heavy forwarder side against a standalone Splunk Enterprise instance.',
  HF_RUN_AS,
  RESTART_NOTE,
  HF_RESTARTS,
  'The Splunk admin login that `splunk install app` asks for is the heavy forwarder\'s own. The plan never asks for a login of the stack.',
];

function heavyForwarderParts(opts: SplunkUfPlanOptions): SplunkUfPlanParts {
  const sourcetype = opts.sourcetype ?? HF_DEFAULT_SOURCETYPE;
  const index = opts.compactIndex ?? HF_DEFAULT_INDEX;
  const minutes = opts.cleanupMinutes ?? HF_CLEANUP_MINUTES;
  const f = heavyForwarderFiles(opts);
  const templateRecords = fileRelayParts(opts).verify.find((p) => p.name === 'template records')!;
  const appWork = '/tmp/tenx-app';
  /** The minutes an event file can stay on the disk without any stop. */
  const stay = minutes + 70;
  const recent = '_index_earliest=-24h';
  const compactFilter = `index=${index} (sourcetype=tenx_encoded OR tenx_sourcetype::*) ${recent}`;
  // Every compact event carries the indexed field tenx_sourcetype, and no raw event has it.
  const rawAndCompactSearch = `| tstats count as total count(tenx_sourcetype) as compact where index=* (sourcetype="${sourcetype}" OR tenx_sourcetype="${sourcetype}") _index_earliest=-10m`;
  const rawAndCompact = (where: string): string =>
    `Do all events of \`${sourcetype}\` arrive compact? ${where} more than ten minutes after the restart, because it counts the compact and the raw events of the last ten minutes. ` +
    'Raw events arrived while the route was off, are in an index the condition does not name, or do not pass through this heavy forwarder.';
  const chosen = opts.splunkDeployment;
  // A search head apart from the indexers takes the plain file as well, which a cluster plan labels for it.
  const searchHeadFile = chosen === 'indexer-cluster' ? 'Search head' : STANDALONE;
  const indexFilesHere = [
    ...ofDeployment(indexFiles(['tenx_dml']), chosen),
    ...(chosen === 'indexer-cluster' ? ofDeployment(indexFiles(['tenx_dml']), 'standalone').map((f) => ({ ...f, label: searchHeadFile })) : []),
  ];
  const install: PlanStep[] = [
    onCloud(opts) ? cloudPrepareForHeavyForwarder(index, sourcetype) : {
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
      commands: addOnIntro('heavy forwarder', [
        `# ${HF_RUN_AS}`,
        `# ${RESTART_NOTE}`,
        `# ${HF_RESTARTS}`,
        ASKS_LOGIN,
      ]),
      commandGroups: [
        ...ofDeployment(INDEX_FILES_COMMANDS, chosen),
        {
          label: 'Find the index of the events, on the search head',
          commands: [
            `# The list must show ${index}. When it shows another index, use that one in place of ${index} in the whole plan.`,
            `/opt/splunk/bin/splunk search '${indexSearch(sourcetype)}' -earliest_time -24h`,
          ],
        },
        searchHeadGroup(index, chosen === 'standalone' ? [] : [
          `# On a search head apart from the indexers, write the file labelled "${searchHeadFile}" as well: the app keeps copies of the templates in tenx_dml there.`,
        ], []),
      ],
    },
    {
      title: 'Get and install the Log10x App\'s _indexers package',
      rationale:
        'The heavy forwarder needs the rules of the `_indexers` package to index the compact events of the Log10x add-on. ' +
        `The Log10x App's page shows what to install on each Splunk tier: ${APP_TIERS_URL}. ` +
        'Download the Log10x App package, version 1.4.8 or later, from Splunkbase and save it as `' + APP_TGZ + '`. ' +
        'The first block reads the version in the package and stops with a message below 1.4.8; otherwise it runs `slim partition` on the package and unpacks its `_indexers` package. ' +
        'The second block installs that package. ' +
        `For a heavy forwarder with no outbound route, run the first block on another machine with Splunk, then copy the folder \`${appWork}/out\` to the same path on the heavy forwarder and run the second there.`,
      commands: [],
      commandGroups: [
        {
          label: 'Check the Log10x App package, and unpack the _indexers package from it',
          commands: [
            ...sendsToStack(opts, 'heavy forwarder'),
            `# Download the Log10x App package, version 1.4.8 or later, from Splunkbase and save it as ${APP_TGZ}.`,
            APP_READABLE,
            '# slim can warn about undefined settings such as INGEST_EVAL. The package keeps them.',
            `{ [ -r ${APP_TGZ} ] || { echo "Save the package as ${APP_TGZ} first, readable to $(id -un)."; false; }; } && mkdir -p ${appWork} && tar -xzOf ${APP_TGZ} tenx-for-splunk/default/app.conf | ${appVersion('package')} \\` +
              `\n  && /opt/splunk/bin/slim partition ${APP_TGZ} -o ${appWork}/out \\` +
              `\n  && tar -xzf ${appWork}/out/tenx-for-splunk-*-_indexers.tar.gz -C ${appWork}/out`,
          ],
        },
        {
          label: 'Install the package on the heavy forwarder',
          commands: [
            `# If the package was unpacked on another machine, copy ${appWork}/out to the same path here. The command asks for the Splunk admin login.`,
`# The login that copies it lets the Splunk user read it: chmod -R a+rX ${appWork}`,
            [
              `package=$(ls ${appWork}/out/tenx-for-splunk-*-_indexers/tenx-for-splunk-*-_indexers.tar.gz 2> /dev/null | head -n 1)`,
              `if ${HF_WHOLE_APP}; then`,
              `  ${appVersion('installed app')} ${HF_INDEXERS_APP}/default/app.conf \\`,
              `    && echo "This instance has the whole Log10x App, which holds the same rules." \\`,
              `    || { echo "Update the whole app from the package, then run this block again: /opt/splunk/bin/splunk install app ${APP_TGZ} -update 1"; false; }`,
              'elif [ ! -r "$package" ]; then',
              `  echo "$(id -un) finds no package it can read in ${appWork}/out. If another login copied the folder, that login runs: chmod -R a+rX ${appWork}"; false`,
              'else',
              '  /opt/splunk/bin/splunk install app "$package" -update 1 \\',
              `    && { rm -rf ${appWork} 2> /dev/null || echo "The package is installed. The login that copied ${appWork} can delete it."; }`,
              'fi',
            ].join('\n'),
          ],
        },
      ],
    },
    {
      title: 'Install the Log10x add-on on the heavy forwarder',
      rationale:
        'The add-on, `TA-tenx-pipe`, reads the event files the heavy forwarder writes and passes it compact events, which the forwarder sends with its own outputs. ' +
        'The add-on holds the engine it runs, so the host needs no other package. ' +
        `The heavy forwarder writes the event files to \`${HF_RFS}\`, in Splunk's own folder. ` +
        `With 10 GB raw a day and a stop of 6 hours, a disk of its own needs about ${Math.ceil(5 + (20 / 24) * (stay / 60) + HF_FLOOR_MB / 1024)} GB.`,
      commands: [],
      commandGroups: [
        {
          label: 'Create the folder of the event files',
          commands: [
            '# When the disk of the event files is full, Splunk loses events and may not report it. The disk needs free space for three things together:',
            '#    Twice the raw volume of the sourcetype over the longest stop of the add-on or the indexers.',
            `#    Twice its raw volume over ${stay} minutes. Splunk writes to a file for up to 60 minutes, the clean-up keeps it for ${minutes} more, and it runs every ten.`,
            `#    The guard's ${HF_FLOOR_MB / 1024} GB, and on the disk of Splunk's indexes Splunk's minFreeSpace as well, 5 GB as shipped.`,
            `mkdir -p ${HF_RFS} && df -h ${HF_RFS}`,
          ],
        },
        {
          label: 'Optional, as root: a disk of its own for the event files',
          commands: [
            '# With a disk of its own, event files cannot fill the disk of Splunk. Mounting a disk takes root. Mount it before the restart that starts the route:',
            `#    mount <device> ${HF_RFS} && chown ${splunkOwner(HF_HOME)} ${HF_RFS}`,
            '# Add the mount to /etc/fstab, so that it is there before Splunk starts.',
          ],
        },
        {
          label: 'Install the add-on',
          commands: [
            '# If the heavy forwarder has no outbound route, download the archive on another machine and copy it to /tmp. The block then skips the download.',
            `# The login that saves it lets the Splunk user read it: chmod a+r /tmp/${PIPE_ARCHIVE}`,
            installAddOn(`${HF_HOME}/etc/apps`, `${HF_PIPE_APP}/local ${HF_ROUTE_APP}/local ${HF_ROUTE_APP}/bin ${splitPath(HF_SWITCH).dir}`, `${HF_PIPE_APP}/local/app.conf ${HF_ROUTE_APP}/local/app.conf`),
          ],
        },
      ],
    },
    {
      title: 'Set up the guard and the clean-up of the event files',
      rationale:
        'The guard turns the route off when the disk of the event files runs low, and new events then go to the indexers raw. ' +
        `The clean-up deletes files older than ${minutes} minutes once the add-on has read them. ` +
        'splunkd runs both, from the restart of the next step on. ' +
        'The script changes the lookup file `tenx_route.csv`, which the route reads, so `rfs.sh on` and `rfs.sh off` turn the route on and off with no restart. ' +
        'When the add-on stops, only the guard turns the route off: the event files wait on the disk, and the add-on reads them when it runs again.',
      files: [f.script, f.schedule],
      commands: [],
      commandGroups: [
        {
          label: 'Prepare rfs.sh, the script of the guard and the clean-up',
          commands: [
            `chmod u+x ${HF_FILES_SCRIPT}`,
            `# The guard acts ${HF_FLOOR_MB} MB before the disk is full, or before it reaches Splunk's minFreeSpace where the event files share the disk of Splunk's indexes.`,
            '# The commands rfs.sh on and rfs.sh state print the free space at which it acts on this host.',
            `# Turning the route off takes up to 30 seconds, and half of the ${HF_FLOOR_MB} MB over 30 seconds is ${Math.floor(HF_FLOOR_MB / 2 / 30)} MB of event files a second. For a faster source, raise floor in ${HF_FILES_SCRIPT}.`,
          ],
        },
      ],
    },
    {
      title: 'Route the sourcetype to the Log10x add-on',
      rationale:
        `The heavy forwarder writes the events of \`${sourcetype}\` to files, and the add-on turns them into compact events. ` +
        `The app \`tenx_route\` adds a file destination beside the existing \`[tcpout]\` groups and sends the events of \`${sourcetype}\` in \`${index}\` to it. ` +
        `The compact events are indexed under the sourcetype \`tenx_encoded\`, so searches, alerts and dashboards need the \`tx\` macro before \`sourcetype=${sourcetype}\`, as the last block shows. ` +
        `Where the events go to a second index as well, write the index part of the condition in \`transforms.conf\` as \`(${index === 'main' ? 'index=="main" OR index=="default"' : `index=="${index}"`} OR index=="<other index>")\` and name that index in the \`tenx-events\` macro on the search head. ` +
        `Write \`tenx_route.csv\` first and keep it in place: Splunk drops the events of \`${sourcetype}\` when the rule in \`transforms.conf\` cannot read it. ` +
        'Keep `isnull(tenx_sourcetype)` in the condition: compact events carry that field, and the condition keeps them out of the files.',
      files: [f.state, f.outputs, f.props, f.transforms, f.limits, f.inputs],
      commands: [],
      commandGroups: [
        {
          label: 'Restart the heavy forwarder with the route',
          commands: [
            '# The first line turns the route on, and nothing restarts when it refuses to. ' + HF_RESTART_PAUSE.slice(2),
            `sh ${HF_FILES_SCRIPT} on && {\n${RESTART_HF}\n}`,
          ],
        },
        {
          label: 'Alert on the guard and on the add-on',
          commands: [
            '# Set a Splunk alert on this search, which finds the line the guard writes when it turns the route off:',
            `#    ${HF_GUARD_SEARCH}`,
            "# The search does not see a guard or an add-on that has stopped. For those, have the host's monitoring agent, or a scheduled job of this user, run this line every few minutes and alert when it fails:",
            `sh ${HF_FILES_SCRIPT} state`,
          ],
        },
        {
          label: `Searches on ${sourcetype}: before and after, in Splunk Web`,
          commands: [
            "# Set the Log10x App's tenx-raw-events macro to this under Settings > Advanced search > Search macros, or add this with OR:",
            `#    (index=${index} sourcetype::${sourcetype})`,
            '# A search on the raw and the compact events, before and after:',
            `#    index=${index} sourcetype=${sourcetype} "connection refused" | stats count by host`,
            `#    index=${index} \`tx\` sourcetype=${sourcetype} "connection refused" | stats count by host`,
            '# A tstats count, before and after:',
            `#    | tstats count where index=${index} sourcetype=${sourcetype} by host`,
            `#    | tstats count where index=${index} (sourcetype=${sourcetype} OR tenx_sourcetype=${sourcetype}) by host`,
          ],
        },
      ],
    },
  ];
  const verify: VerifyProbe[] = [
    {
      name: 'add-on',
      question: `Is the add-on running? The count is 1, for the stanza \`[tenx_pipe://${HF_STANZA}]\`; \`[tenx_pipe://templates]\` is not counted. When the count is 0, the add-on's errors are in \`${HF_HOME}/var/log/splunk/splunkd.log\`, on lines with \`tenx_pipe\`.`,
      commands: [`pgrep -fc '${HF_ENGINE}'`],
      expectOutput: '^[1-9][0-9]*\\s*$',
      timeoutSec: 60,
    },
    {
      name: 'guard',
      question: 'Is the route on? The guard turns it off when the disk of the event files runs low, and `sh ' + HF_FILES_SCRIPT + ' on` turns it on again once the disk has room. While the route is off, the add-on still reads the event files that are on the disk. The check also fails when the add-on does not run, or the guard has not run for ' + HF_GUARD_STALE_MINUTES + ' minutes.',
      commands: [`sh ${HF_FILES_SCRIPT} state`],
      expectOutput: '^The route is on\\.',
      timeoutSec: 60,
    },
    {
      name: 'file destination',
      question: `Does the heavy forwarder write the routed events to files? The output lists files with the events of \`${sourcetype}\`. The clean-up deletes files older than ${minutes} minutes once the add-on has read them, so a working setup lists none when no event arrived in that time.`,
      commands: [`find ${HF_RFS} -path '*/sourcetype=${hfPartitionGlob(sourcetype)}/*' -name '*.ndjson' | head -3`],
      expectOutput: '\\.ndjson',
      timeoutSec: 120,
    },
    templateRecords,
    onCloud(opts) ? webProbe({
      name: 'compact events',
      question:
        'Are compact events indexed in the last 24 hours? Run the search in Splunk Web within a day of the restart. ' +
        "It also finds compact events indexed under their original sourcetype, where the app's `tenx-original-sourcetype` transform is turned on. " +
        'After a re-install within 24 hours of a removal, the count includes events of the earlier install.',
      searches: [{ search: `${compactFilter} earliest=0 | stats count`, expect: 'One row whose `count` is above 0.' }],
      timeoutSec: 600,
    }) : {
      name: 'compact events',
      question:
        'Are compact events indexed in the last 24 hours? Run it on the search head within a day of the restart; the count is above 0. ' +
        "The search also finds compact events indexed under their original sourcetype, where the app's `tenx-original-sourcetype` transform is turned on. " +
        'After a re-install within 24 hours of a removal, the count includes events of the earlier install.',
      commands: [`/opt/splunk/bin/splunk search '${compactFilter} | stats count' -earliest_time 0`],
      expectOutput: COUNT_ABOVE_ZERO,
      timeoutSec: 600,
    },
    onCloud(opts) ? webProbe({
      name: 'raw and compact',
      question: rawAndCompact('Run the search in Splunk Web'),
      searches: [{ search: `${rawAndCompactSearch} earliest=0 by index | eval raw=total-compact | table index compact raw`, expect: 'One row, for `' + index + '`, whose `compact` is above 0 and whose `raw` is 0.' }],
      timeoutSec: 1200,
    }) : {
      name: 'raw and compact',
      question: `${rawAndCompact('Run it on the search head')} The one row shows \`${index}\`, \`compact\` above 0 and \`raw\` 0.`,
      commands: [`/opt/splunk/bin/splunk search '${rawAndCompactSearch} by index | eval raw=total-compact | table index compact raw' -earliest_time 0`],
      // One row or more, each with compact events and no raw ones.
      expectOutput: '-\\s*(\\n\\s*\\S+\\s+[1-9][0-9]*\\s+0[ \\t]*)+\\s*$',
      timeoutSec: 1200,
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
      title: 'Turn the route to the Log10x add-on off',
      rationale:
        `Turns the route off with no restart, so that the events of \`${sourcetype}\` go to the indexers raw. ` +
        `Within half a minute no new event reaches \`${HF_RFS}\`, and the add-on reads the files that are there.`,
      commands: [`sh ${HF_FILES_SCRIPT} off`],
    },
    {
      title: 'Wait until the Log10x add-on has sent the last events',
      rationale:
        'Waits until the add-on has read every event file and sent every compact event, because the removal of the files deletes what still waits on the disk. ' +
        'It also waits for two minutes with no change to the files, and stops at once while the route is on. ' +
        `After 30 minutes it stops and lists what is left; the lines with \`tenx_pipe\` in \`${HF_HOME}/var/log/splunk/splunkd.log\` then give the reason.`,
      commands: [
        '# Remove the add-on only after it prints:',
        `#    ${HF_WAIT_DONE}`,
        `sh ${HF_FILES_SCRIPT} wait`,
      ],
    },
    {
      title: 'Remove the Log10x add-on and the files',
      rationale:
        'Removes what the install added to the heavy forwarder, and restarts it. ' +
        'Turn the two apps off, one of which runs the guard and the clean-up, restart the heavy forwarder, then delete the apps, the event files and the checkpoint folder of the add-on. ' +
        'The `_indexers` package of the Log10x App has a block of its own, because an instance that also searches needs the app. ' +
        'Keep the Log10x App on the search head and the `tenx_dml` index as long as the compact events already indexed are searched.',
      commands: [],
      commandGroups: [
        {
          label: 'Turn the two apps off, and restart the heavy forwarder',
          commands: [
            turnOffApp(HF_ROUTE_APP),
            turnOffApp(HF_PIPE_APP),
            HF_RESTART_PAUSE,
            RESTART_HF,
          ],
        },
        {
          label: 'Delete the two apps and their files',
          commands: [
            `# Where ${HF_RFS} is a disk of its own, this empties it and says that it is busy. The mount point stays until root unmounts the disk and removes its line from /etc/fstab.`,
            ...deleteOnceStopped(HF_HOME, HF_PIPE_APP, `${HF_ROUTE_APP} ${HF_PIPE_APP} ${HF_RFS} ${HF_CHECKPOINT} ${HF_GUARD_LOG}`, `[ ! -e ${HF_FILES_SCRIPT} ] || sh ${HF_FILES_SCRIPT} unread`),
          ],
        },
        {
          label: 'Optional: remove the _indexers package',
          commands: [
            '# Only where nobody searches on this instance and no other host sends compact events through it. Splunk stops using the package at its next restart.',
            '# The search head keeps the Log10x App, and the indexers keep tenx_dml, as long as the compact events already indexed are searched.',
            `${HF_WHOLE_APP} && echo "Kept: this is the whole Log10x App, which searches need." || rm -rf ${HF_INDEXERS_APP}`,
          ],
        },
      ],
    },
    ...(onCloud(opts) ? [cloudTemplateTeardownStep(index)] : []),
  ];
  return {
    hosts:
      'the Linux x86_64 host of a heavy forwarder on Splunk 10.4.3 that Universal Forwarders send to and that runs as a user other than root, ' +
      'with the add-ons that parse the sourcetype installed and their inputs disabled',
    notes: [
      'The plan has been run on Splunk 10.4.3 and on no other version.',
      `The heavy forwarder starts and stops the Log10x add-on, and the Universal Forwarders stay as they are: ${SPLUNK_UF_HF_DOC_URL}`,
      HF_OTHER_HOSTS,
      ...(onCloud(opts) ? HF_CLOUD_NOTES : []),
      `As shipped, the engine of the add-on has no licence token and no log10x endpoint, and makes no call to log10x: ${OUTBOUND_URL}`,
      HF_DISK_WARNING,
      'The step that sets up the guard names its floor, the free space that sets how fast a filling disk the guard covers.',
      `The guard does not act when a separate disk of \`${HF_HOME}\` is full, when a disk is out of inodes or over a quota, or when a disk fails.`,
      `The compact events are indexed under the sourcetype \`tenx_encoded\`, and their field \`tenx_sourcetype\` holds \`${sourcetype}\`. The Log10x App indexes them under \`${sourcetype}\` instead only where its \`tenx-original-sourcetype\` transform is turned on: ${ORIGINAL_SOURCETYPE_URL}`,
      `In searches, saved searches, alerts and Dashboard Studio panels, write the \`tx\` macro after the index and time terms and before the search terms: ${SPLUNK_APP_SETUP_URL}`,
      `Without \`tx\`, a search on \`sourcetype=${sourcetype}\` does not return the compact events. With \`sourcetype=${sourcetype}\` after \`tx\`, it returns them, and also the raw events once the macro is set as the last block of the route step shows.`,
      `With \`tenx_sourcetype=${sourcetype}\` before \`tx\`, a search returns the compact events only. The app refuses a search with \`sourcetype=${sourcetype}\` before \`tx\`.`,
      `A \`tstats\` search on or by the sourcetype \`${sourcetype}\` counts no compact events until it names \`tenx_sourcetype\` too, as in the last block of the route step.`,
      'A classic (Simple XML) dashboard of an app other than the Log10x App needs the `tx` macro in the search of each panel.',
      `The search report of the Log10x App lists the saved searches, alerts and dashboard panels that need the \`tx\` macro: ${SEARCH_REPORT_URL}`,
      '`SEDCMD` masks, `nullQueue` filters and index routing set for the sourcetype take effect before the events are written to the files. Fields a rule writes with `WRITE_META` are not on the compact events.',
      'The route is for a sourcetype with no ingest actions ruleset or destination of its own. Install it on the first heavy forwarder the events pass through. A later one receives them already parsed and does not apply it.',
      'Name every index the events can be routed to in the route\'s condition. Events in an index it does not name go to the indexers raw.',
      'The add-on reads up to 2 MB of the event files a second. For a larger volume, raise `read_limit` in its stanza, such as `read_limit = 20M`.',
      'The plan routes one sourcetype. For another, add its stanza to `props.conf` and its index to the condition in `transforms.conf`; writing the files again removes the first one.',
      `Data models do not count compact events indexed as \`tenx_encoded\`. To index each compact event under its original sourcetype for data models, see ${ORIGINAL_SOURCETYPE_URL}`,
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
