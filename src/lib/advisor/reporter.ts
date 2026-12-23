/**
 * Reporter + Receiver install/verify/teardown plan builder.
 *
 * Given a DiscoverySnapshot + user args, produce an `AdvisePlan` that
 * covers the whole lifecycle for one forwarder kind. The plan is pure
 * data — rendering to markdown is the render layer's job.
 *
 * The same builder serves both apps. The current chart format unifies
 * around a single Receiver workload with two opt-in feature flags:
 *   - `optimize`: compact events (reduction varies by destination and by the
 *     events themselves). The losslessness is not a property of the encoding
 *     alone: it holds only where the DESTINATION has the 10x expander installed
 *     to expand events again at read time, meaning the Log10x App or the l1es
 *     Elasticsearch/OpenSearch plugin. Destinations with no expander (Datadog,
 *     CloudWatch) cannot use the flag at all, and on ClickHouse the lever is
 *     offload rather than compaction. See `./compaction-support.ts`.
 *   - `readOnly` — emit metrics, do NOT write events back through the
 *     forwarder (passive observation).
 * The flags are mutually exclusive at the chart level. AdvisorApp keeps
 * a thin distinction at the user-facing surface: `reporter` is sugar
 * for "Receiver with readOnly=true" (different release-name default,
 * different verify wording, blocks optimize since there are no
 * write-back events to encode); `receiver` exposes the flags directly.
 */

import type {
  DiscoverySnapshot,
  ForwarderKind,
  MetricsBackendKind,
  BackendCredentialConfig,
} from '../discovery/types.js';
import type { AdvisePlan, PlanStep, VerifyProbe, PreflightCheck, GitopsExplainer } from './types.js';
import { engineReadsCeiling, manifestEngineVersion } from '../fleet-default-install.js';
import {
  compactionSupport,
  EXPANDER_PREREQUISITE_GENERAL,
} from './compaction-support.js';
import {
  RECEIVER_FORWARDER_SPECS,
  STANDALONE_SPEC,
  POLICY_CONFIGMAP_NAME,
  renderPolicyConfigMapManifest,
  renderPolicyGitSeedCommands,
  POLICY_GIT_DIR,
  type PolicyGitDelivery,
  type OutputDestination,
  type ForwarderSpec,
} from './reporter-forwarders.js';
import {
  BESIDE_RELEASE_NAME,
  LOGS_NAMESPACE_PLACEHOLDER,
  besideBlockers,
  besideLeftover,
  besideNote,
  compareExistingStep,
  decideExistingRelease,
  existingReleaseProblem,
  existingReleaseRouteProblem,
  existingUnchangedProbe,
  recordExistingStep,
  type BesideRelease,
  type ExistingRelease,
  type ExistingReleaseRoute,
} from './existing-release.js';
import type { CriblPlanOptions } from './cribl.js';
import { COLLECTOR_SPLUNK_REFUSED_PROFILES, COLLECTOR_SPLUNK_RESTART_NOTE, HEC_TOKEN_SECRET } from './collector-splunk.js';
import {
  CLOUDWATCH_SECRET,
  DATADOG_SECRET,
  ELASTICSEARCH_SECRET,
  forwarderDestinationProblem,
  logOutputPreflight,
  outputHostProblem,
} from './log-destinations.js';
import {
  COMPACT_INDEX_PLACEHOLDER,
  SPLUNK_HEC_NO_SOURCETYPE_NOTE,
  hecTokenInValues,
  isHecTokenPlaceholder,
  splunkHecProfileProblem,
  splunkTeardownStep,
  type SplunkHecOptions,
} from './splunk-hec-plan.js';
import { splunkSourcetypeProblem } from './splunk-uf.js';
import {
  DEFAULT_SPLUNK_DEPLOYMENT,
  INDEXER_CLUSTER_NOTE,
  SPLUNK_CLOUD_HEC_MISSING,
  hecUnverified,
  isSplunkCloud,
  splunkCloudHecProblem,
  splunkDeploymentProblem,
  splunkHecCertificateProblem,
  splunkHecCertificateWarning,
  trialCertificate,
  type SplunkDeployment,
} from './splunk-deployment.js';

export {
  DEFAULT_EXISTING_RELEASE_ROUTE,
  EXISTING_RELEASE_ROUTES,
  existingReleaseProblem,
  existingReleaseRouteProblem,
  logsNamespaceProblem,
  type ExistingRelease,
  type ExistingReleaseRoute,
} from './existing-release.js';
export {
  DEFAULT_SPLUNK_DEPLOYMENT,
  DEFAULT_SPLUNK_HEC_CERTIFICATE,
  SPLUNK_DEPLOYMENTS,
  SPLUNK_HEC_CERTIFICATES,
  splunkCloudHecProblem,
  splunkDeploymentProblem,
  splunkHecCertificateProblem,
  splunkHecCertificateWarning,
  type SplunkDeployment,
  type SplunkHecCertificate,
  type SplunkHecForwarder,
} from './splunk-deployment.js';
export type { HandAction, HandActionId } from './types.js';

export type AdvisorApp = 'reporter' | 'receiver';

/** Title of the Receiver step that creates the policy ConfigMap. */
export const RECEIVER_POLICY_STEP_TITLE = 'Create the Log10x Receiver policy ConfigMap';

/** Receiver forwarders whose overlay renders the Splunk compact-mode outputs. */
export const SPLUNK_COMPACT_FORWARDERS: ForwarderKind[] = ['fluentbit', 'fluentd', 'otel-collector', 'cribl-stream', 'cribl-edge'];

/** Forwarders a fresh install runs as a DaemonSet that reads every node's container logs. */
const FRESH_NODE_READERS: ForwarderKind[] = ['fluentbit', 'fluentd', 'filebeat', 'vector', 'otel-collector'];

/**
 * Deployment shape — orthogonal to forwarder kind.
 *   inline     = replace the user's forwarder deployment with a
 *                log10x-repackaged version of the same chart (tenx baked
 *                in as a processor/filter/init-container).
 *   standalone = install log10x/reporter-10x as a parallel DaemonSet
 *                that bundles its own fluent-bit. Does NOT touch the
 *                user's forwarder. Report-mode only.
 * The user's detected forwarder kind is still surfaced in the plan when
 * shape='standalone' — as context, not as the install target.
 */
export type DeploymentShape = 'inline' | 'standalone';

export interface ReporterAdviseArgs {
  snapshot: DiscoverySnapshot;
  /**
   * Which app this plan installs. Default: 'reporter'.
   * - 'reporter' → standalone dedicated fluent-bit DaemonSet, read-only
   * - 'receiver' → sidecar inside the user's existing forwarder
   * Deployment shape is derived from app; no `shape` arg.
   */
  app?: AdvisorApp;
  /** Forwarder to target. If omitted, uses the snapshot's recommendation. */
  forwarder?: ForwarderKind;
  /** Helm release name. Default: `my-${app}`. */
  releaseName?: string;
  /** Target namespace. Default: snapshot's suggestedNamespace, or `tenx-trial` for a release beside an existing one. */
  namespace?: string;
  /**
   * Receiver only: the Helm release of this forwarder that already runs. When
   * omitted, the release the snapshot's `forwarders` and `helmReleases` show.
   */
  existingRelease?: ExistingRelease;
  /**
   * Receiver only: what the plan does with that release. `beside` (the default
   * for Fluent Bit and Fluentd) installs a second release named `releaseName`
   * in `namespace` and leaves the existing one as it is. `in-place` upgrades
   * the existing release, so `releaseName` and `namespace` are left out.
   */
  existingReleaseRoute?: ExistingReleaseRoute;
  /** The one namespace whose container logs a release beside an existing one reads. The `beside` route needs it. */
  logsNamespace?: string;
  /**
   * Log10x license JWT — mints from `POST /api/v1/license/demo` (anonymous)
   * or `POST /api/v1/license` (Auth0-authed). Maps to the chart's
   * `log10xLicenseJwt` value. An install plan needs either this or
   * `builtinLicense: true`.
   */
  licenseJwt?: string;
  /**
   * True when the JWT came from the demo endpoint. Drives the secret-vs-inline
   * decision in the chart values renderer: demo licenses inline the JWT
   * (one-step setup, transient); real licenses point the chart at an
   * out-of-band Kubernetes Secret the user creates before `helm upgrade`.
   */
  isDemoLicense?: boolean;
  /**
   * True when the plan deliberately carries no licence (the install
   * wizard's default). The engine then runs its built-in Free
   * tier: up to 10 nodes, no expiry, airgapped. The plan emits
   * no licence Secret step, and no overlay names TENX_LICENSE_FILE or a
   * licence volume. Ignored when `licenseJwt` is set.
   */
  builtinLicense?: boolean;
  /** Output destination flavor. Default: 'mock' (safe for dogfooding). */
  destination?: OutputDestination;
  /**
   * Receiver only: engine options after the app, in order, and env vars on
   * the engine container (the fleet default, the team label, the Datadog
   * hash field; see fleet-default-install.ts). Ignored for the Reporter.
   */
  engineOptions?: Array<[string, string]>;
  engineEnv?: Array<[string, string]>;
  /** Receiver only: pull the policy files from git (GH_ENABLED) instead of the ConfigMap. */
  policyGit?: PolicyGitDelivery;
  /**
   * Where the events go: the Elasticsearch host or URL, the Splunk HEC host, the
   * Datadog site or intake URL, or the CloudWatch log group.
   */
  outputHost?: string;
  /** Splunk HEC token if destination=splunk. */
  splunkHecToken?: string;
  /**
   * Where Splunk runs, for destination=splunk with optimize: `standalone` (the default), `indexer-cluster` or
   * `splunk-cloud`. On Splunk Cloud, `splunk.hecUrl` is the stack's whole HEC address and `outputHost` is unused.
   */
  splunkDeployment?: SplunkDeployment;
  /**
   * Enable encoded event output (compact encoded form; the reduction varies
   * by destination and by the events). Only meaningful when app='receiver';
   * blocks when app='reporter' (Reporter has no write-back path to
   * encode events on). Maps to `tenx.optimize: true` in every
   * supported chart's values.yaml.
   *
   * Reading those events back needs the destination's 10x expander, so a plan
   * that compacts states that prerequisite in preflight, and a destination
   * with no expander to install blocks the flag outright.
   */
  optimize?: boolean;
  /**
   * Read-only mode (Receiver app only). When true, the receiver
   * publishes TenXSummary metrics but does NOT write events back
   * through the forwarder. Maps to `tenx.readOnly: true` in every
   * supported chart's values.yaml. Silently ignored when app='reporter'
   * — that app sets readOnly implicitly (Reporter IS read-only by
   * definition).
   */
  readOnly?: boolean;
  /**
   * Metrics backends the engine emits TenXSummary to: one or more of the
   * user's own TSDBs (Datadog/Prom/etc.). Each entry maps to a `@run/output/metric/<backend>`
   * CLI arg appended to the engine's launch args, plus any vendor-
   * specific env vars (DD_API_KEY for datadog, ELASTIC_HOST for elastic,
   * etc.). No default: the wizard always passes the user's own backends;
   * `'log10x'` (the Log10x-hosted TSDB, for the public demo) appears only
   * when passed explicitly. When `airgapped=true`, `'log10x'`
   * MUST NOT be in this list (engine sends nothing to log10x.com).
   */
  backends?: MetricsBackendKind[];
  /**
   * Per-backend credential configuration the wizard collected: secret
   * name + plain-value overrides. The renderer threads this into the
   * `tenx.extraEnv` block as `valueFrom.secretKeyRef` references.
   * When unset for a selected backend, the renderer falls back to
   * `<backend>-credentials` for the secret name and per-backend defaults
   * for plain values.
   */
  backendCredentials?: Partial<Record<MetricsBackendKind, BackendCredentialConfig>>;
  /**
   * Run the engine fully airgapped — no outbound calls to log10x.com
   * (no telemetry, no online license check, no update probes). Engine
   * emits only to the user-configured `backend`. Reporter chart maps
   * this to top-level `airgapped: true`; Receiver wires it via the
   * `TENX_AIRGAPPED=true` env var on the engine sidecar.
   *
   * Every licence runs airgapped on engine 1.1.61+, including the
   * built-in Free tier (which is airgapped by construction) and
   * a demo JWT: both verify offline.
   */
  airgapped?: boolean;
  /** Cribl Stream and Cribl Edge: the compact index, source filter, Splunk HEC Destination and field profile. */
  cribl?: CriblPlanOptions;
  /** Collector compacting for Splunk: the HEC URL, compact index and field profile. */
  splunk?: SplunkHecOptions;
  /** Skip install — for users who just want verify or teardown guidance. */
  skipInstall?: boolean;
  /** Skip teardown. */
  skipTeardown?: boolean;
  /** Skip verify. */
  skipVerify?: boolean;
}

/** Produce the plan. Never throws — surfaces missing input as `blockers`. */
export async function buildReporterPlan(given: ReporterAdviseArgs): Promise<AdvisePlan> {
  const deploymentProblem = given.splunkDeployment === undefined ? '' : splunkDeploymentProblem(given.splunkDeployment);
  const deployment = deploymentProblem ? DEFAULT_SPLUNK_DEPLOYMENT : given.splunkDeployment ?? DEFAULT_SPLUNK_DEPLOYMENT;
  // The Splunk and Cribl options carry the deployment to every part that writes Splunk text.
  const args: ReporterAdviseArgs =
    deployment === 'splunk-cloud'
      ? { ...given, splunk: { ...given.splunk, deployment }, ...(given.cribl ? { cribl: { ...given.cribl, deployment } } : { cribl: { deployment } }) }
      : given;
  const snapshot = args.snapshot;
  const app: AdvisorApp = args.app ?? 'reporter';
  // Deployment shape is determined by app, not user choice:
  //   - reporter → standalone dedicated fluent-bit DaemonSet (zero-touch,
  //     production intent)
  //   - receiver → inline sidecar inside the user's existing forwarder
  // `shape` is derived rather than accepted as an arg; kept as a local
  // for downstream code that reads it.
  const shape: DeploymentShape = app === 'reporter' ? 'standalone' : 'inline';
  const effectiveReadOnly = app === 'reporter' ? true : (args.readOnly ?? false);
  const effectiveOptimize = args.optimize ?? false;
  const destination: OutputDestination = args.destination ?? 'mock';

  const forwarderCandidate =
    args.forwarder ?? snapshot.recommendations.existingForwarder ?? 'fluentbit';
  const forwarder: ForwarderKind =
    forwarderCandidate === 'unknown' ? 'fluentbit' : forwarderCandidate;

  // For app=receiver, the WHOLE POINT is to inject the log10x sidecar
  // into the user's existing forwarder Helm release — NOT to deploy a
  // second copy. Default the release name to the detected release and
  // emit `helm upgrade --reuse-values <existing-release>` so the user's
  // existing chart values stay intact under the overlay.
  //
  // Reporter (standalone) deploys a fresh release instead — it is a
  // parallel DaemonSet that runs alongside the user's forwarder, not
  // into it.
  //
  // A Fluent Bit or Fluentd release gets a second release beside it instead,
  // unless the caller chooses the upgrade: see existing-release.ts.
  const routeProblem = app === 'receiver' && args.existingReleaseRoute ? existingReleaseRouteProblem(args.existingReleaseRoute) : '';
  const decision =
    app === 'receiver'
      ? decideExistingRelease({ ...args, forwarder, existingReleaseRoute: routeProblem ? undefined : args.existingReleaseRoute })
      : { route: 'new-release' as const };
  const existing = decision.existing;
  const isBeside = decision.route === 'beside';
  const installMode: 'upgrade-existing' | 'fresh-release' = decision.route === 'in-place' ? 'upgrade-existing' : 'fresh-release';
  const releaseName =
    installMode === 'upgrade-existing' && existing
      ? existing.name
      : args.releaseName ?? (isBeside ? BESIDE_RELEASE_NAME : `my-${app}`);
  // When upgrading the existing release in-place, the namespace must
  // match the existing one — overrides the suggestedNamespace fallback.
  const namespace =
    installMode === 'upgrade-existing' && existing
      ? existing.namespace
      : args.namespace ?? (isBeside ? BESIDE_RELEASE_NAME : snapshot.recommendations.suggestedNamespace ?? 'logging');
  const beside: BesideRelease | undefined =
    isBeside && existing
      ? { releaseName, existing: { name: existing.name, namespace: existing.namespace }, logsNamespace: args.logsNamespace ?? LOGS_NAMESPACE_PLACEHOLDER }
      : undefined;

  // Reporter → STANDALONE_SPEC (always). Receiver → per-forwarder spec.
  const spec: ForwarderSpec | undefined =
    app === 'reporter'
      ? STANDALONE_SPEC
      : RECEIVER_FORWARDER_SPECS[forwarder as Exclude<ForwarderKind, 'unknown'>];

  const blockers: string[] = [];
  if (!spec) {
    blockers.push(
      `No forwarder template for kind '${forwarder}'. Pass forwarder ∈ ${Object.keys(RECEIVER_FORWARDER_SPECS).join('|')}.`
    );
  }
  if (routeProblem) blockers.push(routeProblem);
  if (app === 'receiver' && args.existingRelease) {
    const problem = existingReleaseProblem(args.existingRelease);
    if (problem) blockers.push(problem);
  }
  if (beside && spec) {
    if (forwarder === 'fluentbit' || forwarder === 'fluentd') {
      blockers.push(
        ...besideBlockers({
          beside,
          namespace,
          chart: spec.chartRef.split('/').pop() ?? '',
          forwarderLabel: spec.label,
          logsNamespace: args.logsNamespace,
          destination,
          optimize: effectiveOptimize,
          skipInstall: args.skipInstall === true,
        })
      );
    } else {
      blockers.push(
        `The plan for a second release covers Fluent Bit and Fluentd, not ${spec.label}. Use the route \`in-place\`, which upgrades \`${beside.existing.name}\`.`
      );
    }
  }
  if (installMode === 'upgrade-existing' && args.releaseName && args.releaseName !== releaseName) {
    blockers.push(
      `The route \`in-place\` upgrades the existing release \`${releaseName}\`, and the release name given is \`${args.releaseName}\`. Leave the release name out, or use the route \`beside\`.`
    );
  }
  if (app === 'reporter' && args.optimize) {
    blockers.push(
      'optimize=true is a Receiver-app feature (it encodes events emitted back through the forwarder). The Reporter app is standalone read-only: it only publishes aggregated TenXSummary metrics. Drop `optimize` or switch to `app=receiver`.'
    );
  }
  if (app === 'reporter' && args.readOnly) {
    blockers.push(
      'mode=readonly is a Receiver-app concept. The Reporter app is read-only by definition. Drop `mode` or switch to `app=receiver`.'
    );
  }
  if (args.optimize && args.readOnly) {
    blockers.push(
      'optimize=true is a no-op when mode=readonly. Compact encoding only matters when events are written back through the forwarder; in read-only mode the receiver emits metrics only. Pick one: optimize=true OR mode=readonly.'
    );
  }
  // Compaction is lossless only where the destination expands the encoded
  // events again. Where no expander can be installed, the events arrive
  // permanently unreadable AND there is nothing to trade for it — the cost
  // model pins compact_ratio at 1.0 on those destinations. Not a lever to
  // warn about; a combination to refuse.
  const compaction = compactionSupport(destination);
  // The CloudWatch log group is in the region the discovery found.
  const awsRegion = snapshot.aws.region;
  // The l1es plugin expands compact events on a self-managed cluster of its exact
  // version, and reads the templates from an index of their own. These plans
  // write one index, so the compact setup is the docs recipe.
  if (app === 'receiver' && effectiveOptimize && destination === 'elasticsearch') {
    blockers.push(
      'optimize=true is not part of the Elasticsearch plans. Drop `optimize`, and price tier_down or offload with `log10x_estimate_savings`. ' +
        `Compact events are an option on self-managed Elasticsearch 8.17.0 only: ${compaction.kind === 'expander-required' ? compaction.docsUrl : ''} has the steps, which install the l1es plugin and send the templates to the \`l1es_dml\` index.`
    );
  }
  if (app === 'receiver') {
    for (const problem of [
      forwarderDestinationProblem(forwarder, destination),
      outputHostProblem(destination, args.outputHost),
    ]) {
      if (problem) blockers.push(problem);
    }
  }
  if (effectiveOptimize && compaction.kind === 'unsupported') {
    blockers.push(
      `optimize=true cannot be used with destination=${destination}. ${compaction.displayName} has no Log10x expander, so compacted events would land there unreadable and stay that way, and compaction saves nothing on a destination billed this way. Drop \`optimize\`, or price tier_down/offload instead with \`log10x_estimate_savings\`.`
    );
  }
  // Splunk compact mode needs the forwarder to send each template to its own
  // index and the compact message as the event, with the record's metadata as
  // indexed fields. The overlays render that for these forwarders only.
  if (effectiveOptimize && destination === 'splunk' && !SPLUNK_COMPACT_FORWARDERS.includes(forwarder)) {
    blockers.push(
      `optimize=true with destination=splunk is configured for ${SPLUNK_COMPACT_FORWARDERS.join(', ')} receivers, not ${forwarder}. Use one of those forwarders, or drop \`optimize\` and price tier_down/offload with \`log10x_estimate_savings\`.`
    );
  }
  // logstash receiver path is supported via the upstream elastic/logstash
  // chart + sidecar overlay (extraContainers as a pipe-string, secretMounts
  // for the license, logstashConfig + logstashPipeline for the two-pipeline
  // driver). No blocker.

  // fluentd receiver path is supported via the upstream fluent/fluentd
  // chart + a kustomize post-renderer overlay (the upstream chart has no
  // extraContainers hook, so the sidecar is patched onto the rendered
  // Deployment via Strategic Merge Patch). The wizard emits values.yaml
  // + tenx-kustomize/{kustomization,sidecar-patch,post-render.sh,
  // post-render.cmd} via the per-step `files[]` model and tells `helm
  // upgrade` to use `--post-renderer ./tenx-kustomize/post-render.sh`.
  // The overlay sets the chart's fileConfigs, so on an existing release it
  // would replace the release's own sources, filters and outputs.
  if (app === 'receiver' && forwarder === 'fluentd' && installMode === 'upgrade-existing' && !args.skipInstall) {
    blockers.push(
      `The Fluentd release \`${releaseName}\` in \`${namespace}\` has its own configuration, and this plan's values would replace its sources, filters and outputs. Pass a new \`release_name\` to install a second Fluentd with the Receiver beside it.`
    );
  }
  // No licence is a supported install: the engine runs its built-in
  // Free tier. The blocker only fires when the caller made no
  // licence choice at all.
  const builtinLicense = !args.licenseJwt && args.builtinLicense === true;
  if (!args.licenseJwt && !builtinLicense && !args.skipInstall) {
    blockers.push(
      'No licence choice reached the plan: pass a license JWT via `license_jwt` (a user-scoped one from `POST /api/v1/license`, or a 1-node 14-day demo from `POST /api/v1/license/demo`), or pass `builtinLicense: true` to run the engine on its built-in Free tier (up to 10 nodes, no expiry, airgapped). Teardown and verify plans work without either.'
    );
  }
  // A Cribl Worker Group or Fleet carries its compact events to Splunk only:
  // its from_tenx Pipeline writes them as the Splunk events the Log10x App reads.
  const cribl = forwarder === 'cribl-stream' || forwarder === 'cribl-edge';
  if (app === 'receiver' && cribl && !(destination === 'splunk' && effectiveOptimize)) {
    const [label, group] = forwarder === 'cribl-edge' ? ['Cribl Edge', 'Fleet'] : ['Cribl Stream', 'Worker Group'];
    blockers.push(
      `The ${label} Receiver sends compact events to Splunk through the ${group}'s Splunk HEC Destination, which the Log10x App expands. Use destination=splunk with optimize=true.`
    );
  }
  // Cribl's Splunk HEC Destination holds the token, and a compacting Collector
  // reads it from a Secret, not from these values.
  const collectorSplunk = app === 'receiver' && forwarder === 'otel-collector' && destination === 'splunk' && effectiveOptimize;
  if (destination === 'splunk' && !cribl && !collectorSplunk && !args.splunkHecToken && !args.skipInstall) {
    blockers.push('destination=splunk requires `splunk_hec_token`.');
  }
  if (app === 'receiver' && destination === 'splunk') {
    if (deploymentProblem) blockers.push(deploymentProblem);
    const certificateProblem = args.splunk?.hecCertificate !== undefined && !args.skipInstall ? splunkHecCertificateProblem(args.splunk.hecCertificate, deployment, args.splunk.hecUrl) : '';
    if (certificateProblem) blockers.push(certificateProblem);
    if (deployment === 'splunk-cloud' && !args.skipInstall) {
      if (!effectiveOptimize) {
        blockers.push('The Splunk Cloud plans send compact events, which the Log10x App expands. Use destination=splunk with optimize=true.');
      } else if (!cribl && SPLUNK_COMPACT_FORWARDERS.includes(forwarder)) {
        const problem = args.splunk?.hecUrl === undefined ? SPLUNK_CLOUD_HEC_MISSING : splunkCloudHecProblem(args.splunk.hecUrl);
        if (problem) blockers.push(problem);
      }
    }
  }
  const refusedProfile = collectorSplunk && args.splunk?.fieldProfile ? COLLECTOR_SPLUNK_REFUSED_PROFILES[args.splunk.fieldProfile] : undefined;
  if (refusedProfile && !args.skipInstall) blockers.push(refusedProfile);
  const sourcetypeProblem = collectorSplunk && args.splunk?.sourcetype ? splunkSourcetypeProblem(args.splunk.sourcetype) : undefined;
  if (sourcetypeProblem && !args.skipInstall) blockers.push(sourcetypeProblem);

  const hecCompact =
    app === 'receiver' && (forwarder === 'fluentbit' || forwarder === 'fluentd') && destination === 'splunk' && effectiveOptimize;
  if (hecCompact && !args.skipInstall) {
    const { fieldProfile, sourcetype } = args.splunk ?? {};
    for (const problem of [
      fieldProfile ? splunkHecProfileProblem(fieldProfile) : undefined,
      sourcetype ? splunkSourcetypeProblem(sourcetype) : undefined,
    ]) {
      if (problem) blockers.push(problem);
    }
  }

  const preflight = await runPreflight(
    snapshot,
    forwarder,
    releaseName,
    namespace,
    spec,
    app,
    installMode,
    builtinLicense,
    (args.backends ?? []).includes('log10x'),
    existing,
    beside
  );

  if (app === 'receiver') {
    const access = logOutputPreflight(destination, args.outputHost, awsRegion);
    if (access) preflight.push(access);
  }

  // The expander installs on the DESTINATION, not in this cluster, and is
  // usually a different team's change — so it belongs in preflight, ahead of
  // the helm commands, rather than inline among them. Status is 'unknown':
  // the advisor never connects to the destination and cannot tell whether the
  // app or plugin is already there.
  //
  // Emitted for every plan that can compact. That is broader than
  // `optimize === true`, because a receiver plan carries the compactReceiver
  // section telling the customer to turn compaction on later — the plan makes
  // the recommendation, so the plan owes the prerequisite. A read-only
  // receiver never writes events back and a Reporter has no write-back path
  // at all; neither can compact, and neither mentions it.
  // Elasticsearch, Datadog and CloudWatch plans send full events, so without
  // `optimize` they have no prerequisite.
  const canCompact = app === 'receiver' && !effectiveReadOnly;
  const fullEventsOnly = destination === 'elasticsearch' || compaction.kind === 'unsupported';
  if (canCompact) {
    if (fullEventsOnly && !effectiveOptimize) {
      preflight.push({
        name: 'destination-expander',
        status: 'ok',
        detail: 'not needed: this plan sends full events, which the destination reads as they are.',
      });
    } else if (compaction.kind === 'expander-required') {
      preflight.push({
        name: 'destination-expander',
        status: 'unknown',
        detail:
          `Compaction needs ${compaction.requires}. Confirm it is installed before compacting anything you search on` +
          (compaction.docsUrl ? `: ${compaction.docsUrl}` : '') +
          '.',
      });
    } else if (compaction.kind === 'unsupported') {
      preflight.push({
        name: 'destination-expander',
        status: 'fail',
        detail:
          `${compaction.displayName} has no Log10x expander, so compaction is not available on this destination: ` +
          'compacted events would arrive unreadable. Reduce spend here with tier_down or offload instead ' +
          '(`log10x_estimate_savings`).',
      });
    } else {
      preflight.push({
        name: 'destination-expander',
        status: 'unknown',
        detail: EXPANDER_PREREQUISITE_GENERAL,
      });
    }
  }

  const notes: string[] = [];
  if (beside && spec) {
    notes.push(
      besideNote({ beside, destination, forwarderLabel: spec.label, outputHost: args.outputHost, compactIndex: args.splunk?.compactIndex ?? COMPACT_INDEX_PLACEHOLDER })
    );
  } else if (args.logsNamespace && app === 'receiver') {
    notes.push(
      `The plan reads the logs its forwarder is configured for, in every namespace: \`logsNamespace\` (\`logs_namespace\`) applies to a second release beside an existing one.`
    );
  }
  if (deployment === 'indexer-cluster' && app === 'receiver' && destination === 'splunk' && effectiveOptimize) notes.push(INDEXER_CLUSTER_NOTE);
  if ((hecCompact || collectorSplunk) && installMode === 'fresh-release' && !beside && hecUnverified(args.splunk)) {
    notes.push('This plan has been run against a Splunk Cloud trial stack of one node with certificate verification off.');
  }
  if (collectorSplunk) notes.push(COLLECTOR_SPLUNK_RESTART_NOTE);
  if (hecCompact && !args.splunk?.sourcetype) notes.push(SPLUNK_HEC_NO_SOURCETYPE_NOTE);
  const appTitle = app === 'reporter' ? 'Reporter' : 'Receiver';
  const changesReceiver = installMode === 'upgrade-existing' && existing?.runsReceiver === true;
  if (changesReceiver) {
    notes.push(
      `The release \`${releaseName}\` in \`${namespace}\` already runs the Receiver. This plan changes its settings, and the removal returns the release to the settings it had before.`
    );
  } else if (snapshot.recommendations.alreadyInstalled[app]) {
    notes.push(
      `A ${appTitle} is already installed in namespace \`${snapshot.recommendations.alreadyInstalled[app]}\`. Installing a second release under a different name + namespace is safe but will duplicate ${app === 'reporter' ? 'metric emission' : 'event filtering'} unless the existing one is torn down first.`
    );
  }
  if (spec?.chartAvailability === 'upstream-fallback') {
    notes.push(
      `The log10x-repackaged chart for **${spec.label}** is a work-in-progress. This plan installs upstream ${spec.label} with the ${appTitle} added through \`extraContainers\`. When the repackaged chart ships, switch to it.`
    );
  }
  if (destination === 'mock' && app === 'receiver') {
    notes.push(
      'The destination is `mock`: the forwarder writes each event to its own output for a test. For production, use `elasticsearch`, `splunk`, `datadog` or `cloudwatch`.'
    );
  }
  // A new forwarder DaemonSet tails the container logs of every node, which a
  // forwarder already running there may send as well.
  if (app === 'receiver' && installMode === 'fresh-release' && forwarder === 'filebeat') {
    notes.push(
      `Filebeat keeps its read positions on each node, in \`/var/lib/${releaseName}-filebeat-${namespace}-data\`. The teardown leaves that folder.`
    );
  }
  if (app === 'receiver' && installMode === 'fresh-release' && !beside && FRESH_NODE_READERS.includes(forwarder) && destination !== 'mock') {
    const destName = { elasticsearch: 'Elasticsearch', splunk: 'Splunk', datadog: 'Datadog', cloudwatch: 'CloudWatch Logs' }[destination];
    notes.push(
      `If a forwarder already sends this cluster's container logs to ${destName}, each log arrives twice while both run.` +
        (forwarder === 'fluentbit'
          ? ' Where that forwarder is a Fluent Bit Helm release, build the plan for that release instead: it adds the Receiver to the release\'s pods and installs no second Fluent Bit.'
          : '')
    );
  }
  // Filebeat's tenx integration is hardcoded in the log10x/filebeat-10x
  // Dockerfile: `filebeat 2>&1 | tenx-edge run …`. The tenx subprocess
  // reads events from filebeat's stdout — which means `output.console`
  // in the user's filebeat.yml (or any output that writes to stdout)
  // corrupts the tenx input stream. This is NOT overridable at the
  // chart level. The mock destination the advisor ships uses
  // `output.file` in `/tmp/tenx-mock`, which is safe; any non-stdout
  // output (elasticsearch, splunk, logstash, kafka, etc.) is also safe.
  if (app === 'receiver' && forwarder === 'filebeat') {
    notes.push(
      "Filebeat constraint: **do not configure `output.console`** in `filebeat.yml`. Filebeat's tenx integration uses its stdout as the pipe to the Receiver (baked into the `log10x/filebeat-10x` Dockerfile entrypoint: `filebeat 2>&1 | tenx-edge run …`). Any output that writes to stdout corrupts that pipe. Use `output.elasticsearch`, `output.file`, `output.logstash`, `output.kafka`, etc." +
        (destination === 'mock' ? ' The test output of this plan is `output.file`.' : '')
    );
  }
  if (app === 'reporter') {
    // Prefer the forwarder arg (what the caller is actually targeting /
    // what mode.ts picked) over the snapshot's existingForwarder field,
    // which may name a DIFFERENT workload than the one the plan is for
    // when the cluster runs multiple forwarder DaemonSets.
    const fwKind = args.forwarder ?? snapshot.recommendations.existingForwarder;
    const fwLabel = fwKind && fwKind !== 'unknown' ? RECEIVER_FORWARDER_SPECS[fwKind]?.label ?? fwKind : 'forwarder';
    notes.push(
      `This plan installs the standalone Reporter: a Log10x DaemonSet (\`log10x/reporter-10x\`) with its own Fluent Bit, which reads /var/log/containers/*.log beside the existing ${fwLabel} and leaves it unchanged. The Reporter publishes metrics only; to compact or limit events, install the Log10x Receiver in the forwarder.`
    );
  }

  const install: PlanStep[] = [];
  const verify: VerifyProbe[] = [];
  const teardown: PlanStep[] = [];

  if (spec && !args.skipInstall && blockers.length === 0) {
    install.push(...buildInstallSteps({ ...args, awsRegion, builtinLicense, spec, releaseName, namespace, destination, app, optimize: effectiveOptimize, readOnly: effectiveReadOnly, installMode, changesReceiver, beside }));
  }
  // When the wizard is upgrading the user's existing forwarder release
  // (the canonical Receiver path), surface a note so the agent flags
  // "this is upgrading <release>, not creating a new one" to the user.
  // Important guardrail against the prior bug where the wizard deployed
  // a second forwarder alongside the user's existing one.
  if (installMode === 'upgrade-existing' && existing && !changesReceiver) {
    notes.push(
      `This plan upgrades the existing Helm release \`${existing.name}\` in \`${existing.namespace}\` to ${spec?.hasTenxSidecar === false ? 'run the Log10x Receiver in' : 'add the Log10x Receiver to'} its pods. It replaces ${spec?.upgrade.replaces}, until the removal rolls the release back. ${spec?.upgrade.effect} The release keeps its other values and its chart version; the plan deploys no second ${spec?.label ?? forwarder}.`
    );
  }
  if (spec && !args.skipVerify) {
    verify.push(
      ...spec.verifyProbes({ releaseName, namespace, destination, optimize: effectiveOptimize, readOnly: effectiveReadOnly, splunk: args.splunk }).map((p) => ({
        ...p,
      }))
    );
    if (beside) {
      // The Splunk result stays the last check.
      const last = verify.findIndex((v) => v.name === 'splunk-result');
      verify.splice(last < 0 ? verify.length : last, 0, existingUnchangedProbe(beside));
    }
  }
  if (!args.skipTeardown) {
    // Use the forwarder's selector label so teardown actually matches
    // PVCs + residue on charts that use legacy Helm labels. Falls back
    // to the k8s-recommended selector when no spec (should never happen
    // once the forwarder is validated, but belt-and-braces).
    const selectorLabel = spec?.selectorLabel(releaseName) ?? `app.kubernetes.io/instance=${releaseName}`;
    // What the install creates outside the release. A teardown-only plan
    // reads it from the install steps the same arguments would give.
    const installSteps =
      install.length > 0 || !spec
        ? install
        : buildInstallSteps({ ...args, awsRegion, builtinLicense, spec, releaseName, namespace, destination, app, optimize: effectiveOptimize, readOnly: effectiveReadOnly, installMode, changesReceiver, beside });
    teardown.push(...buildTeardownSteps(releaseName, namespace, selectorLabel, {
      app,
      podsOf: app === 'receiver' ? spec?.podsOf ?? spec?.label ?? forwarder : 'Reporter',
      upgradedExisting: installMode === 'upgrade-existing',
      changesReceiver,
      created: createdOutsideRelease(installSteps),
      namespaceBefore: namespaceBefore(snapshot, namespace),
      compactIndex: args.splunk?.compactIndex,
      ...(deployment === 'splunk-cloud' ? { splunkCloud: { ownToken: !cribl, ...(cribl ? { compactIndex: args.cribl?.compactIndex } : {}) } } : {}),
      ...(beside ? { beside, leftover: besideLeftover(beside, destination) } : {}),
    }));
  }

  // Derive the typed licenseKind from the known inputs. Surfaces on
  // AdvisePlanSummary.license_kind so agents don't grep `notes` for
  // "demo license".
  //
  //   - no licenseJwt, builtinLicense              → 'builtin'
  //     (the engine runs its built-in Free tier)
  //   - no licenseJwt at all                       → 'placeholder'
  //     (skipInstall mode, or fetch failed and the plan emitted the
  //     REPLACE_WITH_LICENSE_JWT default)
  //   - isDemoLicense === true                     → 'demo'
  //   - isDemoLicense === false                    → 'user-scoped'
  //     (the wizard sets this explicitly when acquireLicenseForWizard
  //     returned a `signed-in-user` / `refreshed-then-user` reason)
  //   - isDemoLicense undefined + licenseJwt set   → 'user-pasted'
  //     (caller supplied a JWT without declaring its kind; treated as
  //     opaque)
  const licenseKind: AdvisePlan['licenseKind'] = !args.licenseJwt
    ? builtinLicense ? 'builtin' : 'placeholder'
    : args.isDemoLicense === true
      ? 'demo'
      : args.isDemoLicense === false
        ? 'user-scoped'
        : 'user-pasted';

  return {
    app,
    snapshotId: snapshot.snapshotId,
    forwarder,
    releaseName,
    namespace,
    context: snapshot.kubectl.context,
    licenseKind,
    installMode: beside ? 'beside-existing' : installMode,
    existingHelmRelease:
      (beside || installMode === 'upgrade-existing') && existing
        ? { name: existing.name, namespace: existing.namespace }
        : undefined,
    preflight,
    install,
    verify,
    teardown,
    notes,
    blockers,
    gitopsExplainer:
      app === 'receiver' && blockers.length === 0 && !fullEventsOnly
        ? buildCompactReceiverGitopsExplainer({ optimize: args.optimize === true, engineVersion: manifestEngineVersion() })
        : undefined,
  };
}

/**
 * GitOps section explaining MCP-managed compactReceiver updates.
 *
 * The receiver's compact decision can be:
 *   - global ON via the chart's `optimize` feature flag (compact every
 *     event — `tenx.optimize: true` in any supported chart's values.yaml), or
 *   - per-pattern via the compactReceiver module (CSV lookup + JS predicate),
 *     which is what this section is for.
 *
 * When `optimize=true`, MCP-managed per-pattern decisions are still useful
// When `optimize=true`, MCP-managed per-pattern decisions are still useful
// (to OPT OUT specific audit/compliance patterns), but the customer can
// also skip GitOps entirely. `whenToSkip` carries that trade-off.
/**
 * The switch for the engine's pull of the files `paths` lists: GH_FILES_ENABLED
 * from 1.1.146 (where GH_ENABLED pulls the regulator policy folder
 * log10x/policy/ instead), GH_ENABLED before it.
 */
export function gitopsFilesSwitch(engineVersion: string | undefined): 'GH_FILES_ENABLED' | 'GH_ENABLED' {
  return engineReadsCeiling(engineVersion) ? 'GH_FILES_ENABLED' : 'GH_ENABLED';
}

export function buildCompactReceiverGitopsExplainer(opts: { optimize: boolean; engineVersion?: string }): GitopsExplainer {
  const filesSwitch = gitopsFilesSwitch(opts.engineVersion);
  return {
    headline:
      'Compaction is a per-source switch: the chart `optimize` flag makes the Receiver send every event it sees as a compact event, smaller on a destination whose Log10x expander is installed (see the prerequisite below; run log10x_measure_compaction for the ratio on the real stream). The compactReceiver cap file is the exception list under that switch: with compactReceiverDefault true, a CSV keyed by the pattern name lists the patterns to keep as full text. Wire GitOps once and edit the list as PRs; the Receiver reloads the CSV without a pod restart.',
    whenToEnable: [
      'You compact the source and want to keep specific patterns in full text (audit, compliance, debug).',
      'You want decisions to evolve over time without redeploying the Receiver.',
      'You want the MCP to manage the cap-file via PRs (review-able, reversible).',
    ],
    whenToSkip: [
      opts.optimize
        ? 'The chart `optimize` feature flag is already set on this plan, which compacts every event of this source. Add GitOps only if you need to keep specific patterns in full text (audit/compliance).'
        : 'You will turn on the chart `optimize` feature flag later to compact every event of this source. Install the destination expander first (see the prerequisite below).',
      'You will not be using the Receiver at all (this section is for the Receiver only).',
    ],
    repoLayout: [
      { path: 'pipelines/run/receive/compact/compact-cap.csv', comment: 'the exception list: one row per pattern, keyed by the pattern name (message_pattern, the first column of log10x_top_patterns), boolean true|false value; in-place writes hot-reload (no restart)' },
      { path: 'pipelines/run/receive/compact/compact-object-cap.js', comment: 'predicate logic: JS change → pipeline restart (rarely needed; CSV covers most cases)' },
    ],
    envVars: [
      filesSwitch === 'GH_FILES_ENABLED'
        ? { name: 'GH_FILES_ENABLED', value: 'true', required: true, note: 'switch for the GitHub puller of the files `paths` lists (on this Receiver version GH_ENABLED pulls the regulator policy folder `log10x/policy/` instead, which this repo does not carry)' }
        : { name: 'GH_ENABLED', value: 'true', required: true, note: 'master switch for the GitHub puller' },
      { name: 'GH_REPO', value: 'your-org/your-config-repo', required: true, note: 'owner/name of the GitOps config repo (forked from log-10x/config recommended)' },
      { name: 'GH_TOKEN', value: '<github PAT>', required: true, note: 'PAT with Contents: Read scope; store as a k8s Secret + reference via valueFrom' },
      { name: 'GH_BRANCH', value: 'main', required: false, note: 'branch to pull from' },
      { name: 'GH_SYNC_INTERVAL', value: '30s', required: false, note: 'the Receiver re-fetches the repo this often' },
      { name: 'compactReceiverLookupFile', value: 'pipelines/run/receive/compact/compact-cap.csv', required: true, note: 'must match the path inside your GitOps repo; one row per pattern, keyed by the pattern name (message_pattern), boolean true|false value' },
      { name: 'compactReceiverDefault', value: 'true', required: false, note: '`true`: a listed pattern with value false keeps its full text, every other pattern compacts (the exception list under the chart `optimize` flag). `false`: only listed patterns with value true compact.' },
    ],
    mcpHandoff: {
      tool: 'log10x_configure_engine',
      example:
        'log10x_configure_engine \\\n  gitops_repo=your-org/your-config-repo \\\n  service=payment-service \\\n  target_percent=30 \\\n  destination=datadog',
    },
    caveats: [
      EXPANDER_PREREQUISITE_GENERAL,
      'The `paths` glob in `pipelines/gitops/config.yaml` is `test/*.csv`, and it is a YAML list, which does not read environment variables, so `GH_PATH` does not change it. Fork the config repo and edit `paths` to cover `pipelines/run/receive/compact/*`.',
      'Customers running multiple Receiver pods all watching the same GitOps repo will see fan-out: a single PR triggers reload on every pod within a poll window. That is the intended behavior: kept here as a heads-up for capacity planning.',
      'Hot-reload requires in-place writes (the gitops pattern). Do not source the cap-file via a Kubernetes ConfigMap mount: CM swaps the file via a symlink rename, which the Receiver\'s stat-based watcher will not see.',
    ],
  };
}

async function runPreflight(
  snapshot: DiscoverySnapshot,
  forwarder: ForwarderKind,
  releaseName: string,
  namespace: string,
  spec: ForwarderSpec | undefined,
  app: AdvisorApp,
  installMode: 'upgrade-existing' | 'fresh-release',
  builtinLicense = false,
  reportsToLog10x = false,
  knownExisting?: ExistingRelease,
  beside?: BesideRelease
): Promise<PreflightCheck[]> {
  const checks: PreflightCheck[] = [];

  // 1. Cluster reachable.
  checks.push({
    name: 'kubectl',
    status: snapshot.kubectl.available ? 'ok' : 'fail',
    detail: snapshot.kubectl.available
      ? `context \`${snapshot.kubectl.context}\``
      : snapshot.kubectl.error ?? 'unknown failure',
  });

  // 2. Namespace exists (or will be created).
  const nsExists = snapshot.kubectl.namespaces.includes(namespace);
  checks.push({
    name: 'namespace',
    status: nsExists ? 'ok' : 'warn',
    detail: nsExists
      ? `\`${namespace}\` exists`
      : `\`${namespace}\` does not exist: the install step will create it`,
  });

  // 3. Existing forwarder alignment.
  // Reporter runs ALONGSIDE the user's forwarder (standalone DaemonSet),
  // so any detected forwarder is fine — even none (the chart bundles its
  // own fluent-bit). Only the Receiver (sidecar) cares about alignment.
  const existing = snapshot.recommendations.existingForwarder;
  if (app === 'reporter') {
    checks.push({
      name: 'forwarder alignment',
      status: 'ok',
      detail: existing
        ? `detected \`${existing}\`: Reporter runs in parallel, no conflict`
        : 'no forwarder found in the cluster: the Reporter brings its own Fluent Bit',
    });
  } else if (beside) {
    checks.push({
      name: 'forwarder alignment',
      status: 'ok',
      detail: `\`${beside.existing.name}\` in \`${beside.existing.namespace}\` runs ${spec?.label ?? forwarder} and stays as it is: the plan installs a second release beside it`,
    });
  } else {
    checks.push({
      name: 'forwarder alignment',
      status:
        existing === forwarder ? 'ok' : existing ? 'warn' : 'warn',
      detail: existing
        ? existing === forwarder
          ? `detected \`${existing}\` matches the target`
          : `detected \`${existing}\` in the cluster; this plan targets \`${forwarder}\`: safe to co-exist in different namespaces, but confirm that's what you want`
        : `no ${spec?.label ?? forwarder} release found in the cluster: the plan installs a new one`,
    });
  }

  // 4. Release-name collision check — semantics depend on installMode:
  //   - fresh-release   → release name MUST NOT already exist (would
  //     either fail the install or accidentally upgrade something
  //     unrelated). Existing release = FAIL.
  //   - upgrade-existing → release name MUST already exist (the plan runs
  //     `helm upgrade` into it). Existing release = OK, expected.
  //     Missing release = FAIL (helm upgrade would error).
  const releaseExists = snapshot.kubectl.helmReleases.some(
    (h) => h.name === releaseName && h.namespace === namespace
  );
  if (installMode === 'upgrade-existing' && !releaseExists && knownExisting && snapshot.kubectl.helmReleases.length === 0) {
    checks.push({
      name: 'existing release for upgrade',
      status: 'unknown',
      detail: `this plan upgrades \`${releaseName}\` in \`${namespace}\` in-place with --reuse-values; \`helm -n ${namespace} status ${releaseName}\` shows whether it exists`,
    });
  } else if (installMode === 'upgrade-existing') {
    checks.push({
      name: 'existing release for upgrade',
      status: releaseExists ? 'ok' : 'fail',
      detail: releaseExists
        ? `\`${releaseName}\` exists in \`${namespace}\`: this plan upgrades it in-place with --reuse-values`
        : `expected to upgrade \`${releaseName}\` in \`${namespace}\` but no such Helm release was detected; the snapshot may be stale, re-run log10x_discover_env`,
    });
  } else {
    checks.push({
      name: 'release collision',
      status: releaseExists ? 'fail' : 'ok',
      detail: releaseExists
        ? `a Helm release named \`${releaseName}\` already exists in \`${namespace}\`: pick a different release_name or uninstall the existing one first`
        : `no \`${releaseName}\` release in \`${namespace}\`: clear to install`,
    });
  }

  // 5. Filebeat-specific: output.console is forbidden because the image
  // swap pipes filebeat stdout into the in-container engine. An existing
  // filebeat values file using output.console produces a broken pod once
  // the overlay is applied, and the discovery snapshot cannot detect it
  // (`kubectl get values` isn't probed). Surface this as a WARN the user
  // has to acknowledge by inspecting their existing values before they
  // apply the plan.
  if (forwarder === 'filebeat' && app === 'receiver') {
    checks.push({
      name: 'filebeat output.console check',
      status: 'warn',
      detail:
        '`output.console` is FORBIDDEN with the image-swap integration: it collides with the stdout pipe carrying events to the in-container engine. Before applying the plan, inspect your existing values (`helm get values <release> -n <namespace>`) and confirm `output.console` is not configured. If it is, switch to `output.elasticsearch` / `output.kafka` / `output.logstash` / etc.',
    });
  }

  // Chart availability is NOT live-probed with `helm search repo`. The
  // chart refs it would check are static constants in this source tree
  // (reporter-forwarders.ts):
  //   - reporter-10x / retriever-10x are Log10x-published charts under
  //     names Log10x controls.
  //   - The receiver forwarder charts (fluent/fluent-bit, vector/vector,
  //     open-telemetry/opentelemetry-collector, elastic/logstash) are
  //     well-known upstream identifiers that don't change.
  // A probe adds the user's local helm repo entries on every plan emit and
  // blocks the wizard for up to 30s when helm is offline, to check
  // constants that already shipped. If a chart ref drifts, helm install
  // surfaces it meaningfully on its own.

  // Licence. No licence is a supported install, so this row states what
  // the engine will run on rather than demanding a JWT. The one thing the
  // built-in licence cannot do is report to the log10x metrics backend: the
  // launcher runs it airgapped (no outbound call to log10x at all), and the
  // log10x push authenticates with a licence JWT there is none of. That
  // combination is a warn, with the way out named.
  checks.push(
    builtinLicense
      ? {
          name: 'license',
          status: reportsToLog10x ? 'warn' : 'ok',
          detail:
            `no license configured: the ${app === 'reporter' ? 'Reporter' : 'Receiver'} runs on the built-in Free tier (up to 10 nodes, no expiry, airgapped) and logs that it does at startup. Nothing to mint, store or mount. ` +
            (reportsToLog10x
              ? 'Because it runs airgapped, it sends nothing to Log10x, so the `log10x` metrics backend receives no metrics on this license; other backends are unaffected. To report to Log10x, re-run the wizard with `license_source: "signin"` or `"paste"`; the plan then adds a step that creates the license Secret.'
              : 'To license it later, re-run the wizard with `license_source: "signin"` or `"paste"`; the plan then adds a step that creates the license Secret.'),
        }
      : {
          name: 'license JWT',
          status: 'unknown',
          detail:
            `the plan delivers the license JWT through a Kubernetes Secret. To run without one, re-run with \`license_source: "builtin"\`: the ${app === 'reporter' ? 'Reporter' : 'Receiver'} then runs on the built-in Free tier (up to 10 nodes, no expiry, airgapped).`,
        }
  );

  return checks;
}

function buildInstallSteps(opts: {
  /** The upgraded release already runs the Receiver. */
  changesReceiver?: boolean;
  spec: NonNullable<(typeof RECEIVER_FORWARDER_SPECS)[keyof typeof RECEIVER_FORWARDER_SPECS]>;
  releaseName: string;
  namespace: string;
  licenseJwt?: string;
  isDemoLicense?: boolean;
  /** No licence: no Secret step, and overlays name no licence env or volume. */
  builtinLicense?: boolean;
  destination: OutputDestination;
  outputHost?: string;
  awsRegion?: string;
  splunkHecToken?: string;
  app: AdvisorApp;
  optimize?: boolean;
  readOnly?: boolean;
  backends?: MetricsBackendKind[];
  backendCredentials?: Partial<Record<MetricsBackendKind, BackendCredentialConfig>>;
  airgapped?: boolean;
  /**
   * 'upgrade-existing' = helm upgrade --reuse-values against the user's
   * detected forwarder release (Receiver path, canonical case — sidecar
   * goes INTO their existing forwarder pod).
   * 'fresh-release' = helm upgrade --install with a new release name
   * (Reporter path, or Receiver fallback when no helm release detected).
   */
  installMode: 'upgrade-existing' | 'fresh-release';
  /** Receiver only: engine options after the app, and env on the engine container. */
  engineOptions?: Array<[string, string]>;
  engineEnv?: Array<[string, string]>;
  /** Receiver only: pull the policy files from git (GH_ENABLED) instead of the ConfigMap. */
  policyGit?: PolicyGitDelivery;
  cribl?: CriblPlanOptions;
  splunk?: SplunkHecOptions;
  /** The release this one runs beside, and the namespace it reads. */
  beside?: BesideRelease;
}): PlanStep[] {
  const {
    spec,
    releaseName,
    namespace,
    destination,
    outputHost,
    awsRegion,
    splunkHecToken,
    app,
    optimize,
    readOnly,
    backends,
    backendCredentials,
    airgapped,
    isDemoLicense,
    installMode,
    beside,
  } = opts;
  const builtinLicense = !opts.licenseJwt && opts.builtinLicense === true;
  const licenseJwt = opts.licenseJwt ?? 'REPLACE_WITH_LICENSE_JWT';
  const licenseSecretName = 'log10x-license';
  const licenseSecretKey = 'license-jwt';
  const steps: PlanStep[] = [];
  const appTitle = app === 'receiver' ? 'Receiver' : 'Reporter';
  const podsOf = app === 'receiver' ? spec.podsOf ?? spec.label : 'Reporter';
  const licenseStep = !builtinLicense && (isDemoLicense === false || (app === 'receiver' && !!opts.licenseJwt));

  if (beside) steps.push(recordExistingStep(beside));

  // The helm-repo step is only needed for fresh-release installs.
  // upgrade-existing means the user installed from this chart before,
  // so the repo is already added — `helm upgrade --reuse-values` would
  // resolve the chart from the locally cached repo. Skipping the step
  // keeps the plan focused on what's NEW (the receiver overlay).
  // A second release names the repository in its install command, so the reader's
  // own repository entries stay as they are.
  if (installMode === 'fresh-release' && !beside) {
    steps.push({
      title: `Add the ${app === 'reporter' ? 'Log10x' : spec.label.replace(' Collector', '')} Helm repository`,
      rationale: `Helm needs the repository that publishes the \`${spec.chartRef}\` chart.`,
      commands: [
        `helm repo add ${spec.helmRepoAlias} ${spec.helmRepo}`,
        `helm repo update`,
        `helm search repo ${spec.chartRef}`,
      ],
    });
  }

  if (installMode === 'fresh-release') {
    steps.push({
      title: 'Create the Kubernetes namespace',
      rationale:
        app === 'receiver'
          ? `The ${podsOf} pods run in the namespace \`${namespace}\`, each with the Log10x Receiver in it.`
          : `Creates the namespace \`${namespace}\` for the Reporter, a Log10x DaemonSet that reads each node's container logs and publishes metrics.`,
      commands: [`kubectl create namespace ${namespace} --dry-run=client -o yaml | kubectl apply -f -`],
    });
  }
  // installMode='upgrade-existing': skip the namespace step — the user's
  // existing release is already in a real namespace, upgraded in place.

  // Real (user) licenses are kept out of values.yaml — the chart reads them
  // from an out-of-band Secret the user creates here. Demo licenses skip
  // this step on the log10x charts (transient JWT, fine inline), but a
  // Receiver overlay has no inline slot: it always mounts this Secret, so a
  // demo plan without the step left the pod waiting on a Secret that never
  // existed. With no licence (builtin) there is nothing to store, and no
  // overlay mounts a Secret, so the step is left out.
  if (licenseStep) {
    steps.push({
      title: 'Store the Log10x license in a Secret',
      rationale: `A Secret keeps the license of the Log10x ${appTitle} out of the values file. To keep the license JWT out of terminal history, write it to a file with \`umask 077\` and use \`--from-file=${licenseSecretKey}=<path>\` instead.`,
      commands: [
        `kubectl create secret generic ${licenseSecretName} \\
  -n ${namespace} \\
  --from-literal=${licenseSecretKey}='${licenseJwt}'`,
      ],
    });
  }

  // Receiver only: seed the engine-policy ConfigMap + RBAC read grant BEFORE
  // the pod starts. The receiver values wire the engine's kubernetes pull
  // lane (K8S_ENABLED + CAP_LOOKUP_FILE/ACTION_LOOKUP_FILE) at this
  // ConfigMap; the engine's first pull runs on the launch thread and a
  // missing ConfigMap aborts startup, and its lookup loader refuses a
  // rows-less CSV — so the seed carries one no-op `tenx-seed` row per file.
  // The seed regulates nothing; log10x_configure_engine merges the real
  // policy over it. Its `regulator-unit` key records the unit the Receiver
  // counts in, which the budget run checks before it writes a limit.
  const seedUnit = (opts.engineOptions ?? []).some(([k, v]) => k === 'rateReceiverUnit' && v === 'events') ? 'events' : 'bytes';
  if (app === 'receiver' && opts.policyGit) {
    const g = opts.policyGit;
    steps.push({
      title: 'Commit the Receiver policy files to Git',
      rationale:
        'Commits the policy files the Log10x Receiver pulls from Git, because its first pull stops when their folder is missing. ' +
        `The Receiver pulls \`${POLICY_GIT_DIR}/*.csv\` from \`${g.repo}\` branch \`${g.branch}\` (GH_ENABLED). A sync refreshes only files the first pull found, so the commit has all four files (caps, actions, totals, config-generation), each with a no-op row, before the pod starts, and records the unit it counts in. Files already on the branch are kept. The budget run commits its rows to this branch directly. The Receiver reads GH_TOKEN from the Secret \`${g.tokenSecretName}\`.`,
      commands: [renderPolicyGitSeedCommands(g, seedUnit)],
    });
  } else if (app === 'receiver') {
    const seedEffect = optimize
      ? ', so every event passes and is compacted'
      : readOnly
        ? '; in read-only mode the Receiver writes no event back'
        : ', so every event passes as it was read';
    steps.push({
      title: RECEIVER_POLICY_STEP_TITLE,
      rationale:
        `The Log10x Receiver needs a policy to start, and the placeholder policy limits no service${seedEffect}. ` +
        `The ConfigMap \`${POLICY_CONFIGMAP_NAME}\` stores the policy, and a Role lets the pods in \`${namespace}\` read it.`,
      commands: [
        `cat <<'POLICY_EOF' | kubectl apply -f -\n${renderPolicyConfigMapManifest(namespace, seedUnit).trimEnd()}\nPOLICY_EOF`,
      ],
    });
  }

  if (spec.preInstallSteps) {
    steps.push(...spec.preInstallSteps({ releaseName, namespace, destination, outputHost, awsRegion, optimize, installMode: opts.installMode, splunk: opts.splunk, beside }));
  }

  const valuesFile = `${releaseName}-values.yaml`;
  const valuesPlanFile = {
    path: valuesFile,
    contents: spec.renderValues({
      licenseJwt,
      isDemoLicense,
      licenseSecretName,
      licenseSecretKey,
      builtinLicense,
      releaseName,
      namespace,
      destination,
      outputHost,
      awsRegion,
      splunkHecToken,
      optimize,
      readOnly,
      backends,
      backendCredentials,
      airgapped,
      installMode,
      cribl: opts.cribl,
      splunk: opts.splunk,
      beside,
      ...(app === 'receiver' ? { engineOptions: opts.engineOptions, engineEnv: opts.engineEnv, policyGit: opts.policyGit } : {}),
    }),
    language: 'yaml' as const,
  };
  // Some forwarders (Fluentd) need extra files alongside the values
  // file — a kustomize post-renderer directory with sidecar-patch +
  // shell shims. Forwarders that need them implement `renderExtraFiles`;
  // others omit it and get the single-file step.
  const extraFiles = spec.renderExtraFiles
    ? spec.renderExtraFiles({
        releaseName,
        namespace,
        destination,
        optimize,
        airgapped,
        licenseSecretName,
        licenseSecretKey,
        builtinLicense,
        splunk: opts.splunk,
        beside,
        ...(app === 'receiver' ? { engineOptions: opts.engineOptions, engineEnv: opts.engineEnv, policyGit: opts.policyGit } : {}),
      })
    : [];
  const allFiles = [valuesPlanFile, ...extraFiles];
  steps.push({
    title: extraFiles.length > 0 ? 'Write the Helm values and kustomize files' : 'Write the Helm values file',
    rationale: valuesRationale({ spec, app, releaseName, destination, optimize, outputHost, splunkHecToken, splunk: opts.splunk, extraFiles: extraFiles.length > 0, steps, beside }),
    files: allFiles,
    commands: [],
  });

  const extraInstallCmds = spec.extraInstallCommands
    ? spec.extraInstallCommands({ releaseName, namespace })
    : [];
  const extraHelmFlags = spec.extraHelmFlags
    ? spec.extraHelmFlags({ releaseName, namespace })
    : [];
  const helmFlagSuffix = extraHelmFlags.length > 0
    ? ' \\\n  ' + extraHelmFlags.join(' \\\n  ')
    : '';
  // The receiver path upgrades the user's existing helm release with
  // `--reuse-values` so their chart values stay intact under the overlay.
  // The reporter path (or receiver fallback when no existing release was
  // detected) deploys a fresh release.
  if (installMode === 'upgrade-existing') {
    steps.push({
      title: `Upgrade the ${spec.label} release`,
      rationale: `${opts.changesReceiver ? 'Changes the Receiver settings in' : spec.hasTenxSidecar ? 'Adds the Receiver to' : 'Runs the Receiver in'} the pods of the existing release \`${releaseName}\` in \`${namespace}\`${extraHelmFlags.length > 0 ? ' through the kustomize post-renderer' : ''}. The release keeps its chart version and its other values.`,
      commands: [
        ...extraInstallCmds,
        ...upgradeCommands({ spec, releaseName, namespace, values: valuesPlanFile.contents }),
        `helm upgrade ${releaseName} ${spec.chartRef} \\\n  -n ${namespace} \\\n  --version "$(cat ${chartVersionFile(releaseName)})" \\\n  --reuse-values \\\n  -f ${valuesFile}${helmFlagSuffix}`,
      ],
    });
  } else {
    const ci = opts.splunk?.compactIndex ?? COMPACT_INDEX_PLACEHOLDER;
    const splunkHecTest = app === 'receiver' && destination === 'splunk' && optimize && (spec.label === 'Fluent Bit' || spec.label === 'Fluentd');
    steps.push({
      title: app === 'reporter' ? 'Install the Log10x Reporter' : `Install ${podsOf === 'Collector' ? 'the Collector' : podsOf} with the Receiver`,
      rationale: beside
        ? `Installs the \`${spec.chartRef}\` chart as release \`${releaseName}\` beside \`${beside.existing.name}\`, which keeps running as it does today.` +
          (extraHelmFlags.length > 0 ? ' The kustomize post-renderer adds the Receiver.' : '') +
          (destination === 'mock'
            ? ` From here until the second release is removed, both releases read the container logs of \`${beside.logsNamespace}\`.`
            : ` From here until the second release is removed, the container logs of \`${beside.logsNamespace}\` are sent twice, once by each release.`) +
          (splunkHecTest
            ? ` A search of \`${ci}\` without \`tx\` shows the compact events, and through \`tx\` the original ones.`
            : '')
        : splunkHecTest
        ? `Installs ${spec.label} as a DaemonSet that reads every node's container logs and sends them to Splunk as compact events. ` +
          `The events go to \`${ci}\` and their templates to \`tenx_dml\`, which Splunk counts against the license while the test runs; ` +
          `a search of \`${ci}\` without \`tx\` shows the compact events, and through \`tx\` the original ones.`
        : app === 'reporter'
          ? `Installs the \`${spec.chartRef}\` chart as release \`${releaseName}\`, which runs the Reporter on each node.`
          : `Installs the \`${spec.chartRef}\` chart as release \`${releaseName}\`, with the Receiver in each ${podsOf} pod.` +
            (extraHelmFlags.length > 0 ? ' The kustomize post-renderer adds the Receiver.' : ''),
      commands: [
        ...extraInstallCmds,
        `helm upgrade --install ${releaseName} ${beside ? `${spec.chartRef.split('/').pop()} \\\n  --repo ${spec.helmRepo}` : spec.chartRef} \\\n  -n ${namespace} --create-namespace \\\n  -f ${valuesFile}${helmFlagSuffix}`,
      ],
    });
  }

  steps.push({
    title: `Wait for the ${podsOf} pods to be Ready`,
    rationale: 'The checks after the install read from running pods.',
    commands: [
      '# The release runs a DaemonSet, a Deployment or a StatefulSet. The commands for the other two find nothing, which is expected.',
      `kubectl -n ${namespace} rollout status daemonset -l ${spec.selectorLabel(releaseName)} --timeout=5m || true`,
      `kubectl -n ${namespace} rollout status deployment -l ${spec.selectorLabel(releaseName)} --timeout=5m || true`,
      `kubectl -n ${namespace} rollout status statefulset -l ${spec.selectorLabel(releaseName)} --timeout=10m || true`,
    ],
    expectDurationSec: 600,
  });

  if (spec.postInstallSteps) {
    steps.push(...spec.postInstallSteps({ cribl: opts.cribl, releaseName, namespace }));
  }

  return steps;
}

/** Where the upgrade step records the release's revision for the teardown. */
function revisionFile(releaseName: string): string {
  return `${releaseName}-revision-before-receiver`;
}

/** Where the upgrade step records the chart version the release runs. */
function chartVersionFile(releaseName: string): string {
  return `${releaseName}-chart-version-before-receiver`;
}

/** Where the upgrade step saves the release's own values for the reader. */
function savedValuesFile(releaseName: string): string {
  return `${releaseName}-values-before-receiver.yaml`;
}

/** The lists of pod settings in the plan's values. Helm replaces a list whole. */
function replacedLists(values: string): string[] {
  const list = /^(  )?(extra(?:Containers|Volumes|VolumeMounts|Envs?)|env|volumes|volumeMounts|secretMounts):/;
  let parent = '';
  const found: string[] = [];
  for (const line of values.split('\n')) {
    if (/^\w/.test(line)) parent = line.split(':')[0];
    const m = list.exec(line);
    if (m && (!m[1] || parent === 'daemonset')) found.push(m[1] ? `${parent}.${m[2]}` : m[2]);
  }
  return found;
}

/** Terminal comment lines of at most 80 characters. */
function comment(text: string): string {
  const lines = ['#'];
  for (const word of text.split(' ')) {
    if (lines[lines.length - 1].length + 1 + word.length > 80) lines.push('#');
    lines[lines.length - 1] += ` ${word}`;
  }
  return lines.join('\n');
}

/** What the reader runs, and reads, before the upgrade of an existing release. */
function upgradeCommands(o: { spec: ForwarderSpec; releaseName: string; namespace: string; values: string }): string[] {
  const { spec, releaseName, namespace } = o;
  const lists = replacedLists(o.values).filter((l) => !spec.upgrade.replaces.includes(l));
  const saved = savedValuesFile(releaseName);
  const version = chartVersionFile(releaseName);
  const revision = revisionFile(releaseName);
  const needs = spec.upgrade.needs?.find((n) => o.values.includes(n.setting));
  return [
    [
      comment(`The upgrade replaces ${spec.upgrade.replaces}. ${spec.upgrade.effect}`),
      ...(lists.length > 0 ? [comment(`It also replaces these lists of the release's values: ${lists.join(', ')}.`)] : []),
      comment('The release keeps its other values. A rollback undoes all of these changes.'),
      comment('This saves the values the release has now, to compare with the new ones.'),
      `[ -s ${saved} ] || (umask 077; helm -n ${namespace} get values ${releaseName} -o yaml > ${saved})`,
    ].join('\n'),
    `# The revision a rollback returns the release to.\n[ -s ${revision} ] || helm -n ${namespace} status ${releaseName} | awk '/^REVISION:/ {print $2}' > ${revision}`,
    [
      comment('The chart version the release runs, so the upgrade changes only values.'),
      ...(needs
        ? [comment(`${needs.text} For an older release, leave out --version below: the chart and its image then move to the latest version.`)]
        : []),
      comment('Continue once this prints the version.'),
      `[ -s ${version} ] || helm -n ${namespace} list --filter '^${releaseName}$' -o yaml | sed -n 's/^ *chart: ${spec.chartRef.split('/').pop()}-//p' > ${version}; cat ${version}`,
    ].join('\n'),
  ];
}

function rollbackCommand(releaseName: string, namespace: string): string {
  return `# If the file is missing, take the revision from: helm -n ${namespace} history ${releaseName}\nhelm -n ${namespace} rollback ${releaseName} "$(cat ${revisionFile(releaseName)})" --wait --timeout 10m && rm -f ${revisionFile(releaseName)} ${chartVersionFile(releaseName)} ${savedValuesFile(releaseName)}`;
}

/** True when the host is a placeholder under example.com that the reader replaces. */
function isExampleHost(host: string | undefined): boolean {
  return host === undefined || /(^|\.)example\.com$/.test(host);
}

/** What a reader sees where the returned events go. */
function destinationLabel(destination: OutputDestination): string {
  switch (destination) {
    case 'mock':
      return 'a test output (`mock`)';
    case 'elasticsearch':
      return 'Elasticsearch';
    case 'splunk':
      return 'Splunk over HEC';
    case 'datadog':
      return 'Datadog';
    case 'cloudwatch':
      return 'CloudWatch Logs';
  }
}

/** The values step's rationale: what the values do, and what the reader fills in. */
function valuesRationale(o: {
  spec: ForwarderSpec;
  app: AdvisorApp;
  releaseName: string;
  destination: OutputDestination;
  optimize?: boolean;
  outputHost?: string;
  splunkHecToken?: string;
  splunk?: SplunkHecOptions;
  extraFiles: boolean;
  steps: PlanStep[];
  beside?: BesideRelease;
}): string {
  if (o.app === 'reporter') {
    return `The values name the Reporter runtime \`${o.releaseName}\` and set its license and metrics outputs.`;
  }
  const label = o.spec.podsOf ?? o.spec.label;
  const dest = destinationLabel(o.destination);
  if (/^Cribl/.test(label)) {
    return `The values add the Receiver to each ${label} pod.`;
  }
  const parts: string[] = [];
  if (o.extraFiles) {
    parts.push(`The values pass every event through the Receiver, which the kustomize files add to each ${label} pod, and send the events it returns to ${dest}.`);
  } else if (o.spec.hasTenxSidecar) {
    parts.push(`The values add the Receiver to each ${label} pod, pass every event through it, and send the events it returns to ${dest}.`);
  } else {
    parts.push(`The values run the Receiver in each ${label} pod, pass every event through it, and send the events it returns to ${dest}.`);
  }
  const creates = (secret: string): boolean => o.steps.some((s) => s.commands.some((c) => c.includes(`create secret generic ${secret} `)));
  for (const [name, text] of [
    [ELASTICSEARCH_SECRET, 'The login and the certificate authority come from'],
    [DATADOG_SECRET, 'The API key comes from'],
    [CLOUDWATCH_SECRET, 'The access key, if the pods have no IAM role, comes from'],
  ]) {
    if (creates(name)) parts.push(`${text} the Secret \`${name}\`.`);
  }
  if (o.destination === 'splunk' && o.optimize) {
    if (label === 'Collector') {
      parts.push(
        `Template records go to \`tenx_dml\` and compact events to \`${o.splunk?.compactIndex ?? COMPACT_INDEX_PLACEHOLDER}\`` +
          (creates(HEC_TOKEN_SECRET) ? `, with the HEC token from the Secret \`${HEC_TOKEN_SECRET}\`.` : '.')
      );
    } else {
      const newToken = o.steps.some((s) => s.title === 'Prepare Splunk');
      const fills: string[] = [];
      const cloud = isSplunkCloud(o.splunk);
      if (!cloud && isExampleHost(o.outputHost)) fills.push(`\`${o.outputHost ?? 'splunk-hec.example.com'}\` with the HEC host`);
      if (isHecTokenPlaceholder(o.splunkHecToken)) fills.push(`\`${hecTokenInValues(o.splunkHecToken)}\` with the ${newToken ? 'HEC token created in Splunk Web' : 'HEC token'}`);
      const tls = label === 'Fluentd' ? '`tls_verify_mode none`' : '`TLS.Verify Off`';
      if (cloud) {
        parts.push(
          `${fills.length > 0 ? `In both Splunk outputs, replace ${fills.join(' and ')}. ` : ''}` +
            (hecUnverified(o.splunk)
              ? splunkHecCertificateWarning(label === 'Fluentd' ? 'fluentd' : 'fluentbit')
              : trialCertificate(`Both Splunk outputs of ${label} verify`))
        );
      } else parts.push(`In both Splunk outputs, ${fills.length > 0 ? `replace ${fills.join(' and ')}, and ` : ''}for a lab HEC with Splunk's self-signed certificate set ${tls}; production keeps verification on.`);
    }
  }
  if (o.beside) parts.push(`The pods read the container logs of the namespace \`${o.beside.logsNamespace}\` and of no other.`);
  return parts.join(' ');
}

/** What the install steps create outside the Helm release, read from their commands. */
function createdOutsideRelease(install: PlanStep[]): {
  policy: boolean;
  secrets: string[];
  helmRepoAlias?: string;
  namespace: boolean;
  splunk: boolean;
} {
  const commands = install.flatMap((st) => st.commands);
  const secrets = [...new Set(commands.flatMap((c) => [...c.matchAll(/kubectl create secret generic (\S+)/g)].map((m) => m[1])))];
  const repo = commands.map((c) => /^helm repo add (\S+)/.exec(c)?.[1]).find((a) => a !== undefined);
  return {
    policy: install.some((st) => st.title === RECEIVER_POLICY_STEP_TITLE),
    secrets,
    helmRepoAlias: repo,
    namespace: commands.some((c) => c.startsWith('kubectl create namespace ')),
    splunk: install.some((st) => st.title === 'Prepare Splunk'),
  };
}

/** Whether the cluster had the namespace, or undefined where the snapshot lists no namespace at all. */
function namespaceBefore(snapshot: DiscoverySnapshot, namespace: string): boolean | undefined {
  const { available, namespaces, helmReleases, forwarders } = snapshot.kubectl;
  if (namespaces.includes(namespace) || [...helmReleases, ...forwarders].some((o) => o.namespace === namespace)) return true;
  return available && namespaces.length > 0 ? false : undefined;
}

function buildTeardownSteps(
  releaseName: string,
  namespace: string,
  selectorLabel: string,
  opts: {
    app: AdvisorApp;
    podsOf: string;
    upgradedExisting: boolean;
    /** The release ran the Receiver before this plan. */
    changesReceiver: boolean;
    created: ReturnType<typeof createdOutsideRelease>;
    /** Whether the cluster had the namespace, or undefined where the snapshot lists none. */
    namespaceBefore?: boolean;
    compactIndex?: string;
    /** Splunk Cloud: whether the plan had the reader create the token, and the compact index of a Cribl plan. */
    splunkCloud?: { ownToken: boolean; compactIndex?: string };
    beside?: BesideRelease;
    /** What stays at the destination, as a sentence after the uninstall's. */
    leftover?: string;
  }
): PlanStep[] {
  const { created } = opts;
  if (opts.changesReceiver) {
    // The settings the rollback restores still use the policy and the Secrets.
    return [
      {
        title: 'Roll back the Helm release',
        rationale:
          `Returns \`${releaseName}\` to the revision the upgrade step recorded, with the Receiver settings it had then. ` +
          'The policy ConfigMap and the Secrets stay, because that revision may use them.',
        commands: [rollbackCommand(releaseName, namespace)],
      },
      {
        title: 'Verify the rollback',
        rationale: `Confirms that release \`${releaseName}\` is back on the settings it had before the upgrade. The last revision reads \`deployed\` and \`Rollback to\` the recorded revision.`,
        commands: [`helm -n ${namespace} history ${releaseName} --max 1`],
      },
    ];
  }
  const uninstall =
    opts.app === 'reporter'
      ? `Removes the release \`${releaseName}\`: the Reporter pods and the ServiceAccount and ConfigMaps the chart created.`
      : `Removes the release \`${releaseName}\`: the ${opts.podsOf} pods with the Receiver in them, and the ServiceAccount and ConfigMaps the chart created.`;
  // The volume claims of an upgraded release are the reader's own.
  const deletes = opts.upgradedExisting ? [] : [`kubectl -n ${namespace} delete pvc -l ${selectorLabel} --ignore-not-found`];
  const named: string[] = [];
  if (created.policy) {
    deletes.push(`kubectl -n ${namespace} delete configmap ${POLICY_CONFIGMAP_NAME} --ignore-not-found`);
    deletes.push(`kubectl -n ${namespace} delete role,rolebinding log10x-policy-reader --ignore-not-found`);
    named.push(`configmap/${POLICY_CONFIGMAP_NAME}`, 'role/log10x-policy-reader', 'rolebinding/log10x-policy-reader');
  }
  if (created.secrets.length > 0) {
    deletes.push(`kubectl -n ${namespace} delete secret ${created.secrets.join(' ')} --ignore-not-found`);
    named.push(...created.secrets.map((n) => `secret/${n}`));
  }
  const deletesNamespace = created.namespace && opts.namespaceBefore === false;
  if (deletesNamespace) deletes.push(`# Deletes the namespace with everything in it.\nkubectl delete namespace ${namespace} --ignore-not-found`);
  const namespaceStays = !created.namespace || deletesNamespace
    ? ''
    : opts.namespaceBefore
      ? ` The namespace \`${namespace}\` was there when the cluster was read, so it stays.`
      : ` The namespace \`${namespace}\` stays: where the install created it and nothing else uses it, \`kubectl delete namespace ${namespace}\` removes it.`;
  if (created.helmRepoAlias) deletes.push(`helm repo remove ${created.helmRepoAlias}`);
  const madeHere = [
    created.policy ? 'the policy ConfigMap with its Role and RoleBinding' : '',
    created.secrets.length > 0 ? `the Secret${created.secrets.length > 1 ? 's' : ''} ${created.secrets.map((n) => `\`${n}\``).join(' and ')}` : '',
    created.helmRepoAlias ? `the Helm repo \`${created.helmRepoAlias}\`` : '',
    deletesNamespace ? `the namespace \`${namespace}\`, which the install created` : '',
  ].filter((x) => x !== '');
  const verify = opts.upgradedExisting
    ? [`kubectl -n ${namespace} get pod -l ${selectorLabel} -o jsonpath='{.items[*].spec.containers[*].image}' | tr ' ' '\\n' | grep 'log10x/' || true`]
    : [`kubectl -n ${namespace} get all,configmap,secret,pvc -l ${selectorLabel}`];
  if (named.length > 0) verify.push(`kubectl -n ${namespace} get ${named.join(' ')} --ignore-not-found`);
  if (deletesNamespace) verify.push(`kubectl get namespace ${namespace} --ignore-not-found`);
  if (created.helmRepoAlias) verify.push(`helm repo list 2>/dev/null | awk '$1 == "${created.helmRepoAlias}"'`);
  const list = madeHere.length > 1 ? `${madeHere.slice(0, -1).join(', ')} and ${madeHere[madeHere.length - 1]}` : madeHere[0];
  const steps: PlanStep[] = [
    opts.upgradedExisting
      ? {
          title: 'Roll back the Helm release',
          rationale:
            `Returns \`${releaseName}\` to the revision the upgrade step recorded: the chart version and values it had before the upgrade, with no Receiver. ` +
            'Changes made to the release after the upgrade are reverted too.',
          commands: [
            rollbackCommand(releaseName, namespace),
          ],
        }
      : {
          title: 'Uninstall the Helm release',
          rationale: opts.beside ? `${uninstall} \`${opts.beside.existing.name}\` keeps running.${opts.leftover ?? ''}` : uninstall,
          commands: [
            `helm -n ${namespace} uninstall ${releaseName}`,
            `# Waits until the pods are gone.\nkubectl -n ${namespace} wait --for=delete pod -l ${selectorLabel} --timeout=180s`,
          ],
        },
  ];
  if (deletes.length > 0) {
    steps.push({
      title: 'Delete the cluster objects of the install',
      rationale: opts.upgradedExisting
        ? `The rollback leaves the objects the install created outside the release. The commands delete ${list}.`
        : madeHere.length > 0
          ? `Helm leaves the release's volume claims and what the install created outside the release. The commands delete the claims, ${list}.`
          : "Helm leaves the release's volume claims after the uninstall, so the command deletes them.",
      commands: deletes,
    });
  }
  steps.push({
    title: opts.upgradedExisting ? 'Verify the Receiver is gone' : 'Verify the release and its objects are gone',
    rationale: opts.upgradedExisting
      ? `Each command prints nothing once the ${opts.podsOf} pods run without the Receiver and what the install created is deleted.`
      : 'Each command prints nothing, or `No resources found`, once nothing remains.' + namespaceStays,
    commands: verify,
  });
  if (opts.beside) steps.push(compareExistingStep(opts.beside));
  if (created.splunk) steps.push(splunkTeardownStep(opts.splunkCloud?.compactIndex ?? opts.compactIndex, opts.splunkCloud));
  return steps;
}
