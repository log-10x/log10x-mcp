/**
 * Where Splunk runs, as a choice of the Splunk plans, and the Splunk Cloud form
 * of their Splunk side: actions in Splunk Web in place of commands on the Splunk
 * host, and searches in place of calls to the management port.
 */

import type { HandAction, HandActions, PlanStep, VerifyProbe, WebSearch } from './types.js';

export type SplunkDeployment = 'standalone' | 'indexer-cluster' | 'splunk-cloud';

export const DEFAULT_SPLUNK_DEPLOYMENT: SplunkDeployment = 'standalone';

/** The choice as data: a label and one sentence on what it means for the plan. */
export const SPLUNK_DEPLOYMENTS: ReadonlyArray<{ value: SplunkDeployment; label: string; does: string }> = [
  {
    value: 'standalone',
    label: 'Standalone instance',
    does: 'One Splunk Enterprise instance indexes and searches the events, and the commands for Splunk run on its host.',
  },
  {
    value: 'indexer-cluster',
    label: 'Indexer cluster',
    does: 'The cluster manager gives the indexes to the indexers, and the search heads and the indexers each take the Log10x App.',
  },
  {
    value: 'splunk-cloud',
    label: 'Splunk Cloud',
    does: 'The indexes, the HEC token and the Log10x App are set up in Splunk Web and the checks in Splunk are searches there; that Splunk side has been run on a Splunk Cloud trial stack (one node, HEC on port 8088).',
  },
];

/** Why a value names no Splunk deployment, or an empty string when it does. */
export function splunkDeploymentProblem(deployment: string): string {
  if (SPLUNK_DEPLOYMENTS.some((d) => d.value === deployment)) return '';
  return `${JSON.stringify(deployment)} is not a place where Splunk runs: use ${SPLUNK_DEPLOYMENTS.map((d) => `\`${d.value}\``).join(', ').replace(/, (?=[^,]*$)/, ' or ')}.`;
}

/** What each tier of a distributed deployment installs. */
export const APP_TIERS_URL = 'https://github.com/log-10x/splunk-app/blob/main/tenx-for-splunk/README.md#what-to-install-on-each-tier';

export const INDEXER_CLUSTER_NOTE =
  'The commands of this plan for Splunk are those of a standalone instance. On an indexer cluster, add both indexes to an `indexes.conf` of the cluster manager\'s bundle with `repFactor = auto`, ' +
  `and install the Log10x App on the search heads and on the indexers: ${APP_TIERS_URL}`;

// ── The HEC address ──

/** The address form of a trial stack. */
export const SPLUNK_CLOUD_TRIAL_HEC = 'https://<stack>.splunkcloud.com:8088';

export interface HecAddress {
  host: string;
  port: string;
  /** Scheme, host and port, as the reader gave them. */
  base: string;
}

function parseHecAddress(address: string): HecAddress | undefined {
  const m = /^https:\/\/([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(?::([0-9]{1,5}))?(?:\/|\/services\/collector(?:\/event)?\/?)?$/.exec(address);
  if (!m || Number(m[2] ?? 443) < 1 || Number(m[2] ?? 443) > 65535) return undefined;
  return { host: m[1], port: m[2] ?? '443', base: `https://${m[1]}${m[2] ? `:${m[2]}` : ''}` };
}

/** The address forms Splunk documents. */
const CLOUD_HEC_FORMS =
  'The forwarder sends to the HEC address of the stack, for which Splunk gives these forms: ' +
  '`https://http-inputs-<stack>.splunkcloud.com:443` on AWS, `https://http-inputs.<stack>.splunkcloud.com:443` on Google Cloud and Azure, ' +
  `and \`${SPLUNK_CLOUD_TRIAL_HEC}\` on a trial stack.`;
const CLOUD_HEC_FORM_LIST =
  'The forwarder sends to the HEC address of the stack, for which Splunk gives these forms:\n\n' +
  '- On AWS it is `https://http-inputs-<stack>.splunkcloud.com:443`.\n' +
  '- On Google Cloud and Azure it is `https://http-inputs.<stack>.splunkcloud.com:443`.\n' +
  `- On a trial stack it is \`${SPLUNK_CLOUD_TRIAL_HEC}\`.`;

/** Why a value cannot be the HEC address of a Splunk Cloud stack, or an empty string when it can. */
export function splunkCloudHecProblem(address: string): string {
  if (parseHecAddress(address)) return '';
  return 'Give the whole HEC address of the stack: `https://`, the host and the port.';
}

export const SPLUNK_CLOUD_HEC_MISSING =
  `The Splunk Cloud plan needs the HEC address of the stack, given whole in \`splunk.hec_url\`: \`https://\`, the host and the port. On a trial stack that is \`${SPLUNK_CLOUD_TRIAL_HEC}\`.`;

/** The HEC address of a Splunk Cloud plan; undefined on the other deployments. */
export function cloudHec(opts: { deployment?: SplunkDeployment; hecUrl?: string } | undefined): HecAddress | undefined {
  return opts?.deployment === 'splunk-cloud' && opts.hecUrl !== undefined ? parseHecAddress(opts.hecUrl) : undefined;
}

export const isSplunkCloud = (opts: { deployment?: SplunkDeployment } | undefined): boolean => opts?.deployment === 'splunk-cloud';

// ── The certificate of the HEC address ──

/** Whether a sender can verify the certificate of the stack's HEC address. */
export type SplunkHecCertificate = 'verified' | 'unverified';

export const DEFAULT_SPLUNK_HEC_CERTIFICATE: SplunkHecCertificate = 'verified';

/** The choice as data: a label and one sentence on what it means for the plan. */
export const SPLUNK_HEC_CERTIFICATES: ReadonlyArray<{ value: SplunkHecCertificate; label: string; does: string }> = [
  {
    value: 'verified',
    label: 'Verify the certificate',
    does: 'The token check and the outputs verify the certificate of the HEC address, and send nothing when it cannot be verified.',
  },
  {
    value: 'unverified',
    label: 'Trial stack, not verified',
    does: 'The token check and the outputs send without checking that the address is the stack, so use a token that can write only to the two trial indexes.',
  },
];

/** Why a value cannot be the certificate choice of a plan, or an empty string when it can. `hecUrl` is the HEC address of the stack. */
export function splunkHecCertificateProblem(certificate: string, deployment: string = DEFAULT_SPLUNK_DEPLOYMENT, hecUrl?: string): string {
  if (!SPLUNK_HEC_CERTIFICATES.some((c) => c.value === certificate)) {
    return `${JSON.stringify(certificate)} is not a certificate choice: use ${SPLUNK_HEC_CERTIFICATES.map((c) => `\`${c.value}\``).join(' or ')}.`;
  }
  if (certificate === 'unverified' && deployment !== 'splunk-cloud') return 'The certificate choice `unverified` is for a Splunk Cloud trial stack only.';
  if (certificate === 'unverified' && hecUrl !== undefined && Number(parseHecAddress(hecUrl)?.port) === 443) {
    return 'A stack that answers on port 443, the default when the address gives no port, has a certificate that verifies, so verification can be turned off only for the port 8088 address of a trial stack.';
  }
  return '';
}

/** The forwarders whose plan sends to the HEC address of the stack. */
export type SplunkHecForwarder = 'fluentbit' | 'fluentd' | 'otel-collector';

/** The setting that turns verification off, as the plan of each forwarder names it. */
export const UNVERIFIED_HEC_SETTING: Readonly<Record<SplunkHecForwarder, string>> = {
  fluentbit: '`TLS.Verify Off` in both outputs',
  fluentd: '`tls_verify_mode none` in both outputs',
  'otel-collector': '`tls: { insecure_skip_verify: true }` in the `splunk_hec/tenx` exporter',
};

const unverifiedWarning = (setting: string): string =>
  `The HEC certificate of a Splunk Cloud trial stack cannot be verified, so this plan has verification turned off, with ${setting}. ` +
  'Someone on the network path could pose as the stack and read the token and the log lines. ' +
  'Use a token that can write only to the two indexes of the trial, send only logs that can be exposed, and delete the token when the trial ends.';

/** The warning of the choice `unverified`, as the plan of the forwarder prints it. */
export function splunkHecCertificateWarning(forwarder: SplunkHecForwarder): string {
  return unverifiedWarning(UNVERIFIED_HEC_SETTING[forwarder]);
}

/** True where the plan sends to a Splunk Cloud stack without verifying its certificate. */
export const hecUnverified = (opts: { deployment?: SplunkDeployment; hecCertificate?: SplunkHecCertificate } | undefined): boolean =>
  isSplunkCloud(opts) && opts?.hecCertificate === 'unverified';

// ── Actions in Splunk Web ──

/**
 * An action whose comments in `commands` say more than the help text a page shows.
 * In `more`, a blank line starts a paragraph and a line that opens with `- ` is a list item.
 */
type CommentedAction = HandAction & { comments?: string };

/** The actions as a page reads them, without the text of their comments. */
export function handActionData(actions: CommentedAction[], after: string[] = [], afterLabel = ''): HandActions {
  return { actions: actions.map(({ id, instruction, more }) => ({ id, instruction, more })), after, afterLabel };
}

/** Who sets up a stack. */
const CLOUD_ADMIN = 'the role `sc_admin`, which the admin account of a trial has';

/**
 * What `tenx_dml` holds and how long it keeps it. The form's defaults give both indexes one retention,
 * which is enough only while no template record is older than it.
 */
const templateRecords = (eventIndex: string, defaults: string): string =>
  '`tenx_dml` receives the template records, the text that all events of one kind share. ' +
  'The Log10x Receiver, which makes the events compact, sends each template record once after it starts. ' +
  'The app can rebuild its template store only from the records in that index, and an event whose template is not stored stays compact. ' +
  defaults +
  `For longer use, set the searchable retention of \`tenx_dml\` to at least that of \`${eventIndex}\` plus the longest time the Receiver runs at a stretch.`;

/** The retention the two indexes need, as the last paragraph of a help text. */
const retentionHelp = (eventIndex: string, trial: string): string =>
  `${trial} For longer use, set the searchable retention of \`tenx_dml\` to at least that of \`${eventIndex}\` plus the longest time the Receiver runs at a stretch.`;

/** The `tenx-events` macro value that points the app at the compact index. */
export function tenxEventsMacro(index: string, existing?: string): string {
  return `${existing ? `(index=${existing} OR index=${index})` : `index=${index}`} (sourcetype::tenx_encoded OR tenx_sourcetype::*)`;
}

/** Why the token of a plan has indexer acknowledgement off. */
export const HEC_ACK_OFF =
  'Leave indexer acknowledgement off: with it on, Splunk refuses a request that names no data channel, such as the token check.';

export function createIndexesAction(compactIndex: string): CommentedAction {
  return {
    id: 'indexes',
    instruction: `Create the indexes \`${compactIndex}\` and \`tenx_dml\`.`,
    more:
      'In Splunk Web, open Settings > Indexes and create both, skipping one that already exists. ' +
      'This needs the `sc_admin` role, which the admin account of a trial has.\n\n' +
      `- \`${compactIndex}\` holds the compact events.\n` +
      '- `tenx_dml` holds the templates the app rebuilds them from.\n\n' +
      retentionHelp(compactIndex, "The form's defaults suit a trial."),
    comments:
      `As a user with ${CLOUD_ADMIN}, create them in Splunk Web under Settings > Indexes, leaving out one that exists. ` +
      `\`${compactIndex}\` receives the compact events, each with the id of its template and the event's own values. ` +
      templateRecords(compactIndex, "The form's defaults for size and retention suit a trial that is shorter than the default retention. "),
  };
}

/** The index for template records, beside an index the forwarders already send the raw events to. */
export function createTemplateIndexAction(eventIndex: string): CommentedAction {
  return {
    id: 'indexes',
    instruction: `Create the index \`tenx_dml\`, and \`${eventIndex}\` where the stack does not have it.`,
    more:
      'In Splunk Web, open Settings > Indexes and create them. ' +
      'This needs the `sc_admin` role, which the admin account of a trial has.\n\n' +
      `- \`${eventIndex}\` is the index the forwarders give the events, and it receives the compact events.\n` +
      '- `tenx_dml` holds the templates the app rebuilds them from.\n\n' +
      retentionHelp(eventIndex, 'A trial needs only a retention that is longer than the trial.'),
    comments:
      `As a user with ${CLOUD_ADMIN}, create them in Splunk Web under Settings > Indexes. ` +
      `\`${eventIndex}\` is the index the forwarders give the events, and it receives the compact events, each with the id of its template and the event's own values. ` +
      templateRecords(eventIndex, 'A trial needs only a retention that is longer than the trial. '),
  };
}

export function installAppAction(): HandAction {
  return {
    id: 'app',
    instruction: 'Install the Log10x App from Splunkbase.',
    more:
      `As a user with ${CLOUD_ADMIN}, install the app from the Apps page of Splunk Web. ` +
      'Its `tx` search macro rebuilds the original events at search time.',
  };
}

export function createTokenAction(compactIndex: string): CommentedAction {
  return {
    id: 'hec-token',
    instruction: `Create an HEC token that may write to \`${compactIndex}\` and \`tenx_dml\`.`,
    more:
      'In Splunk Web, create it under Settings > Data inputs > HTTP Event Collector.\n\n' +
      '- Its allowed indexes are these two and no other.\n' +
      `- Its default index is \`${compactIndex}\`.\n` +
      `- ${HEC_ACK_OFF}\n\n` +
      CLOUD_HEC_FORM_LIST,
    comments:
      'In Splunk Web, create it under Settings > Data inputs > HTTP Event Collector. ' +
      `Its allowed indexes are these two and no other, and its default index is \`${compactIndex}\`. ` +
      `${HEC_ACK_OFF} ${CLOUD_HEC_FORMS}`,
  };
}

/** The token on a Splunk host. */
export function createHostTokenAction(compactIndex: string): HandAction {
  return {
    id: 'hec-token',
    instruction: `Create an HEC token that may write to \`${compactIndex}\` and \`tenx_dml\`.`,
    more:
      'In Splunk Web, under Settings > Data inputs > HTTP Event Collector, enable HEC under Global Settings, then create the token.\n\n' +
      `- Its allowed indexes are \`${compactIndex}\` and \`tenx_dml\`.\n` +
      `- Its default index is \`${compactIndex}\`.\n` +
      `- ${HEC_ACK_OFF}`,
  };
}

export function allowIndexesAction(compactIndex: string, destination: string): HandAction {
  return {
    id: 'hec-token',
    instruction: `Allow \`${compactIndex}\` and \`tenx_dml\` on the HEC token of the Splunk HEC Destination \`${destination}\`.`,
    more: 'In Splunk Web, add both to the allowed indexes of the token under Settings > Data inputs > HTTP Event Collector.',
  };
}

export function setMacroAction(compactIndex: string): CommentedAction {
  return {
    id: 'macro',
    instruction: `Add \`${compactIndex}\` to the \`tenx-events\` macro of the Log10x App.`,
    more:
      'In Splunk Web, under Settings > Advanced search > Search macros, set the definition of `tenx-events`, a macro of the Log10x App, to ' +
      `\`${tenxEventsMacro(compactIndex)}\`.\n\n` +
      `Where the macro already names an index, keep that one and add the new one with OR: \`${tenxEventsMacro(compactIndex, '<existing index>')}\`.`,
    comments:
      'In Splunk Web, the page Settings > Advanced search > Search macros lists the macros of every app; this one belongs to the Log10x App. ' +
      `Set the definition of \`tenx-events\` to \`${tenxEventsMacro(compactIndex)}\`. ` +
      `Where the macro already names an index, keep that one and add the new one with OR: \`${tenxEventsMacro(compactIndex, '<existing index>')}\`. ` +
      'The `tx` macro reads only the indexes that `tenx-events` names.',
  };
}

/** The actions as comments, for a rendering that shows `commands` alone: one comment a sentence. */
export function handActionComments(actions: CommentedAction[]): string[] {
  const plain = (text: string) => text.replace(/`/g, '');
  const sentences = (text: string) => text.split(/(?<=\.) (?=[A-Z`])/).map(plain);
  return actions.flatMap(({ instruction, more, comments }, i) => [
    `# ${i + 1}. ${plain(instruction)}`,
    ...sentences(comments ?? more).map((sentence) => `#    ${sentence}`),
  ]);
}

/** A step of actions in Splunk Web, then the commands to run once they are done. */
export function handActionStep(o: { title: string; rationale: string; actions: CommentedAction[]; after?: string[]; afterLabel?: string }): PlanStep {
  const after = o.after ?? [];
  return {
    title: o.title,
    rationale: o.rationale,
    commands: [...handActionComments(o.actions), ...after],
    handActions: handActionData(o.actions, after, o.afterLabel),
  };
}

/**
 * Which connections check the HEC certificate, and what follows on a trial stack. `verifies` is a subject with its verb.
 * `off` names the setting of an unverified plan, which turns the check off.
 */
export function trialCertificate(verifies: string, off: string | false = false): string {
  if (off) return unverifiedWarning(off);
  return `${verifies} the stack's HEC certificate. The HEC certificate of a Splunk Cloud trial stack cannot be verified, so the connection to a trial stack is refused.`;
}

/** The same text as wrapped comment lines of a configuration file. A setting in braces stays on one line. */
export function trialCertificateComment(verifies: string, indent = '', off: string | false = false): string {
  const lines: string[] = [];
  for (const word of trialCertificate(verifies, off).split(/ (?!\{|[^{}]*\})/)) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + word.length < 76) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines.map((line) => `${indent}# ${line}`).join('\n');
}

/** The token check against the stack's HEC address, one request for each index. Without a compact index, the first goes to the default index of the token. */
export function cloudTokenCheck(hec: HecAddress | undefined, compactIndex: string | undefined, closing: string, unverified = false): string[] {
  const base = hec?.base ?? '<HEC address>';
  return [
    `# Check the token before the install, with the token in place of <HEC token>. Each answer is {"text":"Success","code":0}:`,
    ...trialCertificate('These commands and the forwarder verify', unverified && '-k on the command').split(/(?<=\.) /).map((sentence) => `#    ${sentence}`),
    ...[compactIndex, 'tenx_dml'].map(
      (index) =>
        `curl ${unverified ? '-k ' : ''}${base}/services/collector/event -H "Authorization: Splunk <HEC token>" -d '{"event":"token check","sourcetype":"hec_token_check"${index ? `,"index":"${index}"` : ''}}'`,
    ),
    closing,
  ];
}

export const CLOUD_TOKEN_CHECK_LABEL = 'Check the token, in a terminal that reaches the stack';
export const HOST_TOKEN_CHECK_LABEL = 'Check the token, on the Splunk instance';

/** Prepare Splunk Cloud for a forwarder that sends with the HEC token written in its values. */
export function cloudHecPrepareStep(sender: string, compactIndex: string, hec: HecAddress | undefined, closing: string, unverified = false): PlanStep {
  return handActionStep({
    title: 'Prepare Splunk',
    rationale:
      `Splunk needs the Log10x App, two indexes and an HEC token before ${sender} sends to it. ` +
      'Set them up in Splunk Web as an admin of the stack, then check the token.',
    actions: [createIndexesAction(compactIndex), installAppAction(), createTokenAction(compactIndex), setMacroAction(compactIndex)],
    after: cloudTokenCheck(hec, compactIndex.startsWith('<') ? undefined : compactIndex, closing, unverified),
    afterLabel: CLOUD_TOKEN_CHECK_LABEL,
  });
}

/** The HEC token of a plan on the stack: created for it, there before it, or not used. */
export type CloudToken = 'created' | 'existing' | 'none';

/** What the plan leaves on the stack, and how to remove it. */
export function cloudTeardownStep(compactIndex: string, token: CloudToken = 'created'): PlanStep {
  const kept = {
    created: ', the HEC token and the Log10x App',
    existing: ', the access of the HEC token to them and the Log10x App',
    none: ' and the Log10x App',
  }[token];
  const tokenActions: Record<CloudToken, HandAction[]> = {
    created: [
      {
        id: 'hec-token',
        instruction: 'Delete the HEC token.',
        more: 'In Splunk Web, it is under Settings > Data inputs > HTTP Event Collector.',
      },
    ],
    existing: [
      {
        id: 'hec-token',
        instruction: `Remove \`${compactIndex}\` and \`tenx_dml\` from the allowed indexes of the HEC token.`,
        more: 'In Splunk Web, the token is under Settings > Data inputs > HTTP Event Collector.',
      },
    ],
    none: [],
  };
  return handActionStep({
    title: 'Remove the Splunk side',
    rationale:
      `Splunk keeps the indexes \`${compactIndex}\` and \`tenx_dml\`${kept} until an admin removes them. ` +
      'Remove them in Splunk Web as an admin of the stack.',
    actions: [
      ...tokenActions[token],
      {
        id: 'indexes',
        instruction: `Delete the indexes \`${compactIndex}\` and \`tenx_dml\` when no other source sends compact events to them.`,
        more: 'In Splunk Web, both are under Settings > Indexes. Splunk deletes the events with the index, so leave an index that also has other events. When another source still sends to them, leave both indexes and the app.',
      },
      {
        id: 'app',
        instruction: 'Uninstall the Log10x App once both indexes are deleted.',
        more: 'The app is listed on the Apps page of Splunk Web.',
      },
    ],
  });
}

/** The Splunk side where the compact events share the index of the forwarders' other events, which stays. */
export function cloudTemplateTeardownStep(eventIndex: string): PlanStep {
  return handActionStep({
    title: 'Remove the Splunk side',
    rationale:
      'Splunk keeps the index `tenx_dml` and the Log10x App until an admin removes them. ' +
      `They return the original text of the compact events in \`${eventIndex}\`, so keep both while those events are searched. ` +
      'Remove them in Splunk Web as an admin of the stack.',
    actions: [
      {
        id: 'indexes',
        instruction: `Delete the index \`tenx_dml\` once nobody searches the compact events in \`${eventIndex}\`.`,
        more:
          `In Splunk Web, the index is under Settings > Indexes. Leave \`${eventIndex}\`, which has the other events of the forwarders.\n\n` +
          `Without \`tenx_dml\` and the app, the compact events in \`${eventIndex}\` stay compact. When another source still sends compact events, leave the index and the app.`,
        comments:
          `In Splunk Web, the index is under Settings > Indexes. Leave \`${eventIndex}\`, which has the other events of the forwarders. ` +
          'Without `tenx_dml` and the app, the compact events there stay compact. When another source still sends compact events, leave the index and the app.',
      },
      {
        id: 'app',
        instruction: 'Uninstall the Log10x App once `tenx_dml` is deleted.',
        more: 'The app is listed on the Apps page of Splunk Web.',
      },
    ],
  });
}

// ── Searches of the checks ──

/** Leaves out the event the token check writes to the index; `tx` never selects it. */
const NO_TOKEN_CHECK = ' NOT sourcetype=hec_token_check';

/** The newest compact event beside the newest event `tx` rebuilds. */
export function newestEventsSearch(index: string): string {
  return `index=${index}${NO_TOKEN_CHECK} earliest=-60m | head 1 | eval compact=_raw | table _time compact | appendcols [search earliest=-60m \`tx\` index=${index} | head 1 | eval expanded=_raw | table expanded]`;
}

/** One row on the last hour: the size of the events before and after `tx`, the template records and the license bytes. */
export function measuredHourSearch(index: string): string {
  return `earliest=-60m \`tx\` index=${index} | stats count as events sum(eval(len(_raw))) as original_chars | appendcols [search index=${index}${NO_TOKEN_CHECK} earliest=-60m | stats sum(eval(len(_raw))) as compact_chars] | appendcols [search index=tenx_dml${NO_TOKEN_CHECK} earliest=-60m | stats sum(eval(len(_raw))) as template_chars] | appendcols [search index=_internal source=*license_usage.log type=Usage (idx=${index} OR idx=tenx_dml) earliest=-60m | stats sum(b) as license_bytes] | fillnull value=0 | eval events_smaller_pct=if(original_chars>0, round(100*(1-compact_chars/original_chars), 1), null()), smaller_pct_with_templates=if(original_chars>0, round(100*(1-(compact_chars+template_chars)/original_chars), 1), null()), verdict=if(events>0 AND compact_chars>0, "measured", "no figure")`;
}

/** Whether `tx` rebuilt the events of the last hour that are at least ten minutes old. */
export function allExpandedSearch(index: string): string {
  return `earliest=-60m latest=-10m \`tx\` index=${index} | head 1000 | stats count as events, count(tenx_expand_refused) as refused | eval verdict=case(events==0, "no event that old yet", refused==0, "all expanded", true(), refused." of ".events." refused") | fields verdict`;
}

/**
 * A search with a line for each command, each subsearch and each value of an `eval`.
 * Only white space between commands and arguments changes.
 */
export function searchLines(search: string): string {
  let out = '';
  let quoted = false;
  let brackets = 0;
  let parens = 0;
  let inEval = false;
  const breakLine = (indent: string) => {
    out = out.trimEnd();
    if (out !== '') out += `\n${indent}`;
  };
  for (let i = 0; i < search.length; i++) {
    const c = search[i];
    if (c === '"') quoted = !quoted;
    if (!quoted) {
      if (c === '|') {
        breakLine('    '.repeat(brackets));
        inEval = search.startsWith('| eval ', i);
      } else if (c === '[') {
        brackets++;
        breakLine('    '.repeat(brackets));
      } else if (c === ']') brackets--;
      else if (c === '(') parens++;
      else if (c === ')') parens--;
      else if (c === ',' && inEval && parens === 0) {
        out += ',';
        breakLine('    '.repeat(brackets + 1));
        while (search[i + 1] === ' ') i++;
        continue;
      }
    }
    out += c;
  }
  return out;
}

/** A check whose searches run in Splunk Web. */
export function webProbe(o: { name: string; question: string; searches: WebSearch[]; timeoutSec?: number }): VerifyProbe {
  return { name: o.name, question: o.question, commands: [], webSearches: o.searches.map((s) => ({ ...s, search: searchLines(s.search) })), ...(o.timeoutSec ? { timeoutSec: o.timeoutSec } : {}) };
}

/** The result of the test on Splunk Cloud. Always the last probe of a plan that sends from Kubernetes. */
export function cloudResultProbe(compactIndex: string): VerifyProbe {
  return webProbe({
    name: 'splunk-result',
    question: 'How much smaller is the last hour of events in Splunk? Run both searches in Splunk Web; `events_smaller_pct` of the second gives the answer in percent.',
    searches: [
      {
        search: newestEventsSearch(compactIndex),
        expect:
          'One row, where `compact` starts with `~` and `expanded` is an original event. ' +
          'The two columns show one example each and may be different events.\n\n' +
          '- When `expanded` starts with `~` too, run the search again after five minutes, because the app loads new templates every five minutes.\n' +
          '- An empty result means that no compact event arrived in the last hour: send some events and run the search again.',
      },
      {
        search: measuredHourSearch(compactIndex),
        expect:
          'One row whose `verdict` reads `measured`. Run the search once the first one shows an original event, because `events_smaller_pct` is near 0 while the templates are not loaded.\n\n' +
          '- `events_smaller_pct` compares the events alone.\n' +
          '- `smaller_pct_with_templates` counts the template records as well.\n' +
          '- `license_bytes`, what Splunk counted against the license, reads 0 until Splunk has reported usage for the hour.\n\n' +
          'A `verdict` of `no figure` means that `tx` found no compact event in the last hour: check that the `tenx-events` macro names the index, send some events and run the search again.',
      },
    ],
    timeoutSec: 600,
  });
}
