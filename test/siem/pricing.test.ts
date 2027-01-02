import '../helpers/no-aws.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_ANALYZER_COST_PER_GB,
  SIEM_DISPLAY_NAMES,
  getAnalyzerCostForSiem,
} from '../../src/lib/siem/pricing.js';

test('all 11 SIEMs have pricing defined', () => {
  const ids = Object.keys(DEFAULT_ANALYZER_COST_PER_GB).sort();
  assert.deepEqual(ids, [
    'azure-monitor',
    'clickhouse',
    'cloudwatch',
    'coralogix',
    'datadog',
    'elastic-serverless',
    'elasticsearch',
    'gcp-logging',
    'opensearch',
    'splunk',
    'sumo',
  ]);
});

test('opensearch shares the $1.00 infrastructure default, labelled a default, not a list price', () => {
  assert.equal(DEFAULT_ANALYZER_COST_PER_GB.opensearch, 1);
  assert.equal(DEFAULT_ANALYZER_COST_PER_GB.opensearch, DEFAULT_ANALYZER_COST_PER_GB.elasticsearch);
  assert.equal(getAnalyzerCostForSiem('opensearch'), 1);
});

test('pricing matches vendors.json values for the primary SIEMs', () => {
  // Source of truth: config/comsite/PRICING.md (per CLAUDE.md) + dotcom/comsite
  // vendors.json — both put Sumo Logic at $2.50. (A prior version of this test and
  // pricing.ts both carried a stale 0.25 with a comment that misquoted vendors.json.)
  assert.equal(DEFAULT_ANALYZER_COST_PER_GB.splunk, 6);
  assert.equal(DEFAULT_ANALYZER_COST_PER_GB.datadog, 2.5);
  assert.equal(DEFAULT_ANALYZER_COST_PER_GB.elasticsearch, 1);
  assert.equal(DEFAULT_ANALYZER_COST_PER_GB.cloudwatch, 0.5);
  assert.equal(DEFAULT_ANALYZER_COST_PER_GB['azure-monitor'], 2.3);
  assert.equal(DEFAULT_ANALYZER_COST_PER_GB['gcp-logging'], 0.5);
  assert.equal(DEFAULT_ANALYZER_COST_PER_GB.sumo, 2.5);
});

test('every SIEM has a human-readable display name', () => {
  for (const id of Object.keys(DEFAULT_ANALYZER_COST_PER_GB)) {
    assert.ok(
      SIEM_DISPLAY_NAMES[id as keyof typeof SIEM_DISPLAY_NAMES]?.length > 0,
      `${id} missing display name`
    );
  }
});

test('getAnalyzerCostForSiem respects override', () => {
  assert.equal(getAnalyzerCostForSiem('splunk'), 6);
  assert.equal(getAnalyzerCostForSiem('splunk', 12.5), 12.5);
});

test('getAnalyzerCostForSiem falls back to default for invalid override', () => {
  assert.equal(getAnalyzerCostForSiem('datadog', 0), 2.5);
  assert.equal(getAnalyzerCostForSiem('datadog', -1), 2.5);
  assert.equal(getAnalyzerCostForSiem('datadog', NaN), 2.5);
});
