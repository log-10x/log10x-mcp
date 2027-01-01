import './helpers/no-aws.js';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { flush, recordToolCall, setEnvsProvider } from '../src/lib/self-telemetry.js';
import type { EnvConfig, Environments } from '../src/lib/environments.js';

const ENV_KEYS = ['LOG10X_TELEMETRY_URL', 'PROMETHEUS_REMOTE_WRITE_URL', 'LOG10X_MCP_READ_ONLY'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const savedFetch = globalThis.fetch;

const env = { nickname: 'test', apiKey: 'test-key', envId: 'test-env', permissions: 'WRITE' } as unknown as EnvConfig;
const envs = { all: [env], default: env, byNickname: new Map([['test', env]]) } as unknown as Environments;

let requests: Array<{ url: string; headers: Headers }> = [];

beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  requests = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    requests.push({ url, headers: new Headers(init.headers) });
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  setEnvsProvider(() => envs);
  recordToolCall('log10x_start', 'success', env.envId);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  globalThis.fetch = savedFetch;
  setEnvsProvider(() => null);
});

async function sentTo(url: string): Promise<Headers> {
  process.env.LOG10X_TELEMETRY_URL = url;
  await flush();
  assert.deepEqual(requests.map((r) => r.url), [url]);
  return requests[0].headers;
}

test('PROMETHEUS_REMOTE_WRITE_URL alone sends no telemetry', async () => {
  process.env.PROMETHEUS_REMOTE_WRITE_URL = 'https://prometheus.log10x.com/api/v1/write';
  await flush();
  assert.equal(requests.length, 0);
});

for (const url of ['https://prometheus.log10x.com/api/v1/write', 'https://log10x.com/api/v1/write']) {
  test(`${url} gets the account header`, async () => {
    assert.equal((await sentTo(url)).get('X-10X-Auth'), 'test-key/test-env');
  });
}

for (const url of [
  'https://prometheus.example.org/api/v1/write',
  'http://prometheus.log10x.com/api/v1/write',
  'https://evillog10x.com/api/v1/write',
  'https://log10x.com.example.org/api/v1/write',
  'https://example.org/log10x.com',
]) {
  test(`${url} gets no account header`, async () => {
    assert.equal((await sentTo(url)).has('X-10X-Auth'), false);
  });
}

for (const value of ['true', '1']) {
  test(`LOG10X_MCP_READ_ONLY=${value} sends no telemetry`, async () => {
    process.env.LOG10X_MCP_READ_ONLY = value;
    process.env.LOG10X_TELEMETRY_URL = 'https://prometheus.log10x.com/api/v1/write';
    await flush();
    assert.equal(requests.length, 0);
  });
}
