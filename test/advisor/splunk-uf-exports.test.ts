/** The names and options a bundle of the advisor library calls. */

import '../helpers/no-aws.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as splunkUf from '../../src/lib/advisor/splunk-uf.js';

test('exports: the bundled names are exported and callable', () => {
  for (const name of ['splunkUfPlanParts', 'perHostLogPathProblem', 'splunkIndexProblem', 'splunkSourcetypeProblem'] as const) {
    assert.equal(typeof splunkUf[name], 'function', name);
  }
  assert.match(splunkUf.SPLUNK_UF_DOC_URL, /^https:/);

  assert.equal(splunkUf.perHostLogPathProblem('/var/log/shop/shop.log'), undefined);
  assert.equal(splunkUf.splunkIndexProblem('shop_compact'), undefined);
  assert.equal(splunkUf.splunkSourcetypeProblem('shop:app'), undefined);
  assert.equal(typeof splunkUf.perHostLogPathProblem('shop.log'), 'string');
  assert.equal(typeof splunkUf.splunkIndexProblem('Bad Index'), 'string');
  assert.equal(typeof splunkUf.splunkSourcetypeProblem('a::b'), 'string');
});

test('exports: splunkUfPlanParts returns the whole plan of each placement with the values filled in', () => {
  const plans: Array<[splunkUf.SplunkUfPlanOptions, string[]]> = [
    [
      { placement: 'per-host', logPath: '/var/log/shop/shop.log', compactIndex: 'shop_compact', sourcetype: 'shop:app' },
      ['/var/log/shop/shop.log', 'shop_compact', 'shop:app'],
    ],
    [{ placement: 'heavy-forwarder', sourcetype: 'XmlWinEventLog', compactIndex: 'win' }, ['[XmlWinEventLog]', 'index=win ']],
  ];
  for (const [opts, values] of plans) {
    const parts = splunkUf.splunkUfPlanParts(opts);
    assert.ok(parts, opts.placement);
    assert.deepEqual(parts, splunkUf.splunkUfRecipe(opts));
    for (const list of [parts.notes, parts.install, parts.verify, parts.teardown]) assert.ok(list.length > 0, opts.placement);
    const text = JSON.stringify(parts.install);
    for (const value of values) assert.ok(text.includes(value), `${opts.placement}: ${value}`);
  }
});

const SAMPLE_LOG = '/opt/tenx-lab/otel-sample.log';
const titles = (steps: Array<{ title: string }>): string[] => steps.map((s) => s.title);

test('sample log: the option adds the download, drops the raw-monitor step and its check, and moves no other step', () => {
  const values = { placement: 'per-host', route: 'file-relay', compactIndex: 'lab_compact' } as const;
  const own = splunkUf.splunkUfPlanParts(values)!;
  const sample = splunkUf.splunkUfPlanParts({ ...values, sampleLog: true })!;
  assert.deepEqual(splunkUf.splunkUfPlanParts({ ...values, sampleLog: false }), own);
  assert.deepEqual(titles(sample.install), ['Download the sample log', ...titles(own.install).filter((t) => t !== 'Stop the forwarder from reading the log')]);
  assert.equal(own.install.length, 5);
  assert.deepEqual(sample.verify.map((v) => v.name), own.verify.map((v) => v.name).filter((n) => !['raw monitor off', 'splunk-result'].includes(n)));
  assert.equal(own.verify.length, 8);
});

test('sample log: the whole plan reads the sample with its sourcetype and field profile, outside /var/log', () => {
  const parts = splunkUf.splunkUfPlanParts({ placement: 'per-host', route: 'file-relay', compactIndex: 'lab_compact', logPath: '/var/log/shop/shop.log', sampleLog: true })!;
  const text = JSON.stringify(parts);
  assert.equal(splunkUf.perHostLogPathProblem(SAMPLE_LOG), undefined);
  for (const part of ['shop.log', '/var/log/', 'your:original:sourcetype', ' step ']) assert.ok(!text.includes(part), part);
  assert.deepEqual(parts.install[0].commands, [
    '# Run this block as root.',
    'mkdir -p /opt/tenx-lab',
    `curl -fL -o ${SAMPLE_LOG} https://github.com/log-10x/config/releases/download/otel-sample-v1/otel-sample-200mb.log`,
  ]);
  assert.match(parts.install[0].rationale, /215 MB, 197,430 lines/);
  const wait = parts.install.at(-1)!.commands.join('\n');
  assert.match(wait, /maxKBps = 256, the whole sample takes about 11 minutes/);
  assert.match(wait, /over All time: about two thirds/);
  const question = (name: string) => parts.verify.find((v) => v.name === name)!.question;
  assert.match(question('compact events'), /the full count is 197,430, and a lower count above 0 means events are still arriving/);
  assert.match(question('expansion'), /rerun this after 5 minutes/);
  for (const part of [`Path            ${SAMPLE_LOG}`, '_meta = tenx_sourcetype::_json', '[monitor:///opt/tenx-lab/compact/otel-sample.log]', '@run/fields/kubernetes-json.yaml']) {
    assert.ok(text.includes(part), part);
  }
  const rm = parts.teardown.flatMap((s) => s.commands).filter((c) => c.startsWith('rm -rf')).at(-1)!.split(' ');
  assert.ok(rm.includes('/opt/tenx-lab'));
});

test('sample log: given values win over the defaults of the sample, and the heavy forwarder plan ignores the option', () => {
  const text = JSON.stringify(splunkUf.splunkUfPlanParts({ placement: 'per-host', sourcetype: 'kube:json', sampleLog: true }));
  assert.ok(text.includes('_meta = tenx_sourcetype::kube:json'));
  const hf = { placement: 'heavy-forwarder', sourcetype: 'XmlWinEventLog', compactIndex: 'win' } as const;
  assert.deepEqual(splunkUf.splunkUfPlanParts({ ...hf, sampleLog: true }), splunkUf.splunkUfPlanParts(hf));
});
