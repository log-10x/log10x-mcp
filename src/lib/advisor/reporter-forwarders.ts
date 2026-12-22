/**
 * Per-forwarder Helm install plans for the Log10x Receiver, plus the
 * standalone Reporter chart.
 *
 * Two deployment models live in this file:
 *
 *   1. RECEIVER — a `log10x/edge-10x` sidecar container injected into
 *      the user's existing forwarder pod via a values overlay
 *      (`extraContainers` + `extraVolumes` + per-chart config rewiring).
 *      The forwarder chart is always the UPSTREAM one (no Log10x
 *      repackages). With a licence JWT, the sidecar reads it from a
 *      Kubernetes Secret mounted at `/etc/tenx/license/license.jwt`
 *      via `TENX_LICENSE_FILE`. With none (the default), the overlay
 *      carries no licence env, volume or mount, and the engine runs its
 *      built-in Free tier: up to 10 nodes, no expiry,
 *      airgapped. Each forwarder has a different
 *      config-rewiring shape (Fluent Bit replaces `config:`, OTel
 *      deep-merges `config:`, Vector replaces `customConfig`, Logstash
 *      uses `logstashConfig` + `logstashPipeline`, Fluentd needs a
 *      kustomize post-renderer that emits a sidecar-patch).
 *
 *      Filebeat is the exception: the upstream `elastic/filebeat` chart
 *      exposes no extraContainers/extraVolumes hooks, so it runs the
 *      engine as a child process inside the `filebeat` container via an
 *      image swap to `log10x/filebeat-10x` instead of a sidecar.
 *
 *   2. REPORTER (`STANDALONE_SPEC`) — Log10x's own `log10x/reporter-10x`
 *      chart bundles a fluent-bit + tenx-edge that tail
 *      `/var/log/containers/*.log` in parallel to the user's forwarder.
 *      Read-only, zero-touch. The chart uses a flat values layout with
 *      `log10xLicenseJwt` at the top level and a `tenx:` block ONLY for
 *      engine resource overrides / extraArgs / extraEnv. License
 *      delivery: none by default (chart 1.2.0+ renders no Secret, env or
 *      mount when `log10xLicenseJwt` is empty, and the engine runs its
 *      built-in Free tier), a chart-managed Secret for a demo
 *      or pasted JWT (inlined into `log10xLicenseJwt`), or a
 *      user-supplied Secret via
 *      `licenseSecret.{create:false, existingSecret, secretKey}` for
 *      real (non-demo) licenses.
 *
 * Sources of truth:
 *   - Receiver overlays: mksite/docs/apps/receiver/deploy.md
 *   - Standalone Reporter chart: mksite/docs/apps/reporter/deploy.md
 */

import type {
  ForwarderKind,
  MetricsBackendKind,
  BackendCredentialConfig,
} from '../discovery/types.js';
import { EDGE_MANIFEST_IMAGE, FILEBEAT_MANIFEST_IMAGE } from '../runtime-image.js';
import {
  DEFAULT_AWS_REGION,
  LOG_OUTPUT_DIR,
  accessEnvLines,
  accessMountLines,
  accessValuesBlocks,
  accessVolumeLines,
  cloudwatchLogGroup,
  datadogEndpoint,
  elasticsearchEndpoint,
  logOutputAccess,
  logOutputSteps,
  type LogOutputAccess,
} from './log-destinations.js';
import {
  SPLUNK_HEC_FORWARDER_OPTIONS,
  splunkHecTrailingModules,
  type SplunkHecOptions,
} from './splunk-hec-plan.js';
import { besideDatadogTag, chartFullname, type BesideRelease } from './existing-release.js';
import { criblPlanSteps, fieldProfileModule, type CriblPlanOptions, type CriblProduct } from './cribl.js';
import {
  COLLECTOR_CONTRIB_IMAGE,
  COLLECTOR_SPLUNK_EXPORTER,
  COLLECTOR_SPLUNK_FORWARDER_OPTIONS,
  COLLECTOR_SPLUNK_QUEUE_DIR,
  COLLECTOR_SPLUNK_QUEUE_STORAGE,
  COLLECTOR_SPLUNK_QUEUE_VOLUME,
  collectorSplunkExporter,
  collectorSplunkQueueExtension,
  collectorSplunkPlanSteps,
  collectorSplunkProcessor,
  collectorSplunkTokenEnv,
  collectorSplunkTrailingModules,
} from './collector-splunk.js';
import { splunkHecPrepareStep, splunkResultProbe } from './splunk-hec-plan.js';
import { allExpandedSearch, cloudHec, cloudResultProbe, isSplunkCloud, trialCertificateComment, webProbe } from './splunk-deployment.js';
import type { VerifyProbe } from './types.js';

export type OutputDestination = 'mock' | 'elasticsearch' | 'splunk' | 'datadog' | 'cloudwatch';

/** How a forwarder's helm chart labels its workloads + pods. */
export type SelectorStyle = 'k8s-recommended' | 'legacy-helm';

export interface ForwarderSpec {
  /** Display name. */
  label: string;
  /** The name in running text, after the first mention, when it is shorter than the label. */
  podsOf?: string;
  /**
   * What an upgrade of an existing release does to the release's own config:
   * the parts the plan's values replace, and what follows for its events.
   * `needs` names a setting of the plan that an old version does not have.
   */
  upgrade: { replaces: string; effect: string; needs?: Array<{ setting: string; text: string }> };
  /** One-sentence architecture summary. */
  integrationMode: string;
  /** Helm repo URL. */
  helmRepo: string;
  /** Helm repo alias used in `helm repo add`. */
  helmRepoAlias: string;
  /** Published chart reference (`<alias>/<chart>`). */
  chartRef: string;
  /** Availability of the log10x-repackaged chart. */
  chartAvailability: 'published' | 'wip' | 'upstream-fallback';
  /** Default container image reference (for messaging only). */
  primaryImageHint: string;
  /**
   * Container name that verify probes MUST target — the one running the
   * 10x engine. For the sidecar forwarders (Fluent Bit, Fluentd,
   * Logstash, Vector, OpenTelemetry Collector) this is the separate `log10x`
   * sidecar container injected from `log10x/edge-10x`. For Filebeat —
   * the only embedded forwarder, image-swapped to `log10x/filebeat-10x`
   * — the engine runs as a child process *inside* the `filebeat`
   * container, so this points at `filebeat`.
   */
  primaryContainerName: string;
  /**
   * True when this forwarder uses sidecar mode (a separate 10x
   * container in the pod running `log10x/edge-10x`): Fluent Bit,
   * Fluentd, Logstash, Vector, OpenTelemetry Collector, and the standalone
   * reporter-10x chart (fluent-bit tails, the `tenx` container runs the
   * engine). False only for Filebeat, which is embedded via an image
   * swap to `log10x/filebeat-10x`.
   */
  hasTenxSidecar: boolean;
  /** Label-selector style the chart family uses. */
  selectorStyle: SelectorStyle;
  /** Return the kubectl label selector for a given release. */
  selectorLabel: (releaseName: string) => string;
  /**
   * Render the values.yaml as a SINGLE coherent YAML document.
   *
   * The chart format is unified around the Receiver — every supported
   * forwarder chart deploys the Receiver app and exposes feature flags
   * (`optimize`, `readOnly`) for the two opt-in modes:
   *   - default (neither flag): receive + filter events, emit them in
   *     their original form back through the forwarder.
   *   - optimize=true: receive + filter + losslessly compact (volume
   *     reduction varies by destination and by the events).
   *   - readOnly=true: receive + emit TenXSummary metrics, do NOT write
   *     events back through the forwarder (passive observation).
   *
   * The two flags are mutually exclusive at the chart level (every chart
   * has a `tenx-validate.yaml` template that fails helm install if both
   * are set). The advisor enforces the same invariant upstream.
   *
   * Every chart in the supported set (fluent-bit, fluentd, otel-collector,
   * filebeat, logstash) reads `tenx.optimize` / `tenx.readOnly` directly.
   */
  renderValues: (opts: {
    /**
     * Log10x license JWT — the credential the engine consumes. Fetched
     * from the gateway's `/api/v1/license/demo` (anonymous) or
     * `/api/v1/license` (Auth0-authed) endpoints. Not the same as the
     * MCP's `LOG10X_API_KEY` env var, which is used for MCP↔gateway auth.
     */
    licenseJwt: string;
    /**
     * True when the JWT was minted from the demo endpoint (anonymous,
     * 14-day, transient). Renderers inline the JWT for demo licenses
     * (one-step setup, no Secret to manage). For real (user) licenses
     * the renderer points the chart at an out-of-band Kubernetes Secret
     * that the user creates before `helm upgrade` — the JWT itself is
     * never written into values.yaml.
     */
    isDemoLicense?: boolean;
    /** Name of the Kubernetes Secret holding the real license JWT (when isDemoLicense=false). */
    licenseSecretName?: string;
    /** Key inside the Secret whose value is the JWT (when isDemoLicense=false). */
    licenseSecretKey?: string;
    /**
     * True when the plan carries no licence at all. The engine then runs its
     * built-in Free tier (up to 10 nodes, no expiry,
     * airgapped), and the overlay must name no licence: a TENX_LICENSE_FILE
     * pointing at a file that is not there, or a volume naming a Secret that
     * does not exist, keeps the pod from starting.
     */
    builtinLicense?: boolean;
    releaseName: string;
    /** The namespace of the release, which names its own log files. */
    namespace?: string;
    destination: OutputDestination;
    outputHost?: string;
    /** CloudWatch Logs: the region of the log group. */
    awsRegion?: string;
    splunkHecToken?: string;
    /** Placeholder emitted into `tenx.gitToken`. Defaults to the public-repo no-op string. */
    gitToken?: string;
    /**
     * When true, emit events in compact encoded form (volume reduction
     * varies by destination and by the events). Mutually exclusive with
     * `readOnly`.
     */
    optimize?: boolean;
    /**
     * When true, run the receiver in read-only mode (passive metrics
     * emitter — no events written back through the forwarder). Mutually
     * exclusive with `optimize`.
     */
    readOnly?: boolean;
    /**
     * Metrics backends the engine emits TenXSummary to: the user's own
     * TSDBs. `log10x` (the hosted TSDB behind the public demo) adds no
     * output module here and appears only when passed explicitly. Backends
     * are wired via `tenx.extraArgs` (`@run/output/metric/<b>`)
     * and `tenx.extraEnv` (vendor-specific env vars).
     */
    backends?: MetricsBackendKind[];
    /**
     * Per-backend credential configuration (secret name + plain-value
     * overrides). The wizard collects these from the user; if a backend
     * is selected but no entry exists here, the renderer falls back to
     * `<backend>-credentials` for the secret name and the per-backend
     * defaults/placeholders for plain values.
     */
    backendCredentials?: Partial<Record<MetricsBackendKind, BackendCredentialConfig>>;
    /**
     * When true, the engine runs fully airgapped. For the standalone
     * Reporter chart this is the top-level `airgapped: true` value;
     * for Receiver inline overlays it's the `TENX_AIRGAPPED=true` env
     * var on the engine sidecar.
     */
    airgapped?: boolean;
    /**
     * How the helm command lands. Per-forwarder renderers branch on
     * this to emit either a full chart values file (fresh-release —
     * Reporter or Receiver with no existing release detected) or a
     * minimal overlay containing ONLY the keys the receiver adds or
     * replaces on top of the user's existing chart values
     * (upgrade-existing — canonical Receiver path; the helm command uses
     * --reuse-values to keep the user's existing config intact beneath
     * the overlay).
     *
     * Most receiver overlays (fluentbit, otel, vector, logstash) are
     * minimal already — they only declare extraContainers, extraVolumes,
     * and the config block. They render the same shape regardless of
     * mode. Only fluentd needs branched output (the kustomize-post-
     * renderer chart's values vary substantially between fresh-deploy
     * and overlay-on-existing).
     */
    installMode?: 'upgrade-existing' | 'fresh-release';
    /**
     * Receiver only: engine options after the app, in order (the fleet
     * default, the team label, the Datadog hash field). A later value wins
     * over the app's config.
     */
    engineOptions?: Array<[string, string]>;
    /** Receiver only: env vars on the engine container (`outputOffload`). */
    engineEnv?: Array<[string, string]>;
    /** Receiver only: pull the policy files from git instead of the ConfigMap. */
    policyGit?: PolicyGitDelivery;
    /** Cribl Stream and Cribl Edge only: the Splunk values the plan carries. */
    cribl?: CriblPlanOptions;
    /** Collector compacting for Splunk: the HEC URL, compact index and field profile. */
    splunk?: SplunkHecOptions;
    /** Fluent Bit and Fluentd: the release this one runs beside, and the namespace it reads. */
    beside?: BesideRelease;
  }) => string;
  /**
   * Optional: extra files to emit alongside the values.yaml. Used by
   * forwarders whose sidecar pattern requires more than a single
   * values file — the Fluentd receiver overlay emits a kustomize
   * post-renderer directory (`tenx-kustomize/{kustomization.yaml,
   * sidecar-patch.yaml, post-render.sh, post-render.cmd}`) alongside
   * its values file. Returning [] is equivalent to omitting the field.
   *
   * Paths are relative to the working directory the user runs
   * `helm upgrade` from. The shell-shim file must declare
   * `executable: true` so the renderer surfaces a chmod hint AND the
   * AdvisePlanSummary surfaces `install_requires_chmod=true`.
   */
  renderExtraFiles?: (opts: {
    releaseName: string;
    namespace: string;
    destination?: OutputDestination;
    optimize?: boolean;
    airgapped?: boolean;
    licenseSecretName: string;
    licenseSecretKey: string;
    /** No licence: the patch carries no licence env, volume or mount. */
    builtinLicense?: boolean;
    /**
     * Receiver only: engine options after the app, in order (the fleet
     * default, the team label, the Datadog hash field). A later value wins
     * over the app's config.
     */
    engineOptions?: Array<[string, string]>;
    /** Receiver only: env vars on the engine container (`outputOffload`). */
    engineEnv?: Array<[string, string]>;
    /** Receiver only: pull the policy files from git instead of the ConfigMap. */
    policyGit?: PolicyGitDelivery;
    /** Compacting for Splunk: the field profile is the engine's last argument. */
    splunk?: SplunkHecOptions;
    /** Fluentd: the release this one runs beside. */
    beside?: BesideRelease;
  }) => import('./types.js').PlanFile[];
  /**
   * Optional: extra command-line flags appended to the
   * `helm upgrade --install` invocation. Used by the Fluentd overlay
   * to add `--post-renderer ./tenx-kustomize/post-render.sh`.
   * Returning [] is equivalent to omitting.
   */
  extraHelmFlags?: (opts: { releaseName: string; namespace: string }) => string[];
  /**
   * Optional: commands to run BEFORE `helm upgrade` (within the
   * install step). Used by the Fluentd overlay to chmod
   * the post-render shim. Returning [] is equivalent to omitting.
   */
  extraInstallCommands?: (opts: { releaseName: string; namespace: string }) => string[];
  /**
   * Optional: steps after the rollout, for configuration that lives outside
   * the cluster (the Cribl objects on the Leader, the Splunk indexes).
   */
  postInstallSteps?: (opts: { cribl?: CriblPlanOptions; releaseName: string; namespace: string }) => import('./types.js').PlanStep[];
  /** Optional: steps before the values are written, such as Splunk and the HEC token Secret. */
  preInstallSteps?: (opts: {
    releaseName: string;
    namespace: string;
    destination: OutputDestination;
    outputHost?: string;
    awsRegion?: string;
    optimize?: boolean;
    installMode?: 'upgrade-existing' | 'fresh-release';
    splunk?: SplunkHecOptions;
    /** Fluent Bit and Fluentd: the release this one runs beside. */
    beside?: BesideRelease;
  }) => import('./types.js').PlanStep[];
  /** Verify probes — commands that, collectively, prove data is flowing. */
  verifyProbes: (opts: {
    releaseName: string;
    namespace: string;
    destination: OutputDestination;
    /** True when the install enabled encoded output (see renderValues.optimize). */
    optimize?: boolean;
    /** True when the install enabled read-only mode (no return loop). */
    readOnly?: boolean;
    /** Splunk options; the compact index names what the Splunk result probe reads. */
    splunk?: SplunkHecOptions;
  }) => Array<{
    name: string;
    question: string;
    commands: string[];
    expectOutput?: string;
    timeoutSec?: number;
  }>;
}

const DEFAULT_GIT_TOKEN = 'public-repo-no-token-needed';

const MOCK_OUTPUT_NOTE =
  '# Mock output: prints each event to the forwarder stdout with a [TENX-MOCK] prefix so `kubectl logs | grep TENX-MOCK` can deterministically verify the pipeline.';

// ── Shared helpers ──

/**
 * Render `tenx.optimize` / `tenx.readOnly` lines as nested YAML under
 * the existing `tenx:` block. Every chart accepts these flags directly
 * (fluent-bit, fluentd, otel-collector, filebeat, logstash);
 * the chart's `tenx-validate.yaml` template fails install if both are
 * true at once, so the advisor enforces the same invariant upstream.
 * Emits one line per truthy flag at 2-space indent; emits nothing when
 * both are false (chart defaults are false).
 */
function renderTenxFeatureFlags(opts: { optimize?: boolean; readOnly?: boolean }): string {
  const lines: string[] = [];
  if (opts.optimize) lines.push('  optimize: true');
  if (opts.readOnly) lines.push('  readOnly: true');
  return lines.length === 0 ? '' : '\n' + lines.join('\n');
}

/**
 * Per-backend env-var contract — what the engine's metric output module
 * reads from the container env. Sourced verbatim from
 * `config/pipelines/run/output/metric/<backend>/config.yaml`. If the
 * engine changes a name, update it HERE — the wizard, the renderer,
 * and the elicitation form all key off this spec.
 *
 * Two classes of env vars:
 *   - `secret`: sensitive (API keys, tokens, passwords) — emitted as
 *     `valueFrom.secretKeyRef` so they're pulled from a k8s Secret.
 *   - `plain`: non-sensitive (URLs, regions, namespaces) — emitted as
 *     direct `value:` strings.
 *
 * Each `plain` entry can have a `default` (engine has a sensible
 * fallback if the user doesn't override) or a `placeholder` (user
 * MUST supply a value; the renderer emits a `<TODO>`-style marker so
 * `helm upgrade` doesn't silently install with garbage).
 */
export interface BackendEnvSpec {
  /** Sensitive env vars sourced via `valueFrom.secretKeyRef`. */
  secret: Array<{ envVar: string; secretKey: string }>;
  /** Non-sensitive env vars sourced via plain `value:`. */
  plain: Array<{ envVar: string; default?: string; placeholder?: string }>;
}

/**
 * Metric backends the edge image cannot load, so no render adds them. The
 * Receiver overlays and the standalone Reporter chart both run log10x/edge-10x
 * (helm-charts charts/reporter/values.yaml).
 * - elastic: the edge image does not ship ElasticMetricRegistryFactory; the
 *   hot-tier run reads sizes from the Receiver's indices.
 * - cloudwatch: the edge image does not link CloudWatchMetricRegistryFactory.
 * - signalfx: config ships no pipelines/run/output/metric/signalfx module.
 */
export const EDGE_UNLOADABLE_BACKENDS: ReadonlySet<MetricsBackendKind> = new Set<MetricsBackendKind>(['elastic', 'cloudwatch', 'signalfx']);

export const BACKEND_ENV_SPECS: Partial<Record<MetricsBackendKind, BackendEnvSpec>> = {
  // datadog — `config/pipelines/run/output/metric/datadog/config.yaml`
  // reads DD_API_KEY (required) + DD_SITE (defaults to us5.datadoghq.com
  // inside the engine config). The output posts distributions with the API
  // key alone, so no Application key, which can read the account, goes on
  // the engine pods.
  datadog: {
    secret: [
      { envVar: 'DD_API_KEY', secretKey: 'api-key' },
    ],
    plain: [{ envVar: 'DD_SITE', default: 'us5.datadoghq.com' }],
  },

  // elastic — `config/pipelines/run/output/metric/elastic/config.yaml`
  // reads ELASTICSEARCH_HOST + ELASTIC_API_KEY. The engine config also
  // accepts basic auth via ELASTIC_USERNAME/PASSWORD; the wizard surfaces
  // the API-key path only.
  elastic: {
    secret: [{ envVar: 'ELASTIC_API_KEY', secretKey: 'api-key' }],
    plain: [
      { envVar: 'ELASTICSEARCH_HOST', placeholder: '<https://your-elastic-host:9200>' },
    ],
  },

  // cloudwatch — engine config reads AWS_ACCESS_KEY_ID +
  // AWS_SECRET_ACCESS_KEY + CW_NAMESPACE. The engine module has no IRSA
  // path, so credentials are static-only.
  cloudwatch: {
    secret: [
      { envVar: 'AWS_ACCESS_KEY_ID', secretKey: 'access-key-id' },
      { envVar: 'AWS_SECRET_ACCESS_KEY', secretKey: 'secret-access-key' },
    ],
    plain: [{ envVar: 'CW_NAMESPACE', placeholder: '<your-cloudwatch-namespace>' }],
  },

  // prometheus (remote-write) — engine reads PROMETHEUS_REMOTE_WRITE_URL
  // + USERNAME + PASSWORD. The URL has a localhost default but the
  // wizard treats it as user-required (no sensible cluster-wide default).
  prometheus: {
    secret: [
      { envVar: 'PROMETHEUS_REMOTE_WRITE_USERNAME', secretKey: 'username' },
      { envVar: 'PROMETHEUS_REMOTE_WRITE_PASSWORD', secretKey: 'password' },
    ],
    plain: [
      { envVar: 'PROMETHEUS_REMOTE_WRITE_URL', placeholder: '<https://your-prom/api/v1/write>' },
    ],
  },

// log10x intentionally not listed — the SaaS path uses the license
// JWT + the chart default; no extra env vars needed.
};

/** Default Secret name for a given backend when the wizard doesn't override. */
export function defaultSecretNameFor(kind: MetricsBackendKind): string {
  return `${kind}-credentials`;
}

/**
 * Render the `tenx.extraArgs` + `tenx.extraEnv` blocks that wire up
 * the user's metrics backends (`log10x` adds no module) and
 * the `TENX_AIRGAPPED` env var for Receiver inline overlays.
 *
 * Emits nothing when there's nothing to add (no non-log10x backend and
 * not airgapped). Always emits 2-space-indented YAML to nest under
 * `tenx:`.
 *
 * `log10x` is the chart default and the chart already wires that
 * pipeline, so `@run/output/metric/log10x` is never emitted. Only
 * NON-log10x backends get an extraArg.
 *
 * Sensitive env vars are rendered as `valueFrom.secretKeyRef` referencing
 * the user-supplied (or default `<backend>-credentials`) Secret. The user
 * creates the Secret out-of-band before `helm upgrade`.
 *
 * The `airgappedAsEnvVar` flag is true for Receiver inline overlays
 * (engine reads `TENX_AIRGAPPED`) and false for the standalone Reporter
 * chart (which has a top-level `airgapped:` value instead).
 */
function renderTenxExtraArgsAndEnv(opts: {
  backends?: MetricsBackendKind[];
  backendCredentials?: Partial<Record<MetricsBackendKind, BackendCredentialConfig>>;
  airgapped?: boolean;
  airgappedAsEnvVar: boolean;
}): string {
  const nonLog10xBackends = (opts.backends ?? []).filter((b) => b !== 'log10x' && !EDGE_UNLOADABLE_BACKENDS.has(b));
  const lines: string[] = [];

  if (nonLog10xBackends.length > 0) {
    lines.push('  extraArgs:');
    for (const b of nonLog10xBackends) {
      lines.push(`    - "@run/output/metric/${b}"`);
    }
  }

  const envLines: string[] = [];
  for (const b of nonLog10xBackends) {
    const spec = BACKEND_ENV_SPECS[b];
    if (!spec) continue;
    const creds = opts.backendCredentials?.[b];
    const secretName = creds?.secretName ?? defaultSecretNameFor(b);
    const plainOverrides = creds?.plainValues ?? {};

    // Sensitive env vars — valueFrom.secretKeyRef.
    for (const s of spec.secret) {
      envLines.push(`    - name: ${s.envVar}`);
      envLines.push(`      valueFrom:`);
      envLines.push(`        secretKeyRef:`);
      envLines.push(`          name: ${secretName}`);
      envLines.push(`          key: ${s.secretKey}`);
    }
    // Plain env vars — direct `value:` strings.
    for (const p of spec.plain) {
      const v = plainOverrides[p.envVar] ?? p.default ?? p.placeholder ?? '';
      envLines.push(`    - name: ${p.envVar}`);
      envLines.push(`      value: "${v}"`);
    }
  }
  if (opts.airgapped && opts.airgappedAsEnvVar) {
    envLines.push(`    - name: TENX_AIRGAPPED`);
    envLines.push(`      value: "true"`);
  }
  if (envLines.length > 0) {
    lines.push('  extraEnv:');
    lines.push(...envLines);
  }

  return lines.length === 0 ? '' : '\n' + lines.join('\n');
}

/** k8s-recommended selector: `app.kubernetes.io/instance=<release>`. */
function k8sRecommendedSelector(releaseName: string): string {
  return `app.kubernetes.io/instance=${releaseName}`;
}

/** Legacy helm (elastic-style): `app=<release>-<chart>,release=<release>`. */
function legacyElasticSelector(releaseName: string, chartSubstring: string): string {
  return `app=${releaseName}-${chartSubstring},release=${releaseName}`;
}

// ── Shared sidecar overlay ──

/**
 * Renders the `extraContainers[log10x]` + `extraVolumes[tenx-license]`
 * block that every Receiver overlay needs. Per-forwarder specs supply
 * the engine launch args (`@run/input/forwarder/<kind>` + `@apps/receiver`
 * + optional `receiverOptimize true` for compact mode) and call this
 * helper to emit the shared sidecar shape consistently.
 *
 * Indentation: emits each line with no leading indent. Callers paste
 * it at column 0 of the values overlay. The two top-level keys it emits
 * are `extraContainers:` and `extraVolumes:`.
 *
 * License delivery: with a JWT, always via the Secret-mounted file
 * pattern (`TENX_LICENSE_FILE=/etc/tenx/license/license.jwt`). For demo
 * licenses the caller's pre-install step still has to create the Secret,
 * since there is no "inline JWT" path for the Receiver. The chart values
 * belong to the user's upstream chart, which interprets no
 * Log10x-specific top-level field. With `builtinLicense`, the block
 * carries no licence env, no volumeMounts and no extraVolumes, and the
 * engine runs its built-in Free tier.
 */
/** Name of the policy ConfigMap the engine's kubernetes pull lane reads
 * (matches the engine's $K8S_CONFIGMAP default and configure_engine's
 * kubectl_configmap_name default). */
export const POLICY_CONFIGMAP_NAME = 'log10x-action-intent';

/**
 * Key of the policy ConfigMap that records the unit the Receiver counts in
 * (`events` or `bytes`), written by the install. The budget run writes limits
 * in events and refuses a Receiver whose unit this key does not say is events.
 */
export const REGULATOR_UNIT_KEY = 'regulator-unit';

/** The folder of the policy repo the engine's git pull reads the four policy files from. */
export const POLICY_GIT_DIR = 'log10x/policy';
/** The branch the budget run commits to and the engine pulls (GH_BRANCH). */
export const POLICY_GIT_BRANCH_DEFAULT = 'log10x-policy';

/** The git path for the policy files: a repo the engine pulls with GH_ENABLED. */
export interface PolicyGitDelivery {
  /** owner/name on GitHub (GH_REPO). */
  repo: string;
  /** The dedicated branch (GH_BRANCH). */
  branch: string;
  /** Secret holding GH_TOKEN, a PAT with Contents read (write for the seed). */
  tokenSecretName: string;
}

/**
 * Seed the four policy files on the pulled branch BEFORE the Receiver starts:
 * the first pull stops on a missing folder and a sync refreshes only files
 * that pull found, so every file must exist, each with a no-op row. Files
 * already there are kept (a re-install never resets the budget run's rows);
 * `regulator-unit` records the unit this install counts in.
 */
export function renderPolicyGitSeedCommands(git: PolicyGitDelivery, unit: 'bytes' | 'events'): string {
  const dir = POLICY_GIT_DIR;
  const seed: Array<[string, string]> = [
    ['caps.csv', 'container,cap\\ntenx-seed,1::install seed'],
    ['actions.csv', 'container,action\\ntenx-seed,pass::install seed'],
    ['totals.csv', 'container,total\\ntenx-seed,1::install seed'],
    ['config-generation.csv', 'key,value\\ngeneration,seed'],
  ];
  // The token travels as a per-command header, never in a remote URL or a
  // git config file, and the clone is removed on exit.
  const auth = '-c "http.https://github.com/.extraheader=$AUTH"';
  return [
    `# needs GH_TOKEN exported: a PAT with Contents write on ${git.repo}`,
    `set -euo pipefail`,
    `AUTH="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 | tr -d '\\n')"`,
    `SEED=$(mktemp -d)`,
    `trap 'rm -rf "$SEED"' EXIT`,
    `git ${auth} clone --quiet "https://github.com/${git.repo}.git" "$SEED"`,
    `cd "$SEED"`,
    `if git ${auth} ls-remote --exit-code --heads origin ${git.branch} >/dev/null; then git ${auth} fetch --quiet origin ${git.branch} && git checkout --quiet -B ${git.branch} FETCH_HEAD; else git checkout --quiet -b ${git.branch}; fi`,
    `mkdir -p ${dir}`,
    ...seed.map(([f, body]) => `[ -f ${dir}/${f} ] || printf '${body}\\n' > ${dir}/${f}`),
    `printf '${unit}\\n' > ${dir}/${REGULATOR_UNIT_KEY}`,
    `git add ${dir}`,
    `git -c user.name=log10x-install -c user.email=install@log10x.com commit --quiet -m "log10x: seed the policy files" || true`,
    `git ${auth} push --quiet origin ${git.branch}`,
  ].join('\n');
}

/**
 * Engine-policy pull env for the receiver container: activates the engine's
 * kubernetes ConfigMap lane (K8S_ENABLED, gated off by default engine-side)
 * and points the regulator's lookup files at the pull driver's stable
 * destination `${java.io.tmpdir}/tenx/kubernetes/<ns>/<cm>/`.
 *
 * K8S_NAMESPACE comes from the downward API so the paths track the pod's
 * real namespace; `$(K8S_NAMESPACE)` in the file paths is Kubernetes
 * dependent-env interpolation (order matters: the fieldRef entry must come
 * first). CAP_LOOKUP_FILE must be explicit — the engine ships it unset so
 * receivers boot with no policy; setting it is what arms the cap variant
 * once the pull lane materializes the seeded files (see
 * renderPolicyConfigMapManifest: the pull crashes a launch on a MISSING
 * ConfigMap, and the lookup loader refuses a rows-less CSV, so the wizard
 * seeds both files with a no-op `tenx-seed` row).
 *
 * Engines older than the config release that enables the kubernetes lane
 * ignore K8S_ENABLED entirely — these vars are inert there, and the
 * regulator keeps running capless exactly as before.
 *
 * `indent` is the leading whitespace of each `- name:` line.
 */
export function renderPolicyPullEnvLines(indent: string, git?: PolicyGitDelivery): string[] {
  const i2 = indent + '  ';
  if (git) {
    // The git path: the engine pulls log10x/policy/*.csv from the branch, and
    // with GH_ENABLED its four lookup files default to that folder, so no
    // lookup-file env is written here.
    return [
      `${indent}- name: GH_ENABLED`,
      `${i2}value: "true"`,
      `${indent}- name: GH_REPO`,
      `${i2}value: "${git.repo}"`,
      `${indent}- name: GH_BRANCH`,
      `${i2}value: "${git.branch}"`,
      `${indent}- name: GH_TOKEN`,
      `${i2}valueFrom:`,
      `${i2}  secretKeyRef:`,
      `${i2}    name: ${git.tokenSecretName}`,
      `${i2}    key: GH_TOKEN`,
    ];
  }
  const base = `/tmp/tenx/kubernetes/$(K8S_NAMESPACE)/${POLICY_CONFIGMAP_NAME}`;
  return [
    `${indent}- name: K8S_NAMESPACE`,
    `${i2}valueFrom:`,
    `${i2}  fieldRef:`,
    `${i2}    fieldPath: metadata.namespace`,
    `${indent}- name: K8S_ENABLED`,
    `${i2}value: "true"`,
    `${indent}- name: K8S_CONFIGMAP`,
    `${i2}value: ${POLICY_CONFIGMAP_NAME}`,
    `${indent}- name: CAP_LOOKUP_FILE`,
    `${i2}value: ${base}/caps.csv`,
    `${indent}- name: ACTION_LOOKUP_FILE`,
    `${i2}value: ${base}/actions.csv`,
    `${indent}- name: CONFIG_GENERATION_FILE`,
    `${i2}value: ${base}/config-generation.csv`,
    `${indent}- name: TOTAL_LOOKUP_FILE`,
    `${i2}value: ${base}/totals.csv`,
  ];
}

/**
 * Seed manifest for the policy ConfigMap + the RBAC read grant, applied as
 * a pre-install step on every Receiver install.
 *
 * Why a seed (both facts probed live against the engine):
 *   - the kubernetes pull's FIRST fetch runs on the launch thread and a
 *     missing ConfigMap aborts startup by design;
 *   - the lookup loader refuses a zero-byte AND a header-only CSV, so each
 *     seeded file carries one no-op `tenx-seed` row (matches no container:
 *     cap 1 on a nonexistent key regulates nothing).
 * configure_engine merges real policy over the seed and drops the seed row
 * once real rows land.
 *
 * The Role grants `get` on this ONE ConfigMap; the binding covers every
 * ServiceAccount in the namespace because the forwarder chart's SA name
 * varies per chart and the grant is read-only on a single object.
 */
export function renderPolicyConfigMapManifest(namespace: string, unit: 'bytes' | 'events' = 'bytes'): string {
  return `apiVersion: v1
kind: ConfigMap
metadata:
  name: ${POLICY_CONFIGMAP_NAME}
  namespace: ${namespace}
  labels:
    app.kubernetes.io/managed-by: log10x-mcp
    app.kubernetes.io/component: engine-policy
data:
  caps.csv: |
    container,cap
    tenx-seed,1::install seed
  actions.csv: |
    container,action
    tenx-seed,pass::install seed
  totals.csv: |
    container,total
    tenx-seed,1::install seed
  config-generation.csv: |
    key,value
    generation,seed
  ${REGULATOR_UNIT_KEY}: ${unit}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: log10x-policy-reader
  namespace: ${namespace}
rules:
  - apiGroups: [""]
    resources: ["configmaps"]
    resourceNames: ["${POLICY_CONFIGMAP_NAME}"]
    verbs: ["get"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: log10x-policy-reader
  namespace: ${namespace}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: log10x-policy-reader
subjects:
  - apiGroup: rbac.authorization.k8s.io
    kind: Group
    name: system:serviceaccounts:${namespace}
`;
}

/** YAML list items for engine options, at the given indent, quoted. */
function engineOptionArgLines(indent: string, options: Array<[string, string]> | undefined): string[] {
  const out: string[] = [];
  for (const [k, v] of options ?? []) out.push(`${indent}- ${yamlQuoted(k)}`, `${indent}- ${yamlQuoted(v)}`);
  return out;
}

/** A YAML double-quoted scalar: a JSON string is one, with `"` and `\` escaped. */
function yamlQuoted(v: string): string {
  return JSON.stringify(v);
}

/** `- name:` / `value:` env entries at the given indent. */
function engineEnvLines(indent: string, env: Array<[string, string]> | undefined): string[] {
  const out: string[] = [];
  for (const [k, v] of env ?? []) out.push(`${indent}- name: ${k}`, `${indent}  value: ${yamlQuoted(v)}`);
  return out;
}

/**
 * Options to append after the destination's own: the caller's, less any the
 * destination already sets (the Datadog hash field appears once).
 */
function extraEngineOptions(
  destination: OutputDestination | undefined,
  options: Array<[string, string]> | undefined,
): Array<[string, string]> {
  const own = new Set(destinationEngineOptions(destination).map(([k]) => k));
  return (options ?? []).filter(([k]) => !own.has(k));
}

/**
 * The destination gets the events the forwarder would send without the
 * Receiver, with the same boundaries: joining lines is the forwarder's job.
 */
const KEEP_EVENT_BOUNDARIES = SPLUNK_HEC_FORWARDER_OPTIONS;

interface Log10xSidecarOptions {
  /** Forwarder kind used in the engine's `@run/input/forwarder/<kind>` arg. */
  forwarderKind: 'fluentbit' | 'fluentd' | 'otel-collector' | 'vector' | 'logstash';
  /** When true, append `receiverOptimize true` to the engine args. */
  optimize?: boolean;
  /**
   * When true, append the three options the Log10x App needs to expand every
   * event exactly: no back-references, timestamps read in UTC, one timestamp slot.
   */
  splunkAppOptions?: boolean;
  /** The output destination; its engine options (destinationEngineOptions) join the args. */
  destination?: OutputDestination;
  /** When true, append `TENX_AIRGAPPED=true` to the sidecar env. */
  airgapped?: boolean;
  /** Name of the Kubernetes Secret holding the license JWT. */
  licenseSecretName: string;
  /** Key inside the Secret whose value is the JWT. */
  licenseSecretKey: string;
  /** No licence: emit no licence env, volume or mount. */
  builtinLicense?: boolean;
  /** Metrics backends; each non-log10x one gets its output module and env. */
  backends?: MetricsBackendKind[];
  backendCredentials?: Partial<Record<MetricsBackendKind, BackendCredentialConfig>>;
  /** Engine options after the app, in order. */
  engineOptions?: Array<[string, string]>;
  /** Env vars on the engine container. */
  engineEnv?: Array<[string, string]>;
  policyGit?: PolicyGitDelivery;
  /** Options the forwarder needs, after the destination's own. */
  forwarderOptions?: Array<[string, string]>;
  /** Modules loaded last, such as a field profile, so their values win. */
  trailingModules?: string[];
  /** More pod volumes, as `extraVolumes` list items. */
  podVolumes?: string;
  /** Values blocks for the forwarder container, after the pod volumes. */
  forwarderBlocks?: string;
}

/** The engine container's args and env lines, each list item at six spaces. */
function log10xSidecarArgsAndEnv(opts: Log10xSidecarOptions): { argLines: string[]; envLines: string[] } {
  const nonLog10xBackends = (opts.backends ?? []).filter((b) => b !== 'log10x' && !EDGE_UNLOADABLE_BACKENDS.has(b));
  const argLines: string[] = [
    `      - "@run/input/forwarder/${opts.forwarderKind}"`,
    `      - "@apps/receiver"`,
    ...nonLog10xBackends.map((b) => `      - "@run/output/metric/${b}"`),
  ];
  if (opts.optimize) {
    argLines.push(`      - "receiverOptimize"`);
    argLines.push(`      - "true"`);
  }
  if (opts.optimize && opts.splunkAppOptions) {
    for (const [k, v] of SPLUNK_APP_OPTIONS) {
      argLines.push(`      - "${k}"`);
      argLines.push(`      - "${v}"`);
    }
  }
  for (const [k, v] of destinationEngineOptions(opts.destination)) {
    argLines.push(`      - "${k}"`);
    argLines.push(`      - "${v}"`);
  }
  const forwarderOptions = opts.forwarderOptions ?? [];
  argLines.push(...engineOptionArgLines('      ', forwarderOptions));
  if (!forwarderOptions.some(([k]) => k === 'groupJoinLines')) argLines.push(...engineOptionArgLines('      ', KEEP_EVENT_BOUNDARIES));
  argLines.push(...engineOptionArgLines('      ', extraEngineOptions(opts.destination, opts.engineOptions)));
  for (const m of opts.trailingModules ?? []) argLines.push(`      - ${yamlQuoted(m)}`);
  const envLines: string[] = opts.builtinLicense
    ? []
    : [
        `      - name: TENX_LICENSE_FILE`,
        `        value: /etc/tenx/license/license.jwt`,
      ];
  if (opts.airgapped) {
    envLines.push(`      - name: TENX_AIRGAPPED`);
    envLines.push(`        value: "true"`);
  }
  // Same env the Reporter path renders (renderTenxExtraArgsAndEnv): secret
  // keys by secretKeyRef, the rest as plain values. Without it a sidecar
  // plan asked for `backends: ["prometheus"]` carried no remote-write URL.
  for (const b of nonLog10xBackends) {
    const spec = BACKEND_ENV_SPECS[b];
    if (!spec) continue;
    const creds = opts.backendCredentials?.[b];
    const secretName = creds?.secretName ?? defaultSecretNameFor(b);
    const plainOverrides = creds?.plainValues ?? {};
    for (const sec of spec.secret) {
      envLines.push(`      - name: ${sec.envVar}`);
      envLines.push(`        valueFrom:`);
      envLines.push(`          secretKeyRef:`);
      envLines.push(`            name: ${secretName}`);
      envLines.push(`            key: ${sec.secretKey}`);
    }
    for (const pl of spec.plain) {
      const v = plainOverrides[pl.envVar] ?? pl.default ?? pl.placeholder ?? '';
      envLines.push(`      - name: ${pl.envVar}`);
      envLines.push(`        value: "${v}"`);
    }
  }
  envLines.push(...renderPolicyPullEnvLines('      ', opts.policyGit));
  envLines.push(...engineEnvLines('      ', opts.engineEnv));
  return { argLines, envLines };
}

function renderLog10xSidecar(opts: Log10xSidecarOptions): string {
  const { argLines, envLines } = log10xSidecarArgsAndEnv(opts);
  // No licence: no mount and no volume. The container then has nothing to
  // wait on, and the engine logs that it runs the built-in Free tier.
  // /tmp is the one path the engine writes (the GitOps mirror GH_DEST and the
  // pull cache); the root filesystem is read-only.
  const mountBlock = `
    volumeMounts:
      - name: tenx-tmp
        mountPath: /tmp` + (opts.builtinLicense
    ? ''
    : `
      - name: tenx-license
        mountPath: /etc/tenx/license
        readOnly: true`);
  const volumeBlock = `

extraVolumes:
  - name: tenx-tmp
    emptyDir: {}` + (opts.builtinLicense
    ? ''
    : `
  - name: tenx-license
    secret:
      secretName: ${opts.licenseSecretName}
      items:
        - key: ${opts.licenseSecretKey}
          path: license.jwt`) + (opts.podVolumes ? `\n${opts.podVolumes}` : '');
  return `extraContainers:
  - name: log10x
    image: ${EDGE_MANIFEST_IMAGE}
    imagePullPolicy: IfNotPresent
    securityContext:
      runAsNonRoot: true
      runAsUser: 1000
      readOnlyRootFilesystem: true
      allowPrivilegeEscalation: false
    args:
${argLines.join('\n')}
    env:
${envLines.join('\n')}${mountBlock}
    resources:
      requests: { cpu: 100m, memory: 256Mi }
      limits:   { cpu: 500m, memory: 512Mi }${volumeBlock}${opts.forwarderBlocks ?? ''}`;
}

// ── The spec map ──

const DESTINATION_NAMES: Record<Exclude<OutputDestination, 'mock'>, string> = {
  elasticsearch: 'Elasticsearch',
  splunk: 'Splunk',
  datadog: 'Datadog',
  cloudwatch: 'CloudWatch Logs',
};

/** The delivery check: the row asks whether events arrive, the line below says which ones. */
function deliveryQuestion(from: string, destination: Exclude<OutputDestination, 'mock'>): string {
  return `Do events from ${from} reach ${DESTINATION_NAMES[destination]}? These are the events the Receiver returned, and the delivered count is above 0.`;
}

/** Fluent Bit names an output's metrics after its plugin. */
const FLUENT_BIT_OUTPUTS = { elasticsearch: 'es', datadog: 'datadog', cloudwatch: 'cloudwatch_logs' } as const;

/** The `@id` of the Fluentd output to the destination, which its metrics carry. */
const FLUENTD_DESTINATION_ID = 'out_destination';

/** Where Filebeat's test output writes, in the container. */
const FILEBEAT_MOCK_DIR = '/tmp/tenx-mock';

/** Vector's own metrics, which the verify probes read. */
const VECTOR_METRICS_PORT = 9598;

/** The Beats port in the Logstash container; the Receiver listens on 5044 in the pod. */
const LOGSTASH_BEATS_PORT = 5046;

/** The Collector sidecar's engine port, clear of the chart's otlp receiver on 4317. */
const OTEL_SIDECAR_ENGINE_PORT = '4319';

const CRIBL_CHARTS: Record<CriblProduct, {
  label: string;
  chart: string;
  /** The pods the sidecar joins, and the group the Leader configures. */
  pod: string;
  group: string;
  integrationMode: string;
}> = {
  stream: {
    label: 'Cribl Stream',
    chart: 'logstream-workergroup',
    pod: 'Worker',
    group: 'Worker Group',
    integrationMode:
      'Sidecar (`log10x/edge-10x`) added to each Worker pod of a Cribl Stream Worker Group through the `cribl/logstream-workergroup` chart\'s `extraContainers`. The Worker Group sends the chosen sources to the sidecar over OTLP/gRPC on 127.0.0.1:4317 (Destination `to_tenx`), and the sidecar sends the compact events and template records back to the Source `from_tenx` on port 24225, from where the Splunk HEC Destination ships them. The Source, Destination, Pipelines and Routes are configured on the Leader.',
  },
  edge: {
    label: 'Cribl Edge',
    chart: 'edge',
    pod: 'Edge',
    group: 'Fleet',
    integrationMode:
      'Sidecar (`log10x/edge-10x`) added to each pod of the Cribl Edge DaemonSet through the `cribl/edge` chart\'s `extraContainers`, so every node runs one Receiver beside its Edge Node. The Fleet sends the chosen sources to the sidecar over OTLP/gRPC on 127.0.0.1:4317 (Destination `to_tenx`), and the sidecar sends the compact events and template records back to the Source `from_tenx` on port 24225, from where the Splunk HEC Destination ships them. The Source, Destination, Pipelines and Routes are configured for the Fleet on the Leader.',
  },
};

/**
 * One line per pod of the release with the ready state of its `log10x`
 * container; a pod without the container prints `ready=` and nothing after.
 */
function receiverSidecarReadyCommand(namespace: string, sel: string): string {
  return `kubectl -n ${namespace} get pod -l ${sel} -o jsonpath='{range .items[*]}{.metadata.name}{" log10x ready="}{.status.containerStatuses[?(@.name=="log10x")].ready}{"\\n"}{end}'`;
}

/** The pods-ready and sidecar probes of a forwarder that carries the Receiver. */
function sidecarPodProbes(label: string, namespace: string, sel: string): VerifyProbe[] {
  return [
    {
      name: 'pods-ready',
      question: `Are the ${label} pods Ready?`,
      commands: [`kubectl -n ${namespace} wait --for=condition=Ready pod -l ${sel} --timeout=5m`],
      expectOutput: 'condition met',
      timeoutSec: 300,
    },
    {
      name: 'sidecar-alive',
      question: `Does each ${label} pod run the Receiver?`,
      commands: [receiverSidecarReadyCommand(namespace, sel)],
      expectOutput: 'log10x ready=true',
    },
  ];
}

/** The pod volumes and forwarder container blocks a destination needs, for the shared sidecar overlay. */
function logOutputBlocks(
  access: LogOutputAccess,
  keys: { env: string; mounts: string },
  extraEnv: string[] = [],
): Pick<Log10xSidecarOptions, 'podVolumes' | 'forwarderBlocks'> {
  const volumes = accessVolumeLines(access, '  ');
  return {
    ...(volumes.length > 0 ? { podVolumes: volumes.join('\n') } : {}),
    forwarderBlocks: accessValuesBlocks(access, keys, extraEnv),
  };
}

/** A `K8S_NODE_NAME` env entry for the forwarder container. */
const NODE_NAME_ENV = ['  - name: K8S_NODE_NAME', '    valueFrom:', '      fieldRef:', '        fieldPath: spec.nodeName'];

/** One line per pod of the release: the pod's name and what `filter` prints of an HTTP path the pod serves. */
function podHttpCommand(namespace: string, sel: string, port: number, path: string, filter: string): string {
  return `for p in $(kubectl -n ${namespace} get pod -l ${sel} -o jsonpath='{.items[*].metadata.name}'); do echo "$p $(kubectl get --raw "/api/v1/namespaces/${namespace}/pods/$p:${port}/proxy${path}" | ${filter})"; done`;
}

/** The Collector's own count of the log records an exporter has sent, per pod. */
function collectorSentRecords(namespace: string, sel: string, exporter: string): string {
  return podHttpCommand(namespace, sel, 8888, '/metrics', `grep -E '^otelcol_exporter_sent_log_records(_total)?\\{.*exporter="${exporter}"'`);
}

/** Counts the lines of a container's log that match `pattern`; 0 is a failed check. */
function countLogLines(namespace: string, sel: string, container: string, pattern: string): string {
  return `kubectl -n ${namespace} logs -l ${sel} -c ${container} --tail=500 | grep -cE '${pattern}'`;
}

/** The mock probes: returned events in the forwarder's own log and, when compacting, how many are compact. */
function mockProbes(o: {
  namespace: string;
  sel: string;
  container: string;
  output: string;
  eventPattern: string;
  compactPattern: string;
  optimize?: boolean;
}): VerifyProbe[] {
  const probes: VerifyProbe[] = [
    {
      name: 'tenx-mock-events',
      question: `Does ${o.output} print the events the Receiver returns?`,
      commands: ['# The number of events in the last log lines:', countLogLines(o.namespace, o.sel, o.container, o.eventPattern)],
      expectOutput: '^[1-9]',
      timeoutSec: 120,
    },
  ];
  if (o.optimize) {
    probes.push({
      name: 'tenx-encoded-events',
      question: 'Do the events come back compact?',
      commands: ['# The number of events that start with `~`, the mark of a compact event:', countLogLines(o.namespace, o.sel, o.container, o.compactPattern)],
      expectOutput: '^[1-9]',
      timeoutSec: 120,
    });
  }
  return probes;
}

function criblForwarderSpec(product: CriblProduct): ForwarderSpec {
  const c = CRIBL_CHARTS[product];
  return {
    label: c.label,
    upgrade: {
      replaces: "the release's extraContainers",
      effect: `Its sources, routes and destinations stay, since the Leader holds them.`,
    },
    integrationMode: c.integrationMode,
    helmRepo: 'https://criblio.github.io/helm-charts',
    helmRepoAlias: 'cribl',
    chartRef: `cribl/${c.chart}`,
    chartAvailability: 'published',
    primaryImageHint: 'log10x/edge-10x',
    primaryContainerName: 'log10x',
    hasTenxSidecar: true,
    selectorStyle: 'k8s-recommended',
    selectorLabel: (r) => k8sRecommendedSelector(r),
    renderValues: ({ destination, optimize, airgapped, licenseSecretName, licenseSecretKey, builtinLicense, backends, backendCredentials, engineOptions, engineEnv, policyGit, installMode, cribl }) =>
      renderCriblValues({
        product,
        destination,
        optimize,
        airgapped,
        licenseSecretName: licenseSecretName ?? 'log10x-license',
        licenseSecretKey: licenseSecretKey ?? 'license-jwt',
        builtinLicense,
        backends,
        backendCredentials,
        engineOptions,
        engineEnv,
        policyGit,
        installMode,
        cribl,
      }),
    postInstallSteps: ({ cribl }) => criblPlanSteps(cribl, product),
    verifyProbes: ({ releaseName, namespace }) => {
      const sel = k8sRecommendedSelector(releaseName);
      return [
        {
          name: 'pods-ready',
          question: `Are all ${c.pod} pods Ready, each with the Receiver? The command prints \`condition met\` for each pod.`,
          commands: [`kubectl -n ${namespace} wait --for=condition=Ready pod -l ${sel} --timeout=5m`],
          expectOutput: 'condition met',
          timeoutSec: 300,
        },
        {
          name: 'sidecar-present',
          question: `Does every ${c.pod} pod run the Receiver beside the ${c.pod} container?`,
          commands: [
            `kubectl -n ${namespace} get pods -l ${sel} -o jsonpath='{range .items[*]}{.metadata.name}{": "}{.spec.containers[*].name}{"\\n"}{end}'`,
          ],
          expectOutput: 'log10x',
        },
        {
          name: 'sidecar-alive',
          question: 'Is the Receiver running?',
          commands: [receiverSidecarReadyCommand(namespace, sel)],
          expectOutput: 'log10x ready=true',
        },
      ];
    },
  };
}

export const RECEIVER_FORWARDER_SPECS: Record<Exclude<ForwarderKind, 'unknown'>, ForwarderSpec> = {
  'fluentbit': {
    label: 'Fluent Bit',
    upgrade: {
      replaces: "the service settings, inputs, filters and outputs of the release's config",
      effect: 'Its events stop reaching the outputs it has now, and go to the output of the plan.',
    },
    integrationMode:
      'Sidecar (`log10x/edge-10x`) injected into the user\'s existing Fluent Bit pod via the upstream `fluent/fluent-bit` chart\'s `extraContainers` + `extraVolumes` hooks. The chart\'s `config:` is replaced to wire the sidecar bypass: events flow `[INPUT] tail → [OUTPUT] forward → sidecar → [INPUT] forward (Tag_Prefix tenx.) → [OUTPUT] (destination)`. Filters Match kube.* only so enrichment runs once.',
    helmRepo: 'https://fluent.github.io/helm-charts',
    helmRepoAlias: 'fluent',
    chartRef: 'fluent/fluent-bit',
    chartAvailability: 'published',
    primaryImageHint: 'log10x/edge-10x',
    primaryContainerName: 'log10x',
    hasTenxSidecar: true,
    selectorStyle: 'k8s-recommended',
    selectorLabel: (r) => k8sRecommendedSelector(r),
    renderValues: ({ namespace, destination, outputHost, awsRegion, splunkHecToken, optimize, airgapped, licenseSecretName, licenseSecretKey, builtinLicense, backends, backendCredentials, engineOptions, engineEnv, policyGit, splunk, beside }) => {
      const splunkCompact = destination === 'splunk' && optimize === true;
      const sidecar = renderLog10xSidecar({
        engineOptions,
        engineEnv,
        policyGit,
        destination,
        backends,
        backendCredentials,
        forwarderKind: 'fluentbit',
        optimize,
        splunkAppOptions: destination === 'splunk',
        airgapped,
        licenseSecretName: licenseSecretName ?? 'log10x-license',
        licenseSecretKey: licenseSecretKey ?? 'license-jwt',
        builtinLicense,
        ...logOutputBlocks(
          logOutputAccess(destination, outputHost),
          { env: 'env', mounts: 'extraVolumeMounts' },
          destination === 'cloudwatch' ? NODE_NAME_ENV : [],
        ),
        ...(splunkCompact ? { trailingModules: splunkHecTrailingModules(splunk) } : {}),
      });
      const destOutput = renderFluentBitDestinationOutput(destination, outputHost, splunkHecToken, optimize, splunk, awsRegion, beside);
      const destFilters = renderFluentBitDestinationFilters(destination, optimize, splunk);
      // Splunk compact mode compacts the `log` value, so a JSON log line stays
      // in `log` instead of being merged into the record and removed.
      const mergeLog = splunkCompact
        ? '        Merge_Log Off'
        : '        Merge_Log On\n        Keep_Log Off';
      const header = beside
        ? `# Values of ${beside.releaseName}, a second Fluent Bit release with the Log10x Receiver
# (upstream fluent/fluent-bit chart). It reads the container logs of the
# namespace ${beside.logsNamespace}. ${beside.existing.name} keeps its own values.

${sidecar.replace(/^# Helm replaces lists whole.*\n/gm, '')}

# A Fluent Bit with K8S-Logging.Exclude On skips the output of these pods.
podAnnotations:
  fluentbit.io/exclude: "true"

# Each event passes through the Receiver once: Fluent Bit tails the container
# logs as kube.*, keeping its read positions and buffers inside the pod,
`
        : `# Receiver overlay for Fluent Bit (upstream fluent/fluent-bit chart).
# Layer on top of your existing values:
#   helm upgrade --install <release> fluent/fluent-bit \\
#     -f your-existing-fluent-bit-values.yaml \\
#     -f <release>-values.yaml --namespace <namespace>

${sidecar}

# Replaces the service settings, inputs, filters and outputs of the release's
# config, or of the chart's default one, so each event passes through the
# Receiver once: Fluent Bit tails the container logs as kube.*,
`;
      return `${header}# sends them to the Receiver on 127.0.0.1:24224, takes them back on :24225
# as tenx.*, and sends tenx.* to the destination.
config:
  service: |
    [SERVICE]
        Daemon Off
        Flush {{ .Values.flush }}
        Log_Level {{ .Values.logLevel }}
        Parsers_File /fluent-bit/etc/parsers.conf
        Parsers_File /fluent-bit/etc/conf/custom_parsers.conf
        Parsers_File /fluent-bit/etc/conf/${FLUENT_BIT_TIME_PARSERS_FILE}
        HTTP_Server On
        HTTP_Listen 0.0.0.0
        HTTP_Port {{ .Values.metricsPort }}
        Health_Check On${destination === 'mock' ? '' : `
        # Events wait on the pod's disk while ${DESTINATION_NAMES[destination]} is away. Each output
        # keeps up to 1 GB, then drops its oldest events. A retry comes within about 30 s.
        storage.path /fluent-bit/buffer
        storage.max_chunks_up 32
        scheduler.cap 30`}

  # Reads back the time the container runtime gave each line.
  extraFiles:
    ${FLUENT_BIT_TIME_PARSERS_FILE}: |
      [PARSER]
          Name ${RECORD_TIME_FIELD}
          Format regex
          Regex ^(?<time>.+)$
          Time_Key time
          Time_Format %Y-%m-%dT%H:%M:%S.%L%z

  inputs: |
    [INPUT]
        Name tail
        Path ${containerLogPath(beside)}
        # The logs of ${beside ? 'Fluent Bit and the Receiver' : 'these pods'} themselves, which would feed back.
        Exclude_Path ${ownLogGlobs('fluent-bit', beside?.logsNamespace ?? namespace).join(',')}
${splunkCompact ? '        Path_Key source\n' : ''}        multiline.parser docker, cri
        Tag kube.*
        Mem_Buf_Limit 5MB
        Skip_Long_Lines On

    # Events back from the Receiver, tagged tenx.*.
    [INPUT]
        Name forward
        Listen 0.0.0.0
        Port 24225
        Tag_Prefix tenx.${destination === 'mock' ? '' : `
        storage.type filesystem`}

  filters: |
    # An event comes back with the time the Receiver read in its text or
    # handled it, so the time of the container runtime travels in a field.
    [FILTER]
        Name modify
        Match kube.*
        Copy time ${RECORD_TIME_FIELD}

    [FILTER]
        Name kubernetes
        Match kube.*
${mergeLog}
        K8S-Logging.Parser On
        K8S-Logging.Exclude On

    # An empty line is no event. A record with no log field is kept.
    [FILTER]
        Name grep
        Match kube.*
        Exclude log \\A[\\r\\n]*\\z

    # The Receiver's connection notice has its own tag and no log field.
    [FILTER]
        Name grep
        Match tenx.${RECEIVER_NOTICE_TAG}
        Regex log .

    # Gives each returned event its container runtime time and drops the field.
    [FILTER]
        Name parser
        Match tenx.*
        Key_Name ${RECORD_TIME_FIELD}
        Parser ${RECORD_TIME_FIELD}
        Reserve_Data On
${destFilters}
  outputs: |
    # Send every event to the Receiver.
    [OUTPUT]
        Name forward
        Match kube.*
        Host 127.0.0.1
        Port 24224
        Retry_Limit False

${destOutput}
`;
    },
    preInstallSteps: ({ namespace, destination, outputHost, awsRegion, optimize, splunk, beside }) =>
      destination === 'splunk' && optimize === true
        ? [splunkHecPrepareStep('Fluent Bit', splunk)]
        : logOutputSteps({ destination, outputHost, awsRegion, namespace, forwarderLabel: 'Fluent Bit', beside }),
    verifyProbes: ({ releaseName, namespace, destination, optimize, splunk }) => {
      const sel = k8sRecommendedSelector(releaseName);
      const probes: VerifyProbe[] = [
        ...sidecarPodProbes('Fluent Bit', namespace, sel),
        {
          name: 'forwarder-handoff',
          question: 'Does Fluent Bit send its events to the Receiver?',
          commands: [
            "# Fluent Bit counts the events each output has sent. forward.N is the output to the Receiver on 127.0.0.1:24224, read from each pod's metrics port (the chart's metricsPort, 2020).",
            `for p in $(kubectl -n ${namespace} get pod -l ${sel} -o jsonpath='{.items[*].metadata.name}'); do echo "$p $(kubectl get --raw "/api/v1/namespaces/${namespace}/pods/$p:2020/proxy/api/v1/metrics/prometheus" | grep -E '^fluentbit_output_proc_records_total\\{name="forward\\.[0-9]+"\\}')"; done`,
          ],
          expectOutput: 'forward\\.[0-9]+"\\} [1-9]',
          timeoutSec: 120,
        },
      ];
      if (destination === 'mock') {
        probes.push(...mockProbes({
          namespace, sel, optimize, container: 'fluent-bit', output: 'the stdout output',
          eventPattern: '^\\{"date":[0-9]',
          compactPattern: '^\\{"date":[0-9].*"log":"~',
        }));
      } else if (destination !== 'splunk') {
        probes.push({
          name: 'destination-delivery',
          question: deliveryQuestion('Fluent Bit', destination),
          commands: [
            "# Fluent Bit counts the events each output has delivered. The output to the Receiver is forward.0; the next output is the destination.",
            podHttpCommand(namespace, sel, 2020, '/api/v1/metrics/prometheus', `grep -E '^fluentbit_output_proc_records_total\\{name="${FLUENT_BIT_OUTPUTS[destination]}\\.[0-9]+"\\}'`),
          ],
          expectOutput: `name="${FLUENT_BIT_OUTPUTS[destination]}\\.[0-9]+"\\} [1-9]`,
          timeoutSec: 120,
        });
      }
      // Splunk outputs print no event to the Fluent Bit log, so Splunk shows the result.
      if (optimize && destination === 'splunk') probes.push(splunkResultProbe(splunk));
      return probes;
    },
  },

  fluentd: {
    label: 'Fluentd',
    upgrade: {
      replaces: "the release's fileConfigs",
      effect: 'Its events stop reaching the outputs it has now, and go to the output of the plan.',
    },
    integrationMode:
      'Sidecar (`log10x/edge-10x`) injected into the user\'s existing Fluentd pod via the upstream `fluent/fluentd` chart + a kustomize post-renderer (the upstream chart has no extraContainers hook, so the sidecar is patched onto the rendered manifest via Strategic Merge Patch). The wizard emits five files: values.yaml + tenx-kustomize/{kustomization.yaml, sidecar-patch.yaml, post-render.sh, post-render.cmd}, and the `helm upgrade` step uses `--post-renderer ./tenx-kustomize/post-render.sh`.',
    helmRepo: 'https://fluent.github.io/helm-charts',
    helmRepoAlias: 'fluent',
    chartRef: 'fluent/fluentd',
    chartAvailability: 'published',
    primaryImageHint: 'log10x/edge-10x',
    primaryContainerName: 'log10x',
    hasTenxSidecar: true,
    selectorStyle: 'k8s-recommended',
    selectorLabel: (r) => k8sRecommendedSelector(r),
    renderValues: ({ namespace, destination, outputHost, awsRegion, splunkHecToken, optimize, installMode, splunk, beside }) => {
      const destOutput = renderFluentdDestinationOutput(destination, outputHost, splunkHecToken, optimize, splunk, awsRegion, beside);
      const access = logOutputAccess(destination, outputHost);
      const accessVolumes = accessVolumeLines(access, '  ');
      // Shared fileConfigs body — used by both modes. Routes through
      // the log10x sidecar via @INGEST → :24224 → :24225 → @OUTPUT.
      const pathKey = destination === 'splunk' && optimize ? '\n      path_key source' : '';
      const fileConfigsBlock = `fileConfigs:
  01_sources.conf: |-
    # Container logs of the node. A Deployment or StatefulSet of your own
    # sources replaces this one; every source routes to @INGEST.
    <source>
      @type tail
      @id in_tail_container_logs
      path ${containerLogPath(beside)}${pathKey}
      # The logs of ${beside ? 'Fluentd and the Receiver' : 'these pods'} themselves, which would feed back.
      exclude_path ${JSON.stringify(ownLogGlobs('fluentd', beside?.logsNamespace ?? namespace))}
      # The position file stays in the pod, so an uninstall leaves nothing
      # on the node.
      pos_file /fluentd/log/containers.log.pos
      tag kubernetes.*
      @label @INGEST
      <parse>
        @type multi_format
        <pattern>
          format json
          time_key time
          time_type string
          time_format "%Y-%m-%dT%H:%M:%S.%NZ"
        </pattern>
        <pattern>
          format regexp
          expression /^(?<time>[^ ]+) (?<stream>stdout|stderr) (?<logtag>[^ ]+) (?<log>.*)$/
          time_format "%Y-%m-%dT%H:%M:%S.%N%z"
        </pattern>
      </parse>
    </source>

    # The chart's liveness and readiness probes read these metrics.
    <source>
      @type prometheus
      bind 0.0.0.0
      port 24231
      metrics_path /metrics
    </source>
${destination === 'splunk' || destination === 'mock' ? '' : `
    # Counts the writes and errors of each output, for the plan's checks.
    <source>
      @type prometheus_output_monitor
    </source>
`}
  02_filters.conf: |-
    <label @INGEST>
      # Enrichment filters go in this label. They run once per event;
      # the return path skips it.

      # Join the lines the container runtime split.
      <filter kubernetes.**>
        @type concat
        key log
        separator ""
        partial_key logtag
        partial_value P
        stream_identity_key stream
      </filter>

      <filter kubernetes.**>
        @type kubernetes_metadata
        @id filter_kube_metadata
        skip_labels true
        skip_namespace_metadata true
        skip_master_url true
      </filter>

${destination === 'splunk' ? `      # An empty line is no event, and HEC rejects a whole batch that contains
      # an empty event.` : '      # An empty line is no event.'}
      <filter **>
        @type grep
        <exclude>
          key log
          pattern /\\A[\\r\\n]*\\z/
        </exclude>
      </filter>

      # An event comes back with the time the Receiver read in its text or
      # handled it, so the time of the container runtime travels in a field.
      <filter **>
        @type record_transformer
        enable_ruby true
        <record>
          ${RECORD_TIME_FIELD} \${time.strftime("%s.%N")}
        </record>
      </filter>

      # Send every event to the Receiver.
      <match **>
        @type forward
        @id out_to_tenx
        keepalive true
        keepalive_timeout 60s
        send_timeout 5s
        require_ack_response false
        <server>
          host 127.0.0.1
          port 24224
        </server>
        <buffer>
          @type memory
          flush_interval 1s
          flush_thread_count 1
        </buffer>
      </match>
    </label>

  03_dispatch.conf: |-
    # Takes the events the Receiver returns. Binds on 0.0.0.0 so
    # kubelet's tcpSocket probe reaches it from the pod IP; the Receiver
    # connects through 127.0.0.1.
    <source>
      @type forward
      @id in_from_tenx
      bind 0.0.0.0
      port 24225
      @label @OUTPUT
    </source>

  04_outputs.conf: |-
    # @OUTPUT sends out the events the Receiver returns.
    # Enrichment belongs in @INGEST, which runs once per event.
    <label @OUTPUT>
      # The Receiver's connection notice has its own tag and is no event.
      <match ${RECEIVER_NOTICE_TAG}>
        @type null
      </match>

      # Gives each returned event its container runtime time and drops the field.
      <filter **>
        @type record_transformer
        renew_time_key ${RECORD_TIME_FIELD}
        remove_keys ${RECORD_TIME_FIELD}
      </filter>

${indent(destOutput, 6)}
    </label>
`;

      // upgrade-existing emits a MINIMAL overlay: only the fileConfigs
      // block (the receiver bypass routing) on top of the user's
      // existing release values. Everything else (kind, replicaCount,
      // image, rbac, mounts) stays as they had it — preserved by
      // `helm upgrade --reuse-values`. fresh-release emits the full
      // chart values (needed when there's no existing release to
      // inherit defaults from).
      if (installMode === 'upgrade-existing') {
        return `# Receiver overlay for Fluentd: UPGRADE-EXISTING mode.
# Overlays JUST the keys the Receiver needs on top of your existing
# fluent/fluentd Helm release. Your existing values (image, kind,
# replicaCount, rbac, mounts, etc.) stay as they are with --reuse-values;
# only fileConfigs is replaced, so each event passes through the Receiver
# once.
#
# Run with:
#   chmod +x tenx-kustomize/post-render.sh
#   helm upgrade <existing-release> fluent/fluentd \\
#     -n <namespace> \\
#     --reuse-values \\
#     -f <release>-values.yaml \\
#     --post-renderer ./tenx-kustomize/post-render.sh

# @INGEST runs your enrichment filters once and forwards events to the
# Receiver on :24224. @OUTPUT receives processed events back on
# :24225 and writes them to your destinations. This block REPLACES
# your existing fileConfigs: adapt the source/filter rules to your
# inputs.
${fileConfigsBlock}`;
      }
      const header = beside
        ? `# Values of ${beside.releaseName}, a second Fluentd release with the Log10x Receiver
# (upstream fluent/fluentd chart). It reads the container logs of the
# namespace ${beside.logsNamespace}. ${beside.existing.name} keeps its own values.
# The upstream chart has no extraContainers hook, so a kustomize
# post-renderer (see tenx-kustomize/ files) adds the Receiver to the
# rendered manifest.
`
        : `# Receiver overlay for Fluentd (upstream fluent/fluentd chart).
# Layered with a kustomize post-renderer (see tenx-kustomize/ files):
# the upstream chart has no extraContainers hook, so a Strategic Merge
# Patch adds the Receiver to the rendered manifest.
#
# Run with:
#   chmod +x tenx-kustomize/post-render.sh
#   helm upgrade --install <release> fluent/fluentd \\
#     -n <namespace> --create-namespace \\
#     -f <release>-values.yaml \\
#     --post-renderer ./tenx-kustomize/post-render.sh
`;
      return `${header}
kind: DaemonSet

${destination === 'cloudwatch'
        ? `# The CloudWatch build of the chart's default image, pinned. It carries the
# cloudwatch_logs output beside the kubernetes_metadata, concat, multi_format
# and prometheus plugins this config uses. The`
        : `# The chart's default image, pinned. It carries the kubernetes_metadata,
# concat, multi_format and prometheus plugins this config uses. The`}
# Receiver is a separate container that the kustomize overlay adds.
image:
  repository: fluent/fluentd-kubernetes-daemonset
  tag: v1.19.3-debian-${destination === 'cloudwatch' ? 'cloudwatch' : 'elasticsearch7'}-1.1

# The node. The kubernetes_metadata filter watches its pods${destination === 'splunk' ? `, and compact
# events sent to Splunk carry it as their host.` : destination === 'datadog' ? `, and the
# events carry it as their host.` : destination === 'cloudwatch' ? `, and the log
# stream has its name.` : '.'}
env:
  - name: K8S_NODE_NAME
    valueFrom:
      fieldRef:
        fieldPath: spec.nodeName${access.env.length > 0 ? `\n${accessEnvLines(access, '  ').join('\n')}` : ''}
${accessVolumes.length > 0 ? `
# The certificate authority of ${DESTINATION_NAMES.elasticsearch}, from the Secret the plan creates.
volumes:
${accessVolumes.join('\n')}
volumeMounts:
${accessMountLines(access, '  ').join('\n')}
` : ''}
# Fluentd loads its plugins before it answers the chart's liveness probe.
livenessProbe:
  initialDelaySeconds: 90

mountVarLogDirectory: true
mountDockerContainersDirectory: true

rbac:
  create: true
serviceAccount:
  create: true
service:
  enabled: false
podSecurityPolicy:
  enabled: false

# @INGEST runs your enrichment filters once and forwards events to
# the Receiver on :24224. @OUTPUT receives processed events back
# on :24225 and writes them to your destinations.
${fileConfigsBlock}`;
    },
    renderExtraFiles: ({ releaseName, destination, optimize, airgapped, licenseSecretName, licenseSecretKey, builtinLicense, engineOptions, engineEnv, policyGit, splunk, beside }) => {
      const splunkCompact = destination === 'splunk' && optimize === true;
      const deploymentName = beside ? chartFullname(releaseName, 'fluentd') : `${releaseName}-fluentd`;
      // engine args for the sidecar — same convention as
      // renderLog10xSidecar but inline because the patch YAML lives
      // outside the values file. Each list item is indented to match
      // the surrounding Strategic Merge Patch structure.
      const argLines: string[] = [
        `                    - "@run/input/forwarder/fluentd"`,
        `                    - "@apps/receiver"`,
      ];
      if (optimize) {
        argLines.push(`                    - "receiverOptimize"`);
        argLines.push(`                    - "true"`);
      }
      if (optimize && destination === 'splunk') {
        for (const [k, v] of SPLUNK_APP_OPTIONS) {
          argLines.push(`                    - "${k}"`);
          argLines.push(`                    - "${v}"`);
        }
      }
      for (const [k, v] of destinationEngineOptions(destination)) {
        argLines.push(`                    - "${k}"`);
        argLines.push(`                    - "${v}"`);
      }
      argLines.push(...engineOptionArgLines('                    ', KEEP_EVENT_BOUNDARIES));
      argLines.push(...engineOptionArgLines('                    ', extraEngineOptions(destination, engineOptions)));
      if (splunkCompact) argLines.push(...splunkHecTrailingModules(splunk).map((m) => `                    - ${yamlQuoted(m)}`));
      const envLines: string[] = builtinLicense
        ? []
        : [
            `                    - name: TENX_LICENSE_FILE`,
            `                      value: /etc/tenx/license/license.jwt`,
          ];
      if (airgapped) {
        envLines.push(`                    - name: TENX_AIRGAPPED`);
        envLines.push(`                      value: "true"`);
      }
      envLines.push(...renderPolicyPullEnvLines('                    ', policyGit));
      envLines.push(...engineEnvLines('                    ', engineEnv));
      // No licence: the patch adds the container only, with no licence
      // mount and no pod volume (see renderLog10xSidecar).
      const patchMounts = `
          volumeMounts:
            - name: tenx-tmp
              mountPath: /tmp` + (builtinLicense
        ? ''
        : `
            - name: tenx-license
              mountPath: /etc/tenx/license
              readOnly: true`);
      const patchVolumes = `
      volumes:
        - name: tenx-tmp
          emptyDir: {}` + (builtinLicense
        ? ''
        : `
        - name: tenx-license
          secret:
            secretName: ${licenseSecretName}
            items:
              - key: ${licenseSecretKey}
                path: license.jwt`);
      return [
        {
          path: 'tenx-kustomize/kustomization.yaml',
          language: 'yaml',
          contents: `apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - helm-output.yaml          # populated by post-render.sh at install time
patches:
  - path: sidecar-patch.yaml
    target: { kind: Deployment|DaemonSet, name: ${deploymentName} }
`,
        },
        {
          path: 'tenx-kustomize/sidecar-patch.yaml',
          language: 'yaml',
          contents: `# Adds the Receiver to the Fluentd pod.
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${deploymentName}
spec:
  template:
    spec:
      containers:
        - name: log10x
          image: ${EDGE_MANIFEST_IMAGE}
          imagePullPolicy: IfNotPresent
          securityContext:
            runAsNonRoot: true
            runAsUser: 1000
            readOnlyRootFilesystem: true
            allowPrivilegeEscalation: false
          args:
${argLines.join('\n')}
          env:
${envLines.join('\n')}${patchMounts}
          resources:
            requests: { cpu: 100m, memory: 256Mi }
            limits:   { cpu: 500m, memory: 512Mi }${patchVolumes}
`,
        },
        {
          path: 'tenx-kustomize/post-render.sh',
          language: 'bash',
          executable: true,
          contents: `#!/usr/bin/env bash
# Bridges Helm's stdin/stdout post-renderer protocol to kustomize's
# file-based model. Captures Helm's rendered manifests, then runs
# \`kubectl kustomize\` to apply the patches.
set -euo pipefail
DIR="$(cd -- "$(dirname -- "\${BASH_SOURCE[0]}")" && pwd)"
cat > "$DIR/helm-output.yaml"
exec kubectl kustomize "$DIR"
`,
        },
        {
          path: 'tenx-kustomize/post-render.cmd',
          language: 'batch',
          contents: `@echo off
REM Windows shim: Helm.exe can't directly exec a .sh on Windows.
REM Use this path as \`--post-renderer\` on Windows; Linux/macOS use
REM the .sh directly.
bash "%~dp0post-render.sh"
`,
        },
      ];
    },
    extraInstallCommands: () => ['chmod +x tenx-kustomize/post-render.sh'],
    extraHelmFlags: () => ['--post-renderer ./tenx-kustomize/post-render.sh'],
    preInstallSteps: ({ namespace, destination, outputHost, awsRegion, optimize, splunk, beside }) =>
      destination === 'splunk' && optimize === true
        ? [splunkHecPrepareStep('Fluentd', splunk)]
        : logOutputSteps({ destination, outputHost, awsRegion, namespace, forwarderLabel: 'Fluentd', beside }),
    verifyProbes: ({ releaseName, namespace, destination, optimize, splunk }) => {
      const sel = k8sRecommendedSelector(releaseName);
      const probes: VerifyProbe[] = [
        ...sidecarPodProbes('Fluentd', namespace, sel),
        {
          name: 'forwarder-handoff',
          question: 'Does Fluentd send its events to the Receiver?',
          commands: [
            '# An open connection to 127.0.0.1:24224, 0100007F:5EA0 in /proc/net/tcp, is the output to the Receiver; `keepalive true` keeps it open.',
            `for p in $(kubectl -n ${namespace} get pod -l ${sel} -o name); do kubectl -n ${namespace} exec "$p" -c fluentd -- cat /proc/net/tcp | grep -qE '^ *[0-9]+: [0-9A-F]{8}:[0-9A-F]{4} 0100007F:5EA0 01 ' && echo "$p connected to the Receiver" || echo "$p no connection to the Receiver"; done`,
          ],
          expectOutput: 'connected to the Receiver',
          timeoutSec: 120,
        },
      ];
      if (destination === 'mock') {
        probes.push(...mockProbes({
          namespace, sel, optimize, container: 'fluentd', output: 'the stdout output',
          eventPattern: '^[0-9-]{10} [0-9:.]+ [+-][0-9]{4} kubernetes\\.',
          compactPattern: '^[0-9-]{10} [0-9:.]+ [+-][0-9]{4} kubernetes\\..*"log":"~',
        }));
      } else if (destination !== 'splunk') {
        probes.push({
          name: 'destination-delivery',
          question: deliveryQuestion('Fluentd', destination),
          commands: [
            '# Each write is a batch of events sent to the destination; delivered counts the writes less the ones that failed.',
            podHttpCommand(
              namespace, sel, 24231, '/metrics',
              `awk '/^fluentd_output_status_write_count\\{.*"${FLUENTD_DESTINATION_ID}"/ { w = $NF } /^fluentd_output_status_num_errors\\{.*"${FLUENTD_DESTINATION_ID}"/ { e = $NF } END { print "delivered=" (w - e) " failed=" (e + 0) }'`,
            ),
          ],
          expectOutput: 'delivered=[1-9]',
          timeoutSec: 120,
        });
      }
      // Splunk outputs print no event to the Fluentd log, so Splunk shows the result.
      if (optimize && destination === 'splunk') probes.push(splunkResultProbe(splunk));
      return probes;
    },
  },

  filebeat: {
    label: 'Filebeat',
    upgrade: {
      replaces: "the release's filebeat.yml, with its inputs, processors and output, and its image",
      effect: 'Its events stop reaching the output it has now, and go to the output of the plan.',
    },
    integrationMode:
      'IMAGE SWAP (no sidecar) against the upstream `elastic/filebeat` chart. The chart\'s default `docker.elastic.co/beats/filebeat` image is replaced with the prebuilt `log10x/filebeat-10x` image, which wraps the Filebeat entrypoint in `filebeat ... 2>&1 | tenx run ...` so the 10x engine runs as a child process of Filebeat inside the same container. Wiring is a values overlay: top-level `image:` + `imageTag:` for the swap, `daemonset.extraEnvs` for TENX_LICENSE_FILE / TENX_RUN_ARGS / backend creds, `daemonset.extraVolumes` for the license Secret, and `daemonset.filebeatConfig.filebeat.yml` carrying the `tenx-receive.js` script processor on every `filebeat.input` so events flow through the engine and come back via the `unix` input loaded from the bundled `tenxNix.yml` snippet. `output.console` is forbidden: it would corrupt the stdout pipe the engine reads from.',
    helmRepo: 'https://helm.elastic.co',
    helmRepoAlias: 'elastic',
    chartRef: 'elastic/filebeat',
    chartAvailability: 'published',
    primaryImageHint: 'log10x/filebeat-10x',
    primaryContainerName: 'filebeat',
    // No log10x sidecar — the engine runs as a child of filebeat's
    // entrypoint inside the same container via the image swap.
    hasTenxSidecar: false,
    selectorStyle: 'legacy-helm',
    selectorLabel: (r) => legacyElasticSelector(r, 'filebeat'),
    renderValues: ({ namespace, destination, outputHost, optimize, readOnly, backends, backendCredentials, airgapped, licenseSecretName, licenseSecretKey, builtinLicense, engineOptions, engineEnv, policyGit, installMode }) => {
      // Build TENX_RUN_ARGS. Default args wire the filebeat input and
      // the receiver app; optimize/readOnly add their mode flags;
      // non-log10x backends append @run/output/metric/<b> entries so
      // the in-container engine emits metrics to those backends.
      const nonLog10xBackends = (backends ?? []).filter((b) => b !== 'log10x' && !EDGE_UNLOADABLE_BACKENDS.has(b));
      const runArgs = ['@run/input/forwarder/filebeat', '@apps/receiver'];
      if (optimize) runArgs.push('receiverOptimize', 'true');
      if (readOnly) runArgs.push('receiverReadOnly', 'true');
      for (const [k, v] of [...destinationEngineOptions(destination), ...KEEP_EVENT_BOUNDARIES]) runArgs.push(k, v);
      for (const b of nonLog10xBackends) runArgs.push(`@run/output/metric/${b}`);
      for (const [k, v] of extraEngineOptions(destination, engineOptions)) runArgs.push(k, v);

      // Build the daemonset.extraEnvs block. Emits TENX_RUN_ARGS, plus
      // TENX_LICENSE_FILE when the plan carries a licence (the
      // log10x/filebeat-10x image sets no licence env of its own, so with
      // none the engine runs its built-in Free tier); appends TENX_AIRGAPPED and
      // per-backend env vars (secret + plain) when applicable. The
      // backend env-var contract is identical to the sidecar path: the
      // same BACKEND_ENV_SPECS entries, so DD_API_KEY/ELASTIC_API_KEY/etc.
      // come from the same Kubernetes Secret the user creates
      // out-of-band.
      const envLines: string[] = [
        ...(builtinLicense
          ? []
          : [`    - name: TENX_LICENSE_FILE`, `      value: /etc/tenx/license/license.jwt`]),
        `    - name: TENX_RUN_ARGS`,
        `      value: ${yamlQuoted(runArgs.join(' '))}`,
      ];
      if (airgapped) {
        envLines.push(`    - name: TENX_AIRGAPPED`);
        envLines.push(`      value: "true"`);
      }
      envLines.push(...renderPolicyPullEnvLines('    ', policyGit));
      envLines.push(...engineEnvLines('    ', engineEnv));
      for (const b of nonLog10xBackends) {
        const spec = BACKEND_ENV_SPECS[b];
        if (!spec) continue;
        const creds = backendCredentials?.[b];
        const secretName = creds?.secretName ?? defaultSecretNameFor(b);
        const plainOverrides = creds?.plainValues ?? {};
        for (const s of spec.secret) {
          envLines.push(`    - name: ${s.envVar}`);
          envLines.push(`      valueFrom:`);
          envLines.push(`        secretKeyRef:`);
          envLines.push(`          name: ${secretName}`);
          envLines.push(`          key: ${s.secretKey}`);
        }
        for (const p of spec.plain) {
          const v = plainOverrides[p.envVar] ?? p.default ?? p.placeholder ?? '';
          envLines.push(`    - name: ${p.envVar}`);
          envLines.push(`      value: "${v}"`);
        }
      }

      const access = logOutputAccess(destination, outputHost);
      envLines.push(...accessEnvLines(access, '    '));
      const es = elasticsearchEndpoint(outputHost);
      const output = destination === 'elasticsearch'
        ? `# output.console is forbidden (see the comment above).
      output.elasticsearch:
        hosts: ["${es.url}"]
        # Elasticsearch 7 is older than this Filebeat; this setting lets it connect.
        allow_older_versions: true${es.secured ? `
        username: "\${ES_USERNAME}"
        password: "\${ES_PASSWORD}"
        ssl.certificate_authorities: ["${LOG_OUTPUT_DIR}/ca.crt"]` : ''}
      # Events wait on disk while Elasticsearch is away: up to 1 GB, then Filebeat
      # reads no more lines until there is room.
      queue.disk:
        max_size: 1GB`
        : `# The test output (\`mock\`) is a file in the container: Filebeat's stdout
      # carries the events to the Receiver.
      output.file:
        path: ${FILEBEAT_MOCK_DIR}
        filename: events
        rotate_every_kb: 10000
        number_of_files: 2`;
      // The chart's readiness check is \`filebeat test output\`, which the file output does not support.
      const readiness = destination === 'elasticsearch' ? '' : `
# The chart's readiness check tests the output, which the file output does not
# support, so readiness reads Filebeat's own status instead.
readinessProbe:
  exec:
    command: ["sh", "-c", "curl --fail 127.0.0.1:5066"]
`;
      const secretName = licenseSecretName ?? 'log10x-license';
      const secretKey = licenseSecretKey ?? 'license-jwt';
      const licenseVolumes = builtinLicense
        ? ''
        : `

  extraVolumes:
    - name: tenx-license
      secret:
        secretName: ${secretName}
        items:
          - key: ${secretKey}
            path: license.jwt

  extraVolumeMounts:
    - name: tenx-license
      mountPath: /etc/tenx/license
      readOnly: true`;

      return `# Receiver overlay for Filebeat (upstream elastic/filebeat chart).
# Layer on top of your existing values:
#   helm upgrade --install <release> elastic/filebeat \\
#     -f your-existing-filebeat-values.yaml \\
#     -f <release>-values.yaml --namespace <namespace>
#
# IMPORTANT: the filebeatConfig.filebeat.yml block below REPLACES your
# existing filebeat.yml wholesale (helm values for that field don't deep-
# merge YAML strings). Merge your existing filebeat.inputs into the
# inputs[] list below before applying. Each input MUST keep the
# tenx-receive.js script processor or events will never reach the engine.

# Image swap: log10x/filebeat-10x wraps the entrypoint in
# \`filebeat ... 2>&1 | tenx run "$TENX_RUN_ARGS"\` so the Receiver
# runs as a child of filebeat inside the same container.
image: "${FILEBEAT_MANIFEST_IMAGE.repository}"
imageTag: "${FILEBEAT_MANIFEST_IMAGE.tag}"
imagePullPolicy: IfNotPresent
${readiness}
daemonset:
${installMode === 'upgrade-existing' ? '' : `  # Filebeat and the Receiver share this container, so it gets more memory than
  # the chart's 200Mi.
  resources:
    requests: { cpu: 100m, memory: 256Mi }
    limits:   { cpu: 1000m, memory: 712Mi }
`}  extraEnvs:
${envLines.join('\n')}${licenseVolumes}

  # ${access.mount ? 'The certificate authority of Elasticsearch, from the Secret the plan creates.' : 'The chart mounts a certificate Secret by default; this plan has none.'}
  secretMounts:${access.mount ? `
    - name: log-output
      secretName: ${access.mount.secret}
      path: ${LOG_OUTPUT_DIR}` : ' []'}

  # filebeat.config.inputs loads the unix-socket input that receives
  # processed events back from the engine; the script processor on each
  # filebeat.input tags each event and sends it to the Receiver on stdout.
  #
  # output.console MUST NOT be used: it collides with the stdout pipe
  # that carries events to the in-container engine and corrupts the
  # stream. Use any other output (elasticsearch / kafka / logstash /
  # custom HTTP). The wizard's plan adds a preflight WARN to detect
  # \`output.console\` in your existing values; resolve before applying.
  filebeatConfig:
    filebeat.yml: |
      filebeat.config.inputs:
        enabled: true
        path: \${TENX_MODULES}/pipelines/run/modules/input/forwarder/filebeat/conf/tenxNix.yml

      filebeat.inputs:
      - type: container
        paths:
          - /var/log/containers/*.log
        # The logs of these pods themselves, which would feed back.
        exclude_files: ['_${namespace ?? '[^_/]+'}_filebeat-[^/]*\\.log$']
        # An empty line is no event.
        exclude_lines: ['^[\\r\\n]*$']
        processors:
        - add_kubernetes_metadata:
            host: \${NODE_NAME}
            matchers:
            - logs_path:
                logs_path: "/var/log/containers/"
        # Send every event to the Receiver through Filebeat's stdout.
        # tenx-receive.js cancels the event locally so destinations
        # only ship the version that comes back on the unix socket.
        - script:
            lang: javascript
            file: \${TENX_MODULES}/pipelines/run/modules/input/forwarder/filebeat/script/tenx-receive.js

      ${output}
`;
    },
    preInstallSteps: ({ namespace, destination, outputHost }) =>
      logOutputSteps({ destination, outputHost, namespace, forwarderLabel: 'Filebeat' }),
    verifyProbes: ({ releaseName, namespace, destination, optimize }) => {
      const sel = legacyElasticSelector(releaseName, 'filebeat');
      const inEachPod = (command: string) =>
        `for p in $(kubectl -n ${namespace} get pod -l ${sel} -o name); do echo "$p $(kubectl -n ${namespace} exec "$p" -c filebeat -- ${command})"; done`;
      return [
        {
          name: 'pods-ready',
          question: 'Are all Filebeat DaemonSet pods Ready?',
          commands: [`kubectl -n ${namespace} wait --for=condition=Ready pod -l ${sel} --timeout=5m`],
          expectOutput: 'condition met',
          timeoutSec: 300,
        },
        {
          name: 'image-swapped',
          question: 'Does the pod run the log10x/filebeat-10x image? This image runs the Receiver with Filebeat and replaces the upstream Filebeat image.',
          commands: [
            `kubectl -n ${namespace} get pod -l ${sel} -o jsonpath='{.items[0].spec.containers[?(@.name=="filebeat")].image}'`,
          ],
          expectOutput: 'log10x/filebeat-10x',
        },
        {
          name: 'engine-alive',
          question: 'Does Filebeat write out the events the Receiver returns? The count of events written is above 0.',
          commands: [
            '# Filebeat cancels an event once it sends it to the Receiver, so its output counts only the events that came back.',
            inEachPod(`curl -s 127.0.0.1:5066/stats | grep -oE '"output":\\{.*"events":\\{"acked":[0-9]+' | grep -oE '"acked":[0-9]+$'`),
          ],
          expectOutput: '"acked":[1-9]',
          timeoutSec: 120,
        },
        ...(destination === 'mock' && optimize
          ? [{
              name: 'tenx-encoded-events',
              question: 'Do the events come back compact?',
              commands: [
                '# The number of events in the test output that start with `~`, the mark of a compact event:',
                inEachPod(`sh -c 'cat ${FILEBEAT_MOCK_DIR}/events*' | grep -c '"message":"~'`),
              ],
              expectOutput: ' [1-9][0-9]*(\\n|$)',
              timeoutSec: 120,
            }]
          : []),
      ];
    },
  },

  logstash: {
    label: 'Logstash',
    upgrade: {
      replaces: "the release's pipelines.yml and the ports of its Service",
      effect: 'Its own pipelines stop, and only the two pipelines of the plan run.',
    },
    integrationMode:
      'Sidecar (`log10x/edge-10x`) injected into the user\'s existing Logstash pod via the upstream `elastic/logstash` chart. The chart uses `extraContainers` (as a YAML pipe-string) + `secretMounts` (not `extraVolumes`) for the license, plus `logstashConfig` (pipelines.yml) and `logstashPipeline` (per-pipeline .conf files). The chart runs a StatefulSet, so Logstash reads no node logs: Beats send events to it. Two pipelines: `ingest` runs your filters once and hands events off to the sidecar over loopback TCP :5044; `destinations` is filter-free and receives processed events back from the sidecar on :5045 to ship to the real backends.',
    helmRepo: 'https://helm.elastic.co',
    helmRepoAlias: 'elastic',
    chartRef: 'elastic/logstash',
    chartAvailability: 'published',
    primaryImageHint: 'log10x/edge-10x',
    primaryContainerName: 'log10x',
    hasTenxSidecar: true,
    selectorStyle: 'legacy-helm',
    selectorLabel: (r) => legacyElasticSelector(r, 'logstash'),
    renderValues: ({ destination, outputHost, optimize, airgapped, licenseSecretName, licenseSecretKey, builtinLicense, engineOptions, engineEnv, policyGit }) => {
      // Logstash chart quirks (vs the other receiver overlays):
      //   - `extraContainers` is a YAML pipe-string, not a list, so the
      //     log10x container block is inlined here rather than taken from
      //     the shared renderLog10xSidecar helper (which emits a
      //     top-level list).
      //   - License is mounted via the chart's `secretMounts` field, not
      //     `extraVolumes`. The chart's `secretMounts[].subPath` projects a
      //     single key from the Secret to a file path on disk.
      const secretName = licenseSecretName ?? 'log10x-license';
      const secretKey = licenseSecretKey ?? 'license-jwt';
      const argLines: string[] = [
        `      - "@run/input/forwarder/logstash"`,
        `      - "@apps/receiver"`,
      ];
      if (optimize) {
        argLines.push(`      - "receiverOptimize"`);
        argLines.push(`      - "true"`);
      }
      for (const [k, v] of destinationEngineOptions(destination)) {
        argLines.push(`      - "${k}"`);
        argLines.push(`      - "${v}"`);
      }
      argLines.push(...engineOptionArgLines('      ', KEEP_EVENT_BOUNDARIES));
      argLines.push(...engineOptionArgLines('      ', extraEngineOptions(destination, engineOptions)));
      const envLines: string[] = builtinLicense
        ? []
        : [
            `      - name: TENX_LICENSE_FILE`,
            `        value: /etc/tenx/license/license.jwt`,
          ];
      if (airgapped) {
        envLines.push(`      - name: TENX_AIRGAPPED`);
        envLines.push(`        value: "true"`);
      }
      envLines.push(...renderPolicyPullEnvLines('      ', policyGit));
      envLines.push(...engineEnvLines('      ', engineEnv));
      const destOutput = renderLogstashDestinationOutput(destination, outputHost);
      const access = logOutputAccess(destination, outputHost);
      const secretMounts: string[] = [
        ...(builtinLicense
          ? []
          : [
              '  - name: tenx-license',
              `    secretName: ${secretName}`,
              '    path: /etc/tenx/license/license.jwt',
              `    subPath: ${secretKey}`,
            ]),
        ...(access.mount
          ? ['  - name: log-output', `    secretName: ${access.mount.secret}`, `    path: ${LOG_OUTPUT_DIR}`]
          : []),
      ];
      const extraEnvs = access.env.length > 0
        ? `

# The login of ${destination === 'mock' ? '' : DESTINATION_NAMES[destination]}, from the Secret the plan creates. Helm replaces lists
# whole, so add any extraEnvs your values already set.
extraEnvs:
${accessEnvLines(access, '  ').join('\n')}`
        : '';
      // No licence: no mount and no secretMounts entry (see renderLog10xSidecar).
      const licenseMount = `
    volumeMounts:
      - name: tenx-tmp
        mountPath: /tmp` + (builtinLicense
        ? ''
        : `
      - name: tenx-license
        mountPath: /etc/tenx/license/license.jwt
        subPath: license.jwt
        readOnly: true`);
      const secretMountsBlock = secretMounts.length === 0
        ? ''
        : `

# ${[
          ...(builtinLicense ? [] : ['The license']),
          ...(access.mount ? ['the certificate authority of Elasticsearch'] : []),
        ].join(' and ').replace(/^t/, 'T')}, through the chart's secretMounts (not extraVolumes).
secretMounts:
${secretMounts.join('\n')}`;
      return `# Receiver overlay for Logstash (upstream elastic/logstash chart).
# Layer on top of your existing values:
#   helm upgrade --install <release> elastic/logstash \\
#     -f your-existing-logstash-values.yaml \\
#     -f <release>-values.yaml --namespace <namespace>

# elastic/logstash quirk: extraContainers is a YAML pipe-string, not a list.
extraContainers: |
  - name: log10x
    image: ${EDGE_MANIFEST_IMAGE}
    imagePullPolicy: IfNotPresent
    securityContext:
      runAsNonRoot: true
      runAsUser: 1000
      readOnlyRootFilesystem: true
      allowPrivilegeEscalation: false
    args:
${argLines.join('\n')}
    env:
${envLines.join('\n')}${licenseMount}
    resources:
      requests: { cpu: 100m, memory: 256Mi }
      limits:   { cpu: 500m, memory: 512Mi }

# The chart takes extraVolumes as a string, like extraContainers.
extraVolumes: |
  - name: tenx-tmp
    emptyDir: {}${secretMountsBlock}${extraEnvs}

# Beats connect to this Service on 5044. In the pod, 5044 belongs to the
# Receiver, so Logstash listens on ${LOGSTASH_BEATS_PORT}.
service:
  type: ClusterIP
  ports:
    - name: beats
      port: 5044
      protocol: TCP
      targetPort: ${LOGSTASH_BEATS_PORT}

# Replaces the release's pipelines.yml, so only these two pipelines run.
# ingest runs your filters and sends to the
# Receiver; destinations consumes returning events filter-free, so
# enrichment runs exactly once.
logstashConfig:
  pipelines.yml: |
    - pipeline.id: ingest
      path.config: "/usr/share/logstash/pipeline/tenx-ingest.conf"
    - pipeline.id: destinations
      path.config: "/usr/share/logstash/pipeline/tenx-destinations.conf"

logstashPipeline:
  tenx-ingest.conf: |
    input {
      # Events from Beats. This Logstash runs as a StatefulSet with no access
      # to the logs of the nodes, so it reads no log files itself.
      beats {
        port => ${LOGSTASH_BEATS_PORT}
      }
    }
    filter {
      # An empty line is no event.
      if [message] =~ /\\A[\\r\\n]*\\z/ {
        drop {}
      }
      mutate {
        add_field => { "cluster" => "$\{CLUSTER_NAME:unset\}" }
        add_field => { "tag" => "k8s.containers" }
      }
    }
    output {
      tcp {
        host  => "127.0.0.1"
        port  => 5044
        codec => json_lines
      }
    }
  tenx-destinations.conf: |
    input {
      tcp {
        host  => "0.0.0.0"
        port  => 5045
        codec => json_lines
      }
    }
    output {
${indent(destOutput, 6)}
    }
`;
    },
    preInstallSteps: ({ namespace, destination, outputHost }) =>
      logOutputSteps({ destination, outputHost, namespace, forwarderLabel: 'Logstash' }),
    postInstallSteps: ({ releaseName, namespace }) => [
      {
        title: 'Point Beats at Logstash',
        rationale:
          'Logstash reads no log files: it takes the events that Beats send to its Service. ' +
          'Set this output in the Filebeat that reads your logs; the checks count events once it sends.',
        commands: [],
        files: [
          {
            path: 'filebeat-output.yml',
            language: 'yaml',
            contents: `output.logstash:\n  hosts: ["${releaseName}-logstash.${namespace}.svc:5044"]\n`,
          },
        ],
      },
    ],
    verifyProbes: ({ releaseName, namespace, destination, optimize }) => {
      const sel = legacyElasticSelector(releaseName, 'logstash');
      const pipelineOut = (id: string) => podHttpCommand(namespace, sel, 9600, `/_node/stats/pipelines/${id}`, `grep -oE '"out":[0-9]+' | sort -t: -k2 -n | tail -1`);
      const probes: VerifyProbe[] = [
        ...sidecarPodProbes('Logstash', namespace, sel),
        {
          name: 'pipeline-wired',
          question: 'Do events from Beats pass through Logstash to the Receiver? The count of events Logstash has sent to the Receiver is above 0.',
          commands: ['# Events the ingest pipeline has sent to the Receiver:', pipelineOut('ingest')],
          expectOutput: '"out":[1-9]',
          timeoutSec: 180,
        },
        {
          name: 'destination-delivery',
          question: `Do the events the Receiver returns leave Logstash for ${destination === 'mock' ? 'its test output' : DESTINATION_NAMES[destination]}?`,
          commands: ['# Events the destinations pipeline has sent out:', pipelineOut('destinations')],
          expectOutput: '"out":[1-9]',
          timeoutSec: 180,
        },
      ];
      if (destination === 'mock') {
        probes.push(...mockProbes({
          namespace, sel, optimize, container: 'logstash', output: 'the stdout output',
          eventPattern: '^\\{.*"@timestamp":',
          compactPattern: '^\\{.*"message":"~',
        }));
      }
      return probes;
    },
  },

  // Vector — upstream `vector/vector` chart with a values overlay (per
  // mksite/docs/apps/receiver/deploy.md). No log10x-repackaged Vector
  // chart exists; the integration is an overlay on top of the upstream
  // chart.
  vector: {
    label: 'Vector',
    upgrade: {
      replaces:
        "the sources, transforms and sinks in the release's customConfig that share a name with those of the plan, or the chart's default config when the release sets no customConfig",
      effect: 'Its other sources and sinks keep running, so an event that both configs read arrives twice.',
      needs: [{ setting: 'mode: tcp', text: 'The fluent source of the plan needs Vector 0.47 or later.' }],
    },
    integrationMode:
      'Sidecar (`log10x/edge-10x`) injected into the user\'s existing Vector pod via the upstream `vector/vector` chart\'s `extraContainers` + `extraVolumes` hooks. The chart\'s `customConfig` is replaced to wire the sidecar bypass: Vector\'s DAG IS the bypass: sources feed an `ingest` transform → `tenx_in` socket sink → the sidecar processes → returns via the `tenx_out` fluent source → the `returned` transform → the `destinations` sink, which reads nothing else.',
    helmRepo: 'https://helm.vector.dev',
    helmRepoAlias: 'vector',
    chartRef: 'vector/vector',
    chartAvailability: 'published',
    primaryImageHint: 'log10x/edge-10x',
    primaryContainerName: 'log10x',
    hasTenxSidecar: true,
    selectorStyle: 'k8s-recommended',
    selectorLabel: (r) => k8sRecommendedSelector(r),
    renderValues: ({ destination, outputHost, optimize, airgapped, licenseSecretName, licenseSecretKey, builtinLicense, backends, backendCredentials, engineOptions, engineEnv, policyGit, awsRegion, installMode }) => {
      const access = logOutputAccess(destination, outputHost, { secretsAsFiles: true });
      const sidecar = renderLog10xSidecar({
        engineOptions,
        engineEnv,
        policyGit,
        destination,
        backends,
        backendCredentials,
        forwarderKind: 'vector',
        optimize,
        airgapped,
        licenseSecretName: licenseSecretName ?? 'log10x-license',
        licenseSecretKey: licenseSecretKey ?? 'license-jwt',
        builtinLicense,
        ...logOutputBlocks(access, { env: 'env', mounts: 'extraVolumeMounts' }),
      });
      const destSink = renderVectorDestinationSink(destination, outputHost, awsRegion);
      const role = installMode === 'upgrade-existing'
        ? ''
        : `# The Agent role is a DaemonSet that reads the container logs of its node, with
# the RBAC the kubernetes_logs source needs. Its read positions stay in the pod,
# so an uninstall leaves nothing on the node.
role: Agent
persistence:
  hostPath:
    enabled: false

`;
      // Vector reads no environment variables in its config by default; it
      // resolves SECRET[...] from the files of the mounted Secret.
      const secretBackend = access.mount
        ? `
  # The login comes from the Secret the plan creates, mounted as files.
  secret:
    log_output:
      type: directory
      path: ${LOG_OUTPUT_DIR}
`
        : '';
      // Elasticsearch reads a dot in a field name as an object, so the labels
      // `app` and `app.kubernetes.io/name` would conflict.
      const labels = destination === 'elasticsearch'
        ? `
        # Elasticsearch reads a dot in a name as an object, so the labels app and
        # app.kubernetes.io/name would conflict.
        labels, err = object(.kubernetes.pod_labels)
        if err == null {
          .kubernetes.pod_labels = map_keys(labels) -> |k| { replace(k, ".", "_") }
        }`
        : '';
      const datadogFields = destination === 'datadog'
        ? `
        # Datadog groups logs by ddsource, service and hostname. Each event gets its
        # container's name as source and service, unless it carries its own, and its
        # node as host.
        own = object(parse_json(string(.message) ?? "") ?? {}) ?? {}
        source = .ddsource || own.ddsource || .kubernetes.container_name
        if source != null { .ddsource = source }
        service = .service || own.service || .kubernetes.container_name
        if service != null { .service = service }
        if .kubernetes.pod_node_name != null { .hostname = .kubernetes.pod_node_name }`
        : '';
      return `# Receiver overlay for Vector (upstream vector/vector chart).
# Layer on top of your existing values:
#   helm upgrade --install <release> vector/vector \\
#     -f your-existing-vector-values.yaml \\
#     -f <release>-values.yaml --namespace <namespace>

${role}${sidecar}

# Passes each event through the Receiver. It takes the place of the chart's
# default config; Helm merges it by name into a customConfig the release has.
# Sources feed the \`ingest\` transform; the destinations sink reads only the
# events the Receiver returns, so enrichment runs exactly once. Vector's DAG IS the bypass.
customConfig:
  data_dir: /vector-data-dir
${secretBackend}
  sources:
    # Replace with your real sources (file, kubernetes_logs, journald,
    # http_server, ...). All sources MUST feed the \`ingest\` transform:
    # anything wired directly to a destination skips Log10x.
    app_logs:
      type: kubernetes_logs

    # Events the Receiver returns. Bind on 0.0.0.0 so kubelet's
    # tcpSocket probe reaches the port from the pod IP; the Receiver still
    # connects via 127.0.0.1 (same pod, same netns).
    tenx_out:
      type: fluent
      mode: tcp
      address: 0.0.0.0:9001

    # Vector's own counters, for the plan's checks.
    vector_metrics:
      type: internal_metrics

  transforms:
    # Enrichment runs here, once, before events go to the Receiver. The return path
    # skips this transform via the DAG wiring below.
    ingest:
      type: remap
      inputs: [app_logs]
      drop_on_abort: true
      source: |
        # An empty line is no event.
        if match(string(.message) ?? "-", r'\\A[\\r\\n]*\\z') { abort }
        .cluster = get_env_var("CLUSTER_NAME") ?? "unset"
        .tag = .source_type${labels}

    # The events the Receiver returns: without its connection notice, without
    # the address of the local connection as their host, and with their time as
    # a timestamp again, which JSON carries as text.
    returned:
      type: remap
      inputs: [tenx_out]
      drop_on_abort: true
      source: |
        if .tag == "${RECEIVER_NOTICE_TAG}" { abort }
        if .host == "127.0.0.1" { del(.host) }
        .timestamp = parse_timestamp(.timestamp, "%+") ?? .timestamp${datadogFields}

  sinks:
    # Send every event to the Receiver.
    tenx_in:
      type: socket
      inputs: [ingest]
      mode: tcp
      address: 127.0.0.1:9000
      # The check at start-up runs before the Receiver listens. The sink still
      # logs a failed connection, and connects again.
      healthcheck: { enabled: false }
      encoding: { codec: json }
      framing: { method: newline_delimited }

    vector_metrics_port:
      type: prometheus_exporter
      inputs: [vector_metrics]
      address: 0.0.0.0:${VECTOR_METRICS_PORT}

    # Destinations read \`returned\` only, never the raw sources or \`ingest\`.
    # That wiring is the enrichment bypass.
${indent(destSink, 4)}
`;
    },
    preInstallSteps: ({ namespace, destination, outputHost, awsRegion }) =>
      logOutputSteps({ destination, outputHost, awsRegion, namespace, forwarderLabel: 'Vector' }),
    verifyProbes: ({ releaseName, namespace, destination, optimize }) => {
      const sel = k8sRecommendedSelector(releaseName);
      const sentBy = (component: string) =>
        podHttpCommand(namespace, sel, VECTOR_METRICS_PORT, '/metrics', `grep -E '^vector_component_sent_events_total\\{.*component_id="${component}"'`);
      const probes: VerifyProbe[] = [
        ...sidecarPodProbes('Vector', namespace, sel),
        {
          name: 'pipeline-wired',
          question: 'Does Vector send its events to the Receiver?',
          commands: ['# Events the tenx_in sink has sent to the Receiver:', sentBy('tenx_in')],
          expectOutput: 'component_id="tenx_in".*\\} [1-9]',
          timeoutSec: 120,
        },
      ];
      if (destination === 'mock') {
        probes.push(...mockProbes({
          namespace, sel, optimize, container: 'vector', output: 'the console sink',
          eventPattern: '^\\{.*"message":',
          compactPattern: '^\\{.*"message":"~',
        }));
      } else {
        probes.push({
          name: 'destination-delivery',
          question: deliveryQuestion('Vector', destination),
          commands: ['# Events the destinations sink has delivered:', sentBy('destinations')],
          expectOutput: 'component_id="destinations".*\\} [1-9]',
          timeoutSec: 120,
        });
      }
      return probes;
    },
  },

  'otel-collector': {
    label: 'OpenTelemetry Collector',
    upgrade: {
      replaces: 'the receivers, processors and exporters of the logs pipeline, and the operators of the filelog receiver',
      effect: 'Its logs stop reaching the exporters they reach now, and go to the exporter of the plan. Its other pipelines stay.',
      needs: [
        { setting: 'datadog.log.source', text: 'The queue settings and the Datadog source of the plan need Collector 0.133 or later.' },
        { setting: 'sizer: bytes', text: 'The queue settings of the plan need Collector 0.132 or later.' },
      ],
    },
    podsOf: 'Collector',
    integrationMode:
      'Receiver sidecar (`log10x/edge-10x`) added to the user\'s existing OpenTelemetry Collector pod via the upstream `open-telemetry/opentelemetry-collector` chart\'s `extraContainers` + `extraVolumes` hooks. The chart\'s `config:` is deep-merged: we add an `otlp/tenx` exporter (sends to the Receiver at 127.0.0.1:4319, since the chart\'s own `otlp` receiver holds 4317 on the pod IP), an `otlp/tenx` receiver (return path on 127.0.0.1:24225), the `filelog` operators (the container parser, then `recombine` to join multi-line events), rewire the `logs` pipeline through `otlp/tenx`, and add a `logs/from-tenx` pipeline that ships the returning events to the user\'s real destinations. Both directions are OTLP/gRPC over loopback. Compacting for Splunk, a `transform/splunk` processor on that pipeline and a `splunk_hec/tenx` exporter of its own send template records to `tenx_dml` and compact events to the compact index, where the Log10x App expands them.',
    helmRepo: 'https://open-telemetry.github.io/opentelemetry-helm-charts',
    helmRepoAlias: 'open-telemetry',
    chartRef: 'open-telemetry/opentelemetry-collector',
    chartAvailability: 'published',
    primaryImageHint: 'log10x/edge-10x',
    primaryContainerName: 'log10x',
    hasTenxSidecar: true,
    selectorStyle: 'k8s-recommended',
    selectorLabel: (r) => k8sRecommendedSelector(r),
    renderValues: ({ destination, outputHost, optimize, airgapped, licenseSecretName, licenseSecretKey, builtinLicense, backends, backendCredentials, engineOptions, engineEnv, policyGit, splunk, installMode, awsRegion, namespace }) => {
      const splunkCompact = destination === 'splunk' && optimize === true;
      const fresh = installMode !== 'upgrade-existing';
      const imageBlock = fresh || splunkCompact
        ? `${fresh ? `# The chart has no default mode or image. The log collection preset adds the
# filelog receiver, which reads every container's log file on the node.
mode: daemonset
presets:
  logsCollection:
    enabled: true
` : ''}${splunkCompact ? `# The contrib image carries the transform processor and the splunk_hec
# exporter that the return pipeline runs.
` : ''}image:
  repository: ${COLLECTOR_CONTRIB_IMAGE}

`
        : '';
      const sidecar = renderLog10xSidecar({
        engineOptions,
        engineEnv,
        policyGit,
        destination,
        backends,
        backendCredentials,
        forwarderKind: 'otel-collector',
        ...(splunkCompact ? {} : logOutputBlocks(logOutputAccess(destination, outputHost), { env: 'extraEnvs', mounts: 'extraVolumeMounts' }, destination === 'datadog' ? COLLECTOR_NODE_ENV : [])),
        optimize,
        splunkAppOptions: splunkCompact,
        forwarderOptions: [
          ['otelCollectorInputPort', OTEL_SIDECAR_ENGINE_PORT],
          ...(splunkCompact ? COLLECTOR_SPLUNK_FORWARDER_OPTIONS : []),
        ],
        ...(splunkCompact
          ? {
              trailingModules: collectorSplunkTrailingModules(splunk),
              podVolumes: `  - name: ${COLLECTOR_SPLUNK_QUEUE_VOLUME}\n    emptyDir: {}`,
            }
          : {}),
        airgapped,
        licenseSecretName: licenseSecretName ?? 'log10x-license',
        licenseSecretKey: licenseSecretKey ?? 'license-jwt',
        builtinLicense,
      });
      // OTel destination exporter declaration + the exporter name(s) the
      // from-tenx pipeline references.
      const { exporterName, exporterBlock } = splunkCompact
        ? { exporterName: COLLECTOR_SPLUNK_EXPORTER, exporterBlock: collectorSplunkExporter(splunk) }
        : renderOtelDestinationExporter(destination, outputHost, awsRegion);
      const tokenEnv = splunkCompact
        ? `

# The HEC token, from the Secret the plan creates, and the node name, which
# transform/splunk sends as the host. Helm replaces lists whole, so add any
# extraEnvs your values already set.
${collectorSplunkTokenEnv()}

# The Splunk exporter's queue, on the pod's emptyDir. Helm replaces lists
# whole, so add any extraVolumeMounts your values already set.
extraVolumeMounts:
  - name: ${COLLECTOR_SPLUNK_QUEUE_VOLUME}
    mountPath: ${COLLECTOR_SPLUNK_QUEUE_DIR}`
        : '';
      const processors = splunkCompact
        ? `
  # Prepares the returning events for the Log10x App: template records to the
  # tenx_dml index as tenx_dml_raw_json, and tenx_time=sender and the original
  # sourcetype as tenx_sourcetype on compact events. An event read from a log
  # file gets the node as its host and that file as its source.
  processors:
${indent(collectorSplunkProcessor(splunk), 4)}

  extensions:
${indent(collectorSplunkQueueExtension(), 4)}
`
        : destination === 'datadog'
          ? `
  # Datadog groups logs by ddsource, service and hostname. Each event gets its
  # container's name as source and service, unless it carries its own, and its
  # node as host.
  processors:
${indent(COLLECTOR_DATADOG_PROCESSORS, 4)}
`
          : '';
      const fromTenx = splunkCompact
        ? `      # New egress pipeline. No enrichment here: transform/splunk only sets
      # what the Log10x App reads. A refusal from memory_limiter makes the
      # Receiver send the request again.
      logs/from-tenx:
        receivers: [otlp/tenx]
        processors: [memory_limiter, transform/splunk]
        exporters: [${exporterName}]`
        : `      # New egress pipeline. ${destination === 'datadog' ? 'No enrichment here: the processors only set what\n      # Datadog groups logs by.' : 'Processor-free so enrichment runs exactly once.'}
      logs/from-tenx:
        receivers: [otlp/tenx]${destination === 'datadog' ? '\n        processors: [transform/datadog, groupbyattrs/datadog]' : ''}
        exporters: [${exporterName}]`;
      return `# Log10x Receiver overlay for the OpenTelemetry Collector (upstream open-telemetry/opentelemetry-collector chart).
# Layer on top of your existing values:
#   helm upgrade --install <release> open-telemetry/opentelemetry-collector \\
#     -f your-existing-otel-values.yaml \\
#     -f my-receiver.yaml --namespace <namespace>

${imageBlock}${sidecar}${tokenEnv}

# config: is deep-merged with chart defaults and your existing values.
# We add: an otlp/tenx exporter (sends to the Receiver), an otlp/tenx
# receiver (takes the events back), the filelog operators that join multi-line
# events, rewire the logs pipeline through the Receiver, and add a
# logs/from-tenx pipeline that ships returning events to your real
# destinations.
config:
  receivers:
    # The Receiver returns events over loopback, from its container in this pod.
    otlp/tenx:
      protocols:
        grpc:
          endpoint: 127.0.0.1:24225

    # Helm replaces this list wholesale, so it stands in for the operators
    # your filelog receiver runs today (the chart's logsCollection preset runs
    # the container parser alone). Keep any others you rely on.
    filelog:
      # The logs of these pods themselves, which would feed back. This list
      # replaces the chart's, so add any path your filelog receiver excludes.
      exclude:
${ownPodLogGlobs('opentelemetry-collector', namespace).map((g) => `        - ${g}`).join('\n')}
      operators:
        # Parses the container runtime's line format and rejoins the lines the
        # runtime split. Every runtime line starts with a timestamp, so
        # multi-line events are joined after this parser, on the parsed body.
        - type: container
        # An empty line is no event.
        - type: filter
          expr: 'body matches "^[\\\\r\\\\n]*$"'
        # A line that starts with whitespace or with "at " continues the event
        # before it (stack frames); any other line starts a new event.
        - type: recombine
          combine_field: body
          combine_with: "\\n"
          is_first_entry: 'not (body matches "^(\\\\s|at )")'
          # An event larger than the queue's batch max_size is dropped with its
          # request, so a combined event stops growing well below it.
          max_log_size: 512KiB

  exporters:
    # The Receiver listens on ${OTEL_SIDECAR_ENGINE_PORT}: the chart's own otlp receiver holds 4317 on
    # the pod IP, which the two containers share.
    otlp/tenx:
      endpoint: 127.0.0.1:${OTEL_SIDECAR_ENGINE_PORT}
      tls:
        insecure: true
      # The Receiver answers an export once its lines are written back and
      # acknowledged, which can take its group flush timeout (5 s) plus its
      # output flush interval (1 s). Below that, an export still being
      # processed times out and is sent again.
      timeout: 30s
      # Retry for as long as the Receiver is unreachable or refuses a request (it
      # refuses with UNAVAILABLE when its queue is full).
      retry_on_failure:
        enabled: true
        max_elapsed_time: 0
      sending_queue:
        enabled: true
        # One sender keeps records in the order they were read; the Receiver
        # groups multi-line events from consecutive records.
        num_consumers: 1
        # A full queue backs the receivers up instead of dropping a batch.
        block_on_overflow: true
        # Requests to the Receiver stay under the gRPC message limit it
        # accepts.
        batch:
          flush_timeout: 1s
          sizer: bytes
          min_size: 1048576
          max_size: 2097152
${exporterBlock ? `${indent(exporterBlock, 4)}\n` : ''}${processors}
  service:${splunkCompact ? `
    # Helm replaces this list whole: keep health_check, which the chart needs,
    # and any other extension your values list.
    extensions: [health_check, ${COLLECTOR_SPLUNK_QUEUE_STORAGE}]` : ''}
    pipelines:
      # Replace your existing logs pipeline (Helm merges these lists
      # wholesale; spell out everything you need).
      logs:
        receivers: [filelog]                # ← your existing receivers
        processors:
          - memory_limiter
          - batch
        exporters: [otlp/tenx]

${fromTenx}
`;
    },
    preInstallSteps: ({ releaseName, namespace, destination, outputHost, awsRegion, optimize, installMode, splunk }) =>
      destination === 'splunk' && optimize === true
        ? collectorSplunkPlanSteps(namespace, splunk, { installMode, selector: k8sRecommendedSelector(releaseName) })
        : logOutputSteps({ destination, outputHost, awsRegion, namespace, forwarderLabel: 'The Collector' }),
    verifyProbes: ({ releaseName, namespace, destination, optimize, splunk }) => {
      const sel = k8sRecommendedSelector(releaseName);
      const collectorMetrics = `for p in $(kubectl -n ${namespace} get pod -l ${sel} -o jsonpath='{.items[*].metadata.name}'); do kubectl get --raw "/api/v1/namespaces/${namespace}/pods/$p:8888/proxy/metrics"; done`;
      const probes: VerifyProbe[] = [
        {
          name: 'pods-ready',
          question: 'Are all OpenTelemetry Collector pods Ready?',
          commands: [`kubectl -n ${namespace} wait --for=condition=Ready pod -l ${sel} --timeout=5m`],
          expectOutput: 'condition met',
          timeoutSec: 300,
        },
        {
          name: 'sidecar-alive',
          question: 'Does each Collector pod run the Receiver?',
          commands: [receiverSidecarReadyCommand(namespace, sel)],
          expectOutput: 'log10x ready=true',
        },
        {
          name: 'pipeline-wired',
          question: 'Does the Collector send its log records to the Receiver?',
          commands: [
            "# Log records the otlp/tenx exporter has sent to the Receiver, from the Collector's own metrics on :8888:",
            collectorSentRecords(namespace, sel, 'otlp(_grpc)?/tenx'),
          ],
          expectOutput: 'exporter="otlp(_grpc)?/tenx".*\\} [1-9]',
          timeoutSec: 120,
        },
      ];
      if (destination === 'mock') {
        probes.push(...mockProbes({
          namespace, sel, optimize, container: 'opentelemetry-collector', output: 'the debug exporter',
          eventPattern: '^Body: ',
          compactPattern: '^Body: Str\\(~',
        }));
      } else if (destination !== 'splunk') {
        const exporter = { elasticsearch: 'elasticsearch', datadog: 'datadog', cloudwatch: 'awscloudwatchlogs' }[destination];
        probes.push({
          name: 'destination-delivery',
          question: deliveryQuestion('the Collector', destination),
          commands: [`# Log records the ${exporter} exporter has delivered:`, collectorSentRecords(namespace, sel, exporter)],
          expectOutput: `exporter="${exporter}".*\\} [1-9]`,
          timeoutSec: 120,
        });
      }
      if (optimize && destination === 'splunk') {
        const ci = splunk?.compactIndex ?? '<compact index>';
        probes.push(
          {
            name: 'splunk-hec-sent',
            question: `Do records from the Collector reach Splunk? The \`${COLLECTOR_SPLUNK_EXPORTER}\` exporter counts the records it has sent, and the count is above 0.`,
            commands: [
              `${collectorMetrics} | grep '^otelcol_exporter_sent_log_records' | grep 'exporter="${COLLECTOR_SPLUNK_EXPORTER}"' | awk '$NF > 0'`,
            ],
            expectOutput: COLLECTOR_SPLUNK_EXPORTER,
            timeoutSec: 120,
          },
          {
            name: 'splunk-hec-failed',
            question: `Did Splunk accept every record the Collector sent? The result reads \`no failed records\`. The count of failed records comes from the \`${COLLECTOR_SPLUNK_EXPORTER}\` exporter.`,
            commands: [
              '# Splunk refuses template records here when the token does not allow tenx_dml.',
              `${collectorMetrics} | awk '/exporter="splunk_hec\\/tenx"/ { seen = 1 } /^otelcol_exporter_send_failed_log_records/ && /exporter="splunk_hec\\/tenx"/ && $NF > 0 { failed = 1 } END { print (seen ? (failed ? "failed records" : "no failed records") : "no exporter metrics") }'`,
            ],
            expectOutput: 'no failed records',
            timeoutSec: 120,
          },
          isSplunkCloud(splunk) ? webProbe({
            name: 'splunk-expanded',
            question: 'Does the `tx` search macro return every original event? Run the search in Splunk Web; the Log10x App\'s macro rebuilds each original event from its compact one.',
            searches: [{
              search: allExpandedSearch(ci),
              expect: 'One row whose `verdict` reads `all expanded`. The search reads the events of the last hour that are at least ten minutes old, so run it ten minutes after the first events. While none is that old, `verdict` reads `no event that old yet`.',
            }],
            timeoutSec: 900,
          }) : {
            name: 'splunk-expanded',
            question: 'Does the `tx` search macro return every original event? The result reads `all expanded`. The Log10x App\'s macro rebuilds each original event from its compact one.',
            commands: [
              '# The app loads new template records every five minutes, so this reads the events of the last hour that are at least ten minutes old: run it ten minutes after the first events. While none is that old, it reads `no event that old yet`.',
              '# Set SPLUNK_USER and SPLUNK_SEARCH_HEAD first; curl asks for the password.',
              `curl -sk -u "$SPLUNK_USER" "https://$SPLUNK_SEARCH_HEAD:8089/services/search/jobs/export" -d output_mode=csv --data-urlencode search='search ${allExpandedSearch(ci)}'`,
            ],
            expectOutput: 'all expanded',
            timeoutSec: 120,
          },
          {
            name: 'splunk-hec-errors',
            question: `Is the Collector's log free of ${COLLECTOR_SPLUNK_EXPORTER} errors? An error line gives the reason when Splunk refuses records.`,
            commands: [
              `kubectl -n ${namespace} logs -l ${sel} -c opentelemetry-collector --tail=500 | awk '/splunk_hec\\/tenx/ && /\\terror\\t|"level":"error"/ { bad = 1; print } END { print (NR ? (bad ? "errors above" : "no errors") : "no log lines") }'`,
            ],
            expectOutput: 'no errors',
            timeoutSec: 120,
          },
          // Last, so the plan ends on the result of the test.
          isSplunkCloud(splunk) ? cloudResultProbe(ci) : {
            name: 'splunk-result',
            question: 'How much smaller is the last hour of events in Splunk? The last row reads `measured`, and `events_smaller_pct` gives the answer in percent. `license_bytes` is what Splunk counted against the license.',
            commands: [
              '# Set SPLUNK_USER and SPLUNK_SEARCH_HEAD first; each of the two searches asks for the password.',
              '# The first shows the newest compact event beside the newest event `tx` rebuilds. The second prints one row for the last hour.',
              '# events and original_chars: the events of the last hour after tx rebuilds them. compact_chars: the same events as indexed.',
              '# template_chars: the template records, sent once per pattern. license_bytes: what Splunk counted against the license for both indexes.',
              '# events_smaller_pct and smaller_pct_with_templates: how much smaller the compact events are, without and with the template records.',
              `curl -sk -u "$SPLUNK_USER" "https://$SPLUNK_SEARCH_HEAD:8089/services/search/jobs/export" -d output_mode=csv --data-urlencode search='search index=${ci} NOT sourcetype=hec_token_check earliest=-60m | head 1 | eval compact=_raw | table _time compact | appendcols [search earliest=-60m \`tx\` index=${ci} | head 1 | eval expanded=_raw | table expanded]' && \\
curl -sk -u "$SPLUNK_USER" "https://$SPLUNK_SEARCH_HEAD:8089/services/search/jobs/export" -d output_mode=csv --data-urlencode search='search earliest=-60m \`tx\` index=${ci} | stats count as events sum(eval(len(_raw))) as original_chars | appendcols [search index=${ci} NOT sourcetype=hec_token_check earliest=-60m | stats sum(eval(len(_raw))) as compact_chars] | appendcols [search index=tenx_dml NOT sourcetype=hec_token_check earliest=-60m | stats sum(eval(len(_raw))) as template_chars] | appendcols [search index=_internal source=*license_usage.log type=Usage (idx=${ci} OR idx=tenx_dml) earliest=-60m | stats sum(b) as license_bytes] | fillnull value=0 | eval events_smaller_pct=if(original_chars>0, round(100*(1-compact_chars/original_chars), 1), null()), smaller_pct_with_templates=if(original_chars>0, round(100*(1-(compact_chars+template_chars)/original_chars), 1), null()), verdict=if(events>0 AND compact_chars>0, "measured", "no figure")'`,
            ],
            expectOutput: 'measured',
            timeoutSec: 120,
          },
        );
      }
      return probes;
    },
  },

  'cribl-stream': criblForwarderSpec('stream'),

  'cribl-edge': criblForwarderSpec('edge'),
};

/**
 * Values for `cribl/logstream-workergroup` or `cribl/edge`: the sidecar in
 * `extraContainers`, which the chart renders into the Worker or Edge pod.
 * Neither chart has a pod-volume key of its own, so the engine writes /tmp in
 * its image (world-writable) and a licence Secret, when there is one, reaches
 * the pod through `extraSecretMounts`. A fresh release also carries the Leader
 * connection, which an upgrade keeps from the release's values. The Edge
 * values leave `extraVolumeMounts` unset, so the chart's `host-root` mount stays.
 */
function renderCriblValues(opts: Omit<Log10xSidecarOptions, 'forwarderKind' | 'splunkAppOptions'> & {
  product: CriblProduct;
  installMode?: 'upgrade-existing' | 'fresh-release';
  cribl?: CriblPlanOptions;
}): string {
  const c = CRIBL_CHARTS[opts.product];
  const splunkCompact = opts.destination === 'splunk' && opts.optimize === true;
  const profile = splunkCompact ? opts.cribl?.fieldProfile : undefined;
  const { argLines, envLines } = log10xSidecarArgsAndEnv({
    ...opts,
    forwarderKind: 'otel-collector',
    splunkAppOptions: splunkCompact,
    // Cribl's Event Breakers already split the stream into whole events.
    forwarderOptions: [['groupJoinLines', 'false']],
    trailingModules: profile ? [fieldProfileModule(profile)] : [],
  });
  const licensed = !opts.builtinLicense;
  const mounts = licensed
    ? `
    volumeMounts:
      - name: tenx-license
        mountPath: /etc/tenx/license/license.jwt
        subPath: ${opts.licenseSecretKey}
        readOnly: true`
    : '';
  const secretMounts = licensed
    ? `

# The licence Secret as a pod volume. The chart also mounts it in the ${c.pod}
# container, at the same path.
extraSecretMounts:
  - name: tenx-license
    secretName: ${opts.licenseSecretName}
    mountPath: /etc/tenx/license
    defaultMode: 288  # 0440
    readOnly: true`
    : '';
  const leaderValues = opts.product === 'edge'
    ? `cribl:
  leader: "tcp://<leader auth token>@<leader host>:4200?group=<fleet>"`
    : `config:
  host: <leader host>
  group: <worker group>
  token: <leader auth token>`;
  const leader = opts.installMode === 'upgrade-existing'
    ? ''
    : `
# The Leader this ${c.group} connects to.
${leaderValues}
`;
  return `# Receiver overlay for a ${c.label} ${c.group} (cribl/${c.chart} chart).
# Each ${c.pod} pod runs the Log10x Receiver beside the ${c.pod} container. The
# Destination to_tenx reaches it on 127.0.0.1:4317, and it sends events back to
# the Source from_tenx on port 24225. Helm replaces lists whole, so add to each
# list below the entries your values already set under the same key.
${leader}
extraContainers:
  - name: log10x
    image: ${EDGE_MANIFEST_IMAGE}
    imagePullPolicy: IfNotPresent
    securityContext:
      runAsNonRoot: true
      runAsUser: 1000
      allowPrivilegeEscalation: false
    args:
${argLines.join('\n')}
    env:
${envLines.join('\n')}${mounts}
    resources:
      requests: { cpu: 500m, memory: 512Mi }
      limits:   { memory: 1Gi }${secretMounts}
`;
}

// ── Standalone Reporter spec (reporter-10x chart) ──
//
// Architecturally distinct from the inline specs above: the `reporter-10x`
// chart deploys a parallel DaemonSet (fluent-bit + tenx-edge) that tails
// the same /var/log/containers/*.log files the user's existing forwarder
// already tails, WITHOUT replacing or reconfiguring that forwarder. It is
// zero-touch: no values to patch on the user's prod pipeline, no pods to
// restart on their critical path.
//
// A separate export rather than a 6th entry in
// RECEIVER_FORWARDER_SPECS because that map is keyed by which user
// forwarder kind the receiver rewires — and standalone rewires none. It
// runs alongside whatever the user has (or nothing). Callers select
// standalone via `shape: 'standalone'` in ReporterAdviseArgs;
// `forwarder` stays in the plan as detected context only.
//
// Only supports app=reporter (kind=report). The reporter-10x chart has no
// path to hook into the user's forwarder's output to filter / compact
// events — it only emits metrics. Callers passing app='receiver' or
// optimize=true with shape='standalone' get a blocker.
export const STANDALONE_SPEC: ForwarderSpec = {
  label: 'Standalone Reporter (reporter-10x)',
  upgrade: {
    replaces: "the release's values that the plan sets too",
    effect: 'The other forwarders of the cluster keep their config.',
  },
  integrationMode:
    'Parallel DaemonSet using the log10x/reporter-10x chart: bundles fluent-bit + tenx-edge. Tails /var/log/containers/*.log alongside your existing forwarder without touching it. Report-mode only (metrics, no filtering or encoded output).',
  helmRepo: 'https://log-10x.github.io/helm-charts',
  helmRepoAlias: 'log10x',
  chartRef: 'log10x/reporter-10x',
  chartAvailability: 'published',
  primaryImageHint: 'log10x/edge-10x',
  primaryContainerName: 'tenx',
  hasTenxSidecar: true,
  selectorStyle: 'k8s-recommended',
  selectorLabel: (r) => k8sRecommendedSelector(r),
  renderValues: ({ licenseJwt, isDemoLicense, licenseSecretName, licenseSecretKey, builtinLicense, releaseName, backends, backendCredentials, airgapped }) => {
    // reporter-10x uses a flat values layout: top-level log10xLicenseJwt
    // + runtimeName (NOT nested under `tenx:`). The chart turns the JWT
    // into a Kubernetes Secret and mounts it as a file pointed at by
    // TENX_LICENSE_FILE inside the engine container.
    //
    // Demo licenses (transient, 14-day, anonymous): inline the JWT in
    // values.yaml — chart creates a Secret on its own from that value.
    // One-step setup, fine for demos.
    //
    // Real (user) licenses: never write the JWT into values.yaml.
    // Instead, point the chart at an existing Secret the user creates
    // out-of-band. The chart's `licenseSecret.create=false` mode skips
    // the auto-Secret generation and mounts the user's existing one.
    //
    // No licence (builtin, the default): emit no licence value at all.
    // Chart 1.2.0+ renders no Secret, no TENX_LICENSE_FILE and no mount when
    // `log10xLicenseJwt` is empty and `licenseSecret.create` keeps its
    // default, and the engine runs its built-in Free tier.
    //
    // `gitToken` and `config.git` defaults are deliberately not emitted:
    // both match chart defaults, and the chart's secret-template only
    // creates the git-token Secret when `config.git.enabled` OR
    // `symbols.git.enabled` is true (neither is by default). The engine
    // reads config from a baked-in image path in default deployments.
    //
    // Airgapped is the chart's TOP-LEVEL `airgapped:` value (NOT a tenx
    // env var as in the Receiver overlays); the chart secret-templates
    // and engine launch args branch off it. Additional metrics backends
    // wire via `tenx.extraArgs` + `tenx.extraEnv` — same shape as
    // Receiver overlays.
    const airgappedLine = airgapped ? `\nairgapped: true` : '';
    const extras = renderTenxExtraArgsAndEnv({ backends, backendCredentials, airgapped, airgappedAsEnvVar: false });
    const tenxBlock = extras
      ? `\ntenx:${extras}\n`
      : '';
    const licenseBlock = builtinLicense
      ? `# No license: the engine runs its built-in Free tier (up to 10 nodes,
# no expiry, airgapped). To license it, set log10xLicenseJwt,
# or point licenseSecret at a Secret holding the JWT.`
      : isDemoLicense === false
      ? `log10xLicenseJwt: ""          # Provided via the Secret below (create it before \`helm upgrade\`)
licenseSecret:
  create: false
  existingSecret: ${licenseSecretName ?? 'log10x-license'}
  secretKey: ${licenseSecretKey ?? 'license-jwt'}`
      : `log10xLicenseJwt: "${licenseJwt}"`;
    return `# reporter-10x: non-invasive parallel DaemonSet.
# Runs alongside the user's existing forwarder without touching it.
${licenseBlock}
runtimeName: "${releaseName}"${airgappedLine}${tenxBlock}`;
  },
  verifyProbes: ({ releaseName, namespace }) => {
    const sel = k8sRecommendedSelector(releaseName);
    return [
      {
        name: 'pods-ready',
        question: 'Are all Reporter pods Ready? The command prints `condition met` for each pod.',
        commands: [`kubectl -n ${namespace} wait --for=condition=Ready pod -l ${sel} --timeout=5m`],
        expectOutput: 'condition met',
        timeoutSec: 300,
      },
      {
        name: 'processor-alive',
        question: 'Is the Log10x container of each Reporter pod running?',
        commands: [
          `kubectl -n ${namespace} get pod -l ${sel} -o jsonpath='{range .items[*]}{.metadata.name}{" tenx ready="}{.status.containerStatuses[?(@.name=="tenx")].ready}{"\\n"}{end}'`,
        ],
        expectOutput: 'tenx ready=true',
      },
      {
        name: 'metrics-publishing',
        question: 'Has the Reporter started publishing its TenXSummary metrics?',
        commands: [
          '# The Reporter logs one line per metrics backend as it starts.',
          `kubectl -n ${namespace} logs -l ${sel} -c tenx --tail=-1 | grep -m3 -F 'Publishing TenXSummary'`,
        ],
        expectOutput: 'Publishing TenXSummary',
        timeoutSec: 300,
      },
    ];
  },
};

// ── Destination-specific sub-renderers ──
// One place per forwarder for destination logic.

/**
 * The log files of a release's own containers, named
 * `<pod>_<namespace>_<container>-<id>.log`. A pod of the reader's whose name
 * contains the forwarder's is still read.
 */
function ownLogGlobs(container: string, namespace = '*'): string[] {
  return [container, 'log10x'].map((c) => `/var/log/containers/*_${namespace}_${c}-*.log`);
}

/** The same files under `/var/log/pods`, as `<namespace>_<pod>_<uid>/<container>/<run>.log`. */
function ownPodLogGlobs(container: string, namespace = '*'): string[] {
  return [container, 'log10x'].map((c) => `/var/log/pods/${namespace}_*/${c}/*.log`);
}

/** The container logs a release reads: every namespace's, or one beside an existing release. */
function containerLogPath(beside?: BesideRelease): string {
  return beside ? `/var/log/containers/*_${beside.logsNamespace}_*.log` : '/var/log/containers/*.log';
}

// Exclude all known log-forwarder container logs from the tail input.
// Without this, every forwarder on a node tails every OTHER forwarder's
// output, producing runaway recursion where each event contains all the
// prior forwarded events escaped inside. The resulting 40KB+ events
// crash the tenx aggregator with ArrayIndexOutOfBoundsException / OOM.
const FORWARDER_EXCLUDE_GLOBS =
  '/var/log/containers/*fluent-bit*.log,/var/log/containers/*fluentd*.log,/var/log/containers/*filebeat*.log,/var/log/containers/*logstash*.log,/var/log/containers/*otel-collector*.log,/var/log/containers/*opentelemetry-collector*.log';

const FORWARDER_EXCLUDE_REGEX = [
  '.*fluent-bit.*\\.log$',
  '.*fluentd.*\\.log$',
  '.*filebeat.*\\.log$',
  '.*logstash.*\\.log$',
  '.*otel-collector.*\\.log$',
  '.*opentelemetry-collector.*\\.log$',
];

/**
 * Kubernetes metadata the Splunk compact output sends as HEC indexed fields,
 * named after the keys the `nest` lift in renderFluentBitDestinationFilters
 * produces from the kubernetes filter's `kubernetes` map.
 */
const SPLUNK_APP_OPTIONS: Array<[string, string]> = [
  ['varMaxRecurIndexes', '0'],
  ['timestampZone', 'UTC'],
  ['timestampMaxPerObject', '1'],
];

/**
 * Engine options a destination needs on every Receiver install. Datadog index
 * filters, monitors and Log Explorer queries select a pattern by `@tenx_hash`,
 * and the Receiver stamps that field on returned events only when this option
 * names it.
 */
export function destinationEngineOptions(destination?: OutputDestination): Array<[string, string]> {
  return destination === 'datadog' ? [['symbolMessageHashField', 'tenx_hash']] : [];
}

/** The record field that carries a line's container runtime time through the Receiver. */
const RECORD_TIME_FIELD = 'tenx_record_time';

/** The file Fluent Bit reads the parser of that field from. */
const FLUENT_BIT_TIME_PARSERS_FILE = 'tenx_parsers.conf';

/** The tag of the notice the Receiver sends when it connects to the forwarder. */
const RECEIVER_NOTICE_TAG = 'tenx-stdout';

/**
 * The indexed field `tenx_time=sender` keeps the HEC time of a compact event.
 * Without it the Log10x App sets `_time` from the timestamp in the event's text
 * (its transforms.conf, [tenx-event-time]). Template records take the index time.
 */
const SPLUNK_TIME_FIELD = 'tenx_time';

const SPLUNK_K8S_FIELDS = [
  'stream',
  'k8s_namespace_name',
  'k8s_pod_name',
  'k8s_pod_id',
  'k8s_container_name',
  'k8s_container_image',
  'k8s_docker_id',
  'k8s_host',
];

/**
 * Filters a destination needs on returning `tenx.*` records. Splunk in compact
 * mode lifts the `kubernetes` map to top-level `k8s_*` keys so its output can
 * name them as indexed fields. Datadog gets the
 * source, service and host of each event. Returns lines indented for the `filters:` block,
 * or an empty string.
 */
function renderFluentBitDestinationFilters(destination: OutputDestination, optimize?: boolean, splunk?: SplunkHecOptions): string {
  if (destination === 'datadog') {
    // The output's dd_* options hold one value for every event, so the fields
    // Datadog reads are set on each event from its Kubernetes metadata.
    return `
    # Datadog groups logs by ddsource, service and hostname. Each event gets its
    # container's name as source and service, unless it carries its own, and its
    # node as host.
    [FILTER]
        Name nest
        Match tenx.*
        Operation lift
        Nested_under kubernetes
        Add_prefix tenx_k8s_

    [FILTER]
        Name modify
        Match tenx.*
        Copy tenx_k8s_container_name ddsource
        Copy tenx_k8s_container_name service
        Hard_copy tenx_k8s_host hostname

    [FILTER]
        Name nest
        Match tenx.*
        Operation nest
        Wildcard tenx_k8s_*
        Nest_under kubernetes
        Remove_prefix tenx_k8s_
`;
  }
  if (destination !== 'splunk' || !optimize) return '';
  return `
    [FILTER]
        Name          nest
        Match_Regex   ^tenx\\.(?!tenx-template).*
        Operation     lift
        Nested_under  kubernetes
        Add_prefix    k8s_

    # ${splunk?.sourcetype ? 'tenx_sourcetype is the sourcetype of the raw events. ' : ''}tenx_time=sender keeps
    # the event's time; without it the Log10x App reads one from its text.
    [FILTER]
        Name          modify
        Match_Regex   ^tenx\\.(?!tenx-template).*
        Add           ${SPLUNK_TIME_FIELD} sender${splunk?.sourcetype ? `
        Add           tenx_sourcetype ${splunk.sourcetype}` : ''}
`;
}

/**
 * Renders the destination `[OUTPUT]` block for the Fluent Bit receiver
 * overlay. This is the second [OUTPUT] in the chain — Match tenx.* —
 * consuming the post-sidecar tagged events emitted back into Fluent Bit
 * by the egress `[INPUT] forward Tag_Prefix tenx.`. The handoff
 * `[OUTPUT] forward Match kube.*` (events going TO the sidecar) is
 * constant and lives in the template body.
 *
 * Returns lines already indented with 4 spaces (config.outputs is a
 * pipe-string in YAML; the renderer concatenates this onto the template).
 */
function renderFluentBitDestinationOutput(
  destination: OutputDestination,
  outputHost?: string,
  splunkHecToken?: string,
  optimize?: boolean,
  splunk?: SplunkHecOptions,
  awsRegion?: string,
  beside?: BesideRelease,
): string {
  const compactIndex = splunk?.compactIndex;
  if (destination === 'mock') {
    return `    # Destination for processed tenx.* events. Replace with your real
    # destination (es, splunk, kafka, s3, ...): this stdout block is
    # safe for dogfooding.
    [OUTPUT]
        Name stdout
        Match tenx.*
        Format json_lines`;
  }
  if (destination === 'elasticsearch') {
    const e = elasticsearchEndpoint(outputHost);
    return `    # Writes the daily indices ${beside?.releaseName ?? 'logstash'}-YYYY.MM.DD.
    [OUTPUT]
        Name es
        Match tenx.*
        Host ${e.host}
        Port ${e.port}${e.secured ? `
        HTTP_User \${ES_USERNAME}
        HTTP_Passwd \${ES_PASSWORD}
        TLS On
        TLS.Verify On
        TLS.CA_File ${LOG_OUTPUT_DIR}/ca.crt` : ''}
        Logstash_Format On${beside ? `
        Logstash_Prefix ${beside.releaseName}` : ''}
        # Elasticsearch 8 refuses a document type; 7 accepts its absence.
        Suppress_Type_Name On
        # Elasticsearch reads a dot in a name as an object, so the labels app
        # and app.kubernetes.io/name would conflict.
        Replace_Dots On
        Trace_Error On
        Retry_Limit False
        storage.total_limit_size 1G`;
  }
  if (destination === 'splunk' && optimize) {
    const cloud = isSplunkCloud(splunk);
    const hec = cloudHec(splunk);
    const host = hec?.host ?? outputHost ?? 'splunk-hec.example.com';
    const port = hec?.port ?? '8088';
    const token = splunkHecToken ?? 'REPLACE_WITH_HEC_TOKEN';
    const fields = [...(splunk?.sourcetype ? ['tenx_sourcetype'] : []), SPLUNK_TIME_FIELD, ...SPLUNK_K8S_FIELDS]
      .map((f) => `        event_field       ${f} $${f}`)
      .join('\n');
    return `${cloud ? `${trialCertificateComment('TLS.Verify Off in both Splunk outputs', '    ')}` : `    # For a lab HEC with Splunk's default self-signed certificate, set
    # TLS.Verify Off in both Splunk outputs. Production keeps On.`}
    # Fluent Bit sends a batch again after a connection error, a 408, a 429 or a 5xx.
    # It drops a batch HEC refuses with another 4xx, such as 403 for a bad token.

    # Template records go to tenx_dml, where the Log10x App reads them.
    [OUTPUT]
        Name              splunk
        Match             tenx.tenx-template
        Host              ${host}
        Port              ${port}
        TLS               On
        TLS.Verify        On
        Splunk_Token      ${token}
        event_index       tenx_dml
        event_sourcetype  tenx_dml_raw_json
        Retry_Limit       False
        storage.total_limit_size 1G

    # Compact events. host is the node, source the container's log file, and
    # the Kubernetes metadata goes as indexed fields.${compactIndex ? '' : `
    # They name no index, so they go to the HEC token's default index.`}
    [OUTPUT]
        Name              splunk
        Match_Regex       ^tenx\\.(?!tenx-template).*
        Host              ${host}
        Port              ${port}
        TLS               On
        TLS.Verify        On
        Splunk_Token      ${token}${compactIndex ? `
        event_index       ${compactIndex}` : ''}
        event_sourcetype  tenx_encoded
        event_host        $k8s_host
        event_source      $source
        event_key         $log
${fields}
        Retry_Limit       False
        storage.total_limit_size 1G`;
  }
  if (destination === 'splunk') {
    return `    [OUTPUT]
        Name splunk
        Match tenx.*
        Host ${outputHost ?? 'splunk-hec.example.com'}
        Port 8088
        TLS On
        Splunk_Token ${splunkHecToken ?? 'REPLACE_WITH_HEC_TOKEN'}
        Retry_Limit False
        storage.total_limit_size 1G`;
  }
  if (destination === 'datadog') {
    const dd = datadogEndpoint(outputHost);
    return `    [OUTPUT]
        Name datadog
        Match tenx.*
        Host ${dd.host}
        Port ${dd.port}
        TLS ${dd.scheme === 'https' ? 'On' : 'Off'}
        apikey \${DD_API_KEY}${beside ? `
        # Tells these events from those of ${beside.existing.name}.
        dd_tags ${besideDatadogTag(beside.releaseName)}` : ''}
        Retry_Limit False
        storage.total_limit_size 1G`;
  }
  if (destination === 'cloudwatch') {
    return `    [OUTPUT]
        Name cloudwatch_logs
        Match tenx.*
        region ${awsRegion ?? DEFAULT_AWS_REGION}
        log_group_name ${cloudwatchLogGroup(outputHost)}
        # One stream per node and log file.
        log_stream_prefix ${beside ? `${beside.releaseName}-` : ''}\${K8S_NODE_NAME}-
        auto_create_group On
        Retry_Limit False
        storage.total_limit_size 1G`;
  }
  return '';
}

function renderFluentBitOutput(
  destination: OutputDestination,
  outputHost?: string,
  splunkHecToken?: string
): string {
  if (destination === 'mock') {
    // NOTE: uses `record_modifier` not `modify`. fluent-bit's modify
    // filter regex-compiles every Add value; `[TENX-MOCK]` is read as
    // an unterminated character class and the filter crashes at init.
    // `record_modifier` treats the value as a literal string.
    return `config:
  inputs: |
    [INPUT]
        Name tail
        Path /var/log/containers/*.log
        Exclude_Path ${FORWARDER_EXCLUDE_GLOBS}
        multiline.parser docker, cri
        Tag kube.*
        Mem_Buf_Limit 5MB
        Skip_Long_Lines On
  outputs: |
    ${MOCK_OUTPUT_NOTE}
    [OUTPUT]
        Name   stdout
        Match  *
        Format json_lines
  filters: |
    [FILTER]
        Name   record_modifier
        Match  *
        Record _tenx_mock_prefix TENX-MOCK`;
  }
  if (destination === 'elasticsearch') {
    return `config:
  outputs: |
    [OUTPUT]
        Name   es
        Match  kube.*
        Host   ${outputHost ?? 'elasticsearch-master'}
        Logstash_Format On`;
  }
  if (destination === 'splunk') {
    return `config:
  outputs: |
    [OUTPUT]
        Name         splunk
        Match        *
        Host         ${outputHost ?? 'splunk-hec.example.com'}
        Port         8088
        TLS          On
        Splunk_Token ${splunkHecToken ?? 'REPLACE_WITH_HEC_TOKEN'}`;
  }
  return '';
}

/**
 * The buffer of a Fluentd output to a destination. It is on disk with a size
 * limit, so the return input always accepts what the Receiver sends.
 */
function fluentdDiskBuffer(id: string, flushInterval: string, limits: string[] = ['chunk_limit_size 8m']): string {
  return `  # Events wait on the pod's disk while the destination is away: up to 1 GB,
  # then the oldest are dropped. A retry comes within about 30 s.
  <buffer>
    @type file
    path /fluentd/log/${id}.buffer
    total_limit_size 1g
    overflow_action drop_oldest_chunk
    retry_forever true
    retry_max_interval 30s
${limits.map((l) => `    ${l}`).join('\n')}
    flush_interval ${flushInterval}
  </buffer>`;
}

/** The body of a Fluentd `<match>` that posts HEC event envelopes with the built-in http output. */
function fluentdHecOutput(id: string, outputHost?: string, splunkHecToken?: string, cloudBase?: string): string {
  return `@type http
  endpoint ${cloudBase ?? `https://${outputHost ?? 'splunk-hec.example.com'}:8088`}/services/collector/event
  headers {"Authorization":"Splunk ${splunkHecToken ?? 'REPLACE_WITH_HEC_TOKEN'}"}
  content_type application/json
  tls_verify_mode peer
  retryable_response_codes 401,403,429,500,502,503,504
  <format>
    @type json
  </format>
${fluentdDiskBuffer(id, '1s')}`;
}

/**
 * Returns the body of the @OUTPUT label for the Fluentd receiver
 * overlay's 04_outputs.conf: the user's actual destination match. The
 * caller wraps this in `<label @OUTPUT>...</label>`. Indentation is 0
 * (caller indents). Matches the per-destination shape of the other
 * forwarder dest renderers (renderFluentBitDestinationOutput, etc.).
 */
function renderFluentdDestinationOutput(
  destination: OutputDestination,
  outputHost?: string,
  splunkHecToken?: string,
  optimize?: boolean,
  splunk?: SplunkHecOptions,
  awsRegion?: string,
  beside?: BesideRelease,
): string {
  const compactIndex = splunk?.compactIndex;
  if (destination === 'mock') {
    return `<match **>
  @type stdout
  @id out_stdout
</match>`;
  }
  if (destination === 'elasticsearch') {
    const e = elasticsearchEndpoint(outputHost);
    return `# Writes the daily indices ${beside?.releaseName ?? 'logstash'}-YYYY.MM.DD.
<match **>
  @type elasticsearch
  @id ${FLUENTD_DESTINATION_ID}
  scheme ${e.scheme}
  host ${e.host}
  port ${e.port}${e.secured ? `
  user "#{ENV['ES_USERNAME']}"
  password "#{ENV['ES_PASSWORD']}"
  ssl_verify true
  ca_file ${LOG_OUTPUT_DIR}/ca.crt` : ''}
  logstash_format true${beside ? `
  logstash_prefix ${beside.releaseName}` : ''}
  suppress_type_name true
  # Fluentd starts, and reads logs, while Elasticsearch is away. Version 8 names
  # no document type in its requests, which 7 accepts too.
  verify_es_version_at_startup false
  default_elasticsearch_version 8
${fluentdDiskBuffer(FLUENTD_DESTINATION_ID, '5s')}
</match>`;
  }
  if (destination === 'splunk' && optimize) {
    // The metadata filter keeps the container id beside the `kubernetes` map.
    const lifted = SPLUNK_K8S_FIELDS.filter((f) => f.startsWith('k8s_'))
      .map((f) =>
        f === 'k8s_docker_id'
          ? `    ${f} \${record.dig("docker", "container_id")}`
          : `    ${f} \${record.dig("kubernetes", "${f.slice(4)}")}`
      )
      .join('\n');
    const fields = [...(splunk?.sourcetype ? ['tenx_sourcetype'] : []), SPLUNK_TIME_FIELD, ...SPLUNK_K8S_FIELDS].map((f) => `"${f}"`).join(', ');
    const hec = (id: string) => fluentdHecOutput(id, outputHost, splunkHecToken, cloudHec(splunk)?.base);
    return `# Both outputs post to Splunk's HTTP Event Collector (HEC) with Fluentd's
${isSplunkCloud(splunk) ? `# built-in http output.
${trialCertificateComment('tls_verify_mode none in both')}` : `# built-in http output. For a lab HEC with Splunk's default self-signed
# certificate, set tls_verify_mode none in both. Production keeps peer.`}

# Template records go to tenx_dml, where the Log10x App reads them.
<filter tenx-template>
  @type record_transformer
  enable_ruby true
  renew_record true
  <record>
    time \${time.to_f}
    index tenx_dml
    sourcetype tenx_dml_raw_json
    event \${record}
  </record>
</filter>
<match tenx-template>
  ${hec('out_templates')}
</match>

# Lift the Kubernetes metadata to the names of the indexed fields${splunk?.sourcetype ? `, beside
# the sourcetype of the raw events` : ''}. tenx_time=sender keeps the
# event's time; without it the Log10x App reads one from its text.
<filter **>
  @type record_transformer
  enable_ruby true
  <record>${splunk?.sourcetype ? `
    tenx_sourcetype ${splunk.sourcetype}` : ''}
    ${SPLUNK_TIME_FIELD} sender
${lifted}
  </record>
</filter>

# Compact events. host is the node, source the container's log file, and
# the Kubernetes metadata goes as indexed fields.${compactIndex ? '' : `
# They name no index, so they go to the HEC token's default index.`}
<filter **>
  @type record_transformer
  enable_ruby true
  renew_record true
  <record>
    time \${time.to_f}${compactIndex ? `
    index ${compactIndex}` : ''}
    sourcetype tenx_encoded
    host "#{ENV['K8S_NODE_NAME']}"
    source \${record["source"]}
    event \${record["log"]}
    fields \${record.slice(${fields}).compact}
  </record>
</filter>
<match **>
  ${hec(FLUENTD_DESTINATION_ID)}
</match>`;
  }
  if (destination === 'splunk') {
    return `# Posts to Splunk's HTTP Event Collector with Fluentd's built-in http output.
<filter **>
  @type record_transformer
  enable_ruby true
  renew_record true
  <record>
    time \${time.to_f}
    event \${record}
  </record>
</filter>
<match **>
  ${fluentdHecOutput(FLUENTD_DESTINATION_ID, outputHost, splunkHecToken)}
</match>`;
  }
  if (destination === 'datadog') {
    const dd = datadogEndpoint(outputHost);
    return `# Posts to the Datadog logs API with Fluentd's built-in http output. Datadog
# reads the text of an event from message, and groups logs by ddsource, service
# and hostname. Each event gets its container's name as source and service,
# unless it carries its own, and its node as host.
<filter **>
  @type record_transformer
  enable_ruby true
  remove_keys log
  <record>
    message \${record["log"]}
    timestamp \${(time.to_f * 1000).round}
    ddsource ${fluentdOwnField('ddsource')}
    service ${fluentdOwnField('service')}
    hostname "#{ENV['K8S_NODE_NAME']}"${beside ? `
    ddtags ${besideDatadogTag(beside.releaseName)}` : ''}
  </record>
</filter>
<match **>
  @type http
  @id ${FLUENTD_DESTINATION_ID}
  endpoint ${dd.url}/api/v2/logs
  headers {"DD-API-KEY":"#{ENV['DD_API_KEY']}"}
  content_type application/json
  json_array true
  retryable_response_codes 401,403,408,429,500,502,503,504
  <format>
    @type json
  </format>
  # The logs API takes up to 1000 events and 5 MB in one request.
${fluentdDiskBuffer(FLUENTD_DESTINATION_ID, '1s', ['chunk_limit_records 1000', 'chunk_limit_size 4m'])}
</match>`;
  }
  if (destination === 'cloudwatch') {
    return `<match **>
  @type cloudwatch_logs
  @id ${FLUENTD_DESTINATION_ID}
  region ${awsRegion ?? DEFAULT_AWS_REGION}
  log_group_name ${cloudwatchLogGroup(outputHost)}
  # One stream per node.
  log_stream_name "${beside ? `${beside.releaseName}-` : ''}#{ENV['K8S_NODE_NAME']}"
  auto_create_stream true
${fluentdDiskBuffer(FLUENTD_DESTINATION_ID, '5s')}
</match>`;
  }
  return `<match **>
  @type stdout
</match>`;
}

function renderFluentdOutputConfig(
  destination: OutputDestination,
  outputHost?: string,
  splunkHecToken?: string
): string {
  if (destination === 'mock') {
    return `${MOCK_OUTPUT_NOTE}
<label @FINAL-OUTPUT>
  <filter **>
    @type record_transformer
    <record>
      _tenx_mock_prefix "[TENX-MOCK]"
    </record>
  </filter>
  <match **>
    @type stdout
  </match>
</label>`;
  }
  if (destination === 'elasticsearch') {
    return `<label @FINAL-OUTPUT>
  <match **>
    @type elasticsearch
    host "${outputHost ?? 'elasticsearch-master'}"
    port 9200
  </match>
</label>`;
  }
  if (destination === 'splunk') {
    return `<label @FINAL-OUTPUT>
  <match **>
    @type splunk_hec
    hec_host ${outputHost ?? 'splunk-hec.example.com'}
    hec_port 8088
    hec_token ${splunkHecToken ?? 'REPLACE_WITH_HEC_TOKEN'}
  </match>
</label>`;
  }
  return '';
}

function renderFilebeatOutput(destination: OutputDestination, outputHost?: string): string {
  if (destination === 'mock') {
    // CRITICAL: the chart's default filebeat.yml includes a
    // `processors: script` step that runs tenx-report.js, which marks
    // each event with "tenx":true and writes it to stdout so the
    // tenx-edge process (reading filebeat's stdout via
    // `filebeat ... 2>&1 | tenx-edge run ...` in docker-entrypoint) can
    // ingest it. Replacing filebeat.yml without that script processor
    // means tenx sees zero events, so the processor is emitted here
    // per-forwarder-kind. The chart exposes the script paths as
    // `tenx.processors.<kind>`, but a full filebeatConfig override
    // bypasses them — hence the hardcoded tenx-report.js path, which is
    // baked at a known location in every log10x/filebeat-10x image.
    //
    // CRITICAL: filebeat + log10x is INCOMPATIBLE with
    // `output.console`. The tenx subprocess reads from filebeat's
    // stdout — the same channel `output.console` writes to — so a
    // console output corrupts the tenx input stream. Use output.file
    // (below) for mock verification, or any non-stdout output in prod
    // (elasticsearch, splunk, logstash, kafka, etc.). The
    // log10x/filebeat-10x Dockerfile hardcodes this pipe assumption, so
    // it is not overridable at the chart level.
    //
    // output.file writes the regular event stream to /tmp/tenx-mock-*
    // for "is the forwarder working" verification. The script-processor
    // side writes separately to stdout for tenx ingestion.
    return `filebeat.inputs:
- type: filestream
  id: tenx_internal
  paths:
    - \${TENX_LOG_PATH:/etc/tenx/log}/*.log
  fields:
    log_type: tenx_internal
- type: container
  paths:
  - /var/log/containers/*.log
  exclude_files: ${JSON.stringify(FORWARDER_EXCLUDE_REGEX)}
  processors:
  - add_kubernetes_metadata:
      host: \${NODE_NAME}
      matchers:
      - logs_path:
          logs_path: "/var/log/containers/"
  - script:
      lang: javascript
      file: \${TENX_MODULES}/pipelines/run/modules/input/forwarder/filebeat/script/tenx-report.js

processors:
- add_fields:
    target: ""
    fields:
      _tenx_mock_prefix: "TENX-MOCK"

${MOCK_OUTPUT_NOTE}
output.file:
  path: "/tmp"
  filename: "tenx-mock"
  rotate_every_kb: 10000
  number_of_files: 5`;
  }
  if (destination === 'elasticsearch') {
    return `filebeat.inputs:
- type: container
  paths:
  - /var/log/containers/*.log
output.elasticsearch:
  hosts: ["https://${outputHost ?? 'elasticsearch-master'}:9200"]`;
  }
  return '';
}


function renderLogstashOutput(destination: OutputDestination, outputHost?: string): string {
  if (destination === 'mock') {
    return `${MOCK_OUTPUT_NOTE}
filter {
  mutate { add_field => { "_tenx_mock_prefix" => "[TENX-MOCK]" } }
}
output {
  stdout {
    codec => json_lines
  }
}`;
  }
  if (destination === 'elasticsearch') {
    return `output {
  elasticsearch {
    hosts => ["${outputHost ?? 'elasticsearch-master'}:9200"]
    index => "logs-%{+YYYY.MM.dd}"
  }
}`;
  }
  return 'output { }';
}

/**
 * Returns the inside-`output {...}` block for the Logstash receiver
 * overlay's `tenx-destinations.conf` pipeline. Consumes returning
 * processed events from the sidecar (on :5045) and ships them to the
 * user's chosen backend. Caller wraps this in `output { ... }`.
 * Indentation is 0 (caller indents).
 */
function renderLogstashDestinationOutput(destination: OutputDestination, outputHost?: string): string {
  if (destination === 'mock') {
    return `stdout { codec => json_lines }`;
  }
  if (destination === 'elasticsearch') {
    const e = elasticsearchEndpoint(outputHost);
    return `elasticsearch {
  hosts => ["${e.url}"]${e.secured ? `
  user => "\${ES_USERNAME}"
  password => "\${ES_PASSWORD}"
  cacert => "${LOG_OUTPUT_DIR}/ca.crt"` : ''}
  index => "logs-%{+YYYY.MM.dd}"
}`;
  }
  if (destination === 'splunk') {
    return `http {
  url => "https://${outputHost ?? 'splunk-hec.example.com'}:8088/services/collector/event"
  format => "json_batch"
  http_method => "post"
  headers => { "Authorization" => "Splunk \${SPLUNK_HEC_TOKEN}" }
}`;
  }
  if (destination === 'datadog') {
    return `http {
  url => "${datadogEndpoint(outputHost).url}/api/v2/logs"
  format => "json_batch"
  http_method => "post"
  headers => { "DD-API-KEY" => "\${DD_API_KEY}" }
}`;
  }
  return `stdout { codec => json_lines }`;
}

/** How the Vector sink waits for its destination: a buffer on the pod's disk. */
const VECTOR_DISK_BUFFER = `  # Events wait on disk, in data_dir, while the destination is away: up to 1 GB,
  # then new events are dropped, so a full buffer does not stop the Receiver.
  buffer:
    type: disk
    max_size: 1073741824
    when_full: drop_newest`;

/**
 * Returns the `destinations` sink block for the Vector receiver overlay.
 * Consumes the `returned` transform (post-sidecar events) and writes them
 * to the user's chosen backend. Indentation is 0 (caller indents).
 */
function renderVectorDestinationSink(destination: OutputDestination, outputHost?: string, awsRegion?: string): string {
  if (destination === 'mock') {
    return `destinations:
  type: console
  inputs: [returned]
  encoding:
    codec: json`;
  }
  if (destination === 'elasticsearch') {
    const e = elasticsearchEndpoint(outputHost);
    return `destinations:
  type: elasticsearch
  inputs: [returned]
  endpoints: ["${e.url}"]
  mode: bulk
  bulk:
    index: logs${e.secured ? `
  auth:
    strategy: basic
    user: "SECRET[log_output.username]"
    password: "SECRET[log_output.password]"
  tls:
    ca_file: ${LOG_OUTPUT_DIR}/ca.crt` : ''}
${VECTOR_DISK_BUFFER}`;
  }
  if (destination === 'splunk') {
    return `destinations:
  type: splunk_hec_logs
  inputs: [returned]
  endpoint: "https://${outputHost ?? 'splunk-hec.example.com'}:8088"
  default_token: \${SPLUNK_HEC_TOKEN}
${VECTOR_DISK_BUFFER}`;
  }
  if (destination === 'datadog') {
    const dd = datadogEndpoint(outputHost);
    return `destinations:
  type: datadog_logs
  inputs: [returned]
  default_api_key: "SECRET[log_output.api-key]"
  ${dd.site ? `site: ${dd.site}` : `endpoint: ${dd.url}`}
${VECTOR_DISK_BUFFER}`;
  }
  if (destination === 'cloudwatch') {
    return `destinations:
  type: aws_cloudwatch_logs
  inputs: [returned]
  group_name: ${cloudwatchLogGroup(outputHost)}
  stream_name: log10x-receiver
  region: ${awsRegion ?? DEFAULT_AWS_REGION}
  encoding:
    codec: json
${VECTOR_DISK_BUFFER}`;
  }
  return `destinations:
  type: console
  inputs: [returned]
  encoding:
    codec: json`;
}

function renderOtelExporter(destination: OutputDestination, outputHost?: string): string {
  if (destination === 'mock') {
    return `debug:
  verbosity: basic`;
  }
  if (destination === 'elasticsearch') {
    return `elasticsearch:
  endpoints: ["https://${outputHost ?? 'elasticsearch-master'}:9200"]
  logs_index: logs`;
  }
  return '';
}

/** The node name for `transform/datadog`. Chart presets set `K8S_NODE_NAME` themselves, so it has its own name. */
const COLLECTOR_NODE_ENV = NODE_NAME_ENV.map((l) => l.replace('K8S_NODE_NAME', 'TENX_NODE_NAME'));

const COLLECTOR_DATADOG_PROCESSORS = `transform/datadog:
  error_mode: silent
  log_statements:
    - context: resource
      statements:
        - 'set(attributes["datadog.host.name"], "\${env:TENX_NODE_NAME}")'
    - context: log
      statements:
        - 'merge_maps(cache, ParseJSON(body), "upsert") where IsString(body) and IsMatch(body, "^\\\\s*[{]")'
        - 'set(attributes["datadog.log.source"], cache["ddsource"])'
        - 'set(attributes["service.name"], cache["service"]) where attributes["service.name"] == nil'
        - 'set(attributes["datadog.log.source"], resource.attributes["k8s.container.name"]) where attributes["datadog.log.source"] == nil'
        - 'set(attributes["service.name"], resource.attributes["service.name"]) where attributes["service.name"] == nil'
        - 'set(attributes["service.name"], resource.attributes["k8s.container.name"]) where attributes["service.name"] == nil'
# The exporter reads the service once per resource, so each service gets its own.
groupbyattrs/datadog:
  keys: [service.name]`;

/** The event's own value of `name`, from a field or from its JSON text, else its container's name. */
function fluentdOwnField(name: string): string {
  return `\${record["${name}"] || (record["log"].to_s.start_with?("{") && record["log"].include?('"${name}"') && (JSON.parse(record["log"])["${name}"] rescue nil)) || record.dig("kubernetes", "container_name")}`;
}

/**
 * How a Collector exporter waits for its destination: a queue in memory with a
 * size limit. `retry` is the exporter's own retry block.
 */
function collectorQueue(retry: string): string {
  return `  # Events wait in memory while the destination is away: up to 256 MB, then the
  # exporter refuses new ones. A retry comes within about 30 s.
${retry}
  sending_queue:
    block_on_overflow: false
    sizer: bytes
    queue_size: 268435456`;
}

const COLLECTOR_RETRY = `  retry_on_failure:
    max_elapsed_time: 0`;

/**
 * Returns the exporter name to reference from the `logs/from-tenx`
 * pipeline and the exporter block to add under `config.exporters`.
 */
function renderOtelDestinationExporter(
  destination: OutputDestination,
  outputHost?: string,
  awsRegion?: string,
): { exporterName: string; exporterBlock: string } {
  if (destination === 'mock') {
    return {
      exporterName: 'debug/tenx',
      exporterBlock: `# The test output: prints each returned event to the Collector's log.
debug/tenx:
  verbosity: detailed`,
    };
  }
  if (destination === 'elasticsearch') {
    const e = elasticsearchEndpoint(outputHost);
    return {
      exporterName: 'elasticsearch',
      exporterBlock: `elasticsearch:
  endpoints: ["${e.url}"]${e.secured ? `
  user: \${env:ES_USERNAME}
  password: \${env:ES_PASSWORD}
  tls:
    ca_file: ${LOG_OUTPUT_DIR}/ca.crt` : ''}
  # A plain index, which Elasticsearch 7 and 8 both take. The exporter's
  # default mapping writes data streams, which need Elasticsearch 8.12.
  logs_index: logs
  mapping:
    allowed_modes: [none]
${collectorQueue(`  retry:
    max_retries: 1000000
    max_interval: 30s
    retry_on_status: [401, 403, 429, 500, 502, 503, 504]`)}`,
    };
  }
  if (destination === 'splunk') {
    return {
      exporterName: 'splunk_hec',
      exporterBlock: `splunk_hec:
  token: \${SPLUNK_HEC_TOKEN}
  endpoint: "https://${outputHost ?? 'splunk-hec.example.com'}:8088/services/collector"`,
    };
  }
  if (destination === 'datadog') {
    const dd = datadogEndpoint(outputHost);
    return {
      exporterName: 'datadog',
      exporterBlock: `datadog:
  api:
    key: \${env:DD_API_KEY}
    site: ${dd.site ?? 'datadoghq.com'}${dd.site ? '' : `
  logs:
    endpoint: ${dd.url}`}
${collectorQueue(COLLECTOR_RETRY)}`,
    };
  }
  if (destination === 'cloudwatch') {
    return {
      exporterName: 'awscloudwatchlogs',
      exporterBlock: `awscloudwatchlogs:
  log_group_name: ${cloudwatchLogGroup(outputHost)}
  log_stream_name: log10x-receiver
  region: ${awsRegion ?? DEFAULT_AWS_REGION}
${collectorQueue(COLLECTOR_RETRY)}`,
    };
  }
  // Fallback to debug — should be unreachable since destination is enum-typed.
  return { exporterName: 'debug', exporterBlock: '' };
}

/** Indent every line of `s` by `spaces` spaces. */
function indent(s: string, spaces: number): string {
  const pad = ' '.repeat(spaces);
  return s
    .split('\n')
    .map((line) => (line.length > 0 ? pad + line : line))
    .join('\n');
}
