/**
 * The OpenTelemetry Collector's return pipeline to Splunk, for a Receiver that
 * compacts: one `transform` processor and a `splunk_hec` exporter of its own,
 * which send template records to `tenx_dml` and compact events to the compact
 * index as `tenx_encoded`, where the Log10x App expands them.
 *
 * Source of truth: modules pipelines/run/modules/input/forwarder/otel-collector/doc.md,
 * section "Sending to Splunk", for the recipe statements. Ahead of them, the
 * processor keeps the original sourcetype as `tenx_sourcetype`, as the Cribl
 * route does, and removes any index but the exporter's from compact events.
 */

import type { PlanStep } from './types.js';
import { SPLUNK_APP_SETUP_URL, fieldProfileModule, type SplunkFieldProfile } from './cribl.js';
import {
  CLOUD_TOKEN_CHECK_LABEL,
  HEC_ACK_OFF,
  HOST_TOKEN_CHECK_LABEL,
  cloudHec,
  cloudTokenCheck,
  createHostTokenAction,
  createIndexesAction,
  createTokenAction,
  handActionData,
  handActionStep,
  hecUnverified,
  installAppAction,
  isSplunkCloud,
  setMacroAction,
  trialCertificateComment,
  UNVERIFIED_HEC_SETTING,
  type SplunkDeployment,
  type SplunkHecCertificate,
} from './splunk-deployment.js';

export interface CollectorSplunkOptions {
  /** The HEC endpoint, such as `https://splunk.example.com:8088/services/collector`. */
  hecUrl?: string;
  /** Splunk index the compact events go to. */
  compactIndex?: string;
  /** The sourcetype of events that carry no `com.splunk.sourcetype`, kept as `tenx_sourcetype`. */
  sourcetype?: string;
  /** Field profile for the sources, loaded as the engine's last argument. */
  fieldProfile?: SplunkFieldProfile;
  /** Where Splunk runs. The plan builder sets it from its `splunkDeployment`. */
  deployment?: SplunkDeployment;
  /** Whether the certificate of a Splunk Cloud stack's HEC address can be verified; `verified` when left out. */
  hecCertificate?: SplunkHecCertificate;
}

/** The Secret the Collector reads its HEC token from, as `SPLUNK_HEC_TOKEN`. */
export const HEC_TOKEN_SECRET = 'splunk-hec-token';
export const HEC_TOKEN_SECRET_KEY = 'token';

const PLACEHOLDER_URL = 'https://<splunk host>:8088/services/collector';
const PLACEHOLDER_INDEX = '<compact index>';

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

export const HEC_ACK_COMMENT = `#    ${HEC_ACK_OFF}`;

/** The Log10x App's package name on Splunkbase and its folder in Splunk's `etc/apps`. */
const SPLUNK_APP_PACKAGE = 'tenx-for-splunk';

/** The first version of the Log10x App with the search of the result check. */
export const RESULT_APP_VERSION = '1.4.9';

/** The exporter's name: a name of its own shares no settings with a `splunk_hec` the release already has. */
export const COLLECTOR_SPLUNK_EXPORTER = 'splunk_hec/tenx';

/** Profiles that read what the Collector's records do not carry in the line. */
export const COLLECTOR_SPLUNK_REFUSED_PROFILES: Partial<Record<SplunkFieldProfile, string>> = {
  'kubernetes-json':
    'The `kubernetes-json` field profile reads the pod metadata inside each record, as Fluent Bit\'s kubernetes filter writes it. ' +
    'The Collector sends the bare line and keeps that metadata in attributes, so the profile reads nothing on this route. ' +
    'Leave `field_profile` out, or name the profile of the source the lines come from.',
};

/** The persistent queue of the Splunk exporter: an emptyDir, so it lasts as long as the pod. */
export const COLLECTOR_SPLUNK_QUEUE_VOLUME = 'tenx-splunk-queue';
export const COLLECTOR_SPLUNK_QUEUE_DIR = '/var/lib/otelcol/tenx-splunk-queue';
export const COLLECTOR_SPLUNK_QUEUE_STORAGE = 'file_storage/tenx';

export const COLLECTOR_SPLUNK_RESTART_NOTE =
  'The Receiver sends each template record once per run. When the Collector container restarts while the Receiver keeps running, ' +
  'restart the pod, so the Receiver sends its template records again.';

/** The Collector image the return pipeline needs: it carries the transform processor and the splunk_hec exporter. */
export const COLLECTOR_CONTRIB_IMAGE = 'otel/opentelemetry-collector-contrib';
export const COLLECTOR_IMAGE_STEP_TITLE = 'Set the Collector image';

/** Without a sourcetype value, events keep only a `com.splunk.sourcetype` they already carry. */
function sourcetypeAndIndexStatements(sourcetype: string | undefined): string[] {
  return [
    'set(attributes["tenx_sourcetype"], resource.attributes["com.splunk.sourcetype"]) where attributes["tenx_tag"] == nil and resource.attributes["com.splunk.sourcetype"] != nil',
    'set(attributes["tenx_sourcetype"], attributes["com.splunk.sourcetype"]) where attributes["tenx_tag"] == nil and attributes["com.splunk.sourcetype"] != nil',
    ...(sourcetype !== undefined
      ? [`set(attributes["tenx_sourcetype"], ${JSON.stringify(sourcetype)}) where attributes["tenx_tag"] == nil and attributes["tenx_sourcetype"] == nil`]
      : []),
    'delete_key(attributes, "com.splunk.index") where attributes["tenx_tag"] == nil',
  ];
}

/** A YAML single-quoted scalar. */
function yamlQuote(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

const TRANSFORM_STATEMENTS = [
  `delete_key(attributes, "com.splunk.sourcetype") where attributes["tenx_tag"] == nil`,
  `set(attributes["tenx_time"], "sender") where attributes["tenx_tag"] == nil`,
  `merge_maps(attributes, attributes["fields"], "upsert") where attributes["fields"] != nil`,
  `delete_key(attributes, "fields")`,
  // The exporter reads an event's source and host from these two attributes. A record read from a log file has neither.
  `set(attributes["com.splunk.source"], attributes["log.file.path"]) where attributes["tenx_tag"] == nil and attributes["log.file.path"] != nil and attributes["com.splunk.source"] == nil and resource.attributes["com.splunk.source"] == nil`,
  `set(attributes["host.name"], "\${env:TENX_NODE_NAME}") where attributes["tenx_tag"] == nil and attributes["log.file.path"] != nil and attributes["host.name"] == nil and resource.attributes["host.name"] == nil`,
  `set(body, {"templateHash": attributes["templateHash"], "template": attributes["template"]}) where attributes["tenx_tag"] == "tenx-template"`,
  `set(body["templateEncoding"], attributes["templateEncoding"]) where attributes["tenx_tag"] == "tenx-template" and attributes["templateEncoding"] != nil`,
  `set(body["timestampFormat"], attributes["timestampFormat"]) where attributes["tenx_tag"] == "tenx-template" and attributes["timestampFormat"] != nil`,
  `set(body["timestampZone"], attributes["timestampZone"]) where attributes["tenx_tag"] == "tenx-template" and attributes["timestampZone"] != nil`,
  `set(attributes["com.splunk.index"], "tenx_dml") where attributes["tenx_tag"] == "tenx-template"`,
  `set(attributes["com.splunk.sourcetype"], "tenx_dml_raw_json") where attributes["tenx_tag"] == "tenx-template"`,
  `keep_keys(attributes, ["com.splunk.index", "com.splunk.sourcetype"]) where attributes["com.splunk.sourcetype"] == "tenx_dml_raw_json"`,
];

/** Engine options for the Collector's Splunk route: its records are whole events already. */
export const COLLECTOR_SPLUNK_FORWARDER_OPTIONS: Array<[string, string]> = [['groupJoinLines', 'false']];

export function collectorSplunkTrailingModules(opts: CollectorSplunkOptions = {}): string[] {
  return opts.fieldProfile ? [fieldProfileModule(opts.fieldProfile)] : [];
}

/**
 * The `transform/splunk` processor, at the indent of a key under `config.processors`.
 * The log statements run first, while they can still read the resource's sourcetype.
 */
export function collectorSplunkProcessor(opts: CollectorSplunkOptions = {}): string {
  const statements = [...sourcetypeAndIndexStatements(opts.sourcetype), ...TRANSFORM_STATEMENTS].map(yamlQuote);
  return `transform/splunk:
  error_mode: ignore
  log_statements:
    - context: log
      statements:
${statements.map((s) => `        - ${s}`).join('\n')}
    - context: resource
      statements:
        - 'delete_key(attributes, "com.splunk.sourcetype")'
        - 'delete_key(attributes, "com.splunk.index")'`;
}

/** The exporter, at the indent of a key under `config.exporters`. */
export function collectorSplunkExporter(opts: CollectorSplunkOptions = {}): string {
  const hec = cloudHec(opts);
  const tls = isSplunkCloud(opts)
    ? trialCertificateComment(`The ${COLLECTOR_SPLUNK_EXPORTER} exporter verifies`, '  ', hecUnverified(opts) && UNVERIFIED_HEC_SETTING['otel-collector']).trimStart() +
      (hecUnverified(opts) ? '\n  tls:\n    insecure_skip_verify: true' : '')
    : `# Shares no settings with another splunk_hec exporter: add the tls block
  # your Splunk endpoint needs.`;
  return `${COLLECTOR_SPLUNK_EXPORTER}:
  token: "\${env:SPLUNK_HEC_TOKEN}"
  endpoint: ${JSON.stringify(hec ? `${hec.base}/services/collector` : opts.hecUrl ?? PLACEHOLDER_URL)}
  sourcetype: tenx_encoded
  index: ${JSON.stringify(opts.compactIndex ?? PLACEHOLDER_INDEX)}
  ${tls}
  # The Receiver sends each template record once, so this exporter retries for as
  # long as Splunk is unreachable, keeps its queue on disk for the pod's life,
  # and backs up instead of dropping when the queue is full.
  retry_on_failure:
    enabled: true
    max_elapsed_time: 0
  sending_queue:
    enabled: true
    storage: ${COLLECTOR_SPLUNK_QUEUE_STORAGE}
    block_on_overflow: true`;
}

/** The storage extension of the persistent queue, at the indent of a key under `config.extensions`. */
export function collectorSplunkQueueExtension(): string {
  return `${COLLECTOR_SPLUNK_QUEUE_STORAGE}:
  directory: ${COLLECTOR_SPLUNK_QUEUE_DIR}`;
}

/** The Collector container's env entries for the token and the node name, at the indent of `extraEnvs:`. */
export function collectorSplunkTokenEnv(): string {
  return `extraEnvs:
  - name: SPLUNK_HEC_TOKEN
    valueFrom:
      secretKeyRef:
        name: ${HEC_TOKEN_SECRET}
        key: ${HEC_TOKEN_SECRET_KEY}
  - name: TENX_NODE_NAME
    valueFrom:
      fieldRef:
        fieldPath: spec.nodeName`;
}

/** The indexes, the token and the app, with commands on the Splunk host. */
function collectorSplunkSide(compactIndex: string): PlanStep[] {
  const tokenIndexes = 'The Collector names an index for each event it sends, so the token must be allowed to write to both.';
  const tokenCheck = [
    '# Check the token before the install, with the token in place of <HEC token>. Each answer is {"text":"Success","code":0}:',
    ...[compactIndex, 'tenx_dml'].map(
      (index) =>
        `curl -k https://localhost:8088/services/collector/event -H "Authorization: Splunk <HEC token>" -d '{"event":"token check","sourcetype":"hec_token_check","index":"${index}"}'`,
    ),
    '#    The Collector drops the events Splunk refuses for a wrong token or index, so continue once each answer is Success.',
  ];
  return [
    {
      title: 'Prepare Splunk',
      rationale:
        'Splunk needs two indexes, and an HEC token that may write to both, before the Collector sends compact events to it. ' +
        'The Log10x Receiver, a container in each OpenTelemetry Collector pod, sends each event as a compact event, its own values, ' +
        'and the text that the events of one pattern share once, as a template record. ' +
        `Create the index \`tenx_dml\` for template records and the compact index \`${compactIndex}\` for compact events, and allow both on the HEC token the Collector sends with.`,
      commands: [
        '# In Splunk Web, Settings > Indexes > New Index, create the index for compact events and the index for template records:',
        `#    ${compactIndex} and tenx_dml.`,
        '# In Splunk Web, Settings > Data inputs > HTTP Event Collector, enable HEC under Global Settings, then New Token:',
        `#    allowed indexes ${compactIndex} and tenx_dml.`,
        `#    ${tokenIndexes}`,
        HEC_ACK_COMMENT,
        ...tokenCheck,
      ],
      handActions: handActionData([createHostTokenAction(compactIndex)], tokenCheck, HOST_TOKEN_CHECK_LABEL),
    },
    {
      title: 'Install the Log10x App',
      rationale:
        'The Log10x App from Splunkbase rebuilds the original events at search time, through its `tx` search macro. ' +
        `Under Settings > Advanced search > Search macros, set the app's \`tenx-events\` macro to \`index=${compactIndex} (sourcetype::tenx_encoded OR tenx_sourcetype::*)\`, or add this index with OR if the macro already names one, ` +
        'since `tx` reads only the indexes that macro names. ' +
        `The app's page shows the rest of its setup: ${SPLUNK_APP_SETUP_URL}`,
      commands: [
        `# On the Splunk instance. Download the app's package, ${SPLUNK_APP_PACKAGE}, version ${RESULT_APP_VERSION} or later, from Splunkbase, then unpack it and restart Splunk.`,
        ...SPLUNK_OWNER_COMMENTS,
        `tar -xzf ${SPLUNK_APP_PACKAGE}-<version>.tar.gz -C "\${SPLUNK_HOME:?}/etc/apps" && "$SPLUNK_HOME/bin/splunk" restart`,
        "# In Splunk Web, Settings > Advanced search > Search macros, set the Log10x App's tenx-events macro to:",
        `#    index=${compactIndex} (sourcetype::tenx_encoded OR tenx_sourcetype::*)`,
        '#    If the macro already names an index, keep that one and add this one with OR:',
        `#    (index=<existing index> OR index=${compactIndex}) (sourcetype::tenx_encoded OR tenx_sourcetype::*)`,
        '#    The app rebuilds the original events at search time through its tx macro, which reads only the indexes tenx-events names.',
        `# The rest of the app's setup: ${SPLUNK_APP_SETUP_URL}`,
      ],
      handActions: handActionData([setMacroAction(compactIndex)]),
    },
  ];
}

/** The same two steps on Splunk Cloud, as actions in Splunk Web. */
function collectorCloudSteps(compactIndex: string, opts: CollectorSplunkOptions): PlanStep[] {
  return [
    handActionStep({
      title: 'Prepare Splunk',
      rationale:
        'Splunk needs two indexes, and an HEC token that may write to both, before the Collector sends compact events to it. ' +
        'The Log10x Receiver, a container in each OpenTelemetry Collector pod, turns each event into a compact event and sends the text that the events of one pattern share once, as a template record. ' +
        'Set them up in Splunk Web as an admin of the stack, then check the token.',
      actions: [createIndexesAction(compactIndex), createTokenAction(compactIndex)],
      after: cloudTokenCheck(
        cloudHec(opts),
        compactIndex,
        '#    The Collector drops the events Splunk refuses for a wrong token or index, so continue once each answer is Success.',
        hecUnverified(opts),
      ),
      afterLabel: CLOUD_TOKEN_CHECK_LABEL,
    }),
    handActionStep({
      title: 'Install the Log10x App',
      rationale:
        'The Log10x App from Splunkbase rebuilds the original events at search time, through its `tx` search macro. ' +
        'Install it in Splunk Web as an admin of the stack, then name the compact index in its `tenx-events` macro.',
      actions: [installAppAction(), setMacroAction(compactIndex)],
    }),
  ];
}

/**
 * Splunk's indexes, token and app, the token Secret and the Collector image,
 * before the Collector starts sending.
 */
export function collectorSplunkPlanSteps(
  namespace: string,
  opts: CollectorSplunkOptions = {},
  release: { installMode?: 'upgrade-existing' | 'fresh-release'; selector?: string } = {},
): PlanStep[] {
  const compactIndex = opts.compactIndex ?? PLACEHOLDER_INDEX;
  const upgrade = release.installMode === 'upgrade-existing';
  const why = 'The Collector needs an image with the `transform` processor and the `splunk_hec` exporter, which send the compact events to Splunk.';
  const splunkSide = isSplunkCloud(opts) ? collectorCloudSteps(compactIndex, opts) : collectorSplunkSide(compactIndex);
  return [
    ...splunkSide,
    {
      title: 'Store the HEC token',
      rationale:
        'The Collector reads the HEC token from a Secret, which keeps the token out of the values file. ' +
        'Run the command in your own terminal and paste the HEC token when it waits: it shows nothing, keeps the token out of the terminal history, and creates nothing without a token. ' +
        `The Collector reads the Secret \`${HEC_TOKEN_SECRET}\` as \`SPLUNK_HEC_TOKEN\`, and \`printf '%s'\` leaves off the trailing newline that would make every HEC request fail.`,
      commands: [
        `read -rs T && [ -n "$T" ] && printf '%s' "$T" | kubectl create secret generic ${HEC_TOKEN_SECRET} -n ${namespace} --from-file=${HEC_TOKEN_SECRET_KEY}=/dev/stdin; unset T`,
      ],
    },
    {
      title: COLLECTOR_IMAGE_STEP_TITLE,
      rationale: upgrade
        ? `${why} The values file sets \`image.repository: ${COLLECTOR_CONTRIB_IMAGE}\`. ` +
          'When the command prints a build of your own that carries both, remove the `image` lines from the values file.'
        : `${why} The values file sets \`image.repository: ${COLLECTOR_CONTRIB_IMAGE}\`, ` +
          'and `mode: daemonset` with `presets.logsCollection.enabled: true`, since the chart has no default image or mode.',
      commands:
        upgrade && release.selector
          ? [
              `kubectl -n ${namespace} get pods -l ${release.selector} -o jsonpath='{.items[0].spec.containers[?(@.name=="opentelemetry-collector")].image}{"\\n"}'`,
            ]
          : [
              '# The values file sets these, since the chart has no default image or mode:',
              `#    image.repository: ${COLLECTOR_CONTRIB_IMAGE}`,
              '#    mode: daemonset',
              '#    presets.logsCollection.enabled: true',
            ],
    },
  ];
}
