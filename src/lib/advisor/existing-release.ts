/**
 * The Receiver plan for a reader who already runs a Fluent Bit or Fluentd Helm
 * release: a second release beside it, or an upgrade of the release in place.
 */

import type { DiscoverySnapshot, ForwarderKind } from '../discovery/types.js';
import type { PlanFile, PlanStep, VerifyProbe } from './types.js';
import type { OutputDestination } from './reporter-forwarders.js';
import { cloudwatchLogGroup } from './log-destinations.js';

/** What the plan does when a Helm release of the forwarder already runs. */
export type ExistingReleaseRoute = 'beside' | 'in-place';

export const DEFAULT_EXISTING_RELEASE_ROUTE: ExistingReleaseRoute = 'beside';

/** The choice as data: a label, one sentence on what it does, and the forwarders it is available for. */
export const EXISTING_RELEASE_ROUTES: ReadonlyArray<{
  value: ExistingReleaseRoute;
  label: string;
  does: string;
  forwarders: readonly ForwarderKind[];
}> = [
  {
    value: 'beside',
    label: 'Install a second release beside the existing one',
    does: 'The existing release keeps running unchanged, and until the teardown the chosen logs are sent twice, once by each release, so the destination stores both copies and bills for both.',
    forwarders: ['fluentbit', 'fluentd'],
  },
  {
    value: 'in-place',
    label: 'Upgrade the existing release in place',
    does: 'The Receiver joins the pods of the existing release, and until the teardown rolls it back the inputs, filters and outputs of that release are replaced by those of the plan.',
    forwarders: ['fluentbit'],
  },
];

/** Name and namespace of a second release when the caller gives none. */
export const BESIDE_RELEASE_NAME = 'tenx-trial';

/** Shown where the caller has not named the namespace to read. */
export const LOGS_NAMESPACE_PLACEHOLDER = '<namespace>';

export interface ExistingRelease {
  /** The Helm release name, as `helm list` prints it. */
  name: string;
  namespace: string;
}

/** A second release and the release it runs beside. */
export interface BesideRelease {
  releaseName: string;
  existing: ExistingRelease;
  /** The one namespace whose container logs the second release reads. */
  logsNamespace: string;
}

/** Why a value is no route, or an empty string when it is one. */
export function existingReleaseRouteProblem(route: string): string {
  if (EXISTING_RELEASE_ROUTES.some((r) => r.value === route)) return '';
  return `${JSON.stringify(route)} is no way to treat the existing release: use ${EXISTING_RELEASE_ROUTES.map((r) => `\`${r.value}\``).join(' or ')}.`;
}

function namespaceProblem(namespace: string): string {
  if (namespace.length <= 63 && /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(namespace)) return '';
  return `${JSON.stringify(namespace)} is not a Kubernetes namespace name: up to 63 lowercase letters, digits and \`-\`, starting and ending with a letter or digit.`;
}

/** Why the namespace to read cannot be used, or an empty string when it can. */
export function logsNamespaceProblem(namespace: string): string {
  return namespaceProblem(namespace);
}

/** Why the existing release cannot be used as given, or an empty string when it can. */
export function existingReleaseProblem(release: ExistingRelease): string {
  if (release.name.length > 53 || !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/.test(release.name)) {
    return `${JSON.stringify(release.name)} is not a Helm release name: up to 53 lowercase letters, digits, \`-\` and \`.\`, starting and ending with a letter or digit.`;
  }
  return namespaceProblem(release.namespace);
}

/**
 * The Helm release of a forwarder kind in the snapshot. A forwarder counts when
 * its `app.kubernetes.io/instance` label (or `release`, on older charts) names a
 * release that the snapshot lists in the same namespace. `own` is the release
 * this plan installs, which is not the reader's when it runs the Receiver.
 */
function detectExistingRelease(
  snapshot: DiscoverySnapshot,
  forwarder: ForwarderKind,
  own?: ExistingRelease,
): (ExistingRelease & { runsReceiver: boolean }) | undefined {
  if (forwarder === 'unknown') return undefined;
  for (const f of snapshot.kubectl.forwarders) {
    if (f.kind !== forwarder) continue;
    const name = f.labels['app.kubernetes.io/instance'] ?? f.labels['release'];
    if (!name || !snapshot.kubectl.helmReleases.some((h) => h.name === name && h.namespace === f.namespace)) continue;
    const runsReceiver = f.runsReceiver === true;
    if (runsReceiver && own && own.name === name && own.namespace === f.namespace) continue;
    return { name, namespace: f.namespace, runsReceiver };
  }
  return undefined;
}

export interface ExistingReleaseDecision {
  /** Undefined when no release of the forwarder is known. */
  existing?: ExistingRelease & { runsReceiver: boolean };
  /** How the plan treats it. `new-release` is a release of its own that takes no account of the existing one. */
  route: ExistingReleaseRoute | 'new-release';
}

/**
 * How a Receiver plan treats an existing release. A release that already runs
 * the Receiver is changed in place unless the caller chooses otherwise, and so
 * is a release of a forwarder the second-release plan does not cover.
 */
export function decideExistingRelease(o: {
  snapshot: DiscoverySnapshot;
  forwarder: ForwarderKind;
  releaseName?: string;
  namespace?: string;
  existingRelease?: ExistingRelease;
  existingReleaseRoute?: ExistingReleaseRoute;
}): ExistingReleaseDecision {
  const covered = EXISTING_RELEASE_ROUTES[0].forwarders.includes(o.forwarder);
  const own = covered
    ? { name: o.releaseName ?? BESIDE_RELEASE_NAME, namespace: o.namespace ?? BESIDE_RELEASE_NAME }
    : undefined;
  const detected = detectExistingRelease(o.snapshot, o.forwarder, own);
  const named = o.existingRelease;
  const existing = named
    ? {
        name: named.name,
        namespace: named.namespace,
        runsReceiver: detected?.name === named.name && detected.namespace === named.namespace && detected.runsReceiver,
      }
    : detected;
  if (!existing) return { route: 'new-release' };
  if (o.existingReleaseRoute) return { existing, route: o.existingReleaseRoute };
  if (covered && (!existing.runsReceiver || o.releaseName)) return { existing, route: DEFAULT_EXISTING_RELEASE_ROUTE };
  return { existing, route: o.releaseName ? 'new-release' : 'in-place' };
}

/** The name the fluent charts give a release's objects, among them the cluster-wide ClusterRole. */
export function chartFullname(releaseName: string, chart: string): string {
  return (releaseName.includes(chart) ? releaseName : `${releaseName}-${chart}`).slice(0, 63).replace(/-+$/, '');
}

/** Why the second release cannot run beside the existing one, as sentences. */
export function besideBlockers(o: {
  beside: BesideRelease;
  namespace: string;
  chart: string;
  forwarderLabel: string;
  logsNamespace: string | undefined;
  destination: OutputDestination;
  optimize: boolean;
  skipInstall: boolean;
}): string[] {
  const { releaseName, existing } = o.beside;
  const out: string[] = [];
  if (o.namespace === existing.namespace) {
    out.push(
      `The second release needs a namespace of its own: \`${o.namespace}\` is the namespace of the existing release \`${existing.name}\`, and the plan creates and deletes objects in its own namespace by name.`,
    );
  }
  const fullname = chartFullname(releaseName, o.chart);
  if (fullname === chartFullname(existing.name, o.chart)) {
    out.push(
      `The second release needs another name: \`${releaseName}\` and the existing release \`${existing.name}\` would both own the ClusterRole \`${fullname}\`, and Helm refuses the install.`,
    );
  }
  if (o.skipInstall) return out;
  if (!o.logsNamespace) {
    out.push('The plan needs the namespace whose container logs the second release reads. The existing release sends the logs of that namespace too, so they are sent twice during the trial.');
  } else {
    const problem = logsNamespaceProblem(o.logsNamespace);
    if (problem) out.push(problem);
    else if (o.logsNamespace === o.namespace) {
      out.push(`The second release reads the logs of an application, and \`${o.logsNamespace}\` is the namespace of the second release itself. Name the namespace of the application.`);
    }
  }
  if (o.destination === 'splunk' && !o.optimize) {
    out.push(
      `Without compact events, the second release would send ${o.forwarderLabel} events to the default index of the HEC token with nothing that tells them from those of \`${existing.name}\`. Turn compact events on (\`optimize\`): they go to an index of their own.`,
    );
  }
  return out;
}

/** The tag of the second copy in Datadog. */
export function besideDatadogTag(releaseName: string): string {
  return `log10x_release:${releaseName}`;
}

/** That the logs are sent twice, and what tells the two copies apart. */
export function besideNote(o: {
  beside: BesideRelease;
  destination: OutputDestination;
  forwarderLabel: string;
  outputHost?: string;
  compactIndex: string;
}): string {
  const { releaseName, existing, logsNamespace } = o.beside;
  const twice = (second: string) =>
    `Until the teardown, the container logs of \`${logsNamespace}\` are sent twice: once by \`${existing.name}\`, as today, and once by \`${releaseName}\`, ${second}.`;
  // A forwarder that reads every pod's log reads those of the second release too.
  const alsoCollects = (lines: string) =>
    ` A forwarder that collects the output of every pod sends ${lines} as well.` +
    (o.forwarderLabel === 'Fluent Bit' ? ' The pods carry the annotation `fluentbit.io/exclude: "true"`, and a Fluent Bit with `K8S-Logging.Exclude On` skips them.' : '');
  const status = alsoCollects(`the status lines of the \`${releaseName}\` pods`);
  switch (o.destination) {
    case 'splunk':
      return (
        `${twice('as compact events to Splunk')} Splunk stores both copies and counts both against the license. ` +
        `The compact copy goes to the index \`${o.compactIndex}\` and its templates to \`tenx_dml\`, so its size can be compared with that of the full copy. Choose a compact index that \`${existing.name}\` does not write.${status}`
      );
    case 'elasticsearch':
      return `${twice('to Elasticsearch')} Elasticsearch stores both copies. The second copy goes to daily indices of its own, \`${releaseName}-YYYY.MM.DD\`.${status}`;
    case 'datadog':
      return (
        `${twice('to Datadog')} Datadog stores both copies and bills for both. The second copy carries the tag \`${besideDatadogTag(releaseName)}\`. ` +
        `An index filter, a monitor or a metric that does not exclude this tag counts both copies.${status}`
      );
    case 'cloudwatch':
      return (
        `${twice('to CloudWatch Logs')} CloudWatch Logs stores both copies and bills for both. ` +
        `The second copy goes to the log group \`${cloudwatchLogGroup(o.outputHost)}\`, in log streams whose names start with \`${releaseName}-\`.${status}`
      );
    case 'mock':
      return (
        `Until the teardown, both releases read the container logs of \`${logsNamespace}\`: \`${existing.name}\` sends them as today, and \`${releaseName}\` prints them in the output of its own pods.${alsoCollects('those lines')}`
      );
  }
}

/** What stays at the destination after the teardown, or an empty string. */
export function besideLeftover(beside: BesideRelease, destination: OutputDestination): string {
  switch (destination) {
    case 'elasticsearch':
      return ` Elasticsearch keeps the second copy in the indices \`${beside.releaseName}-*\` until they are deleted there.`;
    case 'datadog':
      return ` Datadog keeps the second copy, tagged \`${besideDatadogTag(beside.releaseName)}\`, for the retention of its index.`;
    case 'cloudwatch':
      return ` CloudWatch Logs keeps the second copy in the log streams \`${beside.releaseName}-*\` until they are deleted there.`;
    default:
      return '';
  }
}

const stateScript = (e: ExistingRelease): string => `${e.name}-state.sh`;
const stateRecord = (b: BesideRelease): string => `${b.existing.name}-before-${b.releaseName}.txt`;

function stateScriptFile(e: ExistingRelease): PlanFile {
  return {
    path: stateScript(e),
    language: 'bash',
    contents: `#!/usr/bin/env bash
# Prints the state of the Helm release ${e.name} in ${e.namespace} and changes nothing:
# its revision, a checksum of each object's content, and its pods with their restarts.
set -uo pipefail
NS=${e.namespace}
REL=${e.name}
helm -n "$NS" status "$REL" | grep -E '^(REVISION|STATUS):'
helm -n "$NS" get manifest "$REL" |
  kubectl -n "$NS" get -f - -o jsonpath='{range .items[*]}{.kind}{" "}{.metadata.name}{" "}{.metadata.uid}{" "}{.data}{.spec}{.rules}{.roleRef}{.subjects}{"\\n"}{end}' |
  while read -r kind name uid content; do
    echo "$kind $name $uid $(printf '%s' "$content" | cksum | cut -d' ' -f1)"
  done
kubectl -n "$NS" get pod -l "app.kubernetes.io/instance=$REL" \\
  -o jsonpath='{range .items[*]}{"Pod "}{.metadata.name}{" restarts "}{.status.containerStatuses[*].restartCount}{"\\n"}{end}' | sort
`,
  };
}

/** Prints the differences from the record, or one line when there are none. */
function compareCommand(b: BesideRelease): string {
  const record = stateRecord(b);
  return `[ -s ${record} ] && bash ${stateScript(b.existing)} | diff ${record} - && echo '${b.existing.name} is unchanged'`;
}

const POD_LINES = 'A pod line also differs after a node joins or leaves the cluster.';

/** Records the existing release before the plan creates anything. */
export function recordExistingStep(b: BesideRelease): PlanStep {
  const record = stateRecord(b);
  return {
    title: 'Record the state of the existing release',
    rationale:
      `The record of \`${b.existing.name}\` lets a check and the teardown show that the trial left it unchanged. ` +
      `The script reads the release and changes nothing. Continue once the last command prints the revision, the objects and the pods of \`${b.existing.name}\`.`,
    files: [stateScriptFile(b.existing)],
    commands: [`[ -s ${record} ] || bash ${stateScript(b.existing)} > ${record}; cat ${record}`],
  };
}

export function existingUnchangedProbe(b: BesideRelease): VerifyProbe {
  return {
    name: 'existing-release-unchanged',
    question: `Is the existing release unchanged? ${POD_LINES}`,
    commands: ['# Prints each line that differs from the record.', compareCommand(b)],
    expectOutput: 'is unchanged',
  };
}

export function compareExistingStep(b: BesideRelease): PlanStep {
  return {
    title: 'Compare the existing release with its record',
    rationale: `The comparison shows that \`${b.existing.name}\` is as it was before the trial. It prints \`${b.existing.name} is unchanged\`, or each line that differs. ${POD_LINES}`,
    commands: [`${compareCommand(b)} && rm -f ${stateRecord(b)} ${stateScript(b.existing)}`],
  };
}
