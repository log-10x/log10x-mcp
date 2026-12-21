import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isOpenableUrl, tryOpenBrowser } from '../src/lib/open-browser.js';

const HOST = 'auth.example.test';

test('accepts an https URL on the Auth0 host', () => {
  assert.equal(isOpenableUrl(`https://${HOST}/activate?user_code=ABCD-EFGH`, HOST), true);
});

test('rejects anything that is not https on the Auth0 host, without spawning', () => {
  const rejects = [
    `http://${HOST}/activate?user_code=ABCD-EFGH`,
    'https://evil.example/activate',
    `https://${HOST}.evil.example/activate`,
    `https://evil.example/?x=${HOST}`,
    'https://evil.example/"&calc.exe&"',
    'https://evil.example/$(touch /tmp/x);`id`|sh',
    `file:///${HOST}/etc/passwd`,
    `javascript:alert('${HOST}')`,
    'not a url',
    '',
  ];
  for (const url of rejects) {
    assert.equal(isOpenableUrl(url, HOST), false, url);
    assert.equal(tryOpenBrowser(url, HOST), false, url);
  }
});
