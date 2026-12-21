/**
 * Compiler app runner, runs `tenx @apps/compiler` (COMPILER flavor only) to
 * scan a local source folder and emit a symbol library (`.10x.json` units +
 * a linked `.10x.tar`). Docker-first (the compiler image log10x/compiler-10x),
 * with a local COMPILER-flavor `tenx` binary as an opt-in fallback.
 *
 * Flavor vocabulary: three flavors ship, on two axes, what the build can DO
 * (compile+run vs run only) and how it is BUILT (JVM vs native image):
 *
 *                 | JVM           | native
 *   compile + run | compiler      | none (compiling needs dynamic class loading)
 *   run only      | runtime-jvm   | runtime
 *
 * Exactly one of them carries the `generate` pipeline unit: `compiler`. Both
 * runtime flavors are refused here, `runtime-jvm` included, it runs on a JVM,
 * but it is packaged from the same runtime pipeline factory as the native
 * binary, so being a JVM build buys it no `generate`. Engines built before the
 * rename report the compiler as `cloud` and the runtime as `edge`/`native`, and
 * installed binaries keep printing the old tokens until their owner upgrades,
 * so every spelling is read here permanently, not as a transition shim.
 * See `COMPILER_FLAVORS` / `RUNTIME_FLAVORS`.
 *
 * Why a dedicated runner (not dev-cli's runners): the streaming apps
 * (@apps/mcp / @apps/mcp-file) are stdin-in / templates-out over a
 * `/mcp/{config,input,output}` contract. The compiler is shaped
 * differently, it scans SOURCE folders and writes SYMBOL libraries to
 * disk, configured by the bundled `@apps/compiler` config. dev-cli's
 * mode/install/binary resolution is reused so that logic stays
 * single-sourced, but the compile invocation, mounts, and output handling
 * live here.
 * Extensibility:
 *   The `CompileConfig` descriptor + the two per-mode appliers
 *   (`runDockerCompile` / `runLocalCompile`) are the seam for source axes.
 *   Each axis, GitHub pull (implemented), Helm / Docker-image pull, GitHub
 *   PUSH, scan/link tuning, adds an optional field on `CompileConfig` plus
 *   a small renderer that emits one of four injection primitives:
 *     1. env vars            (e.g. TENX_OUTPUT_SYMBOL_*, GH_TOKEN),
 *     2. file replacements   (shadow configs: the inputPaths overlay local-
 *                             side, the pull/<source>/config.yaml overlays),
 *     3. @overlay launch args(the engine's native config layering),
 *     4. mounts              (docker only).
 *   Mode selection, the compiler-flavor gate, process exec, and output
 *   scanning are written once and don't change as axes are added.
 *
 * GitHub pull: the engine's github scanner uses the GitHub REST API (no git
 * binary involved), configured by `pull/github/config.yaml`. That file is
 * replaced wholesale: bind-mounted over in docker mode, shadowed via
 * TENX_INCLUDE_PATHS in local mode, listing the requested repos/branch/
 * folders. The token stays an `$=TenXEnv.get("GH_TOKEN")` reference in the
 * rendered YAML (never written to disk); the value travels as process env.
 * The engine hard-refuses an empty token ("empty GitHub API token"), even
 * for public repos, so callers must gate on a token being present.
 *
 * Docker-image pull: the engine materializes an image's filesystem by
 * shelling out to `docker manifest inspect` → `docker create` → `docker
 * export` (no `docker pull`, no registry HTTP client), configured by
 * `pull/docker/config.yaml`, replaced the same way as github. The
 * compiler-10x image bundles podman symlinked as /usr/local/bin/docker, so
 * the pull is DAEMONLESS, no host docker socket, but podman needs
 * CAP_SYS_ADMIN (user-namespace clone) + vfs storage, so docker mode adds
 * `--cap-add SYS_ADMIN -e STORAGE_DRIVER=vfs` ONLY when a dockerImage input
 * is present; the other sources stay unprivileged. Registry creds are
 * optional (public images pull anonymously); when given they travel as
 * DOCKER_USERNAME / DOCKER_TOKEN process env, same pattern as GH_TOKEN.
 * Local mode renders the overlay without a `command` override (the engine's
 * platform default applies) and needs a docker/podman CLI on the host.
 *
 * The compiler-flavor gate: the compiler app is absent from BOTH runtime
 * flavors, its scanners (ANTLR, bytecode, archive, executable) and
 * the link stage need the full JRE-packaged compiler distribution. Docker
 * mode uses the compiler image by contract; local mode probes the binary's
 * version banner (`10x engine v…, flavor: 'compiler'`, or `'cloud'` on an
 * engine built before the rename) and refuses anything else — including a
 * banner it cannot read at all, which is not evidence of the compiler
 * flavor. See `assertCompilerFlavor`.
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveTenxMode,
  resolveInstallPaths,
  isBinaryOnPath,
  DevCliNotInstalledError,
  DockerNotAvailableError,
} from './dev-cli.js';
import { compilerInstallHintForPlatform, FLAVOR_SUMMARY } from './install-hints.js';
import { spawnToLog } from './compile-jobs.js';
import { PRIVATE_FILE_MODE } from './private-dir.js';
import { assertNotRuntimeImage } from './runtime-image.js';

// ── Config descriptor (the extension seam) ─────────────────────────────────

/** A local source folder on disk to scan. */
export interface CompileLocalInput {
  kind: 'local';
  /** Absolute host path to the folder of source code / binaries. */
  path: string;
}

/** GitHub repositories to pull (REST API) and scan. */
export interface CompileGithubInput {
  kind: 'github';
  /** Repositories as `owner/repo` (e.g. `apache/commons-cli`). */
  repos: string[];
  /** Branch to pull for ALL repos; omit for each repo's default branch. */
  branch?: string;
  /** Folders within each repo to pull; omit for the entire repo. */
  folders?: string[];
}

/** Docker/OCI images to pull (daemonless via podman in-image) and scan. */
export interface CompileDockerImageInput {
  kind: 'dockerImage';
  /** Fully-qualified image refs (e.g. `docker.io/grafana/grafana:11.1.0`). */
  images: string[];
}

/** A `helm repo add` target, needed to resolve a bare `repo/chart` name. */
export interface HelmRepo {
  name: string;
  url: string;
}

/**
 * Helm charts to render (`helm template` + `helm show chart`) and scan. A
 * meta-source: the engine extracts the docker images and GitHub source repos
 * the chart references and (optionally) pulls THOSE too.
 */
export interface CompileHelmInput {
  kind: 'helm';
  /**
   * Chart refs. OCI (`oci://...`) and full URLs resolve standalone; a bare
   * `repo/chart` needs a matching entry in `repos`.
   */
  charts: string[];
  /** `helm repo add` targets, so bare `repo/chart` names resolve. */
  repos?: HelmRepo[];
  /** Pull + scan docker images the charts reference (needs CAP_SYS_ADMIN). */
  pullImages: boolean;
  /** Pull + scan GitHub source repos the charts reference (needs a token). */
  pullRepos: boolean;
}

/** Artifacts to pull from a remote Artifactory instance (REST API) and scan. */
export interface CompileArtifactoryInput {
  kind: 'artifactory';
  /** Artifactory base URL, e.g. `https://demo.jfrog.io/artifactory`. */
  instance: string;
  /** Target repository key, e.g. `libs-release-local`. */
  repo: string;
  /** Specific files within the repo to pull; omit to rely on folders. */
  files?: string[];
  /** Folder paths within the repo to pull; omit to rely on files. */
  folders?: string[];
  /** Pull folders recursively (sub-folders too). */
  recursive: boolean;
}

/**
 * Where the compiler reads sources from. Local folder, GitHub pull, docker-
 * image pull, Helm pull, and Artifactory pull are implemented; further kinds
 * slot in here as union members, the appliers branch on `kind` and emit the
 * matching pull-config overlay. gomod pull is deliberately NOT exposed: it
 * recurses the full transitive dependency graph and floods the library with
 * third-party symbols.
 */
export type CompileInput =
  | CompileLocalInput
  | CompileGithubInput
  | CompileDockerImageInput
  | CompileHelmInput
  | CompileArtifactoryInput;

export interface CompileConfig {
  /** Inputs to scan, any mix of local folders, GitHub pulls, and docker-image pulls. */
  inputs: CompileInput[];
  /** Output artifact locations (host paths). */
  output: {
    /** Folder for `.10x.json` symbol unit files (TENX_OUTPUT_SYMBOL_FOLDER). */
    folder: string;
    /** Path of the linked `.10x.tar` library (TENX_OUTPUT_SYMBOL_LIBRARY_FILE). */
    libraryFile: string;
    /** Compile runtimeName (TENX_RUNTIME_NAME); also the default tar stem. */
    runtimeName: string;
  };
  /**
   * Link the `.10x.json` symbol units ALREADY on disk under `output.folder` that
   * this run did not itself scan, the engine's `mergeExistingUnits` option. A
   * link-only run (no source `inputs`, output folder pointed at a pre-compiled
   * units tree) scans 0 files, so without this the merge sees an empty
   * scan-state and writes an EMPTY library. The bundled compiler config never
   * sets the option (it defaults `$?mergeExistingUnits=false`), so it is
   * passed as a literal CLI option arg, see `compileAppArgs`. Leave
   * normal source compile (only this run's freshly-scanned units are merged).
   */
  mergeExistingUnits?: boolean;
  /** TENX_LICENSE_KEY to pass through. Omit to use the image's built-in limited license. */
  license?: string;
  /**
   * Credentials the active pull sources need. Values travel as process env
   * (docker: bare `-e` pass-through; local: child env), never argv, never
   * disk. githubToken is REQUIRED when a github input is present (the engine
   * refuses an empty token, even for public repos).
   */
  credentials?: {
    /** GitHub access token, surfaced to the engine as GH_TOKEN. */
    githubToken?: string;
    /** Registry login for docker-image pull, surfaced as DOCKER_USERNAME. */
    dockerUsername?: string;
    /** Registry token/password for docker-image pull, surfaced as DOCKER_TOKEN. */
    dockerToken?: string;
    /** Artifactory API token, surfaced to the engine as ARTIFACTORY_TOKEN. */
    artifactoryToken?: string;
  };
  /** Hard cap on compile wall time in ms. */
  timeoutMs: number;
  /**
   * The engine's whole-scan cap (`scanOperationTimeout`, bundled default 10m)
   * in ms, passed on the command line so a long compile is not cut short
   * below `timeoutMs`. Omit to leave the engine default.
   */
  scanOperationTimeoutMs?: number;
}

export type CompileMode = 'docker' | 'local';

/**
 * Which compiler a run goes through, resolved BEFORE the output folder is
 * chosen so the folder key can include it. `key` is the identity string that
 * feeds `stableOutputKey`: the image ref in docker mode, the engine version
 * read off the local binary's banner in local mode.
 */
export interface CompilerIdentity {
  mode: CompileMode;
  /** Resolved image ref (docker mode). */
  image?: string;
  /** Binary path (local mode). */
  binary?: string;
  /** Engine version from the banner (local mode; null when unreadable). */
  version: string | null;
  /** The local flavor probe, already gated (local mode). */
  probe?: FlavorProbe;
  key: string;
}

export interface CompileRunResult {
  mode: CompileMode;
  /** Docker image used (docker mode only). */
  image?: string;
  /** Detected flavor token from the local binary banner (local mode only). */
  flavor?: string | null;
  /** True when the compiler flavor was positively confirmed before running. */
  flavorVerified: boolean;
  exitCode: number;
  timedOut: boolean;
  wallTimeMs: number;
  stdout: string;
  stderr: string;
  output: {
    folder: string;
    /** Symbol units with actual content (zero-byte units are excluded). */
    unitCount: number;
    /** Zero-byte units: every symbol filtered out, a duplicate skipped, or a dropped scan. */
    emptyUnitCount: number;
    libraries: Array<{ path: string; bytes: number }>;
  };
  runtimeName: string;
}

// ── Errors ─────────────────────────────────────────────────────────────────

/**
 * Thrown when a local `tenx` is present but is NOT the compiler flavor. The
 * message doubles as the agent-facing remediation (mirrors
 * DevCliNotInstalledError's self-describing-message convention).
 *
 * The refusal names WHICH wrong build the user has, because the three cases
 * need different things said to them:
 *   - the native runtime, no `generate`, and it is native, so it never could
 *   - `runtime-jvm`, a JVM build that still has no `generate`. This one
 *                           has to be said explicitly: a user who installed a
 *                           JVM package on Windows has every reason to assume
 *                           the JVM part is what mattered. It is not. The
 *                           capability split is baked into the artifact by the
 *                           pipeline factory it was packaged from.
 *   - `edge`, the pre-rename token, printed by both packagings.
 *
 * The macOS install command says `log10x-cloud` on purpose: the cask token is
 * the PACKAGE id, which is frozen (Homebrew and the engine's release job pin it
 * to the file name) and does not follow the flavor rename. The install-script
 * FLAG does follow it, so that one now reads `--flavor compiler`.
 */
export class NotCompilerFlavorError extends Error {
  readonly flavor: string;
  constructor(binary: string, flavor: string) {
    const token = flavor.toLowerCase();
    let which: string;
    if (JVM_RUNTIME_FLAVORS.has(token)) {
      which =
        `The local tenx at '${binary}' is the JVM runtime build (it reports flavor '${flavor}'), which cannot compile. ` +
        'Running on a JVM is not what makes a build a compiler: `runtime-jvm` is packaged from the same runtime pipeline factory as the native binary, so it carries no `generate` pipeline unit either. ' +
        'It exists because Windows has no native runtime binary, it is a delivery format for the runtime, not a compiler substitute.';
    } else if (NATIVE_RUNTIME_FLAVORS.has(token)) {
      which = `The local tenx at '${binary}' is the native runtime build (it reports flavor '${flavor}'), which carries no \`generate\` pipeline unit and cannot compile.`;
    } else if (RUNTIME_FLAVORS.has(token)) {
      which =
        `The local tenx at '${binary}' is a runtime build (it reports flavor '${flavor}', the pre-rename token printed by both the native binary and the JVM package), ` +
        'which carries no `generate` pipeline unit and cannot compile.';
    } else {
      which = `The local tenx at '${binary}' reports the '${flavor}' flavor, which is not a compiler build.`;
    }
    const compiler = compilerInstallHintForPlatform();
    super(
      [
        `${which} The Compiler app needs the compiler flavor (an engine built before the flavor rename reports it as 'cloud').`,
        '',
        'Three flavors ship. Only one of them compiles:',
        ...FLAVOR_SUMMARY,
        '',
        'Two ways forward:',
        '  1. Docker (recommended): set LOG10X_TENX_MODE=docker (or call this tool with mode="docker") to run the compiler image log10x/compiler-10x.',
        `  2. Install the compiler flavor locally (${process.platform}): ${compiler.command}, docs: ${compiler.docsUrl}`,
        '',
        'Note: with a local compiler install, local-folder compilation and GitHub pull (REST API + token) work out of the box; docker_images pull additionally needs a container engine (podman or docker) on the host, and helm_charts pull needs the helm CLI (plus a container engine if pulling the charts’ referenced images). The docker compiler-10x image (option 1) bundles all of these, podman included, daemonless.',
      ].join('\n'),
    );
    this.name = 'NotCompilerFlavorError';
    this.flavor = flavor;
  }
}

/**
 * Thrown when a local `tenx` is present but its flavor could NOT be determined.
 *
 * A flavor that cannot be read is not evidence of the right flavor, and the
 * runtime binary carries no `generate` pipeline-unit factory. Proceeding on an
 * unreadable banner buys a failure minutes later inside a detached job instead
 * of one here.
 */
export class FlavorUndetectedError extends Error {
  readonly outcome: 'unreadable' | 'unrunnable';
  readonly raw: string;
  constructor(binary: string, probe: { outcome: 'unreadable' | 'unrunnable'; raw: string }) {
    const why =
      probe.outcome === 'unrunnable'
        ? `neither \`${binary} --version\` nor \`${binary} --help\` could be executed (spawn failed, or the binary is not runnable on this machine)`
        : `\`${binary} --version\` and \`${binary} --help\` both ran, but neither printed the engine's \`flavor: '<name>'\` banner`;
    const sample = probe.raw.trim().split('\n').slice(0, 3).join(' | ').slice(0, 300);
    super(
      [
        `Cannot determine the flavor of the local tenx at '${binary}', and the Compiler app requires the compiler flavor (reported as 'compiler', or 'cloud' by an engine built before the flavor rename).`,
        `Reason: ${why}.`,
        ...(sample ? [`What it printed: ${sample}`] : []),
        '',
        'An unreadable flavor is not a compiler flavor. Neither runtime flavor has a `generate` pipeline-unit factory, not the native binary, and not the JVM-packaged `runtime-jvm`, so running the compile anyway fails minutes later inside a detached job with an unrelated-looking engine error.',
        '',
        'Three ways forward:',
        '  1. Docker (recommended): set LOG10X_TENX_MODE=docker (or call this tool with mode="docker") to run the compiler image log10x/compiler-10x.',
        '  2. Check LOG10X_TENX_PATH points at a working compiler install and that `tenx --version` prints a banner: https://doc.log10x.com/install/',
        `  3. If you are knowingly running a build whose banner this parser cannot read, set ${ALLOW_UNVERIFIED_FLAVOR_ENV}=1 to proceed unverified.`,
      ].join('\n'),
    );
    this.name = 'FlavorUndetectedError';
    this.outcome = probe.outcome;
    this.raw = probe.raw;
  }
}

/**
 * Thrown when a `helm repo add` pre-step fails (bad name/url, unreachable repo,
 * or it ran past the shared deadline). The message is agent-facing; `detail`
 * has URL userinfo redacted so an embedded `user:pass@` can't leak.
 */
export class HelmRepoAddError extends Error {
  constructor(repoName: string, detail: string) {
    super(`helm repo add for '${repoName}' failed: ${detail.replace(/(\/\/)[^/@\s]+@/g, '$1***@')}`);
    this.name = 'HelmRepoAddError';
  }
}

// ── Constants ──────────────────────────────────────────────────────────────

/**
 * The compiler image the docker path runs when nothing is set, pinned by tag
 * AND index digest (amd64 + arm64) so every run goes through the same
 * compiler. A mutable tag would let two runs of the same sources use two
 * different engines with no record of which; the digest closes that. The
 * image ref is also part of the output-folder key (`stableOutputKey`), so a
 * compiler change never reuses units an older compiler wrote.
 *
 * Bump with each engine release the MCP is validated against; read the new
 * index digest with `docker manifest inspect log10x/compiler-10x:<version>`
 * (or `docker buildx imagetools inspect`). `scanOperationTimeout` on the
 * command line needs 1.1.89 or newer, the first release where a later CLI
 * value overrides the app's own.
 *
 * `LOG10X_COMPILER_IMAGE=log10x/compiler-10x:latest` restores the moving tag.
 */
export const DEFAULT_IMAGE =
  'log10x/compiler-10x:1.1.136@sha256:ffcd9890935804b06fcb1791994dfbb32cdb270f3e35fc423ede78ced2097b1f';

/** First engine release where a CLI option given after `@apps/compiler` overrides the app's value. */
export const CLI_OVERRIDE_MIN_ENGINE = '1.1.89';

/**
 * Which image the docker compile path runs.
 *
 * Precedence: LOG10X_COMPILER_IMAGE → LOG10X_TENX_IMAGE → DEFAULT_IMAGE.
 * A runtime image here is refused. Docker mode deliberately skips the flavor
 * probe that local mode runs, and an unrefused runtime image fails ~4s into
 * the container with `could not find pipeline unit factory for:
 * discoverSources` and a Jackson mapping chain: exit code 1, zero units, no
 * library. The likely way to arrive there is setting the SHARED
 * LOG10X_TENX_IMAGE to a runtime image in order to change the run path,
 * which drags the compiler along with it; `LOG10X_RUNTIME_IMAGE` exists so
 * that is not necessary.
 */
export function resolveCompilerImage(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env.LOG10X_COMPILER_IMAGE || '').trim();
  if (explicit) {
    assertNotRuntimeImage(explicit, false);
    return explicit;
  }
  const shared = (env.LOG10X_TENX_IMAGE || '').trim();
  if (shared) {
    assertNotRuntimeImage(shared, true);
    return shared;
  }
  return DEFAULT_IMAGE;
}
/** The bundled @apps/compiler config's default inputPaths location inside the image. */
const CONTAINER_SOURCES_PATH = '/etc/tenx/config/data/compile/sources';
/** Where the host output folder is mounted inside the container. */
const CONTAINER_OUTPUT_PATH = '/work/symbols';
/** The baked github pull config the rendered overlay replaces (docker mode). */
const CONTAINER_GITHUB_PULL_CONFIG = '/etc/tenx/config/pipelines/compile/pull/github/config.yaml';
/** The github pull config's path relative to a TENX_INCLUDE_PATHS root (local mode). */
const GITHUB_PULL_CONFIG_REL = ['compile', 'pull', 'github', 'config.yaml'];
/** The baked docker pull config the rendered overlay replaces (docker mode). */
const CONTAINER_DOCKER_PULL_CONFIG = '/etc/tenx/config/pipelines/compile/pull/docker/config.yaml';
/** The docker pull config's path relative to a TENX_INCLUDE_PATHS root (local mode). */
const DOCKER_PULL_CONFIG_REL = ['compile', 'pull', 'docker', 'config.yaml'];
/** compiler-10x's podman, symlinked at the docker default path. */
const IN_IMAGE_DOCKER_COMMAND = '/usr/local/bin/docker';
/** The baked helm pull config the rendered overlay replaces (docker mode). */
const CONTAINER_HELM_PULL_CONFIG = '/etc/tenx/config/pipelines/compile/pull/helm/config.yaml';
/** The helm pull config's path relative to a TENX_INCLUDE_PATHS root (local mode). */
const HELM_PULL_CONFIG_REL = ['compile', 'pull', 'helm', 'config.yaml'];
/** The baked artifactory pull config the rendered overlay replaces (docker mode). */
const CONTAINER_ARTIFACTORY_PULL_CONFIG = '/etc/tenx/config/pipelines/compile/pull/artifactory/config.yaml';
/** The artifactory pull config's path relative to a TENX_INCLUDE_PATHS root (local mode). */
const ARTIFACTORY_PULL_CONFIG_REL = ['compile', 'pull', 'artifactory', 'config.yaml'];
/** Where the shared helm home is mounted (repositories.yaml + index cache). */
const CONTAINER_HELM_HOME = '/helm-home';

// ── Public entrypoint ──────────────────────────────────────────────────────

export async function runCompile(
  cfg: CompileConfig,
  opts: { modeOverride?: 'auto' | 'docker' | 'local' } = {},
): Promise<CompileRunResult> {
  const mode = await resolveMode(opts.modeOverride);
  await mkdir(cfg.output.folder, { recursive: true });
  return mode === 'docker' ? runDockerCompile(cfg) : runLocalCompile(cfg);
}

// ── Async spawn (log10x_compile) ──────────────────────────────────────────────

/** What `spawnCompileDetached` hands back for the job layer to persist. */
export interface CompileSpawnHandle {
  mode: CompileMode;
  /** Docker image (docker mode). */
  image?: string;
  /** Container name, the docker-mode liveness + exit-code + log key. */
  containerName?: string;
  /** Spawned client (docker) / engine (local) pid. */
  pid: number;
  /** Pull-config overlay dir written for this run (reaped on completion). */
  overlayDir?: string;
  /** Shared helm-home populated for this run (reaped on completion). */
  helmHomeDir?: string;
}

/**
 * Spawn a compile DETACHED and return immediately, the counterpart to
 * runCompile for the async `log10x_compile` / `compile_status` split. Unlike
 * runCompile it never awaits the engine; `compile_status` reads the outcome
 * later from the container/process + the streamed log. Overlays are written
 * under `workspaceDir` (a PERSISTED per-job dir, not a mkdtemp that gets
 * cleaned in a `finally`), so the bind-mounts outlive this call for the whole
 * run. The same precondition gates as runCompile apply (docker availability /
 * compiler-flavor) and throw the same errors before anything is spawned.
 */
export async function spawnCompileDetached(
  cfg: CompileConfig,
  spawnOpts: { workspaceDir: string; logPath: string; containerName: string },
  opts: { modeOverride?: 'auto' | 'docker' | 'local'; identity?: CompilerIdentity } = {},
): Promise<CompileSpawnHandle> {
  const mode = opts.identity?.mode ?? (await resolveMode(opts.modeOverride));
  await mkdir(cfg.output.folder, { recursive: true });
  return mode === 'docker'
    ? spawnDockerCompileDetached(cfg, spawnOpts)
    : spawnLocalCompileDetached(cfg, spawnOpts, opts.identity);
}

/**
 * Resolve the backend and the compiler behind it without spawning anything:
 * the image ref in docker mode, the gated flavor probe + banner version in
 * local mode. `auto` picks the backend here, once, and the spawn reuses the
 * result. Throws the same precondition errors the spawn would.
 */
export async function resolveCompilerIdentity(
  modeOverride?: 'auto' | 'docker' | 'local',
): Promise<CompilerIdentity> {
  const mode = await resolveMode(modeOverride);
  if (mode === 'docker') {
    const image = resolveCompilerImage();
    return { mode, image, version: imageTagVersion(image), key: `docker:${image}` };
  }
  const binary = process.env.LOG10X_TENX_PATH || 'tenx';
  if (!(await isBinaryOnPath(binary))) {
    throw new DevCliNotInstalledError();
  }
  const probe = await assertCompilerFlavor(binary);
  const version = parseEngineVersion(probe.raw);
  return { mode, binary, version, probe, key: `local:${version ?? 'unknown'}` };
}

async function spawnDockerCompileDetached(
  cfg: CompileConfig,
  spawnOpts: { workspaceDir: string; logPath: string; containerName: string },
): Promise<CompileSpawnHandle> {
  await probeDocker();
  const image = resolveCompilerImage();
  // The helm pre-steps share one absolute deadline so they can't run past the
  // caller's timeout; the long compile itself is unbounded here (compile_status
  // enforces the wall-cap and can reap a container that overruns).
  const deadline = Date.now() + cfg.timeoutMs;

  const overlayDir = join(spawnOpts.workspaceDir, 'overlays');
  let configMounts: Array<{ hostPath: string; containerPath: string }> = [];
  if (hasPullOverlay(cfg)) {
    await mkdir(overlayDir, { recursive: true });
    configMounts = await writeDockerPullOverlays(cfg, overlayDir);
  }
  const helmInput = cfg.inputs.find((i): i is CompileHelmInput => i.kind === 'helm');
  let helmHomeDir: string | undefined;
  if (helmInput?.repos && helmInput.repos.length > 0) {
    helmHomeDir = await prepHelmHome(image, helmInput.repos, linuxUserMapping(), deadline);
  }

  const args = buildDockerArgs(cfg, image, {
    linuxUser: linuxUserMapping(),
    configMounts,
    containerName: spawnOpts.containerName,
    helmHomeHostDir: helmHomeDir,
    keepContainer: true,
  });

  // Secrets ride the spawned client's env via the bare `-e VAR` pass-through in
  // buildDockerArgs, values never appear in argv.
  const pid = await spawnToLog('docker', args, {
    env: { ...process.env, ...credentialEnv(cfg) },
    logPath: spawnOpts.logPath,
  });

  return {
    mode: 'docker',
    image,
    containerName: spawnOpts.containerName,
    pid,
    overlayDir: hasPullOverlay(cfg) ? overlayDir : undefined,
    helmHomeDir,
  };
}

async function spawnLocalCompileDetached(
  cfg: CompileConfig,
  spawnOpts: { workspaceDir: string; logPath: string },
  identity?: CompilerIdentity,
): Promise<CompileSpawnHandle> {
  const binary = identity?.binary ?? (process.env.LOG10X_TENX_PATH || 'tenx');
  if (!(await isBinaryOnPath(binary))) {
    throw new DevCliNotInstalledError();
  }
  // Compiler-flavor gate — see assertCompilerFlavor. A wrong flavor and an
  // unreadable one are both refusals here; neither is evidence of a compiler
  // build. An identity resolved up front already passed it.
  const probe = identity?.probe ?? (await assertCompilerFlavor(binary));
  const version = identity?.version ?? parseEngineVersion(probe.raw);

  const overlayDir = join(spawnOpts.workspaceDir, 'overlays');
  await mkdir(overlayDir, { recursive: true });
  await writeLocalOverlays(cfg, overlayDir);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TENX_INCLUDE_PATHS: buildLocalIncludePaths(resolveInstallPaths(), overlayDir),
    ...compileEnvVars({
      outputFolder: cfg.output.folder,
      libraryFile: cfg.output.libraryFile,
      runtimeName: cfg.output.runtimeName,
    }),
    ...credentialEnv(cfg),
  };

  const pid = await spawnToLog(binary, compileAppArgs(cfg, version), {
    env,
    logPath: spawnOpts.logPath,
  });
  return { mode: 'local', pid, overlayDir };
}

/**
 * Mode resolution: an explicit tool arg wins; `auto`/unset defers to
 * dev-cli's `resolveTenxMode()` (which prefers docker and falls back to a
 * local binary). Keeping this here means the compiler honours the same
 * LOG10X_TENX_MODE contract as every other engine-running tool.
 */
async function resolveMode(modeOverride?: 'auto' | 'docker' | 'local'): Promise<CompileMode> {
  if (modeOverride === 'docker' || modeOverride === 'local') return modeOverride;
  return resolveTenxMode();
}

// ── Shared overlay writers (sync + async paths) ──────────────────────────────

/** True when any input needs a pull-config overlay (i.e. is not a local folder). */
function hasPullOverlay(cfg: CompileConfig): boolean {
  return cfg.inputs.some(
    (i) =>
      i.kind === 'github' ||
      i.kind === 'dockerImage' ||
      i.kind === 'helm' ||
      i.kind === 'artifactory',
  );
}

/**
 * Write the per-source pull-config overlays into `overlayDir` and return the
 * docker bind-mounts (host overlay → baked container config, read-only). Shared
 * by the synchronous runner (mkdtemp dir, cleaned in `finally`) and the async
 * spawn (persisted job dir, reaped on completion). Helm-home prep is NOT here,
 * it runs pre-step containers and is handled by the caller.
 */
async function writeDockerPullOverlays(
  cfg: CompileConfig,
  overlayDir: string,
): Promise<Array<{ hostPath: string; containerPath: string }>> {
  const mounts: Array<{ hostPath: string; containerPath: string }> = [];
  const github = cfg.inputs.find((i): i is CompileGithubInput => i.kind === 'github');
  if (github) {
    const hostPath = join(overlayDir, 'github-config.yaml');
    await writeFile(hostPath, renderGithubPullOverlay(github), { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
    mounts.push({ hostPath, containerPath: CONTAINER_GITHUB_PULL_CONFIG });
  }
  const dockerImage = cfg.inputs.find(
    (i): i is CompileDockerImageInput => i.kind === 'dockerImage',
  );
  if (dockerImage) {
    const hostPath = join(overlayDir, 'docker-config.yaml');
    await writeFile(
      hostPath,
      renderDockerPullOverlay(dockerImage, { command: IN_IMAGE_DOCKER_COMMAND }),
      { encoding: 'utf8', mode: PRIVATE_FILE_MODE },
    );
    mounts.push({ hostPath, containerPath: CONTAINER_DOCKER_PULL_CONFIG });
  }
  const helm = cfg.inputs.find((i): i is CompileHelmInput => i.kind === 'helm');
  if (helm) {
    const hostPath = join(overlayDir, 'helm-config.yaml');
    await writeFile(hostPath, renderHelmPullOverlay(helm), { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
    mounts.push({ hostPath, containerPath: CONTAINER_HELM_PULL_CONFIG });
  }
  const artifactory = cfg.inputs.find(
    (i): i is CompileArtifactoryInput => i.kind === 'artifactory',
  );
  if (artifactory) {
    const hostPath = join(overlayDir, 'artifactory-config.yaml');
    await writeFile(hostPath, renderArtifactoryPullOverlay(artifactory), { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
    mounts.push({ hostPath, containerPath: CONTAINER_ARTIFACTORY_PULL_CONFIG });
  }
  return mounts;
}

/**
 * Write the local-mode overlay tree into `overlayDir` (placed FIRST on
 * TENX_INCLUDE_PATHS by the caller so it shadows the install's copies): a
 * `compile/scanners/config.yaml` re-pointing inputPaths at the local sources
 * (only when local sources exist, a pull-only compile keeps the bundled
 * default), plus each active pull source's config under its include-relative
 * path. Shared by the synchronous local runner and the async local spawn.
 */
async function writeLocalOverlays(cfg: CompileConfig, overlayDir: string): Promise<void> {
  const sourcePaths = cfg.inputs
    .filter((i): i is CompileLocalInput => i.kind === 'local')
    .map((i) => i.path);
  if (sourcePaths.length > 0) {
    await mkdir(join(overlayDir, 'compile', 'scanners'), { recursive: true });
    await writeFile(
      join(overlayDir, 'compile', 'scanners', 'config.yaml'),
      renderScannersOverlay(sourcePaths),
      { encoding: 'utf8', mode: PRIVATE_FILE_MODE },
    );
  }

  const github = cfg.inputs.find((i): i is CompileGithubInput => i.kind === 'github');
  if (github) {
    await mkdir(join(overlayDir, ...GITHUB_PULL_CONFIG_REL.slice(0, -1)), { recursive: true });
    await writeFile(
      join(overlayDir, ...GITHUB_PULL_CONFIG_REL),
      renderGithubPullOverlay(github),
      { encoding: 'utf8', mode: PRIVATE_FILE_MODE },
    );
  }

  const dockerImage = cfg.inputs.find(
    (i): i is CompileDockerImageInput => i.kind === 'dockerImage',
  );
  if (dockerImage) {
    await mkdir(join(overlayDir, ...DOCKER_PULL_CONFIG_REL.slice(0, -1)), { recursive: true });
    // No `command` override locally, the engine's platform default docker path
    // applies; the host must have a docker/podman CLI with a working engine.
    await writeFile(
      join(overlayDir, ...DOCKER_PULL_CONFIG_REL),
      renderDockerPullOverlay(dockerImage, {}),
      { encoding: 'utf8', mode: PRIVATE_FILE_MODE },
    );
  }

  const helm = cfg.inputs.find((i): i is CompileHelmInput => i.kind === 'helm');
  if (helm) {
    await mkdir(join(overlayDir, ...HELM_PULL_CONFIG_REL.slice(0, -1)), { recursive: true });
    await writeFile(join(overlayDir, ...HELM_PULL_CONFIG_REL), renderHelmPullOverlay(helm), { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
  // Local mode uses the host's own helm config, `helm_repos` are NOT
  // auto-added here, so a bare `repo/chart` only resolves if the user has
  // already `helm repo add`-ed it (OCI / URL chart refs always resolve).
  }

  const artifactory = cfg.inputs.find(
    (i): i is CompileArtifactoryInput => i.kind === 'artifactory',
  );
  if (artifactory) {
    await mkdir(join(overlayDir, ...ARTIFACTORY_PULL_CONFIG_REL.slice(0, -1)), { recursive: true });
    await writeFile(
      join(overlayDir, ...ARTIFACTORY_PULL_CONFIG_REL),
      renderArtifactoryPullOverlay(artifactory),
      { encoding: 'utf8', mode: PRIVATE_FILE_MODE },
    );
  }
}

// ── Docker applier ─────────────────────────────────────────────────────────

async function runDockerCompile(cfg: CompileConfig): Promise<CompileRunResult> {
  await probeDocker();
  const image = resolveCompilerImage();
  // One absolute deadline shared by the helm pre-steps AND the compile run, so
  // the caller's timeout is a true total wall-cap (not per-container).
  const deadline = Date.now() + cfg.timeoutMs;

  // Pull-config overlays are written to a host temp dir and bind-mounted
  // OVER the corresponding baked config file (wholesale replacement, the
  // engine reads one config.yaml per pull source).
  const helmInput = cfg.inputs.find((i): i is CompileHelmInput => i.kind === 'helm');
  let configMounts: Array<{ hostPath: string; containerPath: string }> = [];
  let overlayDir: string | undefined;
  let helmHomeDir: string | undefined;
  try {
    if (hasPullOverlay(cfg)) {
      overlayDir = await mkdtemp(join(tmpdir(), 'log10x-mcp-compile-pull-'));
      configMounts = await writeDockerPullOverlays(cfg, overlayDir);
    }
    // A bare `repo/chart` only resolves if its repo is known to helm, and the
    // engine never runs `helm repo add`. Populate a shared helm-home
    // (repositories.yaml + cached index) in pre-step containers, then mount it
    // into the compile so the engine's `helm template` resolves it.
    if (helmInput?.repos && helmInput.repos.length > 0) {
      helmHomeDir = await prepHelmHome(image, helmInput.repos, linuxUserMapping(), deadline);
    }

    // Named so a timeout can reap the container: `docker run` does NOT
    // forward SIGKILL to the container, so killing the client on timeout
    // would otherwise leave the compile running, holding CAP_SYS_ADMIN and
    // the output mount, to completion.
    const containerName = `log10x-compile-${randomUUID()}`;
    const args = buildDockerArgs(cfg, image, {
      linuxUser: linuxUserMapping(),
      configMounts,
      containerName,
      helmHomeHostDir: helmHomeDir,
    });

    // Secrets ride the docker client's own env via bare `-e VAR` pass-through
    // (buildDockerArgs) so the values never appear in argv.
    const credEnv = credentialEnv(cfg);
    const env: NodeJS.ProcessEnv | undefined =
      Object.keys(credEnv).length > 0 ? { ...process.env, ...credEnv } : undefined;

    const t0 = Date.now();
    const r = await execCapture('docker', args, {
      env,
      timeoutMs: Math.max(1, deadline - Date.now()),
    });
    const wallTimeMs = Date.now() - t0;

    // The killed client doesn't stop the container; reap it (best-effort).
    // `--rm` then removes it once stopped.
    if (r.timedOut) {
      await execCapture('docker', ['kill', containerName], { timeoutMs: 15_000 }).catch(() => {});
    }

    const scanned = await scanSymbolOutputs(cfg.output.folder);
    return {
      mode: 'docker',
      image,
      // The compiler image is compiler-flavor by contract, so it does not pay
      // a second container start to probe it. A LOG10X_TENX_IMAGE override that
      // points somewhere else is the operator's responsibility; @apps/compiler
      // will fail loudly there.
      flavor: undefined,
      flavorVerified: false,
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      wallTimeMs,
      stdout: r.stdout,
      stderr: r.stderr,
      output: { folder: cfg.output.folder, ...scanned },
      runtimeName: cfg.output.runtimeName,
    };
  } finally {
    if (overlayDir) await rm(overlayDir, { recursive: true, force: true }).catch(() => {});
    if (helmHomeDir) await rm(helmHomeDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Populate a host helm-home (repositories.yaml + per-repo index cache) by
 * running `helm repo add` in one throwaway container per repo. Each invocation
 * passes the repo name/url as ARGV (no shell), so a hostile name/url can't
 * inject. The directory is mounted into the compile run so the engine's
 * `helm template <repo>/<chart>` resolves against it. Returns the host dir
 * (caller cleans it up); a failed/timed-out `repo add` throws HelmRepoAddError.
 *
 * `deadline` is the absolute end-time SHARED with the compile run, so N repo
 * adds + the compile together honour the caller's single timeout budget (each
 * step gets the remaining time). Each pre-step is named so a timed-out add can
 * be reaped, `docker run` doesn't forward the client SIGKILL to the container.
 */
async function prepHelmHome(
  image: string,
  repos: HelmRepo[],
  linuxUser: string | undefined,
  deadline: number,
): Promise<string> {
  const hostDir = await mkdtemp(join(tmpdir(), 'log10x-mcp-compile-helm-'));
  const helmEnv = [
    '-e',
    `HELM_REPOSITORY_CONFIG=${CONTAINER_HELM_HOME}/repositories.yaml`,
    '-e',
    `HELM_REPOSITORY_CACHE=${CONTAINER_HELM_HOME}/cache`,
  ];
  for (const repo of repos) {
    const containerName = `log10x-helmadd-${randomUUID()}`;
    const args = ['run', '--rm', '--name', containerName];
    if (linuxUser) args.push('--user', linuxUser);
    args.push(
      '-v',
      `${hostDir}:${CONTAINER_HELM_HOME}`,
      ...helmEnv,
      '--entrypoint',
      'helm',
      image,
      'repo',
      'add',
      repo.name,
      repo.url,
    );
    const r = await execCapture('docker', args, { timeoutMs: Math.max(1, deadline - Date.now()) });
    if (r.timedOut) {
      await execCapture('docker', ['kill', containerName], { timeoutMs: 15_000 }).catch(() => {});
      throw new HelmRepoAddError(repo.name, 'timed out (the chart repo may be unreachable)');
    }
    if (r.exitCode !== 0) {
      const tail = (r.stderr.trim() || r.stdout.trim()).split('\n').slice(-1)[0] ?? `exit ${r.exitCode}`;
      throw new HelmRepoAddError(repo.name, tail);
    }
  }
  return hostDir;
}

/**
 * True when the compile pulls a container image and therefore needs the
 * daemonless in-image podman: a direct dockerImage input, or a Helm chart
 * configured to pull its referenced images. Pure / testable.
 */
export function needsContainerEngine(cfg: CompileConfig): boolean {
  return cfg.inputs.some(
    (i) => i.kind === 'dockerImage' || (i.kind === 'helm' && i.pullImages),
  );
}

/**
 * Build the `docker run` argv. A local input is realized by bind-mounting
 * it at the image's DEFAULT sources path, so the bundled `inputPaths:
 * path("data/compile/sources")` picks it up with no CLI/overlay override,
 * sidestepping the `OverwrittenOptionException` that a CLI `inputPaths`
 * would trigger (the scan unit is `allowMultiple: false`). Pull sources are
 * realized as `configMounts`: rendered pull configs bind-mounted (read-only)
 * over their baked counterparts. Outputs are driven entirely by env vars the
 * bundled scan/link configs already read via `TenXEnv.get`, pointed at a
 * single mounted `/work/symbols`.
 *
 * Credential env vars (GH_TOKEN / DOCKER_USERNAME / DOCKER_TOKEN) and the
 * license are passed as BARE `-e VAR` (docker's env pass-through) so the
 * secrets ride the spawned client's environment, not the argv, argv is
 * visible in process listings.
 *
 * `needsContainerEngine` inputs (dockerImage, or Helm-with-images) add
 * `--cap-add SYS_ADMIN` + `STORAGE_DRIVER=vfs`: the in-image podman pulls
 * daemonlessly (no host socket) but needs the user-namespace clone
 * capability, and vfs avoids a /dev/fuse device requirement. Only those
 * inputs pay the privilege. `opts.helmHomeHostDir` mounts a pre-populated
 * helm home so the engine's `helm template <repo>/<chart>` resolves.
 *
 * Pure (no I/O) so it is unit-testable.
 */
export function buildDockerArgs(
  cfg: CompileConfig,
  image: string,
  opts: {
    linuxUser?: string;
    configMounts?: Array<{ hostPath: string; containerPath: string }>;
    containerName?: string;
    helmHomeHostDir?: string;
    keepContainer?: boolean;
  } = {},
): string[] {
  // Async (`log10x_compile`) keeps the container after exit so `compile_status`
  // can read a true exit code via `docker inspect`; the synchronous runner uses
  // `--rm` because it reads the exit code from the awaited client.
  const args = opts.keepContainer ? ['run'] : ['run', '--rm'];
  if (opts.containerName) args.push('--name', opts.containerName);
  if (opts.linuxUser) args.push('--user', opts.linuxUser);
  // Daemonless podman needs the cap for any image pull, a direct dockerImage
  // input OR a Helm chart that pulls its referenced images.
  if (needsContainerEngine(cfg)) {
    args.push('--cap-add', 'SYS_ADMIN', '-e', 'STORAGE_DRIVER=vfs');
  }

  for (const input of cfg.inputs) {
    if (input.kind === 'local') {
      args.push('-v', `${input.path}:${CONTAINER_SOURCES_PATH}:ro`);
    }
  }
  for (const m of opts.configMounts ?? []) {
    args.push('-v', `${m.hostPath}:${m.containerPath}:ro`);
  }
  // Shared helm-home (pre-populated repos) + the env pointing helm at it.
  if (opts.helmHomeHostDir) {
    args.push(
      '-v',
      `${opts.helmHomeHostDir}:${CONTAINER_HELM_HOME}`,
      '-e',
      `HELM_REPOSITORY_CONFIG=${CONTAINER_HELM_HOME}/repositories.yaml`,
      '-e',
      `HELM_REPOSITORY_CACHE=${CONTAINER_HELM_HOME}/cache`,
    );
  }
  args.push('-v', `${cfg.output.folder}:${CONTAINER_OUTPUT_PATH}`);

  // Non-secret output env carries values; secrets (license + creds) use a
  // bare `-e VAR` pass-through so their values never land in argv.
  const env = compileEnvVars({
    outputFolder: CONTAINER_OUTPUT_PATH,
    libraryFile: `${CONTAINER_OUTPUT_PATH}/${cfg.output.runtimeName}.10x.tar`,
    runtimeName: cfg.output.runtimeName,
  });
  for (const [k, v] of Object.entries(env)) args.push('-e', `${k}=${v}`);
  if (cfg.license) args.push('-e', 'TENX_LICENSE_KEY');
  if (cfg.credentials?.githubToken) args.push('-e', 'GH_TOKEN');
  if (cfg.credentials?.dockerUsername) args.push('-e', 'DOCKER_USERNAME');
  if (cfg.credentials?.dockerToken) args.push('-e', 'DOCKER_TOKEN');
  if (cfg.credentials?.artifactoryToken) args.push('-e', 'ARTIFACTORY_TOKEN');

  args.push(image, ...compileAppArgs(cfg));
  return args;
}

async function probeDocker(): Promise<void> {
  let r: ExecResult;
  try {
    r = await execCapture('docker', ['info'], { timeoutMs: 5_000 });
  } catch (e) {
    throw new DockerNotAvailableError((e as Error).message || String(e));
  }
  if (r.exitCode !== 0) {
    throw new DockerNotAvailableError(r.stderr.slice(0, 300) || 'docker info returned non-zero');
  }
}

/**
 * UID mapping for the bind-mounted output dir, Linux only. Without it the
 * container (UID 1000 / tenxuser) writes files the MCP process can't clean
 * up. Docker Desktop on Windows/macOS handles ownership via its own VFS,
 * and process.getuid doesn't exist on win32. Mirrors dev-cli's runViaDocker.
 */
function linuxUserMapping(): string | undefined {
  if (process.platform === 'linux' && typeof process.getuid === 'function') {
    return `${process.getuid()}:${(process.getgid as () => number)()}`;
  }
  return undefined;
}

// ── Local applier ──────────────────────────────────────────────────────────

async function runLocalCompile(cfg: CompileConfig): Promise<CompileRunResult> {
  const binary = process.env.LOG10X_TENX_PATH || 'tenx';
  if (!(await isBinaryOnPath(binary))) {
    throw new DevCliNotInstalledError();
  }

  // Compiler-flavor gate. A positively-detected non-compiler flavor is a hard
  // refusal, and so is a flavor that cannot be read at all — see
  // assertCompilerFlavor.
  const probe = await assertCompilerFlavor(binary);

  // Local mode can't bind-mount, so config injection rides a temp overlay
  // dir placed FIRST on TENX_INCLUDE_PATHS (first-match-wins shadowing, the
  // same trick dev-cli uses for run/template): a shadow of
  // `compile/scanners/config.yaml` overrides inputPaths for local sources
  // (written only when local sources exist, a pull-only compile keeps the
  // bundled default), and a shadow of `compile/pull/github/config.yaml`
  // configures the GitHub pull. Outputs ride the same TENX_OUTPUT_SYMBOL_*
  // env hooks the bundled config reads.
  const overlayDir = await mkdtemp(join(tmpdir(), 'log10x-mcp-compile-cfg-'));
  try {
    await writeLocalOverlays(cfg, overlayDir);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TENX_INCLUDE_PATHS: buildLocalIncludePaths(resolveInstallPaths(), overlayDir),
      ...compileEnvVars({
        outputFolder: cfg.output.folder,
        libraryFile: cfg.output.libraryFile,
        runtimeName: cfg.output.runtimeName,
      }),
    };
    if (cfg.license) env.TENX_LICENSE_KEY = cfg.license;
    if (cfg.credentials?.githubToken) env.GH_TOKEN = cfg.credentials.githubToken;
    if (cfg.credentials?.dockerUsername) env.DOCKER_USERNAME = cfg.credentials.dockerUsername;
    if (cfg.credentials?.dockerToken) env.DOCKER_TOKEN = cfg.credentials.dockerToken;
    if (cfg.credentials?.artifactoryToken) env.ARTIFACTORY_TOKEN = cfg.credentials.artifactoryToken;

    const t0 = Date.now();
    const r = await execCapture(binary, compileAppArgs(cfg, parseEngineVersion(probe.raw)), {
      env,
      timeoutMs: cfg.timeoutMs,
    });
    const wallTimeMs = Date.now() - t0;

    const scanned = await scanSymbolOutputs(cfg.output.folder);
    return {
      mode: 'local',
      flavor: probe.flavor,
      flavorVerified: isCompilerFlavor(probe.flavor),
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      wallTimeMs,
      stdout: r.stdout,
      stderr: r.stderr,
      output: { folder: cfg.output.folder, ...scanned },
      runtimeName: cfg.output.runtimeName,
    };
  } finally {
    await rm(overlayDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Render the shadow `compile/scanners/config.yaml`. Because the shadow
 * REPLACES the shipped file (first match on the include path wins), it must
 * re-declare `outputSymbolFolder` too, keeping the shipped env-hook
 * expression verbatim so TENX_OUTPUT_SYMBOL_FOLDER still drives the output.
 * Source paths are single-quoted so Windows backslashes stay literal and the
 * engine doesn't treat them as `$=` expressions.
 *
 * Pure (no I/O) so it is unit-testable.
 */
export function renderScannersOverlay(sourcePaths: string[]): string {
  const lines = ['tenx: compile', 'inputPaths:'];
  for (const p of sourcePaths) {
    lines.push(`  - '${p.replace(/'/g, "''")}'`);
  }
  lines.push(
    'outputSymbolFolder: $=TenXEnv.get("TENX_OUTPUT_SYMBOL_FOLDER", path("data/shared/symbols", "<tenx.io.tmpdir>"))',
    '',
  );
  return lines.join('\n');
}

/**
 * Render the github pull config that replaces the baked
 * `compile/pull/github/config.yaml` wholesale. The token field stays an
 * `$=TenXEnv.get("GH_TOKEN")` env reference, the secret value travels as
 * process env, never onto disk. Repos/branch/folders are single-quoted so
 * they can't be parsed as `$=` expressions.
 *
 * Pure (no I/O) so it is unit-testable.
 */
export function renderGithubPullOverlay(input: CompileGithubInput): string {
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const lines = [
    'tenx: compile',
    'githubPull:',
    '  - token: $=TenXEnv.get("GH_TOKEN")',
    '    repos:',
  ];
  for (const r of input.repos) lines.push(`      - ${q(r)}`);
  lines.push(`    branch: ${input.branch ? q(input.branch) : 'null'}`);
  if (input.folders && input.folders.length > 0) {
    lines.push('    folders:');
    for (const f of input.folders) lines.push(`      - ${q(f)}`);
  } else {
    lines.push('    folders: []');
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Render the docker pull config that replaces the baked
 * `compile/pull/docker/config.yaml` wholesale. Credentials stay
 * `$=TenXEnv.get(...)` env references, blank means "pre-authenticated /
 * anonymous" and the engine skips `docker login` (public images pull with no
 * creds). `githubRepoToken` rides GH_TOKEN too: when present, the engine
 * also pulls + scans the source repo named by the image's
 * `org.opencontainers.image.source` annotation; when blank it skips that,
 * silently. `remove` stays false, in docker mode the pulled image lives in
 * the throwaway container's vfs store, and local-mode users keep their cache.
 *
 * `opts.command` pins the docker CLI path (docker mode pins the in-image
 * podman symlink); omitted, the engine's platform default applies.
 *
 * Pure (no I/O) so it is unit-testable.
 */
export function renderDockerPullOverlay(
  input: CompileDockerImageInput,
  opts: { command?: string } = {},
): string {
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const lines = [
    'tenx: compile',
    'docker:',
    '  username: $=TenXEnv.get("DOCKER_USERNAME")',
    '  password: $=TenXEnv.get("DOCKER_TOKEN")',
  ];
  if (opts.command) lines.push(`  command: ${q(opts.command)}`);
  if (input.images.length === 0) {
    lines.push('  images: []');
  } else {
    lines.push('  images:');
    for (const img of input.images) lines.push(`    - ${q(img)}`);
  }
  lines.push('  remove: false', '  githubRepoToken: $=TenXEnv.get("GH_TOKEN")', '');
  return lines.join('\n');
}

/**
 * Render the helm pull config that replaces the baked
 * `compile/pull/helm/config.yaml` wholesale. The default `helmCommand`
 * (/usr/local/bin/helm) is already correct in compiler-10x, so the overlay
 * only carries chartNames + the pull toggles. `pull.dockerImages` and
 * `pull.github.repos` control whether the engine also pulls the images /
 * source repos a chart references; the GitHub token stays an env reference.
 *
 * Pure (no I/O) so it is unit-testable.
 */
export function renderHelmPullOverlay(input: CompileHelmInput): string {
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const lines = ['tenx: compile', 'helm:'];
  if (input.charts.length === 0) {
    lines.push('  chartNames: []');
  } else {
    lines.push('  chartNames:');
    for (const c of input.charts) lines.push(`    - ${q(c)}`);
  }
  lines.push(
    '  pull:',
    `    dockerImages: ${input.pullImages ? 'true' : 'false'}`,
    '    github:',
    `      repos: ${input.pullRepos ? 'true' : 'false'}`,
    '      token: $=TenXEnv.get("GH_TOKEN")',
    '',
  );
  return lines.join('\n');
}

/**
 * Render the artifactory pull config that replaces the baked
 * `compile/pull/artifactory/config.yaml` wholesale. The token stays an
 * `$=TenXEnv.get("ARTIFACTORY_TOKEN")` env reference, the secret value travels
 * as process env, never onto disk. instance/repo and the files/folders lists
 * are single-quoted so they can't be parsed as `$=` expressions. `files` and
 * `folders` are always emitted (as `[]` when absent) since the engine reads
 * both keys.
 *
 * Pure (no I/O) so it is unit-testable.
 */
export function renderArtifactoryPullOverlay(input: CompileArtifactoryInput): string {
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const lines = [
    'tenx: compile',
    'artifactory:',
    '  - token: $=TenXEnv.get("ARTIFACTORY_TOKEN")',
    `    instance: ${q(input.instance)}`,
    `    repo: ${q(input.repo)}`,
  ];
  if (input.files && input.files.length > 0) {
    lines.push('    files:');
    for (const f of input.files) lines.push(`      - ${q(f)}`);
  } else {
    lines.push('    files: []');
  }
  if (input.folders && input.folders.length > 0) {
    lines.push('    folders:');
    for (const d of input.folders) lines.push(`      - ${q(d)}`);
  } else {
    lines.push('    folders: []');
  }
  lines.push(`    recursive: ${input.recursive ? 'true' : 'false'}`, '');
  return lines.join('\n');
}

/**
 * Build TENX_INCLUDE_PATHS for local mode, overlay dir FIRST so its
 * `compile/scanners/config.yaml` shadows the install's copy. Mirrors the
 * include-path spelling in dev-cli's local runner. Separator is `;` on all
 * OSes (see the tenx install-layout reference).
 *
 * Pure (no I/O) so it is unit-testable.
 */
export function buildLocalIncludePaths(
  installPaths: { config: string; modules: string },
  overlayDir: string,
): string {
  const { config, modules } = installPaths;
  return [
    overlayDir,
    config,
    join(config, 'pipelines'),
    modules,
    join(modules, 'pipelines'),
    join(modules, 'apps'),
  ].join(';');
}

// ── Flavor detection ───────────────────────────────────────────────────────

/**
  * How the flavor probe ended. `unrunnable` and `unreadable` both mean the
  * flavor is unknown, but they need different remediation, so they stay distinct rather than
 * collapsing into one null.
 */
export type FlavorProbe =
  /** A flavor token was read off the banner. */
  | { outcome: 'parsed'; flavor: string; raw: string }
  /** Every probe invocation ran, none printed a `flavor: '<name>'` banner. */
  | { outcome: 'unreadable'; flavor: null; raw: string }
  /** No probe invocation could be executed at all (spawn error every time). */
  | { outcome: 'unrunnable'; flavor: null; raw: string };

/**
 * Probe the binary's version banner for its flavor token. The engine prints
 * `10x engine v<VERSION>, flavor: '<name>'` (PipelineLauncher.engineVersion),
 * where `<name>` is the pipeline factory's own name: `compiler` (`cloud` before
 * the rename) or `runtime` (`edge`/`native` before it). Try `--version` first
 * (the dedicated version provider), then `--help`, and read either stream.
 *
 * Reports WHY it came back empty. The old signature returned a bare
 * `flavor: null` for "banner in an unknown format", "binary segfaulted" and
 * "probe timed out" alike, and the caller could not tell them apart — which is
 * how a null came to mean "carry on".
 */
export async function detectFlavor(binary: string): Promise<FlavorProbe> {
  let anyRan = false;
  let lastOutput = '';

  for (const flag of ['--version', '--help']) {
    try {
      const r = await execCapture(binary, [flag], { timeoutMs: 10_000 });
      anyRan = true;
      const combined = [r.stdout, r.stderr].filter(Boolean).join('\n');
      if (combined.trim()) lastOutput = combined;
      const flavor = parseFlavor(r.stdout) ?? parseFlavor(r.stderr);
      if (flavor) return { outcome: 'parsed', flavor, raw: r.stdout || r.stderr };
    } catch {
    // spawn failed for this flag; try the next one
    }
  }

  return anyRan
    ? { outcome: 'unreadable', flavor: null, raw: lastOutput }
    : { outcome: 'unrunnable', flavor: null, raw: '' };
}

/** Env var that turns the undetected-flavor refusal back into a warning-free pass. */
export const ALLOW_UNVERIFIED_FLAVOR_ENV = 'LOG10X_ALLOW_UNVERIFIED_FLAVOR';

/**
 * Banner tokens that mean "this build carries the Compiler app".
 *
 * `compiler` is what CloudPipelineFactory.name() returns from the flavor rename
 * on. `cloud` is what every engine built before it returns, and what every
 * ALREADY-INSTALLED binary keeps returning until its owner upgrades. Both are
 * permanent readers here: an install that predates the rename is a working
 * compiler install, and refusing it would break the very users who have one.
 */
export const COMPILER_FLAVORS: ReadonlySet<string> = new Set(['compiler', 'cloud']);

/**
 * Banner tokens for the NATIVE runtime build (GraalVM image). `runtime` is the
 * current name, `native` is what older engines and older installers call it.
 */
export const NATIVE_RUNTIME_FLAVORS: ReadonlySet<string> = new Set(['runtime', 'native']);

/**
 * Banner tokens for the JVM-packaged runtime, same runtime capabilities as the
 * native binary, delivered as .deb/.rpm/.msi/.dmg. Not a separate build: those
 * artifacts ship in every release, and on Windows they are the ONLY runtime,
 * because no `tenx-*-windows-*-native` asset is produced.
 *
 * It is refused by the compile gate exactly like the native runtime. The JVM/
 * native axis is not the axis that decides who can compile: `runtime-jvm` is
 * packaged from the runtime pipeline factory, so it carries no `generate`
 * pipeline unit no matter what it runs on.
 */
export const JVM_RUNTIME_FLAVORS: ReadonlySet<string> = new Set(['runtime-jvm']);

/**
 * Every banner token that means "this build cannot compile". `edge` is the
 * pre-rename token and sits in neither sub-set on purpose: an engine that old
 * printed it from BOTH the native binary and the jpackage package, so the token
 * alone does not say which packaging is on the machine.
 *
 * Not consulted by the gate, which refuses everything outside COMPILER_FLAVORS
 * regardless. It exists so the refusal can say WHICH build the user has instead
 * of quoting a raw token at them.
 */
export const RUNTIME_FLAVORS: ReadonlySet<string> = new Set([
  ...NATIVE_RUNTIME_FLAVORS,
  ...JVM_RUNTIME_FLAVORS,
  'edge',
]);

/** True when a parsed banner token names a build that carries the Compiler app. */
export function isCompilerFlavor(flavor: string | null | undefined): boolean {
  return flavor != null && COMPILER_FLAVORS.has(flavor.toLowerCase());
}

/**
 * The Compiler app's flavor gate, for every local-binary path.
 *
 * Three outcomes, all of them explicit:
 *   - flavor reads `compiler` or `cloud`  -> proceed
 *   - flavor reads anything else          -> NotCompilerFlavorError
 *   - flavor cannot be read at all        -> FlavorUndetectedError
 *
 * Two spellings pass, permanently, and only two: `runtime-jvm` is refused
 * alongside the native runtime, because the JVM/native axis is not the axis
 * that decides who can compile. The engine renamed its flavors (`cloud` ->
 * `compiler`, `edge`/`native` -> `runtime`), but a banner is read off whatever
 * binary is on this machine, and installed binaries keep printing the old token
 * until their owner upgrades. Accepting only the new one would hard-refuse every
 * working compiler install in the field; accepting only the old one is the
 * defect this branch fixes.
 *
 * The third case used to fall through. The gate was
 * `if (flavor && flavor !== 'cloud') throw`, so a null — a segfaulting binary, a
 * probe that timed out, a banner in a format this parser does not know — skipped
 * the check entirely and the run proceeded as though the compiler flavor had been
 * confirmed. The stated reasoning was that @apps/compiler would fail loudly
 * downstream if it really were the runtime build. It does not fail usefully: the
 * runtime flavor has no `generate` pipeline-unit factory, so the failure arrives
 * minutes later, inside a detached job, as an engine error about a missing app
 * rather than as "your local tenx is the wrong flavor". An unverifiable flavor is
 * now a refusal at the same point a wrong one is.
 *
 * `LOG10X_ALLOW_UNVERIFIED_FLAVOR=1` restores the old behaviour for whoever
 * genuinely runs a build whose banner this parser cannot read. That is an
 * explicit, greppable opt-out rather than a silent default.
 *
 * Returns the probe so callers can report what was actually seen — with the
 * opt-out set, `flavor` comes back null and `flavorVerified` is false, which is
 * the honest record of a run that proceeded unverified.
 */
export async function assertCompilerFlavor(binary: string): Promise<FlavorProbe> {
  const probe = await detectFlavor(binary);
  // Discriminate on `outcome`, not on `flavor != null`: the whole defect was a
  // null standing in for two different unknowns and reading as "fine".
  if (probe.outcome === 'parsed') {
    if (isCompilerFlavor(probe.flavor)) return probe;
    throw new NotCompilerFlavorError(binary, probe.flavor);
  }
  if (process.env[ALLOW_UNVERIFIED_FLAVOR_ENV] === '1') return probe;
  throw new FlavorUndetectedError(binary, probe);
}

/**
 * Extract the flavor token from a `10x engine v…, flavor: 'compiler'` banner.
 * Returns the lowercased token, or null if absent.
 *
 * Pure so it is unit-testable.
 */
export function parseFlavor(output: string): string | null {
  const m = output.match(/flavor:\s*'([^']+)'/i);
  return m ? m[1].toLowerCase() : null;
}

/** Convenience predicate over a version-banner string. Pure / testable. */
export function isCompilerFlavorOutput(output: string): boolean {
  return isCompilerFlavor(parseFlavor(output));
}

/**
 * Extract the engine version from a `10x engine v1.1.89, flavor: '…'` banner.
 * Returns the dotted version, or null if absent. Pure / testable.
 */
export function parseEngineVersion(output: string): string | null {
  const m = output.match(/10x engine v(\d+(?:\.\d+)+)/i);
  return m ? m[1] : null;
}

/**
 * The engine version a compiler image tag names (`log10x/compiler-10x:1.1.39`,
 * also with an `@sha256:` digest after it), or null for `latest`, a bare digest
 * or any non-version tag. Pure / testable.
 */
export function imageTagVersion(image: string): string | null {
  const ref = image.split('@')[0];
  const slash = ref.lastIndexOf('/');
  const colon = ref.lastIndexOf(':');
  if (colon <= slash) return null;
  const m = ref.slice(colon + 1).match(/^v?(\d+(?:\.\d+)+)(?:-[A-Za-z0-9]+)?$/);
  return m ? m[1] : null;
}

/** True when `version` (dotted numeric) is `min` or newer. Pure / testable. */
export function engineVersionAtLeast(version: string, min: string): boolean {
  const a = version.split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

// ── Shared env builder ─────────────────────────────────────────────────────

/**
 * The non-secret TENX_* output env the bundled compiler config reads via
 * `TenXEnv.get`. Shared by both appliers (docker maps these to value-bearing
 * `-e` flags; local spreads them into the child env).
 * `TENX_LOG_APPENDER=tenxConsoleAppender` routes the engine's progress log to
 * stdout so the tool can capture and tail it. The license is NOT here, it is
 * a secret and rides a bare `-e` (docker) / direct env assignment (local) so
 * its value never lands in argv.
 *
 * Pure so it is unit-testable.
 */
export function compileEnvVars(p: {
  outputFolder: string;
  libraryFile: string;
  runtimeName: string;
}): Record<string, string> {
  return {
    TENX_OUTPUT_SYMBOL_FOLDER: p.outputFolder,
    TENX_OUTPUT_SYMBOL_LIBRARY_FILE: p.libraryFile,
    TENX_RUNTIME_NAME: p.runtimeName,
    TENX_LOG_APPENDER: 'tenxConsoleAppender',
  };
}

/**
 * The engine argv for a run: the Compiler app config path, plus positional
 * `name value` option pairs after it (PipelineCommandLine). Values are
 * literals (NOT `$=TenXEnv.get(...)` expressions, which encode as `~true` and
 * are flaky).
 *
 *   - `mergeExistingUnits true` for a link run; no bundled config assigns it.
 *   - `scanOperationTimeout <ms>ms` when `cfg.scanOperationTimeoutMs` is set,
 *     overriding the bundled `scan.operationTimeout: 10m` (DurationUtil
 *     accepts `ms`). A value after the app wins from engine 1.1.89 on; an
 *     older local engine rejects the repeat, so with a known older
 *     `engineVersion` the option is left out and the engine's own 10m cap
 *     stands.
 *
 * Shared by all three invocation sites (docker argv, async local spawn, sync
 * local exec). Pure (no I/O) so it is unit-testable.
 */
export function compileAppArgs(cfg: CompileConfig, engineVersion?: string | null): string[] {
  const args = ['@apps/compiler'];
  if (cfg.mergeExistingUnits) args.push('mergeExistingUnits', 'true');
  const ms = cfg.scanOperationTimeoutMs;
  const engineTooOld = !!engineVersion && !engineVersionAtLeast(engineVersion, CLI_OVERRIDE_MIN_ENGINE);
  if (ms !== undefined && ms > 0 && !engineTooOld) {
    args.push('scanOperationTimeout', `${Math.floor(ms)}ms`);
  }
  return args;
}

/**
 * The secret env (credentials + license) a run needs, keyed by the var names
 * the engine reads. Docker maps these onto the spawned client's environment so
 * a bare `-e VAR` pass-through carries the value (never argv); local spreads
 * them into the child env. Empty when no creds/license are set.
 *
 * Pure (no I/O) so it is unit-testable.
 */
export function credentialEnv(cfg: CompileConfig): Record<string, string> {
  const env: Record<string, string> = {};
  if (cfg.credentials?.githubToken) env.GH_TOKEN = cfg.credentials.githubToken;
  if (cfg.credentials?.dockerUsername) env.DOCKER_USERNAME = cfg.credentials.dockerUsername;
  if (cfg.credentials?.dockerToken) env.DOCKER_TOKEN = cfg.credentials.dockerToken;
  if (cfg.credentials?.artifactoryToken) env.ARTIFACTORY_TOKEN = cfg.credentials.artifactoryToken;
  if (cfg.license) env.TENX_LICENSE_KEY = cfg.license;
  return env;
}

// ── Output scanning ────────────────────────────────────────────────────────

/**
 * Walk the output folder for the artifacts the compiler produced: `.10x.json`
 * symbol units and `.10x.tar` libraries (path + byte size). Tolerant of a
 * missing/empty dir (returns zeros), since a compile that produced nothing is
 * a valid `no_signal` outcome, not an error.
 *
 * Zero-byte units are counted separately (`emptyUnitCount`), NOT as units.
 * The engine creates the unit file before it scans the source
 * (SymbolScanFolderTreeTraverser.doScanPath), so a unit stays empty when
 * nothing is written into it: every symbol in the file was filtered out
 * (default `symbolTypes`), the file was skipped as a duplicate of one already
 * scanned, or its scan was dropped. Counting those as success is the "green
 * but empty" trap.
 */
export async function scanSymbolOutputs(
  dir: string,
): Promise<{
  unitCount: number;
  emptyUnitCount: number;
  libraries: Array<{ path: string; bytes: number }>;
}> {
  let entries: string[];
  try {
    entries = await readdir(dir, { recursive: true });
  } catch {
    return { unitCount: 0, emptyUnitCount: 0, libraries: [] };
  }
  let unitCount = 0;
  let emptyUnitCount = 0;
  const libraries: Array<{ path: string; bytes: number }> = [];
  for (const rel of entries) {
    if (rel.endsWith('.10x.json')) {
      try {
        const st = await stat(join(dir, rel));
        if (st.size > 0) unitCount++;
        else emptyUnitCount++;
      } catch {
      // race / vanished file, skip
      }
    } else if (rel.endsWith('.10x.tar')) {
      const full = join(dir, rel);
      try {
        const st = await stat(full);
        if (st.isFile()) libraries.push({ path: full, bytes: st.size });
      } catch {
      // race / vanished file, skip
      }
    }
  }
  return { unitCount, emptyUnitCount, libraries };
}

// ── Process exec ───────────────────────────────────────────────────────────

interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Spawn a command, capture stdout+stderr+exit, enforce a timeout. Unlike
 * dev-cli's `runCommandWithStdin`, this does NOT throw on a non-zero exit:
 * a compile that fails partway still produces useful artifacts and logs, and
 * the tool turns the exit code into a `partial`/`error` status itself. Only a
 * spawn error (e.g. the binary is missing) rejects.
 */
function execCapture(
  cmd: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: opts.env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs);

    child.stdout?.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr?.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? -1, stdout, stderr, timedOut });
    });
  });
}
