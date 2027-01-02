/** tenx-recur changes nothing when LOG10X_MCP_READ_ONLY is set, for every run kind. */
import './helpers/no-aws.js';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../src/bin/tenx-recur.js', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'recur-read-only-'));
after(() => rmSync(root, { recursive: true, force: true }));

const KINDS: Record<string, string[]> = {
  standard: ['  target_percent: 30', '  severity_rules:', '    DEBUG: drop'],
  budget: ['  budget_usd_monthly: 20', '  standard_indexes:', '    - main'],
  rows: ['  rows_per_hour: 120000'],
  'hot tier': ['  hot_tier_gb: 120'],
  'keep every event': [],
};

async function recur(kind: string, readOnly: boolean, repo: string, plane: string[] = []) {
  const dir = mkdtempSync(join(root, 'run-'));
  const bin = join(dir, 'bin');
  const home = join(dir, 'home');
  const calls = join(dir, 'calls.log');
  mkdirSync(bin);
  mkdirSync(home);
  for (const tool of ['git', 'gh', 'aws', 'kubectl']) {
    writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> "${calls}"\nexit 1\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  let requests = 0;
  const server = createServer((_req, res) => {
    requests += 1;
    res.statusCode = 503;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const policy = join(dir, 'policy.yaml');
  writeFileSync(policy, [
    'schema_version: "1.0"', 'reduction:', '  target_services: []', ...KINDS[kind], '  exceptions: []',
    'config_plane:', `  repo: ${repo}`, '  env_id: env-1', ...plane, '',
  ].join('\n'));
  const child = spawn(process.execPath, [BIN, '--policy', policy], {
    cwd: dir,
    env: {
      PATH: bin,
      HOME: home,
      AWS_CONFIG_FILE: '/dev/null',
      AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
      AWS_EC2_METADATA_DISABLED: 'true',
      LOG10X_METRICS_BACKEND_KIND: 'prometheus',
      LOG10X_METRICS_URL: url,
      LOG10X_RETRY_BASE_MS: '1',
      ...(readOnly ? { LOG10X_MCP_READ_ONLY: 'true' } : {}),
    },
  });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const code = await new Promise<number | null>((r) => child.on('close', r));
  await new Promise<void>((r) => server.close(() => r()));
  return {
    code, output, requests,
    calls: existsSync(calls) ? readFileSync(calls, 'utf8') : '',
    homeFiles: readdirSync(home),
  };
}

for (const kind of Object.keys(KINDS)) {
  test(`read-only: the ${kind} run exits 0 and calls nothing`, async () => {
    const plane = ['budget', 'rows', 'hot tier'].includes(kind) ? ['  delivery: configmap', '  namespace: logging'] : [];
    const r = await recur(kind, true, 's3://example-bucket/config', plane);
    assert.equal(r.code, 0, r.output);
    assert.equal(r.calls, '');
    assert.equal(r.requests, 0);
    assert.deepEqual(r.homeFiles, []);
    assert.equal(r.output.trim().split('\n').length, 1, r.output);
    assert.match(r.output, /read-only mode, nothing was changed/);
  });
}

test('without the switch the same run does call out', async () => {
  const r = await recur('keep every event', false, 's3://example-bucket/config');
  assert.match(r.calls, /^aws s3 cp /m);
});
