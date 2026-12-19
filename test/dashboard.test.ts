import assert from 'node:assert/strict';
import { test } from 'node:test';
import { send, startApp } from './helpers.ts';

test('dashboard is served at /, /_ledger and /_ledger/ as one self-contained page', async (t) => {
  const ledger = await startApp('http://127.0.0.1:9');
  t.after(() => ledger.close());

  const pages = await Promise.all(['/', '/_ledger', '/_ledger/'].map((p) => send(ledger.url + p, { method: 'GET' })));
  for (const page of pages) {
    assert.equal(page.status, 200);
    assert.match(String(page.headers['content-type']), /^text\/html/);
    assert.ok(page.body.equals(pages[0]?.body as Buffer));
  }
  const html = pages[0]?.body.toString() ?? '';
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /<title>llmledger<\/title>/);

  // Self-contained: nothing is loaded from another origin, and no external files at all.
  assert.doesNotMatch(html, /<script[^>]+src=/i);
  assert.doesNotMatch(html, /<link[^>]+href=/i);
  assert.doesNotMatch(html, /@import|url\(/i);
  const urls = html.match(/https?:\/\/[^\s"'`<>)]+/g) ?? [];
  assert.deepEqual(urls.filter((u) => !u.startsWith('http://www.w3.org/')), []);

  // The CSP enforces the same thing in the browser.
  const csp = String(pages[0]?.headers['content-security-policy']);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);

  // Works in both colour schemes.
  assert.match(html, /prefers-color-scheme: dark/);
  // Every API path the page requests exists.
  for (const endpoint of ['summary', 'timeseries', 'breakdown', 'budgets', 'regressions', 'requests']) {
    assert.ok(html.includes(`'${endpoint}`), `dashboard never requests ${endpoint}`);
    const res = await send(`${ledger.url}/_ledger/api/${endpoint}`, { method: 'GET' });
    assert.equal(res.status, 200, endpoint);
  }
});

test('dashboard never interpolates ledger data into HTML strings', async (t) => {
  const ledger = await startApp('http://127.0.0.1:9');
  t.after(() => ledger.close());
  const html = (await send(ledger.url + '/', { method: 'GET' })).body.toString();
  // Feature and user names come from request headers, i.e. from callers.
  assert.doesNotMatch(html, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

test('dashboard requires the token when one is configured; health does not', async (t) => {
  const ledger = await startApp('http://127.0.0.1:9', { dashboardToken: 's3cret' });
  t.after(() => ledger.close());
  const anonymous = await send(ledger.url + '/', { method: 'GET' });
  assert.equal(anonymous.status, 401);
  assert.match(String(anonymous.headers['www-authenticate']), /^Basic/);
  const authed = await send(ledger.url + '/', {
    method: 'GET',
    headers: { authorization: 'Basic ' + Buffer.from('me:s3cret').toString('base64') },
  });
  assert.equal(authed.status, 200);
  assert.equal((await send(ledger.url + '/_ledger/health', { method: 'GET' })).status, 200);
});
