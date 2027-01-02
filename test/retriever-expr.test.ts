/** Relative times and filters are sent and documented in the forms the Retriever parses. */
import './helpers/no-aws.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeTimeExpression } from '../src/lib/retriever-api.js';
import { timeExprToMs } from '../src/lib/retriever-fidelity.js';
import { buildFieldEqualsFilter } from '../src/lib/retriever-expr.js';
import { normalizeRetrieverSearch, parseRetrieverSearch } from '../src/lib/retriever-search.js';
import type { EnvConfig } from '../src/lib/environments.js';
import { renderPocPattern, type RenderInput } from '../src/lib/poc-report-renderer.js';
import type { PatternConcentration } from '../src/lib/variable-concentration.js';
import { buildNextActions, buildStructuredNextActions } from '../src/tools/resolve-batch.js';
import { retrieverQuerySchema } from '../src/tools/retriever-query.js';
import { executeRetrieverSeries, retrieverSeriesSchema } from '../src/tools/retriever-series.js';
import { backfillMetricSchema } from '../src/tools/backfill-metric.js';

const VALUE = 'a"b\\c';
const FILTER = 'tenant_id == "a\\"b\\\\c"';

test('weeks are sent as days in every relative form', () => {
  assert.equal(normalizeTimeExpression('now-1w'), '$=now("-7d")');
  assert.equal(normalizeTimeExpression('now("-2w")'), '$=now("-14d")');
  assert.equal(normalizeTimeExpression('$=now("-2w")'), '$=now("-14d")');
});

test('seconds, minutes, hours and days are sent unchanged', () => {
  for (const unit of ['s', 'm', 'h', 'd']) {
    assert.equal(normalizeTimeExpression(`now-3${unit}`), `$=now("-3${unit}")`);
    assert.equal(normalizeTimeExpression(`now("-3${unit}")`), `$=now("-3${unit}")`);
  }
});

test('long unit names and upper-case H, D and S are converted', () => {
  const units = { ms: 'ms', milli: 'ms', sec: 's', min: 'm', hour: 'h', day: 'd', S: 's', H: 'h', D: 'd' };
  for (const [unit, sent] of Object.entries(units)) {
    for (const expr of [`now-5${unit}`, `now("-5${unit}")`, `$=now("-5${unit}")`]) {
      assert.equal(normalizeTimeExpression(expr), `$=now("-5${sent}")`);
    }
  }
});

test('months, years and unknown units are refused with the accepted units', () => {
  for (const unit of ['M', 'y', 'mo', 'constructor']) {
    for (const expr of [`now-1${unit}`, `now("-1${unit}")`, `$=now("-1${unit}")`]) {
      assert.throws(() => normalizeTimeExpression(expr), /Unsupported time unit .* upper-case M is not accepted/);
      assert.throws(() => timeExprToMs(expr), /Unsupported time unit/);
    }
  }
});

test('other now forms the Retriever cannot parse are refused', () => {
  for (const expr of ['now-1', 'now("-1h").x', '$=now', 'now-1000000000s']) {
    assert.throws(() => normalizeTimeExpression(expr), /time expression|too large/);
  }
});

test('timeExprToMs accepts every relative form normalizeTimeExpression accepts', () => {
  const now = 1_700_000_000_000;
  for (const expr of ['now', 'now()', '$=now()']) assert.equal(timeExprToMs(expr, now), now);
  for (const expr of ['now-1h', 'now(-1h)', '$=now("-1h")', 'now("-60min")']) {
    assert.equal(timeExprToMs(expr, now), now - 3_600_000);
  }
  assert.equal(timeExprToMs('$=now("-1w")', now), now - 7 * 86_400_000);
  assert.equal(timeExprToMs('now-250ms', now), now - 250);
});

test('retriever_series returns time errors in its envelope', async () => {
  const names = ['__SAVE_LOG10X_RETRIEVER_URL__', '__SAVE_LOG10X_RETRIEVER_BUCKET__'];
  const saved = names.map((n) => process.env[n]);
  process.env[names[0]] = 'http://127.0.0.1:1';
  process.env[names[1]] = 'test-bucket';
  try {
    for (const [from, to, hint] of [
      ['now-1M', 'now', /Unsupported time unit/],
      ['garbage', 'now', /Cannot interpret time expression/],
      ['now()', '$=now("-1w")', /Empty window/],
    ] as const) {
      const out = await executeRetrieverSeries({ search: 'includes(text, "x")', from, to }, {} as EnvConfig);
      const text = JSON.stringify(out);
      assert.match(text, /schema_invalid/);
      assert.match(text, hint);
    }
  } finally {
    names.forEach((n, i) => {
      if (saved[i] === undefined) delete process.env[n];
      else process.env[n] = saved[i];
    });
  }
});

test('plain words in a search keep their backslashes', () => {
  for (const path of ['C:\\temp\\new', 'C:\\Users\\x']) {
    const { search } = normalizeRetrieverSearch(path);
    assert.equal(search, `includes(text, "${path.replace(/\\/g, '\\\\')}")`);
    assert.deepEqual(parseRetrieverSearch(search), [{ field: 'text', value: path }]);
  }
  assert.throws(() => normalizeRetrieverSearch('a\u001bb'), /Invalid search expression: .*control character/);
});

test('a search string reads the five escapes and no other', () => {
  const search = 'includes(text, "a\\"b")';
  assert.equal(normalizeRetrieverSearch(search).search, search);
  assert.deepEqual(parseRetrieverSearch('a=="\\"\\\\\\n\\r\\t"'), [{ field: 'a', value: '"\\\n\r\t' }]);
  assert.throws(() => normalizeRetrieverSearch('includes(text, "C:\\Users")'), /unsupported escape/);
  assert.throws(() => normalizeRetrieverSearch('includes(text, "a\tb")'), /control character/);
});

test('timeExprToMs reads a week as seven days', () => {
  const now = 1_700_000_000_000;
  assert.equal(timeExprToMs('now-1w', now), now - 7 * 86_400_000);
  assert.equal(timeExprToMs('now("-1w")', now), now - 7 * 86_400_000);
});

test('buildFieldEqualsFilter escapes the value and checks the field name', () => {
  assert.equal(buildFieldEqualsFilter('tenant_id', VALUE), FILTER);
  assert.equal(buildFieldEqualsFilter('tenant (inferred)', 'acme'), 'tenant == "acme"');
  for (const name of ['user-id', 'http.code', '1st', 'a b', '', 'this', 'TenXMath', 'TenX (inferred)']) {
    assert.equal(buildFieldEqualsFilter(name, 'x'), undefined);
  }
});

test('buildFieldEqualsFilter writes only the escapes the Retriever reads', () => {
  assert.equal(buildFieldEqualsFilter('f', 'a\nb\rc\td'), 'f == "a\\nb\\rc\\td"');
  assert.equal(buildFieldEqualsFilter('f', '\u00e9 \u{1F600}'), 'f == "\u00e9 \u{1F600}"');
  for (const bad of ['\b', '\f', '\0', '\u001b', '\u007f', '\u0080', '\u009f', '\ud800', '\udc00x']) {
    assert.equal(buildFieldEqualsFilter('f', bad), undefined);
  }
});

function concentration(slotName: string): PatternConcentration {
  return {
    templateHash: 'h1',
    symbolMessage: 'payment_failed',
    template: 'payment failed tenant_id=$',
    count: 10,
    severityDistribution: {},
    maxConcentration: 1,
    slots: [
      {
        slot: 0,
        inferredName: slotName,
        namingConfidence: 'high',
        distinctCount: 1,
        topValues: [{ value: VALUE, count: 10, pct: 1 }],
      },
    ],
  };
}

test('resolve_batch suggests the filter in the prose and the structured action', () => {
  const p = concentration('tenant_id');
  assert.ok(buildNextActions(p).some((a) => a.includes(`filters: [${JSON.stringify(FILTER)}]`)));
  const action = buildStructuredNextActions([p]).find((a) => a.tool === 'log10x_retriever_query');
  assert.deepEqual(action?.args.filters, [FILTER]);
});

test('resolve_batch suggests no Retriever query for a slot name that is not a field name', () => {
  const p = concentration('tenant-id');
  assert.ok(!buildNextActions(p).some((a) => a.includes('log10x_retriever_query')));
  assert.ok(!buildStructuredNextActions([p]).some((a) => a.tool === 'log10x_retriever_query'));
});

test('the pattern report suggests the filter', () => {
  const input: RenderInput = {
    siem: 'splunk',
    window: '7d',
    scope: 'main',
    query: undefined,
    extraction: {
      totalEvents: 100,
      totalBytes: 10_000,
      inputLineCount: 100,
      templaterWallTimeMs: 1,
      executionMode: 'local_cli',
      severityCoverage: 1,
      positionalBindingExact: true,
      inputLinesSubmitted: 0,
      inputLinesAccountedFor: 0,
      patterns: [
        {
          hash: 'h1',
          template: 'INFO paid tenant-id=$ tenant_id=$',
          count: 100,
          bytes: 10_000,
          severity: 'INFO',
          service: 'checkout',
          sampleEvent: 'INFO paid tenant-id=1 tenant_id=2',
          variables: { 'tenant-id': ['1', '2', '3'], tenant_id: [VALUE, 'other'] },
        },
      ],
    },
    targetEventCount: 100,
    pullWallTimeMs: 1,
    templateWallTimeMs: 1,
    reasonStopped: 'target_reached',
    queryUsed: 'search index=main',
    windowHours: 168,
    analyzerCostPerGb: 2.5,
    snapshotId: 'test-retriever-expr',
    startedAt: '2026-04-19T00:00:00Z',
    finishedAt: '2026-04-19T00:00:05Z',
    mcpVersion: '1.0.0',
  };
  const out = renderPocPattern(input, 'h1');
  assert.ok(out.includes(JSON.stringify(FILTER)), out);
});

test('no description or document shows a filter form the Retriever does not parse', () => {
  const unsupported = /===|\bthis\.[a-z_]+\s*[.=!<>]|\bevent\.[a-z_]+\s*[.=!<>]/i;
  const texts: Array<[string, string]> = [];
  for (const [tool, schema] of Object.entries({ retrieverQuerySchema, retrieverSeriesSchema, backfillMetricSchema })) {
    for (const [arg, field] of Object.entries(schema)) texts.push([`${tool}.${arg}`, field.description ?? '']);
    assert.match(schema.filters.description ?? '', /customer_id == "acme-corp"/);
  }
  const manifest = JSON.parse(readFileSync('default-manifest.json', 'utf8')) as {
    tools: Record<string, { description?: string }>;
  };
  for (const tool of ['log10x_retriever_query', 'log10x_retriever_series', 'log10x_backfill_metric', 'log10x_resolve_batch']) {
    assert.ok(manifest.tools[tool]?.description, `${tool} has a manifest description`);
    texts.push([tool, manifest.tools[tool].description ?? '']);
  }
  for (const f of ['README.md', ...readdirSync('docs').map((d) => join('docs', d))]) {
    if (f.endsWith('.md')) texts.push([f, readFileSync(f, 'utf8')]);
  }
  for (const [name, text] of texts) {
    const hit = unsupported.exec(text);
    assert.equal(hit, null, `${name}: ...${hit ? text.slice(Math.max(0, hit.index - 40), hit.index + 40) : ''}`);
  }
});
