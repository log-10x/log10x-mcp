/**
 * log10x_compile_status, poll an async Compiler run started by
 * log10x_compile, and surface what the engine is actually doing.
 *
 * Reads the disk job record, probes liveness (docker container / local pid),
 * scans the output folder for produced units + the linked `.10x.tar`, and
 * parses the engine's `printResults` JSON out of the captured log. The first
 * time it sees a terminal run it captures the exit code into the record and
 * frees the container, so repeat polls stay cheap and idempotent and the
 * compiled library stays readable.
 *
 * The point of this tool is to make the compiler NOT a black box at scale: it
 * promotes the engine's scan-failure aggregates (how many files failed, by
 * language, with capped samples) and the link report (merge/exclude counts +
 * the symbol-type histogram) into the envelope, instead of leaving them
 * buried in a multi-hundred-thousand-line log. Those diagnostics appear once
 * the compiler-10x image carries the engine `scanHealth` / `linkReport`
 * change; on an older image the tool degrades to unit counts + a log tail.
 *
 * A clean exit is not proof of a complete library: the engine stops a scan
 * early on its own caps (whole-scan `scanOperationTimeout`, per-file
 * `scanUnitTimeout`, ANTLR parse timeout, an abandoned subprocess) and still
 * exits 0. The captured log is checked for those markers
 * (`detectLossMarkers`) and such a run is reported as `incomplete`, with the
 * markers in `data.payload.loss_markers`.
 */

import { z } from 'zod';
import { type StructuredOutput, type Action } from '../lib/output-types.js';
import {
  buildChassisEnvelope,
  buildChassisErrorEnvelope,
  type ChassisStatus,
} from '../lib/chassis-envelope.js';
import { scanSymbolOutputs } from '../lib/compile-runner.js';
import {
  readJobRecord,
  writeJobRecord,
  removeJobContainer,
  probeDockerContainer,
  probeLocalPid,
  readJobLog,
  tailLines,
  parseCompileResults,
  detectLossMarkers,
  type LossMarker,
  type CompileJobRecord,
  type CompileResultsDoc,
  type CompilePhase,
  type ScanHealth,
  type LinkReport,
} from '../lib/compile-jobs.js';

const TOOL = 'log10x_compile_status';

/**
 * Grace window after spawn during which a docker container that is not yet
 * inspectable (`gone`) is treated as still-starting rather than finished,
 * `docker run` takes a moment to register the container, and the run keeps it
 * (no `--rm`) so a real completion always shows as `exited`, never `gone`.
 */
const STARTUP_GRACE_MS = 30_000;

export const compileStatusSchema = {
  job_id: z
    .string()
    .describe('The job id returned by log10x_compile (data.payload.job_id).'),
  log_lines: z
    .number()
    .int()
    .min(0)
    .max(400)
    .default(40)
    .describe(
      'How many trailing engine-log lines to include in data.payload.log_tail (credential-redacted). 0 to omit. Raise it when diagnosing a failed or incomplete run.',
    ),
  view: z
    .literal('summary')
    .default('summary')
    .optional()
    .describe('summary returns the typed envelope (data.payload.job_status, .loss_markers, .diagnostics, .output, .log_tail).'),
};

interface CompileStatusArgs {
  job_id: string;
  log_lines: number;
  view?: 'summary';
}

/**
 * `incomplete`: the engine exited cleanly but its log carries a loss marker
 * (a scan cap hit, a file dropped, a tree walk aborted, a subprocess's output
 * abandoned), so the library is missing symbols the sources hold.
 */
type JobStatus = 'running' | 'completed' | 'incomplete' | 'failed' | 'timed_out';

function humanByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function humanDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m${String(s % 60).padStart(2, '0')}s`;
}

/** Shape the per-phase diagnostics + scan/link aggregates for the payload. */
function buildDiagnostics(results: CompileResultsDoc | null): {
  results_available: boolean;
  phases: Array<{
    operation: string | null;
    status: string | null;
    traversed_files: number | null;
    scanned_files: number | null;
    output_files: number | null;
    warns: number | null;
    errors: number | null;
  }>;
  scan_health: {
    files_failed: number;
    failed_by_language: Record<string, number>;
    failure_samples: Array<{ name: string; language: string; reason: string }>;
  } | null;
  link_report: {
    merged_files: number;
    skipped_files: number;
    excluded_by_folder: number;
    excluded_by_file_name: number;
    merged_repos_count: number;
    non_merged_repos_count: number;
    symbols_by_type: Record<string, number>;
    symbols_excluded_by_type: number;
  } | null;
} {
  if (!results || !results.phases) {
    return { results_available: false, phases: [], scan_health: null, link_report: null };
  }
  const phases = results.phases.map((p) => ({
    operation: p.operation ?? null,
    status: p.status ?? null,
    traversed_files: p.traversedFiles ?? null,
    scanned_files: p.scannedFiles ?? null,
    output_files: p.outputFiles ?? null,
    warns: p.warns ?? null,
    errors: p.errors ?? null,
  }));

  const health: ScanHealth | undefined = results.phases.find((p) => p.scanHealth)?.scanHealth;
  const link: LinkReport | undefined = results.phases.find((p) => p.linkReport)?.linkReport;

  return {
    results_available: true,
    phases,
    scan_health: health
      ? {
          files_failed: health.filesFailed,
          failed_by_language: health.failedByLanguage,
          failure_samples: health.failureSamples,
        }
      : null,
    link_report: link
      ? {
          merged_files: link.mergedFilesSize,
          skipped_files: link.skippedFilesSize,
          excluded_by_folder: link.excludedByFolder,
          excluded_by_file_name: link.excludedByFileName,
          merged_repos_count: link.mergedRepos.length,
          non_merged_repos_count: link.nonMergedRepos.length,
          symbols_by_type: link.symbolsByType,
          symbols_excluded_by_type: link.symbolsExcludedByType,
        }
      : null,
  };
}

/** Top-N entries of a count map, descending. */
function topEntries(map: Record<string, number>, n: number): Array<[string, number]> {
  return Object.entries(map)
    .sort((a, b) => b[1] - a[1])
    .slice(0, n);
}

export async function executeCompileStatus(
  args: CompileStatusArgs,
): Promise<string | StructuredOutput> {
  const record = await readJobRecord(args.job_id);
  if (!record) {
    return buildChassisErrorEnvelope({
      tool: TOOL,
      err: {
        error_type: 'input_invalid',
        retryable: false,
        suggested_backoff_ms: null,
        hint: `Unknown compile job_id "${args.job_id}". It was never started or its record has been cleaned up. Start a fresh compile with log10x_compile.`,
      },
    });
  }

  // Resolve terminal state. A record carrying ended_at was already captured on
  // a prior poll, trust it and skip the live probe (the container is gone).
  let terminal = record.ended_at !== undefined;
  let timedOut = false;
  let exitCode: number | null = record.exit_code ?? null;

  if (!terminal) {
    const live =
      record.mode === 'docker' && record.container_name
        ? await probeDockerContainer(record.container_name)
        : record.pid !== undefined
          ? probeLocalPid(record.pid)
          : { state: 'gone' as const, exitCode: null };
    const elapsed = Date.now() - record.started_at;
    // Because the async run keeps its container (no `--rm`), a FINISHED docker
    // run is always inspectable as `exited`. So `gone` (no such object) can only
    // mean the container is not registered YET (the `docker run` client is still
    // creating it), within a startup grace, that is still-running, not done.
    // Reaping here would race-kill the just-starting container. Past the grace a
    // still-`gone` container never materialized (the client failed to start it).
    const stillStarting =
      live.state === 'gone' && record.mode === 'docker' && elapsed < STARTUP_GRACE_MS;
    const inFlight = live.state === 'running' || stillStarting;
    if (inFlight && elapsed > record.timeout_ms) {
      // Overran the wall-cap, free the container and mark it timed out.
      terminal = true;
      timedOut = true;
      exitCode = null;
      await removeJobContainer(record);
      record.ended_at = Date.now();
      record.exit_code = null;
      await writeJobRecord(record).catch(() => {});
    } else if (!inFlight) {
      // Exited (true terminal), or gone past the startup grace (never started),
      // capture the outcome once, then free the container.
      terminal = true;
      exitCode = live.exitCode;
      await removeJobContainer(record);
      record.ended_at = Date.now();
      record.exit_code = exitCode;
      await writeJobRecord(record).catch(() => {});
    }
  }

  // Always read outputs, log, and diagnostics, even mid-run, to show progress.
  const scanned = await scanSymbolOutputs(record.output_folder);
  const logText = await readJobLog(record);
  const tail = args.log_lines > 0 ? tailLines(logText, args.log_lines) : [];
  const results = parseCompileResults(logText);
  const diagnostics = buildDiagnostics(results);
  const lossMarkers = detectLossMarkers(logText);

  const producedSymbols = scanned.unitCount > 0 || scanned.libraries.some((l) => l.bytes > 0);
  const elapsedMs = (record.ended_at ?? Date.now()) - record.started_at;
  const library = scanned.libraries[0];

  const { jobStatus, chassisStatus } = deriveOutcome({
    terminal,
    timedOut,
    kind: record.kind,
    mode: record.mode,
    exitCode,
    engineSuccess: results?.success,
    phases: results?.phases,
    producedSymbols,
    lossMarkers: lossMarkers.length,
    hasLibrary: scanned.libraries.some((l) => l.bytes > 0),
  });

  const headline = buildHeadline(record, jobStatus, scanned, library, elapsedMs, diagnostics, lossMarkers);
  const human_summary = buildHumanSummary(
    record,
    jobStatus,
    scanned,
    library,
    elapsedMs,
    diagnostics,
    exitCode,
    lossMarkers,
  );

  const actions: Action[] = [];
  if (jobStatus === 'running') {
    actions.push({
      tool: 'log10x_compile_status',
      args: { job_id: record.job_id },
      reason: 'still running; poll again for progress and the linked library',
    });
  } else if (jobStatus === 'completed' && producedSymbols) {
    actions.push({
      tool: 'log10x_validate',
      args: { extra_args: [['symbolPaths', record.output_folder]] },
      reason: 'smoke-test the compiled library against a few sample event lines (supply input_lines)',
    });
  } else if (jobStatus === 'incomplete') {
    actions.push({
      tool: record.kind === 'link' ? 'log10x_compile_link' : 'log10x_compile',
      args: { timeout_ms: Math.min(3_600_000, record.timeout_ms * 2) },
      reason:
        'the engine stopped early (see data.payload.loss_markers); re-run with the same sources and a larger timeout_ms, or narrow the sources. Files already scanned are reused by checksum',
    });
  }

  return buildChassisEnvelope({
    tool: TOOL,
    view: 'summary',
    headline,
    status: chassisStatus,
    decisions: { threshold_used: null, threshold_basis: 'default' },
    source_disclosure: {},
    scope: {
      window: `${record.runtime_name}_compile`,
      window_basis: 'explicit',
      candidates_count: scanned.unitCount,
      candidates_usable: scanned.libraries.length,
    },
    payload: {
      job_id: record.job_id,
      job_status: jobStatus,
      mode: record.mode,
      image: record.image ?? null,
      compiler: record.compiler ?? null,
      exit_code: exitCode,
      elapsed_ms: elapsedMs,
      timed_out: timedOut,
      loss_markers: lossMarkers,
      sources: record.sources,
      output: {
        folder: record.output_folder,
        unit_count: scanned.unitCount,
        empty_unit_count: scanned.emptyUnitCount,
        library_files: scanned.libraries,
      },
      diagnostics,
      log_tail: tail,
    },
    human_summary,
    actions,
  });
}

/**
 * Derive the job + chassis status from a terminal (or not) run's evidence.
 *
 * A LINK job's truth is its Link phase, not the process exit: over a large
 * units tree the scan-state traversal can time out (engine success:false,
 * non-zero exit) while Link still completes and writes a perfect library —
 * measured on a 570k-unit tree, where keying on the aggregate flag reported
 * `partial` for a flawless tar. When the parsed report shows Link Completed
 * with zero errors and a non-empty library exists, the link succeeded
 * regardless of the aggregate. Compile (scan) jobs keep the original
 * derivation: docker trusts the exit code, local falls back to the engine's
 * own success flag, then to whether any symbols were produced.
 *
 * Pure (no I/O) so it is unit-testable.
 */
export function deriveOutcome(p: {
  terminal: boolean;
  timedOut: boolean;
  kind: CompileJobRecord['kind'];
  mode: CompileJobRecord['mode'];
  exitCode: number | null;
  engineSuccess: boolean | undefined;
  phases: CompilePhase[] | undefined;
  producedSymbols: boolean;
  lossMarkers?: number;
  hasLibrary: boolean;
}): { jobStatus: JobStatus; chassisStatus: ChassisStatus } {
  if (!p.terminal) return { jobStatus: 'running', chassisStatus: 'partial' };
  if (p.timedOut) return { jobStatus: 'timed_out', chassisStatus: 'error' };
  const linkPhaseOk =
    p.kind === 'link' &&
    p.hasLibrary &&
    (p.phases ?? []).some(
      (ph) => ph.operation === 'Link' && ph.status === 'Completed' && (ph.errors ?? 0) === 0,
    );
  const ok =
    linkPhaseOk ||
    (p.mode === 'docker' ? p.exitCode === 0 : (p.engineSuccess ?? p.producedSymbols));
  if (ok && (p.lossMarkers ?? 0) > 0) return { jobStatus: 'incomplete', chassisStatus: 'partial' };
  if (ok && p.producedSymbols) return { jobStatus: 'completed', chassisStatus: 'success' };
  if (ok && !p.producedSymbols) return { jobStatus: 'completed', chassisStatus: 'no_signal' };
  if (!ok && p.producedSymbols) return { jobStatus: 'failed', chassisStatus: 'partial' };
  return { jobStatus: 'failed', chassisStatus: 'error' };
}

function buildHeadline(
  record: CompileJobRecord,
  jobStatus: JobStatus,
  scanned: { unitCount: number },
  library: { path: string; bytes: number } | undefined,
  elapsedMs: number,
  diagnostics: ReturnType<typeof buildDiagnostics>,
  lossMarkers: LossMarker[],
): string {
  const failed = diagnostics.scan_health?.files_failed ?? 0;
  const failedClause = failed > 0 ? `, ${failed} file${failed === 1 ? '' : 's'} failed to scan` : '';
  const noun = record.kind === 'link' ? 'Link' : 'Compile';
  switch (jobStatus) {
    case 'running':
      return `${noun} job \`${record.job_id}\` running, ${humanDuration(elapsedMs)} elapsed, ${scanned.unitCount} unit${scanned.unitCount === 1 ? '' : 's'} so far${failedClause}. Poll again.`;
    case 'completed': {
      const lib = library ? `${library.path} (${humanByteSize(library.bytes)})` : 'no library';
      return scanned.unitCount > 0
        ? `${noun} job \`${record.job_id}\` done: ${scanned.unitCount} unit${scanned.unitCount === 1 ? '' : 's'} → ${lib}${failedClause}.`
        : `${noun} job \`${record.job_id}\` ran cleanly but produced no symbols from ${record.sources}.`;
    }
    case 'incomplete':
      return `${noun} job \`${record.job_id}\` exited cleanly but stopped early (${lossSummary(lossMarkers)}): ${scanned.unitCount} unit${scanned.unitCount === 1 ? '' : 's'} written${failedClause}. The library is missing symbols; see data.payload.loss_markers.`;
    case 'timed_out':
      return `${noun} job \`${record.job_id}\` timed out after ${humanDuration(elapsedMs)} (${scanned.unitCount} unit${scanned.unitCount === 1 ? '' : 's'} written). Raise timeout_ms or narrow the sources.`;
    case 'failed':
      return `${noun} job \`${record.job_id}\` failed${record.exit_code != null ? ` (exit ${record.exit_code})` : ''} after ${humanDuration(elapsedMs)}${failedClause}. See data.payload.log_tail.`;
  }
}

function buildHumanSummary(
  record: CompileJobRecord,
  jobStatus: JobStatus,
  scanned: { unitCount: number; emptyUnitCount: number },
  library: { path: string; bytes: number } | undefined,
  elapsedMs: number,
  diagnostics: ReturnType<typeof buildDiagnostics>,
  exitCode: number | null,
  lossMarkers: LossMarker[],
): string {
  const noun = record.kind === 'link' ? 'Link' : 'Compile';
  if (jobStatus === 'running') {
    const base = `${noun} job ${record.job_id} (${record.mode}) over ${record.sources} has been running ${humanDuration(elapsedMs)} and has written ${scanned.unitCount} symbol unit${scanned.unitCount === 1 ? '' : 's'} so far.`;
    const pace =
      record.kind === 'link'
        ? 'Linking is fast. Poll again shortly.'
        : 'A first compile of a large tree can take tens of minutes.';
    return diagnostics.results_available
      ? `${base} ${scanFailureSentence(diagnostics)} Poll log10x_compile_status again for the final library and link report.`
      : `${base} The engine has not printed its results block yet. Poll again. ${pace}`;
  }

  const parts: string[] = [];
  if (jobStatus === 'completed') {
    parts.push(
      scanned.unitCount > 0
        ? `${noun} job ${record.job_id} completed via ${record.mode} in ${humanDuration(elapsedMs)}: ${scanned.unitCount} symbol unit${scanned.unitCount === 1 ? '' : 's'}${library ? `, linked to ${library.path} (${humanByteSize(library.bytes)})` : ', no library file'}.`
        : `${noun} job ${record.job_id} ran to completion via ${record.mode} but found no symbols in ${record.sources}. Confirm the sources hold source, bytecode or archive files the scanners handle (see the source_path description of log10x_compile).${
            record.sources.includes('GitHub')
              ? ' For GitHub sources, also verify github_branch names a real BRANCH or commit sha: a nonexistent ref (a tag, a typo) pulls zero files and the engine still reports success.'
              : ''
          }`,
    );
  } else if (jobStatus === 'incomplete') {
    parts.push(
      `${noun} job ${record.job_id} exited cleanly via ${record.mode} after ${humanDuration(elapsedMs)} but the engine stopped early: ${lossSummary(lossMarkers)}. It wrote ${scanned.unitCount} unit${scanned.unitCount === 1 ? '' : 's'}${library ? ` and linked ${library.path} (${humanByteSize(library.bytes)})` : ''}, so the library is missing symbols the sources hold. Re-run with a larger timeout_ms or narrower sources; files already scanned are reused by checksum.`,
    );
  } else if (jobStatus === 'timed_out') {
    parts.push(
      `${noun} job ${record.job_id} timed out after ${humanDuration(elapsedMs)} (cap ${humanDuration(record.timeout_ms)}); ${scanned.unitCount} unit${scanned.unitCount === 1 ? '' : 's'} were written before it was stopped. Raise timeout_ms or scope the sources smaller and start again.`,
    );
  } else {
    parts.push(
      `${noun} job ${record.job_id} failed${exitCode != null ? ` (exit ${exitCode})` : ''} via ${record.mode} after ${humanDuration(elapsedMs)}; it wrote ${scanned.unitCount} unit${scanned.unitCount === 1 ? '' : 's'}. Inspect data.payload.log_tail before using any partial library.`,
    );
  }
  if (scanned.emptyUnitCount > 0) {
    parts.push(
      `${scanned.emptyUnitCount} unit${scanned.emptyUnitCount === 1 ? ' is' : 's are'} zero bytes: the engine created the unit file and wrote nothing into it, because every symbol in the file was filtered out (the default symbolTypes keep package/class/enum/log/text/exec), the file was skipped as a duplicate of one already scanned, or its scan was dropped.`,
    );
  }
  if (diagnostics.results_available) {
    parts.push(scanFailureSentence(diagnostics));
    parts.push(linkReportSentence(diagnostics));
  }
  return parts.filter(Boolean).join(' ');
}

/** Compact `kind xN` list of the loss markers for headlines. */
function lossSummary(markers: LossMarker[]): string {
  return markers.map((m) => `${m.kind.replace(/_/g, ' ')} x${m.count}`).join(', ');
}

/** One sentence on scan failures, by language, with a sample. */
function scanFailureSentence(diagnostics: ReturnType<typeof buildDiagnostics>): string {
  const health = diagnostics.scan_health;
  if (!health || health.files_failed === 0) {
    return diagnostics.results_available ? 'No files failed to scan.' : '';
  }
  const byLang = topEntries(health.failed_by_language, 3)
    .map(([lang, n]) => `${lang} ${n}`)
    .join(', ');
  const sample = health.failure_samples[0];
  const sampleClause = sample ? ` Example: ${sample.name}, ${sample.reason}.` : '';
  return `${health.files_failed} file${health.files_failed === 1 ? '' : 's'} failed to scan (top: ${byLang}).${sampleClause}`;
}

/** One sentence on the link report, merge counts + the symbol-type mix. */
function linkReportSentence(diagnostics: ReturnType<typeof buildDiagnostics>): string {
  const link = diagnostics.link_report;
  if (!link) return '';
  const types = topEntries(link.symbols_by_type, 4)
    .map(([t, n]) => `${t} ${n}`)
    .join(', ');
  const excluded =
    link.excluded_by_folder + link.excluded_by_file_name > 0
      ? ` (${link.excluded_by_folder + link.excluded_by_file_name} excluded by folder/name filters)`
      : '';
  return `Linked ${link.merged_files} unit file${link.merged_files === 1 ? '' : 's'}${excluded}${types ? `; symbols by type: ${types}` : ''}.`;
}
