/**
 * Which docker image the RUNTIME-side tools pull, and the guard that keeps a
 * runtime image out of the compiler-side tools.
 *
 * Three flavors ship, but only two of them are reachable as an IMAGE, which is
 * why this file names two:
 *
 *   - compiler flavor (JVM): carries the `discoverSources` / link pipeline
 *     units, so it is the only build that can run `@apps/compiler`. Shipped as
 *     `log10x/compiler-10x`, and also inside `log10x/pipeline-10x` (whose
 *     TENX_BIN is `/opt/tenx-cloud/bin/tenx-cloud`; `tenx --version` there
 *     reports `flavor: 'compiler'`).
 *   - runtime flavor (GraalVM native): carries the run/tokenize/group units
 *     that `@apps/mcp` needs, and nothing else. Shipped as `log10x/edge-10x`.
 *   - runtime-jvm flavor: the same runtime capabilities, JVM-packaged, and a
 *     HOST package rather than an image, it ships as the .deb/.rpm/.msi/.dmg
 *     in each release, and exists because Windows has no native runtime binary.
 *     Nothing below resolves to it: it reaches this server through
 *     LOG10X_TENX_PATH in local mode, never through an image ref. The compile
 *     gate refuses it there exactly as it refuses the native runtime (see
 *     `NotCompilerFlavorError`), running on a JVM is not what makes a build a
 *     compiler.
 *
 * The run-path default stays `log10x/pipeline-10x:latest` — changing a default
 * image silently changes what every existing install downloads. Opting into the
 * native runtime is an explicit env var, `LOG10X_RUNTIME_IMAGE`, which accepts
 * either a full image ref or the alias `native` (391 MB vs 926 MB on 1.1.38,
 * identical `@apps/mcp` output).
 *
 * `LOG10X_RUNTIME_IMAGE` exists as a knob SEPARATE from `LOG10X_TENX_IMAGE`
 * because `LOG10X_TENX_IMAGE` is shared: `log10x_compile` falls back to it when
 * `LOG10X_COMPILER_IMAGE` is unset. Pointing the shared var at a runtime image
 * to get the native run path therefore also aims the compiler at it, and that
 * fails four seconds into the container with a Jackson mapping error naming a
 * missing `discoverSources` factory. See
 * `assertNotRuntimeImage`, which turns that into an immediate, readable refusal.
 */

/** Run-path default. Compiler-flavor JVM image; unchanged from 1.23.0. */
export const DEFAULT_RUNTIME_IMAGE = 'log10x/pipeline-10x:latest';

/** What the `native` / `runtime` alias resolves to. */
export const NATIVE_RUNTIME_IMAGE = 'log10x/edge-10x:latest';

/**
 * The tag written into MANIFESTS WE HAND THE USER, which is a different problem
 * from the two constants above and is why it is pinned when they are not.
 *
 * The run-path defaults keep `:latest` deliberately: they name what THIS server
 * pulls on the user's own machine, changing one silently changes what every
 * existing install downloads, and the run path already compensates by probing
 * the container and reporting `docker:<image> (<engine version>)` so a moving
 * tag cannot hide which build actually ran.
 *
 * A manifest is the opposite case. It is an artifact the user applies into
 * their cluster with `helm upgrade` and keeps, there is no probe on their side,
 * and nothing records which build got installed. Two applies a week apart can
 * install different software with no signal. The documentation says exactly
 * this — `apps/receiver/deploy.md` sends the reader to Image tags "for why a
 * deployed manifest should never carry `:latest`" — so emitting one that did
 * contradicted our own advice.
 *
 * Bump this when cutting a release, once the images for that version are
 * actually PUSHED. A GitHub release is not enough on its own: 1.1.75 was
 * released 2026-09-03 and no images were published for it, which is why this
 * sat at 1.1.74 for a fortnight. 1.1.79 carries the OpenTelemetry
 * return-path fix the ClickHouse offload recipe requires, and its images are
 * pullable: edge-10x, compiler-10x, pipeline-10x, quarkus-10x and lambda-10x
 * all answer at 1.1.79 on Docker Hub, checked 2026-09-15. Pin to what is
 * pullable, not to what is tagged in git. 1.1.81: all five answer, checked
 * 2026-09-28, and the Fluent Bit sidecar pairing ran on it (1.1.80 has no
 * edge-10x image). 1.1.85: all five answer, checked 2026-09-28. With no
 * licence configured, edge-10x runs its built-in Free tier (up to 10
 * nodes, no expiry, airgapped), which is what an install plan
 * emits by default.
 * 1.1.86 (2026-09-28): all five images answer; the Receiver's receive-mode
 * pass-through fix (config #74) ships in this image, checked with a Fluent
 * Bit sidecar: 0 fullText fallbacks, 2,000 of 2,000 lines.
 * 1.1.141: the first release whose receiver reads rateReceiverDefaultAction and
 * k8sTeamLabel, which the fleet-default gate requires. 1.1.142: per-source
 * flush (E81) and the timestamp-fraction fix. 1.1.144: the compact cap file
 * on the forwarder output, an exact first burst (E82) and PostgreSQL context
 * lines joined to their error (E84). 1.1.145: a line's timestamp templates
 * no longer depend on the lines before it, so the same line gets the same
 * template hash on every node (E85). 1.1.146: the Receiver's rate regulator
 * reads service totals, keep counts for error lines, an events unit and `*`
 * rows, and pulls its policy files from a git branch; Datadog metrics post as
 * distributions. 1.1.147: with no licence the engine runs the built-in Free
 * tier, up to 10 nodes, no expiry. 1.1.150: the OTLP input answers an export
 * only once its lines are done and refuses with UNAVAILABLE when its queue is
 * full, so a Collector that retries keeps every line across a Receiver
 * restart; lookups reload only when their content changes (1.1.148), metric
 * outputs evict the least recently used down to maxCardinality (1.1.149), and
 * a service past its total passes at most rateReceiverBaselineMaxOverTotal
 * (50) more sample lines a window. 1.1.151: forwarder inputs group multi-line
 * events by container and stream within a tag (E103), and the error keep-count
 * lines a service passes past its total are bounded at
 * rateReceiverKeepMaxOverTotal (500) a window (E90). 1.1.152: regulator
 * windows start on epoch multiples of their interval on every node, so
 * per-window counts line up with the clock, and a counter is reset only at
 * multiples of its own interval (E91). 1.1.153: each pattern's error keep
 * count is released across the window in rateReceiverKeepCountSlices (4)
 * slices, 12 or 13 lines a minute at the defaults, so a sustained storm keeps
 * error lines on the destination through the window (E93). 1.1.180:
 * timestamp.maxPerObject bounds the timestamp slots of a template, an event
 * with two or more timestamps returns under the tag it arrived with, a file
 * or stdin line over 64 KB is one event, a one-argument dateFormat with a
 * date pattern writes a quoted string in a JSON output, and the Forward input
 * reads every connection at once. 1.1.181: a CR LF or a lone CR inside a
 * multi-line event decodes as read, `+%s.%f` reads seconds since the epoch
 * with a fraction, groupJoinLines false keeps every forwarder record its own
 * event, the OTLP input takes requests up to 16 MB, the Forward output waits
 * for an acknowledgement of each chunk and sends chunks of 128 KB, and the
 * process output masks credential arguments in its log. 1.1.183: a
 * service's total is released through the window in rateReceiverTotalSlices
 * (6) slices, the OTLP input reads the service from k8s.container.name,
 * under outputSoftDrop with receiverOptimize the lines routed to tier_down or
 * offload leave as their original text, and the release carries the security
 * symbol library as its own file. 1.1.184: compactFieldsForm takes
 * `labelled`, which writes each named field into the compact event's text as
 * a `CODE|VALUE` pair and sends the template once as a template record, and
 * the Splunk field profiles use it. 1.1.185: the Forward input acknowledges
 * each chunk once its records are done and bounds its open connections,
 * pattern names say what kind of event a line is, and records written to a
 * unix socket stay whole, templates first. 1.1.187: the labelled form writes
 * the fields listed in compactFieldsNamed as `Name=value`, eight Windows
 * fields by default, which the Log10x App reads from version 1.4.8, and an
 * archive entry or a Go module path that points outside its target is
 * refused. 1.1.188: the release carries the Splunk add-on TA-tenx-pipe with the
 * engine inside; SPLUNK_ADD_ON_RELEASE pins the one the plans install.
 * 1.1.189: the add-on starts with no ownership warning from the splunk
 * command. 1.1.190: on a heavy forwarder, the add-on's engine takes the events
 * of the routed sourcetypes from Splunk's S3 output on a port of the same host.
 * 1.1.191: the add-on keeps the engine's temporary files in its state folder.
 * 1.1.192: on a heavy forwarder, Windows Security and Sysmon events each have a
 * rule of their own, with a field profile and an engine.
 * Pinned by index digest.
 */
export const EDGE_MANIFEST_IMAGE =
  'log10x/edge-10x:1.1.192@sha256:15415c8e27d586609781cb8db5926a4b1b5870990c9595a3282dd14abcb31908';

/** The engine release the Splunk plans take the add-on TA-tenx-pipe from, and the sha256 of its archive there. */
export const SPLUNK_ADD_ON_RELEASE = {
  version: '1.1.192',
  sha256: 'efa0a5c13ef12801e5598967095da5fb47b4e1a3d703a69897f46b7be9ceb626',
} as const;

/**
 * The Filebeat image written into manifests: the newest version tag published
 * for log10x/filebeat-10x, by digest. Its version can trail the edge image's.
 */
export const FILEBEAT_MANIFEST_IMAGE = {
  repository: 'log10x/filebeat-10x',
  tag: '1.1.192-native@sha256:a6d6af59de12bf53a65cfb64ea82978e76dd5e5802847dc79db613257a7bc040',
} as const;

/** Aliases accepted by LOG10X_RUNTIME_IMAGE in place of a full image ref. */
const NATIVE_ALIASES: ReadonlySet<string> = new Set(['native', 'runtime', 'edge']);

/**
 * Image repositories that ship the native runtime flavor. Used only to refuse a
 * runtime image on the COMPILER path with a useful message; it is a
 * convenience, not a security boundary (a renamed mirror sails past it and then
 * fails inside the engine exactly as it does today).
 */
const RUNTIME_IMAGE_REPOS: readonly string[] = ['edge-10x', 'lambda-10x'];

/**
 * Resolve the image the run-path (`@apps/mcp`) docker backend should use.
 *
 * Precedence: LOG10X_RUNTIME_IMAGE (alias-expanded) → LOG10X_TENX_IMAGE →
 * DEFAULT_RUNTIME_IMAGE.
 */
export function resolveRuntimeImage(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env.LOG10X_RUNTIME_IMAGE || '').trim();
  if (explicit) {
    return NATIVE_ALIASES.has(explicit.toLowerCase()) ? NATIVE_RUNTIME_IMAGE : explicit;
  }
  const shared = (env.LOG10X_TENX_IMAGE || '').trim();
  return shared || DEFAULT_RUNTIME_IMAGE;
}

/** True when an image ref names a repository known to ship the runtime flavor. */
export function isKnownRuntimeImage(image: string): boolean {
  const repo = image.split('@')[0].split(':')[0].toLowerCase();
  return RUNTIME_IMAGE_REPOS.some((r) => repo === r || repo.endsWith(`/${r}`));
}

/**
 * Thrown when the compiler path resolved to an image that ships the runtime
 * flavor. Docker mode has no flavor probe (the compiler image is compiler-flavor
 * by contract, and probing costs a container start on every compile), so without
 * this the run gets as far as loading `compile/pipeline.yaml` and dies on a
 * missing unit factory.
 */
export class RuntimeImageOnCompilerPathError extends Error {
  readonly image: string;
  constructor(image: string, viaSharedVar: boolean) {
    const source = viaSharedVar
      ? 'LOG10X_TENX_IMAGE (which log10x_compile falls back to when LOG10X_COMPILER_IMAGE is unset)'
      : 'LOG10X_COMPILER_IMAGE';
    super(
      [
        `The compile image resolved to '${image}', which ships the native runtime flavor. The runtime build has no \`discoverSources\` pipeline-unit factory, so \`@apps/compiler\` cannot load its pipeline there.`,
        '',
        `It came from ${source}.`,
        '',
        'Two ways forward:',
        '  1. Leave the compiler on its own image and point only the run path at the runtime: unset LOG10X_TENX_IMAGE and set LOG10X_RUNTIME_IMAGE=native instead.',
        '  2. Set LOG10X_COMPILER_IMAGE to a compiler-flavor image (the default is a pinned log10x/compiler-10x tag).',
      ].join('\n'),
    );
    this.name = 'RuntimeImageOnCompilerPathError';
    this.image = image;
  }
}

/**
 * Refuse a known-runtime image on the compiler path. `viaSharedVar` records
 * whether the value arrived through the shared LOG10X_TENX_IMAGE, so the
 * message names the variable the user actually set.
 */
export function assertNotRuntimeImage(image: string, viaSharedVar: boolean): void {
  if (isKnownRuntimeImage(image)) throw new RuntimeImageOnCompilerPathError(image, viaSharedVar);
}
