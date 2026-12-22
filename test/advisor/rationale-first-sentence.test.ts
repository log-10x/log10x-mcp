/**
 * The homepage prints the first sentence of a step's rationale under the step
 * title, lists the titles of a block above it, and shows the first question of
 * a check as its row. Every plan is read here by the same rules.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildReporterPlan, type ReporterAdviseArgs } from '../../src/lib/advisor/reporter.js';
import { buildRetrieverPlan, type RetrieverAdviseArgs } from '../../src/lib/advisor/retriever.js';
import { splunkUfPlanParts, type SplunkUfPlanOptions } from '../../src/lib/advisor/splunk-uf.js';
import type { PlanStep, VerifyProbe } from '../../src/lib/advisor/types.js';
import { SNAPSHOT_SCHEMA_VERSION, type DiscoverySnapshot, type ForwarderKind } from '../../src/lib/discovery/types.js';

function snapshot(existing?: ForwarderKind): DiscoverySnapshot {
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION, snapshotId: 'first-sentence', startedAt: '2026-12-01T00:00:00Z', finishedAt: '2026-12-01T00:01:00Z',
    kubectl: {
      available: true, context: 'test', namespaces: ['logging'], probedNamespaces: ['logging'],
      forwarders: existing ? [{ kind: existing, namespace: 'logging', workloadKind: 'DaemonSet', workloadName: 'mine', image: 'img', labels: { 'app.kubernetes.io/instance': 'mine' }, readyReplicas: 1 }] : [],
      helmReleases: existing ? [{ name: 'mine', namespace: 'logging', chart: 'chart-1.0.0', status: 'deployed' }] : [],
      log10xApps: [], storageClasses: [], ingressClasses: [], backendAgents: [], serviceAccountIrsa: [],
    },
    aws: { available: false, s3Buckets: [], sqsQueues: [], cwLogGroups: [] },
    recommendations: { suggestedNamespace: 'logging', alreadyInstalled: {} },
    probeLog: [],
  } as unknown as DiscoverySnapshot;
}

/** The homepage's own cut: a sentence ends at ".", "!" or "?" before whitespace and a capital letter, or with the text. */
const FIRST_SENTENCE = /^(.+?[.!?])(\s+(?=[A-Z])|$)/;

/** The sentence the homepage prints, or nothing when the rule finds none. */
function firstSentence(rationale: string): string {
  return FIRST_SENTENCE.exec(rationale.replace(/`/g, ''))?.[1] ?? '';
}

async function everyPlan(): Promise<Array<{ name: string; steps: PlanStep[]; verify: VerifyProbe[]; plan: unknown }>> {
  const plans: Array<{ name: string; steps: PlanStep[]; verify: VerifyProbe[]; plan: unknown }> = [];
  const hosts: SplunkUfPlanOptions[] = [
    { placement: 'per-host', logPath: '/var/log/app/app.log', compactIndex: 'app_compact', sourcetype: 'app:log' },
    { placement: 'per-host', compactIndex: 'app_compact', sampleLog: true },
    { placement: 'per-host', route: 'file-relay', logPath: '/var/log/app/app.log', compactIndex: 'app_compact', sourcetype: 'app:log' },
    { placement: 'per-host', route: 'file-relay', compactIndex: 'app_compact', sampleLog: true },
    { placement: 'heavy-forwarder', compactIndex: 'app', sourcetype: 'XmlWinEventLog' },
  ];
  for (const splunkDeployment of ['standalone', 'indexer-cluster', 'splunk-cloud'] as const) {
    hosts.push(...hosts.filter((o) => !o.splunkDeployment && !(splunkDeployment === 'splunk-cloud' && o.placement === 'heavy-forwarder')).map((o) => ({ ...o, splunkDeployment })));
  }
  for (const opts of hosts) {
    const parts = splunkUfPlanParts(opts)!;
    plans.push({ name: `${opts.placement}${opts.route ? ` ${opts.route}` : ''}${opts.sampleLog ? ' sample' : ''}`, steps: [...parts.install, ...parts.teardown], verify: parts.verify, plan: parts });
  }
  const add = async (name: string, args: Partial<ReporterAdviseArgs> & { forwarder: ForwarderKind }, installs = true) => {
    const plan = await buildReporterPlan({
      snapshot: snapshot(), app: 'receiver', namespace: 'logging', builtinLicense: true, backends: [], splunkHecToken: '<HEC token>',
      splunk: { hecUrl: 'https://splunk.example.com:8088/services/collector', compactIndex: 'app_compact' }, ...args,
    } as ReporterAdviseArgs);
    if (installs) assert.ok(plan.install.length > 0, `${name}: ${plan.blockers.join(' ')}`);
    plans.push({ name, steps: [...plan.install, ...plan.teardown], verify: plan.verify, plan });
  };
  const outputs = {
    splunk: 'splunk.example.com', elasticsearch: 'es.example.com', datadog: 'datadoghq.com', cloudwatch: '/app/logs', mock: undefined,
  } as const;
  for (const forwarder of ['fluentbit', 'fluentd', 'otel-collector', 'vector', 'filebeat', 'logstash'] as ForwarderKind[]) {
    for (const [destination, outputHost] of Object.entries(outputs) as Array<[keyof typeof outputs, string | undefined]>) {
      // These have no output for the destination, so the plan is refused.
      if (['filebeat to datadog', 'filebeat to cloudwatch', 'logstash to cloudwatch'].includes(`${forwarder} to ${destination}`)) continue;
      if (destination === 'splunk' && !['fluentbit', 'fluentd', 'otel-collector'].includes(forwarder)) continue;
      for (const existing of [false, true]) {
        // A Fluentd plan replaces the whole config of a release, so an existing one is refused and keeps only its teardown.
        await add(
          `${forwarder} to ${destination}${existing ? ', upgrade' : ''}`,
          { forwarder, destination, outputHost, optimize: destination === 'splunk', ...(existing ? { snapshot: snapshot(forwarder), existingReleaseRoute: 'in-place' } : { releaseName: 'tenx-lab' }) },
          !(existing && forwarder === 'fluentd'),
        );
      }
      if (forwarder === 'fluentbit' || forwarder === 'fluentd') {
        await add(`${forwarder} to ${destination}, beside`, {
          forwarder, destination, outputHost, optimize: destination === 'splunk', namespace: undefined, existingRelease: { name: 'mine', namespace: 'logging' }, logsNamespace: 'shop',
        });
      }
    }
  }
  for (const forwarder of ['cribl-stream', 'cribl-edge'] as ForwarderKind[]) {
    await add(forwarder, { forwarder, destination: 'splunk', optimize: true, releaseName: 'tenx-lab', cribl: { compactIndex: 'app_compact' } });
  }
  for (const forwarder of ['fluentbit', 'fluentd', 'otel-collector', 'cribl-stream', 'cribl-edge'] as ForwarderKind[]) {
    for (const splunkDeployment of ['indexer-cluster', 'splunk-cloud'] as const) {
      await add(`${forwarder}, ${splunkDeployment}`, {
        forwarder, destination: 'splunk', optimize: true, releaseName: 'tenx-lab', splunkDeployment, cribl: { compactIndex: 'app_compact', splunkDestination: 'splunk_hec' },
      });
    }
  }
  const running = snapshot('fluentbit');
  running.kubectl.forwarders[0].runsReceiver = true;
  await add('a release that runs the Receiver', { forwarder: 'fluentbit', destination: 'mock', snapshot: running });
  await add('license Secret', { forwarder: 'fluentbit', destination: 'mock', releaseName: 'tenx-lab', builtinLicense: false, licenseJwt: 'eyJ.test.jwt', isDemoLicense: false });
  await add('policy from Git', {
    forwarder: 'fluentbit', destination: 'mock', releaseName: 'tenx-lab', policyGit: { repo: 'acme/log10x-config', branch: 'main', tokenSecretName: 'gh-token' },
  } as never);
  await add('Reporter', { app: 'reporter', forwarder: 'fluentbit', releaseName: 'tenx-reporter' });
  return plans;
}

async function retrieverPlans(): Promise<Array<{ name: string; steps: PlanStep[]; plan: unknown }>> {
  const queue = (name: string) => `https://sqs.us-east-1.amazonaws.com/111/retriever-${name}-queue`;
  const azure = { storageProvider: 'azure' as const, storageAccount: 'tenxlogs', resourceGroup: 'rg', location: 'eastus', aksCluster: 'aks' };
  const variants: Array<[string, Partial<RetrieverAdviseArgs>]> = [
    ['Retriever on AWS', {
      inputBucket: 'logs', indexBucket: 'logs-index', irsaRoleArn: 'arn:aws:iam::111:role/retriever',
      sqsUrls: { index: queue('index'), query: queue('query'), subquery: queue('subquery'), stream: queue('stream') },
    }],
    ['Retriever on Azure', { ...azure, inputBucket: 'logs', azureClientId: 'client', azureTenantId: 'tenant' }],
    ['Retriever on Azure, own container', { ...azure, inputBucket: 'mylogs', azureClientId: 'client', azureTenantId: 'tenant' }],
    ['Retriever on Azure, no identity', { ...azure, inputBucket: 'logs' }],
  ];
  const plans = [];
  for (const [name, args] of variants) {
    const plan = await buildRetrieverPlan({ snapshot: snapshot(), namespace: 'logging', licenseJwt: 'eyJ.test.jwt', ...args });
    assert.ok(plan.install.length > 0 || name.endsWith('no identity'), `${name}: ${plan.blockers.join(' ')}`);
    plans.push({ name, steps: [...plan.install, ...plan.teardown], plan });
  }
  return plans;
}

/** Every string of a plan: titles, rationales, commands, files, notes, checks and blockers. */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return value !== null && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
}

test('the first sentence of every rationale stands alone under its step title', async () => {
  for (const { name, steps } of await everyPlan()) {
    for (const step of steps) {
      const first = firstSentence(step.rationale);
      const at = `${name} | ${step.title} | ${first}`;
      assert.ok(first.length > 1, at);
      assert.ok(first.endsWith('.'), at);
      assert.doesNotMatch(first, /\bsteps? \d/i, at);
      assert.doesNotMatch(first, /\bthis\b|\babove\b|\bearlier\b|\bnext steps?\b/i, at);
      assert.ok(first.length <= 160, `${first.length}: ${at}`);
    }
  }
});

test('every step title reads as an item of a list', async () => {
  for (const { name, steps } of [...(await everyPlan()), ...(await retrieverPlans())]) {
    for (const { title } of steps) {
      assert.match(title, /^[A-Z][a-z]+ /, `${name} | ${title}`);
      assert.doesNotMatch(title, /[+.]|\bvia\b|\boverlay\b|\brollout\b/, `${name} | ${title}`);
    }
  }
});

test('titles and rationales of every plan use one name per thing', async () => {
  for (const { name, steps } of await everyPlan()) {
    for (const step of steps) {
      for (const word of [/sidecar/i, /\bhand(s|ed|ing)?\b/i, /handoff/i, /10x engine/, /Splunk app\b/, /OTel Collector/]) {
        assert.doesNotMatch(`${step.title}\n${step.rationale}`, word, `${name} | ${step.title}`);
      }
    }
  }
});

test('the first question of every check is short and complete, and names one check of its plan', async () => {
  for (const { name, verify } of await everyPlan()) {
    const rows = verify.map(({ question }) => {
      const end = question.indexOf('? ');
      return (end < 0 ? question : question.slice(0, end + 1)).replace(/`/g, '');
    });
    for (const row of rows) {
      assert.ok(row.endsWith('?'), `${name} | ${row}`);
      assert.ok(row.length <= 70, `${row.length}: ${name} | ${row}`);
    }
    assert.equal(new Set(rows).size, rows.length, `${name}: ${rows.join(' | ')}`);
  }
});

test('the text of an edit made by hand reads as sentences', async () => {
  let seen = 0;
  for (const { name, steps } of await everyPlan()) {
    for (const { handEdit } of steps) {
      if (!handEdit) continue;
      seen++;
      assert.equal(firstSentence(handEdit.instruction), handEdit.instruction.replace(/`/g, ''), name);
      assert.ok(firstSentence(handEdit.more).endsWith('.'), name);
      for (const text of [handEdit.instruction, handEdit.more]) assert.doesNotMatch(text, /\u2014|\bsteps? \d/i, name);
    }
  }
  assert.ok(seen > 0);
});

test('no plan text names a step by its number', async () => {
  for (const { name, plan } of [...(await everyPlan()), ...(await retrieverPlans())]) {
    for (const text of strings(plan)) {
      const at = /.{0,60}\bsteps? \d.{0,20}/i.exec(text);
      assert.equal(at, null, `${name}: ${at?.[0]}`);
    }
  }
});

test('the per-host removal step opens with the comment the homepage shows as a change to make by hand', () => {
  const parts = splunkUfPlanParts({ placement: 'per-host', logPath: '/var/log/app/app.log' })!;
  const removal = parts.teardown.find((s) => s.title === 'Return the log file to the Universal Forwarder')!;
  // The homepage's own pattern, tested on the first command.
  assert.match(removal.commands[0], /^# In the forwarder's own monitor of .* undo the change/);
});
