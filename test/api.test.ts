import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/db.ts';
import { DAY_MS, HOUR_MS, breakdown, recentRequests, summary, timeseries } from '../src/queries.ts';
import { parseSince, startOfUtcMonth } from '../src/time.ts';
import { json, makeRecord, postJson, send, startApp, startMockUpstream } from './helpers.ts';

const NOW = Date.UTC(2026, 5, 15, 12, 30); // 2026-06-15T12:30Z

function seeded(): Store {
  const store = new Store(':memory:');
  const add = (o: Parameters<typeof makeRecord>[0]): number => store.insertRequest(makeRecord(o));
  // search: two priced requests an hour apart, by different users
  add({ ts: NOW - 3 * HOUR_MS, feature: 'search', user: 'ann', model: 'gpt-a', cost_usd: 0.01, input_tokens: 100, output_tokens: 10, latency_ms: 200 });
  add({ ts: NOW - 2 * HOUR_MS, feature: 'search', user: 'bob', model: 'gpt-a', cost_usd: 0.03, input_tokens: 300, output_tokens: 30, latency_ms: 400 });
  // chat: one priced, one failed, one on a model with no price
  add({ ts: NOW - 2 * HOUR_MS, feature: 'chat', user: 'ann', model: 'claude-b', cost_usd: 0.5, input_tokens: 1000, output_tokens: 500, latency_ms: 900, stream: true, ttfb_ms: 120 });
  add({ ts: NOW - 1 * HOUR_MS, feature: 'chat', user: 'ann', model: 'claude-b', status: 529, error: 'overloaded_error', cost_usd: null, input_tokens: null, output_tokens: null, latency_ms: 50 });
  add({ ts: NOW - 1 * HOUR_MS, feature: 'chat', user: 'bob', model: 'mystery', cost_usd: null, input_tokens: 7, output_tokens: 9, latency_ms: 100 });
  // unattributed, and one that is too old for a 7d window
  add({ ts: NOW - 30 * 60_000, feature: null, user: null, model: 'gpt-a', cost_usd: 0.002, input_tokens: 20, output_tokens: 2, latency_ms: 150 });
  add({ ts: NOW - 30 * DAY_MS, feature: 'search', user: 'ann', model: 'gpt-a', cost_usd: 9, input_tokens: 1, output_tokens: 1, latency_ms: 1 });
  return store;
}

const close = (a: number, b: number): boolean => Math.abs(a - b) < 1e-9;

test('parseSince understands relative spans, all, and ISO dates', () => {
  assert.equal(parseSince('30m', NOW), NOW - 30 * 60_000);
  assert.equal(parseSince('24h', NOW), NOW - DAY_MS);
  assert.equal(parseSince('7d', NOW), NOW - 7 * DAY_MS);
  assert.equal(parseSince('2w', NOW), NOW - 14 * DAY_MS);
  assert.equal(parseSince('all', NOW), 0);
  assert.equal(parseSince('2026-06-01T00:00:00Z', NOW), Date.UTC(2026, 5, 1));
  assert.throws(() => parseSince('soon', NOW), /Invalid time span/);
  assert.equal(startOfUtcMonth(NOW), Date.UTC(2026, 5, 1));
});

test('summary totals the window and counts errors and unpriced requests', () => {
  const store = seeded();
  const s = summary(store.db, NOW - 7 * DAY_MS);
  assert.equal(s.requests, 6);
  assert.ok(close(s.cost_usd ?? NaN, 0.542));
  assert.equal(s.input_tokens, 1427);
  assert.equal(s.output_tokens, 551);
  assert.equal(s.errors, 1);
  assert.equal(s.unpriced_requests, 1);
  assert.equal(s.avg_latency_ms, (200 + 400 + 900 + 50 + 100 + 150) / 6);
  assert.equal(s.avg_ttfb_ms, 120);
  assert.equal(summary(store.db, 0).requests, 7);
  store.close();
});

test('summary of an empty window has zero requests and null cost', () => {
  const store = new Store(':memory:');
  const s = summary(store.db, 0);
  assert.equal(s.requests, 0);
  assert.equal(s.cost_usd, null);
  assert.equal(s.errors, 0);
  store.close();
});

test('breakdown by feature, user and model', () => {
  const store = seeded();
  const since = NOW - 7 * DAY_MS;

  const byFeature = breakdown(store.db, 'feature', since);
  assert.deepEqual(byFeature.map((r) => r.key), ['chat', 'search', null]);
  const chat = byFeature[0];
  assert.equal(chat?.requests, 3);
  assert.ok(close(chat?.cost_usd ?? NaN, 0.5));
  assert.equal(chat?.errors, 1);
  assert.equal(chat?.unpriced_requests, 1);
  assert.ok(close(byFeature[1]?.cost_usd ?? NaN, 0.04));

  const byUser = breakdown(store.db, 'user', since);
  assert.deepEqual(byUser.map((r) => [r.key, r.requests]), [['ann', 3], ['bob', 2], [null, 1]]);

  const byModel = breakdown(store.db, 'model', since);
  const mystery = byModel.find((r) => r.key === 'mystery');
  // A model with no price has a null cost, not zero.
  assert.equal(mystery?.cost_usd, null);
  assert.equal(mystery?.output_tokens, 9);
  store.close();
});

test('timeseries buckets by hour and fills gaps with zeros', () => {
  const store = seeded();
  const buckets = timeseries(store.db, NOW - 4 * HOUR_MS, NOW, HOUR_MS);
  assert.deepEqual(
    buckets.map((b) => [new Date(b.t).getUTCHours(), b.requests]),
    [[8, 0], [9, 1], [10, 2], [11, 2], [12, 1]],
  );
  assert.ok(close(buckets[2]?.cost_usd ?? NaN, 0.53));
  assert.equal(buckets[3]?.errors, 1);
  // "all" starts at the first recorded request
  const all = timeseries(store.db, 0, NOW, DAY_MS);
  assert.equal(all.length, 31);
  assert.equal(all[0]?.requests, 1);
  assert.equal(all.at(-1)?.requests, 6);
  assert.deepEqual(timeseries(new Store(':memory:').db, 0, NOW, DAY_MS), []);
  store.close();
});

test('recentRequests returns newest first and applies filters and limit', () => {
  const store = seeded();
  assert.deepEqual(recentRequests(store.db, { limit: 3 }).map((r) => r.id), [7, 6, 5]);
  assert.deepEqual(recentRequests(store.db, { feature: 'search' }).map((r) => r.id), [7, 2, 1]);
  assert.deepEqual(recentRequests(store.db, { feature: 'chat', user: 'bob' }).map((r) => r.id), [5]);
  assert.equal(recentRequests(store.db, { model: 'claude-b' })[1]?.stream, true);
  store.close();
});

test('HTTP API reports what was proxied', async (t) => {
  const upstream = await startMockUpstream((_req, res) =>
    json(res, 200, { model: 'gpt-test', usage: { prompt_tokens: 1000, completion_tokens: 500 } }),
  );
  const ledger = await startApp(upstream.url, { storeBodies: true });
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });
  const call = (feature: string, user: string): Promise<unknown> =>
    postJson(
      `${ledger.url}/openai/v1/chat/completions`,
      { model: 'gpt-test', messages: [{ role: 'system', content: 'sys' }] },
      { 'x-ledger-feature': feature, 'x-ledger-user': user, authorization: 'Bearer sk-nope' },
    );
  await call('search', 'ann');
  await call('search', 'bob');
  await call('chat', 'ann');
  await ledger.app.flush();

  const get = async (path: string): Promise<any> => {
    const res = await send(`${ledger.url}/_ledger/api/${path}`, { method: 'GET' });
    assert.equal(res.status, 200, `${path} -> ${res.status} ${res.body.toString()}`);
    assert.match(String(res.headers['content-type']), /application\/json/);
    return JSON.parse(res.body.toString());
  };

  const s = await get('summary?since=1h');
  assert.equal(s.requests, 3);
  // each: 1000 * $1/M + 500 * $2/M. Sums are rounded to 1e-9 USD, so no float noise.
  assert.equal(s.cost_usd, 0.006);
  assert.equal(s.input_tokens, 3000);

  const b = await get('breakdown?by=feature&since=1h');
  assert.deepEqual(b.rows.map((r: any) => [r.key, r.requests]), [['search', 2], ['chat', 1]]);
  assert.deepEqual((await get('breakdown?by=user')).rows.map((r: any) => r.key), ['ann', 'bob']);
  assert.deepEqual((await get('breakdown?by=model')).rows.map((r: any) => r.key), ['gpt-test']);

  const ts = await get('timeseries?since=24h');
  assert.equal(ts.bucket, 'hour');
  assert.equal(ts.buckets.at(-1).requests, 3);
  assert.equal((await get('timeseries?since=30d')).bucket, 'day');

  const recent = await get('requests?limit=2');
  assert.deepEqual(recent.rows.map((r: any) => r.id), [3, 2]);
  assert.equal(recent.rows[0].feature, 'chat');
  assert.deepEqual((await get('requests?feature=search')).rows.map((r: any) => r.id), [2, 1]);

  const one = await get('requests/1');
  assert.equal(one.request.user, 'ann');
  assert.match(one.bodies.request_body, /"sys"/);

  // Nothing the API returns contains the caller's key.
  for (const path of ['summary', 'breakdown', 'timeseries', 'requests', 'requests/1']) {
    const raw = await send(`${ledger.url}/_ledger/api/${path}`, { method: 'GET' });
    assert.equal(raw.body.toString().includes('sk-nope'), false);
  }
});

test('HTTP API validates parameters and is read-only', async (t) => {
  const ledger = await startApp('http://127.0.0.1:9');
  t.after(() => ledger.close());
  const status = async (path: string, method = 'GET'): Promise<number> =>
    (await send(`${ledger.url}/_ledger/api/${path}`, { method })).status;

  assert.equal(await status('breakdown?by=password'), 400);
  assert.equal(await status('summary?since=yesterdayish'), 400);
  assert.equal(await status('timeseries?bucket=minute'), 400);
  assert.equal(await status('requests?limit=-1'), 400);
  assert.equal(await status('nope'), 404);
  assert.equal(await status('requests/999'), 404);
  assert.equal(await status('summary', 'POST'), 405);
  assert.equal(await status('summary', 'DELETE'), 405);
});

test('dashboard token gates the ledger API but not proxied traffic', async (t) => {
  const upstream = await startMockUpstream((_req, res) => json(res, 200, {}));
  const ledger = await startApp(upstream.url, { dashboardToken: 'open-sesame' });
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });
  const basic = (password: string): string => 'Basic ' + Buffer.from(`anyone:${password}`).toString('base64');
  const summaryStatus = async (authorization?: string): Promise<number> =>
    (await send(`${ledger.url}/_ledger/api/summary`, { method: 'GET', headers: authorization ? { authorization } : {} })).status;

  assert.equal(await summaryStatus(), 401);
  assert.equal(await summaryStatus(basic('wrong')), 401);
  assert.equal(await summaryStatus('Bearer open-sesame'), 401);
  assert.equal(await summaryStatus(basic('open-sesame')), 200);

  const proxied = await postJson(`${ledger.url}/openai/v1/chat/completions`, { model: 'gpt-test' }, { authorization: 'Bearer sk-caller' });
  assert.equal(proxied.status, 200);
  assert.equal(upstream.requests[0]?.headers['authorization'], 'Bearer sk-caller');
});
