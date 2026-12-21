/**
 * The OpenTelemetry Collector's return pipeline to Splunk, for a Receiver that
 * compacts: one `transform` processor and the `splunk_hec` exporter, which send
 * template records to `tenx_dml` and compact events to the compact index as
 * `tenx_encoded`, where the Log10x App expands them.
 *
 * Source of truth: modules pipelines/run/modules/input/forwarder/otel-collector/doc.md,
 * section "Sending to Splunk". The processor statements below are that recipe;
 * the exporter takes the HEC URL and the compact index from the plan.
 */

import type { PlanStep } from './types.js';
import { SPLUNK_APP_SETUP_URL, fieldProfileModule, type SplunkFieldProfile } from './cribl.js';

export interface CollectorSplunkOptions {
  /** The HEC endpoint, such as `https://splunk.example.com:8088/services/collector`. */
  hecUrl?: string;
  /** Splunk index the compact events go to. */
  compactIndex?: string;
  /** Field profile for the sources, loaded as the engine's last argument. */
  fieldProfile?: SplunkFieldProfile;
}

/** The Secret the Collector reads its HEC token from, as `SPLUNK_HEC_TOKEN`. */
export const HEC_TOKEN_SECRET = 'splunk-hec-token';
export const HEC_TOKEN_SECRET_KEY = 'token';

const PLACEHOLDER_URL = 'https://<splunk host>:8088/services/collector';
const PLACEHOLDER_INDEX = '<compact index>';

const TRANSFORM_STATEMENTS = [
  `'delete_key(attributes, "com.splunk.sourcetype") where attributes["tenx_tag"] == nil'`,
  `'set(attributes["tenx_time"], "sender") where attributes["tenx_tag"] == nil'`,
  `'merge_maps(attributes, attributes["fields"], "upsert") where attributes["fields"] != nil'`,
  `'delete_key(attributes, "fields")'`,
  `'set(body, {"templateHash": attributes["templateHash"], "template": attributes["template"]}) where attributes["tenx_tag"] == "tenx-template"'`,
  `'set(body["templateEncoding"], attributes["templateEncoding"]) where attributes["tenx_tag"] == "tenx-template" and attributes["templateEncoding"] != nil'`,
  `'set(body["timestampFormat"], attributes["timestampFormat"]) where attributes["tenx_tag"] == "tenx-template" and attributes["timestampFormat"] != nil'`,
  `'set(body["timestampZone"], attributes["timestampZone"]) where attributes["tenx_tag"] == "tenx-template" and attributes["timestampZone"] != nil'`,
  `'set(attributes["com.splunk.index"], "tenx_dml") where attributes["tenx_tag"] == "tenx-template"'`,
  `'set(attributes["com.splunk.sourcetype"], "tenx_dml_raw_json") where attributes["tenx_tag"] == "tenx-template"'`,
  `'keep_keys(attributes, ["com.splunk.index", "com.splunk.sourcetype"]) where attributes["com.splunk.sourcetype"] == "tenx_dml_raw_json"'`,
];

/** Engine options for the Collector's Splunk route: its records are whole events already. */
export const COLLECTOR_SPLUNK_FORWARDER_OPTIONS: Array<[string, string]> = [['groupJoinLines', 'false']];

export function collectorSplunkTrailingModules(opts: CollectorSplunkOptions = {}): string[] {
  return opts.fieldProfile ? [fieldProfileModule(opts.fieldProfile)] : [];
}

/** The `transform/splunk` processor, at the indent of a key under `config.processors`. */
export function collectorSplunkProcessor(): string {
  return `transform/splunk:
  error_mode: ignore
  log_statements:
    - context: resource
      statements:
        - 'delete_key(attributes, "com.splunk.sourcetype")'
    - context: log
      statements:
${TRANSFORM_STATEMENTS.map((s) => `        - ${s}`).join('\n')}`;
}

/** The `splunk_hec` exporter, at the indent of a key under `config.exporters`. */
export function collectorSplunkExporter(opts: CollectorSplunkOptions = {}): string {
  const index = opts.compactIndex ?? JSON.stringify(PLACEHOLDER_INDEX);
  return `splunk_hec:
  token: "\${env:SPLUNK_HEC_TOKEN}"
  endpoint: ${JSON.stringify(opts.hecUrl ?? PLACEHOLDER_URL)}
  sourcetype: tenx_encoded
  index: ${index}`;
}

/** The Collector container's env entry for the token, at the indent of `extraEnvs:`. */
export function collectorSplunkTokenEnv(): string {
  return `extraEnvs:
  - name: SPLUNK_HEC_TOKEN
    valueFrom:
      secretKeyRef:
        name: ${HEC_TOKEN_SECRET}
        key: ${HEC_TOKEN_SECRET_KEY}`;
}

/** Splunk's indexes, token and app, and the token Secret, before the Collector starts sending. */
export function collectorSplunkPlanSteps(namespace: string, opts: CollectorSplunkOptions = {}): PlanStep[] {
  const compactIndex = opts.compactIndex ?? PLACEHOLDER_INDEX;
  return [
    {
      title: 'Prepare Splunk',
      rationale:
        `Create the index \`tenx_dml\` for template records and the compact index \`${compactIndex}\`, ` +
        'and allow both on the HEC token the Collector sends with. ' +
        `Install the Log10x App and set it up as its page shows: ${SPLUNK_APP_SETUP_URL}`,
      commands: [],
    },
    {
      title: 'Store the HEC token in a Secret',
      rationale:
        `The Collector reads the token from the Secret \`${HEC_TOKEN_SECRET}\` as \`SPLUNK_HEC_TOKEN\`. ` +
        `To keep the token out of shell history, write it to a file with \`umask 077\` and \`printf '%s'\`, and use \`--from-file=${HEC_TOKEN_SECRET_KEY}=<path>\`: ` +
        'a trailing newline in the file makes every HEC request fail.',
      commands: [
        `kubectl create secret generic ${HEC_TOKEN_SECRET} \\
  -n ${namespace} \\
  --from-literal=${HEC_TOKEN_SECRET_KEY}='<HEC token>'`,
      ],
    },
  ];
}
