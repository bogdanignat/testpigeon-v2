// The pack's own tests: pnpm test:pack
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { site } from 'testpigeon2/sdk';
import { appEnv, browserNode } from './app.ts';

test('the target is TARGET_BASE_URL, or the testUrl of the site', () => {
  assert.equal(appEnv({}).baseUrl, site.testUrl);
  assert.equal(appEnv({ TARGET_BASE_URL: 'http://127.0.0.1:1' }).baseUrl, 'http://127.0.0.1:1');
});

test('app.browser takes only the fields of its action', () => {
  const accepts = (input: object) => browserNode.inputSchema?.safeParse(input).success;
  assert.equal(accepts({ action: 'route', path: '/settings' }), true);
  assert.equal(accepts({ action: 'route', path: '/settings', text: 'x' }), false);
});
