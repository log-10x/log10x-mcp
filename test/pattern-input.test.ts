/** Pattern tools send only known pattern names or hashes to the metrics backend. */
import './helpers/no-aws.js';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnvironments, type EnvConfig } from '../src/lib/environments.js';
import { isPatternIdentity, isPatternOrServiceName, matchPatternNames } from '../src/lib/pattern-input.js';
import { fetchReporterPatternStats } from '../src/lib/retriever-fidelity.js';
import { executeBackfillMetric } from '../src/tools/backfill-metric.js';
import { executeDependencyCheck } from '../src/tools/dependency-check.js';
import { executeEventLookup } from '../src/tools/event-lookup.js';
import { executeInvestigate } from '../src/tools/investigate.js';
import { executeMetricOverlay } from '../src/tools/metric-overlay.js';
import { executeMetricsThatMoved } from '../src/tools/metrics-that-moved.js';
import { executePatternDetail } from '../src/tools/pattern-detail.js';
import { executePatternExamples } from '../src/tools/pattern-examples.js';
import { executePatternMitigate } from '../src/tools/pattern-mitigate.js';
import { executeRankByShapeSimilarity } from '../src/tools/rank-by-shape-similarity.js';
import { executeTrend } from '../src/tools/trend.js';

const METRICS = 'http://metrics.test:9090';
const KNOWN = 'Payment_Gateway_Timeout_order';
const PARTIAL = 'Gateway Timeout';
const DATABASE = 'Failed_to_connect_to_database';
const OPPOSITE = 'Failed to disconnect from database';
const JSON_LINE = '{"level":"error","zebrafish":"RAW-SENTINEL-1234","walnut":"quokka/marzipan"}';
const LINE = '2026-12-30T10:11:12Z ERROR "zebrafish" walnut: RAW-SENTINEL-1234 {quokka} /marzipan';
const WORDS = ['RAW-SENTINEL-1234', 'SENTINEL', '1234', 'zebrafish', 'walnut', 'quokka', 'marzipan'];
const WORDS_ONLY = 'zebrafish walnut RAW-SENTINEL-1234 quokka marzipan';

const ENV_KEYS = ['HOME', 'LOG10X_METRICS_BACKEND_KIND', 'LOG10X_METRICS_URL', 'LOG10X_API_KEY', 'LOG10X_CUSTOMER_METRICS_URL', 'ELASTIC_URL',
  '__SAVE_LOG10X_RETRIEVER_URL__', '__SAVE_LOG10X_RETRIEVER_BUCKET__'];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const realFetch = globalThis.fetch;
const home = mkdtempSync(join(tmpdir(), 'pattern-input-'));
/** An empty Elasticsearch, so the pattern_examples search completes. */
let siemBodies = '';
const siem = createServer((req, res) => {
  req.on('data', (d) => (siemBodies += d));
  res.setHeader('content-type', 'application/json');
  res.setHeader('x-elastic-product', 'Elasticsearch');
  res.end(JSON.stringify({ hits: { total: { value: 0 }, hits: [] } }));
});
let sent: string[] = [];
let namesFail = false;
let names: string[] = [];
let env: EnvConfig;

before(async () => {
  process.env.HOME = home;
  process.env.LOG10X_METRICS_BACKEND_KIND = 'prometheus';
  process.env.LOG10X_METRICS_URL = METRICS;
  process.env.LOG10X_CUSTOMER_METRICS_URL = METRICS;
  await new Promise<void>((r) => siem.listen(0, '127.0.0.1', r));
  process.env.__SAVE_LOG10X_RETRIEVER_URL__ = 'http://retriever.test:8080';
  process.env.__SAVE_LOG10X_RETRIEVER_BUCKET__ = 'example-bucket';
  delete process.env.LOG10X_API_KEY;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const headers = JSON.stringify([...req.headers]);
    const body = await req.text();
    sent.push(`${decodeURIComponent(req.url.replace(/\+/g, ' '))}\n${headers}\n${decodeURIComponent(body.replace(/\+/g, ' '))}`);
    const listing = req.url.includes('/label/');
    if (listing && namesFail) return new Response('down', { status: 503 });
    const data = listing
      ? (req.url.includes('message_pattern') ? names : [])
      : { resultType: 'vector', result: [] };
    return new Response(JSON.stringify({ status: 'success', data }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const envs = await loadEnvironments();
  env = envs.default!;
});

after(() => {
  siem.closeAllConnections();
  siem.close();
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  sent = [];
  siemBodies = '';
  namesFail = false;
  names = [KNOWN, 'Cart_item_added', DATABASE];
});

const anchor = (text: string) => ({ anchor_type: 'log10x_pattern' as const, anchor: text, candidates: ['http_requests_total'], timeRange: '1h' });
/* eslint-disable @typescript-eslint/no-explicit-any */
const TOOLS: Array<[string, (text: string) => Promise<unknown>]> = [
  ['event_lookup', (t) => executeEventLookup({ pattern: t }, env)],
  ['investigate', (t) => executeInvestigate({ starting_point: t, depth: 'shallow', use_bytes: false } as any, env)],
  ['pattern_trend', (t) => executeTrend({ pattern: t, timeRange: '1h' }, env)],
  ['pattern_detail', (t) => executePatternDetail({ pattern: t, include_samples: false })],
  ['pattern_mitigate', (t) => executePatternMitigate({ pattern: t } as any)],
  ['dependency_check', (t) => executeDependencyCheck({ pattern: t, vendor: 'datadog' } as any)],
  ['pattern_examples', async (t) => {
    process.env.ELASTIC_URL = `http://127.0.0.1:${(siem.address() as AddressInfo).port}`;
    try {
      return await executePatternExamples({ pattern: t, timeRange: '1h', vendor: 'elasticsearch' } as any, env);
    } finally {
      delete process.env.ELASTIC_URL;
    }
  }],
  ['backfill_metric', (t) => executeBackfillMetric({ pattern: t, metric_name: 'm', destination: 'datadog', from: 'now-1h', dry_run: true } as any, env)],
  ['metric_overlay', (t) => executeMetricOverlay(anchor(t) as any, env)],
  ['metrics_that_moved', (t) => executeMetricsThatMoved(anchor(t) as any, env)],
  ['rank_by_shape_similarity', (t) => executeRankByShapeSimilarity(anchor(t) as any, env)],
  ['retriever fidelity', (t) => fetchReporterPatternStats(env, `tenx_user_pattern=="${t.replace(/"/g, '')}"`)],
];

/** The tool's reply, or its error text. */
async function run(fn: () => Promise<unknown>): Promise<string> {
  try {
    return JSON.stringify(await fn()) ?? '';
  } catch (e) {
    return String((e as Error).message);
  }
}

function assertNoWords(text: string, where: string): void {
  for (const w of WORDS) assert.ok(!text.toLowerCase().includes(w.toLowerCase()), `${where} carries "${w}"`);
}

const LOOKUP = TOOLS.map(([n]) => n).filter((n) =>
  !['pattern_mitigate', 'dependency_check', 'backfill_metric', 'retriever fidelity'].includes(n));
const EXACT = ['pattern_mitigate', 'dependency_check', 'backfill_metric'];
const tool = (name: string) => TOOLS.find(([n]) => n === name)![1];
const queries = () => sent.filter((s) => !s.includes('/label/'));

for (const [name, call] of TOOLS) {
  test(`${name}: unmatched text never reaches the metrics backend`, async () => {
    for (const text of [LINE, WORDS_ONLY, JSON_LINE]) {
      const reply = await run(() => call(text));
      assertNoWords(sent.join('\n'), `${name} request`);
      assertNoWords(reply, `${name} reply`);
    }
    assert.ok(sent.some((s) => s.includes('/label/message_pattern/')), `${name} did not reach the name check`);
    namesFail = true;
    await run(() => call(WORDS_ONLY));
    assertNoWords(sent.join('\n'), `${name} request with names unavailable`);
  });

  test(`${name}: a known name is queried as given, with no match note`, async () => {
    const reply = await run(() => call(KNOWN));
    assert.doesNotMatch(reply, /Matched to pattern/);
    assert.ok(!sent.some((s) => s.includes('/label/message_pattern/')), `${name} listed names for a name`);
    if (name !== 'backfill_metric') assert.ok(sent.some((s) => s.includes(KNOWN)), `${name} sent no query for the name`);
  });

  test(`${name}: text with the opposite meaning is not matched`, async () => {
    const reply = await run(() => call(OPPOSITE));
    assert.ok(!sent.some((s) => s.includes('Failed')), sent.join('\n'));
    assert.ok(!reply.includes(DATABASE), reply);
  });
}

for (const name of [...LOOKUP, ...EXACT]) {
  test(`${name}: the display form is matched, and the reply says so`, async () => {
    const reply = await run(() => tool(name)(KNOWN.replace(/_/g, ' ')));
    if (name === 'backfill_metric') {
      assert.ok(reply.includes(KNOWN), reply); // the archive search refuses any name, by that name
      return;
    }
    assert.ok(queries().some((s) => s.includes(KNOWN)), sent.join('\n'));
    assert.ok(reply.includes(`Matched to pattern ${KNOWN}.`), reply);
    assert.ok(reply.includes(`"matched_pattern":"${KNOWN}"`), reply);
  });
}

for (const name of LOOKUP) {
  test(`${name}: part of one name is matched; part of several returns them`, async () => {
    const reply = await run(() => tool(name)(PARTIAL));
    assert.ok(queries().some((s) => s.includes(KNOWN)), sent.join('\n'));
    assert.ok(reply.includes(`Matched to pattern ${KNOWN}.`), reply);

    names = [KNOWN, 'Gateway_Timeout_retry'];
    sent = [];
    const several = await run(() => tool(name)(PARTIAL));
    assert.deepEqual(queries(), []);
    assert.ok(several.includes(`"candidate_patterns":["Gateway_Timeout_retry","${KNOWN}"]`), several);
  });
}

for (const name of EXACT) {
  test(`${name}: part of a name is not matched`, async () => {
    const reply = await run(() => tool(name)(PARTIAL));
    assert.match(reply, /anchor_not_found/);
    assert.deepEqual(queries(), []);
  });
}

test('event_lookup: a partial name with spaces finds the pattern', async () => {
  names = ['Charge_request_received_amount_currency_userId'];
  const reply = await run(() => executeEventLookup({ pattern: 'Charge request' }, env));
  assert.match(reply, /Matched to pattern Charge_request_received_amount_currency_userId\./);
});

test('investigate: a service name is queried as given, even when a pattern looks like it', async () => {
  names = ['payment_service_started'];
  for (const service of ['payment-service', 'Acme.Web.Api', 'team/checkout']) {
    for (const fail of [false, true]) {
      sent = [];
      namesFail = fail;
      const reply = await run(() => tool('investigate')(service));
      assert.ok(queries().some((s) => s.includes(`tenx_user_service="${service}"`)), sent.join('\n'));
      assert.doesNotMatch(reply, /payment_service_started|Matched to pattern/);
    }
  }
});

test('a valid hash is used and the text beside it is not sent', async () => {
  const both = { pattern_hash: 'AAAbbb111cc', pattern: WORDS_ONLY };
  for (const call of [
    () => executeEventLookup(both, env),
    () => executeTrend({ ...both, timeRange: '1h' }, env),
    () => executePatternDetail({ ...both, include_samples: false }),
  ]) {
    sent = [];
    await run(call);
    assert.ok(sent.some((s) => s.includes('AAAbbb111cc')), sent.join('\n'));
    assertNoWords(sent.join('\n'), 'request');
  }
});

test('free text in a hash argument is not sent', async () => {
  await run(() => executeEventLookup({ pattern_hash: LINE }, env));
  await run(() => executeTrend({ pattern_hash: LINE, timeRange: '1h' }, env));
  await run(() => executePatternDetail({ pattern_hash: LINE, include_samples: false }));
  await run(() => executePatternExamples({ pattern_hash: LINE, timeRange: '1h' } as any, env));
  assertNoWords(sent.join('\n'), 'hash request');
});

test('pattern_examples: unmatched words still search the log analyzer', async () => {
  await run(() => tool('pattern_examples')(WORDS_ONLY));
  for (const w of ['zebrafish', 'walnut', 'quokka']) assert.ok(siemBodies.includes(w), siemBodies);
  assert.deepEqual(queries(), []);
});

test('a refused text points to log10x_resolve_batch, and a short list of names is disclosed', async () => {
  const reply = await run(() => executeEventLookup({ pattern: LINE }, env));
  assert.match(reply, /anchor_not_found/);
  assert.match(reply, /log10x_resolve_batch/);
  assert.doesNotMatch(reply, /only recent patterns/);
  for (const kind of ['datadog', 'log10x_demo', 'elastic_metrics']) {
    const limited = { ...env, metricsBackend: { kind, endpoint: METRICS, listLabelValues: async () => names } } as unknown as EnvConfig;
    assert.match(await run(() => executeEventLookup({ pattern: LINE }, limited)), /covers only recent patterns: for another one, pass the exact pattern name or hash/);
  }
});

test('part of a name matched in a short list says other patterns may hold the text', async () => {
  const note = `Matched to pattern ${KNOWN}. The list of names covers only recent patterns, so another pattern may also contain this text.`;
  const full = env;
  for (const name of LOOKUP) assert.doesNotMatch(await run(() => tool(name)(PARTIAL)), /only recent patterns/, name);
  process.env.LOG10X_METRICS_BACKEND_KIND = 'log10x_demo';
  process.env.LOG10X_LICENSE_JWT = 'test-license';
  try {
    env = (await loadEnvironments()).default!;
    assert.equal(env.metricsBackend.kind, 'log10x_demo');
    for (const name of LOOKUP) {
      assert.ok((await run(() => tool(name)(PARTIAL))).includes(note), name);
      assert.doesNotMatch(await run(() => tool(name)(KNOWN.replace(/_/g, ' '))), /only recent patterns/, name);
    }
  } finally {
    env = full;
    process.env.LOG10X_METRICS_BACKEND_KIND = 'prometheus';
    delete process.env.LOG10X_LICENSE_JWT;
  }
});

test('identity and service shapes', () => {
  for (const s of [KNOWN, 'kafka', 'Ab3-_9xYz01', 'template_38924ebe1000f1a0']) assert.ok(isPatternIdentity(s), s);
  for (const s of ['two words', 'payment-service', 'a{b}', 'a.b', '~abc', '', 'template_user-bob-password-hunter2-and-more-free-text']) assert.ok(!isPatternIdentity(s), s);
  for (const s of ['payment-service', 'Acme.Web.Api', 'team/checkout', 'a'.repeat(120)]) assert.ok(isPatternOrServiceName(s), s);
  for (const s of ['two words', JSON_LINE, 'a=b', 'a:b', `a-${'b'.repeat(100)}`]) assert.ok(!isPatternOrServiceName(s), s);
});

test('matchPatternNames: exact, display form, whole words, case', () => {
  const all = ['Payment_Gateway_Timeout', 'login ok $', 'disconnect_to_database'];
  assert.deepEqual(matchPatternNames('login ok $', all, 'exact'), ['login ok $']);
  assert.deepEqual(matchPatternNames('Payment Gateway_Timeout', all, 'exact'), ['Payment_Gateway_Timeout']);
  assert.deepEqual(matchPatternNames('payment gateway timeout', all, 'lookup'), []);
  assert.deepEqual(matchPatternNames('connect to database', all, 'lookup'), []);
  assert.deepEqual(matchPatternNames(' _ ', all, 'lookup'), []);
});
