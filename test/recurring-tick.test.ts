/**
 * recurring-tick.ts tests.
 *
 * Tests use a mock Prometheus backend injected via the
 * LOG10X_CUSTOMER_METRICS_URL + LOG10X_CUSTOMER_METRICS_TYPE env vars and a
 * custom module mock pattern.  Because Node test runner doesn't have built-in
 * module mocking we patch the `loadBackendFromEnv` function by setting env
 * vars that route to the mock backend registered in customer-metrics.ts.
 *
 * Covers:
 *   1. Default policy: every severity kept; the run reads the plane and writes nothing
 *   2. Decision: a severity on keep → 'pass'; set to drop or sample → that action
 *   3. Decision: excepted service → always 'pass'
 *   4. Delta gate: delta < min_delta_pp → status 'no_change'
 *   5. Dry-run flag: status 'dry_run', no files written
 *   6. Idempotency: same input → same output (deterministic)
 *   7. Target met early: remaining patterns pass once cumulative target reached
 *   8. Missing envId → throws Error (not PromUnreachableError)
 */

import './helpers/no-aws.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, existsSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { join as pathJoin } from 'node:path';
import { execFileSync } from 'node:child_process';

import { parsePolicyYaml, PolicyLoadError } from '../src/lib/policy-loader.js';
import {
  runTick,
  KEEP_EVERY_EVENT_MESSAGE,
  keepEveryEventRemovedMessage,
  lossyMuteRowsInForce,
  PromUnreachableError,
  isS3ConfigPlane,
  _setBackendLoader,
  _resetBackendLoader,
  writeRunReport,
} from '../src/lib/recurring-tick.js';
import type { Policy } from '../src/lib/policy-loader.js';

// ─── mock Prometheus backend ──────────────────────────────────────────────────

/**
 * Build a fake PrometheusResponse carrying the given pattern rows.
 */
function mockPromResponse(
  rows: Array<{ pattern: string; service: string; severity: string; bytes: number }>
): object {
  return {
    status: 'success',
    data: {
      resultType: 'vector',
      result: rows.map((r) => ({
        metric: {
          message_pattern: r.pattern,
          tenx_user_service: r.service,
          severity_level: r.severity,
        },
        value: [Date.now() / 1000, String(r.bytes)],
      })),
    },
  };
}

/**
 * Run `fn` with a deterministic mock metrics backend serving the given rows.
 *
 * Uses the runner's dependency-injection seam (`_setBackendLoader`) rather
 * than monkey-patching the frozen `customer-metrics` ESM namespace — that
 * assignment throws "Cannot assign to read only property" under strict ESM,
 * and the runner re-imports the binding internally so a namespace patch
 * would never be observed anyway.
 */
async function withMockBackend<T>(
  rows: Array<{ pattern: string; service: string; severity: string; bytes: number }>,
  fn: () => Promise<T>
): Promise<T> {
  const response = mockPromResponse(rows);

  // Inject a mock backend through the runner's seam.
  _setBackendLoader(async () => ({
    backendType: 'mock',
    endpoint: 'mock://localhost',
    queryInstant: async (_q: string) => response,
    queryRange: async () => response,
    listLabels: async () => [],
    listLabelValues: async () => [],
    remoteWriteUrl: () => undefined,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) as any);

  try {
    return await fn();
  } finally {
    _resetBackendLoader();
  }
}

// ─── helpers ──────────────────────────────────────────────────────────────────

/** A policy that opts INFO and DEBUG into drop; every other severity is kept. */
function makePolicy(overrides: Partial<Policy> = {}): Policy {
  // Create a temp dir for the gitops repo so file writes don't fail.
  const repoPath = pathJoin(tmpdir(), `log10x-test-repo-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(repoPath, { recursive: true });
  // Set the env var so resolveRepoPath picks it up.
  process.env.LOG10X_GITOPS_REPO_PATH = repoPath;

  return {
    schema_version: '1.0',
    target_services: [],
    target_percent: 30,
    exceptions: [],
    min_delta_pp: 2,
    lookback_window: '24h',
    severity_rules: {
      ERROR: 'keep',
      CRITICAL: 'keep',
      WARN: 'keep',
      INFO: 'drop',
      DEBUG: 'drop',
      TRACE: 'keep',
    },
    config_plane: {
      repo: repoPath,
      commit_strategy: 'direct_push',
    },
    ...overrides,
  };
}

const MB = 1024 * 1024;
const GB = 1024 * 1024 * 1024;

// ─── tests ────────────────────────────────────────────────────────────────────

test('decision: ERROR severity always produces pass', async () => {
  const policy = makePolicy({ target_percent: 50 });
  process.env.LOG10X_ENV_ID = 'test-env';

  const result = await withMockBackend(
    [
      { pattern: 'hash-err', service: 'api', severity: 'ERROR', bytes: 1 * GB },
    ],
    () => runTick(policy, { dryRun: true })
  );

  const errDecision = result.applied_changes.find((d) => d.pattern_hash === 'hash-err');
  assert.ok(errDecision, 'ERROR pattern must appear in decisions');
  assert.equal(errDecision.action, 'pass', 'ERROR must always pass');
});

test('decision: excepted service always produces pass', async () => {
  const policy = makePolicy({
    exceptions: ['audit-svc'],
    target_percent: 80,
  });
  process.env.LOG10X_ENV_ID = 'test-env';

  const result = await withMockBackend(
    [
      { pattern: 'hash-audit', service: 'audit-svc', severity: 'INFO', bytes: 1 * GB },
      { pattern: 'hash-other', service: 'other-svc', severity: 'INFO', bytes: 500 * MB },
    ],
    () => runTick(policy, { dryRun: true })
  );

  const audit = result.applied_changes.find((d) => d.service === 'audit-svc');
  assert.ok(audit, 'audit-svc must appear in decisions');
  assert.equal(audit.action, 'pass', 'excepted service must pass');
});

test('decision: a severity set to drop drops, whatever its volume', async () => {
  const policy = makePolicy({ target_percent: 95 });
  process.env.LOG10X_ENV_ID = 'test-env';

  for (const bytes of [1 * GB, 1 * MB]) {
    const result = await withMockBackend(
      [{ pattern: 'hash-info', service: 'worker', severity: 'INFO', bytes }],
      () => runTick(policy, { dryRun: true })
    );
    const d = result.applied_changes.find((x) => x.pattern_hash === 'hash-info');
    assert.ok(d);
    assert.equal(d.action, 'drop', `${bytes} bytes: ${d.action}`);
    assert.match(d.reason, /set to drop in policy\.yaml/);
    assert.equal(result.projected_savings_basis, undefined);
  }
});

test('decision: a severity set to sample samples; a severity left out is kept', async () => {
  const policy = makePolicy({ target_percent: 95, severity_rules: { DEBUG: 'sample' } });
  process.env.LOG10X_ENV_ID = 'test-env';

  const result = await withMockBackend(
    [
      { pattern: 'hash-debug', service: 'worker', severity: 'DEBUG', bytes: 100 * MB },
      { pattern: 'hash-info', service: 'worker', severity: 'INFO', bytes: 900 * MB },
    ],
    () => runTick(policy, { dryRun: true })
  );

  const debug = result.applied_changes.find((d) => d.pattern_hash === 'hash-debug');
  const info = result.applied_changes.find((d) => d.pattern_hash === 'hash-info');
  assert.equal(debug?.action, 'sample');
  assert.equal(info?.action, 'pass');
  assert.match(info!.reason, /severity INFO is kept/);
});

test('policy loader: a severity rule other than keep, sample or drop is refused', () => {
  for (const rule of ['auto', 'compact']) {
    assert.throws(
      () =>
        parsePolicyYaml([
          'reduction:',
          '  target_percent: 40',
          '  severity_rules:',
          `    INFO: ${rule}`,
          'config_plane:',
          '  repo: https://github.com/acme/log10x-config',
        ].join('\n')),
      (err: unknown) => err instanceof PolicyLoadError && /keep, sample or drop/.test((err as Error).message),
    );
  }
});

test('delta gate: no prior state + small total → no_change when projected < min_delta_pp', async () => {
  // Only kept severities → projected_savings_pct = 0, which is < min_delta_pp=2.
  const policy = makePolicy({ target_percent: 30, min_delta_pp: 2 });
  process.env.LOG10X_ENV_ID = 'test-env';

  const result = await withMockBackend(
    [
      { pattern: 'hash-a', service: 'svc', severity: 'WARN', bytes: 100 },
    ],
    () => runTick(policy, { dryRun: false })
  );

  // WARN is kept → all pass → 0% savings → delta = 0 < 2 → no_change.
  assert.equal(result.status, 'no_change', `expected no_change; got ${result.status}`);
});

test('dry-run: status is dry_run, no files written', async () => {
  const repoPath = pathJoin(tmpdir(), `log10x-dry-${Date.now()}`);
  mkdirSync(repoPath, { recursive: true });
  process.env.LOG10X_GITOPS_REPO_PATH = repoPath;

  const policy = makePolicy({ target_percent: 95, min_delta_pp: 0 });
  process.env.LOG10X_ENV_ID = 'test-env';

  const result = await withMockBackend(
    [
      { pattern: 'hash-big', service: 'worker', severity: 'INFO', bytes: 1 * GB },
    ],
    () => runTick(policy, { dryRun: true })
  );

  assert.equal(result.status, 'dry_run', `expected dry_run; got ${result.status}`);

  // No files should have been written.
  const intentPath = pathJoin(repoPath, 'data', 'action-intent.json');
  assert.ok(!existsSync(intentPath), 'action-intent.json must NOT be written in dry-run');
});

test('idempotency: same input produces same action set', async () => {
  const policy = makePolicy({ target_percent: 95, min_delta_pp: 0 });
  process.env.LOG10X_ENV_ID = 'test-env';

  const rows = [
    { pattern: 'hash-x', service: 'svc', severity: 'INFO', bytes: 1 * GB },
    { pattern: 'hash-y', service: 'svc', severity: 'DEBUG', bytes: 200 * MB },
    { pattern: 'hash-z', service: 'svc', severity: 'ERROR', bytes: 50 * MB },
  ];

  const r1 = await withMockBackend(rows, () => runTick(policy, { dryRun: true }));
  const r2 = await withMockBackend(rows, () => runTick(policy, { dryRun: true }));

  // Same action for each pattern on both runs.
  for (const d1 of r1.applied_changes) {
    const d2 = r2.applied_changes.find((d) => d.pattern_hash === d1.pattern_hash);
    assert.ok(d2, `pattern ${d1.pattern_hash} missing from second run`);
    assert.equal(d2.action, d1.action, `action mismatch for ${d1.pattern_hash}`);
  }
});

test('target met early: patterns after target met are passed', async () => {
  // Provide enough high-volume INFO patterns to meet 30% target on pattern #1 alone.
  const policy = makePolicy({ target_percent: 30, min_delta_pp: 0 });
  process.env.LOG10X_ENV_ID = 'test-env';

  const result = await withMockBackend(
    [
      // Pattern A: 800 MB — will be dropped → saves 800 MB = 80% of total
      { pattern: 'hash-a', service: 'svc', severity: 'INFO', bytes: 800 * MB },
      // Pattern B: 200 MB — target already met by A
      { pattern: 'hash-b', service: 'svc', severity: 'INFO', bytes: 200 * MB },
    ],
    () => runTick(policy, { dryRun: true })
  );

  const a = result.applied_changes.find((d) => d.pattern_hash === 'hash-a');
  const b = result.applied_changes.find((d) => d.pattern_hash === 'hash-b');
  assert.ok(a && b, 'both patterns must be present');
  // A is dropped (INFO is set to drop).
  assert.notEqual(a.action, 'pass', 'pattern A should NOT pass (it drives savings)');
  // B should pass once target is met.
  assert.equal(b.action, 'pass', 'pattern B must pass after target met');
});

test('missing envId → throws Error', async () => {
  // Remove env var to force the missing-envId path.
  const saved = process.env.LOG10X_ENV_ID;
  delete process.env.LOG10X_ENV_ID;

  const policy = makePolicy();
  delete (policy.config_plane as { env_id?: string }).env_id;

  try {
    await assert.rejects(
      () => withMockBackend([], () => runTick(policy, { dryRun: true })),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(!/PromUnreachable/.test((err as Error).name));
        return true;
      }
    );
  } finally {
    if (saved !== undefined) process.env.LOG10X_ENV_ID = saved;
  }
});

test('projected_savings_pct is 0..100', async () => {
  const policy = makePolicy({ target_percent: 95, min_delta_pp: 0 });
  process.env.LOG10X_ENV_ID = 'test-env';

  const result = await withMockBackend(
    [
      { pattern: 'h1', service: 's', severity: 'INFO', bytes: 500 * MB },
    ],
    () => runTick(policy, { dryRun: true })
  );

  assert.ok(result.projected_savings_pct >= 0, 'projected_savings_pct must be >= 0');
  assert.ok(result.projected_savings_pct <= 100, 'projected_savings_pct must be <= 100');
});

test('applied_changes always includes all queried patterns', async () => {
  const policy = makePolicy({ target_percent: 50, min_delta_pp: 0 });
  process.env.LOG10X_ENV_ID = 'test-env';

  const rows = [
    { pattern: 'p1', service: 's', severity: 'ERROR', bytes: 1 * GB },
    { pattern: 'p2', service: 's', severity: 'INFO',  bytes: 500 * MB },
    { pattern: 'p3', service: 's', severity: 'DEBUG', bytes: 10 * MB },
  ];

  const result = await withMockBackend(rows, () => runTick(policy, { dryRun: true }));

  assert.equal(result.applied_changes.length, rows.length, 'all rows must appear in applied_changes');
});

// ─── S3 config plane ──────────────────────────────────────────────────────────

// ─── keep every event: rows from an earlier lossy policy ───────────────────────

const MUTES_REL = ['pipelines', 'run', 'receive', 'rate', 'mutes.csv'];
const FUTURE = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
const SEEDED_MUTES = `fieldSet,value\ninfo-1,0:${FUTURE}:drop\ndbg-1,0.1:${FUTURE}:sample\nold-1,0:1:expired\nkept-1,1:${FUTURE}:pass\n`;
const KEEP_BRANCH = 'log10x-recur-keep-every-event';
const STAY_IN_FORCE_READ = /Any sample or drop rows there stay in force; nothing was written\.$/;

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString();
}

/** A config repo with a bare origin and main pushed; mutes.csv seeded when given. */
function seededGitPlane(mutes?: string): { work: string; origin: string } {
  const root = mkdtempSync(pathJoin(tmpdir(), 'log10x-keep-git-'));
  const origin = pathJoin(root, 'origin.git');
  const work = pathJoin(root, 'work');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', work]);
  gitIn(work, 'config', 'user.email', 'test@example.com');
  gitIn(work, 'config', 'user.name', 'test');
  gitIn(work, 'config', 'commit.gpgsign', 'false');
  gitIn(work, 'remote', 'add', 'origin', origin);
  writeFileSync(pathJoin(work, 'README'), 'policy\n');
  if (mutes !== undefined) {
    mkdirSync(pathJoin(work, ...MUTES_REL.slice(0, -1)), { recursive: true });
    writeFileSync(pathJoin(work, ...MUTES_REL), mutes);
  }
  gitIn(work, 'add', '-A');
  gitIn(work, 'commit', '-q', '-m', 'seed');
  gitIn(work, 'push', '-q', 'origin', 'HEAD:main');
  return { work, origin };
}

function keepPolicy(repo: string, rules: string[] = [], strategy = 'direct_push'): Policy {
  return parsePolicyYaml(
    ['reduction:', '  target_percent: 30', ...rules, 'config_plane:', `  repo: ${repo}`, `  commit_strategy: ${strategy}`].join('\n')
  );
}

/** A folder with executable stubs, put first on PATH for the duration of `fn`. */
async function withStubs<T>(stubs: Record<string, string[]>, fn: (bin: string) => Promise<T>): Promise<T> {
  const bin = mkdtempSync(pathJoin(tmpdir(), 'log10x-keep-stub-'));
  for (const [name, lines] of Object.entries(stubs)) {
    writeFileSync(pathJoin(bin, name), ['#!/bin/sh', ...lines].join('\n') + '\n');
    chmodSync(pathJoin(bin, name), 0o755);
  }
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}:${prevPath}`;
  try {
    return await fn(bin);
  } finally {
    process.env.PATH = prevPath;
  }
}

/** Runs the tick with no metrics backend reachable and asserts none was asked for. */
async function keepTick(policy: Policy, dryRun = false) {
  let queried = false;
  _setBackendLoader(async () => {
    queried = true;
    return undefined;
  });
  try {
    return await runTick(policy, { dryRun });
  } finally {
    _resetBackendLoader();
    assert.equal(queried, false, 'a run with nothing to sample or drop reads no metrics');
  }
}

test('default policy: every event kept; the plane is read and nothing is written', async () => {
  const { work, origin } = seededGitPlane();
  process.env.LOG10X_GITOPS_REPO_PATH = work;
  const policy = parsePolicyYaml(
    ['reduction:', '  target_percent: 95', '  min_delta_pp: 0', 'config_plane:', `  repo: ${work}`].join('\n')
  );
  assert.deepEqual(Object.values(policy.severity_rules), ['keep', 'keep', 'keep', 'keep', 'keep', 'keep']);
  const head = gitIn(origin, 'rev-parse', 'main');
  const result = await keepTick(policy);
  assert.equal(result.status, 'no_change');
  assert.equal(result.message, KEEP_EVERY_EVENT_MESSAGE);
  assert.match(result.message, /^Every event kept/);
  assert.equal(result.projected_savings_pct, 0);
  assert.deepEqual(result.applied_changes, []);
  assert.equal(gitIn(origin, 'rev-parse', 'main'), head);
  assert.equal(gitIn(work, 'status', '--porcelain'), '');
});

test('lossyMuteRowsInForce: sample and drop rows that have not expired', () => {
  assert.equal(lossyMuteRowsInForce(SEEDED_MUTES, Math.floor(Date.now() / 1000)), 2);
  assert.equal(lossyMuteRowsInForce('fieldSet,value\n', 0), 0);
});

for (const [name, rules] of [
  ['no severity_rules block', []],
  ['opt-in removed (DEBUG back to keep)', ['  severity_rules:', '    DEBUG: keep']],
] as const) {
  test(`keep every event, git plane, ${name}: earlier sample and drop rows are removed and pushed`, async () => {
    const { work, origin } = seededGitPlane(SEEDED_MUTES);
    process.env.LOG10X_GITOPS_REPO_PATH = work;
    const result = await keepTick(keepPolicy(work, [...rules]));
    assert.equal(result.status, 'applied', result.message);
    assert.equal(result.message, keepEveryEventRemovedMessage(2));
    assert.match(result.message, /^Removed 2 sample or drop rows from mutes\.csv/);
    assert.equal(gitIn(origin, 'show', `main:${MUTES_REL.join('/')}`), 'fieldSet,value\n');
    assert.deepEqual(JSON.parse(gitIn(origin, 'show', 'main:data/action-intent.json')).entries, []);
    assert.equal(readFileSync(pathJoin(work, ...MUTES_REL), 'utf8'), SEEDED_MUTES, 'the checkout is left as it was');
    assert.equal(gitIn(work, 'worktree', 'list').trim().split('\n').length, 1);
  });
}

test('keep every event: a dry run names the rows and writes nothing; no row in force changes nothing', async () => {
  const { work, origin } = seededGitPlane(SEEDED_MUTES);
  process.env.LOG10X_GITOPS_REPO_PATH = work;
  const head = gitIn(origin, 'rev-parse', 'main');
  const dry = await keepTick(keepPolicy(work), true);
  assert.equal(dry.status, 'dry_run');
  assert.match(dry.message, /^dry-run: would remove 2 sample or drop rows from pipelines\/run\/receive\/rate\/mutes\.csv on origin\/main/);
  assert.equal(gitIn(origin, 'rev-parse', 'main'), head);

  const quiet = `fieldSet,value\nold-1,0:1:expired\nkept-1,1:${FUTURE}:pass\n`;
  const plane = seededGitPlane(quiet);
  process.env.LOG10X_GITOPS_REPO_PATH = plane.work;
  const none = await keepTick(keepPolicy(plane.work));
  assert.equal(none.status, 'no_change');
  assert.equal(none.message, KEEP_EVERY_EVENT_MESSAGE);
  assert.equal(gitIn(plane.origin, 'show', `main:${MUTES_REL.join('/')}`), quiet);
});

test('keep every event, git URL plane with no checkout: read_failed, nothing claimed', async () => {
  delete process.env.LOG10X_GITOPS_REPO_PATH;
  delete process.env.LOG10X_GITOPS_REPO;
  const result = await keepTick(keepPolicy(`https://github.com/acme/policy-${Date.now()}`));
  assert.equal(result.status, 'read_failed');
  assert.match(result.message, /^Could not read pipelines\/run\/receive\/rate\/mutes\.csv on origin\/main \(checkout .+\): .+ is not a git checkout of the policy repo \(set LOG10X_GITOPS_REPO_PATH to one\)\./);
  assert.match(result.message, STAY_IN_FORCE_READ);
});

test('keep every event, local plane path that does not exist: read_failed', async () => {
  const missing = pathJoin(mkdtempSync(pathJoin(tmpdir(), 'log10x-keep-missing-')), 'no-such-repo');
  delete process.env.LOG10X_GITOPS_REPO_PATH;
  const result = await keepTick(keepPolicy(missing));
  assert.equal(result.status, 'read_failed');
  assert.match(result.message, new RegExp(`${missing} is not a git checkout of the policy repo`));
  assert.match(result.message, STAY_IN_FORCE_READ);
});

test('keep every event, git plane whose origin cannot be fetched: read_failed', async () => {
  const { work, origin } = seededGitPlane(SEEDED_MUTES);
  gitIn(work, 'remote', 'set-url', 'origin', `${origin}-gone`);
  process.env.LOG10X_GITOPS_REPO_PATH = work;
  const result = await keepTick(keepPolicy(work));
  assert.equal(result.status, 'read_failed');
  assert.match(result.message, /: git fetch of main from origin failed: /);
  assert.match(result.message, STAY_IN_FORCE_READ);
});

test('keep every event, persistent checkout left on another branch with a rewritten file: origin decides', async () => {
  const { work, origin } = seededGitPlane(SEEDED_MUTES);
  gitIn(work, 'checkout', '-q', '-b', 'log10x-recur-1');
  writeFileSync(pathJoin(work, ...MUTES_REL), 'fieldSet,value\n');
  process.env.LOG10X_GITOPS_REPO_PATH = work;
  const result = await keepTick(keepPolicy(work));
  assert.equal(result.status, 'applied', result.message);
  assert.equal(result.message, keepEveryEventRemovedMessage(2));
  assert.equal(gitIn(origin, 'show', `main:${MUTES_REL.join('/')}`), 'fieldSet,value\n');
  assert.equal(gitIn(work, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'log10x-recur-1');
  assert.equal(gitIn(work, 'status', '--porcelain').trim(), `M ${MUTES_REL.join('/')}`);
});

test('keep every event, pr strategy with no GitHub repo: one branch, then waiting for merge', async () => {
  const { work, origin } = seededGitPlane(SEEDED_MUTES);
  process.env.LOG10X_GITOPS_REPO_PATH = work;
  const policy = keepPolicy(work, [], 'pr');
  const head = gitIn(origin, 'rev-parse', 'main');

  const first = await keepTick(policy);
  assert.equal(first.status, 'applied', first.message);
  assert.equal(first.message, keepEveryEventRemovedMessage(2, `on branch ${KEEP_BRANCH}`));
  assert.match(first.message, /^Proposed the removal of 2 sample or drop rows from mutes\.csv on branch log10x-recur-keep-every-event: .* once it is merged/);
  assert.equal(gitIn(origin, 'rev-parse', 'main'), head, 'main is unchanged until the proposal is merged');
  assert.equal(gitIn(origin, 'show', `${KEEP_BRANCH}:${MUTES_REL.join('/')}`), 'fieldSet,value\n');
  const proposed = gitIn(origin, 'rev-parse', KEEP_BRANCH);

  const second = await keepTick(policy);
  assert.equal(second.status, 'applied');
  assert.equal(
    second.message,
    `The removal of sample or drop rows from mutes.csv is already proposed (branch ${KEEP_BRANCH} on origin) and waits to be merged; ` +
      'no new proposal was made. The 2 sample or drop rows on main stay in force until it is merged.'
  );
  assert.equal(gitIn(origin, 'rev-parse', KEEP_BRANCH), proposed);

  writeFileSync(pathJoin(work, 'README'), 'policy v2\n');
  gitIn(work, 'commit', '-q', '-am', 'move main');
  gitIn(work, 'push', '-q', 'origin', 'HEAD:main');
  const third = await keepTick(policy);
  assert.equal(third.message, keepEveryEventRemovedMessage(2, `on branch ${KEEP_BRANCH}`), 'a branch behind main is proposed again');
  assert.equal(gitIn(origin, 'rev-parse', `${KEEP_BRANCH}^`), gitIn(origin, 'rev-parse', 'main'));
});

test('keep every event, pr strategy on a GitHub repo: an open pull request is not opened again', async () => {
  const { work, origin } = seededGitPlane(SEEDED_MUTES);
  process.env.LOG10X_GITOPS_REPO_PATH = work;
  const policy = keepPolicy('https://github.com/acme/policy', [], 'pr');
  await withStubs(
    {
      gh: [
        'echo "$@" >> "$(dirname "$0")/gh.log"',
        'case "$2" in',
        '  list) [ -f "$(dirname "$0")/open" ] && echo https://github.com/acme/policy/pull/7; exit 0 ;;',
        '  create) touch "$(dirname "$0")/open"; echo https://github.com/acme/policy/pull/7; exit 0 ;;',
        'esac',
        'exit 1',
      ],
    },
    async (bin) => {
      const first = await keepTick(policy);
      assert.equal(first.status, 'applied', first.message);
      assert.equal(first.message, keepEveryEventRemovedMessage(2, 'in pull request https://github.com/acme/policy/pull/7'));
      assert.match(readFileSync(pathJoin(bin, 'gh.log'), 'utf8'), /pr create --repo acme\/policy --base main --head log10x-recur-keep-every-event/);
      assert.equal(gitIn(origin, 'show', `${KEEP_BRANCH}:${MUTES_REL.join('/')}`), 'fieldSet,value\n');

      const second = await keepTick(policy);
      assert.match(second.message, /^The removal of sample or drop rows from mutes\.csv is already proposed \(https:\/\/github\.com\/acme\/policy\/pull\/7\) and waits to be merged/);
      assert.equal(readFileSync(pathJoin(bin, 'gh.log'), 'utf8').match(/pr create/g)?.length, 1);
    }
  );
});

test('keep every event: a rejected push reports error and says the rows stay in force', async () => {
  const { work, origin } = seededGitPlane(SEEDED_MUTES);
  writeFileSync(pathJoin(origin, 'hooks', 'pre-receive'), '#!/bin/sh\necho "push refused" >&2\nexit 1\n');
  chmodSync(pathJoin(origin, 'hooks', 'pre-receive'), 0o755);
  process.env.LOG10X_GITOPS_REPO_PATH = work;
  const result = await keepTick(keepPolicy(work));
  assert.equal(result.status, 'error');
  assert.match(result.message, /^Could not write the removal of 2 sample or drop rows to pipelines\/run\/receive\/rate\/mutes\.csv on origin\/main/);
  assert.match(result.message, /The 2 sample or drop rows stay in force\.$/);
  assert.equal(gitIn(origin, 'show', `main:${MUTES_REL.join('/')}`), SEEDED_MUTES);
  assert.equal(readFileSync(pathJoin(work, ...MUTES_REL), 'utf8'), SEEDED_MUTES);
  assert.equal(gitIn(work, 'worktree', 'list').trim().split('\n').length, 1);
});

/** An aws stub: `mode` selects the reply to a read of mutes.csv (rows: seed-mutes.csv beside it); uploads land beside it unless `failUpload`. */
function awsStub(mode: 'rows' | 'missing' | 'denied', failUpload = false): string[] {
  return [
    'dir="$(dirname "$0")"',
    'echo "$@" >> "$dir/aws.log"',
    'case "$3" in',
    '  s3://*)',
    mode === 'rows'
      ? '    cp "$dir/seed-mutes.csv" "$4"; exit 0 ;;'
      : mode === 'missing'
        ? '    echo "fatal error: An error occurred (404) when calling the HeadObject operation: Key not found" >&2; exit 1 ;;'
        : '    echo "fatal error: An error occurred (AccessDenied) when calling the GetObject operation: Access Denied" >&2; exit 1 ;;',
    failUpload
      ? '  *) echo "upload failed: An error occurred (AccessDenied) when calling the PutObject operation: Access Denied" >&2; exit 1 ;;'
      : '  *) cp "$3" "$dir/uploaded-$(basename "$4")"; exit 0 ;;',
    'esac',
  ];
}

test('keep every event, s3 plane: earlier sample and drop rows are removed and uploaded', async () => {
  delete process.env.LOG10X_GITOPS_REPO_PATH;
  await withStubs({ aws: awsStub('rows') }, async (bin) => {
    writeFileSync(pathJoin(bin, 'seed-mutes.csv'), SEEDED_MUTES);
    const result = await keepTick(keepPolicy(`s3://keep-bucket/cfg-${Date.now()}`));
    assert.equal(result.status, 'applied', result.message);
    assert.equal(result.message, keepEveryEventRemovedMessage(2));
    assert.equal(readFileSync(pathJoin(bin, 'uploaded-mutes.csv'), 'utf8'), 'fieldSet,value\n');
    assert.deepEqual(JSON.parse(readFileSync(pathJoin(bin, 'uploaded-action-intent.json'), 'utf8')).entries, []);
  });
});

test('keep every event, s3 plane with no mutes.csv: no_change', async () => {
  delete process.env.LOG10X_GITOPS_REPO_PATH;
  await withStubs({ aws: awsStub('missing') }, async (bin) => {
    const result = await keepTick(keepPolicy('s3://keep-bucket/cfg'));
    assert.equal(result.status, 'no_change');
    assert.equal(result.message, KEEP_EVERY_EVENT_MESSAGE);
    assert.equal(readFileSync(pathJoin(bin, 'aws.log'), 'utf8').trim().split('\n').length, 1);
  });
});

test('keep every event, s3 plane read denied: read_failed, nothing written', async () => {
  delete process.env.LOG10X_GITOPS_REPO_PATH;
  await withStubs({ aws: awsStub('denied') }, async (bin) => {
    const result = await keepTick(keepPolicy('s3://keep-bucket/cfg'));
    assert.equal(result.status, 'read_failed');
    assert.match(result.message, /^Could not read s3:\/\/keep-bucket\/cfg\/pipelines\/run\/receive\/rate\/mutes\.csv: fatal error: An error occurred \(AccessDenied\)/);
    assert.match(result.message, STAY_IN_FORCE_READ);
    assert.ok(!existsSync(pathJoin(bin, 'uploaded-mutes.csv')));
  });
});

test('keep every event, s3 plane upload denied: error, the rows stay in force', async () => {
  delete process.env.LOG10X_GITOPS_REPO_PATH;
  await withStubs({ aws: awsStub('rows', true) }, async (bin) => {
    writeFileSync(pathJoin(bin, 'seed-mutes.csv'), SEEDED_MUTES);
    const result = await keepTick(keepPolicy('s3://keep-bucket/cfg'));
    assert.equal(result.status, 'error');
    assert.match(result.message, /^Could not write the removal of 2 sample or drop rows to s3:\/\/keep-bucket\/cfg\/pipelines\/run\/receive\/rate\/mutes\.csv: upload failed: .*PutObject/);
    assert.match(result.message, /The 2 sample or drop rows stay in force\.$/);
  });
});

test('isS3ConfigPlane: s3 URIs only', () => {
  assert.ok(isS3ConfigPlane('s3://bucket/prefix'));
  assert.ok(!isS3ConfigPlane('https://github.com/acme/cfg'));
  assert.ok(!isS3ConfigPlane('/local/path'));
});

test('s3 plane: applied tick uploads state with the aws CLI instead of git', async () => {
  // A fake `aws` on PATH records every invocation: downloads (s3:// source)
  // fail as "no prior state", uploads succeed and are logged.
  const fakeBin = pathJoin(tmpdir(), `log10x-fake-aws-${Date.now()}`);
  mkdirSync(fakeBin, { recursive: true });
  const callLog = pathJoin(fakeBin, 'calls.log');
  writeFileSync(
    pathJoin(fakeBin, 'aws'),
    [
      '#!/bin/sh',
      `echo "$@" >> "${callLog}"`,
      'case "$3" in',
      '  s3://*) exit 1 ;;',   // download: no prior state
      '  *) exit 0 ;;',        // upload: accepted
      'esac',
    ].join('\n')
  );
  chmodSync(pathJoin(fakeBin, 'aws'), 0o755);

  const prevPath = process.env.PATH;
  const prevRepo = process.env.LOG10X_GITOPS_REPO_PATH;
  delete process.env.LOG10X_GITOPS_REPO_PATH;
  process.env.PATH = `${fakeBin}:${prevPath}`;
  process.env.LOG10X_ENV_ID = 'test-env';

  try {
    const policy = makePolicy({
      target_percent: 95,
      min_delta_pp: 0,
      config_plane: { repo: 's3://test-bucket/log10x-config', commit_strategy: 'direct_push' },
    });
    // makePolicy sets LOG10X_GITOPS_REPO_PATH — clear it so the s3 staging
    // path is exercised end to end.
    delete process.env.LOG10X_GITOPS_REPO_PATH;

    const result = await withMockBackend(
      [{ pattern: 'noisy_pattern', service: 'worker', severity: 'DEBUG', bytes: 1 * GB }],
      () => runTick(policy, { dryRun: false })
    );

    assert.equal(result.status, 'applied', `expected applied; got ${result.status}: ${result.message}`);
    const calls = readFileSync(callLog, 'utf8');
    assert.ok(
      calls.includes('s3://test-bucket/log10x-config/pipelines/run/receive/rate/mutes.csv'),
      'the mute mutes.csv must be uploaded to the plane'
    );
    assert.ok(
      calls.includes('s3://test-bucket/log10x-config/data/action-intent.json'),
      'action-intent.json must be uploaded to the plane'
    );
  } finally {
    process.env.PATH = prevPath;
    if (prevRepo !== undefined) process.env.LOG10X_GITOPS_REPO_PATH = prevRepo;
  }
});

// ─── budget_gb_monthly thermostat ─────────────────────────────────────────────

test('budget: over the line cuts only the overage, biggest first', async () => {
  // 24h lookback → the monthly budget scales by 24/720 = 1/30.
  // Rows total 30 decimal GB in the window; budget 450 GB/mo → 15 GB window
  // line → 15 GB of overage must move.
  const policy = makePolicy({ budget_gb_monthly: 450 });
  process.env.LOG10X_ENV_ID = 'test-env';

  const result = await withMockBackend(
    [
      { pattern: 'hash-big', service: 'api', severity: 'INFO', bytes: 20_000_000_000 },
      { pattern: 'hash-mid', service: 'api', severity: 'INFO', bytes: 6_000_000_000 },
      { pattern: 'hash-small', service: 'api', severity: 'INFO', bytes: 4_000_000_000 },
    ],
    () => runTick(policy, { dryRun: true })
  );

  const big = result.applied_changes.find((d) => d.pattern_hash === 'hash-big');
  assert.ok(big && big.action !== 'pass', 'the biggest pattern carries the cut');
  const small = result.applied_changes.find((d) => d.pattern_hash === 'hash-small');
  assert.ok(small, 'small pattern present');
  assert.equal(small!.action, 'pass', 'under-the-line remainder passes');
  assert.ok(small!.reason.includes('GB/mo budget'), small!.reason);
});

test('budget: already under the line passes everything (thermostat idle)', async () => {
  // 10 GB in the window = 300 GB/mo pace, well under a 1200 GB/mo budget.
  const policy = makePolicy({ budget_gb_monthly: 1200 });
  process.env.LOG10X_ENV_ID = 'test-env';

  const result = await withMockBackend(
    [
      { pattern: 'hash-a', service: 'api', severity: 'INFO', bytes: 6_000_000_000 },
      { pattern: 'hash-b', service: 'api', severity: 'INFO', bytes: 4_000_000_000 },
    ],
    () => runTick(policy, { dryRun: true })
  );

  assert.ok(result.applied_changes.every((d) => d.action === 'pass'),
    `expected all pass, got ${result.applied_changes.map((d) => d.action).join(',')}`);
});

// ─── run report ───────────────────────────────────────────────────────────────

test('writeRunReport: the applied tick leaves an audit artifact in the repo', () => {
  const repoPath = pathJoin(tmpdir(), `log10x-report-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(repoPath, { recursive: true });
  const policy = makePolicy({ target_percent: 40, target_services: ['payments'] });
  const decisions = [
    { pattern_hash: 'h1', service: 'payments', severity: 'INFO', bytes: 9 * GB, share_pct: 60, action: 'drop' as const, reason: 'severity INFO is set to drop in policy.yaml' },
    { pattern_hash: 'h2', service: 'payments', severity: 'ERROR', bytes: 6 * GB, share_pct: 40, action: 'pass' as const, reason: 'severity ERROR is kept' },
  ];
  writeRunReport(repoPath, policy, decisions, 15 * GB, 38.2, 1, 5.1);
  const latest = readFileSync(pathJoin(repoPath, 'reports', 'latest.md'), 'utf8');
  assert.ok(latest.includes('cut 40% of lookback volume'), latest);
  assert.ok(latest.includes('payments'), latest);
  assert.ok(latest.includes('1 drop'), latest);
  assert.ok(latest.includes('INFO drop, DEBUG drop; every other severity kept'), latest);
  assert.ok(latest.includes('38.2%'), latest);
  assert.ok(latest.includes('Rollback: revert this commit'), latest);
  assert.ok(latest.includes('h1'), latest);
});

test('writeRunReport: budget policies state the standing line as the goal', () => {
  const repoPath = pathJoin(tmpdir(), `log10x-report-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(repoPath, { recursive: true });
  const policy = makePolicy({ budget_gb_monthly: 2000 });
  writeRunReport(repoPath, policy, [], 0, 0, 0, 0);
  const latest = readFileSync(pathJoin(repoPath, 'reports', 'latest.md'), 'utf8');
  assert.ok(latest.includes('keep ingest under 2000 GB/mo (standing line)'), latest);
});
