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
import { isPatternIdentity, matchPatternName } from '../src/lib/pattern-input.js';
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
const LINE = '2026-12-30T10:11:12Z ERROR "zebrafish" walnut: RAW-SENTINEL-1234 {quokka} /marzipan';
const WORDS = ['RAW-SENTINEL-1234', 'SENTINEL', '1234', 'zebrafish', 'walnut', 'quokka', 'marzipan'];
const MATCHING_LINE = '2026-12-30T10:11:12Z ERROR Payment Gateway Timeout order=981723';

const ENV_KEYS = ['HOME', 'LOG10X_METRICS_BACKEND_KIND', 'LOG10X_METRICS_URL', 'LOG10X_API_KEY', 'LOG10X_CUSTOMER_METRICS_URL', 'ELASTIC_URL'];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const realFetch = globalThis.fetch;
const home = mkdtempSync(join(tmpdir(), 'pattern-input-'));
/** An empty Elasticsearch, so the pattern_examples search completes. */
const siem = createServer((_req, res) => {
  res.setHeader('content-type', 'application/json');
  res.setHeader('x-elastic-product', 'Elasticsearch');
  res.end(JSON.stringify({ hits: { total: { value: 0 }, hits: [] } }));
});
let sent: string[] = [];
let namesFail = false;
let env: EnvConfig;

before(async () => {
  process.env.HOME = home;
  process.env.LOG10X_METRICS_BACKEND_KIND = 'prometheus';
  process.env.LOG10X_METRICS_URL = METRICS;
  process.env.LOG10X_CUSTOMER_METRICS_URL = METRICS;
  await new Promise<void>((r) => siem.listen(0, '127.0.0.1', r));
  delete process.env.LOG10X_API_KEY;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const headers = JSON.stringify([...req.headers]);
    const body = await req.text();
    sent.push(`${decodeURIComponent(req.url.replace(/\+/g, ' '))}\n${headers}\n${decodeURIComponent(body.replace(/\+/g, ' '))}`);
    const names = req.url.includes('/label/');
    if (names && namesFail) return new Response('down', { status: 503 });
    const data = names
      ? (req.url.includes('message_pattern') ? [KNOWN, 'Cart_item_added'] : ['payment-service'])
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
  namesFail = false;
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

for (const [name, call] of TOOLS) {
  test(`${name}: an unmatched line never reaches the metrics backend`, async () => {
    for (const text of [LINE, 'zebrafish walnut RAW-SENTINEL-1234 quokka marzipan']) {
      const reply = await run(() => call(text));
      assertNoWords(sent.join('\n'), `${name} request`);
      assertNoWords(reply, `${name} reply`);
    }
    namesFail = true;
    await run(() => call(LINE));
    assertNoWords(sent.join('\n'), `${name} request with names unavailable`);
  });

  test(`${name}: a known name is queried as given`, async () => {
    await run(() => call(KNOWN));
    if (name === 'backfill_metric') return; // needs a retriever before any query
    assert.ok(sent.some((s) => s.includes(KNOWN)), `${name} sent no query for the name`);
    assert.ok(!sent.some((s) => s.includes('/label/message_pattern/')), `${name} listed names for a name`);
  });
}

for (const name of ['event_lookup', 'investigate', 'pattern_trend', 'pattern_detail', 'metrics_that_moved']) {
  test(`${name}: a line that matches a known name queries that name only`, async () => {
    const call = TOOLS.find(([n]) => n === name)![1];
    await run(() => call(MATCHING_LINE));
    const queries = sent.filter((s) => !s.includes('/label/'));
    assert.ok(queries.some((s) => s.includes(KNOWN)), sent.join('\n'));
    assert.ok(!sent.some((s) => s.includes('981723') || s.includes('Payment Gateway')));
  });
}

test('free text in a hash argument is not sent', async () => {
  await run(() => executeEventLookup({ pattern_hash: LINE }, env));
  await run(() => executeTrend({ pattern_hash: LINE, timeRange: '1h' }, env));
  await run(() => executePatternDetail({ pattern_hash: LINE, include_samples: false }));
  await run(() => executePatternExamples({ pattern_hash: LINE, timeRange: '1h' } as any, env));
  assertNoWords(sent.join('\n'), 'hash request');
});

test('a refused line points to log10x_resolve_batch', async () => {
  const reply = await run(() => executeEventLookup({ pattern: LINE }, env));
  assert.match(reply, /anchor_not_found/);
  assert.match(reply, /log10x_resolve_batch/);
});

test('investigate accepts a hyphenated service name the backend knows', async () => {
  await run(() => executeInvestigate({ starting_point: 'payment-service', depth: 'shallow', use_bytes: false } as any, env));
  assert.ok(sent.some((s) => !s.includes('/label/') && s.includes('payment-service')));
});

test('names and hashes are identities; other text is not', () => {
  for (const s of [KNOWN, 'kafka', 'Ab3-_9xYz01']) assert.ok(isPatternIdentity(s), s);
  for (const s of ['two words', 'payment-service', 'a{b}', '']) assert.ok(!isPatternIdentity(s), s);
});

test('matchPatternName: exact, display form, token overlap, tie, no match', () => {
  const names = ['Payment_Gateway_Timeout', 'Cart_item_added', 'disk_full_node_a1', 'disk_full_node_b1'];
  assert.equal(matchPatternName('Payment Gateway Timeout', names), 'Payment_Gateway_Timeout');
  assert.equal(matchPatternName('ERROR payment gateway timeout id=42', names), 'Payment_Gateway_Timeout');
  assert.equal(matchPatternName('disk full node', names), undefined);
  assert.equal(matchPatternName(LINE, names), undefined);
});
