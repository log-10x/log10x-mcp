/**
 * Where Splunk runs, as a choice of the Splunk plans, and the Splunk Cloud form
 * of their Splunk side: actions in Splunk Web in place of commands on the Splunk
 * host, and searches in place of calls to the management port.
 */

import type { HandAction, PlanStep, VerifyProbe, WebSearch } from './types.js';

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

/** Why a value cannot be the HEC address of a Splunk Cloud stack, or an empty string when it can. */
export function splunkCloudHecProblem(address: string): string {
  if (parseHecAddress(address)) return '';
  return `${JSON.stringify(address)} is not the HEC address of a stack: give the whole address, \`https://\`, the host and the port, such as \`${SPLUNK_CLOUD_TRIAL_HEC}\` on a trial stack.`;
}

export const SPLUNK_CLOUD_HEC_MISSING =
  `The Splunk Cloud plan needs the HEC address of the stack, given whole in \`splunk.hec_url\`. A trial stack answers on \`${SPLUNK_CLOUD_TRIAL_HEC}\`.`;

/** The HEC address of a Splunk Cloud plan; undefined on the other deployments. */
export function cloudHec(opts: { deployment?: SplunkDeployment; hecUrl?: string } | undefined): HecAddress | undefined {
  return opts?.deployment === 'splunk-cloud' && opts.hecUrl !== undefined ? parseHecAddress(opts.hecUrl) : undefined;
}

export const isSplunkCloud = (opts: { deployment?: SplunkDeployment } | undefined): boolean => opts?.deployment === 'splunk-cloud';

// ── Actions in Splunk Web ──

/** The `tenx-events` macro value that points the app at the compact index. */
export function tenxEventsMacro(index: string, existing?: string): string {
  return `${existing ? `(index=${existing} OR index=${index})` : `index=${index}`} (sourcetype::tenx_encoded OR tenx_sourcetype::*)`;
}

export function createIndexesAction(compactIndex: string): HandAction {
  return {
    id: 'indexes',
    instruction: `Create the indexes \`${compactIndex}\` and \`tenx_dml\`.`,
    more:
      'In Splunk Web, create them under Settings > Indexes, leaving out one that exists. ' +
      `\`${compactIndex}\` receives the compact events, each with the id of its template and the event's own values. ` +
      '`tenx_dml` receives the template records, the text that all events of one kind share. ' +
      `Keep \`tenx_dml\` at least as long as \`${compactIndex}\`.`,
  };
}

export function installAppAction(): HandAction {
  return {
    id: 'app',
    instruction: 'Install the Log10x App from Splunkbase.',
    more:
      'It is installed from the Apps page of Splunk Web. ' +
      'The app rebuilds the original events at search time, through its `tx` search macro.',
  };
}

export function createTokenAction(compactIndex: string, sender: string): HandAction {
  return {
    id: 'hec-token',
    instruction: `Create an HEC token that may write to \`${compactIndex}\` and \`tenx_dml\`.`,
    more:
      'In Splunk Web, create it under Settings > Data inputs > HTTP Event Collector. ' +
      `Its allowed indexes are these two and no other, and its default index is \`${compactIndex}\`. ` +
      `${sender} sends with its token value.`,
  };
}

export function allowIndexesAction(compactIndex: string, destination: string): HandAction {
  return {
    id: 'hec-token',
    instruction: `Allow \`${compactIndex}\` and \`tenx_dml\` on the HEC token of the Splunk HEC Destination \`${destination}\`.`,
    more: 'In Splunk Web, add both to the allowed indexes of the token under Settings > Data inputs > HTTP Event Collector.',
  };
}

export function setMacroAction(compactIndex: string): HandAction {
  return {
    id: 'macro',
    instruction: `Add \`${compactIndex}\` to the \`tenx-events\` macro of the Log10x App.`,
    more:
      `In Splunk Web, under Settings > Advanced search > Search macros, set the definition of \`tenx-events\` to \`${tenxEventsMacro(compactIndex)}\`. ` +
      `Where it already names an index, keep that one and add the new one with OR: \`${tenxEventsMacro(compactIndex, '<existing index>')}\`. ` +
      'The `tx` macro reads only the indexes that `tenx-events` names.',
  };
}

/** The actions as comments, for a rendering that shows `commands` alone: one comment a sentence. */
export function handActionComments(actions: HandAction[]): string[] {
  const plain = (text: string) => text.replace(/`/g, '');
  const sentences = (text: string) => text.split(/(?<=\.) (?=[A-Z`])/).map(plain);
  return actions.flatMap(({ instruction, more }, i) => [
    `# ${i + 1}. ${plain(instruction)}`,
    ...sentences(more).map((sentence) => `#    ${sentence}`),
  ]);
}

/** A step of actions in Splunk Web, then the commands to run once they are done. */
export function handActionStep(o: { title: string; rationale: string; actions: HandAction[]; after?: string[]; afterLabel?: string }): PlanStep {
  const after = o.after ?? [];
  return {
    title: o.title,
    rationale: o.rationale,
    commands: [...handActionComments(o.actions), ...after],
    handActions: { actions: o.actions, after, afterLabel: o.afterLabel ?? '' },
  };
}

/** What a trial stack's certificate means for a sender, with the setting that turns verification off. */
export function trialCertificate(setting: string): string {
  return (
    "A Splunk Cloud trial stack answers HEC on port 8088 with Splunk's default certificate, which a client cannot verify, so sending to it needs " + `${setting}. ` +
    'The address is then not checked, so the token used there should be able to write only to the two indexes of the trial.'
  );
}

/** The same text as wrapped comment lines of a configuration file. */
export function trialCertificateComment(setting: string, indent = ''): string {
  const lines: string[] = [];
  for (const word of trialCertificate(`verification turned off, with ${setting}`).split(' ')) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + word.length < 76) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines.map((line) => `${indent}# ${line}`).join('\n');
}

/** The token check against the stack's HEC address, one request for each index named. */
export function cloudTokenCheck(hec: HecAddress | undefined, indexes: Array<string | undefined>, closing: string): string[] {
  const base = hec?.base ?? '<HEC address>';
  return [
    `# Check the token before the install, with the token in place of <HEC token>. ${indexes.length > 1 ? 'Each' : 'The'} answer is {"text":"Success","code":0}:`,
    ...trialCertificate('verification turned off, with -k on the command').split(/(?<=\.) /).map((sentence) => `# ${sentence}`),
    ...indexes.map(
      (index) =>
        `curl ${base}/services/collector/event -H "Authorization: Splunk <HEC token>" -d '{"event":"token check","sourcetype":"hec_token_check"${index ? `,"index":"${index}"` : ''}}'`,
    ),
    closing,
  ];
}

export const CLOUD_TOKEN_CHECK_LABEL = 'Check the token, in a terminal that reaches the stack';

/** Prepare Splunk Cloud for a forwarder that sends with the HEC token written in its values. */
export function cloudHecPrepareStep(sender: string, compactIndex: string, hec: HecAddress | undefined, closing: string): PlanStep {
  return handActionStep({
    title: 'Prepare Splunk',
    rationale:
      `Splunk needs the Log10x App, two indexes and an HEC token before ${sender} sends to it. ` +
      'Set them up in Splunk Web as an admin of the stack, then check the token.',
    actions: [createIndexesAction(compactIndex), installAppAction(), createTokenAction(compactIndex, sender), setMacroAction(compactIndex)],
    after: cloudTokenCheck(hec, [compactIndex.startsWith('<') ? undefined : compactIndex], closing),
    afterLabel: CLOUD_TOKEN_CHECK_LABEL,
  });
}

/** What the plan leaves on the stack, and how to remove it. `ownToken` is false where the token existed before the plan. */
export function cloudTeardownStep(compactIndex: string, ownToken = true): PlanStep {
  const others = 'Leave it when another source still sends compact events.';
  return handActionStep({
    title: 'Remove the Splunk side',
    rationale:
      `Splunk keeps the indexes \`${compactIndex}\` and \`tenx_dml\`, ${ownToken ? 'the HEC token and the Log10x App' : 'the access of the HEC token to them and the Log10x App'} until an admin removes them. ` +
      'Remove them in Splunk Web as an admin of the stack.',
    actions: [
      ownToken
        ? {
            id: 'hec-token',
            instruction: 'Delete the HEC token.',
            more: 'In Splunk Web, it is under Settings > Data inputs > HTTP Event Collector.',
          }
        : {
            id: 'hec-token',
            instruction: `Remove \`${compactIndex}\` and \`tenx_dml\` from the allowed indexes of the HEC token.`,
            more: 'In Splunk Web, the token is under Settings > Data inputs > HTTP Event Collector.',
          },
      {
        id: 'indexes',
        instruction: `Delete the indexes \`${compactIndex}\` and \`tenx_dml\`.`,
        more: `In Splunk Web, they are under Settings > Indexes. Splunk deletes the events with the index. ${others.replace('it', '`tenx_dml`')}`,
      },
      {
        id: 'app',
        instruction: 'Uninstall the Log10x App.',
        more: `The Apps page of Splunk Web lists it. ${others}`,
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

/**
 * One row on the last hour: the size of the events before and after `tx`, the template records and the license bytes.
 * `templatesChecked` is false where the plan's token check writes nothing to `tenx_dml`.
 */
export function measuredHourSearch(index: string, templatesChecked = true): string {
  return `earliest=-60m \`tx\` index=${index} | stats count as events sum(eval(len(_raw))) as original_chars | appendcols [search index=${index}${NO_TOKEN_CHECK} earliest=-60m | stats sum(eval(len(_raw))) as compact_chars] | appendcols [search index=tenx_dml${templatesChecked ? NO_TOKEN_CHECK : ''} earliest=-60m | stats sum(eval(len(_raw))) as template_chars] | appendcols [search index=_internal source=*license_usage.log type=Usage (idx=${index} OR idx=tenx_dml) earliest=-60m | stats sum(b) as license_bytes] | fillnull value=0 | eval events_smaller_pct=if(original_chars>0, round(100*(1-compact_chars/original_chars), 1), null()), smaller_pct_with_templates=if(original_chars>0, round(100*(1-(compact_chars+template_chars)/original_chars), 1), null()), verdict=if(events>0 AND compact_chars>0, "measured", "no figure")`;
}

/** Whether `tx` rebuilt the events of the last hour that are at least ten minutes old. */
export function allExpandedSearch(index: string): string {
  return `earliest=-60m latest=-10m \`tx\` index=${index} | head 1000 | stats count as events, count(tenx_expand_refused) as refused | eval verdict=if(events>0 AND refused==0, "all expanded", refused." of ".events." refused") | fields verdict`;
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
          'The app loads new templates every five minutes, so run the search again after five minutes when `expanded` starts with `~` too.',
      },
      {
        search: measuredHourSearch(compactIndex),
        expect:
          'One row whose `verdict` reads `measured`. `original_chars` is the length of the original events, `compact_chars` their length in Splunk and `template_chars` the length of the template records. ' +
          '`license_bytes` is what Splunk counted against the license for both indexes.',
      },
    ],
    timeoutSec: 600,
  });
}
