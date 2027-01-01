/**
 * The Receiver plans for Elasticsearch, Datadog, CloudWatch Logs and the mock
 * destination: every Secret has a step, the destination reaches the values,
 * and each verify probe passes on a real event and fails without one.
 */

import '../helpers/no-aws.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { parse as parseYaml } from 'yaml';

import { buildReporterPlan } from '../../src/lib/advisor/reporter.js';
import type { AdvisePlan } from '../../src/lib/advisor/types.js';
import type { OutputDestination } from '../../src/lib/advisor/reporter-forwarders.js';
import type { DiscoverySnapshot, ForwarderKind } from '../../src/lib/discovery/types.js';
import { SNAPSHOT_SCHEMA_VERSION } from '../../src/lib/discovery/types.js';

function snapshot(existing?: ForwarderKind): DiscoverySnapshot {
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    snapshotId: 'non-splunk', startedAt: '', finishedAt: '',
    kubectl: {
      available: true, context: 'test', namespaces: ['logging'], probedNamespaces: ['logging'],
      forwarders: existing ? [{ kind: existing, namespace: 'logging', workloadKind: 'DaemonSet', workloadName: 'mine', image: 'img', containerName: 'c', labels: { 'app.kubernetes.io/instance': 'mine' }, readyReplicas: 1 }] : [],
      helmReleases: existing ? [{ name: 'mine', namespace: 'logging', chart: 'c-1', status: 'deployed' }] : [],
      log10xApps: [], storageClasses: [], ingressClasses: [], backendAgents: [], serviceAccountIrsa: [],
    },
    aws: { available: false, s3Buckets: [], sqsQueues: [], cwLogGroups: [] },
    recommendations: { suggestedNamespace: 'logging', alreadyInstalled: {} },
    probeLog: [],
  } as unknown as DiscoverySnapshot;
}

function plan(forwarder: ForwarderKind, destination: OutputDestination, outputHost?: string, over: Record<string, unknown> = {}): Promise<AdvisePlan> {
  return buildReporterPlan({
    snapshot: snapshot(), app: 'receiver', forwarder, releaseName: 'tenx-lab', namespace: 'logging',
    destination, outputHost, optimize: false, builtinLicense: true, backends: [], ...over,
  });
}

const files = (p: AdvisePlan) => p.install.flatMap((s) => s.files ?? []);
const valuesText = (p: AdvisePlan) => files(p).find((f) => f.path.endsWith('-values.yaml'))!.contents;
const allFiles = (p: AdvisePlan) => files(p).map((f) => f.contents).join('\n');

const FORWARDERS: ForwarderKind[] = ['fluentbit', 'fluentd', 'filebeat', 'logstash', 'otel-collector', 'vector'];
const HOSTS: Record<'elasticsearch' | 'datadog' | 'cloudwatch' | 'mock', string | undefined> = {
  elasticsearch: 'es.corp.example', datadog: 'datadoghq.eu', cloudwatch: '/corp/app-logs', mock: undefined,
};
const BLOCKED = new Set(['filebeat datadog', 'filebeat cloudwatch', 'logstash cloudwatch']);

for (const destination of Object.keys(HOSTS) as Array<keyof typeof HOSTS>) {
  for (const fw of FORWARDERS) {
    test(`${fw} to ${destination}: a blocker, or a plan that reaches the destination and creates every Secret it mounts`, async () => {
      const p = await plan(fw, destination, HOSTS[destination]);
      if (BLOCKED.has(`${fw} ${destination}`)) {
        assert.equal(p.blockers.length, 1);
        assert.match(p.blockers[0], /no .*output/);
        assert.equal(p.install.length, 0);
        return;
      }
      assert.deepEqual(p.blockers, []);
      const text = allFiles(p);
      parseYaml(valuesText(p));
      if (destination !== 'mock') assert.ok(text.includes(HOSTS[destination]!), 'the values name the destination');
      assert.doesNotMatch(text, /your-elasticsearch-host|:latest\b|\$\{(?:DD_SITE|AWS_REGION|POD_NAME)\b/);

      const values = p.install.findIndex((s) => s.title.startsWith('Write the Helm values'));
      const mounted = new Set([...text.matchAll(/(?:secretName|secretKeyRef:\s+name): (\S+)/g)].map((m) => m[1]));
      for (const name of mounted) {
        const made = p.install.findIndex((s) => s.commands.some((c) => c.includes(`create secret generic ${name}`)));
        assert.ok(made >= 0 && made < values, `${name} is created before the values are written`);
        assert.ok(p.teardown.some((s) => s.commands.some((c) => c.includes(`delete secret ${name}`))), `${name} is deleted by the teardown`);
      }
      assert.equal(mounted.size, destination === 'mock' ? 0 : 1);
      for (const c of p.install.flatMap((s) => s.commands)) assert.doesNotMatch(c, /--from-literal|<your|<api/i);

      for (const v of p.verify) {
        assert.ok(v.expectOutput, `${v.name} has a pass rule`);
        assert.ok(v.commands.every((c) => !/\| head\b/.test(c)), `${v.name} does not end in head`);
        assert.doesNotMatch('', new RegExp(v.expectOutput!), `${v.name} fails on no output`);
      }
      const last = p.verify[p.verify.length - 1].name;
      assert.ok(['destination-delivery', 'tenx-mock-events', 'engine-alive'].includes(last), last);
    });
  }
}

for (const destination of ['elasticsearch', 'datadog', 'cloudwatch'] as const) {
  test(`${destination}: optimize is a blocker on every forwarder, and a plan without it says no expander is needed`, async () => {
    for (const fw of FORWARDERS) {
      const p = await plan(fw, destination, HOSTS[destination], { optimize: true });
      assert.ok(p.blockers.length > 0 && p.install.length === 0, fw);
    }
    const p = await plan('fluentbit', destination, HOSTS[destination]);
    assert.equal(p.preflight.find((x) => x.name === 'destination-expander')?.status, 'ok');
    assert.equal(p.gitopsExplainer, undefined);
  });
}

test('Elasticsearch: a host alone gets HTTPS, a login and its CA; http:// gets none of them', async () => {
  const marks: Record<string, [RegExp, RegExp]> = {
    fluentbit: [/TLS\.CA_File \/etc\/log-output\/ca\.crt/, /Host es7\.svc\n\s+Port 9200/],
    fluentd: [/ca_file \/etc\/log-output\/ca\.crt/, /scheme http\n/],
    filebeat: [/https:\/\/es\.corp\.example:9200/, /http:\/\/es7\.svc:9200/],
    logstash: [/cacert => "\/etc\/log-output\/ca\.crt"/, /http:\/\/es7\.svc:9200/],
    'otel-collector': [/ca_file: \/etc\/log-output\/ca\.crt/, /http:\/\/es7\.svc:9200/],
    vector: [/ca_file: \/etc\/log-output\/ca\.crt/, /http:\/\/es7\.svc:9200/],
  };
  for (const fw of FORWARDERS) {
    const secured = valuesText(await plan(fw, 'elasticsearch', 'es.corp.example'));
    assert.match(secured, marks[fw][0], fw);
    assert.match(secured, /elasticsearch-log-output/, fw);
    const plain = await plan(fw, 'elasticsearch', 'http://es7.svc:9200');
    assert.match(valuesText(plain), marks[fw][1], fw);
    assert.doesNotMatch(JSON.stringify(plain.install), /elasticsearch-log-output|ES_PASSWORD/, fw);
  }
  // Elasticsearch 8 refuses a bulk line with _type.
  assert.match(valuesText(await plan('fluentbit', 'elasticsearch', 'es.corp.example')), /Suppress_Type_Name On/);
  assert.match(valuesText(await plan('fluentd', 'elasticsearch', 'es.corp.example')), /suppress_type_name true/);
});

test('an output host with a login, a path or a line break is refused', async () => {
  for (const host of ['https://user:pw@es.corp.example', 'es.corp.example/path', 'es\nindex: x', '${HOME}']) {
    for (const d of ['elasticsearch', 'datadog'] as const) {
      const p = await plan('fluentbit', d, host);
      assert.equal(p.blockers.length, 1, `${d} ${host}`);
      assert.equal(p.install.length, 0);
    }
  }
  assert.equal((await plan('fluentbit', 'cloudwatch', '/group\nregion x')).blockers.length, 1);
});

test('Datadog: the site picks the intake, and a URL names an intake as given', async () => {
  for (const fw of FORWARDERS.filter((f) => f !== 'filebeat')) {
    const hosts = valuesText(await plan(fw, 'datadog', 'us3.datadoghq.com')).match(/[a-z0-9.-]+/g)!;
    assert.ok(hosts.some((h) => h === 'us3.datadoghq.com' || h === 'http-intake.logs.us3.datadoghq.com'), fw);
    assert.match(valuesText(await plan(fw, 'datadog', 'http://sink.lab.svc:8080')), /sink\.lab\.svc/, fw);
  }
});

test('CloudWatch: every forwarder writes to a named log stream', async () => {
  const fb = valuesText(await plan('fluentbit', 'cloudwatch', '/corp/app-logs'));
  const variable = /log_stream_prefix \$\{([A-Z0-9_]+)\}/.exec(fb)![1];
  assert.ok(parseYaml(fb).env.some((e: { name: string }) => e.name === variable), `${variable} is set on the container`);
  assert.match(valuesText(await plan('fluentd', 'cloudwatch', '/corp/app-logs')), /debian-cloudwatch/);
  const collector = parseYaml(valuesText(await plan('otel-collector', 'cloudwatch', '/corp/app-logs')));
  assert.ok(collector.config.exporters.awscloudwatchlogs.log_stream_name);
});

test('Filebeat and Logstash selectors match the labels their charts stamp', async () => {
  for (const fw of ['filebeat', 'logstash'] as const) {
    const p = await plan(fw, 'mock');
    const commands = [...p.verify, ...p.teardown].flatMap((s) => s.commands).join('\n');
    assert.match(commands, new RegExp(`-l app=tenx-lab-${fw},release=tenx-lab`));
    assert.doesNotMatch(commands, /-l app\.kubernetes/);
  }
});

test('Logstash says it reads events from Beats, not the logs of the nodes', async () => {
  const p = await plan('logstash', 'elasticsearch', 'es.corp.example');
  assert.match(valuesText(p), /beats \{\n\s+port => 5046/);
  assert.ok(p.notes.some((n) => /Beats/.test(n)) || p.install.some((s) => /Beats/.test(s.rationale)));
});

test('Vector: a new release runs as an Agent, and an upgrade keeps the role of the release', async () => {
  const fresh = parseYaml(valuesText(await plan('vector', 'mock')));
  assert.equal(fresh.role, 'Agent');
  assert.deepEqual(fresh.customConfig.sinks.destinations.inputs, ['returned']);
  const upgrade = await buildReporterPlan({ snapshot: snapshot('vector'), app: 'receiver', forwarder: 'vector', destination: 'mock', builtinLicense: true, backends: [] });
  assert.equal(upgrade.installMode, 'upgrade-existing');
  assert.equal(parseYaml(valuesText(upgrade)).role, undefined);
});

test('Filebeat gets memory for the Receiver in its container on a new release, and an upgrade keeps the limits of the release', async () => {
  const fresh = await plan('filebeat', 'mock');
  assert.equal(parseYaml(valuesText(fresh)).daemonset.resources.limits.memory, '712Mi');
  assert.ok(fresh.notes.some((n) => n.includes('/var/lib/tenx-lab-filebeat-logging-data')));
  const upgrade = await buildReporterPlan({ snapshot: snapshot('filebeat'), app: 'receiver', forwarder: 'filebeat', destination: 'mock', builtinLicense: true, backends: [] });
  assert.equal(parseYaml(valuesText(upgrade)).daemonset.resources, undefined);
});

test('Filebeat skips its own log files by namespace and container', async () => {
  const yml = parseYaml(parseYaml(valuesText(await plan('filebeat', 'mock'))).daemonset.filebeatConfig['filebeat.yml']);
  const [own] = yml['filebeat.inputs'][0].exclude_files as string[];
  const id = 'a'.repeat(64);
  assert.match(`/var/log/containers/tenx-lab-filebeat-x1_logging_filebeat-${id}.log`, new RegExp(own));
  assert.doesNotMatch(`/var/log/containers/feed-mock-filebeat_logging_feed-${id}.log`, new RegExp(own));
});

/** Runs the part of a probe after `kubectl logs ... |` on the text of a container log. */
function runOnLog(command: string, log: string): string {
  const filter = /--tail=\d+ \| ([\s\S]*)$/.exec(command)![1];
  return spawnSync('bash', ['-c', filter], { input: log, encoding: 'utf8' }).stdout;
}

const MOCK_LOGS: Record<string, { event: (body: string) => string; startup: string }> = {
  fluentbit: {
    event: (b) => `{"date":1766311200.1,"log":"${b}","stream":"stdout"}`,
    startup: '[2026/12/21 10:00:00] [ info] [output:stdout:stdout.1] worker #0 started',
  },
  fluentd: {
    event: (b) => `2026-12-21 10:00:00.123456789 +0000 kubernetes.var.log.containers.web.log: {"log":"${b}"}`,
    startup: '2026-12-21 10:00:00 +0000 [info]: using configuration file: <label @OUTPUT> in_from_tenx',
  },
  'otel-collector': {
    event: (b) => `LogRecord #0\nBody: Str(${b})`,
    startup: '2026-12-21T10:00:00.000Z\tinfo\tMetrics\t{"otelcol.component.id": "debug/tenx", "data points": 12}',
  },
  vector: {
    event: (b) => `{"cluster":"unset","message":"${b}","tag":"tenx.kubernetes_logs"}`,
    startup: '2026-12-21T10:00:00.000000Z  INFO vector::app: Loading configs.',
  },
};

for (const [fw, log] of Object.entries(MOCK_LOGS)) {
  test(`${fw} to mock: the event probes pass on an event and fail on start-up lines alone`, async () => {
    const p = await plan(fw as ForwarderKind, 'mock', undefined, { optimize: true });
    const probe = (name: string) => p.verify.find((v) => v.name === name)!;
    const passes = (name: string, text: string) =>
      new RegExp(probe(name).expectOutput!, 'm').test(runOnLog(probe(name).commands[1], text));
    const full = `${log.startup}\n${log.event('order 1001 paid')}\n`;
    const compact = `${log.startup}\n${log.event('~(aB3dE5fG7h 1001')}\n`;
    assert.ok(passes('tenx-mock-events', full));
    assert.ok(!passes('tenx-mock-events', `${log.startup}\n`));
    assert.ok(passes('tenx-encoded-events', compact));
    assert.ok(!passes('tenx-encoded-events', full));
  });
}

test('Fluent Bit and Fluentd drop the empty line and the connection notice for every destination', async () => {
  for (const d of Object.keys(HOSTS) as Array<keyof typeof HOSTS>) {
    const fb = parseYaml(valuesText(await plan('fluentbit', d, HOSTS[d]))).config.filters as string;
    assert.match(fb, /Exclude log \\A\[\\r\\n\]\*\\z/, d);
    assert.match(fb, /Match tenx\.tenx-stdout\n\s+Regex log \./, d);
    const fd = parseYaml(valuesText(await plan('fluentd', d, HOSTS[d]))).fileConfigs as Record<string, string>;
    assert.match(fd['02_filters.conf'], /@type grep\n\s+<exclude>\n\s+key log/, d);
    assert.match(fd['04_outputs.conf'], /<match tenx-stdout>\n\s+@type null/, d);
  }
});

test('the prompted Secret commands create nothing from an empty value', async () => {
  const stub = 'kubectl() { echo "KUBECTL $*"; for a in "$@"; do case "$a" in --from-file=*=/dev/stdin) cat;; --from-file=*) cat "${a#--from-file=*=}";; esac; done; }\n';
  const cases: Array<[keyof typeof HOSTS, string, string]> = [
    ['elasticsearch', `shipper\ns3cret pass\n${process.execPath}\n`, '\n\n\n'],
    ['datadog', 'dummy-key\n', '\n'],
    ['cloudwatch', 'AKIADUMMY\ndummysecret\n', 'AKIADUMMY\n\n'],
  ];
  for (const [d, good, empty] of cases) {
    const step = (await plan('fluentbit', d, HOSTS[d])).install.find((s) => s.commands.some((c) => c.includes('create secret')))!;
    const command = step.commands.find((c) => c.includes('create secret'))!.replace('--from-file=ca.crt="$C" ', '');
    const run = (input: string) => spawnSync('bash', ['-c', stub + command], { input, encoding: 'utf8' }).stdout;
    assert.match(run(good), /KUBECTL create secret generic/, d);
    assert.doesNotMatch(run(good).split('\n').filter((l) => l.startsWith('KUBECTL')).join(), /s3cret|dummy/, `${d}: the value is not an argument`);
    assert.match(run(empty), /No Secret was created/, d);
    assert.doesNotMatch(run(empty), /KUBECTL/, d);
  }
});

test('every output retries for as long as its destination is away, and its buffer has a size limit', async () => {
  for (const destination of ['elasticsearch', 'datadog', 'cloudwatch', 'splunk'] as const) {
    const over = destination === 'splunk' ? { optimize: true, splunkHecToken: '<HEC token>', splunk: { hecUrl: 'https://splunk.corp.example:8088/services/collector', compactIndex: 'app_compact' } } : {};
    const host = destination === 'splunk' ? 'splunk.corp.example' : HOSTS[destination];

    const fb = parseYaml(valuesText(await plan('fluentbit', destination, host, over))).config;
    const outputs = (fb.outputs as string).split('[OUTPUT]').slice(1);
    assert.equal(outputs.length, destination === 'splunk' ? 3 : 2);
    for (const o of outputs) assert.match(o, /^\s+Retry_Limit\s+False$/m);
    for (const o of outputs.slice(1)) assert.match(o, /^\s+storage\.total_limit_size 1G$/m);
    assert.match(fb.service, /^\s+storage\.path /m);
    assert.match(fb.service, /^\s+scheduler\.cap 30$/m);
    assert.match(fb.inputs, /Tag_Prefix tenx\.\n\s+storage\.type filesystem\n/);

    const fd = parseYaml(valuesText(await plan('fluentd', destination, host, over))).fileConfigs['04_outputs.conf'] as string;
    const buffers = [...fd.matchAll(/<buffer>([\s\S]*?)<\/buffer>/g)].map((m) => m[1]);
    assert.equal(buffers.length, destination === 'splunk' ? 2 : 1);
    for (const b of buffers) {
      for (const line of ['@type file', 'total_limit_size 1g', 'overflow_action drop_oldest_chunk', 'retry_forever true', 'retry_max_interval 30s']) assert.ok(b.includes(line), line);
    }
    // Vector has no plan that compacts for Splunk.
    const sink = parseYaml(valuesText(await plan('vector', destination, host, { ...over, optimize: false }))).customConfig.sinks.destinations;
    assert.deepEqual(sink.buffer, { type: 'disk', max_size: 1073741824, when_full: 'drop_newest' });
    assert.equal(new Set(buffers.map((b) => /path (\S+)/.exec(b)![1])).size, buffers.length, 'each buffer has its own path');
  }
  for (const [destination, name] of [['elasticsearch', 'elasticsearch'], ['datadog', 'datadog'], ['cloudwatch', 'awscloudwatchlogs']] as const) {
    const exporter = parseYaml(valuesText(await plan('otel-collector', destination, HOSTS[destination]))).config.exporters[name];
    assert.deepEqual([exporter.sending_queue.sizer, exporter.sending_queue.queue_size], ['bytes', 268435456]);
    if (name === 'elasticsearch') assert.ok(exporter.retry.max_retries >= 1000000);
    else assert.equal(exporter.retry_on_failure.max_elapsed_time, 0);
  }
  assert.match(valuesText(await plan('filebeat', 'elasticsearch', HOSTS.elasticsearch)), /^ {6}queue\.disk:\n {8}max_size: 1GB$/m);
});

test('Fluentd starts while Elasticsearch is away, and sends no document type', async () => {
  const values = valuesText(await plan('fluentd', 'elasticsearch', HOSTS.elasticsearch));
  assert.match(values, /^\s+verify_es_version_at_startup false$/m);
  assert.match(values, /^\s+default_elasticsearch_version 8$/m);
});

test('Fluent Bit to Datadog: each event gets its source, service and host from its Kubernetes metadata', async () => {
  const filters = parseYaml(valuesText(await plan('fluentbit', 'datadog', HOSTS.datadog))).config.filters as string;
  const at = ['Operation lift', 'Copy tenx_k8s_container_name ddsource', 'Copy tenx_k8s_container_name service', 'Hard_copy tenx_k8s_host hostname', 'Remove_prefix tenx_k8s_'].map((l) => filters.indexOf(l));
  assert.ok(at.every((n, i) => n > (i === 0 ? 0 : at[i - 1])), String(at));
  assert.doesNotMatch(parseYaml(valuesText(await plan('fluentbit', 'elasticsearch', HOSTS.elasticsearch))).config.filters, /ddsource/);
});

test('Datadog source, service and host are set on each event by Fluentd, the Collector and Vector too', async () => {
  const fd = parseYaml(valuesText(await plan('fluentd', 'datadog', HOSTS.datadog))).fileConfigs['04_outputs.conf'] as string;
  for (const field of ['ddsource', 'service']) {
    const line = new RegExp(`^\\s+${field} \\$\\{(.+)\\}$`, 'm').exec(fd)![1];
    assert.ok(line.startsWith(`record["${field}"] || `) && line.endsWith('|| record.dig("kubernetes", "container_name")'), line);
  }
  assert.match(fd, /hostname "#\{ENV\['K8S_NODE_NAME'\]\}"/);

  const vector = parseYaml(valuesText(await plan('vector', 'datadog', HOSTS.datadog))).customConfig.transforms.returned.source as string;
  assert.match(vector, /source = \.ddsource \|\| own\.ddsource \|\| \.kubernetes\.container_name\n/);
  assert.match(vector, /service = \.service \|\| own\.service \|\| \.kubernetes\.container_name\n/);
  assert.match(vector, /\.hostname = \.kubernetes\.pod_node_name/);

  const otel = parseYaml(valuesText(await plan('otel-collector', 'datadog', HOSTS.datadog)));
  assert.deepEqual(otel.config.service.pipelines['logs/from-tenx'].processors, ['transform/datadog', 'groupbyattrs/datadog']);
  assert.deepEqual(otel.config.processors['groupbyattrs/datadog'].keys, ['service.name']);
  const [resource, log] = otel.config.processors['transform/datadog'].log_statements;
  assert.deepEqual(resource.statements, ['set(attributes["datadog.host.name"], "${env:TENX_NODE_NAME}")']);
  assert.ok(otel.extraEnvs.some((e: { name: string; valueFrom?: { fieldRef?: { fieldPath: string } } }) => e.name === 'TENX_NODE_NAME' && e.valueFrom?.fieldRef?.fieldPath === 'spec.nodeName'));
  const at = (needle: string) => log.statements.findIndex((l: string) => l.includes(needle));
  assert.ok(at('cache["ddsource"]') < at('"datadog.log.source"], resource.attributes["k8s.container.name"]'));
  assert.ok(at('cache["service"]') < at('"service.name"], resource.attributes["k8s.container.name"]'));

  for (const fw of ['fluentd', 'vector', 'otel-collector'] as const) {
    assert.doesNotMatch(valuesText(await plan(fw, 'elasticsearch', HOSTS.elasticsearch)), /ddsource|datadog/, fw);
  }
});

for (const fw of FORWARDERS) {
  test(`${fw}: the Receiver leaves the event boundaries as the forwarder set them, for every destination`, async () => {
    for (const d of Object.keys(HOSTS) as Array<keyof typeof HOSTS>) {
      if (BLOCKED.has(`${fw} ${d}`)) continue;
      const text = allFiles(await plan(fw, d, HOSTS[d]));
      assert.equal(text.match(/groupJoinLines/g)?.length, 1, d);
      assert.match(text, fw === 'filebeat' ? /value: "@run\/input\/forwarder\/filebeat [^"]* groupJoinLines false/ : /- "groupJoinLines"\n\s+- "false"/, d);
    }
  });
}

test('an empty line stops before the Receiver', async () => {
  const text = async (fw: ForwarderKind) => valuesText(await plan(fw, 'elasticsearch', HOSTS.elasticsearch));
  assert.match(await text('filebeat'), /exclude_lines: \['\^\[\\r\\n\]\*\$'\]/);
  assert.match(await text('logstash'), /if \[message\] =~ \/\\A\[\\r\\n\]\*\\z\/ \{\s*drop \{\s*\}\s*\}/);
  const operators = Object.values(parseYaml(await text('otel-collector')).config.receivers as Record<string, { operators?: Array<{ type: string }> }>).find((r) => r?.operators)!.operators!.map((o) => o.type);
  assert.ok(operators.indexOf('filter') > operators.indexOf('container'), operators.join());
  assert.equal(parseYaml(await text('vector')).customConfig.transforms.ingest.drop_on_abort, true);
});

test('Vector: a returned event does not show the loopback address as its host, and the start-up check of the handoff is off', async () => {
  const config = parseYaml(valuesText(await plan('vector', 'elasticsearch', HOSTS.elasticsearch))).customConfig;
  assert.match(config.transforms.returned.source, /if \.host == "127\.0\.0\.1" \{\s*del\(\.host\)\s*\}/);
  assert.equal(config.sinks.tenx_in.healthcheck.enabled, false);
  assert.equal(config.sinks.destinations.healthcheck, undefined);
});

for (const [fw, replaced, chart] of [
  ['fluentbit', /inputs, filters and outputs of the release's config/, 'fluent-bit'],
  ['filebeat', /the release's filebeat\.yml, .*its image/, 'filebeat'],
  ['logstash', /the release's pipelines\.yml/, 'logstash'],
  ['otel-collector', /exporters of the logs pipeline/, 'opentelemetry-collector'],
  ['vector', /sinks in the release's customConfig/, 'vector'],
] as const) {
  test(`${fw}: the upgrade of an existing release says what it replaces, saves the values and keeps the chart version`, async () => {
    const p = await plan(fw, 'elasticsearch', HOSTS.elasticsearch, { snapshot: snapshot(fw), releaseName: undefined, existingReleaseRoute: 'in-place' });
    const { commands } = p.install.find((s) => s.title.startsWith('Upgrade the '))!;
    const at = (needle: string) => commands!.findIndex((c) => c.includes(needle));
    const upgrade = commands!.findIndex((c) => c.startsWith('helm upgrade mine '));
    const saved = at('> mine-values-before-receiver.yaml');
    assert.ok(saved >= 0 && saved < upgrade);
    const text = commands![saved].split('\n').filter((l) => l.startsWith('#')).map((l) => l.slice(2)).join(' ');
    assert.match(text, replaced);
    assert.match(text, /A rollback undoes all of these changes\./);
    assert.match(p.notes.join('\n'), replaced);
    assert.match(commands![saved], /umask 077; helm -n logging get values mine -o yaml/);
    assert.match(commands![upgrade], /--version "\$\(cat mine-chart-version-before-receiver\)"/);

    const version = commands![at('> mine-chart-version-before-receiver')];
    const sed = /\| (sed [^>]*) >/.exec(version)![1];
    const listed = `- app_version: 1.2.3\n  chart: ${chart}-0.48.10\n  name: mine\n  namespace: logging\n`;
    assert.equal(spawnSync('bash', ['-c', sed], { input: listed, encoding: 'utf8' }).stdout, '0.48.10\n');

    const teardown = p.teardown.flatMap((s) => s.commands ?? []).join('\n');
    assert.match(teardown, /rollback mine .* && rm -f mine-revision-before-receiver mine-chart-version-before-receiver mine-values-before-receiver\.yaml/);
  });
}
