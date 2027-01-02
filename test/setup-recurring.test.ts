/**
 * Tests for src/tools/setup-recurring.ts
 *
 * Covers:
 *   1. First call with no args mints a session and asks for target_services.
 *   2. Progressive answer accumulation advances through each question.
 *   3. Confirm step is the last before emit.
 *   4. Full happy path emits policy_yaml + scheduler_manifest + apply_instructions.
 *   5. Envelope shape is schema-valid StructuredOutput.
 *   6. Session TTL: expired session IDs start fresh.
 */

import './helpers/no-aws.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import {
  executeSetupRecurring,
  setupRecurringSchema,
} from '../src/tools/setup-recurring.js';
import { isStructuredOutput, StructuredOutputSchema } from '../src/lib/output-types.js';
import { parsePolicyYaml } from '../src/lib/policy-loader.js';

// ─── helpers ──────────────────────────────────────────────────────────────────

function getData(result: unknown): Record<string, unknown> {
  assert.ok(isStructuredOutput(result), 'expected StructuredOutput');
  return (result as any).data as Record<string, unknown>;
}

/**
 * Drive the wizard through all questions by supplying every answer
 * one at a time. Returns the final emit envelope.
 */
async function driveToEmit(overrides?: {
  scheduler?: string;
  target_percent?: number;
}) {
  // Q1: target_services
  let result = await executeSetupRecurring({
    target_services: ['frontend', 'checkout'],
  });
  let data = getData(result);
  assert.equal(data.mode, 'next_question', 'after target_services should ask next question');
  const session_id = data.session_id as string;

  // Q2: target_percent
  result = await executeSetupRecurring({ session_id, target_percent: overrides?.target_percent ?? 25 });
  data = getData(result);
  assert.equal(data.mode, 'next_question');

  // Q2b: severity_rules
  result = await executeSetupRecurring({ session_id, severity_rules: { DEBUG: 'drop' } });
  data = getData(result);
  assert.equal(data.mode, 'next_question');

  // Q3: schedule
  result = await executeSetupRecurring({ session_id, schedule: 'every-6h' });
  data = getData(result);
  assert.equal(data.mode, 'next_question');

  // Q4: scheduler
  result = await executeSetupRecurring({
    session_id,
    scheduler: (overrides?.scheduler ?? 'github_actions') as any,
  });
  data = getData(result);
  assert.equal(data.mode, 'next_question');

  // Q5: config_plane
  result = await executeSetupRecurring({
    session_id,
    config_plane: 'https://github.com/acme/log10x-config',
  });
  data = getData(result);
  // Should be at the confirm question now.
  assert.equal(data.mode, 'next_question');
  assert.equal(data.question_id, 'confirm', 'should ask for confirm next');

  // Confirm
  result = await executeSetupRecurring({ session_id, confirm: true });
  return result;
}

// ─── tests ────────────────────────────────────────────────────────────────────

test('first call with no args: schema-valid envelope, asks for target_services', async () => {
  const result = await executeSetupRecurring({});
  assert.ok(isStructuredOutput(result), 'must return StructuredOutput');
  StructuredOutputSchema.parse(result);
  const data = getData(result);
  assert.equal(data.mode, 'next_question', 'first call must ask a question');
  assert.equal(data.question_id, 'target_services', 'first question must be target_services');
  assert.ok(typeof data.session_id === 'string' && data.session_id.length > 0, 'session_id must be set');
});

test('session_id is returned on first call and is reused on subsequent calls', async () => {
  const r1 = await executeSetupRecurring({});
  const d1 = getData(r1);
  const session_id = d1.session_id as string;

  const r2 = await executeSetupRecurring({ session_id, target_services: ['svc-a'] });
  const d2 = getData(r2);
  assert.equal(d2.session_id, session_id, 'session_id must be preserved across calls');
});

test('each answer advances to the next question', async () => {
  const r1 = await executeSetupRecurring({ target_services: [] });
  const d1 = getData(r1);
  assert.equal(d1.question_id, 'target_percent', 'after target_services comes target_percent');

  const sid = d1.session_id as string;
  const r2 = await executeSetupRecurring({ session_id: sid, target_percent: 20 });
  const d2 = getData(r2);
  assert.equal(d2.question_id, 'severity_rules', 'after target_percent comes severity_rules');
  assert.match(String(d2.markdown), /Which severities may this job sample or drop/);

  const r2b = await executeSetupRecurring({ session_id: sid, severity_rules: { DEBUG: 'drop' } });
  const d2b = getData(r2b);
  assert.equal(d2b.question_id, 'schedule', 'after severity_rules comes schedule');

  const r3 = await executeSetupRecurring({ session_id: sid, schedule: 'every-12h' });
  const d3 = getData(r3);
  assert.equal(d3.question_id, 'scheduler', 'after schedule comes scheduler');

  const r4 = await executeSetupRecurring({ session_id: sid, scheduler: 'crontab' });
  const d4 = getData(r4);
  assert.equal(d4.question_id, 'config_plane', 'after scheduler comes config_plane');

  const r5 = await executeSetupRecurring({ session_id: sid, config_plane: '/opt/log10x-config' });
  const d5 = getData(r5);
  assert.equal(d5.question_id, 'confirm', 'after config_plane comes confirm');
});

test('next_question envelope has required-next action pointing back to the same tool', async () => {
  const result = await executeSetupRecurring({});
  assert.ok(isStructuredOutput(result));
  const actions = (result as any).actions as unknown[];
  assert.ok(Array.isArray(actions) && actions.length > 0, 'actions must be non-empty');
  const first = actions[0] as Record<string, unknown>;
  assert.equal(first.tool, 'log10x_setup_recurring', 'action tool must be log10x_setup_recurring');
  assert.equal(first.role, 'required-next', 'role must be required-next');
});

test('full happy path with github_actions: emits valid artifacts', async () => {
  const result = await driveToEmit({ scheduler: 'github_actions' });
  assert.ok(isStructuredOutput(result), 'final result must be StructuredOutput');
  StructuredOutputSchema.parse(result);

  const data = getData(result);
  assert.equal(data.mode, 'emit', 'mode must be emit');
  assert.equal(data.ok, true, 'ok must be true on emit');

  assert.ok(typeof data.policy_yaml === 'string' && data.policy_yaml.length > 0, 'policy_yaml must be set');
  assert.ok(typeof data.scheduler_manifest === 'string' && data.scheduler_manifest.length > 0, 'scheduler_manifest must be set');
  assert.equal(data.scheduler_manifest_filename, '.github/workflows/log10x-recurring.yml');
  assert.ok(typeof data.apply_instructions === 'string' && data.apply_instructions.length > 0);
  assert.ok(typeof data.human_summary === 'string' && data.human_summary.length > 0);
  assert.ok(typeof data.markdown === 'string' && data.markdown.length > 0);
});

test('full happy path with k8s_cron: scheduler_manifest_filename is log10x-cronjob.yaml', async () => {
  const result = await driveToEmit({ scheduler: 'k8s_cron' });
  const data = getData(result);
  assert.equal(data.mode, 'emit');
  assert.equal(data.scheduler_manifest_filename, 'log10x-cronjob.yaml');
  const manifest = data.scheduler_manifest as string;
  assert.ok(manifest.includes('kind: CronJob'), 'manifest must include CronJob kind');
});

test('full happy path with crontab: scheduler_manifest_filename is log10x-tick.sh and wrapper_script is set', async () => {
  const result = await driveToEmit({ scheduler: 'crontab' });
  const data = getData(result);
  assert.equal(data.mode, 'emit');
  assert.equal(data.scheduler_manifest_filename, 'log10x-tick.sh');
  assert.ok(
    typeof data.crontab_wrapper_script === 'string' && data.crontab_wrapper_script.length > 0,
    'crontab_wrapper_script must be set for crontab scheduler'
  );
});

test('emit: policy_yaml contains target_percent', async () => {
  const result = await driveToEmit({ target_percent: 42 });
  const data = getData(result);
  const policyYaml = data.policy_yaml as string;
  assert.ok(policyYaml.includes('target_percent: 42'), 'policy_yaml must contain target_percent');
});

test('emit: policy_yaml contains service names', async () => {
  const result = await driveToEmit();
  const data = getData(result);
  const policyYaml = data.policy_yaml as string;
  assert.ok(policyYaml.includes('frontend'), 'policy_yaml must contain service name');
  assert.ok(policyYaml.includes('checkout'), 'policy_yaml must contain service name');
});

test('emit: optional-followup action points to log10x_doctor', async () => {
  const result = await driveToEmit();
  assert.ok(isStructuredOutput(result));
  const actions = (result as any).actions as Array<Record<string, unknown>>;
  const doctor = actions.find((a) => a.tool === 'log10x_doctor');
  assert.ok(doctor, 'emit must suggest log10x_doctor as optional-followup');
  assert.equal(doctor?.role, 'optional-followup');
});

test('all-at-once call: supplying all fields in one call advances to confirm', async () => {
  const result = await executeSetupRecurring({
    target_services: ['api'],
    target_percent: 30,
    severity_rules: { DEBUG: 'drop' },
    schedule: 'daily-03utc',
    scheduler: 'github_actions',
    config_plane: 'https://github.com/acme/log10x-config',
  });
  const data = getData(result);
  // Should be at confirm since everything is set but confirm is still missing.
  assert.equal(data.mode, 'next_question');
  assert.equal(data.question_id, 'confirm');
});

test('all-at-once with confirm: true emits immediately', async () => {
  const result = await executeSetupRecurring({
    target_services: ['api'],
    target_percent: 30,
    severity_rules: { DEBUG: 'drop' },
    schedule: 'daily-03utc',
    scheduler: 'github_actions',
    config_plane: 'https://github.com/acme/log10x-config',
    confirm: true,
  });
  const data = getData(result);
  assert.equal(data.mode, 'emit');
  assert.equal(data.ok, true);
});

test('exceptions are reflected in policy_yaml', async () => {
  const result = await executeSetupRecurring({
    target_services: ['api'],
    target_percent: 30,
    severity_rules: { DEBUG: 'drop' },
    schedule: 'daily-03utc',
    scheduler: 'github_actions',
    config_plane: 'https://github.com/acme/cfg',
    exceptions: ['audit-svc', 'compliance-svc'],
    confirm: true,
  });
  const data = getData(result);
  assert.equal(data.mode, 'emit');
  const policyYaml = data.policy_yaml as string;
  assert.ok(policyYaml.includes('audit-svc'), 'exceptions must appear in policy_yaml');
  assert.ok(policyYaml.includes('compliance-svc'), 'exceptions must appear in policy_yaml');
});

test('min_delta_pp default is 2 when not supplied', async () => {
  const result = await executeSetupRecurring({
    target_services: ['api'],
    target_percent: 30,
    severity_rules: { DEBUG: 'drop' },
    schedule: 'daily-03utc',
    scheduler: 'github_actions',
    config_plane: 'https://github.com/acme/cfg',
    confirm: true,
  });
  const data = getData(result);
  const policyYaml = data.policy_yaml as string;
  assert.ok(policyYaml.includes('min_delta_pp: 2'), 'default min_delta_pp must be 2');
});

test('no severity named: every event kept, nothing emitted; a named one is recorded', async () => {
  const base = {
    target_services: ['api'],
    target_percent: 30,
    schedule: 'daily-03utc',
    scheduler: 'github_actions' as const,
    config_plane: 'https://github.com/acme/cfg',
    confirm: true,
  };
  const asked = getData(await executeSetupRecurring(base));
  assert.equal(asked.question_id, 'severity_rules', 'the wizard asks before it emits');

  for (const goal of [{ target_percent: 30 }, { budget_gb_monthly: 2000 }]) {
    const result = await executeSetupRecurring({ target_services: [], ...goal, severity_rules: {} });
    StructuredOutputSchema.parse(result);
    const kept = getData(result);
    assert.equal(kept.mode, 'nothing_to_schedule');
    assert.equal(kept.policy_yaml, undefined);
    assert.equal(kept.scheduler_manifest, undefined);
    const md = String(kept.markdown);
    assert.match(md, /Every event is kept: nothing to schedule/);
    assert.match(md, /stay in force until a run with no severity set to sample or drop in policy\.yaml reads and rewrites that config plane/);
    assert.match(md, /with `LOG10X_GITOPS_REPO_PATH` set to a checkout of the policy repo, or, on an S3 plane, with credentials that read and write the prefix/);
    for (const way of ['log10x_configure_engine', 'budget_usd_monthly', 'hot_tier_gb', 'rows_per_hour']) {
      assert.ok(md.includes(way), way);
    }
    assert.ok(!/schedule|scheduler/.test(String(kept.question_id ?? '')), 'no further question is asked');
  }

  const lossy = getData(await executeSetupRecurring({ ...base, session_id: asked.session_id as string, severity_rules: { DEBUG: 'drop' } }));
  assert.equal(lossy.mode, 'emit');
  const p = parsePolicyYaml(lossy.policy_yaml as string);
  assert.equal(p.severity_rules.DEBUG, 'drop');
  assert.equal(p.severity_rules.INFO, 'keep');
  assert.match(String(lossy.human_summary), /Set to sample or drop: DEBUG drop/);
});

test('severity_rules: any case is recorded as the policy names it; a label outside the six is refused', async () => {
  const r = getData(await executeSetupRecurring({
    target_services: [], target_percent: 30, severity_rules: { debug: 'drop', Trace: 'sample' },
    schedule: 'daily-03utc', scheduler: 'github_actions', config_plane: 'https://github.com/acme/cfg', confirm: true,
  }));
  assert.equal(r.mode, 'emit');
  const p = parsePolicyYaml(r.policy_yaml as string);
  assert.equal(p.severity_rules.DEBUG, 'drop');
  assert.equal(p.severity_rules.TRACE, 'sample');
  await assert.rejects(executeSetupRecurring({ target_services: [], severity_rules: { FATAL: 'drop' } }), /FATAL is not a severity/);
  await assert.rejects(
    executeSetupRecurring({ target_services: [], severity_rules: { DEBUG: 'drop', debug: 'keep' } }),
    /severity_rules: DEBUG and debug name the same severity; name each severity once\./
  );
});

test('unknown session_id starts a fresh session', async () => {
  const result = await executeSetupRecurring({ session_id: 'does-not-exist' });
  const data = getData(result);
  // Fresh session — should ask the first question.
  assert.equal(data.mode, 'next_question');
  assert.equal(data.question_id, 'target_services');
  // The returned session_id must be a new one.
  assert.notEqual(data.session_id, 'does-not-exist', 'fresh session must mint a new session_id');
});

// ─── eventbridge path ─────────────────────────────────────────────────────────

test('eventbridge: Q5 asks for an S3 prefix and a git URL is re-asked', async () => {
  let result = await executeSetupRecurring({ target_services: [] });
  const session_id = getData(result).session_id as string;
  await executeSetupRecurring({ session_id, target_percent: 30 });
  await executeSetupRecurring({ session_id, severity_rules: { DEBUG: 'drop' } });
  await executeSetupRecurring({ session_id, schedule: 'daily-03utc' });

  result = await executeSetupRecurring({ session_id, scheduler: 'eventbridge' as any });
  let data = getData(result);
  assert.equal(data.question_id, 'config_plane');
  assert.ok(String(data.markdown).includes('s3://'), 'eventbridge Q5 must ask for an S3 prefix');

  // A git URL is not a valid eventbridge plane — the wizard re-asks.
  result = await executeSetupRecurring({ session_id, config_plane: 'https://github.com/acme/cfg' });
  data = getData(result);
  assert.equal(data.mode, 'next_question');
  assert.equal(data.question_id, 'config_plane', 'non-S3 plane must re-ask Q5');

  // An S3 prefix advances to confirm.
  result = await executeSetupRecurring({ session_id, config_plane: 's3://acme-logs/log10x-config' });
  data = getData(result);
  assert.equal(data.question_id, 'confirm');
});

test('eventbridge: emit returns the CloudFormation manifest and S3-aware instructions', async () => {
  let result = await executeSetupRecurring({ target_services: ['checkout'] });
  const session_id = getData(result).session_id as string;
  await executeSetupRecurring({ session_id, target_percent: 25 });
  await executeSetupRecurring({ session_id, severity_rules: { DEBUG: 'drop' } });
  await executeSetupRecurring({ session_id, schedule: 'every-6h' });
  await executeSetupRecurring({ session_id, scheduler: 'eventbridge' as any });
  await executeSetupRecurring({ session_id, config_plane: 's3://acme-logs/log10x-config' });
  result = await executeSetupRecurring({ session_id, confirm: true });

  const data = getData(result);
  assert.equal(data.mode, 'emit');
  assert.equal(data.scheduler_manifest_filename, 'log10x-recurring-cfn.yaml');
  const manifest = String(data.scheduler_manifest);
  assert.ok(manifest.includes('AWS::Scheduler::Schedule'));
  assert.ok(manifest.includes('tenx-recur'));
  const instructions = String(data.apply_instructions);
  assert.ok(instructions.includes('cloudformation deploy'));
  assert.ok(instructions.includes('TENX_RECEIVE_MUTE_S3_URI'), 'instructions must point the engine at the mutes.csv key');
  assert.ok(instructions.includes('s3://acme-logs/log10x-config/pipelines/run/receive/rate/mutes.csv'));
});

// ─── container_apps_job path ──────────────────────────────────────────────────

test('container_apps_job: a non-git plane is re-asked, a repo URL advances', async () => {
  let result = await executeSetupRecurring({ target_services: [] });
  const session_id = getData(result).session_id as string;
  await executeSetupRecurring({ session_id, target_percent: 30 });
  await executeSetupRecurring({ session_id, severity_rules: { DEBUG: 'drop' } });
  await executeSetupRecurring({ session_id, schedule: 'daily-03utc' });
  await executeSetupRecurring({ session_id, scheduler: 'container_apps_job' as any });

  // An S3 prefix is unreachable from the tick's git clone — the wizard re-asks.
  let result2 = await executeSetupRecurring({ session_id, config_plane: 's3://acme-logs/cfg' });
  let data = getData(result2);
  assert.equal(data.mode, 'next_question');
  assert.equal(data.question_id, 'config_plane', 'non-git plane must re-ask Q5');

  result2 = await executeSetupRecurring({ session_id, config_plane: 'https://github.com/acme/log10x-policy' });
  data = getData(result2);
  assert.equal(data.question_id, 'confirm');
});

test('container_apps_job: emit returns the az deploy script and gitops-aware instructions', async () => {
  let result = await executeSetupRecurring({ target_services: ['checkout'] });
  const session_id = getData(result).session_id as string;
  await executeSetupRecurring({ session_id, target_percent: 25 });
  await executeSetupRecurring({ session_id, severity_rules: { DEBUG: 'drop' } });
  await executeSetupRecurring({ session_id, schedule: 'every-6h' });
  await executeSetupRecurring({ session_id, scheduler: 'container_apps_job' as any });
  await executeSetupRecurring({ session_id, config_plane: 'https://github.com/acme/log10x-policy' });
  result = await executeSetupRecurring({ session_id, confirm: true });

  const data = getData(result);
  assert.equal(data.mode, 'emit');
  assert.equal(data.scheduler_manifest_filename, 'log10x-recurring-aca.sh');
  const manifest = String(data.scheduler_manifest);
  assert.ok(manifest.includes('az containerapp job create'));
  assert.ok(manifest.includes('tenx-recur'));
  const instructions = String(data.apply_instructions);
  assert.ok(instructions.includes('az containerapp job start'));
  assert.ok(
    instructions.includes('GH_DEST=/tmp/policy'),
    'instructions must pair the tick with the certified gitops delivery lane'
  );
  assert.ok(
    instructions.includes('Azure Files'),
    'instructions must foreclose the share-based variant'
  );
});

// ─── Elasticsearch hot-tier path ──────────────────────────────────────────────

test('hot tier: the schema takes hot_tier_gb as GB or auto, and an Elasticsearch Secret name', () => {
  const schema = z.object(setupRecurringSchema);
  assert.equal(schema.safeParse({ hot_tier_gb: 400 }).success, true);
  assert.equal(schema.safeParse({ hot_tier_gb: 'auto' }).success, true);
  assert.equal(schema.safeParse({ hot_tier_gb: 0 }).success, false);
  assert.equal(schema.safeParse({ hot_tier_gb: 'lots' }).success, false);
  assert.equal(schema.safeParse({ hot_tier_gb: 400, elasticsearch_secret_name: 'es-keys' }).success, true);
});

test('hot tier: a second goal beside hot_tier_gb is refused', async () => {
  for (const other of [{ target_percent: 30 }, { budget_gb_monthly: 2000 }, { budget_usd_monthly: 20_000 }, { rows_per_hour: 500_000 }]) {
    await assert.rejects(executeSetupRecurring({ target_services: [], hot_tier_gb: 400, ...other }), /hot_tier_gb replaces .*pass one goal/);
  }
});

test('hot tier on k8s_cron: hourly without asking, a policy the loader reads, the log10x-elasticsearch Secret', async () => {
  let result = await executeSetupRecurring({ target_services: [] });
  const session_id = getData(result).session_id as string;
  result = await executeSetupRecurring({ session_id, hot_tier_gb: 400 });
  let data = getData(result);
  assert.equal(data.question_id, 'scheduler', 'the hot-tier run skips the schedule question');
  result = await executeSetupRecurring({ session_id, scheduler: 'k8s_cron', namespace: 'logging' });
  data = getData(result);
  assert.equal(data.question_id, 'confirm', String(data.markdown));
  assert.match(String(data.markdown), /Hot tier +\| 400 GB of index store on the hot nodes/);
  result = await executeSetupRecurring({ session_id, confirm: true });
  data = getData(result);
  assert.equal(data.mode, 'emit', String(data.markdown));

  const p = parsePolicyYaml(String(data.policy_yaml));
  assert.equal(p.hot_tier?.gb, 400);
  assert.equal(p.hot_tier?.default_action, 'tier_down');
  assert.equal(p.cron_utc, '0 * * * *');
  assert.equal(p.config_plane.delivery, 'configmap');
  assert.equal(p.config_plane.namespace, 'logging');
  assert.match(String(data.policy_yaml), /preset: "?hourly"?\n/);

  const m = String(data.scheduler_manifest);
  assert.equal(data.scheduler_manifest_filename, 'log10x-cronjob.yaml');
  assert.match(m, /\n  schedule: "0 \* \* \* \*"\n/);
  assert.match(m, /- name: LOG10X_ES_URL\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: log10x-elasticsearch\n\s+key: LOG10X_ES_URL/);
  assert.match(m, /- name: LOG10X_ES_API_KEY\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: log10x-elasticsearch\n\s+key: LOG10X_ES_API_KEY/);
  assert.doesNotMatch(m, /DD_API_KEY|CLICKHOUSE_URL/);

  const ins = String(data.apply_instructions);
  assert.match(ins, /hot-tier run, Kubernetes CronJob/);
  assert.match(ins, /create secret generic log10x-elasticsearch --from-literal=LOG10X_ES_URL=.* --from-literal=LOG10X_ES_API_KEY=/);
  assert.match(ins, /utf8Size/);
  assert.match(ins, /log10x_advise_retriever/);
  assert.match(String(data.human_summary), /Elasticsearch hot tier held under 400 GB/);
});

test('hot tier auto on github_actions: 80% of the hot disk, Elasticsearch secrets, a named Secret on k8s_cron', async () => {
  let result = await executeSetupRecurring({
    target_services: [],
    hot_tier_gb: 'auto',
    scheduler: 'github_actions',
    config_plane: 'https://github.com/acme/log10x-config',
    nodes_by_container: { checkout: 2 },
    confirm: true,
  });
  let data = getData(result);
  assert.equal(data.mode, 'emit', String(data.markdown));
  const p = parsePolicyYaml(String(data.policy_yaml));
  assert.ok(p.hot_tier);
  assert.equal(p.hot_tier?.gb, undefined);
  assert.equal(p.hot_tier?.capacity_share, 0.8);
  assert.deepEqual(p.hot_tier?.nodes_by_container, { checkout: 2 });
  assert.equal(p.config_plane.delivery, 'gitops');
  assert.equal(p.cron_utc, '0 * * * *');
  const w = String(data.scheduler_manifest);
  assert.match(w, /- cron: "0 \* \* \* \*"/);
  assert.match(w, /LOG10X_ES_URL: \$\{\{ secrets\.LOG10X_ES_URL \}\}/);
  assert.match(w, /LOG10X_ES_API_KEY: \$\{\{ secrets\.LOG10X_ES_API_KEY \}\}/);
  assert.match(String(data.apply_instructions), /720 runs a month/);

  result = await executeSetupRecurring({ target_services: [], hot_tier_gb: 'auto', scheduler: 'k8s_cron', elasticsearch_secret_name: 'es-keys', confirm: true });
  data = getData(result);
  assert.equal(data.mode, 'emit', String(data.markdown));
  assert.match(String(data.scheduler_manifest), /name: es-keys\n\s+key: LOG10X_ES_URL/);
  assert.match(String(data.scheduler_manifest), /80% of the hot nodes' disk/);
});

test('hot tier: a scheduler that cannot hold the size is asked to move', async () => {
  const result = await executeSetupRecurring({ target_services: [], hot_tier_gb: 400, scheduler: 'eventbridge' as any });
  const data = getData(result);
  assert.equal(data.question_id, 'scheduler');
  assert.match(String(data.markdown), /A hot-tier size runs on k8s_cron or github_actions/);
});
