import './helpers/no-aws.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';

const ts = createRequire(import.meta.url)('typescript') as typeof import('typescript');
const TEST_DIR = join(process.cwd(), 'test');
const HELPER = join(TEST_DIR, 'helpers', 'no-aws.js');

const EXPECTED = {
  AWS_CONFIG_FILE: '/dev/null',
  AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
  AWS_EC2_METADATA_DISABLED: 'true',
};
const UNSET = [
  'AWS_PROFILE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
  'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_ROLE_ARN',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_CREDENTIALS_FULL_URI',
];

function assertNoAws(env: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(EXPECTED)) assert.equal(env[name], value, name);
  for (const name of UNSET) assert.equal(env[name], undefined, `${name} is set`);
}

test('the test process has no AWS profile, credentials or instance metadata', () => {
  assertNoAws(process.env);
});

test('a child process inherits the same environment', () => {
  const out = execFileSync(process.execPath, ['-p', 'JSON.stringify(process.env)'], { encoding: 'utf8' });
  assertNoAws(JSON.parse(out));
});

test('every test file imports helpers/no-aws.js first', () => {
  const files = readdirSync(TEST_DIR, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.test.ts') && !f.includes('node_modules'))
    .map((f) => join(TEST_DIR, f));
  assert.ok(files.length > 0);
  const missing = files.filter((file) => {
    const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
    const first = sf.statements.find(ts.isImportDeclaration);
    const specifier = first && (first.moduleSpecifier as import('typescript').StringLiteral).text;
    return !specifier || resolve(dirname(file), specifier) !== HELPER;
  });
  assert.deepEqual(missing.map((f) => relative(TEST_DIR, f)), []);
});
