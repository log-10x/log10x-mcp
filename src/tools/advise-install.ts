/**
 * log10x_advise_install: the wizard front door.
 *
 * Progressive Q-and-A driver for a k8s install of the Log10x Reporter or
 * Receiver. Each call merges the user's latest answer into a wizard
 * session (held alongside the discovery snapshot) and either:
 *
 *   1. Asks the next missing question (returning markdown that the agent
 *      surfaces to the user), or
 *   2. Once all answers are in, emits a concrete install plan. By default
 *      the plan carries no licence and the engine runs its built-in
 *      Free tier; a signed-in, pasted or demo JWT is wired in
 *      only when the caller asks for one via `license_source`.
 *
 * The five decisions, by dependency order:
 *
 *   Q1. App — "deploy a dedicated DaemonSet forwarder" (Reporter) vs
 *       "plug into existing forwarder" (Receiver). The biggest fork.
 *   Q2. (Receiver only) Which forwarder — auto-uses the snapshot's
 *       detected forwarder when there's exactly one; asks if multiple.
 *   Q3. Backend — where TenXSummary metrics go: the user's own TSDB
 *       (prometheus, datadog, elastic, cloudwatch). Backends whose agent
 *       discovery detected are listed first. The log10x-hosted backend is
 *       for the public demo, not customer installs, so it is never offered
 *       or defaulted; it is accepted only when passed explicitly, and then
 *       needs a user licence (signin / paste) to receive anything.
 *   Q4. (Backend ≠ log10x only) Airgapped — opt-in for CISO-friction
 *       reduction. Skipped silently when backend=log10x (SaaS implies
 *       not-airgapped).
 *   Q5. License — not asked. The default (`license_source: "builtin"`)
 *       puts no licence in the plan: the engine runs its built-in
 *       Free tier (up to 10 nodes, no expiry,
 *       airgapped), so there is nothing to mint, store or mount.
 *       `signin` (user-scoped JWT), `paste` (a JWT the user holds) and
 *       `demo` (1-node, 14-day JWT) stay available as explicit choices,
 *       and each adds a step that creates the licence Secret.
 *
 * State retention is via WizardSession on the snapshot store — the
 * MCP itself is stateless per call, but the snapshot store's 30-min TTL
 * gives the agent a coherent conversation thread.
 *
 * **Credential note.** When asked to (`signin` / `demo`), the wizard mints
 * a LICENSE JWT (not an api_key) for the install plan. The license JWT is
 * the credential the deployed engine pods consume: it goes into the helm
 * chart's `log10xLicenseJwt` value or a mounted Secret. The wizard never touches the user's api_key; the api_key stays
 * with the MCP for user-action calls (queries, env management, etc.).
 * See `../lib/auth-model.ts` for the full split.
 */

import { z } from 'zod';
import {
  getSnapshot,
  getWizardSession,
  isMintedSnapshotId,
  newSnapshotId,
  putSnapshot,
  updateWizardSession,
} from '../lib/discovery/snapshot-store.js';
import { buildReporterPlan } from '../lib/advisor/reporter.js';
import {
  DEFAULT_EXISTING_RELEASE_ROUTE,
  EXISTING_RELEASE_ROUTES,
  decideExistingRelease,
  logsNamespaceProblem,
  type ExistingRelease,
  type ExistingReleaseRoute,
} from '../lib/advisor/existing-release.js';
import { renderPlan } from '../lib/advisor/render.js';
import { buildPlanSummary, type AdvisePlanSummary } from '../lib/advisor/envelope.js';
import type { AdvisePlan, AdviseAction } from '../lib/advisor/types.js';
import { acquireLicenseForWizard, LicenseFetchError, type AcquireLicenseResult } from '../lib/license-api.js';
import '../lib/auth-model.js';
import type {
  DiscoverySnapshot,
  ForwarderKind,
  MetricsBackendKind,
  WizardSession,
  DetectedForwarder,
  DetectedMetricsBackend,
  BackendCredentialConfig,
} from '../lib/discovery/types.js';
import { SNAPSHOT_SCHEMA_VERSION } from '../lib/discovery/types.js';
import {
  type OutputDestination,
  BACKEND_ENV_SPECS,
  defaultSecretNameFor,
} from '../lib/advisor/reporter-forwarders.js';
import { SPLUNK_FIELD_PROFILES, type CriblPlanOptions, type SplunkFieldProfile } from '../lib/advisor/cribl.js';
import { COLLECTOR_SPLUNK_REFUSED_PROFILES, type CollectorSplunkOptions } from '../lib/advisor/collector-splunk.js';
import { splunkHecProfileProblem, type SplunkHecOptions } from '../lib/advisor/splunk-hec-plan.js';
import { SPLUNK_DEPLOYMENTS, SPLUNK_HEC_CERTIFICATES, type SplunkDeployment, type SplunkHecCertificate } from '../lib/advisor/splunk-deployment.js';
import {
  HF_DISK_WARNING,
  HF_OTHER_HOSTS,
  SPLUNK_UF_HOST_OS,
  SPLUNK_UF_PLACEMENTS,
  SPLUNK_UF_ROUTES,
  SPLUNK_UF_HF_DOC_URL,
  SPLUNK_UF_DOC_URL,
  perHostLogPathProblem,
  splunkIndexProblem,
  splunkSourcetypeProblem,
  splunkUfDeploymentProblem,
  splunkUfPlacementUrl,
  splunkUfRecipe,
  type SplunkUfHostOs,
  type SplunkUfPlacement,
} from '../lib/advisor/splunk-uf.js';
import { lambdaOtelExtensionRecipe, azureStreamsRecipe } from '../lib/offload-recipes.js';
import { buildFleetDefaultStep } from '../lib/advisor/fleet-default-step.js';
import { CEILING_MIN_ENGINE, engineReadsCeiling, receiverFleetValues } from '../lib/fleet-default-install.js';
import { lambdaEstateCdkConstruct } from '../lib/cdk-recipes.js';
import type { Environments } from '../lib/environments.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { buildEnvelope, type StructuredOutput, type ActionRole } from '../lib/output-types.js';

// Forwarders the Receiver wizard knows how to install into. All entries
// use the official upstream chart for their forwarder — no forked
// log10x charts are served from the wizard. Seven use the sidecar
// pattern (extraContainers); filebeat uses image swap
// against `elastic/filebeat` (the engine runs as a child of filebeat's
// entrypoint inside the same container — see RECEIVER_FORWARDER_SPECS
// for the per-forwarder integrationMode docstring).
const SUPPORTED_FORWARDERS = [
  'fluentbit',
  'fluentd',
  'filebeat',
  'logstash',
  'otel-collector',
  'vector',
  'cribl-stream',
  'cribl-edge',
] as const;
const SUPPORTED_BACKENDS: MetricsBackendKind[] = [
  'log10x',
  'datadog',
  'elastic',
  'cloudwatch',
  'prometheus',
];

/**
 * The backends the wizard OFFERS: the user's own TSDBs. `log10x` stays in
 * SUPPORTED_BACKENDS so an explicit `backends: ["log10x"]` still validates,
 * but the log10x-hosted TSDB serves the public demo, not customer installs
 * (customer data stays off the hosted backend), so no question lists it and
 * nothing defaults to it.
 */
const OFFERED_BACKENDS: MetricsBackendKind[] = SUPPORTED_BACKENDS.filter((b) => b !== 'log10x');

/** Offered backends with the ones discovery detected first, order otherwise kept. */
function offeredBackendsDetectedFirst(detected: ReadonlySet<string>): MetricsBackendKind[] {
  return [
    ...OFFERED_BACKENDS.filter((b) => detected.has(b)),
    ...OFFERED_BACKENDS.filter((b) => !detected.has(b)),
  ];
}

export const adviseInstallSchema = {
  // Required in substance, optional in the schema on purpose: a first call
  // with `{}` then reaches the handler, which answers with the
  // `missing_snapshot_id` envelope and the discover_env call that fixes it,
  // rather than dying in the Zod parse with a bare validation error.
  snapshot_id: z
    .string()
    .optional()
    .describe(
      'ID returned by `log10x_discover_env`, and the one arg the wizard cannot infer. The snapshot is cached ' +
        'for 30 min. Call `log10x_discover_env` first when there is no snapshot yet.'
    ),
  app: z
    .enum(['reporter', 'receiver'])
    .optional()
    .describe(
      'Which Log10x app to install. **reporter** = a dedicated DaemonSet forwarder (zero-touch, runs alongside your existing forwarder); **receiver** = a sidecar plugged into your existing forwarder (filters/samples/compacts events in-flight). When omitted, the wizard asks the user.'
    ),
  forwarder: z
    .enum([...SUPPORTED_FORWARDERS, 'splunk-uf'])
    .optional()
    .describe(
      'Receiver-only: which detected forwarder kind to sidecar into. Auto-uses the snapshot\'s detected forwarder when there\'s exactly one; the wizard asks when there are multiple. ' +
        '**splunk-uf** is for Linux hosts that run the Splunk Universal Forwarder, outside Kubernetes: it needs no `snapshot_id`, and the wizard asks the placement (see `splunk_uf`).'
    ),
  backends: z
    .array(z.enum(SUPPORTED_BACKENDS as unknown as [string, ...string[]]))
    .optional()
    .describe(
      'Where the engine emits TenXSummary metrics: the user\'s own TSDB(s), one or more of **prometheus**, **datadog**, **elastic**, **cloudwatch**. When omitted, the wizard asks, listing any backend whose agent discovery detected first. **log10x** (the Log10x-hosted TSDB) is for the public demo, not customer installs: it is never suggested, and is accepted only when the user explicitly asks for it. It then needs a user licence (`license_source: "signin"` or `"paste"`); on the default built-in Free tier it receives nothing. `airgapped: true` + `"log10x"` is rejected.'
    ),
  airgapped: z
    .boolean()
    .optional()
    .describe(
      'When true, the Log10x agents send nothing to log10x.com: engine metrics, license re-validation, and update checks all go silent. Use to reduce CISO friction. Conflicts with `"log10x"` in `backends` (the wizard surfaces the conflict). **Demo licenses cannot actually run airgapped**: the engine downgrades to online mode with a warning. The wizard surfaces this softly when both are picked.'
    ),
  backend_credentials: z
    .partialRecord(
      // Key is constrained to the supported backend kinds — typos like
      // `data-dog` or unknown keys are rejected up-front by the Zod
      // parse, so the wizard's unknown-arg detector (which only walks
      // top-level keys) doesn't have to recurse into this record.
      z.enum(SUPPORTED_BACKENDS as unknown as [string, ...string[]]),
      z.object({
        secretName: z.string().describe('Name of the Kubernetes Secret holding sensitive env vars for this backend.'),
        plainValues: z
          .record(z.string(), z.string())
          .optional()
          .describe('Non-sensitive env var overrides keyed by env var name (e.g., `{ DD_SITE: "us5.datadoghq.com" }`).'),
      })
    )
    .optional()
    .describe(
      'Per-backend credential configuration, keyed by backend kind (one of: datadog, elastic, cloudwatch, prometheus; `log10x` needs none, since it authenticates with the licence JWT). Each entry has a `secretName` (the Kubernetes Secret the user creates out-of-band holding sensitive env vars like `DD_API_KEY`; default per backend is `<backend>-credentials`) and optional `plainValues` (overrides for non-sensitive env vars like `DD_SITE`). Example: `{ "datadog": { "secretName": "datadog-secret", "plainValues": { "DD_SITE": "us5.datadoghq.com" } } }`.'
    ),
  // Optional rather than `.default()`: an omitted value keeps whatever the
  // session already chose (so the re-invoke after log10x_signin_start, or
  // the call carrying license_jwt_paste, stays on signin / paste), and only
  // a session that never chose falls to 'builtin'.
  license_source: z
    .enum(['builtin', 'signin', 'demo', 'paste'])
    .optional()
    .describe(
      'How the engine is licensed. **Defaults to `"builtin"`** when omitted: the plan carries no licence and the engine runs its built-in Free tier (up to 10 nodes, no expiry, airgapped). Nothing is minted or stored, and no licence Secret is created. Pass **`"signin"`** when the user wants their own user-scoped licence: the wizard mints it via the user\'s Auth0 session and emits `signin_required` mode (chain through `log10x_signin_start`, then re-invoke) when no session exists. Pass **`"paste"`** with `license_jwt_paste: "<jwt>"` when the user already has a JWT. Pass **`"demo"`** only when the user explicitly asks for the anonymous 1-node, 14-day demo JWT. Every choice other than `builtin` adds a step that creates the licence Secret. Omitting this arg on a later call keeps the earlier choice.'
    ),
  license_jwt_paste: z
    .string()
    .optional()
    .describe('License JWT supplied by the user when `license_source: "paste"` (passing it alone implies `paste`). Minted from `POST /api/v1/license` (signed-in) or `POST /api/v1/license/demo` (anonymous). Maps to the chart\'s license Secret.'),
  namespace: z.string().optional().describe('Target namespace. Default: snapshot.recommendations.suggestedNamespace.'),
  release_name: z
    .string()
    .optional()
    .describe('Helm release name. Default: `my-<app>` (e.g., `my-reporter`), or `tenx-trial` for a second release beside an existing one.'),
  existing_release_route: z
    .enum(EXISTING_RELEASE_ROUTES.map((r) => r.value) as [ExistingReleaseRoute, ...ExistingReleaseRoute[]])
    .optional()
    .describe(
      'Receiver on a cluster where a Fluent Bit or Fluentd Helm release already runs. ' +
        '`beside` (default) installs a second release with the Receiver in a namespace of its own and leaves the existing release as it is. It reads one namespace (`logs_namespace`), whose logs are sent twice until the teardown, once by each release, so the destination stores both copies and bills for both. ' +
        '`in-place` (Fluent Bit) adds the Receiver to the existing release and replaces its inputs, filters and outputs until the removal rolls it back. ' +
        'A release that already runs the Receiver is changed in place unless `beside` is passed.'
    ),
  logs_namespace: z
    .string()
    .refine((ns) => logsNamespaceProblem(ns) === '', 'a Kubernetes namespace name')
    .optional()
    .describe('The namespace whose container logs a second release reads, with `existing_release_route: "beside"`. The wizard asks for it.'),
  // `destination` / `output_host` / `splunk_hec_token` were deliberately
  // removed from the install-wizard schema. The Receiver is a sidecar
  // that processes events in-flight and emits METRICS — `backends` already
  // captures where those metrics go. The user's existing forwarder still
  // controls where the actual events go; we don't replace that. (The
  // generated overlay falls back to a documented placeholder for the
  // event-out config when the chart's `config:` is replaced wholesale —
  // see the per-forwarder renderer in reporter-forwarders.ts.)
  action: z
    .enum(['install', 'verify', 'teardown', 'all'])
    .optional()
    .describe('Plan scope when the wizard is ready to emit. Default: `all`.'),
  log_destination: z
    .enum(['datadog', 'clickhouse', 'elasticsearch', 'splunk'])
    .optional()
    .describe(
      'Where the forwarder ships the log events (not the metrics; `backends` is the metrics). `datadog` adds the step after the POC to a Receiver plan: the fleet default for every service the POC report gives no rule, with the Flex index and its `@routeState:tier_down` filter (or the S3 branch for offload), the always-pass sample, and what an error monitor sees. `clickhouse` installs the Receiver the rows run (log10x_setup_recurring `rows_per_hour`) holds: limits and totals in lines, `tenx_hash` on every record. `elasticsearch` installs the Receiver the hot-tier run (log10x_setup_recurring `hot_tier_gb`) holds: limits in bytes, and `tenx_hash` and `utf8Size` (the size the limits count) on every record it returns. `splunk` installs an OpenTelemetry Collector Receiver (`forwarder: "otel-collector"`) that compacts every event for the Log10x App, with the Collector pipeline that sends template records to `tenx_dml` and compact events to the compact index (values in `splunk`). With `forwarder: "fluentbit"` or `"fluentd"` it installs that forwarder with a Receiver that compacts every event and sends both over HEC (values in `splunk`; the token stays a placeholder in the values). A Cribl Stream or Cribl Edge Receiver sends to Splunk with or without it.'
    ),
  splunk_deployment: z
    .enum(SPLUNK_DEPLOYMENTS.map((d) => d.value) as [SplunkDeployment, ...SplunkDeployment[]])
    .optional()
    .describe(
      'Where Splunk runs, for a Receiver plan that compacts for Splunk. `standalone` (default): one Splunk Enterprise instance, with the commands for Splunk run on its host. ' +
        '`indexer-cluster`: the same steps, with a note on the cluster manager\'s bundle and the app on each tier. ' +
        '`splunk-cloud`: the indexes, the HEC token and the Log10x App are set up in Splunk Web, and the checks in Splunk are read there, from searches (`webSearches` of a check) or on a page of the app (`webPage`). ' +
        'With `"fluentbit"`, `"fluentd"` or `"otel-collector"` it needs `splunk.hec_url`, the HEC address of the stack. ' +
        'With `"splunk-uf"`, the plan holds the index file of the place named, or both files when this is left out. With `splunk-cloud`, the forwarder keeps the credentials it already has for the stack.'
    ),
  splunk: z
    .object({
      hec_url: z
        .string()
        .regex(/^https?:\/\/\S+$/, 'an http(s) URL')
        .optional()
        .describe('The HTTP Event Collector endpoint, such as `https://splunk.example.com:8088/services/collector`. With `splunk_deployment: "splunk-cloud"`, the whole address of the stack, which a trial stack has as `https://<stack>.splunkcloud.com:8088`.'),
      hec_certificate: z
        .enum(SPLUNK_HEC_CERTIFICATES.map((c) => c.value) as [SplunkHecCertificate, ...SplunkHecCertificate[]])
        .optional()
        .describe('Whether the plan checks the certificate of `hec_url`. `verified`, the default, checks it. `unverified` skips the check, and is only for a Splunk Cloud stack that the user says is a trial; an address on port 443, or with no port, is refused.'),
      compact_index: z
        .string()
        .regex(/^[a-z0-9][a-z0-9_-]*$/, 'a Splunk index name')
        .refine((name) => !name.includes('kvstore'), 'Splunk refuses index names that contain kvstore')
        .refine((name) => name !== 'tenx_dml', 'tenx_dml holds the template records')
        .optional()
        .describe('The Splunk index for the compact events, other than `tenx_dml`.'),
      sourcetype: z
        .string()
        .min(1)
        .optional()
        .describe('The sourcetype these events carry in Splunk today, which the Log10x App applies after expanding them. On the Collector, an event with a `com.splunk.sourcetype` attribute keeps that one.'),
      field_profile: z
        .enum(SPLUNK_FIELD_PROFILES)
        .optional()
        .describe('The field profile for the sources: the fields their Splunk add-on reads, kept as indexed fields. `kubernetes-json` reads pod metadata that these plans keep out of the line, so it is refused here.'),
    })
    .optional()
    .describe('Receiver with `forwarder: "otel-collector"`, `"fluentbit"` or `"fluentd"` and `log_destination: "splunk"`: the values the plan fills into the forwarder\'s Splunk HEC output, the Collector\'s processor and the engine arguments. Each one left out stays a placeholder in the plan.'),
  fleet_default: z
    .object({
      action: z
        .enum(['tier_down', 'offload'])
        .optional()
        .describe('Where a statement above the fleet limit goes: `tier_down` (Flex, the default where the account has Flex) or `offload` (S3).'),
      error_floor: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('Share of ERROR and CRITICAL lines above the limit that stay in Standard. Default 0.5 with offload, 0 with tier_down.'),
      cap_bytes_per_window_per_node: z
        .number()
        .positive()
        .optional()
        .describe('The limit in the engine\'s unit, as `log10x_configure_engine` or `log10x_poc_from_local` with `fleet_default` returns it (`fleet_default.cap_bytes_per_window_per_node`). Without it the plan writes no fleet default.'),
      cap_events_per_window_per_node: z
        .number()
        .positive()
        .optional()
        .describe('The same limit in lines per window per node (`fleet_default.cap_events_per_window_per_node` from `log10x_configure_engine`). Written instead of the byte limit when the Receiver counts events (Datadog on engine 1.1.146 or later).'),
    })
    .optional()
    .describe('The fleet default for a Datadog Receiver plan (with `log_destination: "datadog"`). The Receiver values are written only on an engine release that reads `rateReceiverDefaultAction`.'),
  regulator_unit: z
    .enum(['bytes', 'events'])
    .optional()
    .describe('What a Datadog Receiver\'s limits and totals count. `events` (the default on engine 1.1.146 or later, as Datadog bills Standard per event) is written as `rateReceiverUnit events` and recorded in the policy ConfigMap, where the budget run checks it. `bytes` keeps byte limits for log10x_configure_engine plans.'),
  policy_git: z
    .object({
      repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'owner/name').describe('The policy repo on GitHub, owner/name (GH_REPO).'),
      branch: z.string().min(1).optional().describe('The dedicated branch the Receiver pulls and the budget run commits to (GH_BRANCH). Default: log10x-policy.'),
      token_secret: z.string().min(1).optional().describe('The Secret holding GH_TOKEN for the Receiver. Default: log10x-policy-git.'),
    })
    .optional()
    .describe('Receiver: pull the policy files (caps, actions, totals, config-generation) from `log10x/policy/` on a git branch with GH_ENABLED, instead of the policy ConfigMap. For buyers who cannot run the budget run in the cluster: its GitHub Actions run commits to that branch. The plan seeds the four files on the branch before the Receiver starts.'),
  keep_count: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Datadog Receiver: error lines over a limit that still pass, per statement per node per 4-minute window (`rateReceiverKeepCounts`, one entry each for ERROR, CRITICAL and FATAL), on engine 1.1.146 or later. Default 50, released across the window.'),
  service_actions: z
    .record(z.string(), z.enum(['tier_down', 'offload']))
    .optional()
    .describe('Datadog Receiver: where each service\'s lines over its limit go, as the POC report or log10x_configure_engine planned them. Any `offload` keeps half of the error lines over a limit in Standard on engines before 1.1.146 (S3 has no monitors).'),
  cribl: z
    .object({
      compact_index: z
        .string()
        .regex(/^[a-z0-9_][a-z0-9_-]*$/, 'a Splunk index name')
        .optional()
        .describe('The Splunk index for the compact events.'),
      source_filter: z
        .string()
        .min(1)
        .optional()
        .describe("The Cribl filter expression for the sources sent to Log10x, such as `sourcetype=='XmlWinEventLog'`."),
      splunk_destination: z
        .string()
        .regex(/^[A-Za-z0-9_-]+$/, 'a Cribl Destination id')
        .optional()
        .describe('The id of the Worker Group\'s or Fleet\'s Splunk HEC Destination.'),
      field_profile: z
        .enum(SPLUNK_FIELD_PROFILES)
        .optional()
        .describe('The field profile for the chosen sources: the fields their Splunk add-on reads, kept as indexed fields.'),
    })
    .optional()
    .describe('Receiver with `forwarder: "cribl-stream"` or `"cribl-edge"`: the Splunk values the plan fills into the Cribl objects and the engine arguments. Each one left out stays a placeholder in the plan.'),
  splunk_uf: z
    .object({
      placement: z
        .enum(SPLUNK_UF_PLACEMENTS)
        .optional()
        .describe(
          'Where events are made compact. **per-host**: on each host, by the Log10x add-on in the Universal Forwarder, which reads the application\'s log file. ' +
            '**heavy-forwarder**: on the Linux x86_64 heavy forwarder the Universal Forwarders send to, which writes the chosen sourcetype to files for the Log10x add-on; masks, `nullQueue` filters and index routing set for the sourcetype apply first.'
        ),
      route: z
        .enum(SPLUNK_UF_ROUTES)
        .optional()
        .describe(
          'per-host: how the compact events reach the Universal Forwarder. **pipe** (default): the Log10x add-on on a Linux x86_64 host gives them to the forwarder directly, with no Docker. ' +
            '**file-relay**: on another Linux host with Docker, Fluent Bit writes them to a second folder the forwarder monitors.'
        ),
      host_os: z
        .enum(SPLUNK_UF_HOST_OS)
        .optional()
        .describe('The OS of the hosts where events are made compact: the application hosts for per-host, the heavy forwarder\'s host for heavy-forwarder. The wizard writes plans for Linux.'),
      compact_index: z
        .string()
        .regex(/^[a-z0-9_][a-z0-9_-]*$/, 'a Splunk index name')
        .optional()
        .describe('per-host: the Splunk index for the compact events. heavy-forwarder: the index the Universal Forwarders give the chosen sourcetype, which keeps the compact events.'),
      sourcetype: z
        .string()
        .regex(/^[A-Za-z0-9_][A-Za-z0-9_:.-]*$/, 'a Splunk sourcetype')
        .optional()
        .describe('per-host: the sourcetype the events have when sent raw, such as `aws:cloudtrail`. heavy-forwarder: the sourcetype routed to the Log10x add-on, such as `XmlWinEventLog`.'),
      log_path: z
        .string()
        .regex(/^\/[A-Za-z0-9_.\/-]*[A-Za-z0-9_.-]$/, 'an absolute file path')
        .optional()
        .describe('per-host: the application\'s log file, such as `/var/log/app/app.log`.'),
      field_profile: z
        .enum(SPLUNK_FIELD_PROFILES)
        .optional()
        .describe('The field profile of the source: the fields its Splunk add-on reads, kept as indexed fields.'),
      cleanup_minutes: z
        .number()
        .int()
        .min(10)
        .optional()
        .describe('heavy-forwarder: minutes an event file stays before the clean-up job deletes it, once the add-on has read it. Default 60.'),
    })
    .optional()
    .describe('With `forwarder: "splunk-uf"`: the placement, the host OS and the Splunk values the plan fills in. On Linux the wizard asks for the values the placement still needs: the log path, the index and the sourcetype for per-host; the sourcetype and its index for heavy-forwarder. Refused with another forwarder.'),
  k8s_team_label: z
    .string()
    .optional()
    .describe('A pod label key whose value names the owning team (e.g. `team`). Receiver plans write `k8sTeamLabel` with it, on an engine release that reads that option, so the metrics carry `tenx_team`.'),
};

const schemaObj = z.object(adviseInstallSchema);
export type AdviseInstallArgs = z.infer<typeof schemaObj>;

/**
 * Discriminated union over every possible wizard outcome. The agent
 * reads `data.mode` and narrows to the per-mode shape — every field
 * is typed. Mirrors the typed-data pattern used by
 * services / pattern_mitigate / dependency_check / etc.
 *
 * Every variant carries `markdown` so a host that wants the rendered
 * prompt can still read it; agents that want structured info read the
 * mode-specific fields instead.
 */
type WizardData =
  // No snapshot_id supplied at all, which is a different failure from one
  // that expired: nothing has been discovered yet.
  | { mode: 'missing_snapshot_id'; ok: false; markdown: string }
  | { mode: 'missing_snapshot'; ok: false; snapshot_id: string; entry?: 'splunk-uf'; markdown: string }
  | { mode: 'conflicting_args'; ok: false; snapshot_id?: string; conflict: 'reporter' | 'forwarder' | 'host-session'; markdown: string }
  | { mode: 'session_error'; ok: false; snapshot_id: string; markdown: string }
  | { mode: 'cancelled'; ok: false; snapshot_id: string; markdown: string }
  | {
      mode: 'next_question';
      ok: false;
      snapshot_id: string;
      question_id: QuestionId;
      markdown: string;
      /**
       * Structured rendering of the question — variants by input shape.
       * The agent reads this instead of parsing the markdown to know
       * what to ask the user and what shape the answer takes.
       */
      shape: QuestionShape;
    }
  | { mode: 'license_error'; ok: false; snapshot_id: string; error_message: string; markdown: string }
  | { mode: 'signin_required'; ok: false; snapshot_id: string; markdown: string }
  // demo_airgapped_warning is `ok: false`, matching every other halt-
  // and-ask mode (signin_required, next_question, unknown_args,
  // cancelled, missing_snapshot, session_error, license_error). No
  // plan was emitted; the agent must decide between switching to a
  // real license (signin) or dropping airgapped before the wizard
  // resumes. Treating this halt as `ok: true` lets agents that gate
  // on `data.ok` show a plan that doesn't exist.
  | { mode: 'demo_airgapped_warning'; ok: false; snapshot_id: string; is_signed_in: boolean; markdown: string }
  | {
      mode: 'azure_serverless_plan';
      ok: true;
      snapshot_id: string;
      estate: 'azure_serverless';
      function_app_count: number;
      container_app_count: number;
      event_hub_namespace_count: number;
      markdown: string;
    }
  | {
      mode: 'serverless_plan';
      ok: true;
      snapshot_id: string;
      estate: 'serverless';
      function_count: number;
      functions_with_otel_extension: number;
      log_groups_unsubscribed: number;
      markdown: string;
    }
  | {
      mode: 'unknown_args';
      ok: false;
      snapshot_id?: string;
      unknown_keys: string[];
      suggestions: Array<{ unknown: string; did_you_mean: string | null }>;
      valid_keys: string[];
      markdown: string;
    }
  // `ok` on the plan variant comes from AdvisePlanSummary (blockers.length === 0).
  // A "plan" return is always a successful wizard run — even when the plan
  // itself has blockers, the wizard's job (turning answers into a typed
  // plan) succeeded. Agents read summary.blockers for plan-level issues.
  | ({ mode: 'plan'; markdown: string } & AdvisePlanSummary)
  | ({
      mode: 'splunk_uf_plan';
      placement: SplunkUfPlacement;
      host_os?: SplunkUfHostOs;
      markdown: string;
    } & AdvisePlanSummary);

type WizardMode = WizardData['mode'];

const TOOL_NAME = 'log10x_advise_install';

/**
 * Per-question metadata. Each entry pairs a `QuestionId` with the
 * one-line headline that lands cold for the agent + the schema field
 * the agent fills in to answer it. The wizard surfaces these on the
 * `next_question` mode so the agent doesn't have to regex-grep the
 * markdown for the next valid arg.
 */
const QUESTION_META: Record<QuestionId, { headline: string; answer_field: string }> = {
  'app': {
    headline: 'Wizard Q1: pick the install path, `reporter` (parallel DaemonSet, zero-touch) or `receiver` (sidecar in your forwarder).',
    answer_field: 'app',
  },
  'forwarder': {
    headline: 'Wizard Q2: multiple supported forwarders detected, pick which one the Receiver should sidecar into.',
    answer_field: 'forwarder',
  },
  'no-forwarder': {
    headline: 'Wizard Q2 blocked: no supported forwarder detected in the cluster. Switch to `app: "reporter"` or install a forwarder first.',
    answer_field: 'app',
  },
  'backends': {
    headline: 'Wizard Q3: pick one or more metrics backends (TSDBs), where the engine publishes event statistics and Log10x enrichments.',
    answer_field: 'backends',
  },
  'airgapped-log10x-conflict': {
    headline: 'Wizard conflict: `airgapped: true` + `"log10x"` in backends is impossible, drop one.',
    answer_field: 'backends',
  },
  'backend-credentials': {
    headline: 'Wizard Q4: each non-`log10x` backend needs a Kubernetes Secret name + plain-value overrides, the engine reads credentials from there at runtime.',
    answer_field: 'backend_credentials',
  },
  'airgapped': {
    headline: 'Wizard Q5: run the engine fully airgapped (zero outbound calls to log10x.com)?',
    answer_field: 'airgapped',
  },
  // 'license-source' is intentionally absent. The wizard does not elicit
  // the license source: 'builtin' (the engine's built-in Free
  // tier) is the implicit default. Signin, paste and demo remain
  // accessible via the explicit `license_source` arg but never as a
  // wizard-rendered question.
  'license-paste': {
    headline: 'Wizard Q6: paste the license JWT you already have.',
    answer_field: 'license_jwt_paste',
  },
  'logs-namespace': {
    headline: 'A Helm release of this forwarder already runs, so the plan installs a second one beside it: which namespace\'s logs does the second release read?',
    answer_field: 'logs_namespace',
  },
  'splunk-uf-placement': {
    headline: 'Splunk Universal Forwarder, Q1: make events compact on each host (`per-host`) or on the heavy forwarder (`heavy-forwarder`)?',
    answer_field: 'splunk_uf.placement',
  },
  'splunk-uf-host-os': {
    headline: 'Splunk Universal Forwarder, Q2: do the hosts where events are made compact run Linux or Windows?',
    answer_field: 'splunk_uf.host_os',
  },
  'splunk-uf-log-path': {
    headline: 'Splunk Universal Forwarder, Q3: the absolute path of the application\'s log file on each host.',
    answer_field: 'splunk_uf.log_path',
  },
  'splunk-uf-compact-index': {
    headline: 'Splunk Universal Forwarder, Q4: the Splunk index for the compact events.',
    answer_field: 'splunk_uf.compact_index',
  },
  'splunk-uf-sourcetype': {
    headline: 'Splunk Universal Forwarder, Q5: the sourcetype the log\'s events have when sent raw.',
    answer_field: 'splunk_uf.sourcetype',
  },
  'splunk-uf-hf-sourcetype': {
    headline: 'Splunk Universal Forwarder, Q3: the sourcetype the heavy forwarder routes to the Log10x add-on.',
    answer_field: 'splunk_uf.sourcetype',
  },
  'splunk-uf-hf-index': {
    headline: 'Splunk Universal Forwarder, Q4: the index the Universal Forwarders give that sourcetype.',
    answer_field: 'splunk_uf.compact_index',
  },
};

/** Tool args that set one answer field, nesting a dotted name such as `splunk_uf.placement`. */
function answerArgs(snapshotId: string, field: string, value: unknown): Record<string, unknown> {
  const dot = field.indexOf('.');
  if (dot < 0) return { snapshot_id: snapshotId, [field]: value };
  return { snapshot_id: snapshotId, [field.slice(0, dot)]: { [field.slice(dot + 1)]: value } };
}

/**
 * Canonical arg names the wizard accepts. Derived from the schema
 * itself so a new field added to `adviseInstallSchema` is automatically
 * accepted by the unknown-key check.
 *
 * `api_key` and `environment` aren't in the wizard's schema but are
 * routinely injected by MCP hosts (auth credentials, multi-env
 * selectors). Blocking them would break the install flow on those
 * hosts, so they're whitelisted here.
 */
const KNOWN_ARG_NAMES: ReadonlySet<string> = new Set([
  ...Object.keys(adviseInstallSchema),
  'api_key',
  'environment',
]);

/**
 * Common LLM hallucinations → canonical arg. Lexical distance (Levenshtein)
 * misses these because they're semantically near but characterwise far
 * (`targets` vs `backends` is edit-distance 7). Hand-curated from observed
 * agent behavior across model families. Add new entries when an eval run
 * surfaces a new wrong word.
 */
const ARG_SYNONYMS: ReadonlyMap<string, string> = new Map([
  // backends — TSDB destinations for engine metrics
  ['targets', 'backends'],
  ['target', 'backends'],
  ['destinations', 'backends'],
  ['destination', 'backends'],
  ['outputs', 'backends'],
  ['output', 'backends'],
  ['sinks', 'backends'],
  ['sink', 'backends'],
  ['tsdbs', 'backends'],
  ['tsdb', 'backends'],
  ['metrics_backends', 'backends'],
  ['metric_backends', 'backends'],
  // app — install variant (reporter vs receiver)
  ['mode', 'app'],
  ['kind', 'app'],
  ['variant', 'app'],
  ['install_type', 'app'],
  ['type', 'app'],
  // license — JWT / source
  ['license', 'license_jwt_paste'],
  ['license_jwt', 'license_jwt_paste'],
  ['jwt', 'license_jwt_paste'],
  ['license_mode', 'license_source'],
  // misc
  ['ns', 'namespace'],
  ['release', 'release_name'],
  ['name', 'release_name'],
  ['airgap', 'airgapped'],
  ['offline', 'airgapped'],
  ['snapshot', 'snapshot_id'],
  ['snapshotId', 'snapshot_id'],
]);

/**
 * Levenshtein edit distance — used to suggest the closest known arg
 * when an agent passes an unknown one. Tiny implementation; the inputs
 * are short identifier strings so O(n*m) is fine.
 */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

/**
 * Find the closest known arg name to an unknown one. Returns null if
 * nothing is close enough to be a confident suggestion. The threshold
 * scales with the unknown's length so short typos still match but
 * unrelated words don't.
 */
function findClosestKnownArg(unknown: string): string | null {
  // 1. Hand-curated semantic synonyms first — catches the cases where the
  //    wrong word is semantically close but lexically far ('targets' vs
  //    'backends'). Case-insensitive.
  const synonym = ARG_SYNONYMS.get(unknown.toLowerCase());
  if (synonym) return synonym;
  // 2. Levenshtein fall-through for actual typos ('snapshot_di' → 'snapshot_id').
  let best: { key: string; dist: number } | null = null;
  const lower = unknown.toLowerCase();
  for (const known of KNOWN_ARG_NAMES) {
    const d = levenshtein(lower, known.toLowerCase());
    if (!best || d < best.dist) best = { key: known, dist: d };
  }
  if (!best) return null;
  const threshold = Math.max(2, Math.floor(unknown.length / 2));
  return best.dist <= threshold ? best.key : null;
}

/**
 * Build a wizard StructuredOutput. The mode determines the headline,
 * `actions[]` (next-tool hints the agent reads to route), and `warnings[]`
 * (plan-level issues surfaced out-of-band so the agent doesn't have to
 * parse markdown). Same shape every wizard call.
 */
function wizardReturn(data: WizardData): StructuredOutput {
  const { headline, actions, warnings } = wizardEnvelopeMeta(data);
  const human_summary = buildWizardHumanSummary(data, headline);
  return buildEnvelope({
    tool: TOOL_NAME,
    view: 'summary',
    summary: { headline },
    data: { ...data, human_summary },
    actions,
    warnings,
  });
}

// Three sentences max, plain prose. The wizard has many modes; one
// distilled paragraph per mode that the agent can quote cold. The
// `markdown` field of each WizardData variant remains the verbatim
// renderer output; human_summary is the structured-data sibling.
function buildWizardHumanSummary(data: WizardData, headline: string): string {
  switch (data.mode) {
    case 'plan': {
      const fwd = data.forwarder ? ` on ${data.forwarder}` : '';
      if (data.blockers.length > 0) {
        return `Install wizard produced a ${data.app} ${data.action} plan${fwd} for release "${data.release_name}" in namespace "${data.namespace}". The plan is blocked by ${data.blockers.length} item${data.blockers.length !== 1 ? 's' : ''}: ${data.blockers.slice(0, 3).join('; ')}. Resolve the blockers before applying.`;
      }
      return `Install wizard produced a ${data.app} ${data.action} plan${fwd} for release "${data.release_name}" in namespace "${data.namespace}". ${data.install_step_count} install step${data.install_step_count !== 1 ? 's' : ''} across ${data.install_file_count} file${data.install_file_count !== 1 ? 's' : ''}, ${data.verify_probe_count} verify probe${data.verify_probe_count !== 1 ? 's' : ''}. Preflight: ${data.preflight_summary.ok} ok, ${data.preflight_summary.warn} warn, ${data.preflight_summary.fail} fail.`;
    }
    case 'splunk_uf_plan':
      if (data.blockers.length > 0) {
        return `Install wizard wrote no files for Splunk Universal Forwarder hosts (${[data.placement, data.host_os].filter(Boolean).join(', ')}): ${data.blockers[0]}`;
      }
      return `Install wizard produced the Receiver's ${actionLabel(data.action)} plan for ${data.hosts ?? 'Splunk Universal Forwarder hosts'} (${data.placement}): ${counted(data.install_step_count, 'install step')} across ${counted(data.install_file_count, 'file')}, ${counted(data.verify_probe_count, 'verify probe')}, ${counted(data.teardown_step_count, 'teardown step')}.`;
    case 'next_question':
      return `Install wizard needs an answer to question "${data.question_id}" before it can emit a plan. Re-invoke log10x_advise_install with the answer in tool args and the same snapshot_id. Answers already given are remembered.`;
    case 'missing_snapshot_id':
      return `Install wizard needs a snapshot_id and none was supplied. Run log10x_discover_env (no args) to mint one, then re-invoke log10x_advise_install with it. The wizard asks for app, forwarder and backends one question at a time from there.`;
    case 'missing_snapshot':
      if (data.entry === 'splunk-uf') {
        return `Install wizard refused: session ${data.snapshot_id} is missing or expired (sessions live 30 minutes). Start again with forwarder splunk-uf and no snapshot_id, and give the answers again.`;
      }
      return `Install wizard refused: snapshot ${data.snapshot_id} is missing or expired (snapshots live 30 minutes). Run log10x_discover_env again and re-invoke with the new snapshot_id.`;
    case 'conflicting_args':
      return data.conflict === 'reporter'
        ? 'Install wizard refused: the Reporter runs in Kubernetes, and the Splunk Universal Forwarder entry installs the Receiver. Drop one of the two and re-invoke.'
        : data.conflict === 'forwarder'
          ? 'Install wizard refused: splunk_uf goes with forwarder splunk-uf, and the call names another forwarder. Drop one of the two and re-invoke.'
          : `Install wizard refused: session ${data.snapshot_id} carries Splunk Universal Forwarder hosts and no cluster. For a Kubernetes forwarder, run log10x_discover_env and re-invoke with its snapshot_id.`;
    case 'session_error':
      return `Install wizard could not initialize the session for snapshot ${data.snapshot_id}. Re-run log10x_discover_env and retry.`;
    case 'cancelled':
      return `Install wizard was cancelled before the user finished answering. Re-invoke with the same snapshot_id to pick up where you left off; prior answers are remembered.`;
    case 'license_error':
      return `Install wizard could not acquire a license JWT: ${data.error_message.slice(0, 200)}. Sign in via log10x_signin_start, paste a JWT via license_source=paste, or retry: the gateway may be transiently unavailable.`;
    case 'signin_required':
      return `Install wizard requires a signed-in Log10x license before it can emit a non-demo plan. Run the device flow via log10x_signin_start, then re-invoke with the same snapshot_id.`;
    case 'demo_airgapped_warning':
      return `Install wizard refused to emit an airgapped plan against a demo license: the engine downgrades to online mode silently in this combination. ${data.is_signed_in ? 'Switch to a user-scoped license' : 'Sign in via log10x_signin_start'} or drop the airgapped flag before re-invoking.`;
    case 'serverless_plan':
      return `The snapshot shows a serverless estate (${data.function_count} Lambda functions, ${data.functions_with_otel_extension} with an OTel collector extension), so the wizard emitted the OTel-extension pairing plan instead of a Kubernetes helm plan. The plan covers the collector config splice, the engine's extension environment, and the CDK declarations; the tenx-receive layer is published publicly per region for x86_64 and arm64.`;
    case 'azure_serverless_plan':
      return `The snapshot shows an Azure serverless estate (${data.function_app_count} Function Apps), which offers the engine no process slot. The wizard emitted the certified stream-topology plan: diagnostic settings into an Event Hub, one central engine consuming it behind a collector, routeState routing at the return. Azure Monitor tier_down remains the shipped destination-side lever.`;
    case 'unknown_args': {
      const list = data.unknown_keys.slice(0, 3).join(', ');
      return `Install wizard received unknown arg${data.unknown_keys.length === 1 ? '' : 's'}: ${list}. Re-invoke with the canonical names (see data.valid_keys for the full list).`;
    }
    default:
      return headline;
  }
}

/**
 * Per-mode crafted headline + next-tool actions + warnings. Headlines
 * are sentences the agent can quote cold to a user; actions[] tells the
 * agent what to call next with what args; warnings[] surface non-fatal
 * issues at the envelope level (plan blockers, demo-license caveats).
 */
/**
 * The serverless-estate plan: collector splice + engine extension environment
 * + CDK declarations, built from the discovery facts. Replaces the k8s wizard
 * entirely on this estate shape — there is no helm target to wizard toward.
 */
function serverlessPlanReturn(snapshot: DiscoverySnapshot): StructuredOutput {
  const rec = snapshot.recommendations;
  const sv = rec.serverless ?? {
    functionCount: 0,
    functionsWithOtelExtension: 0,
    logGroupsSubscribed: 0,
    logGroupsUnsubscribed: 0,
  };
  const region = snapshot.aws.region ?? '<region>';
  const recipe = lambdaOtelExtensionRecipe({
    region,
    bucket: rec.retrieverS3Bucket,
  });
  const cdk = lambdaEstateCdkConstruct({ region });

  const lines: string[] = [];
  lines.push('# Install plan: serverless estate (Lambda + OTel collector extension)');
  lines.push('');
  lines.push(
    `Discovery found **${sv.functionCount} Lambda function${sv.functionCount === 1 ? '' : 's'}** and no reachable ` +
      `Kubernetes cluster. ${sv.functionsWithOtelExtension} function${sv.functionsWithOtelExtension === 1 ? '' : 's'} ` +
      `already run an OTel collector extension: that collector is the forwarder the engine pairs with, over ` +
      `loopback inside each execution environment. ` +
      (sv.logGroupsUnsubscribed > 0
        ? `${sv.logGroupsUnsubscribed} probed log group${sv.logGroupsUnsubscribed === 1 ? '' : 's'} have no subscription filter: the CloudWatch remainder below covers them.`
        : `Probed log groups all carry subscription filters.`)
  );
  lines.push('');
  lines.push('## 1. Collector config splice (merge into the existing extension config)');
  lines.push('');
  lines.push('```yaml');
  lines.push(recipe.collector.body);
  lines.push('```');
  lines.push('');
  lines.push(`_${recipe.collector.placementNote}_`);
  lines.push('');
  lines.push('## 2. Engine environment (extension-side)');
  lines.push('');
  lines.push('```');
  lines.push(recipe.engine.body);
  lines.push('```');
  lines.push('');
  lines.push('## 3. Execution-environment declaration');
  lines.push('');
  lines.push('```');
  lines.push(recipe.executionEnvironment.body);
  lines.push('```');
  lines.push('');
  lines.push('## 4. CDK (customer-owned repo)');
  lines.push('');
  lines.push('```typescript');
  lines.push(cdk.body);
  lines.push('```');
  lines.push('');
  lines.push(`_${cdk.note}_`);
  lines.push('');
  lines.push('## 5. Recurring loop (optional, AWS-native)');
  lines.push('');
  lines.push(
    '`log10x_setup_recurring` with `scheduler: "eventbridge"` emits an EventBridge Scheduler + ' +
      'CodeBuild tick that recomputes per-pattern sample and drop rows for the severities its ' +
      'policy.yaml sets to sample or drop and writes them to an S3 config plane: no cluster and ' +
      'no GitHub. Functions poll the mute file through ' +
      '`TENX_RECEIVE_MUTE_S3_URI` (engine 1.1.66+) and converge within the refresh window ' +
      '(default 5 minutes), no redeploy.'
  );
  lines.push('');
  lines.push('## Prerequisites and open items');
  lines.push('');
  for (const pre of [
    ...recipe.collector.prerequisites,
    ...recipe.engine.prerequisites,
    ...recipe.executionEnvironment.prerequisites,
    ...cdk.prerequisites,
  ]) {
    lines.push(`- ${pre}`);
  }
  lines.push('');
  lines.push(
    '_The Coralogix destination side (TCO policy on `$d.routeState`) is unchanged from the proven path: ' +
      'Terraform via `coralogixMonitoringRecipe`, or the `CoralogixTcoPolicies` construct above._'
  );

  return wizardReturn({
    mode: 'serverless_plan',
    ok: true,
    snapshot_id: snapshot.snapshotId,
    estate: 'serverless',
    function_count: sv.functionCount,
    functions_with_otel_extension: sv.functionsWithOtelExtension,
    log_groups_unsubscribed: sv.logGroupsUnsubscribed,
    markdown: lines.join('\n'),
  });
}


/**
 * The Azure-serverless plan: Function Apps have no process slot, so the
 * estate gets the certified stream topology — diagnostic settings into an
 * Event Hub, one central engine consuming it behind a collector. The
 * destination-side lever (Azure Monitor tier_down) ships regardless.
 */
function azureServerlessPlanReturn(snapshot: DiscoverySnapshot): StructuredOutput {
  const az = snapshot.recommendations.azureServerless ?? {
    functionAppCount: 0,
    containerAppCount: 0,
    eventHubNamespaceCount: 0,
  };
  const recipe = azureStreamsRecipe({
    eventHubNamespace: snapshot.azure?.eventHubNamespaces?.[0],
  });

  const lines: string[] = [];
  lines.push('# Install plan: Azure serverless estate (stream topology)');
  lines.push('');
  lines.push(
    `Discovery found **${az.functionAppCount} Function App${az.functionAppCount === 1 ? '' : 's'}**` +
      (az.containerAppCount > 0 ? `, ${az.containerAppCount} Container App${az.containerAppCount === 1 ? '' : 's'},` : '') +
      ` and no reachable Kubernetes cluster or Lambda estate. Function Apps give the engine ` +
      `no process slot, so regulation moves off the platform: logs stream to an Event Hub and ` +
      `one central engine consumes it. The pipeline past the hub is the same loopback pairing ` +
      `every other topology uses.` +
      (az.eventHubNamespaceCount > 0
        ? ` ${az.eventHubNamespaceCount} Event Hub namespace${az.eventHubNamespaceCount === 1 ? ' is' : 's are'} already present.`
        : '')
  );
  lines.push('');
  lines.push('## 1. Stream the platform logs to a hub');
  lines.push('');
  lines.push('```');
  lines.push(recipe.hub.body);
  lines.push('```');
  lines.push('');
  lines.push(`_${recipe.hub.placementNote}_`);
  lines.push('');
  lines.push('## 2. Collector consumes the hub, pairs with the engine');
  lines.push('');
  lines.push('```yaml');
  lines.push(recipe.collector.body);
  lines.push('```');
  lines.push('');
  lines.push(`_${recipe.collector.placementNote}_`);
  lines.push('');
  lines.push('## 3. Engine beside the collector');
  lines.push('');
  lines.push('```');
  lines.push(recipe.engine.body);
  lines.push('```');
  lines.push('');
  lines.push(`_${recipe.engine.placementNote}_`);
  lines.push('');
  lines.push('## 4. Auto-tune: a policy repo closes the loop');
  lines.push('');
  lines.push('```');
  lines.push(recipe.autotune.body);
  lines.push('```');
  lines.push('');
  lines.push(`_${recipe.autotune.placementNote}_`);
  lines.push('');
  lines.push('## Prerequisites and open items');
  lines.push('');
  for (const pre of [
    ...recipe.hub.prerequisites,
    ...recipe.collector.prerequisites,
    ...recipe.engine.prerequisites,
    ...recipe.autotune.prerequisites,
  ]) {
    lines.push(`- ${pre}`);
  }
  lines.push('');
  lines.push(
    '_Azure Monitor as the destination keeps its shipped tier_down lever (Basic/Auxiliary ' +
      'tables) independent of this topology. Reference: doc.log10x.com/install/streams/._'
  );

  return wizardReturn({
    mode: 'azure_serverless_plan',
    ok: true,
    snapshot_id: snapshot.snapshotId,
    estate: 'azure_serverless',
    function_app_count: az.functionAppCount,
    container_app_count: az.containerAppCount,
    event_hub_namespace_count: az.eventHubNamespaceCount,
    markdown: lines.join('\n'),
  });
}

/** The id prefix of a session the wizard mints for Universal Forwarder hosts. */
const HOST_SESSION_PREFIX = 'disc-uf-';

/** `all` as the plan's three parts, every other action as itself. */
function actionLabel(action: AdviseAction): string {
  return action === 'all' ? 'install, verify and teardown' : action;
}

function counted(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/** An empty snapshot that carries the wizard session of a host estate no probe reads. */
function hostEstateSnapshot(): DiscoverySnapshot {
  const now = new Date().toISOString();
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    snapshotId: newSnapshotId().replace(/^disc-/, HOST_SESSION_PREFIX),
    startedAt: now,
    finishedAt: now,
    kubectl: {
      available: false,
      error: 'not probed: Splunk Universal Forwarder hosts',
      namespaces: [],
      probedNamespaces: [],
      forwarders: [],
      helmReleases: [],
      log10xApps: [],
      storageClasses: [],
      ingressClasses: [],
      serviceAccountIrsa: [],
      backendAgents: [],
    },
    aws: { available: false, error: 'not probed', s3Buckets: [], sqsQueues: [], cwLogGroups: [] },
    recommendations: { suggestedNamespace: 'default', alreadyInstalled: {}, estateShape: 'unknown' },
    probeLog: [],
  };
}

/**
 * The Splunk Universal Forwarder path: the placement, then the host OS, then on
 * Linux the values the placement needs and the host-side plan of the docs
 * recipe; on Windows the docs link of the placement.
 */
function splunkUfWizard(args: AdviseInstallArgs, snapshotId: string): StructuredOutput {
  if (args.app === 'reporter') {
    return wizardReturn({
      mode: 'conflicting_args',
      ok: false,
      snapshot_id: snapshotId,
      conflict: 'reporter',
      markdown: [
        '# Install wizard: the Reporter and the Splunk Universal Forwarder',
        '',
        'The Reporter runs as a DaemonSet in Kubernetes. `forwarder: "splunk-uf"` installs the Receiver on hosts that run the Universal Forwarder.',
        '',
        '- For the Universal Forwarder hosts, re-invoke without `app`, or with `app: "receiver"`.',
        '- For the Reporter in a cluster, run `log10x_discover_env` and re-invoke with its `snapshot_id` and `app: "reporter"`, without `forwarder`.',
      ].join('\n'),
    });
  }
  const session = getWizardSession(snapshotId)?.splunkUf ?? {};
  const a = args.splunk_uf ?? {};
  // The host OS and the values mean different things in each placement, so a new placement starts from the placement alone.
  const prior = a.placement && session.placement && a.placement !== session.placement ? {} : session;
  const problems: Record<SplunkUfValue['key'], string | undefined> = {
    logPath: a.log_path !== undefined ? perHostLogPathProblem(a.log_path) : undefined,
    compactIndex: a.compact_index !== undefined ? splunkIndexProblem(a.compact_index) : undefined,
    sourcetype: a.sourcetype !== undefined ? splunkSourcetypeProblem(a.sourcetype) : undefined,
  };
  const given = {
    placement: a.placement,
    route: a.route,
    hostOs: a.host_os,
    compactIndex: a.compact_index,
    sourcetype: a.sourcetype,
    logPath: a.log_path,
    fieldProfile: a.field_profile,
    cleanupMinutes: a.cleanup_minutes,
  };
  const uf: NonNullable<WizardSession['splunkUf']> = { ...prior };
  for (const [k, v] of Object.entries(given)) if (v !== undefined) (uf as Record<string, unknown>)[k] = v;
  for (const k of ['logPath', 'compactIndex', 'sourcetype'] as const) if (problems[k]) delete uf[k];
  const deployment = args.splunk_deployment ?? getWizardSession(snapshotId)?.splunkDeployment;
  updateWizardSession(snapshotId, { splunkUf: uf, splunkDeployment: deployment });
  const values = uf.placement === 'heavy-forwarder' ? HEAVY_FORWARDER_VALUES : PER_HOST_VALUES;
  const refused = values.find((v) => problems[v.key]);
  if (refused) return splunkUfValueQuestion(snapshotId, refused, problems[refused.key]);

  if (!uf.placement) {
    return wizardReturn({
      mode: 'next_question',
      ok: false,
      snapshot_id: snapshotId,
      question_id: 'splunk-uf-placement',
      markdown: [
        '# Install wizard: Splunk Universal Forwarder hosts',
        '',
        'Events are made compact in one of two places:',
        '',
        '- **per-host**: on each host, in its Universal Forwarder. On Linux x86_64 the Log10x add-on reads the application\'s log file ' +
          'and gives compact events to the forwarder, which sends them. ' +
          'Another Linux host takes `route: "file-relay"`, where containers write the compact events to a second folder the forwarder monitors.',
        '- **heavy-forwarder**: on the Linux x86_64 heavy forwarder the Universal Forwarders send to. ' +
          'It writes the chosen sourcetype to files, and the Log10x add-on reads them and gives compact events back. ' +
          'Masks, `nullQueue` filters and index routing set for the sourcetype apply first. ' +
          HF_DISK_WARNING,
        '',
        `Docs: ${SPLUNK_UF_DOC_URL}`,
        '',
        `Re-invoke \`log10x_advise_install\` with \`snapshot_id: "${snapshotId}"\` and \`splunk_uf: { placement: "per-host" }\` or \`splunk_uf: { placement: "heavy-forwarder" }\`.`,
      ].join('\n'),
      shape: {
        type: 'single-choice',
        answer_field: 'splunk_uf.placement',
        choices: [
          {
            value: 'per-host',
            label: 'On each host, in the Universal Forwarder',
            details: 'Each Linux x86_64 host takes the Log10x add-on, which needs no Docker. The heavy forwarder\'s index-time rules do not apply to compact events.',
          },
          {
            value: 'heavy-forwarder',
            label: 'On the heavy forwarder',
            details: 'A heavy forwarder on Linux x86_64 takes the Log10x add-on, which needs no Docker. The Universal Forwarders stay as they are.',
          },
        ],
      },
    });
  }
  const refusedDeployment = deployment && splunkUfDeploymentProblem(uf.placement, deployment);
  if (!uf.hostOs && !refusedDeployment) {
    const where = uf.placement === 'per-host' ? 'the application hosts' : 'the heavy forwarder\'s host';
    return wizardReturn({
      mode: 'next_question',
      ok: false,
      snapshot_id: snapshotId,
      question_id: 'splunk-uf-host-os',
      markdown: [
        '# Install wizard: the host OS',
        '',
        `Events are made compact on ${where}. Which OS do they run?`,
        '',
        `Re-invoke \`log10x_advise_install\` with \`snapshot_id: "${snapshotId}"\` and \`splunk_uf: { host_os: "linux" }\` or \`splunk_uf: { host_os: "windows" }\`.`,
      ].join('\n'),
      shape: {
        type: 'single-choice',
        answer_field: 'splunk_uf.host_os',
        choices: [
          { value: 'linux', label: 'Linux', recommended: true, details: 'The wizard writes the files and commands for the Log10x add-on on Linux x86_64.' },
          { value: 'windows', label: 'Windows', details: uf.placement === 'per-host' ? 'The wizard links the docs page for Windows hosts and writes no files.' : 'The Log10x add-on does not run on Windows, so the wizard writes no files.' },
        ],
      },
    });
  }

  const missing = values.find((v) => !uf[v.key]);
  if (uf.hostOs === 'linux' && missing && !refusedDeployment) {
    return splunkUfValueQuestion(snapshotId, missing);
  }

  const placement = uf.placement;
  const url = splunkUfPlacementUrl(placement);
  const parts =
    uf.hostOs === 'linux' && !refusedDeployment
      ? splunkUfRecipe({
          placement,
          splunkDeployment: deployment,
          route: uf.route,
          compactIndex: uf.compactIndex,
          sourcetype: uf.sourcetype,
          logPath: uf.logPath,
          fieldProfile: uf.fieldProfile as SplunkFieldProfile | undefined,
          cleanupMinutes: uf.cleanupMinutes,
        })
      : undefined;
  const blockers: string[] = [];
  if (refusedDeployment) blockers.push(refusedDeployment);
  else if (!parts) {
    blockers.push(
      placement === 'per-host'
        ? `The Log10x add-on runs on Linux only, so events of Windows hosts are made compact on a Linux x86_64 heavy forwarder that receives them: use the placement \`heavy-forwarder\`. The docs page has the same route: ${SPLUNK_UF_HF_DOC_URL} ${HF_DISK_WARNING}`
        : `${HF_OTHER_HOSTS} Docs: ${url}`
    );
  }
  const plan: AdvisePlan = {
    app: 'receiver',
    snapshotId,
    forwarder: 'splunk-uf',
    releaseName: '',
    namespace: '',
    hosts: parts?.hosts ?? (placement === 'per-host' ? 'hosts that run the Splunk Universal Forwarder' : 'the host of a heavy forwarder'),
    licenseKind: 'builtin',
    preflight: [],
    install: parts?.install ?? [],
    verify: parts?.verify ?? [],
    teardown: parts?.teardown ?? [],
    notes: parts?.notes ?? [],
    blockers,
  };
  const action: AdviseAction = args.action ?? 'all';
  const title = `# Install plan: ${placement === 'per-host' ? 'Compact events on each Universal Forwarder host' : 'Compact events on a heavy forwarder'}`;
  const markdown = parts ? renderPlan(plan, action, title) : [title, '', blockers.join('\n')].join('\n');
  return wizardReturn({
    ...buildPlanSummary(plan, action),
    mode: 'splunk_uf_plan',
    placement,
    host_os: uf.hostOs,
    markdown,
  });
}

interface SplunkUfValue {
  key: 'logPath' | 'compactIndex' | 'sourcetype';
  id: QuestionId;
  field: string;
  heading: string;
  text: string;
  example: string;
}

const PER_HOST_VALUES: SplunkUfValue[] = [
  {
    key: 'logPath',
    id: 'splunk-uf-log-path',
    field: 'log_path',
    heading: 'the log file',
    text: 'Which log file do the hosts write? Give its absolute path. The forwarder stops sending it raw and sends its compact events instead.',
    example: '/var/log/shop/shop.log',
  },
  {
    key: 'compactIndex',
    id: 'splunk-uf-compact-index',
    field: 'compact_index',
    heading: 'the compact index',
    text: 'Which Splunk index keeps the compact events? The plan creates it on the indexers; leave it out of the file there when it exists.',
    example: 'shop_compact',
  },
  {
    key: 'sourcetype',
    id: 'splunk-uf-sourcetype',
    field: 'sourcetype',
    heading: 'the original sourcetype',
    text: 'Which sourcetype do the log\'s events have when the forwarder sends them raw? The Log10x App applies its field extractions after expansion.',
    example: 'aws:cloudtrail',
  },
];

const HEAVY_FORWARDER_VALUES: SplunkUfValue[] = [
  {
    key: 'sourcetype',
    id: 'splunk-uf-hf-sourcetype',
    field: 'sourcetype',
    heading: 'the sourcetype to route',
    text: 'Which sourcetype does the heavy forwarder route to the Log10x add-on? Where an add-on on the heavy forwarder renames it, give the name from before the change.',
    example: 'XmlWinEventLog',
  },
  {
    key: 'compactIndex',
    id: 'splunk-uf-hf-index',
    field: 'compact_index',
    heading: 'the index of the sourcetype',
    text: 'Which index do the Universal Forwarders give that sourcetype? The route takes the events of that index, and the compact events stay in it.',
    example: 'wineventlog',
  },
];

/** A value the placement's plan needs, asked as a question, with the reason the value given was refused. */
function splunkUfValueQuestion(snapshotId: string, q: SplunkUfValue, problem?: string): StructuredOutput {
  return wizardReturn({
    mode: 'next_question',
    ok: false,
    snapshot_id: snapshotId,
    question_id: q.id,
    markdown: [
      `# Install wizard: ${q.heading}`,
      '',
      ...(problem ? [`The wizard cannot use that value: ${problem}`, ''] : []),
      q.text,
      '',
      `Re-invoke \`log10x_advise_install\` with \`snapshot_id: "${snapshotId}"\` and \`splunk_uf: { ${q.field}: "<value>" }\`, such as \`"${q.example}"\`.`,
    ].join('\n'),
    shape: { type: 'string', answer_field: `splunk_uf.${q.field}`, description: q.text, example: q.example },
  });
}

function wizardEnvelopeMeta(data: WizardData): {
  headline: string;
  actions: Array<{ tool: string; args: Record<string, unknown>; reason: string; role: ActionRole }>;
  warnings: string[];
} {
  switch (data.mode) {
    case 'missing_snapshot_id':
      return {
        headline:
          'The install wizard needs a `snapshot_id`, and `log10x_discover_env` mints one. Run that first, ' +
          'then re-invoke with the id it returns.',
        actions: [
          {
            tool: 'log10x_discover_env',
            args: {},
            reason: 'mint the snapshot the wizard reads the cluster from; it lives 30 min',
            role: 'required-next',
          },
          {
            tool: 'log10x_advise_install',
            args: { snapshot_id: '<id from log10x_discover_env>' },
            reason: 'start the wizard once the snapshot exists; every later answer is a separate re-invoke',
            role: 'recommended-next',
          },
        ],
        warnings: [],
      };
    case 'missing_snapshot':
      if (data.entry === 'splunk-uf') {
        return {
          headline: `Session \`${data.snapshot_id}\` expired or not found (30-min TTL). Start the Splunk Universal Forwarder entry again.`,
          actions: [
            {
              tool: TOOL_NAME,
              args: { forwarder: 'splunk-uf' },
              reason: 'start a new session for the Universal Forwarder hosts, then give the answers again',
              role: 'required-next',
            },
          ],
          warnings: [],
        };
      }
      return {
        headline: `Snapshot \`${data.snapshot_id}\` expired or not found (30-min TTL). Re-discover the cluster first.`,
        actions: [
          { tool: 'log10x_discover_env', args: {}, reason: 'mint a fresh snapshot; then re-invoke log10x_advise_install with the new snapshot_id', role: 'required-next' },
        ],
        warnings: [],
      };
    case 'session_error':
      return {
        headline: `Wizard session failed to initialize for snapshot \`${data.snapshot_id}\`: re-discover and retry.`,
        actions: [
          { tool: 'log10x_discover_env', args: {}, reason: 'mint a fresh snapshot: internal session-store state is unexpected', role: 'required-next' },
        ],
        warnings: ['unexpected internal error: the snapshot store is in a bad state for this snapshot_id'],
      };
    case 'cancelled':
      return {
        headline: `Wizard cancelled mid-flow. Re-invoke log10x_advise_install with snapshot_id="${data.snapshot_id}" to resume: every prior answer is preserved.`,
        actions: [
          { tool: 'log10x_advise_install', args: { snapshot_id: data.snapshot_id }, reason: 'resume the wizard: the session remembers every prior answer for 30 min', role: 'recommended-next' },
        ],
        warnings: [],
      };
    case 'next_question': {
      const meta = QUESTION_META[data.question_id];
      return {
        headline: meta?.headline ?? `Wizard next question (${data.question_id}).`,
        actions: [
          {
            tool: 'log10x_advise_install',
            args: meta
              ? answerArgs(data.snapshot_id, meta.answer_field, '<user answer>')
              : { snapshot_id: data.snapshot_id },
            reason: meta
              ? `answer "${data.question_id}" by setting \`${meta.answer_field}\` and re-invoke; the session keeps every prior answer`
              : `answer "${data.question_id}" and re-invoke the wizard`,
            role: 'required-next',
          },
        ],
        warnings: [],
      };
    }
    case 'splunk_uf_plan':
      return {
        headline:
          data.blockers.length > 0
            ? `Splunk Universal Forwarder hosts (${[data.placement, data.host_os].filter(Boolean).join(', ')}): no files written, the plan links the docs.`
            : `Receiver ${actionLabel(data.action)} plan for Splunk Universal Forwarder hosts (${data.placement}): ${data.install_step_count} install / ${data.verify_probe_count} verify / ${data.teardown_step_count} teardown.`,
        actions: [],
        warnings:
          data.blockers.length > 0
            ? [`plan has ${data.blockers.length} blocker${data.blockers.length !== 1 ? 's' : ''}: see data.blockers`]
            : ['no licence in the plan: each Receiver runs the engine\'s built-in Free tier, up to 10 nodes, no expiry, airgapped'],
      };
    case 'azure_serverless_plan':
      return {
        headline: `Azure serverless estate (${data.function_app_count} Function Apps): emitted the certified stream-topology plan, Event Hub in, one central engine, routeState routing out.`,
        actions: [
          { tool: 'log10x_configure_engine', args: {}, reason: 'once events flow, derive the per-pattern policy for the central receiver', role: 'optional-followup' },
        ],
        warnings: [
          'Function Apps have no process slot: regulation is destination-side, the platform has already billed the emitted logs.',
          'Offload fetch-back is AWS-native today; on Azure the offload slice is write-only.',
        ],
      };
    case 'serverless_plan':
      return {
        headline:
          `Serverless estate (${data.function_count} Lambda function${data.function_count === 1 ? '' : 's'}, ` +
          `${data.functions_with_otel_extension} with an OTel collector extension): emitted the OTel-extension ` +
          `pairing plan instead of the Kubernetes wizard.`,
        actions: [],
        warnings: [
          'without TENX_LICENSE_KEY each function runs the engine\'s built-in Free tier (up to 10 nodes, no expiry, airgapped); set TENX_LICENSE_KEY on each function to license it',
        ],
      };
    case 'license_error':
      // Two alternative recovery paths the user picks between (sign in
      // OR paste a JWT). Both labelled `alternative` so agents render
      // them as a choice rather than chain them.
      return {
        headline: `License acquisition failed: ${data.error_message}. Sign in or paste an existing JWT to retry.`,
        actions: [
          { tool: 'log10x_signin_start', args: {}, reason: 'sign in via the browser device flow to mint a user-scoped license', role: 'alternative' },
          {
            tool: 'log10x_advise_install',
            args: { snapshot_id: data.snapshot_id, license_source: 'paste', license_jwt_paste: '<your JWT>' },
            reason: 'retry with a license JWT you already have',
            role: 'alternative',
          },
        ],
        warnings: [`license fetch failed: ${data.error_message}`],
      };
    case 'signin_required':
      // The two actions form a strict ordered prerequisite chain:
      // signin_start MUST complete before the re-invoke. Both
      // `required-next` + array-order = chain. Agents that respect the
      // role enum will not parallelize or skip.
      return {
        headline: `Wizard cannot mint a real license without sign-in. CHAIN: call log10x_signin_start NEXT, then re-invoke log10x_advise_install, every prior answer is preserved.`,
        actions: [
          { tool: 'log10x_signin_start', args: {}, reason: 'opens the device-code browser flow to sign in to Log10x (gets Auth0 tokens needed to mint a user-scoped license). Must complete before the next action.', role: 'required-next' },
          { tool: 'log10x_advise_install', args: { snapshot_id: data.snapshot_id, license_source: 'signin' }, reason: 'after signin_start completes, re-invoke the wizard with the same snapshot_id; the wizard will auto-mint a real user-scoped license now that Auth0 tokens exist', role: 'required-next' },
        ],
        warnings: [
          'plan NOT emitted yet: the user picked sign-in, and the wizard cannot proceed until log10x_signin_start has been called and completed successfully. Do NOT silently fall back to demo. If the user would rather not sign in, re-invoke with license_source: "builtin" to run on the engine\'s built-in Free tier (up to 10 nodes, no expiry, airgapped).',
        ],
      };
    case 'conflicting_args':
      return {
        headline:
          data.conflict === 'reporter'
            ? 'The Reporter runs in Kubernetes; `forwarder: "splunk-uf"` installs the Receiver. Drop one and re-invoke.'
            : data.conflict === 'forwarder'
              ? '`splunk_uf` goes with `forwarder: "splunk-uf"`, and the call names another forwarder. Drop one and re-invoke.'
              : 'This session carries Splunk Universal Forwarder hosts and no cluster. For a Kubernetes forwarder, run `log10x_discover_env` and use its snapshot_id.',
        actions: [],
        warnings: [],
      };
    case 'unknown_args': {
      const suggestions = data.suggestions
        .filter((s) => s.did_you_mean)
        .map((s) => `'${s.unknown}' → '${s.did_you_mean}'`)
        .join(', ');
      return {
        headline:
          suggestions.length > 0
            ? `Wizard rejected unknown arg${data.unknown_keys.length === 1 ? '' : 's'} (${data.unknown_keys.join(', ')}). Did you mean: ${suggestions}? Re-invoke with the canonical name.`
            : `Wizard rejected unknown arg${data.unknown_keys.length === 1 ? '' : 's'} (${data.unknown_keys.join(', ')}). Valid args: ${data.valid_keys.join(', ')}. Re-invoke without the unknown key${data.unknown_keys.length === 1 ? '' : 's'}.`,
        actions: [],
        warnings: [
          `unknown_args rejected: ${data.unknown_keys.join(', ')}: wizard will not parse partial / typo'd input; re-invoke with the canonical names`,
        ],
      };
    }
    case 'demo_airgapped_warning':
      // Two alternatives: switch to real license (signin_start +
      // re-invoke) OR keep demo and drop airgapped. Labelled
      // `alternative` so agent surfaces both, user picks.
      return {
        headline: data.is_signed_in
          ? `Demo license + airgapped doesn't enforce: your pasted-API-key sign-in lacks Auth0 tokens to mint a user license. Switch to device-flow sign-in, or drop airgapped.`
          : `Demo license + airgapped doesn't enforce: engine downgrades to online mode silently. Sign in for a real license, or drop airgapped.`,
        actions: [
          { tool: 'log10x_signin_start', args: {}, reason: 'sign in to mint a real license that actually enforces airgapped (the engine refuses to run airgapped on demo licenses)', role: 'alternative' },
          { tool: 'log10x_advise_install', args: { snapshot_id: data.snapshot_id, airgapped: false }, reason: 'or keep the demo license and proceed without airgapped', role: 'alternative' },
        ],
        warnings: ['demo licenses cannot run airgapped: engine downgrades to online mode at startup with a warning log'],
      };
    case 'plan': {
      const warnings: string[] = [];
      if (data.blockers.length > 0) {
        warnings.push(`plan has ${data.blockers.length} blocker${data.blockers.length !== 1 ? 's' : ''}: see data.blockers`);
      }
      // Use the typed `license_kind` field instead of grepping notes
      // (back-compat: also fall back to the legacy notes-grep if
      // license_kind isn't populated, which shouldn't happen on this
      // branch but guards future renames).
      const isDemoLicense =
        data.license_kind === 'demo' ||
        (data.license_kind === undefined && data.notes.some((n) => /demo license/i.test(n)));
      if (isDemoLicense) {
        warnings.push('plan emitted with a demo license: 1 node, expires 14 days after it was minted. Re-run with `license_source: "signin"` before then for a user-scoped one, or with `license_source: "builtin"` to drop the JWT and run the engine\'s built-in Free tier (up to 10 nodes, no expiry, airgapped).');
        // The demo license runs airgapped (engine 1.1.61+ verifies offline
        // and never reads the license type), so an airgapped plan is emitted
        // rather than refused. What still bites is scale and the clock, and
        // an operator reading the plan has to see both.
        if (data.notes.some((n) => /airgapped/i.test(n))) {
          warnings.push('airgapped on a demo license works, since the engine verifies it offline, but the license covers 1 node and expires 14 days after minting, so an isolated estate stops processing when it lapses. Place a user license before then.');
        }
      }
      // No licence in the plan: not a fault, but the limits are real and an
      // operator reading the plan has to see them.
      if (data.license_kind === 'builtin') {
        warnings.push('no licence in the plan: the engine runs its built-in Free tier, up to 10 nodes, no expiry, airgapped. To license it, re-run with `license_source: "signin"` or `license_source: "paste"`; the plan then adds a step that creates the licence Secret.');
        // Airgapped means nothing reaches log10x, including the log10x
        // metrics backend. The preflight row carries the detail.
        if (data.preflight.some((c) => c.name === 'license' && c.status === 'warn')) {
          warnings.push('the `log10x` metrics backend receives nothing on the built-in Free tier: the engine runs airgapped and sends nothing to log10x. Your other backends are unaffected. Sign in or paste a licence to report to log10x.');
        }
      }
      const actions: Array<{ tool: string; args: Record<string, unknown>; reason: string; role: ActionRole }> = [];
      // Post-install health check is universal — optional follow-up.
      actions.push({
        tool: 'log10x_doctor',
        args: {},
        reason: data.license_kind === 'builtin'
          ? 'verify the install once the helm release rolls out: checks engine pods Ready and metrics flowing'
          : 'verify the install once the helm release rolls out: checks engine pods Ready, metrics flowing, license-Secret mounted',
        role: 'optional-followup',
      });
      // Receiver path: post-install pattern-mitigation is the natural follow-up.
      if (data.app === 'receiver') {
        actions.push({
          tool: 'log10x_top_patterns',
          args: {},
          reason: 'once events are flowing, see which patterns dominate cost and offer mitigation via log10x_pattern_mitigate',
          role: 'optional-followup',
        });
      }
      // Real-license-Secret path requires the user to create the Secret BEFORE
      // `helm upgrade`. The plan markdown explains it; surface as warning too.
      const needsSecret = data.notes.some((n) => /licenseSecret|log10x-license/i.test(n));
      if (needsSecret) {
        warnings.push('the plan references an out-of-band Kubernetes Secret (log10x-license): create it with kubectl before running the helm upgrade step');
      }
      // Install-mode awareness: when upgrade-existing, reassure the
      // agent (and through it, the user) that this is NOT a second
      // forwarder deploy. When fresh-release on the Receiver path with
      // no existing release detected, surface a soft caveat so the
      // agent can ask the user whether they really want a brand-new
      // forwarder alongside whatever they have.
      if (data.install_mode === 'upgrade-existing' && data.existing_helm_release) {
        warnings.push(`this plan UPGRADES the existing Helm release \`${data.existing_helm_release.name}\` in \`${data.existing_helm_release.namespace}\` (sidecar goes INTO it): no second ${data.forwarder ?? 'forwarder'} is deployed`);
      } else if (data.install_mode === 'beside-existing' && data.existing_helm_release) {
        warnings.push(`this plan installs a SECOND ${data.forwarder ?? 'forwarder'} release beside \`${data.existing_helm_release.name}\` in \`${data.existing_helm_release.namespace}\`, which stays as it is. Until the removal the chosen logs are sent twice, once by each release, and the destination stores and bills both copies. Tell the user before they run the plan. \`existing_release_route: "in-place"\` upgrades the existing release instead.`);
      } else if (data.install_mode === 'fresh-release' && data.app === 'receiver') {
        warnings.push(`this plan deploys a FRESH ${data.forwarder ?? 'forwarder'} Helm release (no existing helm-managed forwarder was detected). If the user has a non-helm-managed forwarder running, this WILL create a second one alongside it. Confirm with the user before running the plan.`);
      }
      return {
        headline: planHeadlineForWizard(data),
        actions,
        warnings,
      };
    }
  }
}

/**
 * Plan-mode headline. Mirrors lib/advisor/envelope.ts's planHeadline
 * shape but tailored for the wizard's plan emit (the wizard always
 * emits app + forwarder).
 */
function planHeadlineForWizard(data: { app: string; forwarder?: string; action: string; install_step_count: number; verify_probe_count: number; teardown_step_count: number; blockers: string[]; release_name: string; namespace: string }): string {
  const fwd = data.forwarder ? ` on ${data.forwarder}` : '';
  if (data.blockers.length > 0) {
    return `${data.app} ${data.action} plan${fwd}: BLOCKED (${data.blockers.length} issue${data.blockers.length !== 1 ? 's' : ''}). Release "${data.release_name}" in "${data.namespace}".`;
  }
  return `${data.app} ${data.action} plan${fwd}: ${data.install_step_count} install / ${data.verify_probe_count} verify / ${data.teardown_step_count} teardown: release "${data.release_name}" in namespace "${data.namespace}".`;
}

export async function executeAdviseInstall(
  args: AdviseInstallArgs,
  envs: Environments,
  mcpServer?: McpServer
): Promise<StructuredOutput> {
  // Surface unknown args up-front rather than silently dropping them.
  // Agents reliably hallucinate field names ('targets' / 'destinations'
  // for `backends`, 'mode' for `app`, etc.). Detecting the typo and
  // returning a typed envelope with "did you mean" gets the next call
  // right; silently dropping wastes a wizard round-trip.
  const rawKeys = Object.keys(args as Record<string, unknown>);
  const unknownKeys = rawKeys.filter((k) => !KNOWN_ARG_NAMES.has(k));
  if (unknownKeys.length > 0) {
    const suggestions = unknownKeys.map((k) => ({
      unknown: k,
      did_you_mean: findClosestKnownArg(k),
    }));
    const validKeys = [...KNOWN_ARG_NAMES].sort();
    const lines: string[] = [`# Install wizard: unknown arg${unknownKeys.length === 1 ? '' : 's'}`, ''];
    for (const s of suggestions) {
      lines.push(
        s.did_you_mean
          ? `- \`${s.unknown}\` is not a valid arg. Did you mean \`${s.did_you_mean}\`?`
          : `- \`${s.unknown}\` is not a valid arg.`
      );
    }
    lines.push('');
    lines.push(`Valid args: ${validKeys.map((k) => `\`${k}\``).join(', ')}.`);
    lines.push('');
    lines.push('Re-invoke `log10x_advise_install` with the canonical names.');
    return wizardReturn({
      mode: 'unknown_args',
      ok: false,
      snapshot_id: typeof args.snapshot_id === 'string' ? args.snapshot_id : undefined,
      unknown_keys: unknownKeys,
      suggestions,
      valid_keys: validKeys,
      markdown: lines.join('\n'),
    });
  }

  // Splunk Universal Forwarder hosts sit outside any cluster discover_env can
  // read, so their path starts without a snapshot: the wizard mints an empty
  // one to carry the session, and every later call passes its id.
  if (args.splunk_uf !== undefined && args.forwarder !== undefined && args.forwarder !== 'splunk-uf') {
    return wizardReturn({
      mode: 'conflicting_args',
      ok: false,
      snapshot_id: typeof args.snapshot_id === 'string' ? args.snapshot_id : undefined,
      conflict: 'forwarder',
      markdown: [
        '# Install wizard: `splunk_uf` with another forwarder',
        '',
        `\`splunk_uf\` carries the answers for \`forwarder: "splunk-uf"\`, and the call names \`forwarder: "${args.forwarder}"\`.`,
        '',
        '- For the Universal Forwarder hosts, re-invoke with `forwarder: "splunk-uf"` or without `forwarder`.',
        `- For \`${args.forwarder}\`, re-invoke without \`splunk_uf\`.`,
      ].join('\n'),
    });
  }
  const splunkUfAsked = args.forwarder === 'splunk-uf' || args.splunk_uf !== undefined;
  if (splunkUfAsked && (typeof args.snapshot_id !== 'string' || args.snapshot_id.trim() === '')) {
    return splunkUfWizard(args, putSnapshot(hostEstateSnapshot()));
  }

  // `snapshot_id` is the one arg the wizard cannot infer, and the tool list
  // tells an agent to call this tool first. Left required in the schema, a
  // first call with `{}` died in the Zod parse and the agent saw a validation
  // error naming the field and nothing else: no tool to call, no order to call
  // it in. Optional in the schema, the miss lands here instead and answers
  // with the same shape every other refusal in this file uses, pointing at
  // `log10x_discover_env`.
  if (typeof args.snapshot_id !== 'string' || args.snapshot_id.trim() === '') {
    const md = [
      '# Install wizard: no snapshot yet',
      '',
      '`snapshot_id` is required, and one call mints it.',
      '',
      'Run `log10x_discover_env` (no args) against the cluster. The call returns a `snapshot_id` that lives ' +
        '30 minutes, then re-invoke `log10x_advise_install` with it:',
      '',
      '```json',
      '{ "snapshot_id": "<id from log10x_discover_env>" }',
      '```',
      '',
      'The wizard asks for app, forwarder and backends one question at a time from there, so the ' +
        'first call carries the snapshot_id alone.',
      '',
      'For Linux hosts that run the Splunk Universal Forwarder, outside Kubernetes, call `log10x_advise_install` ' +
        'with `{ "forwarder": "splunk-uf" }` and no snapshot_id.',
    ].join('\n');
    return wizardReturn({
      mode: 'missing_snapshot_id',
      ok: false,
      markdown: md,
    });
  }

  const snapshotId = args.snapshot_id;
  const snapshot = getSnapshot(snapshotId);
  const hostSession = isMintedSnapshotId(snapshotId) && snapshotId.startsWith(HOST_SESSION_PREFIX);
  if (!snapshot && (splunkUfAsked || hostSession)) {
    return wizardReturn({
      mode: 'missing_snapshot',
      ok: false,
      snapshot_id: snapshotId,
      entry: 'splunk-uf',
      markdown: [
        '# Install wizard: session not found',
        '',
        `Session \`${snapshotId}\` is missing or expired (sessions live 30 min).`,
        '',
        'Start again with `{ "forwarder": "splunk-uf" }` and no snapshot_id, then give the answers again.',
      ].join('\n'),
    });
  }
  if (!snapshot) {
    const md = [
      `# Install wizard: snapshot not found`,
      ``,
      `Snapshot \`${snapshotId}\` is missing or expired (snapshots live 30 min).`,
      ``,
      `Run \`log10x_discover_env\` again and pass the new snapshot_id.`,
    ].join('\n');
    return wizardReturn({
      mode: 'missing_snapshot',
      ok: false,
      snapshot_id: snapshotId,
      markdown: md,
    });
  }

  // A session minted for the hosts stays on the splunk-uf path; on a cluster
  // snapshot each call asks for it.
  if (hostSession && args.forwarder !== undefined && args.forwarder !== 'splunk-uf') {
    return wizardReturn({
      mode: 'conflicting_args',
      ok: false,
      snapshot_id: snapshotId,
      conflict: 'host-session',
      markdown: [
        '# Install wizard: a Kubernetes forwarder in a Universal Forwarder session',
        '',
        `Session \`${snapshotId}\` carries Splunk Universal Forwarder hosts and no cluster, so it cannot plan \`forwarder: "${args.forwarder}"\`.`,
        '',
        '- To continue with the hosts, re-invoke without `forwarder`, or with `forwarder: "splunk-uf"`.',
        `- For \`${args.forwarder}\` in a cluster, run \`log10x_discover_env\` and re-invoke with its \`snapshot_id\`.`,
      ].join('\n'),
    });
  }
  if (splunkUfAsked || (hostSession && args.forwarder === undefined)) {
    return splunkUfWizard(args, snapshotId);
  }
  if (getWizardSession(snapshotId)?.splunkUf) updateWizardSession(snapshotId, {}, ['splunkUf']);

  // Serverless estate: no cluster anywhere, Lambda functions present. The
  // Kubernetes wizard's every question (helm release, namespace, sidecar
  // forwarder) is meaningless here — emit the OTel-extension pairing plan
  // instead of walking the user into a helm plan they cannot apply.
  // A forwarder named in the call is a Kubernetes sidecar request, and wins
  // over the estate guess: an account with Lambdas and no reachable cluster
  // from this machine answered `forwarder: "fluentbit"` with a Lambda plan.
  // otel-collector stays ambiguous (it is also the Lambda extension's collector).
  const namedSidecar = args.forwarder !== undefined && args.forwarder !== 'otel-collector';
  if (snapshot.recommendations.estateShape === 'serverless' && !namedSidecar) {
    return serverlessPlanReturn(snapshot);
  }
  if (snapshot.recommendations.estateShape === 'azure_serverless') {
    return azureServerlessPlanReturn(snapshot);
  }

  // Merge the latest answers into the wizard session. Each call accretes;
  // the agent only passes the answer it just collected from the user.
  // For `backendCredentials`, merge per-backend entries with whatever's
  // already there rather than replacing the whole map — the user might
  // answer credentials for one backend at a time across multiple turns.
  const prior = getWizardSession(snapshotId);
  // Licence source: an explicit arg wins; a pasted JWT alone means paste;
  // otherwise keep the session's earlier choice, and a session that never
  // chose runs on the engine's built-in Free tier.
  const licenseSource: NonNullable<WizardSession['licenseSource']> =
    args.license_source ??
    (args.license_jwt_paste ? 'paste' : undefined) ??
    prior?.licenseSource ??
    'builtin';
  const mergedBackendCredentials = args.backend_credentials
    ? {
        ...(prior?.backendCredentials ?? {}),
        ...(args.backend_credentials as Partial<Record<MetricsBackendKind, BackendCredentialConfig>>),
      }
    : undefined;
  const session = updateWizardSession(snapshotId, {
    app: args.app,
    forwarder: args.forwarder as ForwarderKind | undefined,
    backends: args.backends as MetricsBackendKind[] | undefined,
    backendCredentials: mergedBackendCredentials,
    airgapped: args.airgapped,
    licenseSource,
    // license_jwt_paste fills licenseJwt directly — it's the actual JWT
    // the user supplied. The session's licenseJwt is overwritten below
    // by acquireLicenseForWizard() for the signin/demo paths, and ignored
    // on the builtin path.
    licenseJwt: args.license_jwt_paste,
    releaseName: args.release_name,
    namespace: args.namespace,
    existingReleaseRoute: args.existing_release_route,
    logsNamespace: args.logs_namespace,
    logDestination: args.log_destination,
    splunkDeployment: args.splunk_deployment,
    teamLabel: args.k8s_team_label,
    regulatorUnit: args.regulator_unit,
    keepCount: args.keep_count,
    policyGit: args.policy_git
      ? { repo: args.policy_git.repo, branch: args.policy_git.branch ?? 'log10x-policy', tokenSecretName: args.policy_git.token_secret ?? 'log10x-policy-git' }
      : undefined,
    serviceActions: args.service_actions,
    cribl: args.cribl
      ? {
          ...(prior?.cribl ?? {}),
          ...(args.cribl.compact_index !== undefined ? { compactIndex: args.cribl.compact_index } : {}),
          ...(args.cribl.source_filter !== undefined ? { sourceFilter: args.cribl.source_filter } : {}),
          ...(args.cribl.splunk_destination !== undefined ? { splunkDestination: args.cribl.splunk_destination } : {}),
          ...(args.cribl.field_profile !== undefined ? { fieldProfile: args.cribl.field_profile } : {}),
        }
      : undefined,
    splunk: args.splunk
      ? {
          ...(prior?.splunk ?? {}),
          ...(args.splunk.hec_url !== undefined ? { hecUrl: args.splunk.hec_url } : {}),
          ...(args.splunk.hec_certificate !== undefined ? { hecCertificate: args.splunk.hec_certificate } : {}),
          ...(args.splunk.compact_index !== undefined ? { compactIndex: args.splunk.compact_index } : {}),
          ...(args.splunk.sourcetype !== undefined ? { sourcetype: args.splunk.sourcetype } : {}),
          ...(args.splunk.field_profile !== undefined ? { fieldProfile: args.splunk.field_profile } : {}),
        }
      : undefined,
    fleetDefault: args.fleet_default
      ? {
          ...(prior?.fleetDefault ?? {}),
          ...(args.fleet_default.action !== undefined ? { action: args.fleet_default.action } : {}),
          ...(args.fleet_default.error_floor !== undefined ? { errorFloor: args.fleet_default.error_floor } : {}),
          ...(args.fleet_default.cap_bytes_per_window_per_node !== undefined
            ? { capBytesPerWindowPerNode: args.fleet_default.cap_bytes_per_window_per_node }
            : {}),
          ...(args.fleet_default.cap_events_per_window_per_node !== undefined
            ? { capEventsPerWindowPerNode: args.fleet_default.cap_events_per_window_per_node }
            : {}),
        }
      : undefined,
  });
  if (!session) {
    // Should be unreachable — getSnapshot would've failed first.
    return wizardReturn({
      mode: 'session_error',
      ok: false,
      snapshot_id: snapshotId,
      markdown: '# Install wizard: internal error\n\nWizard session could not be created.',
    });
  }

  // Elicitation path: if the client supports it, drive every missing
  // answer via `server.elicitInput` in a single tool call. The user
  // sees one form per question with proper enum/multi-select/form UI.
  //
  // Falls back to the markdown-question path on:
  //   - hosts without elicitation capability (older Claude Desktop, etc.)
  //   - missing `mcpServer` reference (defensive)
  //   - a form that was dismissed or errored (`session.formsDismissed`) —
  //     once that happens we stay on markdown for the rest of the session
  //     so a non-rendering form can't trap the flow in a re-render loop.
  if (mcpServer && !session.formsDismissed && clientSupportsElicitation(mcpServer)) {
    const elicitOutcome = await elicitMissingAnswers(mcpServer, snapshot, session);
    // A dismissed (`cancelled`) or errored (`failed`) form can't be made to
    // render by retrying: some clients declare the `elicitation` capability
    // but never paint the form, so `elicitInput` resolves as cancelled at
    // once. Re-invoking would loop on the same dead form (the symptom we're
    // fixing). Mark the session so every later call in this flow skips
    // elicitation, then fall back to the markdown-question path — the agent
    // drives the wizard by passing each answer as a tool arg, reading
    // `shape.answer_field` from the next_question envelope, exactly as
    // clients without elicitation already do. Clients whose forms work
    // never reach here, so their behaviour is unchanged.
    if (elicitOutcome.kind === 'cancelled' || elicitOutcome.kind === 'failed') {
      updateWizardSession(snapshotId, { formsDismissed: true });
      const next = nextQuestion(snapshot, session);
      if (next.kind === 'ask') {
        return wizardReturn({
          mode: 'next_question',
          ok: false,
          snapshot_id: snapshotId,
          question_id: next.questionId,
          markdown: next.markdown,
          shape: next.shape,
        });
      }
    // No question left to ask — every answer was captured before the
    // dismissal — so fall through to license + plan emission below.
    }
  } else {
    // Markdown-fallback path: ask one question, return markdown, wait
    // for re-invocation with the answer in tool args.
    const next = nextQuestion(snapshot, session);
    if (next.kind === 'ask') {
      return wizardReturn({
        mode: 'next_question',
        ok: false,
        snapshot_id: snapshotId,
        question_id: next.questionId,
        markdown: next.markdown,
        shape: next.shape,
      });
    }
  }

  // A second release beside an existing one reads one namespace, which only the user can name.
  const beside = besideRelease(snapshot, session);
  if (beside && !session.logsNamespace && args.action !== 'verify' && args.action !== 'teardown') {
    return wizardReturn({
      mode: 'next_question',
      ok: false,
      snapshot_id: snapshotId,
      question_id: 'logs-namespace',
      markdown: askLogsNamespace(snapshotId, beside),
      shape: {
        type: 'string',
        answer_field: 'logs_namespace',
        description: 'The namespace whose container logs the second release reads. Until the removal they are sent twice, once by each release.',
        example: 'shop',
      },
    });
  }

  // License acquisition. Four paths driven by session.licenseSource:
  //   - 'builtin' — the default. Nothing to acquire: the plan carries no
  //     licence and the engine runs its built-in Free tier (up to 10
  //     nodes, no expiry, airgapped). No gateway call.
  //   - 'signin' — the user said "sign me in". We require a real
  //     user-scoped license; if acquireLicenseForWizard would return a
  //     demo (because the user isn't actually signed in via the device
  //     flow, or is signed in only via a pasted API key with no Auth0
  //     tokens), we surface signin_required INSTEAD of accepting the
  //     demo. The previous gate (`envs.isDemoMode`) missed the
  //     pasted-key case — that's why picking "sign in" still ended up
  //     with a demo JWT in the plan.
  //   - 'demo' — explicit demo. Skip the signed-in check, mint a demo.
  //   - 'paste' — the user supplied license_jwt_paste; session.licenseJwt
  //     is already populated from that arg. Nothing to do here.
  const builtinLicense = session.licenseSource === 'builtin';
  if (!builtinLicense && !session.licenseJwt && session.licenseSource !== 'paste') {
    try {
      const lic = await acquireLicenseForWizard();
      const isRealUserLicense =
        lic.reason === 'signed-in-user' || lic.reason === 'refreshed-then-user';
      if (session.licenseSource === 'signin' && !isRealUserLicense) {
        // Honest answer: the user picked "sign in" but acquireLicense
        // didn't get a user-scoped JWT. Don't silently fall back to the
        // demo JWT it returned — refuse, and tell the agent the right
        // recovery step for the SPECIFIC failure (sign in via device
        // flow vs retry vs etc.). The per-reason copy avoids the prior
        // bug where "you signed in via pasted API key" was shown for
        // expired-refresh / refresh-failed / fetch-failed cases too.
        const md = [
          `# Install wizard: sign in to Log10x first`,
          ``,
          signinRequiredReasonMessage(lic.reason),
          ``,
          `Once you're signed in, re-invoke \`log10x_advise_install\` with the same \`snapshot_id\`. Every answer you gave above is remembered: you won't have to redo any step.`,
        ].join('\n');
        // Persist the reason so the demo+airgapped warning (if reached
        // on a future turn through 'demo' or 'paste') can branch on the
        // same taxonomy. Not strictly needed for this path, but cheap.
        updateWizardSession(snapshotId, { licenseReason: lic.reason });
        return wizardReturn({
          mode: 'signin_required',
          ok: false,
          snapshot_id: snapshotId,
          markdown: md,
        });
      }
      updateWizardSession(snapshotId, {
        licenseJwt: lic.jwt,
        isDemoLicense: lic.isDemoLicense,
        licenseReason: lic.reason,
      });
      session.licenseJwt = lic.jwt;
      session.isDemoLicense = lic.isDemoLicense;
      session.licenseReason = lic.reason;
    } catch (e) {
      const msg = e instanceof LicenseFetchError ? e.message : String(e);
      const md = [
        `# Install wizard: couldn't acquire a license JWT`,
        ``,
        `The wizard tried to mint a license via the gateway and failed:`,
        ``,
        `> ${msg}`,
        ``,
        `Options:`,
        `- Re-invoke with \`license_source: "builtin"\` to install with no licence: the engine runs its built-in Free tier (up to 10 nodes, no expiry, airgapped)`,
        `- Sign in via \`log10x_signin_start\` if you haven't already`,
        `- Re-invoke with \`license_source: "paste"\` and \`license_jwt_paste: "<your-jwt>"\` if you have one`,
        `- Retry: the gateway may have been transiently unavailable`,
      ].join('\n');
      return wizardReturn({
        mode: 'license_error',
        ok: false,
        snapshot_id: snapshotId,
        error_message: msg,
        markdown: md,
      });
    }
  }

  // A demo license DOES run airgapped as of engine 1.1.61+. `resolveLicense`
  // gates airgapped on the OFFLINE ES256 signature and expiry only — the
  // license TYPE is never read on that path — so a real Lambda estate runs
  // `TENX_AIRGAPPED=true` on a demo license and delivers every record.
  //
  // Refusing here blocks the out-of-the-box case exactly: a not-signed-in
  // prospect asking for a serverless plan (airgapped by definition, since a
  // Lambda sandbox has no egress to log10x) is turned away for a reason that
  // does not hold. The wizard emits the plan and carries the two facts that
  // ARE true — a demo license expires in 14 days, and it is single-node — as
  // plan warnings rather than a wall.
  //
  // Set LOG10X_DEMO_AIRGAPPED_REFUSE=1 to reinstate the refusal for an
  // engine older than 1.1.61, which silently downgraded demo/limited
  // licenses to online mode.
  if (
    process.env.LOG10X_DEMO_AIRGAPPED_REFUSE === '1' &&
    !builtinLicense &&
    session.airgapped === true &&
    session.isDemoLicense === true
  ) {
    // `is_signed_in` here means "had Auth0 tokens" — i.e., the device
    // flow has been completed at least once. We derive it from the
    // license-acquire reason rather than `envs.isDemoMode` because the
    // latter is true for pasted-API-key users (who are technically
    // "signed in" by API key but lack the Auth0 tokens needed to mint
    // a user license — they still need to run the device flow). Falls
    // back to `!envs.isDemoMode` when the wizard reached this mode via
    // a path that didn't populate `licenseReason` (e.g., the user
    // pasted a JWT and marked it demo).
    const isSignedIn = session.licenseReason
      ? hasAuth0TokensForReason(session.licenseReason)
      : !envs.isDemoMode;
    const md = renderDemoAirgappedWarning(session, isSignedIn);
    return wizardReturn({
      mode: 'demo_airgapped_warning',
      ok: false,
      snapshot_id: snapshotId,
      is_signed_in: isSignedIn,
      markdown: md,
    });
  }

  // Everything answered. Emit the typed plan envelope — `data` mirrors
  // AdvisePlanSummary so an agent that already handles advise_retriever
  // consumes this identically.
  const planResult = await renderInstallPlan(snapshot, session, args);
  const summary = buildPlanSummary(planResult.plan, planResult.action);
  return wizardReturn({
    ...summary,
    mode: 'plan',
    markdown: planResult.markdown,
  });
}

// ── Elicitation path (MCP-native interactive forms) ──

/**
 * Detect whether the connected MCP client supports `elicitation/create`.
 * Claude Code 2.1.76+ and recent VS Code / Cursor builds declare the
 * `elicitation` capability at handshake; older Claude Desktop builds
 * don't, and the SDK throws if we try `elicitInput` without the
 * capability declared.
 */
function clientSupportsElicitation(server: McpServer): boolean {
  // McpServer is a thin wrapper; the underlying low-level server holds
  // the client capabilities. The `server.server` accessor reaches it.
  try {
    const caps = (server as any).server?.getClientCapabilities?.();
    return Boolean(caps?.elicitation);
  } catch {
    return false;
  }
}

type ElicitOutcome = { kind: 'all-answered' } | { kind: 'cancelled' } | { kind: 'failed' };

/**
 * Drive every still-missing wizard answer via `server.elicitInput`.
 * Each question is a discrete form; the function persists answers to
 * the wizard session between forms so a mid-flow cancellation can be
 * resumed via the markdown-fallback path on the next tool call.
 */
async function elicitMissingAnswers(
  server: McpServer,
  snapshot: DiscoverySnapshot,
  session: WizardSession
): Promise<ElicitOutcome> {
  try {
    // Q1: app
    if (!session.app) {
      // "Supported" here means the Receiver wizard can install a sidecar
      // into it — see SUPPORTED_FORWARDERS at the top of this file.
      // Filebeat is detected but not yet wizard-supported.
      const supportedDetected = snapshot.kubectl.forwarders.filter(
        (f) => (SUPPORTED_FORWARDERS as readonly string[]).includes(f.kind)
      );
      const result = await (server as any).server.elicitInput({
        message: supportedDetected.length === 0
          ? 'No supported forwarder detected for the Receiver path. Install a dedicated DaemonSet Reporter?'
          : 'Pick an install path:',
        requestedSchema: {
          type: 'object',
          properties: {
            app: {
              type: 'string',
              title: 'Install path',
              enum: supportedDetected.length === 0 ? ['reporter'] : ['reporter', 'receiver'],
              enumNames: supportedDetected.length === 0
                ? ['Dedicated DaemonSet (Reporter)']
                : ['Dedicated DaemonSet (Reporter): zero touch', 'Plug into existing forwarder (Receiver): sidecar in your forwarder'],
            },
          },
          required: ['app'],
        },
      });
      if (result.action !== 'accept') return { kind: 'cancelled' };
      session.app = result.content?.app as 'reporter' | 'receiver';
      updateWizardSession(session.snapshotId, { app: session.app });
    }

    // Q2: forwarder (Receiver only, when ambiguous)
    if (session.app === 'receiver' && !session.forwarder) {
      const supportedDetected = snapshot.kubectl.forwarders.filter(
        (f) => (SUPPORTED_FORWARDERS as readonly string[]).includes(f.kind)
      );
      if (supportedDetected.length === 0) {
        // Need to bail back to the markdown path which emits the helpful
        // "no supported forwarder" message; elicitation can't render that.
        return { kind: 'failed' };
      }
      if (supportedDetected.length === 1) {
        session.forwarder = supportedDetected[0].kind;
        updateWizardSession(session.snapshotId, { forwarder: session.forwarder });
      } else {
        const result = await (server as any).server.elicitInput({
          message: `Multiple supported forwarders detected. Which one should the Receiver sidecar into?`,
          requestedSchema: {
            type: 'object',
            properties: {
              forwarder: {
                type: 'string',
                title: 'Forwarder',
                enum: supportedDetected.map((d) => d.kind),
                enumNames: supportedDetected.map((d) => `${d.kind} (${d.workloadKind}/${d.workloadName} in ${d.namespace})`),
              },
            },
            required: ['forwarder'],
          },
        });
        if (result.action !== 'accept') return { kind: 'cancelled' };
        session.forwarder = result.content?.forwarder as ForwarderKind;
        updateWizardSession(session.snapshotId, { forwarder: session.forwarder });
      }
    }

    // Q3: backends (multi-select)
    if (!session.backends || session.backends.length === 0) {
      const detectedSet = new Set(snapshot.kubectl.backendAgents.map((a) => a.kind));
      const result = await (server as any).server.elicitInput({
        message: 'The engine emits event statistics, cost attribution, and per-pattern enrichments as time-series metrics, and we need to know where to publish them. Pick your own TSDB(s) to read these metrics from (the MCP and your dashboards query them back from there). You can publish to more than one at the same time.',
        requestedSchema: {
          type: 'object',
          properties: {
            backends: {
              type: 'array',
              title: 'Metrics backends',
              minItems: 1,
              items: {
                anyOf: offeredBackendsDetectedFirst(detectedSet).map((b) => ({
                  const: b,
                  title: BACKEND_LABEL[b] + (detectedSet.has(b) ? ' (detected in your cluster)' : ''),
                })),
              },
            },
          },
          required: ['backends'],
        },
      });
      if (result.action !== 'accept') return { kind: 'cancelled' };
      session.backends = result.content?.backends as MetricsBackendKind[];
      updateWizardSession(session.snapshotId, { backends: session.backends });
    }

    // Conflict check: airgapped+log10x — surface in markdown if hit
    if (session.airgapped === true && session.backends.includes('log10x')) {
      return { kind: 'failed' };
    }

    // Q4: per-backend credentials
    const backendsNeedingCreds = session.backends.filter(
      (b) => b !== 'log10x' && !(session.backendCredentials?.[b])
    );
    for (const backend of backendsNeedingCreds) {
      const spec = BACKEND_ENV_SPECS[backend];
      if (!spec) continue;
      const properties: Record<string, unknown> = {
        secretName: {
          type: 'string',
          title: `Secret the engine reads ${BACKEND_LABEL[backend]} credentials from`,
          description: `The engine needs to authenticate to ${BACKEND_LABEL[backend]} when it pushes metrics, and we won't put credentials in your values.yaml: instead, the engine reads them from a Kubernetes Secret at runtime via secretKeyRef. Tell us which Secret to read (use whatever your team already manages: Sealed Secrets, External Secrets, Vault, kubectl). Sensitive env vars the engine mounts from this Secret: ${spec.secret.map((s) => s.envVar).join(', ')}. Keys the engine reads inside the Secret: ${spec.secret.map((s) => `\`${s.secretKey}\``).join(', ')}.`,
          default: defaultSecretNameFor(backend),
        },
      };
      const required = ['secretName'];
      for (const p of spec.plain) {
        properties[p.envVar] = {
          type: 'string',
          title: p.envVar,
          ...(p.default !== undefined ? { default: p.default } : {}),
          description:
            p.default !== undefined
              ? `Optional override; defaults to \`${p.default}\`.`
              : `Required; no default. Example: \`${p.placeholder ?? ''}\`.`,
        };
        if (p.default === undefined) required.push(p.envVar);
      }
      const result = await (server as any).server.elicitInput({
        message: `The engine pushes metrics to ${BACKEND_LABEL[backend]} and needs to authenticate. To avoid putting credentials in values.yaml, it reads them from a Kubernetes Secret at runtime: point us at the Secret to read (and any non-sensitive env overrides if you need them).`,
        requestedSchema: {
          type: 'object',
          properties,
          required,
        },
      });
      if (result.action !== 'accept') return { kind: 'cancelled' };
      const content = (result.content ?? {}) as Record<string, string>;
      const cred: BackendCredentialConfig = {
        secretName: content.secretName ?? defaultSecretNameFor(backend),
        plainValues: Object.fromEntries(
          spec.plain
            .filter((p) => content[p.envVar] !== undefined && content[p.envVar] !== '')
            .map((p) => [p.envVar, content[p.envVar]!])
        ),
      };
      if (!cred.plainValues || Object.keys(cred.plainValues).length === 0) {
        delete cred.plainValues;
      }
      session.backendCredentials = { ...(session.backendCredentials ?? {}), [backend]: cred };
      updateWizardSession(session.snapshotId, { backendCredentials: session.backendCredentials });
    }

    // Q5: airgapped — only when backends doesn't include log10x
    if (!session.backends.includes('log10x') && session.airgapped === undefined) {
      const result = await (server as any).server.elicitInput({
        message: `Run the engine airgapped? (Engine sends NOTHING to log10x.com: only emits to ${session.backends.map((b) => BACKEND_LABEL[b]).join(' + ')}.)`,
        requestedSchema: {
          type: 'object',
          properties: {
            airgapped: {
              type: 'boolean',
              title: 'Airgapped mode',
              description: 'Common request from security teams. No telemetry, no online license check, no update probes.',
              default: false,
            },
          },
        },
      });
      if (result.action !== 'accept') return { kind: 'cancelled' };
      session.airgapped = Boolean(result.content?.airgapped);
      updateWizardSession(session.snapshotId, { airgapped: session.airgapped });
    } else if (session.backends.includes('log10x') && session.airgapped === undefined) {
      // log10x in backends implicitly means not airgapped — don't ask.
      updateWizardSession(session.snapshotId, { airgapped: false });
      session.airgapped = false;
    }

    // Q6: license source — IMPLICIT 'builtin' (no licence; the engine runs
    // its built-in Free tier). Not elicited.
    //
    // History: when sign-in was the implicit default,
    // it was deliberately NOT elicited: three attempts to get Claude
    // Desktop's UI to mark "sign in" as the recommended choice all
    // failed: regardless of enumNames text, `default:` field, or
    // "(Recommended)" suffix, the host's auto-rephraser keeps stripping
    // our labels and applying its own "(Recommended)" badge to demo
    // (the shortest-label / no-followup-required option). Letting the
    // host overrule our intent means users routinely pick demo without
    // realizing it's the wrong path for real installs.
    //
    // Now the default needs no choice at all: an install with no licence
    // runs. Signin, paste and demo remain reachable via the schema's
    // `license_source` arg as explicit choices (the agent passes them when
    // the USER says "use my licence", "I have a JWT" or "give me the
    // demo"). The session merge in executeAdviseInstall resolves the
    // effective source (explicit arg, else pasted JWT, else the session's
    // earlier choice, else 'builtin'), so no defaulting is needed here.

    // Q7: paste path — ask for the JWT itself.
    if (session.licenseSource === 'paste' && !session.licenseJwt) {
      const result = await (server as any).server.elicitInput({
        message: 'Paste the Log10x license JWT. The chart mounts this via a Kubernetes Secret at /etc/tenx/license/license.jwt: it never lives in values.yaml.',
        requestedSchema: {
          type: 'object',
          properties: {
            licenseJwt: {
              type: 'string',
              title: 'License JWT',
              description: 'The JWT string. Starts with "eyJ".',
            },
          },
          required: ['licenseJwt'],
        },
      });
      if (result.action !== 'accept') return { kind: 'cancelled' };
      session.licenseJwt = result.content?.licenseJwt as string;
      updateWizardSession(session.snapshotId, { licenseJwt: session.licenseJwt });
    }

    return { kind: 'all-answered' };
  } catch (e) {
    // The SDK throws if the client doesn't actually support elicitation
    // (capability negotiation lied), or on transport errors. Surface the
    // failure so the caller can fall back to the markdown question path.
    return { kind: 'failed' };
  }
}

// ── Question routing ──

type QuestionId =
  | 'app'
  | 'forwarder'
  | 'no-forwarder'
  | 'backends'
  | 'airgapped-log10x-conflict'
  | 'backend-credentials'
  | 'airgapped'
  | 'license-paste'
  | 'logs-namespace'
  | 'splunk-uf-placement'
  | 'splunk-uf-host-os'
  | 'splunk-uf-log-path'
  | 'splunk-uf-compact-index'
  | 'splunk-uf-sourcetype'
  | 'splunk-uf-hf-sourcetype'
  | 'splunk-uf-hf-index';

/**
 * Structured rendering of the wizard's next question. The agent uses
 * this instead of regex-grepping the markdown for valid answers — it
 * sees the choices, their human labels, which one is recommended, and
 * the schema field name to fill on the next call.
 *
 * Variants by user-input shape:
 *   - single-choice  — pick one (`app`, `forwarder`, `license-source`)
 *   - multi-choice   — pick one or more (`backends`)
 *   - boolean        — yes/no (`airgapped`)
 *   - string         — free-text input (`license-paste`)
 *   - form           — multi-field object (`backend-credentials`)
 *   - info           — no input expected; the agent presents
 *     `resolutions[]` (each with an example re-invocation) so the user
 *     can pick a path out of the situation (`no-forwarder`,
 *     `airgapped-log10x-conflict`)
 */
type QuestionChoice = {
  value: string;
  label: string;
  recommended?: boolean;
  details?: string;
};

type QuestionFormField = {
  name: string;
  type: 'string';
  description: string;
  required: boolean;
  default?: string;
  example?: string;
};

type QuestionShape =
  | { type: 'single-choice'; answer_field: string; choices: QuestionChoice[] }
  | { type: 'multi-choice'; answer_field: string; min_items: number; choices: QuestionChoice[] }
  | { type: 'boolean'; answer_field: string; default?: boolean }
  | { type: 'string'; answer_field: string; description: string; example?: string }
  | { type: 'form'; description: string; fields: QuestionFormField[] }
  | { type: 'info'; resolutions: Array<{ args: Record<string, unknown>; description: string }> };

type NextStep =
  | { kind: 'ask'; markdown: string; questionId: QuestionId; shape: QuestionShape }
  | { kind: 'render' };

function nextQuestion(snapshot: DiscoverySnapshot, session: WizardSession): NextStep {
  // Q1: app
  if (!session.app) {
    const supportedDetected = snapshot.kubectl.forwarders.filter(
      (f) => (SUPPORTED_FORWARDERS as readonly string[]).includes(f.kind)
    );
    const choices: QuestionChoice[] = [
      {
        value: 'reporter',
        label: 'Reporter (standalone DaemonSet, zero-touch)',
        recommended: supportedDetected.length === 0,
        details: 'A dedicated DaemonSet running alongside your existing forwarder. Tails container logs in parallel: does not touch your forwarder. Read-only.',
      },
    ];
    if (supportedDetected.length > 0) {
      choices.push({
        value: 'receiver',
        label: 'Receiver (sidecar inside your existing forwarder)',
        recommended: true,
        details: `A log10x/edge-10x sidecar injected into your existing forwarder pod (${supportedDetected.map((d) => d.kind).join(', ')} detected). Filters / samples / compacts events in-flight.`,
      });
    }
    return {
      kind: 'ask',
      markdown: askApp(snapshot),
      questionId: 'app',
      shape: { type: 'single-choice', answer_field: 'app', choices },
    };
  }

  // Q2: Receiver-only forwarder choice (when ambiguous)
  if (session.app === 'receiver' && !session.forwarder) {
    const detected = snapshot.kubectl.forwarders.filter((f) => f.kind !== 'unknown');
    // Filebeat detection is real (we want the cluster picture to include it)
    // but the Receiver wizard can't install into it yet — the supported set
    // is the SUPPORTED_FORWARDERS list above. Partition detection accordingly.
    const supported = detected.filter((f) => (SUPPORTED_FORWARDERS as readonly string[]).includes(f.kind));
    const unsupported = detected.filter((f) => !(SUPPORTED_FORWARDERS as readonly string[]).includes(f.kind));
    if (supported.length === 0) {
      // No supported forwarder. Differentiate "nothing detected" from
      // "only unsupported (filebeat) detected" so the user gets the
      // right next-step guidance.
      const baseResolutions: Array<{ args: Record<string, unknown>; description: string }> = [
        { args: { snapshot_id: session.snapshotId, app: 'reporter' }, description: 'Switch to the standalone Reporter DaemonSet: runs alongside whatever forwarder you have today, zero-touch.' },
      ];
      if (unsupported.length > 0) {
        return {
          kind: 'ask',
          markdown: unsupportedForwarderForReceiver(unsupported),
          questionId: 'no-forwarder',
          shape: {
            type: 'info',
            resolutions: [
              ...baseResolutions,
              { args: {}, description: `Add a wizard-supported forwarder to the cluster (${SUPPORTED_FORWARDERS.join(' / ')}), then re-run discover_env + advise_install.` },
            ],
          },
        };
      }
      return {
        kind: 'ask',
        markdown: noForwarderForReceiver(),
        questionId: 'no-forwarder',
        shape: {
          type: 'info',
          resolutions: [
            ...baseResolutions,
            { args: {}, description: `Install a forwarder first (${SUPPORTED_FORWARDERS.join(' / ')}), then re-run discover_env + advise_install.` },
          ],
        },
      };
    }
    if (supported.length === 1) {
      // Auto-pick the only supported detected forwarder.
      updateWizardSession(session.snapshotId, { forwarder: supported[0].kind });
      session.forwarder = supported[0].kind;
    } else {
      return {
        kind: 'ask',
        markdown: askForwarder(supported),
        questionId: 'forwarder',
        shape: {
          type: 'single-choice',
          answer_field: 'forwarder',
          choices: supported.map((d) => ({
            value: d.kind,
            label: `${d.kind} (${d.workloadKind}/${d.workloadName} in ${d.namespace})`,
            details: `image: ${d.image}, ready: ${d.readyReplicas}`,
          })),
        },
      };
    }
  }

  // Q3: backends — can be multiple, must be non-empty
  if (!session.backends || session.backends.length === 0) {
    const detectedSet = new Set(snapshot.kubectl.backendAgents.map((a) => a.kind));
    const backendDetails: Record<MetricsBackendKind, string> = {
      log10x: 'Log10x-hosted TSDB, used by the public demo. Not offered for customer installs.',
      datadog: 'Datadog metric API (DD-API-KEY auth).',
      elastic: 'Elasticsearch metric ingest API.',
      cloudwatch: 'AWS CloudWatch metric streams.',
      signalfx: 'Splunk Observability (SignalFx) metric ingest API.',
      prometheus: 'Customer-owned Prometheus / Mimir / Thanos remote_write endpoint.',
    };
    return {
      kind: 'ask',
      markdown: askBackends(snapshot.kubectl.backendAgents),
      questionId: 'backends',
      shape: {
        type: 'multi-choice',
        answer_field: 'backends',
        min_items: 1,
        choices: offeredBackendsDetectedFirst(detectedSet).map((b) => {
          const detected = detectedSet.has(b as MetricsBackendKind);
          const detail = backendDetails[b as MetricsBackendKind] ?? '';
          return {
            value: b,
            label: detected ? `${BACKEND_LABEL[b as MetricsBackendKind]} (detected in your cluster)` : BACKEND_LABEL[b as MetricsBackendKind],
            recommended: detected,
            details: detail,
          };
        }),
      },
    };
  }

  // Conflict check: airgapped + log10x in backends — surface, don't auto-resolve
  if (session.airgapped === true && session.backends.includes('log10x')) {
    return {
      kind: 'ask',
      markdown: airgappedLog10xConflict(session.backends),
      questionId: 'airgapped-log10x-conflict',
      shape: {
        type: 'info',
        resolutions: [
          {
            args: { snapshot_id: session.snapshotId, backends: session.backends.filter((b) => b !== 'log10x') },
            description: 'Keep airgapped, drop "log10x" from backends: engine emits only to your own backend(s).',
          },
          {
            args: { snapshot_id: session.snapshotId, airgapped: false },
            description: 'Keep "log10x" in backends and drop airgapped. The log10x-hosted TSDB is for the public demo, and it receives metrics only on a user licence (license_source "signin" or "paste").',
          },
        ],
      },
    };
  }

  // Q4: per-backend credentials — ask for any non-`log10x` backend that
  // doesn't yet have a credential entry in the session. The agent can
  // bundle multiple backends into one answer via `backend_credentials`.
  const backendsNeedingCreds = session.backends.filter(
    (b) => b !== 'log10x' && !(session.backendCredentials?.[b])
  );
  if (backendsNeedingCreds.length > 0) {
    const fields: QuestionFormField[] = [];
    for (const backend of backendsNeedingCreds) {
      const spec = BACKEND_ENV_SPECS[backend];
      if (!spec) continue;
      fields.push({
        name: `backend_credentials.${backend}.secretName`,
        type: 'string',
        description: `Existing Kubernetes Secret holding ${BACKEND_LABEL[backend]} credentials. Expected keys inside: ${spec.secret.map((s) => `\`${s.secretKey}\` (→ ${s.envVar})`).join(', ')}.`,
        required: true,
        default: defaultSecretNameFor(backend),
      });
      for (const p of spec.plain) {
        fields.push({
          name: `backend_credentials.${backend}.plainValues.${p.envVar}`,
          type: 'string',
          description: `${p.envVar} for ${BACKEND_LABEL[backend]}.`,
          required: p.default === undefined,
          default: p.default,
          example: p.placeholder,
        });
      }
    }
    return {
      kind: 'ask',
      markdown: askBackendCredentials(backendsNeedingCreds),
      questionId: 'backend-credentials',
      shape: {
        type: 'form',
        description: `For each non-log10x backend (${backendsNeedingCreds.join(', ')}), provide a Kubernetes Secret name + optional plain-value overrides. The engine reads sensitive values from the Secret at runtime: they never enter values.yaml.`,
        fields,
      },
    };
  }

  // Q5: airgapped — only relevant when backends doesn't already include log10x
  // (if it does, the user has implicitly opted IN to log10x egress and
  // airgapped is moot)
  const hasLog10x = session.backends.includes('log10x');
  if (!hasLog10x && session.airgapped === undefined) {
    return {
      kind: 'ask',
      markdown: askAirgapped(session.backends),
      questionId: 'airgapped',
      shape: { type: 'boolean', answer_field: 'airgapped', default: false },
    };
  }
  // backends includes log10x → silently set airgapped=false so the
  // session is fully determined.
  if (hasLog10x && session.airgapped === undefined) {
    updateWizardSession(session.snapshotId, { airgapped: false });
    session.airgapped = false;
  }

  // Q6 (license source) — IMPLICIT 'builtin'. Not elicited. See the
  // matching block in elicitMissingAnswers() above. Signin / paste / demo
  // remain accessible as explicit `license_source` args; the session
  // merge in executeAdviseInstall resolves the effective source.

  // Q7: when license_source=paste and the JWT hasn't been provided yet,
  // ask for it. (The agent passes it via `license_jwt_paste`, which the
  // session merge folds into `licenseJwt`.)
  if (session.licenseSource === 'paste' && !session.licenseJwt) {
    return {
      kind: 'ask',
      markdown: askLicensePaste(),
      questionId: 'license-paste',
      shape: {
        type: 'string',
        answer_field: 'license_jwt_paste',
        description: 'The JWT string the engine will use to authenticate. Mounted via a Kubernetes Secret at /etc/tenx/license/license.jwt: never written to values.yaml.',
        example: 'eyJhbGciOiJSUzI1NiIs...',
      },
    };
  }

  return { kind: 'render' };
}

/** The existing release a plan would install a second one beside, or undefined. */
function besideRelease(snapshot: DiscoverySnapshot, session: WizardSession): (ExistingRelease & { forwarder: ForwarderKind }) | undefined {
  const forwarder = session.forwarder ?? snapshot.recommendations.existingForwarder;
  if (session.app !== 'receiver' || !forwarder) return undefined;
  const { existing, route } = decideExistingRelease({ ...session, snapshot, forwarder });
  return existing && route === 'beside' && EXISTING_RELEASE_ROUTES[0].forwarders.includes(forwarder) ? { ...existing, forwarder } : undefined;
}

// ── Question renderers ──

function askLogsNamespace(snapshotId: string, existing: ExistingRelease & { forwarder: ForwarderKind }): string {
  const routes = EXISTING_RELEASE_ROUTES.filter((r) => r.forwarders.includes(existing.forwarder));
  const inPlace = routes.some((r) => r.value === 'in-place');
  return [
    '# Install wizard: the logs of the trial',
    '',
    `The Helm release \`${existing.name}\` in \`${existing.namespace}\` already runs this forwarder.${inPlace ? ' The plan can treat it in one of two ways:' : ' The plan treats it this way:'}`,
    '',
    ...routes.map((r) => `- **${r.value}**${r.value === DEFAULT_EXISTING_RELEASE_ROUTE ? ' (default)' : ''}: ${r.label}. ${r.does}`),
    '',
    'Which namespace\'s container logs does the second release read?',
    '',
    `Re-invoke \`log10x_advise_install\` with \`snapshot_id: "${snapshotId}"\` and \`logs_namespace: "<namespace>"\`${inPlace ? ', or with \`existing_release_route: "in-place"\`' : ''}.`,
  ].join('\n');
}

function askApp(snapshot: DiscoverySnapshot): string {
  const detected = snapshot.kubectl.forwarders.filter((f) => f.kind !== 'unknown');
  const fwSummary =
    detected.length === 0
      ? 'No existing forwarder detected in the cluster. Only the dedicated-DaemonSet path applies.'
      : detected.length === 1
      ? `Detected: \`${detected[0].kind}\` in \`${detected[0].namespace}\`.`
      : `Detected ${detected.length} forwarders: ${detected.map((d) => `\`${d.kind}\` (${d.namespace})`).join(', ')}.`;

  const onlyDedicated = detected.length === 0;

  return [
    '# Install wizard: pick a path',
    '',
    fwSummary,
    '',
    `Two ways to install:`,
    '',
    onlyDedicated
      ? `- **(A) Dedicated DaemonSet**: installs a separate fluent-bit DaemonSet (Reporter) that tails container logs and emits cost-attribution metrics. Zero touch to your existing setup.`
      : `- **(A) Dedicated DaemonSet**: installs a separate fluent-bit DaemonSet (Reporter) that tails container logs alongside your existing forwarder. Zero touch to your existing setup. Read-only (metrics + pattern fingerprinting).`,
    onlyDedicated
      ? `- **(B) Plug into existing forwarder**: not available (no forwarder detected).`
      : `- **(B) Plug into existing forwarder**: installs a sidecar (Receiver) inside your existing forwarder. Filters / samples / compacts events in-flight to cut volume.`,
    '',
    `Re-invoke \`log10x_advise_install\` with \`app: "reporter"\` for (A) or \`app: "receiver"\` for (B).`,
  ].join('\n');
}

function noForwarderForReceiver(): string {
  return [
    '# Install wizard: Receiver needs an existing forwarder',
    '',
    'You picked **plug into existing forwarder** (Receiver), but discovery found no forwarder in the cluster.',
    '',
    'Options:',
    '- Switch to the dedicated DaemonSet: re-invoke with `app: "reporter"`.',
    `- Install a forwarder first (${SUPPORTED_FORWARDERS.join(' / ')}), then re-run \`log10x_discover_env\` and \`log10x_advise_install\`.`,
    '- For Linux hosts that run the Splunk Universal Forwarder, re-invoke with `forwarder: "splunk-uf"`.',
  ].join('\n');
}

function unsupportedForwarderForReceiver(unsupported: DetectedForwarder[]): string {
  const kinds = Array.from(new Set(unsupported.map((d) => d.kind))).join(', ');
  return [
    '# Install wizard: Receiver path not supported for your forwarder yet',
    '',
    `Discovery found these forwarders in the cluster: **${kinds}**. The Receiver wizard can install into ${SUPPORTED_FORWARDERS.join(' / ')}, but not into ${kinds}.`,
    '',
    'Options:',
    '- Switch to the dedicated DaemonSet: re-invoke with `app: "reporter"`. The Reporter runs alongside whatever forwarder you have today, zero-touch.',
    `- Add a supported forwarder to the cluster (${SUPPORTED_FORWARDERS.join(' / ')}), then re-run \`log10x_discover_env\` and \`log10x_advise_install\`.`,
  ].join('\n');
}

function askForwarder(detected: DetectedForwarder[]): string {
  return [
    '# Install wizard: pick which forwarder to plug into',
    '',
    `${detected.length} forwarders are running in the cluster. Receiver sidecars into one of them:`,
    '',
    ...detected.map(
      (d) =>
        `- **${d.kind}**: workload \`${d.workloadKind}/${d.workloadName}\` in \`${d.namespace}\` (image \`${d.image}\`, ready ${d.readyReplicas})`
    ),
    '',
    `Re-invoke with \`forwarder: "<kind>"\` to pick one.`,
  ].join('\n');
}

/**
 * Human-readable labels for each supported metrics backend. Keep stable —
 * the picklist UI in MCP hosts (Claude Desktop) renders these verbatim
 * as the option text.
 */
const BACKEND_LABEL: Record<MetricsBackendKind, string> = {
  log10x: 'Log10x-hosted TSDB (public demo)',
  datadog: 'Datadog',
  elastic: 'Elasticsearch',
  cloudwatch: 'AWS CloudWatch',
  signalfx: 'Splunk Observability (SignalFx)',
  prometheus: 'Prometheus (self-hosted)',
};

function askBackends(detectedAgents: DetectedMetricsBackend[]): string {
  const lines: string[] = [];
  lines.push('# Install wizard: where do metrics go?');
  lines.push('');
  lines.push(
    'The Log10x engine publishes event statistics (volumes, cost attribution, pattern fingerprints) and per-pattern enrichments as time-series metrics. We need to know **which TSDB(s) to push them to**: that\'s where the MCP and your dashboards will read them back from.'
  );
  lines.push('');
  lines.push(
    'The metrics go to a TSDB you already run. You can ship the same metrics to **more than one in parallel**, for example Prometheus and Datadog.'
  );
  lines.push('');
  lines.push('Options (pick one or more):');
  lines.push('');

  // Emit every supported backend as its own bullet so MCP-host UIs that
  // auto-render bullet lists as picklists (Claude Desktop, etc.) produce
  // one selectable item per backend. Bundling backends into a prose
  // "Other backends:" line causes those UIs to collapse them into a
  // single "Something else" option, hiding choices.
  const detectedSet = new Set(detectedAgents.map((a) => a.kind));
  for (const kind of offeredBackendsDetectedFirst(detectedSet)) {
    const label = BACKEND_LABEL[kind];
    const annotations: string[] = [];
    if (detectedSet.has(kind)) annotations.push('detected in your cluster');
    const suffix = annotations.length > 0 ? `: ${annotations.join(', ')}` : '';
    lines.push(`- **${label}** (\`${kind}\`)${suffix}`);
  }

  lines.push('');
  const first = offeredBackendsDetectedFirst(detectedSet)[0] ?? 'prometheus';
  lines.push('Re-invoke `log10x_advise_install` with `backends: ["<choice>", ...]`, one or more. Examples:');
  lines.push(`- \`backends: ["${first}"]\`: one backend`);
  lines.push('- `backends: ["prometheus", "datadog"]`: two, side by side');
  return lines.join('\n');
}

function askBackendCredentials(backends: MetricsBackendKind[]): string {
  const lines: string[] = [];
  lines.push('# Install wizard: credentials for your metrics backends');
  lines.push('');
  lines.push(
    'For each backend, the engine needs credentials to authenticate when it pushes metrics. To do that securely **without putting secrets in `values.yaml`**, we wire sensitive env vars via Kubernetes Secrets (`valueFrom.secretKeyRef`): you point us at a Secret name and we mount the keys at runtime.'
  );
  lines.push('');
  lines.push('That way you keep using **whatever Secret-management you already have** (Sealed Secrets, External Secrets, Vault, manual `kubectl create secret`, etc.): we just consume the result. Create or reuse the Secret out-of-band before `helm upgrade`. Per backend, tell the wizard:');
  lines.push('');
  lines.push('- **Secret name**: what to look up in the cluster. Default if you skip: `<backend>-credentials`.');
  lines.push('- **Plain-value overrides**: non-sensitive config like region/URL/namespace. Each has a sensible default; override when needed.');
  lines.push('');

  for (const b of backends) {
    const spec = BACKEND_ENV_SPECS[b];
    if (!spec) continue;
    lines.push(`### ${b}`);
    lines.push('');
    lines.push(`Default secret name: \`${defaultSecretNameFor(b)}\`. Expected keys inside the Secret:`);
    for (const s of spec.secret) {
      lines.push(`  - \`${s.secretKey}\` → mounted as env var \`${s.envVar}\``);
    }
    if (spec.plain.length > 0) {
      lines.push('');
      lines.push('Plain-value env vars (override or accept the default):');
      for (const p of spec.plain) {
        if (p.default !== undefined) {
          lines.push(`  - \`${p.envVar}\` (default: \`${p.default}\`)`);
        } else {
          lines.push(`  - \`${p.envVar}\` (no default: must supply; placeholder: \`${p.placeholder ?? ''}\`)`);
        }
      }
    }
    lines.push('');
  }

  // Show a worked example so the agent has a template for the
  // `backend_credentials` arg shape.
  lines.push('## Re-invoke shape');
  lines.push('');
  lines.push('Pass a `backend_credentials` map keyed by backend, with `secretName` and optional `plainValues`. Example covering the backends asked:');
  lines.push('');
  lines.push('```json');
  const example: Record<string, { secretName: string; plainValues?: Record<string, string> }> = {};
  for (const b of backends) {
    const spec = BACKEND_ENV_SPECS[b];
    if (!spec) continue;
    const plainExample: Record<string, string> = {};
    for (const p of spec.plain) {
      plainExample[p.envVar] = p.default ?? p.placeholder ?? '';
    }
    example[b] = {
      secretName: defaultSecretNameFor(b),
      ...(Object.keys(plainExample).length > 0 ? { plainValues: plainExample } : {}),
    };
  }
  lines.push(JSON.stringify({ backend_credentials: example }, null, 2));
  lines.push('```');
  lines.push('');
  lines.push('You can answer all backends in one call, or one at a time: the wizard remembers what\'s been answered.');
  return lines.join('\n');
}

// There is no askLicenseSource(): the wizard does not surface the
// license-source choice as a question. 'builtin' (no licence; the engine
// runs its built-in Free tier) is the implicit default; signin /
// paste / demo remain accessible via the explicit `license_source` arg on
// advise_install.

function askLicensePaste(): string {
  return [
    '# Install wizard: paste the license JWT',
    '',
    'You picked `license_source: "paste"`. Re-invoke `log10x_advise_install` with `license_jwt_paste: "<your JWT>"` to supply the license JWT. The JWT is what authorizes the engine and what the chart mounts via the license Secret: keep it out of terminal history (the wizard\'s pre-install step uses `--from-literal` but you can switch to `--from-file=<path>` after the fact if needed).',
  ].join('\n');
}

function askAirgapped(backends: MetricsBackendKind[]): string {
  const backendList = backends.map((b) => `\`${b}\``).join(' + ');
  return [
    '# Install wizard: airgapped mode?',
    '',
    `You picked ${backendList} for metrics: all user-owned. The Log10x agents can run **fully airgapped**: nothing sent to log10x.com (no engine telemetry, no online license check, no update probes). Agents emit only to your chosen backends and whatever event destinations you wire.`,
    '',
    'Common request from security teams: clean network-policy story, smoother CISO sign-off.',
    '',
    'Otherwise (default): the agents still emit only to your authorized destinations, but send anonymous engine telemetry to log10x for support diagnostics. Helm chart and docker images still pull from public log10x repos regardless of this choice.',
    '',
    'Re-invoke with `airgapped: true` to enable, or `airgapped: false` to skip and proceed with default.',
  ].join('\n');
}

function airgappedLog10xConflict(backends: MetricsBackendKind[]): string {
  return [
    '# Install wizard: airgapped + log10x is impossible',
    '',
    `You picked \`airgapped: true\` AND included \`"log10x"\` in \`backends\` (\`${backends.map((b) => `"${b}"`).join(', ')}\`). These conflict: airgapped means the engine sends NOTHING to log10x.com, and \`"log10x"\` is the Log10x-hosted TSDB at log10x.com, which serves the public demo.`,
    '',
    'Pick one:',
    `- **Keep airgapped, drop log10x**: re-invoke with \`backends: [${backends.filter((b) => b !== 'log10x').map((b) => `"${b}"`).join(', ') || '"<your-backend>"'}]\` (engine emits only to your own backend(s))`,
    `- **Keep log10x, drop airgapped**: re-invoke with \`airgapped: false\` and a user licence (\`license_source: "signin"\` or \`"paste"\`); on the built-in Free tier the engine still sends nothing to log10x`,
  ].join('\n');
}

/**
 * Whether the user has at least one Auth0 token (access or refresh)
 * stored, given the reason `acquireLicenseForWizard` returned. Used to
 * derive `is_signed_in` for the demo+airgapped envelope: a pasted-API-key
 * user is technically "signed in" by API key but lacks the Auth0 tokens
 * needed to mint a user-scoped license, so we report them as "not signed
 * in" for the purposes of this surface (the actionable next step is the
 * device flow either way).
 */
function hasAuth0TokensForReason(
  reason: NonNullable<WizardSession['licenseReason']>
): boolean {
  switch (reason) {
    case 'signed-in-user':
    case 'refreshed-then-user':
    case 'access-token-expired-no-refresh':
    case 'refresh-failed':
    case 'user-license-fetch-failed':
      return true;
    case 'not-signed-in':
    case 'pasted-key-fallback':
      return false;
  }
}

/**
 * Per-reason markdown line for `signin_required` mode. Maps each demo-
 * fallback reason to a concrete next step the user can act on, instead
  * of the one-size-fits-all "you signed in via pasted API key" message,
  * which is wrong for most fallback reasons.
 */
function signinRequiredReasonMessage(
  reason: AcquireLicenseResult['reason']
): string {
  switch (reason) {
    case 'pasted-key-fallback':
      return `You picked **Sign in** for the license. The wizard saw an existing Log10x API key but no Auth0 tokens (you signed in via pasted API key, which doesn't include the OAuth credentials needed to mint a user-scoped license). Run \`log10x_signin_start\` in your next turn: it opens the device-code browser flow and stores the Auth0 tokens.`;
    case 'not-signed-in':
      return `You picked **Sign in** for the license. The wizard found no Log10x account session: run \`log10x_signin_start\` in your next turn (it opens a browser to auth.log10x.com and exchanges the device-code for an API key + Auth0 tokens).`;
    case 'access-token-expired-no-refresh':
      return `You picked **Sign in** for the license. Your Auth0 access token has expired and there's no refresh token on file to recover with: most likely the prior sign-in was done a while ago and the refresh-token window has lapsed. Run \`log10x_signin_start\` to redo the device flow.`;
    case 'refresh-failed':
      return `You picked **Sign in** for the license. The wizard tried to refresh your Auth0 access token and the refresh call failed (network error, or Auth0 rejected the refresh token). Run \`log10x_signin_start\` to redo the device flow from scratch; if the refresh call keeps failing, that's a sign Auth0 has revoked the session.`;
    case 'user-license-fetch-failed':
      return `You picked **Sign in** for the license. Auth0 sign-in is fine, but the call to \`/api/v1/license\` (the endpoint that mints the user-scoped JWT) errored: typically a transient gateway problem. Re-invoke \`log10x_advise_install\` to retry; if it keeps failing, surface the error to the Log10x team. \`log10x_signin_start\` won't help in this case.`;
    case 'signed-in-user':
    case 'refreshed-then-user':
      // Unreachable: signin_required only fires when isRealUserLicense
      // is false. Conservative default so this never crashes on a
      // future taxonomy change.
      return `You picked **Sign in** for the license, but the wizard couldn't confirm a user-scoped JWT was minted. Run \`log10x_signin_start\` and retry.`;
  }
}

function renderDemoAirgappedWarning(session: WizardSession, isSignedIn: boolean): string {
  const backendList =
    (session.backends ?? []).map((b) => `\`${b}\``).join(' + ') || 'your chosen backend';

  // Pick the intro line by the recorded license-acquire reason when we
  // have one — that gives us "expired refresh", "refresh failed", etc.
  // distinct from the generic "you pasted your key" message. Falls back
  // to the boolean when the reason is absent (e.g. user pasted a JWT
  // they already had and marked it demo).
  const intro = introForReason(session.licenseReason, isSignedIn);

  const signinSuggestion = isSignedIn
    ? `1. **Sign in via the device flow** to upgrade to a user-scoped license (\`log10x_signin_start\`: it'll go through a browser OAuth that gives us the Auth0 tokens we need). Re-invoke this tool afterward. Your \`airgapped: true\` choice is remembered.`
    : `1. **Sign in** for a real license. Call \`log10x_signin_start\`, then re-invoke this tool. Your \`airgapped: true\` choice is remembered.`;

  return [
    '# Install wizard: airgapped + demo license heads-up',
    '',
    `${intro} **The engine refuses to run airgapped on demo / limited licenses**: it logs a warning and downgrades to online mode silently. Manually editing the values file later won't override this; the gate is in the engine.`,
    '',
    '**Two paths forward**:',
    '',
    signinSuggestion,
    `2. **Proceed without airgapped** for now: the agents will still emit only to ${backendList}, just with anonymous engine telemetry going to log10x. Re-invoke with \`airgapped: false\` to confirm.`,
    '',
    "_Your other answers (app, forwarder, backends) are remembered: you don't need to re-pass them._",
  ].join('\n');
}

function introForReason(
  reason: WizardSession['licenseReason'],
  isSignedInFallback: boolean
): string {
  switch (reason) {
    case 'pasted-key-fallback':
      return `You're signed in via pasted API key, but the wizard fell back to an anonymous demo license: pasted-key sign-in doesn't give us the Auth0 access token needed to mint a user-scoped JWT.`;
    case 'not-signed-in':
      return `You're not signed in, so the wizard minted a 14-day anonymous demo JWT.`;
    case 'access-token-expired-no-refresh':
      return `Your Auth0 access token has expired and there's no refresh token on file to recover with, so the wizard fell back to an anonymous demo JWT.`;
    case 'refresh-failed':
      return `The wizard tried to refresh your Auth0 access token and the refresh call failed (network error, or Auth0 rejected the refresh token), so it fell back to an anonymous demo JWT.`;
    case 'user-license-fetch-failed':
      return `Auth0 sign-in succeeded, but the \`/api/v1/license\` call to mint a user-scoped JWT failed (typically a transient gateway error), so the wizard fell back to an anonymous demo JWT.`;
    case 'signed-in-user':
    case 'refreshed-then-user':
    case undefined:
      // Reason absent (or, defensively, a "user license minted" reason
      // that shouldn't appear in this branch). Use the boolean to pick
      // the phrasing.
      return isSignedInFallback
        ? `You're signed in, but the wizard fell back to an anonymous demo license: usually because the sign-in was done via pasted API key, which doesn't give us the Auth0 access token needed to mint a user-scoped JWT.`
        : `You're not signed in, so the wizard minted a 14-day anonymous demo JWT.`;
  }
}

// ── Plan rendering ──

interface RenderPlanResult {
  markdown: string;
  plan: AdvisePlan;
  action: AdviseAction;
}

async function renderInstallPlan(
  snapshot: DiscoverySnapshot,
  session: WizardSession,
  args: AdviseInstallArgs
): Promise<RenderPlanResult> {
  const action: AdviseAction = args.action ?? 'all';
  const lines: string[] = [];

  // Header: summarize the answered choices.
  lines.push(`# Install plan: ${session.app === 'receiver' ? 'Log10x Receiver' : 'Standalone Reporter'}`);
  lines.push('');
  lines.push(renderChoiceSummary(session));
  lines.push('');

  // Demo + airgapped: at this point either the user opted out of
  // airgapped OR signed in. If we still see demo+airgapped together,
  // the engine will downgrade — emit a banner.
  const builtinLicense = session.licenseSource === 'builtin';
  if (!builtinLicense && session.airgapped && session.isDemoLicense) {
    lines.push(
      '> ⚠ Plan emitted with `airgapped: true` and a **demo license**. The engine verifies the license offline, so the pods stay airgapped, but the demo license covers 1 node and expires 14 days after it was minted: an isolated install stops processing when it lapses. Place a user license before then, or re-run with `license_source: "builtin"` to run the engine\'s built-in Free tier instead (up to 10 nodes, no expiry, airgapped).'
    );
    lines.push('');
  }

  // session.app is constrained to 'reporter' | 'receiver' by the schema
  // — defaulting to 'reporter' below is just to satisfy the type-narrower
  // when session.app is undefined (unreachable after Q1 is answered).
  const app = session.app ?? 'reporter';
  // Destination defaults to `mock` — the install wizard no longer asks
  // for a forwarder-event destination (the user's existing forwarder
  // still controls where events go; the overlay is additive with a
  // documented placeholder for them to wire their own destination).
  // A Cribl Worker Group's or Fleet's Receiver compacts for Splunk, through
  // its own Splunk HEC Destination. A Collector Receiver compacts for
  // Splunk when the log destination is Splunk.
  const sessionForwarder = session.forwarder ?? snapshot.recommendations.existingForwarder;
  const splunkLogs = session.logDestination === 'splunk';
  const criblSplunk =
    app === 'receiver' &&
    (sessionForwarder === 'cribl-stream' || sessionForwarder === 'cribl-edge') &&
    (session.logDestination === undefined || splunkLogs);
  const collectorSplunk = app === 'receiver' && sessionForwarder === 'otel-collector' && splunkLogs;
  // A Fluent Bit or Fluentd Receiver compacts for Splunk over HEC with the
  // token written in its values, a placeholder here that the values step names.
  const hecSplunk = app === 'receiver' && (sessionForwarder === 'fluentbit' || sessionForwarder === 'fluentd') && splunkLogs;
  const destination: OutputDestination = criblSplunk || collectorSplunk || hecSplunk ? 'splunk' : 'mock';

  // Receiver values for a Datadog fleet default and a team label, each written
  // only on an engine that declares its options (an undeclared option fails
  // the launch). The Reporter chart pins no engine version, so it gets none.
  const datadogLogs = session.logDestination === 'datadog';
  // A ClickHouse Receiver the rows run holds: limits and totals in lines, the hash on every record.
  const clickhouseRows = session.logDestination === 'clickhouse' && app === 'receiver';
  // An Elasticsearch Receiver the hot-tier run holds: limits in bytes, tenx_hash and utf8Size on every returned record.
  const elasticHotTier = session.logDestination === 'elasticsearch' && app === 'receiver';
  const fleetValues = receiverFleetValues({
    datadog: datadogLogs && app === 'receiver',
    ...(clickhouseRows ? { clickhouseRows: true } : {}),
    ...(elasticHotTier ? { elasticHotTier: true } : {}),
    ...(datadogLogs && app === 'receiver' && session.fleetDefault
      ? {
          fleetDefault: {
            capBytesPerWindowPerNode: session.fleetDefault.capBytesPerWindowPerNode ?? 0,
            ...(session.fleetDefault.capEventsPerWindowPerNode !== undefined
              ? { capEventsPerWindowPerNode: session.fleetDefault.capEventsPerWindowPerNode }
              : {}),
            action: session.fleetDefault.action ?? 'tier_down',
            ...(session.fleetDefault.errorFloor !== undefined ? { errorFloor: session.fleetDefault.errorFloor } : {}),
          },
        }
      : {}),
    ...(session.teamLabel !== undefined ? { teamLabel: session.teamLabel } : {}),
    ...(session.regulatorUnit !== undefined ? { unit: session.regulatorUnit } : {}),
    ...(session.keepCount !== undefined ? { keepCount: session.keepCount } : {}),
    anyOffload:
      session.fleetDefault?.action === 'offload' || Object.values(session.serviceActions ?? {}).includes('offload'),
    ...(app === 'receiver' ? {} : { engineVersion: '' }),
  });

  // The git path's lane (GH_ENABLED pulling log10x/policy/) ships in engine
  // 1.1.146; below it GH_ENABLED pulls test/*.csv and the Receiver would have
  // no policy source.
  const policyGitReady = !!session.policyGit && app === 'receiver' && engineReadsCeiling(fleetValues.engineVersion);
  const plan = await buildReporterPlan({
    snapshot,
    app,
    forwarder: session.forwarder,
    releaseName: session.releaseName,
    namespace: session.namespace,
    existingReleaseRoute: session.existingReleaseRoute,
    logsNamespace: session.logsNamespace,
    // Builtin: no JWT reaches the plan even if an earlier turn stored one,
    // so no Secret step and no licence mount are emitted.
    licenseJwt: builtinLicense ? undefined : session.licenseJwt,
    isDemoLicense: builtinLicense ? undefined : session.isDemoLicense,
    builtinLicense,
    destination,
    backends: session.backends,
    backendCredentials: session.backendCredentials,
    airgapped: session.airgapped,
    ...(criblSplunk ? { optimize: true, cribl: session.cribl as CriblPlanOptions | undefined } : {}),
    ...(collectorSplunk ? { optimize: true, splunk: session.splunk as CollectorSplunkOptions | undefined } : {}),
    ...(hecSplunk ? hecSplunkPlanOptions(session.splunk as SplunkHecOptions | undefined) : {}),
    ...(destination === 'splunk' ? { splunkDeployment: session.splunkDeployment } : {}),
    skipInstall: action === 'verify' || action === 'teardown',
    skipVerify: action === 'install' || action === 'teardown',
    skipTeardown: action === 'install' || action === 'verify',
    ...(app === 'receiver' ? { engineOptions: fleetValues.options, engineEnv: fleetValues.env, ...(policyGitReady ? { policyGit: session.policyGit } : {}) } : {}),
  });
  if (session.teamLabel !== undefined) {
    plan.notes.push(
      ...fleetValues.notes.filter((n) => n.includes('team label')),
      ...(fleetValues.teamLabelWritten ? [`The Receiver reads the team from the pod label \`${session.teamLabel}\` (\`k8sTeamLabel\`); its metrics carry it as \`tenx_team\`.`] : []),
    );
  }
  if (session.policyGit && app === 'receiver' && !policyGitReady) {
    plan.notes.push(
      `The git path for the policy files (policy_git) needs engine ${CEILING_MIN_ENGINE} or later, the first whose GH_ENABLED pulls log10x/policy/; this plan installs ${fleetValues.engineVersion ?? 'an engine whose version is not pinned'}, so the Receiver reads the policy ConfigMap instead.`,
    );
  }
  if (session.logDestination === 'datadog') {
    if (app === 'receiver') {
      plan.notes.push(
        ...fleetValues.notes.filter(
          (n) => n.includes('regulator values') || n.includes('rateReceiverKeepCounts') || n.includes('rateReceiverUnit') || n.includes('budget run'),
        ),
        ...(fleetValues.regulatorValuesWritten
          ? ['The Receiver runs with no warm-up and no share guard, and every level below ERROR has a 0 floor, so a statement over its limit moves from its first window.']
          : []),
        ...(fleetValues.keepCountsWritten
          ? ['Error lines over a limit pass up to a fixed count per statement per node per window, released across the window (`rateReceiverKeepCounts`); the rest take the service\'s action.']
          : []),
      );
      plan.fleetDefault = buildFleetDefaultStep({
        action: session.fleetDefault?.action,
        errorFloor: session.fleetDefault?.errorFloor,
        forwarder: session.forwarder,
        bucket: snapshot.recommendations?.retrieverS3Bucket,
        region: snapshot.aws?.region,
        receiverValues: fleetValues,
        capGiven: (session.fleetDefault?.capBytesPerWindowPerNode ?? 0) > 0,
      });
    } else {
      plan.notes.push(
        'The fleet default routes lines above a limit to Flex or S3, which the Receiver does; the Reporter only reports. Re-run with `app: "receiver"` for that step.'
      );
    }
  }
  // A refused profile or sourcetype leaves the session, so the next call plans without it.
  const profile = session.splunk?.fieldProfile as SplunkFieldProfile | undefined;
  const refusedProfile = Boolean(profile && (hecSplunk ? splunkHecProfileProblem(profile) : COLLECTOR_SPLUNK_REFUSED_PROFILES[profile]));
  const refusedSourcetype = Boolean(session.splunk?.sourcetype && splunkSourcetypeProblem(session.splunk.sourcetype));
  if ((collectorSplunk || hecSplunk) && (refusedProfile || refusedSourcetype)) {
    const kept = { ...session.splunk! };
    if (refusedProfile) delete kept.fieldProfile;
    if (refusedSourcetype) delete kept.sourcetype;
    if (Object.keys(kept).length > 0) updateWizardSession(session.snapshotId, { splunk: kept });
    else updateWizardSession(session.snapshotId, {}, ['splunk']);
  }
  if (session.splunk && !collectorSplunk && !hecSplunk) {
    const msg = 'The `splunk` values apply with `log_destination: "splunk"` to an OpenTelemetry Collector, Fluent Bit or Fluentd Receiver, which this plan is not.';
    if (app === 'receiver' && sessionForwarder === 'otel-collector' && session.logDestination === undefined) {
      plan.blockers.push(`${msg} Re-run with \`log_destination: "splunk"\`, or leave \`splunk\` out.`);
      plan.install = [];
      plan.gitopsExplainer = undefined;
    } else {
      plan.notes.push(msg);
    }
  }
  if (session.splunkDeployment !== undefined && destination !== 'splunk') {
    plan.notes.push('`splunk_deployment` applies to a Receiver plan that compacts for Splunk, which this plan is not.');
  }
  if (splunkLogs && !criblSplunk && !collectorSplunk && !hecSplunk) {
    if (app === 'receiver') {
      plan.blockers.push(
        `log_destination splunk plans the Receiver for Fluent Bit, Fluentd, the OpenTelemetry Collector, Cribl Stream and Cribl Edge, not ${sessionForwarder ?? 'this forwarder'}.`,
      );
      plan.install = [];
      plan.gitopsExplainer = undefined;
    } else {
      plan.notes.push('Compacting for Splunk is a Receiver feature; the Reporter only reports. Re-run with `app: "receiver"` for that install.');
    }
  }
  if (session.logDestination === 'elasticsearch') {
    plan.notes.push(
      ...(elasticHotTier
        ? [
            'The Receiver counts bytes and stamps `tenx_hash` and `utf8Size` (the size its byte limits count) on every record it returns, which the hot-tier run (log10x_setup_recurring `hot_tier_gb`) reads from its indices. Send kept lines to the `tenx-app` alias and `routeState: tier_down` lines to `tenx-tierdown`, with the Elasticsearch frozen-tier recipe from log10x_advise_retriever (`destination: "elasticsearch"`).',
            ...(session.regulatorUnit === 'events' ? ['The hot-tier run writes limits in bytes, so `regulator_unit: "events"` is not written for Elasticsearch.'] : []),
          ]
        : ['The hot-tier run holds lines above a limit off the hot tier, which the Receiver does; the Reporter only reports. Re-run with `app: "receiver"` for that install.']),
    );
  }
  lines.push(renderPlan(plan, action));
  return { markdown: lines.join('\n'), plan, action };
}

function renderChoiceSummary(session: WizardSession): string {
  const rows: string[] = [];
  rows.push(`- **App**: ${session.app === 'receiver' ? 'Receiver (sidecar)' : 'Reporter (standalone DaemonSet)'}`);
  if (session.app === 'receiver' && session.forwarder) {
    rows.push(`- **Forwarder**: \`${session.forwarder}\``);
  }
  const backendList = (session.backends ?? []).map((b) => `\`${b}\``).join(' + ') || 'none chosen';
  rows.push(`- **Metrics backends**: ${backendList}`);
  if (session.airgapped) rows.push(`- **Airgapped**: yes (engine emits only to user-owned backends)`);
  rows.push(`- **License**: ${licenseSummary(session)}`);
  return rows.join('\n');
}

/** One line on what the engine will run on, with the limits as numbers. */
function licenseSummary(session: WizardSession): string {
  if (session.licenseSource === 'builtin') {
    const toLog10x = (session.backends ?? []).includes('log10x')
      ? ' Airgapped means the engine sends nothing to log10x, so the `log10x` metrics backend receives no metrics until the engine is licensed.'
      : '';
    return 'none in the plan. The engine runs its built-in Free tier: up to 10 nodes, no expiry, airgapped. Nothing is minted or stored and no licence Secret is created.' +
      toLog10x +
      ' To license it later, re-run with `license_source: "signin"` or `license_source: "paste"`; the plan then adds the step that creates the licence Secret.';
  }
  if (session.isDemoLicense) {
    return 'anonymous demo JWT: 1 node, expires 14 days after it was minted. Sign in for a user-scoped one, or re-run with `license_source: "builtin"` for the built-in Free tier (up to 10 nodes, no expiry, airgapped).';
  }
  if (session.licenseSource === 'paste') return 'the JWT you pasted, delivered to the engine through a Kubernetes Secret.';
  return 'your user-scoped licence, delivered to the engine through a Kubernetes Secret.';
}

/**
 * Plan options for a Fluent Bit Receiver that compacts for Splunk: the HEC
 * host from `hec_url`, the compact index, and a token placeholder the values
 * step tells the reader to replace.
 */
function hecSplunkPlanOptions(splunk: SplunkHecOptions | undefined): {
  optimize: true;
  splunkHecToken: string;
  outputHost?: string;
  splunk?: SplunkHecOptions;
} {
  let host: string | undefined;
  try {
    host = splunk?.hecUrl ? new URL(splunk.hecUrl).hostname : undefined;
  } catch {
    host = undefined;
  }
  return {
    optimize: true,
    splunkHecToken: '<HEC token>',
    ...(host ? { outputHost: host } : {}),
    ...(splunk ? { splunk } : {}),
  };
}
