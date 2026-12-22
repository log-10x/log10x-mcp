/**
 * Elasticsearch, Datadog and CloudWatch Logs as destinations of the Kubernetes
 * Receiver plans: where the events go, the Secret that carries the login, and
 * the step that creates it. No key is written into a values file or a command
 * line; each step reads it at a prompt.
 */

import type { ForwarderKind } from '../discovery/types.js';
import type { PlanStep, PreflightCheck } from './types.js';
import type { OutputDestination } from './reporter-forwarders.js';

/** The directory the Secret's CA certificate (and, for Vector, its login) is mounted at. */
export const LOG_OUTPUT_DIR = '/etc/log-output';
const LOG_OUTPUT_VOLUME = 'log-output';

export const ELASTICSEARCH_SECRET = 'elasticsearch-log-output';
export const DATADOG_SECRET = 'datadog-log-output';
export const CLOUDWATCH_SECRET = 'cloudwatch-log-output';

const DEFAULT_ELASTICSEARCH_HOST = 'elasticsearch-master';
const DEFAULT_DATADOG_SITE = 'datadoghq.com';
const DEFAULT_LOG_GROUP = '/aws/log10x/receiver';
export const DEFAULT_AWS_REGION = 'us-east-1';

interface HttpEndpoint {
  scheme: 'http' | 'https';
  host: string;
  port: number;
}

/** `[http://|https://]host[:port]`, or undefined when the text is anything else. */
function parseEndpoint(text: string, defaultPort: (scheme: 'http' | 'https') => number): HttpEndpoint | undefined {
  const m = /^(?:(https?):\/\/)?([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::(\d{1,5}))?\/?$/.exec(text.trim());
  if (!m) return undefined;
  const scheme = (m[1] ?? 'https') as 'http' | 'https';
  return { scheme, host: m[2], port: m[3] ? Number(m[3]) : defaultPort(scheme) };
}

/**
 * The Elasticsearch endpoint. A host alone is reached over HTTPS with a login,
 * as Elasticsearch 8 requires by default; `http://` names a cluster with no TLS
 * and no login, as Elasticsearch 7 runs by default.
 */
export function elasticsearchEndpoint(outputHost?: string): HttpEndpoint & { url: string; secured: boolean } {
  const e = parseEndpoint(outputHost ?? DEFAULT_ELASTICSEARCH_HOST, () => 9200)
    ?? { scheme: 'https' as const, host: DEFAULT_ELASTICSEARCH_HOST, port: 9200 };
  return { ...e, url: `${e.scheme}://${e.host}:${e.port}`, secured: e.scheme === 'https' };
}

const DATADOG_SITE = /^(?:[a-z0-9-]+\.)?(?:datadoghq\.(?:com|eu)|ddog-gov\.com)$/;
const DATADOG_INTAKE_PREFIX = 'http-intake.logs.';

/** The Datadog log intake: a site's, or the endpoint the caller names. */
export function datadogEndpoint(outputHost?: string): HttpEndpoint & { url: string; site?: string } {
  const parsed = parseEndpoint(outputHost ?? DEFAULT_DATADOG_SITE, (s) => (s === 'https' ? 443 : 80))
    ?? { scheme: 'https' as const, host: DEFAULT_DATADOG_SITE, port: 443 };
  const site = parsed.host.startsWith(DATADOG_INTAKE_PREFIX) ? parsed.host.slice(DATADOG_INTAKE_PREFIX.length) : parsed.host;
  const known = parsed.scheme === 'https' && DATADOG_SITE.test(site);
  const host = known ? `${DATADOG_INTAKE_PREFIX}${site}` : parsed.host;
  const defaultPort = parsed.scheme === 'https' ? 443 : 80;
  return {
    ...parsed,
    host,
    url: `${parsed.scheme}://${host}${parsed.port === defaultPort ? '' : `:${parsed.port}`}`,
    ...(known ? { site } : {}),
  };
}

export function cloudwatchLogGroup(outputHost?: string): string {
  return outputHost ?? DEFAULT_LOG_GROUP;
}

/** Why the output host cannot be used, or undefined when it can. */
export function outputHostProblem(destination: OutputDestination, outputHost: string | undefined): string | undefined {
  if (outputHost === undefined) return undefined;
  if (destination === 'elasticsearch' || destination === 'datadog') {
    if (parseEndpoint(outputHost, () => 1)) return undefined;
    return destination === 'elasticsearch'
      ? 'The Elasticsearch host must be `host`, `host:port` or a URL such as `http://host:9200`, with no login and no path. The plan stores the login in a Secret.'
      : 'The Datadog host must be a site such as `datadoghq.eu`, or `host:port` or a URL of an intake, with no key and no path. The plan stores the API key in a Secret.';
  }
  if (destination === 'cloudwatch' && !/^[A-Za-z0-9_./#-]{1,512}$/.test(outputHost)) {
    return 'The CloudWatch Logs group name may hold letters, digits and `_ - / . #`, up to 512 characters.';
  }
  return undefined;
}

/**
 * Why a forwarder cannot send to a destination, or undefined when it can.
 * Filebeat's outputs are Elasticsearch, Logstash, Kafka, Redis and a file; the
 * Logstash image carries no CloudWatch Logs output.
 */
export function forwarderDestinationProblem(forwarder: ForwarderKind, destination: OutputDestination): string | undefined {
  const others = 'Use `fluentbit`, `fluentd` or `otel-collector` as the forwarder.';
  if (forwarder === 'filebeat' && destination !== 'mock' && destination !== 'elasticsearch') {
    const name = { datadog: 'Datadog', cloudwatch: 'CloudWatch Logs', splunk: 'the Splunk HTTP Event Collector' }[destination];
    return `Filebeat has no output for ${name}: it sends to Elasticsearch, Logstash, Kafka, Redis or a file. ${others}`;
  }
  if (forwarder === 'logstash' && destination === 'cloudwatch') {
    return `The Logstash image has no CloudWatch Logs output plugin. ${others}`;
  }
  return undefined;
}

/** What the forwarder container needs to reach the destination. */
export interface LogOutputAccess {
  /** Env entries: a Secret key by reference, or a plain value. */
  env: Array<{ name: string; secret?: string; key?: string; optional?: boolean; value?: string }>;
  /** The Secret mounted at LOG_OUTPUT_DIR, with the keys to project. */
  mount?: { secret: string; keys: string[] };
}

export function logOutputAccess(
  destination: OutputDestination | undefined,
  outputHost?: string,
  opts: { secretsAsFiles?: boolean } = {},
): LogOutputAccess {
  if (destination === 'elasticsearch' && elasticsearchEndpoint(outputHost).secured) {
    return opts.secretsAsFiles
      ? { env: [], mount: { secret: ELASTICSEARCH_SECRET, keys: ['username', 'password', 'ca.crt'] } }
      : {
          env: [
            { name: 'ES_USERNAME', secret: ELASTICSEARCH_SECRET, key: 'username' },
            { name: 'ES_PASSWORD', secret: ELASTICSEARCH_SECRET, key: 'password' },
          ],
          mount: { secret: ELASTICSEARCH_SECRET, keys: ['ca.crt'] },
        };
  }
  if (destination === 'datadog') {
    return opts.secretsAsFiles
      ? { env: [], mount: { secret: DATADOG_SECRET, keys: ['api-key'] } }
      : { env: [{ name: 'DD_API_KEY', secret: DATADOG_SECRET, key: 'api-key' }] };
  }
  if (destination === 'cloudwatch') {
    // Optional: with no Secret, the AWS client takes the role of the pod or the node.
    return {
      env: [
        { name: 'AWS_ACCESS_KEY_ID', secret: CLOUDWATCH_SECRET, key: 'access-key-id', optional: true },
        { name: 'AWS_SECRET_ACCESS_KEY', secret: CLOUDWATCH_SECRET, key: 'secret-access-key', optional: true },
      ],
    };
  }
  return { env: [] };
}

/** The env entries as YAML list items, with `- name:` at `indent`. */
export function accessEnvLines(access: LogOutputAccess, indent: string): string[] {
  return access.env.flatMap((e) =>
    e.secret === undefined
      ? [`${indent}- name: ${e.name}`, `${indent}  value: ${JSON.stringify(e.value ?? '')}`]
      : [
          `${indent}- name: ${e.name}`,
          `${indent}  valueFrom:`,
          `${indent}    secretKeyRef:`,
          `${indent}      name: ${e.secret}`,
          `${indent}      key: ${e.key}`,
          ...(e.optional ? [`${indent}      optional: true`] : []),
        ],
  );
}

/** The Secret volume as YAML list items, or none. */
export function accessVolumeLines(access: LogOutputAccess, indent: string): string[] {
  if (!access.mount) return [];
  return [
    `${indent}- name: ${LOG_OUTPUT_VOLUME}`,
    `${indent}  secret:`,
    `${indent}    secretName: ${access.mount.secret}`,
    `${indent}    items:`,
    ...access.mount.keys.flatMap((k) => [`${indent}      - key: ${k}`, `${indent}        path: ${k}`]),
  ];
}

/** The volume mount as YAML list items, or none. */
export function accessMountLines(access: LogOutputAccess, indent: string): string[] {
  if (!access.mount) return [];
  return [`${indent}- name: ${LOG_OUTPUT_VOLUME}`, `${indent}  mountPath: ${LOG_OUTPUT_DIR}`, `${indent}  readOnly: true`];
}

/**
 * Top-level values blocks that give the forwarder container its env and mount,
 * under the keys its chart uses, or an empty string.
 */
export function accessValuesBlocks(
  access: LogOutputAccess,
  keys: { env: string; mounts: string },
  extraEnv: string[] = [],
): string {
  const env = [...extraEnv, ...accessEnvLines(access, '  ')];
  const mounts = accessMountLines(access, '  ');
  const blocks: string[] = [];
  if (env.length > 0) {
    blocks.push(`# Helm replaces lists whole: add any ${keys.env} entries your values already set.\n${keys.env}:\n${env.join('\n')}`);
  }
  if (mounts.length > 0) {
    blocks.push(`# Helm replaces lists whole: add any ${keys.mounts} entries your values already set.\n${keys.mounts}:\n${mounts.join('\n')}`);
  }
  return blocks.length > 0 ? `\n\n${blocks.join('\n\n')}` : '';
}

/** The step that stores the destination's login, before the values are written. */
export function logOutputSteps(o: {
  destination: OutputDestination;
  outputHost?: string;
  namespace: string;
  forwarderLabel: string;
  awsRegion?: string;
  /** A second release writes indices named after it. */
  beside?: { releaseName: string };
}): PlanStep[] {
  const ns = o.namespace;
  const prompts = 'Run the command in your own terminal: it asks for each value and keeps it out of terminal history.';
  const orSay = "|| echo 'No Secret was created: a value is empty, the file is missing, or kubectl reported an error.'";
  if (o.destination === 'elasticsearch') {
    const e = elasticsearchEndpoint(o.outputHost);
    if (!e.secured) return [];
    return [
      {
        title: 'Store the Elasticsearch login',
        rationale:
          `${o.forwarderLabel} logs in to \`${e.url}\` with the user, password and certificate authority in the Secret \`${ELASTICSEARCH_SECRET}\`. ` +
          // Filebeat and Logstash load an index template and a lifecycle policy as they start.
          (o.forwarderLabel === 'Filebeat' || o.forwarderLabel === 'Logstash'
            ? 'The user needs the `write`, `create_index` and `manage` privileges on the log indices and the `monitor`, `manage_index_templates` and `manage_ilm` cluster privileges. '
            : 'The user needs the `write`, `create_index`, `auto_configure` and `view_index_metadata` privileges on ' + (o.beside ? `the indices \`${o.beside.releaseName}-*\`` : 'the log indices') + ' and the `monitor` cluster privilege. ') +
          prompts,
        commands: [
          '# The CA file is config/certs/http_ca.crt for the certificate Elasticsearch 8 creates, the CA of your own certificate, or your system\'s CA bundle for a public one.',
          `printf 'User: '; read -r U; printf 'Password: '; read -rs P; printf '\\nFull path of the CA file: '; read -r C; [ -n "$U" ] && [ -n "$P" ] && [ -s "$C" ] && kubectl create secret generic ${ELASTICSEARCH_SECRET} -n ${ns} --from-file=username=<(printf '%s' "$U") --from-file=password=<(printf '%s' "$P") --from-file=ca.crt="$C" ${orSay}; unset U P C`,
        ],
      },
    ];
  }
  if (o.destination === 'datadog') {
    return [
      {
        title: 'Store the Datadog API key',
        rationale:
          `${o.forwarderLabel} reads the Datadog API key from the Secret \`${DATADOG_SECRET}\`, so the key stays out of the values file. ` +
          `Use a key of the organization on \`${datadogEndpoint(o.outputHost).site ?? datadogEndpoint(o.outputHost).url}\`: a key of another Datadog site is refused. ${prompts}`,
        commands: [
          `printf 'Datadog API key: '; read -rs K; echo; [ -n "$K" ] && printf '%s' "$K" | kubectl create secret generic ${DATADOG_SECRET} -n ${ns} --from-file=api-key=/dev/stdin ${orSay}; unset K`,
        ],
      },
    ];
  }
  if (o.destination === 'cloudwatch') {
    return [
      {
        title: 'Give the pods access to CloudWatch Logs',
        rationale:
          `${o.forwarderLabel} needs permission to write to the log group \`${cloudwatchLogGroup(o.outputHost)}\` in CloudWatch Logs. ` +
          `The permissions are \`logs:CreateLogGroup\`, \`logs:CreateLogStream\`, \`logs:PutLogEvents\`, \`logs:DescribeLogGroups\` and \`logs:DescribeLogStreams\` in \`${o.awsRegion ?? DEFAULT_AWS_REGION}\`. ` +
          `Where the nodes or the pods' ServiceAccount already have an IAM role with them, skip this step. Otherwise it stores the access key of an IAM user in the Secret \`${CLOUDWATCH_SECRET}\`. ${prompts}`,
        commands: [
          `printf 'Access key ID: '; read -r I; printf 'Secret access key: '; read -rs K; echo; [ -n "$I" ] && [ -n "$K" ] && kubectl create secret generic ${CLOUDWATCH_SECRET} -n ${ns} --from-file=access-key-id=<(printf '%s' "$I") --from-file=secret-access-key=<(printf '%s' "$K") ${orSay}; unset I K`,
        ],
      },
    ];
  }
  return [];
}

/** The preflight row on what the destination needs from the reader. */
export function logOutputPreflight(destination: OutputDestination, outputHost?: string, awsRegion?: string): PreflightCheck | undefined {
  if (destination === 'elasticsearch') {
    const e = elasticsearchEndpoint(outputHost);
    return {
      name: 'elasticsearch access',
      status: 'unknown',
      detail: e.secured
        ? `\`${e.url}\` needs a user, a password and its CA certificate, as Elasticsearch 8 does by default. The plan stores them in the Secret \`${ELASTICSEARCH_SECRET}\`. For a cluster with no TLS and no login, as Elasticsearch 7 runs by default, give the host as \`http://${e.host}:${e.port}\`.`
        : `\`${e.url}\` is used with no TLS and no login, as Elasticsearch 7 runs by default. Elasticsearch 8 refuses this unless its security is turned off: give the host as \`https://${e.host}:${e.port}\` for it.`,
    };
  }
  if (destination === 'datadog') {
    const d = datadogEndpoint(outputHost);
    return {
      name: 'datadog access',
      status: 'unknown',
      detail: `the plan sends to ${d.site ? `the Datadog site \`${d.site}\`` : `\`${d.url}\``} and needs an API key of that organization, which it stores in the Secret \`${DATADOG_SECRET}\`.`,
    };
  }
  if (destination === 'cloudwatch') {
    return {
      name: 'cloudwatch access',
      status: 'unknown',
      detail: `the pods need write access to the log group \`${cloudwatchLogGroup(outputHost)}\` in \`${awsRegion ?? DEFAULT_AWS_REGION}\`, from an IAM role or from an access key the plan stores in the Secret \`${CLOUDWATCH_SECRET}\`.`,
    };
  }
  return undefined;
}
