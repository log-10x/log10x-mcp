/**
 * The homepage shows `more` and `expect` as help text: a blank line starts a
 * paragraph and a line that opens with `- ` is a list item. Every such text of
 * every Splunk plan stays short enough to read at a glance.
 */

import '../helpers/no-aws.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildReporterPlan } from '../../src/lib/advisor/reporter.js';
import { SPLUNK_DEPLOYMENTS } from '../../src/lib/advisor/splunk-deployment.js';
import { SPLUNK_UF_ROUTES, splunkUfPlanParts, type SplunkUfPlanOptions, type SplunkUfPlanParts } from '../../src/lib/advisor/splunk-uf.js';
import { SNAPSHOT_SCHEMA_VERSION, type DiscoverySnapshot, type ForwarderKind } from '../../src/lib/discovery/types.js';

const PARAGRAPH_WORDS = 45;
const PARAGRAPH_SENTENCES = 3;
const ITEM_WORDS = 25;
const TEXT_WORDS = 90;

const words = (text: string): number => text.split(/\s+/).filter(Boolean).length;
const sentences = (text: string): number => text.match(/[.!?]["')`]*(?=\s|$)/g)?.length ?? 1;

/** The paragraphs and list items of a text. A line after a list item belongs to it when it is indented. */
function units(text: string): Array<{ item: boolean; text: string }> {
  const out: Array<{ item: boolean; text: string }> = [];
  let open = false;
  for (const line of text.split('\n')) {
    const s = line.trim();
    const item = /^(?:[-*+]|\d+[.)])\s+(.*)/.exec(s);
    const last = out.at(-1);
    if (!s) open = false;
    else if (item) {
      out.push({ item: true, text: item[1] });
      open = false;
    } else if (last && (open || (last.item && /^\s/.test(line)))) last.text += ` ${s}`;
    else {
      out.push({ item: false, text: s });
      open = true;
    }
  }
  return out;
}

/** What makes a text too long to read at a glance; empty when nothing does. */
function tooLong(text: string): string[] {
  const parts = units(text);
  const found = parts.flatMap((part) => {
    const [w, s] = [words(part.text), sentences(part.text)];
    if (part.item) return w > ITEM_WORDS ? [`list item of ${w} words`] : [];
    if (w > PARAGRAPH_WORDS) return [`paragraph of ${w} words`];
    return s > PARAGRAPH_SENTENCES ? [`paragraph of ${s} sentences`] : [];
  });
  const total = parts.reduce((sum, part) => sum + words(part.text), 0);
  return total > TEXT_WORDS ? [...found, `${total} words in all`] : found;
}

/** Every string under a `more` or `expect` key, with its path. */
function helpTexts(value: unknown, path: string): Array<[string, string]> {
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, v]) =>
    (key === 'more' || key === 'expect') && typeof v === 'string' ? [[`${path}.${key}`, v] as [string, string]] : helpTexts(v, `${path}.${key}`),
  );
}

function snapshot(existing?: ForwarderKind): DiscoverySnapshot {
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION, snapshotId: 'help-text', startedAt: '2026-12-01T00:00:00Z', finishedAt: '2026-12-01T00:01:00Z',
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

async function everySplunkPlan(): Promise<Array<{ name: string; plan: unknown }>> {
  const plans: Array<{ name: string; plan: unknown }> = [];
  for (const splunkDeployment of [undefined, ...SPLUNK_DEPLOYMENTS.map((d) => d.value)]) {
    for (const compactIndex of ['app_compact', undefined]) {
      const at = `${splunkDeployment ?? 'no deployment'}, ${compactIndex ?? 'no index'}`;
      const hosts: SplunkUfPlanOptions[] = [
        ...SPLUNK_UF_ROUTES.flatMap((route): SplunkUfPlanOptions[] => [
          { placement: 'per-host', route, logPath: '/var/log/app/app.log', sourcetype: 'app:log' },
          { placement: 'per-host', route, sampleLog: true },
        ]),
        { placement: 'heavy-forwarder', sourcetype: 'XmlWinEventLog' },
      ];
      for (const host of hosts) {
        const plan = splunkUfPlanParts({ ...host, compactIndex, splunkDeployment });
        assert.ok(plan);
        plans.push({ name: `${host.placement} ${host.route ?? ''}${host.sampleLog ? ' sample' : ''}, ${at}`, plan });
      }
      for (const forwarder of ['fluentbit', 'fluentd', 'otel-collector', 'cribl-stream', 'cribl-edge'] as ForwarderKind[]) {
        for (const existing of forwarder.startsWith('cribl') ? [false] : [false, true]) {
          const plan = await buildReporterPlan({
            snapshot: snapshot(existing ? forwarder : undefined), app: 'receiver', namespace: 'logging', forwarder, builtinLicense: true, backends: [],
            destination: 'splunk', optimize: true, splunkHecToken: '<HEC token>', splunkDeployment,
            splunk: { hecUrl: 'https://acme.splunkcloud.com:8088', compactIndex, sourcetype: 'app:log' },
            cribl: { compactIndex: compactIndex ?? 'app_compact', splunkDestination: 'splunk_hec' },
            ...(existing ? { existingReleaseRoute: 'in-place' as const } : { releaseName: 'tenx-lab' }),
          });
          // A Fluentd plan for an existing release is refused and keeps only its teardown.
          if (!(existing && forwarder === 'fluentd')) assert.ok(plan.install.length > 0, `${forwarder}, ${at}: ${plan.blockers.join(' ')}`);
          plans.push({ name: `${forwarder}${existing ? ' upgrade' : ''}, ${at}`, plan });
        }
      }
    }
  }
  return plans;
}

test('the limits find a text that is too long', () => {
  const text = (n: number) => `${Array(n).fill('word').join(' ')}.`;
  assert.deepEqual(tooLong(`${text(45)}\n\n- ${text(25)}\n- ${text(20)}`), []);
  assert.deepEqual(tooLong(text(46)), ['paragraph of 46 words']);
  assert.deepEqual(tooLong('One. Two. Three. Four.'), ['paragraph of 4 sentences']);
  assert.deepEqual(tooLong(`- ${text(26)}`), ['list item of 26 words']);
  assert.deepEqual(tooLong(`${text(45)}\n\n${text(45)}\n\n${text(1)}`), ['91 words in all']);
});

test('every help text of every Splunk plan is short', async () => {
  const found = new Map<string, string>();
  const seen = { more: 0, expect: 0, page: 0 };
  for (const { name, plan } of await everySplunkPlan()) {
    for (const [path, text] of helpTexts(plan, name)) {
      seen[path.endsWith('.more') ? 'more' : 'expect']++;
      if (path.endsWith('.webPage.expect')) seen.page++;
      const long = tooLong(text);
      if (long.length > 0) found.set(text, `${path}: ${long.join(', ')}: ${text}`);
    }
  }
  assert.ok(seen.more > 0 && seen.expect > 0 && seen.page > 0);
  assert.deepEqual([...found.values()], []);
});

test('a step with command groups has every command in a group: the homepage draws such a step from its groups alone', async () => {
  let grouped = 0;
  for (const { name, plan } of await everySplunkPlan()) {
    const { install, teardown } = plan as Pick<SplunkUfPlanParts, 'install' | 'teardown'>;
    for (const step of [...install, ...teardown]) {
      if (!step.commandGroups) continue;
      grouped++;
      const beside = step.commands.flatMap((c) => c.split('\n')).filter((line) => line.trim() && !line.trim().startsWith('#'));
      assert.deepEqual(beside, [], `${name}: ${step.title}`);
    }
  }
  assert.ok(grouped > 0);
});
