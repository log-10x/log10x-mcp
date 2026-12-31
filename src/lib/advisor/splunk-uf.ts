/**
 * Compact events for hosts that run the Splunk Universal Forwarder, in the two
 * placements: on each host, through the pipe add-on or as a file relay, or on a
 * heavy forwarder, whose S3 output sends the events to the add-on.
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
  type CompactedBy,
  type SplunkDeployment,
} from './splunk-deployment.js';
import { RESULT_APP_VERSION } from './collector-splunk.js';
import { splunkResultProbe } from './splunk-hec-plan.js';
import { RESTART_NOTE, restartLines, splunkOwner } from './splunk-restart.js';
import { fieldProfileModule, type SplunkFieldProfile } from './cribl.js';
import { EDGE_MANIFEST_IMAGE, SPLUNK_ADD_ON_RELEASE } from '../runtime-image.js';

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
const HF_RUN_AS = 'Run every command of the plan, checks included, as the user Splunk runs as on that host. None needs root, except the restart of a systemd unit on a host that keeps it to root.';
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

/** What becomes of the events of the heavy forwarder's route while the engine or Splunk is down. */
export const HF_DELIVERY =
  "The same as Splunk's own S3 output: while the engine is down, Splunk keeps the events in its memory and sends them again. A restart of Splunk loses the events still in its memory: those that reached it in its last seconds, or all that wait while the engine is down.";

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

/** Where the index file goes. `labelled` is for a step with a further file for the search head. */
function indexFilesWhere(deployment: SplunkDeployment | undefined, labelled = false): string {
  const where =
    deployment === undefined
      ? 'Write the file that fits (the standalone one also on indexers outside a cluster; on Splunk Cloud, use Splunk Web)'
      : labelled
        ? 'Write each file where its label says'
        : `Write the file on the ${deployment === 'indexer-cluster' ? 'cluster manager' : 'instance'}`;
  return `${where}; its folder is new, so create it first.`;
}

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
function cloudPrepareStep(index: string, by: CompactedBy): PlanStep {
  return handActionStep({
    title: 'Prepare Splunk',
    rationale:
      'Splunk needs two indexes and the Log10x App. ' +
      'Set them up in Splunk Web as an admin of the stack; the forwarder keeps its credentials and needs no HEC token. ' +
      `Where it sends through a heavy forwarder, install the app on that one too: ${APP_TIERS_URL}`,
    actions: [createIndexesAction(index, by), installAppAction(), setMacroAction(index)],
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
  ...(onCloud(opts) ? [] : [`To keep those rules, compact the events on the heavy forwarder: ${SPLUNK_UF_HF_DOC_URL}`]),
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
const BOTH_WAYS = "The add-on starts before the forwarder's own monitor stops, so the switch has no gap: until the restart that ends this step, each new line arrives both raw and compact. Where root runs that restart, the two overlap until root has run it.";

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
    more: 'The stanza is the one the install changed. After its restart, the forwarder reads on from where the monitor stopped, so Splunk also gets the original events of the lines written since then.\n\n' + DEPLOYMENT_SERVER_COPY,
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
function prepareStep(opts: SplunkUfPlanOptions, index: string, by: CompactedBy, intro: string[]): PlanStep {
  if (onCloud(opts)) return cloudPrepareStep(index, by);
  return {
    title: 'Prepare Splunk',
    rationale:
      `Splunk needs the Log10x App and the indexes \`tenx_dml\` and \`${index}\`; leave out an index that exists. ` +
      indexFilesWhere(opts.splunkDeployment),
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
    prepareStep(opts, index, 'Receiver', [...receiverIntro('beside the Universal Forwarder'), `# ${ufRestarts(opts)}`]),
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
      ...(onCloud(opts) ? [...CLOUD_NOTES, ufRestarts(opts)] : []),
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
const PIPE_ARCHIVE = `TA-tenx-pipe-${SPLUNK_ADD_ON_RELEASE.version}-linux-x86_64.tar.gz`;
const PIPE_ARCHIVE_URL = `https://github.com/log-10x/pipeline-releases/releases/download/${SPLUNK_ADD_ON_RELEASE.version}/${PIPE_ARCHIVE}`;
/** The engine, in the folder of the add-on. */
const PIPE_ENGINE = 'linux_x86_64/bin/tenx';
/** Restarts only when the add-on is in `app`. */
const restartWithAddOn = (app: string, restart: string): string =>
  `{ [ -x ${app}/${PIPE_ENGINE} ] || { echo "Not restarted: the add-on is not in ${app}. Run the step that installs it first."; false; }; } && {\n${restart}\n}`;
/**
 * Downloads the archive when `/tmp` has no good copy, checks it, unpacks it and creates `folders`. A line that fails stops the block.
 * `turnedOff` names the file with which a removal that was not finished keeps the add-on off.
 */
const installAddOn = (apps: string, folders: string, turnedOff?: string): string =>
  [
    `sum="${SPLUNK_ADD_ON_RELEASE.sha256}  /tmp/${PIPE_ARCHIVE}"`,
    `{ [ ! -e /tmp/${PIPE_ARCHIVE} ] || [ -r /tmp/${PIPE_ARCHIVE} ] || { echo "$(id -un) cannot read /tmp/${PIPE_ARCHIVE}. The login that saved it runs: chmod a+r /tmp/${PIPE_ARCHIVE}"; false; }; } \\`,
    `  && { echo "$sum" | sha256sum -c > /dev/null 2>&1 || curl -fL -o /tmp/${PIPE_ARCHIVE} ${PIPE_ARCHIVE_URL}; } \\`,
    '  && echo "$sum" | sha256sum -c \\',
    `  && tar -xzf /tmp/${PIPE_ARCHIVE} -C ${apps} \\`,
    `  && mkdir -p ${folders} \\`,
    ...(turnedOff ? [`  && rm -f ${turnedOff} \\`] : []),
    `  && { rm -f /tmp/${PIPE_ARCHIVE} 2> /dev/null || echo "The add-on is installed. The login that saved /tmp/${PIPE_ARCHIVE} can delete it."; }`,
  ].join('\n');
const PIPE_HOSTS = 'Linux hosts on x86_64 that run the Splunk Universal Forwarder 10 as a user other than root';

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
 * Then it lists what is left.
 */
const deleteOnceStopped = (home: string, app: string, paths: string): string[] => [
  '# This deletes nothing until Splunk has restarted without the add-on. It ends with "nothing left", or with the files that remain.',
  [
    `off=${app}/local/app.conf; age=$(( $(date +%s) - $(stat -c %Y $off 2> /dev/null || date +%s) ))`,
    `up=$(ps -o etimes= -p "$(head -n 1 ${home}/var/run/splunk/splunkd.pid 2> /dev/null)" 2> /dev/null)`,
    `if [ -d ${app} ] && [ \${up:-0} -ge $age ] || pgrep -f '^(/bin/sh )?${app.replace('/TA-', '/[T]A-')}/' > /dev/null; then`,
    '  echo "Nothing deleted: Splunk still runs the add-on. Turn it off and restart Splunk first. Where root restarts Splunk, root\'s line comes first."',
    'else',
    `  rm -rf ${paths}`,
    `  find ${paths} 2> /dev/null | grep . || echo "nothing left"`,
    'fi',
  ].join('\n'),
];

function pipeParts(opts: SplunkUfPlanOptions): SplunkUfPlanParts {
  const { sample, log, index } = pipeValues(opts);
  const { dir, file } = splitPath(log);
  const relay = fileRelayParts(opts);
  const sharedProbe = (name: string): VerifyProbe => relay.verify.find((p) => p.name === name)!;
  const blacklist = logPatterns(log).join('|');
  const engine = `^${PIPE_APP.replace('/TA-', '/[T]A-')}/${PIPE_ENGINE} .*/${pipeStanza(log).replace(/[^A-Za-z0-9_-]/g, '.')}/engine.conf`;
  const listAndWait = [
    ...LIST_MONITORS,
    '# Leave the monitor on until this prints "The add-on runs."',
    // An engine that cannot read its settings ends within seconds, so a second look follows the first.
    `timeout 60 sh -c "runs() { [ -s ${PIPE_CHECKPOINT}/${pipeStanza(log)}/positions ] && ! grep -qs '^state *= *disabled' ${PIPE_APP}/local/app.conf && pgrep -f '${engine}' > /dev/null; }; until runs && sleep 5 && runs; do sleep 1; done" && echo "The add-on runs." || echo "The add-on does not run. Where root restarts the forwarder, check first that root has run the line the last restart printed. Otherwise read the lines with tenx_pipe in ${UF_HOME}/var/log/splunk/splunkd.log."`,
  ];
  const install: PlanStep[] = [
    ...(sample ? [downloadStep(log)] : []),
    prepareStep(opts, index, 'add-on', addOnIntro('Universal Forwarder', [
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
        restartWithAddOn(PIPE_APP, RESTART_UF),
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
      commands: [`pgrep -fc '[T]A-tenx-pipe/${PIPE_ENGINE} '`],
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
            "# The forwarder's monitor resumes from where it stopped, so Splunk also gets the original events of the lines written while the add-on ran.",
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
      'Each source stanza runs an engine of its own, whose heap can grow to 1 GB. Events that wait for the forwarder take up to 1 GB of disk for each source stanza.',
      ...(sample
        ? [SAMPLE_DATES]
        : [
            'The plan reads one log file, and each line is one event. Each further log takes its own stanza in the same `inputs.conf`; `event_start` in a stanza joins the lines of a multi-line event.',
            'Where a deployment server manages the forwarders, install the add-on in its `deployment-apps` folder and set `restartSplunkd = true` for it in `serverclass.conf`: a push replaces the whole app on the forwarder, `local` included.',
          ]),
      ...(onCloud(opts) ? [...PIPE_CLOUD_NOTES, ufRestarts(opts)] : []),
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
/** The add-on's stanza for the events Splunk sends to its engines. A rule has a folder whose name begins with it, which the add-on removes once every event is sent. */
const HF_STANZA = 'routed';
/** A rule of the add-on's default/transforms.conf, with the destination and the engine address its default/outputs.conf sets. */
interface HfRule { rule: string; destination: string; address: string }
/** The rule for events with no field profile, or with the one the stanza `routed` names. */
const HF_RULE: HfRule = { rule: 'tenx_compact', destination: 'rfs:tenx', address: '127.0.0.1:9710' };
/** The rules that name a field profile themselves, and the other Windows channel with such a rule. */
const HF_PROFILE_RULES: Partial<Record<SplunkFieldProfile, HfRule & { channel: string; other: SplunkFieldProfile }>> = {
  sysmon: { rule: 'tenx_compact_sysmon', destination: 'rfs:tenx_sysmon', address: '127.0.0.1:9711', channel: 'Sysmon', other: 'windows-security-xml' },
  'windows-security-xml': {
    rule: 'tenx_compact_windows_security_xml',
    destination: 'rfs:tenx_windows_security_xml',
    address: '127.0.0.1:9712',
    channel: 'Windows Security',
    other: 'sysmon',
  },
};
/** The app folder the `_indexers` package installs into. */
const HF_INDEXERS_APP = '/opt/splunk/etc/apps/tenx-for-splunk';
/** The oldest app whose rules read the fields the add-on writes by name. */
const HF_APP_VERSION = '1.4.8';
/** Prints the version in the app.conf it reads, and fails below the oldest one. */
const appVersion = (where: string): string =>
  `awk -F' *= *' '/^version *=/ && !seen { seen = 1; split($2, v, "."); ` +
  `if (v[1] * 1000000 + v[2] * 1000 + v[3] < ${HF_APP_VERSION.split('.').reduce((n, x) => n * 1000 + Number(x), 0)}) { print "Found Log10x App " $2 "; version ${HF_APP_VERSION} or later is needed."; bad = 1 } else print "Found Log10x App " $2 "." } ` +
  `END { if (!seen) print "No version in the ${where}."; exit (bad || !seen) }'`;
/** True where the whole Log10x App is installed: its `_indexers` package holds no search macros. */
const HF_WHOLE_APP = `[ -f ${HF_INDEXERS_APP}/default/macros.conf ]`;
/** Sourcetypes a Windows Universal Forwarder sends before the Windows add-on renames them on the heavy forwarder. */
const HF_RECEIVED_SOURCETYPES: Record<string, string> = {
  XmlWinEventLog: 'XmlWinEventLog:Security',
  WinEventLog: 'WinEventLog:Security',
};

/** The source each Windows profile is for. The Windows channels share a sourcetype. */
const HF_PROFILE_SOURCES: Partial<Record<SplunkFieldProfile, string>> = {
  'windows-security-xml': 'XmlWinEventLog:Security',
  'windows-security-classic': 'WinEventLog:Security',
  sysmon: 'XmlWinEventLog:Microsoft-Windows-Sysmon/Operational',
};
/** The source a plan routes in place of the sourcetype. */
const profileSource = (sourcetype: string, profile: SplunkFieldProfile | undefined): string | undefined =>
  profile && /^(Xml)?WinEventLog\b/.test(sourcetype) ? HF_PROFILE_SOURCES[profile] : undefined;
/** The rule of the plan's profile, where the add-on has one. */
const profileRule = (sourcetype: string, profile: SplunkFieldProfile | undefined) =>
  profile && profileSource(sourcetype, profile) ? HF_PROFILE_RULES[profile] : undefined;
/** Sourcetypes whose fields the Log10x App names without a line in its local/props.conf. */
const HF_NAMED_SOURCETYPES = ['XmlWinEventLog', 'WinEventLog', 'fortigate_traffic', 'fortigate_utm', 'stream:dns', 'stream:ip', 'stream:tcp', '_json', 'csv', 'psv', 'tsv', 'iis', 'exchange'];

/** The heavy forwarder's route. With a field profile, also its stanza, unless the rule names the profile, and the rule that keeps the original sourcetype. */
export function heavyForwarderFiles(opts: Omit<SplunkUfPlanOptions, 'placement'> = {}): { props: PlanFile; inputs?: PlanFile; appProps?: PlanFile } {
  const sourcetype = opts.sourcetype ?? HF_DEFAULT_SOURCETYPE;
  const source = profileSource(sourcetype, opts.fieldProfile);
  const received = HF_RECEIVED_SOURCETYPES[sourcetype];
  const stanzas = source ? [`source::${source}`] : [sourcetype, ...(received ? [received] : [])];
  const own = profileRule(sourcetype, opts.fieldProfile);
  const props = stanzas.map((s) => `[${s}]\nTRANSFORMS-zzz_tenx = ${(own ?? HF_RULE).rule}\n`).join('\n');
  return {
    props: { path: `${HF_PIPE_APP}/local/props.conf`, language: 'ini', contents: props },
    ...(opts.fieldProfile
      ? {
          ...(own ? {} : { inputs: { path: `${HF_PIPE_APP}/local/inputs.conf`, language: 'ini' as const, contents: `[tenx_pipe://${HF_STANZA}]\nfields = ${opts.fieldProfile}\n` } }),
          appProps: { path: `${HF_INDEXERS_APP}/local/props.conf`, language: 'ini' as const, contents: '[tenx_encoded]\nTRANSFORMS-tenx_type = tenx-original-sourcetype\n' },
        }
      : {}),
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
      'Splunk needs an index for template records and the Log10x App. ' +
      'Set them up in Splunk Web as an admin of the stack. ' +
      `The heavy forwarder keeps its credentials for the stack, which must be able to write to \`${index}\` and to \`tenx_dml\`.`,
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
  HF_RUN_AS,
  RESTART_NOTE,
  HF_RESTARTS,
  'The Splunk admin login that `splunk install app` asks for is the heavy forwarder\'s own. The plan never asks for a login of the stack.',
];

function heavyForwarderParts(opts: SplunkUfPlanOptions): SplunkUfPlanParts {
  const sourcetype = opts.sourcetype ?? HF_DEFAULT_SOURCETYPE;
  const index = opts.compactIndex ?? HF_DEFAULT_INDEX;
  const f = heavyForwarderFiles(opts);
  const source = profileSource(sourcetype, opts.fieldProfile);
  const routed = source ?? sourcetype;
  const own = profileRule(sourcetype, opts.fieldProfile);
  const { destination, address } = own ?? HF_RULE;
  const other = own && HF_PROFILE_RULES[own.other];
  const appWork = '/tmp/tenx-app';
  const recent = '_index_earliest=-24h';
  const compactFilter = `index=${index} (sourcetype=tenx_encoded OR tenx_sourcetype::*) ${recent}`;
  const chosen = opts.splunkDeployment;
  // A search head apart from the indexers takes the plain file as well, which a cluster plan labels for it.
  const searchHeadFile = chosen === 'indexer-cluster' ? 'Search head' : STANDALONE;
  const indexFilesHere = [
    ...ofDeployment(indexFiles(['tenx_dml']), chosen),
    ...(chosen === 'indexer-cluster' ? ofDeployment(indexFiles(['tenx_dml']), 'standalone').map((f) => ({ ...f, label: searchHeadFile })) : []),
  ];
  // The add-on has the rules for plain compact events. A field profile needs those of the app.
  const needsIndexersPackage = opts.fieldProfile !== undefined;
  const indexersStep: PlanStep = {
    title: 'Get and install the Log10x App\'s _indexers package',
    rationale:
      `With a field profile, the heavy forwarder needs the \`_indexers\` package of the Log10x App. Details: ${APP_TIERS_URL}. ` +
      `Where it has no outbound route, run the first block on another machine with Splunk, and copy the folder \`${appWork}/out\` to the same path on the heavy forwarder.`,
    commands: [],
    commandGroups: [
      {
        label: 'Check the Log10x App package, and unpack the _indexers package from it',
        commands: [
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
            `fi && mkdir -p ${HF_INDEXERS_APP}/local`,
          ].join('\n'),
        ],
      },
    ],
  };
  const install: PlanStep[] = [
    onCloud(opts) ? cloudPrepareForHeavyForwarder(index, sourcetype) : {
      title: 'Prepare the indexers and the search head',
      rationale:
        `Splunk needs the index \`tenx_dml\` for template records and the Log10x App; the compact events stay in \`${index}\`. ` +
        indexFilesWhere(chosen, chosen === 'indexer-cluster'),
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
            `# The list must show ${index}. When it shows another index, use that one in place of ${index} in the whole plan. When it shows more than one, name each in the tenx-events macro below.`,
            `/opt/splunk/bin/splunk search '${indexSearch(sourcetype)}' -earliest_time -24h`,
          ],
        },
        searchHeadGroup(index, chosen === 'standalone' ? [] : [
          `# On a search head apart from the indexers, write the file labelled "${searchHeadFile}" as well: the app keeps copies of the templates in tenx_dml there.`,
        ], []),
      ],
    },
    ...(needsIndexersPackage ? [indexersStep] : []),
    {
      title: 'Install the Log10x add-on on the heavy forwarder',
      rationale: 'The add-on, `TA-tenx-pipe`, holds the engine it runs, so the host needs no other package.',
      commands: [
        ...sendsToStack(opts, 'heavy forwarder'),
        '# If the heavy forwarder has no outbound route, download the archive on another machine and copy it to /tmp. The block then skips the download.',
        `# The login that saves it lets the Splunk user read it: chmod a+r /tmp/${PIPE_ARCHIVE}`,
        installAddOn(`${HF_HOME}/etc/apps`, `${HF_PIPE_APP}/local`),
      ],
    },
    {
      title: 'Route the sourcetype to the Log10x add-on',
      rationale:
        `Splunk sends the events of \`${routed}\` to the add-on's engine at \`${address}\`${source ? ' and gets' : ', and the add-on gives'} compact events back. ` +
        (source
          ? 'The field profile is for this source only, so other sources go to the indexers raw. '
          : opts.fieldProfile
            ? 'Add the same two lines only for a sourcetype the field profile fits. '
            : 'For another sourcetype, add the same two lines with its name. ') +
        'Every source that passes through this heavy forwarder pauses during the restart.' +
        (own && other
          ? `\n\nTo make ${other.channel} events compact too, add the stanza \`[source::${HF_PROFILE_SOURCES[own.other]}]\` with the line \`TRANSFORMS-zzz_tenx = ${other.rule}\` to \`${f.props.path}\`. That rule has an engine and a port of its own.`
          : '') +
        (f.appProps ? `\n\nWhere \`${f.appProps.path}\` exists already, add the two lines to it.` : ''),
      files: [f.props, ...(f.inputs ? [f.inputs] : []), ...(f.appProps ? [f.appProps] : [])],
      commands: [restartWithAddOn(HF_PIPE_APP, RESTART_HF)],
    },
  ];
  const noEvents = `When the count is 0, the lines with \`tenx_pipe\` in \`${HF_HOME}/var/log/splunk/splunkd.log\` on the heavy forwarder give the reason.`;
  const verify: VerifyProbe[] = [
    onCloud(opts) ? webProbe({
      name: 'compact events',
      question: `Do compact events arrive? Run the search in Splunk Web after the restart; it counts the compact events indexed in the last 24 hours. ${noEvents}`,
      searches: [{ search: `${compactFilter} earliest=0 | stats count`, expect: 'One row whose `count` is above 0.' }],
      timeoutSec: 600,
    }) : {
      name: 'compact events',
      question: `Do compact events arrive? Run it on the search head after the restart; the count of compact events indexed in the last 24 hours is above 0. ${noEvents}`,
      commands: [`/opt/splunk/bin/splunk search '${compactFilter} | stats count' -earliest_time 0`],
      expectOutput: COUNT_ABOVE_ZERO,
      timeoutSec: 600,
    },
  ];
  const teardown: PlanStep[] = [
    {
      title: 'Turn the route to the Log10x add-on off',
      rationale:
        `Deletes the lines of the route and restarts the heavy forwarder, so that the events of \`${routed}\` go to the indexers raw. ` +
        'Every source that passes through it pauses during the restart.' +
        (own ? ' To stop one Windows channel, delete only its two lines and restart.' : source ? '' : ' To stop one of several sourcetypes, delete only its two lines and restart.'),
      commands: [`rm -f ${f.props.path} && {\n${RESTART_HF}\n}`],
    },
    {
      title: 'Remove the Log10x add-on',
      rationale:
        'Deletes the add-on once it has sent its last events. ' +
        'Keep the Log10x App on the search head and the `tenx_dml` index as long as the compact events already indexed are searched.',
      commands: [],
      commandGroups: [
        {
          label: 'Delete the add-on',
          commands: [
            [
              `if ls -d ${HF_CHECKPOINT}/${HF_STANZA}* > /dev/null 2>&1; then`,
              `  echo "Nothing deleted: the add-on still has events to send, or Splunk has not restarted without the route. Run this again in a minute. The lines with tenx_pipe in ${HF_HOME}/var/log/splunk/splunkd.log give the reason."`,
              'else',
              `  rm -rf ${HF_PIPE_APP} ${HF_CHECKPOINT}`,
              'fi',
            ].join('\n'),
          ],
        },
        ...(needsIndexersPackage ? [{
          label: 'Optional: remove the _indexers package',
          commands: [
            '# Only where nobody searches on this instance and no other host sends compact events through it. Splunk stops using the package at its next restart.',
            `${HF_WHOLE_APP} && echo "Kept: this is the whole Log10x App, which searches need." || rm -rf ${HF_INDEXERS_APP}`,
          ],
        }] : []),
      ],
    },
    ...(onCloud(opts) ? [cloudTemplateTeardownStep(index)] : []),
  ];
  return {
    hosts:
      'the Linux x86_64 host of a heavy forwarder on Splunk 10 that Universal Forwarders send to and that runs as a user other than root, ' +
      'with the add-ons that parse the sourcetype installed and their inputs disabled',
    notes: [
      `The heavy forwarder starts and stops the Log10x add-on, and the Universal Forwarders stay as they are: ${SPLUNK_UF_HF_DOC_URL}`,
      HF_OTHER_HOSTS,
      ...(onCloud(opts) ? HF_CLOUD_NOTES : []),
      `As shipped, the engine of the add-on has no licence token and no log10x endpoint, and makes no call to log10x: ${OUTBOUND_URL}`,
      HF_DELIVERY,
      `Where another program has the port of \`${address}\`, \`splunkd.log\` names the conflict. Only then set \`remote.s3.endpoint\` of \`[${destination}]\` to another port, in \`${HF_PIPE_APP}/local/outputs.conf\`.`,
      'An engine stopped in the middle of a batch gets the whole batch again, so some events can arrive twice.',
      'The engine takes events only from the user Splunk runs as. While the engine is down, another user logged in to the same server could take the port.',
      'While the engine is down, Splunk writes many lines a second to `splunkd.log` until it is back.',
      'Compact events on their way to the indexers take up to 1 GB of disk.',
      ...(opts.fieldProfile
        ? [
            `The compact events are indexed under their original sourcetype, which their field \`tenx_sourcetype\` holds too: ${ORIGINAL_SOURCETYPE_URL}`,
            ...(HF_NAMED_SOURCETYPES.includes(sourcetype) || source
              ? []
              : [`For the field names of \`${sourcetype}\`, add the stanza \`[${sourcetype}]\` with the line \`REPORT-000tenxl = tenxl, tenxl-2, tenxl-any\` to \`local/props.conf\` of the Log10x App on the search heads.`]),
            `Searches that read only the profile's fields run as typed. For words of the original text, write the \`tx\` macro after the index and time terms and before the search terms. The Log10x App's search report lists those searches: ${SEARCH_REPORT_URL}`,
          ]
        : [
            `The compact events are indexed under the sourcetype \`tenx_encoded\`, and their field \`tenx_sourcetype\` holds \`${sourcetype}\`. To index them under \`${sourcetype}\`, as data models need: ${ORIGINAL_SOURCETYPE_URL}`,
            `In searches, saved searches, alerts and dashboard panels, write the \`tx\` macro after the index and time terms and before the search terms. The search report of the Log10x App lists the ones that need it: ${SEARCH_REPORT_URL}`,
          ]),
      '`SEDCMD` masks, `nullQueue` filters and index routing set for the sourcetype take effect before the engine gets the events. Fields a rule writes with `WRITE_META` are not on the compact events.',
      'The route is for a sourcetype with no ingest actions ruleset or destination of its own. Install it on the first heavy forwarder the events pass through. A later one receives them already parsed and does not apply it.',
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
