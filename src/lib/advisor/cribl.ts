/**
 * The Cribl side of a Receiver install: the Source, Destination, Pipelines
 * and Routes a Stream Worker Group or an Edge Fleet needs on its Leader, and
 * the Splunk indexes and token they send to.
 *
 * Source of truth: modules pipelines/run/modules/input/forwarder/otel-collector/doc.md,
 * section "Cribl Stream and Cribl Edge". The objects below are that recipe,
 * with the compact index, the source filter and the Splunk HEC Destination
 * filled in from the plan when given.
 */

import type { PlanFile, PlanStep } from './types.js';
import {
  allowIndexesAction,
  createIndexesAction,
  handActionStep,
  installAppAction,
  isSplunkCloud,
  setMacroAction,
  type SplunkDeployment,
} from './splunk-deployment.js';

/** Field profiles the edge image ships under `@run/fields/`, one per Splunk source type family. */
export const SPLUNK_FIELD_PROFILES = [
  'fortigate',
  'kubernetes-json',
  'stream-dns',
  'stream-ip',
  'stream-tcp',
  'sysmon',
  'windows-security-classic',
  'windows-security-xml',
] as const;
export type SplunkFieldProfile = (typeof SPLUNK_FIELD_PROFILES)[number];

export interface CriblPlanOptions {
  /** Splunk index the compact events go to. */
  compactIndex?: string;
  /** Cribl filter expression for the sources sent to Log10x. */
  sourceFilter?: string;
  /** Name of the Worker Group's or Fleet's Splunk HEC Destination. */
  splunkDestination?: string;
  /** Field profile for the chosen sources, loaded as the engine's last argument. */
  fieldProfile?: SplunkFieldProfile;
  /** Where Splunk runs. The plan builder sets it from its `splunkDeployment`. */
  deployment?: SplunkDeployment;
}

/** Cribl Stream runs the objects in a Worker Group, Cribl Edge in a Fleet. */
export type CriblProduct = 'stream' | 'edge';

const GROUP_NAME: Record<CriblProduct, string> = { stream: 'Worker Group', edge: 'Fleet' };

export const SPLUNK_APP_SETUP_URL = 'https://doc.log10x.com/apps/receiver/compact/splunk/';

const PLACEHOLDER_INDEX = '<compact index>';
const PLACEHOLDER_DESTINATION = '<Splunk HEC Destination>';
const PLACEHOLDER_FILTER = "<filter of the chosen sources, such as sourcetype=='XmlWinEventLog'>";

/** The engine module for a field profile. */
export function fieldProfileModule(profile: SplunkFieldProfile): string {
  return `@run/fields/${profile}.yaml`;
}

function inputsYml(): string {
  return `inputs:
  from_tenx:
    type: open_telemetry
    host: 0.0.0.0
    port: 24225
    protocol: grpc
    otlpVersion: 1.3.1
    extractLogs: true
    tls:
      disabled: true
`;
}

function outputsYml(): string {
  return `outputs:
  to_tenx:
    type: open_telemetry
    protocol: grpc
    otlpVersion: 1.3.1
    endpoint: 127.0.0.1:4317
    preserveNativeAnyValue: true
    onBackpressure: block
    systemFields: []
    tls:
      disabled: true
`;
}

function toTenxPipeline(): string {
  return `functions:
  - id: code
    filter: "true"
    conf:
      code: |-
        // The Splunk event as one OTLP log record: its metadata as resource attributes,
        // its other fields as log-record attributes, its text as the body.
        const meta = ['host', 'source', 'sourcetype', 'index'];
        const res = { 'service.name': __e.sourcetype };
        for (const [k, name] of [['host', 'host.name'], ['source', 'com.splunk.source'],
            ['sourcetype', 'com.splunk.sourcetype'], ['index', 'com.splunk.index']]) {
          if (__e[k] != null) res[name] = __e[k];
        }
        const attrs = {};
        for (const k of Object.keys(__e)) {
          if (!k.startsWith('_') && !k.startsWith('cribl') && !meta.includes(k) && __e[k] != null) attrs[k] = __e[k];
        }
        // Nanoseconds as a string, from whole microseconds, so no digits are rounded.
        const rec = { time_unix_nano: String(Math.round(__e._time * 1e6)) + '000', body: __e._raw, attributes: attrs };
        for (const k of Object.keys(__e)) { if (!k.startsWith('__') && k !== '_time') delete __e[k]; }
        __e.resource = { attributes: res };
        __e.scope_logs = [{ scope: { name: 'cribl' }, log_records: [rec] }];
  - id: otlp_logs
    filter: "true"
    conf:
      preserveNativeAnyValue: true
`;
}

function fromTenxPipeline(compactIndex: string): string {
  return `functions:
  - id: code
    filter: "true"
    conf:
      code: |-
        // A record from the Receiver as the Splunk event the Log10x App reads.
        const a = __e.attributes || {};
        const ra = (__e.resource && __e.resource.attributes) || {};
        let out;
        if (a.tenx_tag === 'tenx-template') {
          const t = { templateHash: a.templateHash, template: a.template };
          for (const k of ['templateEncoding', 'timestampFormat', 'timestampZone']) { if (a[k] != null) t[k] = a[k]; }
          out = { _raw: JSON.stringify(t), index: 'tenx_dml', sourcetype: 'tenx_dml_raw_json', source: 'tenx-template', host: ra['host.name'] || 'tenx' };
        } else {
          out = Object.assign({}, a.fields, a);
          delete out.fields;
          Object.assign(out, {
            _raw: typeof __e.body === 'string' ? __e.body : JSON.stringify(__e.body),
            index: '${compactIndex}',
            sourcetype: 'tenx_encoded',
            host: ra['host.name'],
            source: ra['com.splunk.source'],
            tenx_sourcetype: ra['com.splunk.sourcetype'],
            tenx_time: 'sender' });
        }
        for (const k of Object.keys(__e)) { if (!k.startsWith('__') && k !== '_time') delete __e[k]; }
        Object.assign(__e, out);
        // Round _time to the microsecond, the precision it was sent with.
        __e._time = Math.round(__e._time * 1e6) / 1e6;
`;
}

function routeYml(splunkDestination: string, sourceFilter: string): string {
  return `routes:
  - id: from_tenx
    name: from_tenx
    filter: __inputId=='open_telemetry:from_tenx'
    pipeline: from_tenx
    output: ${splunkDestination}
    final: true
  - id: to_tenx
    name: to_tenx
    filter: ${sourceFilter}
    pipeline: to_tenx
    output: to_tenx
    final: true
`;
}

/** The five Cribl configuration files, under the Worker Group's or Fleet's `cribl/` folder. */
export function criblObjectFiles(opts: CriblPlanOptions = {}): PlanFile[] {
  const compactIndex = opts.compactIndex ?? PLACEHOLDER_INDEX;
  const destination = opts.splunkDestination ?? PLACEHOLDER_DESTINATION;
  const filter = opts.sourceFilter !== undefined ? JSON.stringify(opts.sourceFilter) : PLACEHOLDER_FILTER;
  return [
    { path: 'cribl/inputs.yml', language: 'yaml', contents: inputsYml() },
    { path: 'cribl/outputs.yml', language: 'yaml', contents: outputsYml() },
    { path: 'cribl/pipelines/to_tenx/conf.yml', language: 'yaml', contents: toTenxPipeline() },
    { path: 'cribl/pipelines/from_tenx/conf.yml', language: 'yaml', contents: fromTenxPipeline(compactIndex) },
    { path: 'cribl/pipelines/route.yml', language: 'yaml', contents: routeYml(destination, filter) },
  ];
}

/** The Splunk preparation and the Leader configuration, after the Receivers run. */
export function criblPlanSteps(opts: CriblPlanOptions = {}, product: CriblProduct = 'stream'): PlanStep[] {
  const group = GROUP_NAME[product];
  const compactIndex = opts.compactIndex ?? PLACEHOLDER_INDEX;
  const destination = opts.splunkDestination ?? PLACEHOLDER_DESTINATION;
  const needs = 'Splunk needs two indexes, an HEC token that may write to both and the Log10x App before Cribl sends compact events to it. ';
  const prepare: PlanStep = isSplunkCloud(opts)
    ? handActionStep({
        title: 'Prepare Splunk',
        rationale: `${needs}Set them up in Splunk Web as an admin of the stack.`,
        actions: [createIndexesAction(compactIndex), installAppAction(), allowIndexesAction(compactIndex, destination), setMacroAction(compactIndex)],
      })
    : {
        title: 'Prepare Splunk',
        rationale:
          needs +
          `Create the index \`tenx_dml\` for template records and the compact index \`${compactIndex}\`, ` +
          `and allow both on the HEC token of the Splunk HEC Destination \`${destination}\`. ` +
          `Install the Log10x App and set it up as its page shows: ${SPLUNK_APP_SETUP_URL}`,
        commands: [],
      };
  return [
    prepare,
    {
      title: `Add the Log10x objects to the ${group} on the Leader`,
      rationale:
        'The Log10x Routes and Pipelines pass the chosen events through the Receiver and send the compact events it returns to Splunk. ' +
        'Add the Source `from_tenx`, the Destination `to_tenx`, the Pipelines `to_tenx` and `from_tenx` and the two Routes ' +
        `under Data and Processing, or merge them into the ${group}'s files of the same names, then Commit and Deploy. ` +
        'Place both Routes above your existing Routes, `from_tenx` first, so each chosen event reaches Splunk once, compact. ' +
        'Run every Function that changes or removes events (Mask, Serialize, Drop, Sampling, a Parser that rewrites `_raw`) before Log10x, ' +
        'for example at the top of the `to_tenx` Pipeline: a Function after Log10x reads the compact text.',
      files: criblObjectFiles(opts),
      commands: [],
    },
  ];
}
