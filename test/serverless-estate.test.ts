/**
 * Coverage for the serverless (Lambda + OTel extension) estate path:
 *
 *   1. lambdaOtelExtensionRecipe emits the three-part pairing (collector
 *      splice, engine env, execution-environment declaration) with the
 *      loopback ports, the routeState routing, and the airgapped guard.
 *   2. lambdaEstateCdkConstruct emits the read-modify-write Coralogix
 *      custom resource (never a blind PUT) and the CreateLogGroup
 *      auto-subscription rule.
 *   3. executeAdviseInstall branches to the serverless plan when the
 *      snapshot says estateShape='serverless' — the advice path is no
 *      longer k8s-gated.
 */

import './helpers/no-aws.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { lambdaOtelExtensionRecipe } from '../src/lib/offload-recipes.js';
import { lambdaEstateCdkConstruct } from '../src/lib/cdk-recipes.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pocFromLocalSchema } from '../src/tools/poc-from-local.js';
import { putSnapshot } from '../src/lib/discovery/snapshot-store.js';
import { SNAPSHOT_SCHEMA_VERSION, type DiscoverySnapshot } from '../src/lib/discovery/types.js';
import { executeAdviseInstall } from '../src/tools/advise-install.js';
import type { Environments } from '../src/lib/environments.js';

test('lambdaOtelExtensionRecipe: three parts, loopback pairing, routeState routing', () => {
  const r = lambdaOtelExtensionRecipe({ region: 'us-east-1', bucket: 'acme-offload' });

  // collector splice: both loopback hops + routing on the log attribute
  assert.ok(r.collector.body.includes('127.0.0.1:4317'));
  assert.ok(r.collector.body.includes('127.0.0.1:24225'));
  assert.ok(r.collector.body.includes('attributes["routeState"] == "offload"'));
  assert.ok(r.collector.body.includes('context: log'));
  // the fold serves the OFFLOAD slice (awss3 marshaler: body needs tenx_hash
  // in the body); the TCO policy matches the NESTED keypath — measured live,
  // the OTLP exporter wraps records under logRecord and a flat $d.routeState
  // compiles to "keypath does not exist" and tiers nothing
  assert.ok(r.collector.body.includes('transform/tenx-fold'));
  assert.ok(
    r.collector.placementNote.includes('$d.logRecord.attributes.routeState'),
    'placement note must carry the nested keypath this path requires'
  );
  assert.ok(
    r.collector.prerequisites.some((p) => p.includes('$d.logRecord.attributes.routeState')),
    'prerequisites must state the nested policy keypath'
  );
  assert.ok(
    !r.collector.prerequisites.some((p) => /dpxl[^]*?<v1> \$d\.routeState ==/.test(p)),
    'the flat keypath must not be presented as the policy expression on this path'
  );
  assert.ok(r.collector.body.includes('acme-offload'));

  // engine env: offload marker + hash + the airgapped guard
  assert.ok(r.engine.body.includes('outputOffload=true'));
  assert.ok(r.engine.body.includes('symbolMessageHashField=tenx_hash'));
  assert.ok(r.engine.body.includes('TENX_AIRGAPPED=true'));

  // execution environment: extensions-api lifecycle, shutdown drain warning
  assert.ok(r.executionEnvironment.body.includes('/2020-01-01/extension/register'));
  assert.ok(r.executionEnvironment.body.includes('SHUTDOWN'));
  // the layer is public (tenx-receive / tenx-receive-arm64, 1.1.68+); versions differ by region
  const pre = r.executionEnvironment.prerequisites.join(' ');
  assert.ok(!/not published/i.test(pre), 'the layer is public; the plan must not say otherwise');
  assert.match(pre, /doc\.log10x\.com\/engine\/launcher\/extension\//);
  assert.ok(pre.includes('tenx-receive-arm64'));
  assert.ok(r.executionEnvironment.body.includes('arn:aws:lambda:us-east-1:351939435334:layer:tenx-receive:'));
});

test('lambdaOtelExtensionRecipe: collector splice defines each top-level key once', () => {
  // A second top-level `exporters:` (a "merge marker") made the pasted file
  // fail to load: the collector's YAML parser rejects duplicate mapping keys.
  const r = lambdaOtelExtensionRecipe({ region: 'us-east-1', bucket: 'acme-offload' });
  const top = r.collector.body.split('\n').filter((l) => /^[a-z]+:/.test(l)).map((l) => l.split(':')[0]);
  assert.deepEqual(top, [...new Set(top)], `duplicate top-level keys: ${top.join(', ')}`);
});

test('lambdaOtelExtensionRecipe: no bucket -> offload pipeline stays commented', () => {
  const r = lambdaOtelExtensionRecipe({ region: 'us-east-1' });
  assert.ok(r.collector.body.includes('# logs/tenx-offload'));
  assert.ok(!r.collector.body.includes('s3_bucket: undefined'));
});

test('lambdaEstateCdkConstruct: read-modify-write TCO + CreateLogGroup rule', () => {
  const cdk = lambdaEstateCdkConstruct({ region: 'us-east-1', coralogixRegion: 'us2' });
  // the real endpoint on the REGIONAL host, and merge-by-name (no blind PUT)
  assert.ok(cdk.body.includes('/mgmt/openapi'));
  assert.ok(cdk.body.includes('log-policies/v1'));
  assert.ok(cdk.body.includes('replaces the ENTIRE ordered policy list'));
  assert.ok(cdk.body.includes('.filter(p => p.name !== process.env.POLICY_NAME)'));
  // The PUT contract, measured live on the v5 API: GET entries are flat and
  // must be TRANSLATED (a verbatim re-PUT 400s on "unknown field id"), and
  // logRules sits BESIDE policy in each item, never inside it.
  assert.ok(cdk.body.includes('function toPutItem'));
  assert.ok(cdk.body.includes('logRules: { dpxlExpression:'));
  // the nested keypath — the flat $d.routeState tiers nothing on this path
  assert.ok(cdk.body.includes('$d.logRecord.attributes.routeState'));
  assert.ok(!cdk.body.includes('"<v1> $d.routeState'));
  // CloudWatch remainder: per-group subscription + new-group rule
  assert.ok(cdk.body.includes('SubscriptionFilter'));
  assert.ok(cdk.body.includes("eventName: ['CreateLogGroup']"));
  // engine env travels with attach()
  assert.ok(cdk.body.includes("addEnvironment('TENX_AIRGAPPED', 'true')"));
});

function serverlessSnapshot(id: string): DiscoverySnapshot {
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    snapshotId: id,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    kubectl: {
      available: false,
      error: 'no cluster',
      namespaces: [],
      probedNamespaces: [],
      forwarders: [],
      helmReleases: [],
      log10xApps: [],
      storageClasses: [],
      ingressClasses: [],
      serviceAccountIrsa: [],
      backendAgents: [],
    },
    aws: {
      available: true,
      region: 'us-east-1',
      s3Buckets: [],
      sqsQueues: [],
      cwLogGroups: [
        { name: '/aws/lambda/checkout', subscriptionFilters: [] },
      ],
      lambda: {
        available: true,
        truncated: false,
        functionsWithOtelExtension: 3,
        functions: [],
      },
    },
    recommendations: {
      suggestedNamespace: 'logging',
      alreadyInstalled: {},
      estateShape: 'serverless',
      existingForwarder: 'otel-collector',
      serverless: {
        functionCount: 4,
        functionsWithOtelExtension: 3,
        logGroupsSubscribed: 0,
        logGroupsUnsubscribed: 1,
      },
    },
    probeLog: [],
  };
}

test('advise_install: serverless snapshot short-circuits the k8s wizard', async () => {
  const snap = serverlessSnapshot('snap-serverless-test');
  putSnapshot(snap);
  const out = await executeAdviseInstall(
    { snapshot_id: 'snap-serverless-test', license_source: 'signin' },
    {} as Environments
  );
  const data = out.data as Record<string, unknown>;
  assert.equal(data.mode, 'serverless_plan');
  assert.equal(data.ok, true);
  assert.equal(data.function_count, 4);
  const md = String(data.markdown);
  assert.ok(md.includes('127.0.0.1:4317'));
  assert.ok(md.includes('CoralogixTcoPolicies') || md.includes('coralogixMonitoringRecipe'));
  // no helm anywhere on this path
  assert.ok(!/helm upgrade/i.test(md));
});

/**
 * The MCP boundary itself, not the tool function below it.
 *
 * Measured 2026-08-10 by driving the real server over stdio in a no-egress
 * container: `log10x_poc_from_local` advertised `paths` in its schema, the
 * agent sent it, and the tool answered "source file requires paths" — the
 * hand-written destructure in the registration dropped it. That made the
 * serverless / no-cluster POC path unreachable through the MCP interface,
 * and the unit suite could not see it because every other test calls
 * executePocFromLocal() directly, below the boundary that lost the field.
 *
 * This pins the registration against its own schema: every property the
 * tool advertises must be threaded, or a future hand-written destructure
 * silently drops another one.
 */
test('poc_from_local registration threads every advertised schema key', async () => {
  // Tests run from test-build/, so resolve the source through cwd rather
  // than import.meta.url (which points into the build output).
  const src = await readFile(join(process.cwd(), 'src', 'index.ts'), 'utf8');
  const start = src.indexOf("registerLog10xTool('log10x_poc_from_local'");
  assert.ok(start > 0, 'registration not found');
  const block = src.slice(start, src.indexOf('registerLog10xTool(', start + 10));

  const advertised = Object.keys(pocFromLocalSchema);
  const missing = advertised.filter((key) => !new RegExp(`\\b${key}\\s*:`).test(block));

  assert.deepEqual(
    missing,
    [],
    `these schema keys are advertised but never passed through the registration: ${missing.join(', ')}`
  );
});

/**
 * Per-pattern on Lambda is a real capability and the construct has to wire it,
 * or the plan promises rows the function cannot honour. Measured on a real
 * function with the discriminating design (two interleaved patterns, mute one,
 * keep the other, observe routeState per pattern): the muted pattern was
 * drop-marked 132/150 (the rest is the 0.1 retention floor) while its sibling
 * passed 150/150.
 *
 * The key field is message_pattern — symbolMessage does not exist in this
 * composition and yields an empty fieldSetKey, which silently retains
 * everything. This test pins the correct field so the regression cannot
 * come back quietly.
 *
 * It is gated on muteFile because the layer must have been built with a mute
 * file (that build also raises the lookup retain and prepends the header row
 * the lookup consumes as line 1 — without either the receiver silently
 * ignores some or all of the file, which is worse than not offering the
 * feature).
 */
test('lambdaEstateCdkConstruct: attach() wires per-pattern only when a mute file is given', () => {
  const cdk = lambdaEstateCdkConstruct({ region: 'us-east-1', coralogixRegion: 'us2' });
  assert.ok(cdk.body.includes('muteFile?: string'), 'the prop must be declarable');
  assert.ok(cdk.body.includes('if (this.muteFile)'), 'wiring must be gated, not unconditional');
  assert.ok(cdk.body.includes('@run/receive/rate'), 'the rate module must reach TENX_RECEIVE_APPS');
  assert.ok(cdk.body.includes("addEnvironment('rateReceiverFieldNames', 'message_pattern')"));
  assert.ok(
    !cdk.body.includes("'symbolMessage'"),
    'symbolMessage must not be emitted: the field does not exist in this composition and an empty fieldSetKey retains everything silently'
  );
  assert.ok(cdk.body.includes("addEnvironment('rateReceiverLookupFile', this.muteFile)"));
  // read-only fs: without this the log4j appender kills pipeline launch
  assert.ok(cdk.body.includes("addEnvironment('TENX_LOG_PATH', '/tmp/tenx/')"));
});

// The public layer carries no licence file. A function with no licence env
// runs the built-in Free tier; a TENX_LICENSE_FILE naming a missing
// file stops the engine, so neither the recipe nor the construct sets one.
test('serverless: no licence env by default; TENX_LICENSE_KEY licenses a function', () => {
  const r = lambdaOtelExtensionRecipe({ region: 'us-east-1', bucket: 'acme-offload' });
  assert.ok(!/^TENX_LICENSE_FILE=/m.test(r.engine.body), 'the engine env must not point at a licence file');
  const pre = r.executionEnvironment.prerequisites.join(' ');
  assert.match(pre, /Without TENX_LICENSE_KEY each function runs the engine's built-in Free tier \(up to 10 nodes, no expiry, airgapped\)/);

  const cdk = lambdaEstateCdkConstruct({ region: 'us-east-1', coralogixRegion: 'us2' });
  assert.ok(!cdk.body.includes("addEnvironment('TENX_LICENSE_FILE'"), 'the construct must not set TENX_LICENSE_FILE');
  assert.ok(cdk.body.includes("if (this.licenseKey) fn.addEnvironment('TENX_LICENSE_KEY', this.licenseKey)"));
  assert.ok(cdk.body.includes('ssm.StringParameter.valueForStringParameter'));
  assert.ok(cdk.body.includes('aws_ssm as ssm'));
});
