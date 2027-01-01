/**
 * log10x_configure_engine end to end with the stub backend: the default plan
 * keeps every line, and each debug or synthetic row states what the engine
 * does with those lines. The engine applies one action to each service
 * (actions.csv and caps.csv), so a debug row takes its service's action, and
 * on a tier_down service a row at or under the busiest kept row stays in the
 * index.
 */
import './helpers/no-aws.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import {
  executeConfigureEngine,
  _tierDefaultsForService,
  mergeActionRows,
  renderActionsCsv,
} from '../src/tools/configure-engine.js';
import { makeStubBackend, makeFakeEnv } from './helpers/fake-env.js';

const GB = 1_000_000_000;

let prevEnvId: string | undefined;
before(() => {
  prevEnvId = process.env.LOG10X_ENV_ID;
  process.env.LOG10X_ENV_ID = 'e1';
});
after(() => {
  if (prevEnvId === undefined) delete process.env.LOG10X_ENV_ID;
  else process.env.LOG10X_ENV_ID = prevEnvId;
});

interface Pat {
  severity: string;
  /** GB over the 7-day window. */
  gb: number;
  /** Millions of events over the 7-day window. */
  mEvents: number;
  container?: string;
}

interface Row {
  pattern_hash: string;
  pattern: string;
  container: string;
  action: string;
  reason: string;
  saved_dollars_monthly: number;
  cap_bytes_per_window: number;
}

interface ServiceRow {
  service: string;
  chosen_action: string;
  limit_lines_per_day?: number | null;
  moved_statements?: number;
  statement?: string;
}

/**
 * One configure_engine run on a stub estate. `ratio` is a measured compaction
 * ratio (optimized / input bytes) for every container; omitted, the static band
 * applies.
 */
async function run(
  destination: string,
  pats: Pat[],
  extra: Record<string, unknown> = {},
  ratio?: number
) {
  const containers = [...new Set(pats.map((p) => p.container ?? 'api'))];
  const bytes = pats.map((p, i) => ({
    metric: {
      tenx_hash: `h${i}`,
      message_pattern: `pattern ${p.severity.toLowerCase()} ${i} $`,
      severity_level: p.severity,
      k8s_container: p.container ?? 'api',
    },
    value: p.gb * GB,
  }));
  const events = pats.map((p, i) => ({
    metric: { tenx_hash: `h${i}`, k8s_container: p.container ?? 'api' },
    value: p.mEvents * 1e6,
  }));
  const stub = makeStubBackend({
    instant: [
      { match: 'all_events_summaryVolume_total', series: events },
      {
        match: 'emitted_events_optimized_size_total',
        series: ratio === undefined ? [] : containers.map((c) => ({ metric: { k8s_container: c }, value: ratio * 100 * GB })),
      },
      {
        match: /sum by \(k8s_container\)\s*\(increase\(all_events_summaryBytes_total/,
        series: ratio === undefined ? [] : containers.map((c) => ({ metric: { k8s_container: c }, value: 100 * GB })),
      },
      { match: 'all_events_summaryBytes_total', series: bytes },
    ],
  });
  const args = {
    service: 'api',
    containers,
    destination,
    delivery: 'stdout_only',
    read_only: true,
    check_dependencies: false,
    ...extra,
  };
  const envelope = async (view: string) => {
    const out = await executeConfigureEngine({ ...args, view } as never, makeFakeEnv(stub));
    assert.notEqual(typeof out, 'string', String(out).slice(0, 200));
    // A JSON round trip gives the plain shape the client reads.
    return JSON.parse(JSON.stringify(out));
  };
  const detail = await envelope('detail');
  const summary = await envelope('summary');
  const payload = detail.data.payload;
  const rows: Row[] = payload.per_pattern_rows;
  return {
    payload,
    rows,
    row: (severity: string) => {
      const r = rows.find((x) => x.pattern.startsWith(`pattern ${severity.toLowerCase()} `));
      assert.ok(r, `no ${severity} row`);
      return r;
    },
    services: payload.per_service_summary as ServiceRow[],
    warnings: detail.warnings as string[],
    actionMix: summary.data.payload.action_mix as Record<string, number>,
    prCommand: payload.pr_command as string | null,
    csvDiff: payload.csv_diff as string,
    feasible: payload.checks?.feasible as boolean | undefined,
  };
}

/** The action-intent.json entry the PR writes for one pattern hash. */
function intentAction(prCommand: string | null, hash: string): string | undefined {
  assert.ok(prCommand, 'no pr_command rendered');
  const m = prCommand.match(new RegExp(`"pattern_hash":\\s*"${hash}"[^}]*?"action":\\s*"([a-z_]+)"`));
  return m?.[1];
}

test('_tierDefaultsForService: debug and synthetic take the service action unless they are pass, sample or drop', () => {
  const base = { error: 'pass', standard: 'compact', debug: 'compact', synthetic: 'tier_down' } as const;
  assert.deepEqual(_tierDefaultsForService(base, 'offload'), { ...base, debug: 'offload', synthetic: 'offload' });
  assert.deepEqual(_tierDefaultsForService(base, 'drop'), { ...base, debug: 'drop', synthetic: 'drop' });
  assert.deepEqual(_tierDefaultsForService(base, undefined), base);
  for (const own of ['pass', 'sample', 'drop'] as const) {
    const d = _tierDefaultsForService({ ...base, debug: own }, 'compact');
    assert.equal(d.debug, own);
  }
});

test('Datadog: a debug row is tier_down and the default plan samples and drops nothing', async () => {
  const r = await run(
    'datadog',
    [
      { severity: 'INFO', gb: 10, mEvents: 10 },
      { severity: 'ERROR', gb: 5, mEvents: 5 },
      { severity: 'DEBUG', gb: 8, mEvents: 8 },
      { severity: 'TRACE', gb: 7, mEvents: 7 },
    ],
    { target_percent: 60 }
  );
  assert.equal(r.row('DEBUG').action, 'tier_down');
  assert.equal(r.services[0].chosen_action, 'tier_down');
  assert.equal(r.actionMix.drop ?? 0, 0);
  assert.equal(r.actionMix.sample ?? 0, 0);
  assert.ok(r.actionMix.tier_down > 0, JSON.stringify(r.actionMix));
  assert.equal(r.payload.action_default_resolution.effective.debug, 'tier_down');
});

test('Splunk: a service auto picks offload, and its debug rows, summary, warnings and intent say offload', async () => {
  // Measured compaction of 20% (ratio 0.8) is under the worth-it line, so auto picks offload.
  const r = await run(
    'splunk',
    [
      { severity: 'INFO', gb: 10, mEvents: 10 },
      { severity: 'ERROR', gb: 5, mEvents: 5 },
      { severity: 'DEBUG', gb: 8, mEvents: 8 },
    ],
    { target_percent: 60 },
    0.8
  );
  const debug = r.row('DEBUG');
  assert.equal(r.services[0].chosen_action, 'offload');
  assert.equal(debug.action, 'offload');
  assert.match(debug.reason, /compact resolved to offload, the action of service api/);
  assert.equal(r.actionMix.compact ?? 0, 0, JSON.stringify(r.actionMix));
  // Offload acts on the whole service, the ERROR statement included.
  assert.match(r.services[0].statement ?? '', /these 3 statements/);
  assert.match(r.row('ERROR').reason, /this statement included/);
  assert.ok(!r.warnings.some((w) => /compact ratio/.test(w)), r.warnings.join('\n'));
  assert.equal(r.payload.action_default_resolution.effective.debug, 'offload');
  assert.equal(intentAction(r.prCommand, debug.pattern_hash), 'offload');
});

test('an explicit standard=drop drops the debug rows of that service, and the rows say so', async () => {
  const r = await run(
    'splunk',
    [
      { severity: 'INFO', gb: 10, mEvents: 10 },
      { severity: 'ERROR', gb: 5, mEvents: 5 },
      { severity: 'DEBUG', gb: 8, mEvents: 8 },
    ],
    { target_percent: 60, action_defaults: { standard: 'drop' } }
  );
  const debug = r.row('DEBUG');
  assert.equal(r.services[0].chosen_action, 'drop');
  assert.equal(debug.action, 'drop');
  assert.match(r.services[0].statement ?? '', /every statement is dropped/);
  assert.equal(r.payload.action_default_resolution.effective.debug, 'drop');
  assert.equal(intentAction(r.prCommand, debug.pattern_hash), 'drop');
});

test('tier_down: a quiet debug row stays in the index and does not pull the limit down to the busiest kept row', async () => {
  const r = await run(
    'datadog',
    [
      { severity: 'INFO', gb: 10, mEvents: 10 },
      { severity: 'ERROR', gb: 9, mEvents: 9 },
      { severity: 'DEBUG', gb: 8, mEvents: 8 },
    ],
    { target_percent: 40 }
  );
  const debug = r.row('DEBUG');
  assert.equal(debug.action, 'pass');
  assert.match(debug.reason, /at or under the service limit/);
  assert.equal(debug.saved_dollars_monthly, 0);
  const svc = r.services[0];
  // ERROR runs at 9M events a week (1,285,714 a day), INFO at 10M: the limit
  // sits at their geometric mean, above the ERROR statement.
  const errorPerDay = 9e6 / 7;
  const infoPerDay = 10e6 / 7;
  assert.equal(Math.round(svc.limit_lines_per_day ?? 0), Math.round(Math.sqrt(errorPerDay * infoPerDay)));
  assert.ok((svc.limit_lines_per_day ?? 0) > errorPerDay);
  assert.equal(svc.moved_statements, 1);
  assert.match(svc.statement ?? '', /this one statement, about \$(\d+) a month/);
  const usd = Number((svc.statement ?? '').match(/about \$(\d+) a month/)?.[1]);
  assert.equal(usd, Math.round(r.row('INFO').saved_dollars_monthly));
  assert.ok(!JSON.stringify(r.payload).includes('no limit separates'));
});

test('tier_down: a quiet standard row stays in the index the same way', async () => {
  const r = await run(
    'datadog',
    [
      { severity: 'INFO', gb: 10, mEvents: 10 },
      { severity: 'ERROR', gb: 9, mEvents: 9 },
      { severity: 'INFO', gb: 8, mEvents: 8 },
    ],
    { target_percent: 40 }
  );
  const moved = r.rows.filter((x) => x.action === 'tier_down');
  assert.equal(moved.length, 1);
  assert.equal(r.services[0].moved_statements, 1);
  assert.ok(!JSON.stringify(r.payload).includes('no limit separates'));
});

test('an explicit debug=compact on Datadog resolves to tier_down and the row reason says so', async () => {
  const r = await run(
    'datadog',
    [
      { severity: 'INFO', gb: 10, mEvents: 10 },
      { severity: 'ERROR', gb: 5, mEvents: 5 },
      { severity: 'DEBUG', gb: 8, mEvents: 8 },
    ],
    { target_percent: 60, action_defaults: { debug: 'compact' } }
  );
  const debug = r.row('DEBUG');
  assert.equal(debug.action, 'tier_down');
  assert.match(debug.reason, /compact resolved to tier_down/);
  assert.equal(r.payload.action_default_resolution.requested.debug, 'compact');
  assert.equal(r.payload.action_default_resolution.effective.debug, 'tier_down');
});

test('no did-not-fire warning for the debug or synthetic default when the tier has no patterns', async () => {
  const r = await run(
    'splunk',
    [
      { severity: 'INFO', gb: 10, mEvents: 10 },
      { severity: 'ERROR', gb: 5, mEvents: 5 },
    ],
    { target_percent: 30 }
  );
  assert.ok(!r.warnings.some((w) => /action_defaults\.(debug|synthetic)/.test(w)), r.warnings.join('\n'));
  assert.deepEqual(r.payload.action_default_resolution.unused_defaults, []);
});

/** Lines the PR adds to caps.csv and actions.csv for one container. */
function engineRows(r: { csvDiff: string; prCommand: string | null }, container: string) {
  const caps = r.csvDiff.split('\n').filter((l) => l.startsWith(`+${container},`));
  const actions = [...(r.prCommand ?? '').matchAll(new RegExp(`^${container},[a-z_]+`, 'gm'))].map((m) => m[0]);
  return { caps, actions };
}

test('tier_down: the walk routes a service busiest first, so a large debug statement routes alone', async () => {
  // INFO 10 GB, INFO 9 GB and DEBUG 20 GB; 30% of 39 GB is 11.7 GB, so the
  // DEBUG statement alone reaches the target and both INFO statements stay.
  const r = await run(
    'datadog',
    [
      { severity: 'INFO', gb: 10, mEvents: 10 },
      { severity: 'INFO', gb: 9, mEvents: 9 },
      { severity: 'DEBUG', gb: 20, mEvents: 20 },
    ],
    { target_percent: 30 }
  );
  assert.equal(r.feasible, true);
  assert.deepEqual(r.rows.filter((x) => x.action === 'tier_down').map((x) => x.pattern), [r.row('DEBUG').pattern]);
  const svc = r.services[0];
  assert.equal(svc.moved_statements, 1);
  // The limit sits between the busier INFO statement (10M a week) and DEBUG (20M a week).
  assert.equal(Math.round(svc.limit_lines_per_day ?? 0), Math.round(Math.sqrt((10e6 / 7) * (20e6 / 7))));
  assert.ok(!r.payload.human_summary?.includes('Cannot hit'));
});

test('tier_down: error statements stay, so a service led by its error statement routes nothing and another service carries the target', async () => {
  // Container a: ERROR 9 GB above INFO 8 GB, so no limit routes the INFO
  // statement without the ERROR one. Container b: INFO 5 GB, 22.7% of 22 GB.
  const r = await run(
    'datadog',
    [
      { severity: 'ERROR', gb: 9, mEvents: 9, container: 'a' },
      { severity: 'INFO', gb: 8, mEvents: 8, container: 'a' },
      { severity: 'INFO', gb: 5, mEvents: 5, container: 'b' },
    ],
    { target_percent: 20 }
  );
  assert.equal(r.feasible, true);
  const routed = r.rows.filter((x) => x.action === 'tier_down');
  assert.deepEqual(routed.map((x) => x.container), ['b']);
  assert.ok(r.rows.filter((x) => x.container === 'a').every((x) => x.action === 'pass'));
  const a = r.services.find((x) => x.service === 'a');
  assert.match(a?.statement ?? '', /a: the plan routes no statement of this service/);
  const b = r.services.find((x) => x.service === 'b');
  assert.match(b?.statement ?? '', /this one statement, about \$36 a month/);
  assert.deepEqual(engineRows(r, 'a'), { caps: [], actions: [] });
  assert.equal(engineRows(r, 'b').actions[0], 'b,tier_down');
});

for (const standard of ['offload', 'drop'] as const) {
  test(`a service the plan leaves untouched gets no engine row (${standard})`, async () => {
    // Splunk: auto picks offload at a measured 20% compaction; explicit drop the other way.
    const r = await run(
      'splunk',
      [
        { severity: 'INFO', gb: 40, mEvents: 40 },
        { severity: 'INFO', gb: 10, mEvents: 10, container: 'web' },
        { severity: 'ERROR', gb: 5, mEvents: 5, container: 'web' },
      ],
      { target_percent: 10, ...(standard === 'drop' ? { action_defaults: { standard: 'drop' } } : {}) },
      standard === 'offload' ? 0.8 : undefined
    );
    assert.equal(r.feasible, true);
    assert.ok(r.rows.filter((x) => x.container === 'web').every((x) => x.action === 'pass'));
    assert.deepEqual(engineRows(r, 'web'), { caps: [], actions: [] });
    assert.equal(engineRows(r, 'api').actions[0], `api,${standard}`);
    const web = r.services.find((x) => x.service === 'web');
    assert.equal(
      web?.statement,
      'web: the plan routes no statement of this service, so it sets no limit or action for it and removes any earlier one.'
    );
    for (const x of r.rows.filter((y) => y.container === 'web')) {
      assert.equal(intentAction(r.prCommand, x.pattern_hash), undefined);
    }
  });
}

test('offload acts on the whole service, and the kept rows of that service say so', async () => {
  const r = await run(
    'splunk',
    [
      { severity: 'INFO', gb: 40, mEvents: 40 },
      { severity: 'ERROR', gb: 5, mEvents: 5 },
    ],
    { target_percent: 30 },
    0.8
  );
  assert.equal(r.row('INFO').action, 'offload');
  assert.match(r.row('ERROR').reason, /every line of service api goes to the offload bucket, this statement included/);
  assert.match(r.services[0].statement ?? '', /every statement goes to the offload bucket\. Today that is these 2 statements/);
});

const BASELINE_CSV = [
  '# target_percent=10',
  '# baseline_monthly_bytes=100000000000',
  '# generated_by=log10x_configure_engine',
  'container,cap',
  'api,7936508::old',
  'web,1::web every statement goes to Flex.',
  '',
].join('\n');

for (const mode of ['configure', 'refresh'] as const) {
  test(`a service in scope that routes nothing loses its earlier caps row (${mode})`, async () => {
    const r = await run(
      'datadog',
      [
        { severity: 'INFO', gb: 40, mEvents: 80 },
        { severity: 'INFO', gb: 10, mEvents: 10 },
        { severity: 'ERROR', gb: 12, mEvents: 10, container: 'web' },
        { severity: 'INFO', gb: 5, mEvents: 10, container: 'web' },
      ],
      mode === 'refresh' ? { mode: 'refresh', current_csv: BASELINE_CSV } : { target_percent: 10, current_csv: BASELINE_CSV }
    );
    assert.equal(r.feasible, true);
    assert.ok(r.rows.filter((x) => x.container === 'web').every((x) => x.action === 'pass'));
    assert.match(r.csvDiff, /^-web,1::web every statement goes to Flex\.$/m);
    assert.ok(!/^\+web,/m.test(r.csvDiff), r.csvDiff);
    assert.match(r.csvDiff, /^\+api,\d+::api any statement above/m);
    assert.ok(!/^web,/m.test(r.prCommand ?? ''), 'the rendered caps.csv and actions.csv carry no web row');
    const web = r.services.find((x) => x.service === 'web');
    assert.match(web?.statement ?? '', /removes any earlier one/);
  });
}

test('actions.csv: a withdrawn service loses its earlier row, other services keep theirs', () => {
  const existing = 'container,action\napi,tier_down::old\nweb,tier_down::old\nother,offload::old\n';
  const actions = renderActionsCsv(['api'], new Map([['api', 'tier_down' as const]]), 'tier_down', existing, 'hard', undefined, ['web']);
  assert.match(actions, /^api,tier_down::/m);
  assert.match(actions, /^other,offload::old$/m);
  assert.ok(!/^web,/m.test(actions), actions);
  const merged = mergeActionRows(existing, 'container,action\napi,tier_down::new\n', ['web']);
  assert.ok(!/^web,/m.test(merged), merged);
  assert.match(merged, /^other,offload::old$/m);
  // A file the plan empties keeps the engine's no-op seed row.
  assert.match(mergeActionRows('container,action\nweb,tier_down::old\n', 'container,action\n', ['web']), /^tenx-seed,pass::/m);
});

test('tier_down: equal-rate rows of one service route together (two services)', async () => {
  const r = await run(
    'datadog',
    [
      { severity: 'INFO', gb: 10, mEvents: 10, container: 'a' },
      { severity: 'INFO', gb: 10, mEvents: 10, container: 'a' },
      { severity: 'INFO', gb: 9, mEvents: 9, container: 'b' },
    ],
    { target_percent: 30 }
  );
  assert.equal(r.feasible, true);
  assert.deepEqual(
    r.rows.filter((x) => x.action === 'tier_down').map((x) => x.container),
    ['a', 'a']
  );
  assert.deepEqual(engineRows(r, 'b'), { caps: [], actions: [] });
});

test('tier_down: equal-rate rows of one service route together (one service)', async () => {
  const r = await run(
    'datadog',
    [
      { severity: 'INFO', gb: 10, mEvents: 10, container: 'a' },
      { severity: 'INFO', gb: 10, mEvents: 10, container: 'a' },
    ],
    { target_percent: 30 }
  );
  assert.equal(r.feasible, true);
  assert.equal(r.rows.filter((x) => x.action === 'tier_down').length, 2);
});

test('tier_down: a row at the rate of a floor-pinned row stays, and another service carries the target', async () => {
  const r = await run(
    'datadog',
    [
      { severity: 'INFO', gb: 10, mEvents: 10, container: 'a' },
      { severity: 'INFO', gb: 10, mEvents: 10, container: 'a' },
      { severity: 'INFO', gb: 9, mEvents: 9, container: 'b' },
    ],
    { target_percent: 30, signal_floor: [{ pattern_hash: 'h1' }] }
  );
  assert.equal(r.feasible, true);
  assert.ok(r.rows.filter((x) => x.container === 'a').every((x) => x.action === 'pass'));
  assert.equal(r.rows.find((x) => x.container === 'b')?.action, 'tier_down');
  assert.deepEqual(engineRows(r, 'a'), { caps: [], actions: [] });
});

test('tier_down: rates that round to the same cap are a tie', async () => {
  const r = await run(
    'datadog',
    [
      { severity: 'INFO', gb: 10.000001, mEvents: 10, container: 'a' },
      { severity: 'INFO', gb: 10, mEvents: 10, container: 'a' },
      { severity: 'INFO', gb: 9, mEvents: 9, container: 'b' },
    ],
    { target_percent: 30 }
  );
  assert.equal(r.feasible, true);
  assert.equal(r.rows.filter((x) => x.container === 'a' && x.action === 'tier_down').length, 2);
});

test('tier_down: the limit for an equal-rate routed group sits below their rate and above the next kept row', async () => {
  const r = await run(
    'datadog',
    [
      { severity: 'INFO', gb: 10, mEvents: 10 },
      { severity: 'INFO', gb: 10, mEvents: 10 },
      { severity: 'ERROR', gb: 4, mEvents: 4 },
    ],
    { target_percent: 30 }
  );
  const routed = r.rows.filter((x) => x.action === 'tier_down');
  assert.equal(routed.length, 2);
  const cap = Number(engineRows(r, 'api').caps[0]?.match(/^\+api,(\d+)::/)?.[1]);
  const kept = r.rows.filter((x) => x.action === 'pass');
  for (const x of routed) assert.ok(x.cap_bytes_per_window > cap);
  for (const x of kept) assert.ok(x.cap_bytes_per_window <= cap);
});
