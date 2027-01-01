/** Retriever requests carry no Log10x account header. */
import './helpers/no-aws.js';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { EnvConfig } from '../src/lib/environments.js';
import { clearRetrieverResolutionCacheForTest, submitQuery } from '../src/lib/retriever-api.js';

const ENV = { nickname: 'test', apiKey: 'account-key-1', envId: 'account-env-1' } as EnvConfig;
const KEYS = [
  '__SAVE_LOG10X_RETRIEVER_URL__', '__SAVE_LOG10X_RETRIEVER_BUCKET__', 'LOG10X_API_KEY', 'LOG10X_ENV_ID',
  'LOG10X_RETRIEVER_AUTH_HEADER', 'LOG10X_RETRIEVER_AUTH_VALUE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY',
];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const realFetch = globalThis.fetch;
let sent: Array<{ url: string; headers: Headers; body: string }> = [];

beforeEach(() => {
  sent = [];
  clearRetrieverResolutionCacheForTest();
  process.env.__SAVE_LOG10X_RETRIEVER_URL__ = 'http://retriever.test:8080';
  process.env.__SAVE_LOG10X_RETRIEVER_BUCKET__ = 'example-bucket';
  process.env.LOG10X_API_KEY = 'account-key-1';
  process.env.LOG10X_ENV_ID = 'account-env-1';
  delete process.env.LOG10X_RETRIEVER_AUTH_HEADER;
  delete process.env.LOG10X_RETRIEVER_AUTH_VALUE;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(input), headers: new Headers(init?.headers), body: String(init?.body) });
    return new Response(JSON.stringify({ queryId: 'q1' }), { status: 200 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  clearRetrieverResolutionCacheForTest();
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

async function submit() {
  await submitQuery(ENV, { id: 'q1', search: 'x' });
  assert.equal(sent.length, 1);
  const r = sent[0];
  assert.doesNotMatch(JSON.stringify([r.url, [...r.headers], r.body]), /account-(key|env)-1/);
  assert.equal(r.headers.has('X-10X-Auth'), false);
  return r.headers;
}

test('no auth header by default', async () => {
  assert.deepEqual([...(await submit()).keys()], ['content-type']);
});

test('both custom variables add that header only', async () => {
  process.env.LOG10X_RETRIEVER_AUTH_HEADER = 'X-Proxy-Auth';
  process.env.LOG10X_RETRIEVER_AUTH_VALUE = 'proxy-value';
  const headers = await submit();
  assert.deepEqual([...headers.keys()].sort(), ['content-type', 'x-proxy-auth']);
  assert.equal(headers.get('X-Proxy-Auth'), 'proxy-value');
});

for (const name of ['LOG10X_RETRIEVER_AUTH_HEADER', 'LOG10X_RETRIEVER_AUTH_VALUE']) {
  test(`${name} alone adds nothing`, async () => {
    process.env[name] = 'X-Proxy-Auth';
    assert.deepEqual([...(await submit()).keys()], ['content-type']);
  });
}

test('a Lambda Function URL request is signed', async () => {
  process.env.__SAVE_LOG10X_RETRIEVER_URL__ = 'https://abc.lambda-url.us-east-1.on.aws/';
  process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLE';
  process.env.AWS_SECRET_ACCESS_KEY = 'example-secret';
  const headers = await submit();
  assert.match(headers.get('authorization') ?? '', /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
});
