/**
 * Shared types for the install-advisor discovery + advise tools.
 *
 * The snapshot is the *only* contract between `discover_env` and
 * `advise_{reporter,receiver,retriever}`. Adding a field here is a
 * wire-format change — bump `SNAPSHOT_SCHEMA_VERSION` below.
 */

export const SNAPSHOT_SCHEMA_VERSION = 4;

/** Which forwarder the customer is running. `unknown` = detection gave up. */
export type ForwarderKind =
  | 'fluentbit'
  | 'fluentd'
  | 'filebeat'
  | 'logstash'
  | 'otel-collector'
  | 'vector'
  | 'cribl-stream'
  | 'cribl-edge'
  | 'unknown';

/** Log10x apps we look for already being installed. */
export type Log10xAppKind = 'reporter' | 'receiver' | 'retriever' | 'compiler' | 'unknown';

/**
 * Metrics backends the engine can emit TenXSummary to.
 * Mirrors the modules in `config/pipelines/run/output/metric/`.
 * - `log10x` is the Log10x-hosted TSDB used by the public demo; never
 *   suggested for customer installs, accepted only when passed explicitly
 * - `prometheus` covers all three sub-flavors (remote-write, push-gateway,
 *   scrape); the wizard picks the sub-flavor at install time
 */
export type MetricsBackendKind =
  | 'log10x'
  | 'datadog'
  | 'elastic'
  | 'cloudwatch'
  | 'signalfx'
  | 'prometheus';

/**
 * A metrics-backend agent we detected running in the cluster. The wizard
 * surfaces these as the "where should metrics go" pre-filled options:
 * picking a detected backend means TenXSummary metrics ride alongside
 * the user's existing logs/metrics on the same SIEM.
 */
export interface DetectedMetricsBackend {
  kind: MetricsBackendKind;
  /** Confidence of the detection — higher = more reliable. */
  confidence: 'helm-release' | 'workload-match' | 'crd-only' | 'namespace-only';
  /** Where the match came from. Free-form for diagnostic transparency. */
  evidence: string;
  /** Namespace the agent lives in (when applicable). */
  namespace?: string;
}

/**
 * A workload (DaemonSet/Deployment/StatefulSet) we classified as a
 * forwarder. Keep the raw image around for transparency — the tool
 * output should show exactly what was matched so a human can override
 * the classification.
 */
export interface DetectedForwarder {
  kind: ForwarderKind;
  namespace: string;
  workloadKind: 'DaemonSet' | 'Deployment' | 'StatefulSet';
  workloadName: string;
  image: string;
  containerName: string;
  /** Labels on the pod template that hint at helm provenance. */
  labels: Record<string, string>;
  /** Number of ready replicas at probe time. Not authoritative, just a hint. */
  readyReplicas: number;
  /** The Receiver already runs in this forwarder's pods. */
  runsReceiver?: boolean;
}

/**
 * Detail for a single installed log10x component, captured from the
 * container-image probe (not just the helm-label path). Used by
 * discover_env to populate `installed_components_detail`.
 */
export interface InstalledComponentDetail {
  installed: true;
  /** Pod name from the workload (workload name, not individual pod). */
  pod: string;
  namespace: string;
  image: string;
  /** Workload kind and name, e.g. "DaemonSet/tenx-fluentd". */
  workload: string;
}

/** A log10x app already running in the cluster. */
export interface DetectedLog10xApp {
  kind: Log10xAppKind;
  namespace: string;
  workloadKind: 'CronJob' | 'DaemonSet' | 'Deployment' | 'StatefulSet';
  workloadName: string;
  image: string;
  helmRelease?: string;
  labels: Record<string, string>;
  /**
   * Literal-valued environment variables on the matching container.
   * Only `value`-form entries are captured (entries using `valueFrom`
   * are dropped — exposing secret refs would be unsafe and the
   * downstream consumers don't need them). The advisor uses this to
   * extract things like `GH_REPO` (gitops target repo) so MCP tools
   * like `log10x_configure_engine` can default `gitops_repo` from the
   * running pod.
   */
  env?: Record<string, string>;
}

/** A Helm release in the cluster (what `helm list -A` returns). */
export interface HelmRelease {
  name: string;
  namespace: string;
  chart: string;
  appVersion: string;
  status: string;
  revision: number;
}

/** An S3 bucket we think could be a log10x retriever target. */
export interface S3Bucket {
  name: string;
  region?: string;
  /** Why we flagged it: name match, tag match, or an IAM policy references it. */
  matchReason: 'name_match' | 'tag_match' | 'iam_reference' | 'listed';
  hasIndexingPrefix?: boolean;
}

/** An SQS queue we think belongs to a retriever install. */
export interface SqsQueue {
  url: string;
  name: string;
  /** Classified role inferred from name suffix: index/query/subquery/stream/dlq. */
  role: 'index' | 'query' | 'subquery' | 'stream' | 'dlq' | 'unknown';
}

/** A CloudWatch log group we think the retriever uses. */
export interface CwLogGroup {
  name: string;
  /** Size in bytes at probe time, if returned by DescribeLogGroups. */
  storedBytes?: number;
  /**
   * Subscription filters on the group (serverless discovery). Present only
   * when the Lambda probe ran; an empty array means "probed, none found",
   * absent means "not probed".
   */
  subscriptionFilters?: Array<{
    name: string;
    destinationArn: string;
    filterPattern: string;
  }>;
}

/**
 * One Lambda function, as seen by `aws lambda list-functions`. Environment
 * variable VALUES are captured only for a small OTel-wiring allowlist —
 * everything else is name-only, because function env vars routinely hold
 * secrets.
 */
export interface LambdaFunctionInfo {
  name: string;
  runtime?: string;
  memoryMb?: number;
  architectures: string[];
  /** Layer ARNs attached to the function. */
  layers: string[];
  /** Env var NAMES present on the function (values withheld). */
  envKeys: string[];
  /**
   * Values for the OTel-wiring allowlist only (AWS_LAMBDA_EXEC_WRAPPER,
   * OPENTELEMETRY_COLLECTOR_CONFIG_FILE / _URI, OTEL_EXPORTER_OTLP_ENDPOINT).
   */
  otelEnv: Record<string, string>;
  /** True when a layer or env var marks an OTel collector extension. */
  hasOtelCollectorExtension: boolean;
  /** The layer ARN that triggered the detection, when layer-based. */
  otelExtensionLayer?: string;
}

/** Serverless-estate probes (Lambda + log-group subscriptions). */
export interface LambdaProbes {
  /** False when `aws lambda list-functions` itself failed. */
  available: boolean;
  error?: string;
  functions: LambdaFunctionInfo[];
  /** True when list-functions was truncated by the probe budget. */
  truncated: boolean;
  functionsWithOtelExtension: number;
}

/** EKS cluster metadata. */
export interface EksCluster {
  name: string;
  endpoint: string;
  version?: string;
  nodeGroups: string[];
  /**
   * OIDC provider URL without the https:// scheme prefix.
   * e.g. "oidc.eks.us-east-1.amazonaws.com/id/EXAMPLED539D4633E53DE1B71EXAMPLE"
   * Extracted from cluster.identity.oidc.issuer in describe-cluster JSON.
   */
  oidcIssuer?: string;
}

/** One shell command we ran, for audit + troubleshooting. */
export interface ProbeLogEntry {
  cmd: string;
  exitCode: number;
  ms: number;
  /** Present only on failure — stderr snippet, truncated to 400 chars. */
  stderrSnippet?: string;
}

/** kubectl-side probe results. `available=false` means we couldn't talk to the cluster. */
export interface KubectlProbes {
  available: boolean;
  error?: string;
  context?: string;
  currentNamespace?: string | null;
  namespaces: string[];
  probedNamespaces: string[];
  forwarders: DetectedForwarder[];
  helmReleases: HelmRelease[];
  log10xApps: DetectedLog10xApp[];
  storageClasses: string[];
  ingressClasses: string[];
  /** Service-account annotations per SA in probed namespaces, for IRSA detection. */
  serviceAccountIrsa: Array<{ namespace: string; name: string; roleArn: string }>;
  /**
   * Metrics-backend agents detected in the cluster (Datadog Agent, Splunk
   * OTel Collector, Elastic Agent, Prometheus Operator, CloudWatch Agent,
   * etc.). The wizard uses this to pre-fill "where should metrics go".
   * Empty list = no agents detected; the wizard lists the user-owned
   * backends in their default order. It never falls back to log10x.
   */
  backendAgents: DetectedMetricsBackend[];
  /** Distinct nodes each container's pods run on, across the probed namespaces. */
  containerNodes?: Record<string, number>;
}

/** AWS-side probe results. `available=false` means AWS CLI not configured. */
export interface AwsProbes {
  available: boolean;
  error?: string;
  callerIdentity?: { account: string; arn: string; userId: string };
  region?: string;
  eks?: EksCluster;
  s3Buckets: S3Bucket[];
  sqsQueues: SqsQueue[];
  cwLogGroups: CwLogGroup[];
  /** Serverless probes. Absent when the Lambda probe did not run. */
  lambda?: LambdaProbes;
}

/**
 * Derived hints the advisor tools use to fill in placeholders.
 * Everything here is a best-effort inference — the advise tools
 * should surface the reasoning, not present these as facts.
 */
/**
 * What the `az` CLI could see. `available: false` means az is missing or
 * not logged in — never an error, the advisor just asks by hand.
 */
export interface AzureProbes {
  available: boolean;
  error?: string;
  subscriptionId?: string;
  tenantId?: string;
  /** Function Apps with their raw `kind` string (consumption vs container-hosted). */
  functionApps: Array<{ name: string; kind: string }>;
  containerAppCount: number;
  eventHubNamespaces: string[];
}

export interface Recommendations {
  suggestedNamespace: string;
  existingForwarder?: ForwarderKind;
  existingForwarderNamespace?: string;
  /**
   * The shape of the estate, derived from what the probes actually saw:
   *   - `kubernetes` — a reachable cluster (with or without AWS facts)
   *   - `serverless` — no reachable cluster, Lambda functions present
   *   - `mixed`      — both a cluster and Lambda functions
   *   - `azure_serverless` — no cluster, no Lambda, Azure Function Apps present
   *   - `unknown`    — neither probe produced a usable signal
   * The advise path branches on this instead of assuming Kubernetes.
   */
  estateShape?: 'kubernetes' | 'serverless' | 'azure_serverless' | 'mixed' | 'unknown';
  /** Serverless-estate hints, set when estateShape is serverless or mixed. */
  serverless?: {
    functionCount: number;
    functionsWithOtelExtension: number;
    /** Log groups that already have a subscription filter attached. */
    logGroupsSubscribed: number;
    /** Log groups with no subscription filter (the auto-coverage gap). */
    logGroupsUnsubscribed: number;
  };
  /** Azure-estate hints, set when the az probe saw a serverless surface. */
  azureServerless?: {
    functionAppCount: number;
    containerAppCount: number;
    eventHubNamespaceCount: number;
  };
  retrieverS3Bucket?: string;
  retrieverSqsUrls?: Partial<Record<'index' | 'query' | 'subquery' | 'stream', string>>;
  alreadyInstalled: Partial<Record<Log10xAppKind, string>>;
  /**
   * `GH_REPO` from a running receiver pod, if detected. Used by the
   * MCP's compactReceiver advisor to default the GitOps target repo.
   */
  receiverGitopsRepo?: string;
  /**
   * `compactReceiverLookupFile` from a running receiver pod, if set.
   * Used by the MCP's compactReceiver advisor to default the lookup
   * path inside the GitOps repo.
   */
  receiverCompactLookupFile?: string;
  /**
   * Detailed component detection from the image-pattern probe.
   * Keyed by component kind (reporter/receiver/retriever). Present only
   * for components that were positively matched by image name heuristics.
   * Supersedes the simpler `alreadyInstalled` boolean map when richer
   * context is needed (pod name, image, workload reference).
   */
  installedComponentsDetail?: Partial<Record<'reporter' | 'receiver' | 'retriever', InstalledComponentDetail>>;
  /**
   * Whether the Receiver is actively stamping events flowing to the log
   * analyzer (SIEM). Determined by probing recent events for tenx_hash.
   *
   * - true  → tenx_hash found in a recent sample event (Receiver in-path)
   * - false → No hash in recent sample (Receiver deployed but bypassed, or not deployed)
   * - null  → Probe inconclusive (no events in window, or SIEM credentials unavailable)
   *
   * Only populated when at least one SIEM credential set is available.
   */
  receiverInPath?: boolean | null;
  /**
   * Human-readable explanation of why receiverInPath is false when the
   * Receiver appears to be installed. Only set when
   * installedComponentsDetail.receiver is present AND receiverInPath === false.
   */
  receiverInPathReason?: string;
}

/**
 * Per-backend credential configuration the wizard collects from the user
 * and the renderer threads into helm values.
 *
 * `secretName` is the name of a Kubernetes Secret the user creates (or
 * already has) that holds sensitive env vars (`DD_API_KEY`,
 * `AWS_SECRET_ACCESS_KEY`, etc.) for this backend. The wizard emits
 * `valueFrom.secretKeyRef` references; user creates the Secret out-of-band
 * before `helm upgrade`. Default name when unset: `<backend>-credentials`.
 *
 * `plainValues` carries non-sensitive overrides keyed by env var name
 * (e.g., `{ DD_SITE: 'us5.datadoghq.com', CW_NAMESPACE: 'Log10x' }`).
 * Each backend has its own spec of which env vars are sensitive vs plain;
 * see `BACKEND_ENV_SPECS` in `lib/advisor/reporter-forwarders.ts`.
 */
export interface BackendCredentialConfig {
  secretName: string;
  plainValues?: Record<string, string>;
}

/**
 * Wizard session — accumulated user answers across multiple
 * `advise_install` calls against the same snapshot. The MCP is stateless
 * per call, but the wizard is conversational; the session lets each turn
 * merge the user's latest answer with previously-answered questions
 * without re-asking. Attached to a snapshot by id and shares its TTL.
 *
 * All fields optional — the wizard's job is to figure out which are
 * still missing and ask for them. Once `app` is set, the wizard knows
 * which branch to drive (standalone Reporter vs sidecar Receiver).
 */
export interface WizardSession {
  snapshotId: string;
  /**
   * 'reporter' = "deploy a dedicated DaemonSet forwarder" (standalone)
   * 'receiver' = "plug into existing forwarder" (sidecar)
   */
  app?: 'reporter' | 'receiver';
  /** Receiver-only: which forwarder kind to sidecar into. */
  forwarder?: ForwarderKind;
  /**
   * Where TenXSummary metrics go: one or more of the user's own TSDBs
   * (Datadog/Prom/etc.). `log10x` (the hosted TSDB behind the public demo)
   * is set only when passed explicitly. The
   * only mutual exclusion is `airgapped: true` + `'log10x'` in this list
   * (airgapped means the engine sends NOTHING to log10x).
   */
  backends?: MetricsBackendKind[];
  /**
   * Per-backend credential configuration the wizard collected. Indexed
   * by backend kind. Only set for non-`log10x` backends — the `log10x`
   * SaaS path uses the license JWT and needs no extra credentials.
   */
  backendCredentials?: Partial<Record<MetricsBackendKind, BackendCredentialConfig>>;
  /**
   * When true, the engine emits no outbound traffic to log10x.com (no
   * engine telemetry, no online license re-validation, no update probes).
   * `'log10x'` must not be in `backends` when this is true — the wizard
   * surfaces the conflict if both are picked.
   *
   * Demo licenses can't actually run airgapped — the engine downgrades
   * to online mode with a warning. The wizard surfaces this softly.
   */
  airgapped?: boolean;
  /** Helm release name override. */
  releaseName?: string;
  /** Target namespace override. */
  namespace?: string;
  /** What a Fluent Bit or Fluentd Receiver plan does with the release that runs. */
  existingReleaseRoute?: 'beside' | 'in-place';
  /** The namespace whose container logs a second release reads. */
  logsNamespace?: string;
  /**
   * License JWT — minted from `/api/v1/license` (signed-in, user-scoped)
   * or `/api/v1/license/demo` (anonymous, 14-day). The wizard fills this
   * in at plan-emission time based on `licenseSource`.
   */
  licenseJwt?: string;
  /**
   * `true` when the JWT was minted from the demo endpoint. The wizard
   * uses this to emit the "demo + airgapped is a no-op" notice.
   */
  isDemoLicense?: boolean;
  /**
   * Why `acquireLicenseForWizard` took the path it did — copied verbatim
   * from `AcquireLicenseResult.reason`. The wizard's demo+airgapped
   * warning branches on this to pick the right "here's why we couldn't
   * mint a user license, and here's what to do" message. Distinguishing
   * "no Auth0 tokens" (sign in via device flow) from "Auth0 tokens
   * present but stale/refused" (retry, or sign in again) avoids
   * misdirecting the user. Absent until the wizard has actually called
   * the license endpoint.
   */
  licenseReason?:
    | 'signed-in-user'
    | 'refreshed-then-user'
    | 'not-signed-in'
    | 'pasted-key-fallback'
    | 'access-token-expired-no-refresh'
    | 'refresh-failed'
    | 'user-license-fetch-failed';
  /**
   * How the user chose to license the engine:
   *   - 'builtin' — no licence at all (the default). The engine runs its
   *     built-in Free tier: up to 10 nodes, no expiry,
   *     airgapped. Nothing is minted, stored or mounted.
   *   - 'signin' — sign in to log10x first, then re-invoke; produces a
   *     user-scoped license
   *   - 'demo' — mint an anonymous 1-node, 14-day demo JWT
   *   - 'paste' — the user supplied a JWT they already have, via
   *     `license_jwt_paste`
   */
  licenseSource?: 'builtin' | 'signin' | 'demo' | 'paste';
  /**
   * `true` once a native elicitation form was dismissed or errored in this
   * session. Some clients (certain Claude Desktop builds) declare the
   * `elicitation` capability but never paint the form, so `elicitInput`
   * resolves as cancelled immediately — retrying just loops on the dead
   * form. Once set, `advise_install` stops trying forms for the rest of
   * this session and asks via markdown questions instead, so the agent can
   * drive the wizard by passing each answer as a tool arg. Clients whose
   * forms render never set this, so their behaviour is unchanged.
   */
  formsDismissed?: boolean;
  /**
   * Where the forwarder ships the log events (not the metrics). `datadog`
   * adds the fleet-default step after the POC to a Receiver plan;
   * `clickhouse` and `elasticsearch` install the Receiver the rows run and
   * the hot-tier run hold. `splunk` compacts an OTel Collector Receiver's
   * events for the Log10x App.
   */
  logDestination?: 'datadog' | 'clickhouse' | 'elasticsearch' | 'splunk';
  /** The fleet default's route and error share, when the caller set them. */
  fleetDefault?: { action?: 'tier_down' | 'offload'; errorFloor?: number; capBytesPerWindowPerNode?: number; capEventsPerWindowPerNode?: number };
  /** Pod label key naming the owning team, written as `k8sTeamLabel` on an engine that reads it. */
  teamLabel?: string;
  /** `events` when a budget run holds the install: `rateReceiverUnit events` from engine 1.1.146. */
  regulatorUnit?: 'bytes' | 'events';
  /** Error lines over a limit that pass per statement per node per window (rateReceiverKeepCounts). */
  keepCount?: number;
  /** Per-service destination for lines over the limit, as the plan set it. */
  serviceActions?: Record<string, 'tier_down' | 'offload'>;
  /** Pull the policy files from git instead of the ConfigMap. */
  policyGit?: { repo: string; branch: string; tokenSecretName: string };
  /** Cribl Stream and Cribl Edge: the Splunk values the Cribl objects and the engine arguments carry. */
  cribl?: { compactIndex?: string; sourceFilter?: string; splunkDestination?: string; fieldProfile?: string };
  /** Splunk Universal Forwarder hosts: the placement, the host OS and the Splunk values the plan carries. */
  splunkUf?: {
    placement?: 'per-host' | 'heavy-forwarder';
    route?: 'pipe' | 'file-relay';
    hostOs?: 'linux' | 'windows';
    compactIndex?: string;
    sourcetype?: string;
    logPath?: string;
    fieldProfile?: string;
    cleanupMinutes?: number;
  };
  /** Where Splunk runs, for the plans that compact for Splunk. */
  splunkDeployment?: 'standalone' | 'indexer-cluster' | 'splunk-cloud';
  /** Compacting for Splunk over HEC: the HEC URL, compact index, sourcetype and field profile. */
  splunk?: { hecUrl?: string; hecCertificate?: string; compactIndex?: string; sourcetype?: string; fieldProfile?: string };
  /** Last-updated timestamp for diagnostics. */
  updatedAt: string;
}

/** The complete discovery snapshot. Immutable once emitted. */
export interface DiscoverySnapshot {
  schemaVersion: number;
  snapshotId: string;
  startedAt: string;
  finishedAt: string;
  /** If the caller supplied hints (e.g., explicit region), we record them here. */
  hints?: {
    namespace?: string;
    region?: string;
    forwarderHint?: ForwarderKind;
  };
  kubectl: KubectlProbes;
  aws: AwsProbes;
  /** Optional: absent on snapshots taken before the Azure probe existed. */
  azure?: AzureProbes;
  recommendations: Recommendations;
  /** Every shell call we made. Truncated to the last 200 entries. */
  probeLog: ProbeLogEntry[];
}
