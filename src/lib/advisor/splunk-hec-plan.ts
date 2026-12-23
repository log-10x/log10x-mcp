/**
 * Plan text shared by the Kubernetes Receiver plans that compact for Splunk
 * over the HTTP Event Collector with the HEC token in their values (Fluent
 * Bit, Fluentd): the Splunk preparation, the verify probe that shows the
 * result of the test, and the Splunk side of the teardown.
 *
 * Sources: the Log10x App README (Quickstart steps 2, 3 and 6, Installation
 * steps 5 and 6, Upgrading, What Splunk Counts) and the Splunk compact setup
 * page of the docs (HEC token and index paths in Splunk Web).
 */

import type { PlanStep, VerifyProbe } from './types.js';
import { SPLUNK_APP_SETUP_URL, fieldProfileModule, type SplunkFieldProfile } from './cribl.js';
import { HEC_ACK_COMMENT, type CollectorSplunkOptions } from './collector-splunk.js';
import {
  HOST_TOKEN_CHECK_LABEL,
  cloudHec,
  cloudHecPrepareStep,
  cloudResultProbe,
  cloudTeardownStep,
  createHostTokenAction,
  handActionData,
  hecUnverified,
  isSplunkCloud,
  measuredHourSearch,
  newestEventsSearch,
  setMacroAction,
  tenxEventsMacro,
} from './splunk-deployment.js';

export type SplunkHecOptions = CollectorSplunkOptions & {
  /** The sourcetype the events have in Splunk when sent raw, sent as `tenx_sourcetype`. */
  sourcetype?: string;
};

/** Each forwarder record is one Splunk event, so the Receiver joins none. */
export const SPLUNK_HEC_FORWARDER_OPTIONS: Array<[string, string]> = [['groupJoinLines', 'false']];

/** The field profile, loaded as the engine's last argument. */
export function splunkHecTrailingModules(opts: SplunkHecOptions = {}): string[] {
  return opts.fieldProfile ? [fieldProfileModule(opts.fieldProfile)] : [];
}

/** Why a field profile reads nothing on these plans, or undefined when it applies. */
export function splunkHecProfileProblem(profile: SplunkFieldProfile): string | undefined {
  const leave = 'Leave `field_profile` out, or name the profile of the source the lines come from.';
  if (profile === 'kubernetes-json') {
    return (
      'The `kubernetes-json` field profile reads the pod metadata inside the event text. This plan sends the container\'s line as the event ' +
      `and the pod metadata as \`k8s_*\` indexed fields, so the profile reads nothing here. ${leave}`
    );
  }
  if (profile.startsWith('stream-')) {
    return `The \`${profile}\` field profile reads the events of Splunk Stream, which are not container logs. ${leave}`;
  }
  return undefined;
}

export const SPLUNK_HEC_NO_SOURCETYPE_NOTE =
  'The plan names no original sourcetype, so `tx` returns the events with sourcetype `tenx_encoded`. ' +
  'Pass `splunk.sourcetype`, the sourcetype these logs have in Splunk when sent raw, and `tx` returns them with that one.';

/** Index name shown when the caller gives no compact index. */
export const COMPACT_INDEX_PLACEHOLDER = '<compact index>';

/** The Log10x App's package name on Splunkbase and in `splunk install app`. */
const APP_PACKAGE = 'tenx-for-splunk';

/** True when the token the values carry is a placeholder the reader replaces. */
export function isHecTokenPlaceholder(token: string | undefined): boolean {
  return token === undefined || /^<.*>$/.test(token) || token.startsWith('REPLACE_WITH_');
}

/** The placeholder text the values carry for a missing token. */
export function hecTokenInValues(token: string | undefined): string {
  return token ?? 'REPLACE_WITH_HEC_TOKEN';
}

/**
 * Who runs the commands that write in Splunk's folder and restart it. No step
 * uses a Splunk command that asks for a login: in a pasted block it would read
 * the next line as the user name.
 */
const SPLUNK_OWNER_COMMENTS = [
  "# Run this as the user that owns Splunk's var folder: Splunk 10 refuses a restart as root.",
  '# Where systemd runs Splunk, restart its unit in place of the splunk command.',
  '# Set SPLUNK_HOME first; the command stops when it is not set.',
];

/**
 * Prepare Splunk for a forwarder that sends with the HEC token written in its
 * values. Its output for compact events names the compact index when the
 * caller gives one; without one it names no index, and the token's default
 * index is where they go.
 */
export function splunkHecPrepareStep(forwarderLabel: string, splunk: SplunkHecOptions | undefined): PlanStep {
  const compactIndex = splunk?.compactIndex;
  const index = compactIndex ?? COMPACT_INDEX_PLACEHOLDER;
  const refused =
    forwarderLabel === 'Fluentd'
      ? '#    Fluentd keeps the events Splunk refuses for a wrong token and sends them again, so continue once each answer is Success.'
      : `#    ${forwarderLabel} drops the events Splunk refuses for a wrong token or index, so continue once each answer is Success.`;
  if (isSplunkCloud(splunk)) return cloudHecPrepareStep(forwarderLabel, index, cloudHec(splunk), refused, hecUnverified(splunk));
  const tokenIndexes = compactIndex
    ? `The ${forwarderLabel} outputs name both indexes, so the token must be allowed to write to each.`
    : `The ${forwarderLabel} output for compact events sets no index, so Splunk puts them in the token's default index.`;
  const tokenCheck = [
    '# 5. Check the token before the install, with the token in place of <HEC token>. Each answer is {"text":"Success","code":0}:',
    ...[compactIndex, 'tenx_dml'].map(
      (name) =>
        `curl -k https://localhost:8088/services/collector/event -H "Authorization: Splunk <HEC token>" -d '{"event":"token check","sourcetype":"hec_token_check"${name ? `,"index":"${name}"` : ''}}'`,
    ),
    refused,
  ];
  return {
    title: 'Prepare Splunk',
    rationale:
      `Splunk needs the Log10x App, two indexes and an HEC token before ${forwarderLabel} sends to it. ` +
      'Run the commands on the Splunk instance and set the indexes, the token and the macro in Splunk Web as the comments show.',
    commands: [
      "# The Receiver sends each event as a compact event: the id of its template, the text that every event of one kind shares, and the event's own values.",
      '# It sends each template once, as a template record, to the index tenx_dml.',
      `# 1. Install the Log10x App: download its package, ${APP_PACKAGE}, from Splunkbase, then unpack it and restart Splunk.`,
      ...SPLUNK_OWNER_COMMENTS.map((c) => c.replace('# ', '#    ')),
      `tar -xzf ${APP_PACKAGE}-<version>.tar.gz -C "\${SPLUNK_HOME:?}/etc/apps" && "$SPLUNK_HOME/bin/splunk" restart`,
      '# 2. In Splunk Web, Settings > Indexes > New Index, create the index for compact events and the index for template records:',
      `#    ${index} and tenx_dml.`,
      `# 3. In Splunk Web, Settings > Data inputs > HTTP Event Collector, enable HEC under Global Settings, then New Token:`,
      `#    allowed indexes ${index} and tenx_dml${compactIndex ? '' : `, default index ${index}`}.`,
      `#    ${tokenIndexes}`,
      HEC_ACK_COMMENT,
      "# 4. In Splunk Web, Settings > Advanced search > Search macros, set the Log10x App's tenx-events macro to:",
      `#    ${tenxEventsMacro(index)}`,
      '#    If the macro already names an index, keep that one and add this one with OR:',
      `#    ${tenxEventsMacro(index, '<existing index>')}`,
      '#    The app rebuilds the original events at search time through its tx macro, which reads only the indexes tenx-events names.',
      ...tokenCheck,
      `# The rest of the app's setup: ${SPLUNK_APP_SETUP_URL}`,
    ],
    handActions: handActionData([createHostTokenAction(index), setMacroAction(index)], tokenCheck, HOST_TOKEN_CHECK_LABEL),
  };
}

/** What a result check on self-managed Splunk shows before the app has loaded the templates. */
export const TEMPLATES_NOT_LOADED_COMMENT =
  '# When `expanded` starts with `~` too, run both searches again after five minutes, because the app loads new templates every five minutes and `events_smaller_pct` is near 0 until then.';

/** Printed once in each block that searches through the search head's management port. */
export const SEARCH_HEAD_CERTIFICATE_COMMENT =
  '# If curl refuses the certificate, run this on the search head itself with `-k` and `localhost` as the host, or run the search in Splunk Web.';

/**
 * The result of the test, read in Splunk: the newest compact event beside the
 * newest event `tx` rebuilds, then one row for the last hour with the length
 * of the events before and after `tx`, the template records, and the bytes
 * `license_usage.log` counted for both indexes. Always the last probe of a
 * Splunk plan.
 */
export function splunkResultProbe(splunk: SplunkHecOptions | undefined): VerifyProbe {
  const ci = splunk?.compactIndex ?? COMPACT_INDEX_PLACEHOLDER;
  if (isSplunkCloud(splunk)) return cloudResultProbe(ci);
  const exportSearch = (search: string) =>
    `curl -sS -u "$SPLUNK_USER" "https://$SPLUNK_SEARCH_HEAD:8089/services/search/jobs/export" -d output_mode=csv --data-urlencode search='${search}'`;
  const newest = exportSearch(`search ${newestEventsSearch(ci)}`);
  const measured = exportSearch(`search ${measuredHourSearch(ci)}`);
  return {
    name: 'splunk-result',
    question: 'How much smaller is the last hour of events in Splunk? The last row reads `measured`, and `events_smaller_pct` gives the answer in percent. `license_bytes` is what Splunk counted against the license.',
    commands: [
      '# Set SPLUNK_USER and SPLUNK_SEARCH_HEAD first; each of the two searches asks for the password.',
      '# The first shows the newest compact event beside the newest event `tx` rebuilds.',
      '# The second prints one row for the last hour. Lengths are in characters.',
      `#   events: the compact events in ${ci}.`,
      '#   original_chars: their length after `tx` expands them, the length of the original events.',
      '#   compact_chars: their length as Splunk stores them.',
      '#   template_chars: the length of the template records in tenx_dml. The Receiver sends one per template (again after it restarts), so their share falls as events arrive.',
      '#   license_bytes: what Splunk counted against the license for both indexes.',
      '#   events_smaller_pct, smaller_pct_with_templates: how much smaller the events are, without and with the template records.',
      '#   verdict: measured once compact events have arrived, no figure before that.',
      '# Expected: one row whose verdict reads measured, with compact_chars, the size of the events in Splunk, beside original_chars, their original size.',
      TEMPLATES_NOT_LOADED_COMMENT,
      '# A short run counts every template record in full, so smaller_pct_with_templates can be below zero on a first small run.',
      SEARCH_HEAD_CERTIFICATE_COMMENT,
      // One command: each curl reads the password from the terminal.
      `${newest} && \\\n${measured}`,
    ],
    expectOutput: '(^|,|\\n)"?measured"?(,|\\r?\\n|$)',
    timeoutSec: 120,
  };
}

/**
 * What the plan leaves in Splunk, and how to remove it. The app's folder holds
 * its local settings, among them the `tenx-events` macro, and its KV store
 * collections go with it at the restart. The block ends with its only command.
 */
export function splunkTeardownStep(compactIndex: string | undefined, cloud?: { ownToken: boolean }): PlanStep {
  const index = compactIndex ?? COMPACT_INDEX_PLACEHOLDER;
  if (cloud) return cloudTeardownStep(index, cloud.ownToken ? 'created' : 'existing');
  return {
    title: 'Remove the Splunk side',
    rationale:
      `Splunk keeps the indexes \`${index}\` and \`tenx_dml\`, the HEC token and the Log10x App until an admin removes them. ` +
      'On a standalone instance, removing the app also removes its `tenx-events` macro value and its template store.',
    commands: [
      '# In Splunk Web, delete the token under Settings > Data inputs > HTTP Event Collector,',
      `# and the indexes ${index} and tenx_dml under Settings > Indexes.`,
      '# On the Splunk instance:',
      ...SPLUNK_OWNER_COMMENTS,
      "# It removes the app, its settings in each user's folder and its log files.",
      `rm -rf "\${SPLUNK_HOME:?}/etc/apps/${APP_PACKAGE}" && find "$SPLUNK_HOME/etc/users" -type d -name ${APP_PACKAGE} -prune -exec rm -rf {} + && "$SPLUNK_HOME/bin/splunk" restart && find "$SPLUNK_HOME/var/log/splunk" -name 'tenx_*.log*' -delete`,
    ],
  };
}
