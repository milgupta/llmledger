import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/db.ts';
import { DEFAULT_THRESHOLDS, analyseRegressions, compareVersions } from '../src/regression.ts';
import { makeRecord, send, startApp } from './helpers.ts';

const base = { avg_latency_ms: 1000, avg_output_tokens: 200, error_rate: 0.01, cost_per_request: 0.01 };
const metrics = (current: Partial<typeof base>): string[] =>
  compareVersions(base, { ...base, ...current }).map((f) => f.metric);

test('identical or better versions raise no flags', () => {
  assert.deepEqual(metrics({}), []);
  assert.deepEqual(metrics({ avg_latency_ms: 500, avg_output_tokens: 50, error_rate: 0, cost_per_request: 0.001 }), []);
});

test('latency: flagged only past +25% and +100ms', () => {
  assert.deepEqual(metrics({ avg_latency_ms: 1250 }), []); // exactly 25% is not "more than"
  assert.deepEqual(metrics({ avg_latency_ms: 1260 }), ['latency']);
  // +50% but only +40ms: too small in absolute terms to matter
  assert.deepEqual(compareVersions({ ...base, avg_latency_ms: 80 }, { ...base, avg_latency_ms: 120 }), []);
});

test('output tokens: flagged only past +25% and +10 tokens', () => {
  assert.deepEqual(metrics({ avg_output_tokens: 250 }), []);
  assert.deepEqual(metrics({ avg_output_tokens: 251 }), ['output_tokens']);
  assert.deepEqual(compareVersions({ ...base, avg_output_tokens: 10 }, { ...base, avg_output_tokens: 18 }), []);
});

test('error rate: flagged past +5 percentage points (absolute)', () => {
  assert.deepEqual(metrics({ error_rate: 0.06 }), []);
  assert.deepEqual(metrics({ error_rate: 0.07 }), ['error_rate']);
  const [flag] = compareVersions(base, { ...base, error_rate: 0.11 });
  assert.ok(flag && Math.abs(flag.change - 0.1) < 1e-12);
});

test('cost per request: flagged past +20%', () => {
  assert.deepEqual(metrics({ cost_per_request: 0.012 }), []);
  assert.deepEqual(metrics({ cost_per_request: 0.0121 }), ['cost']);
  // Unpriced versions cannot be compared on cost.
  assert.deepEqual(metrics({ cost_per_request: null as unknown as number }), []);
  assert.deepEqual(compareVersions({ ...base, cost_per_request: null }, base), []);
});

test('several regressions are reported together with their sizes', () => {
  const flags = compareVersions(base, { avg_latency_ms: 2000, avg_output_tokens: 400, error_rate: 0.2, cost_per_request: 0.03 });
  assert.deepEqual(flags.map((f) => f.metric), ['latency', 'output_tokens', 'error_rate', 'cost']);
  assert.equal(flags[0]?.change, 1);
  assert.equal(flags[0]?.previous, 1000);
  assert.equal(flags[0]?.current, 2000);
});

const T0 = Date.UTC(2026, 5, 1);
const MIN = 60_000;

/** Insert `n` requests for one prompt version, one minute apart starting at `start`. */
function seed(
  store: Store,
  feature: string,
  fingerprint: string,
  start: number,
  n: number,
  overrides: Parameters<typeof makeRecord>[0] = {},
  errors = 0,
): void {
  for (let i = 0; i < n; i++) {
    const failed = i < errors;
    store.insertRequest(
      makeRecord({
        ts: start + i * MIN,
        feature,
        fingerprint,
        latency_ms: 1000,
        output_tokens: 200,
        cost_usd: 0.01,
        ...overrides,
        ...(failed ? { status: 500, error: 'server_error', output_tokens: null, cost_usd: null, latency_ms: 5 } : {}),
      }),
    );
  }
}

test('a new prompt version that is slower and wordier is flagged against the previous one', () => {
  const store = new Store(':memory:');
  seed(store, 'summarise', 'v1v1v1v1v1v1', T0, 30);
  seed(store, 'summarise', 'v2v2v2v2v2v2', T0 + 100 * MIN, 30, { latency_ms: 1600, output_tokens: 320, cost_usd: 0.016 });
  seed(store, 'search', 'aaaaaaaaaaaa', T0, 25);
  seed(store, 'search', 'bbbbbbbbbbbb', T0 + 100 * MIN, 25, { latency_ms: 900 });

  const result = analyseRegressions(store.db, 0);
  // Regressed features sort first.
  assert.deepEqual(result.map((f) => [f.feature, f.regressed]), [['summarise', true], ['search', false]]);

  const [v1, v2] = result[0]?.versions ?? [];
  assert.equal(v1?.fingerprint, 'v1v1v1v1v1v1');
  assert.equal(v1?.status, 'baseline');
  assert.equal(v1?.compared_to, null);
  assert.equal(v1?.requests, 30);
  assert.equal(v1?.avg_latency_ms, 1000);
  assert.equal(v1?.first_seen, T0);

  assert.equal(v2?.status, 'regressed');
  assert.equal(v2?.compared_to, 'v1v1v1v1v1v1');
  assert.deepEqual(v2?.flags.map((f) => f.metric), ['latency', 'output_tokens', 'cost']);
  const latency = v2?.flags[0];
  assert.ok(latency && Math.abs(latency.change - 0.6) < 1e-9);

  assert.deepEqual(result[1]?.versions.map((v) => v.status), ['baseline', 'ok']);
  store.close();
});

test('error rate is computed over all requests; latency and tokens over successful ones', () => {
  const store = new Store(':memory:');
  seed(store, 'chat', 'v1v1v1v1v1v1', T0, 40);
  seed(store, 'chat', 'v2v2v2v2v2v2', T0 + 100 * MIN, 40, {}, 8); // 20% failures, which are fast
  const [feature] = analyseRegressions(store.db, 0);
  const v2 = feature?.versions[1];
  assert.equal(v2?.error_rate, 0.2);
  assert.equal(v2?.avg_latency_ms, 1000); // the 5ms failures do not drag the average down
  assert.equal(v2?.avg_output_tokens, 200);
  assert.deepEqual(v2?.flags.map((f) => f.metric), ['error_rate']);
  store.close();
});

test('versions with too little data are not judged and are skipped as a baseline', () => {
  const store = new Store(':memory:');
  seed(store, 'chat', 'v1v1v1v1v1v1', T0, 30);
  // A brief, terrible experiment: only 3 requests.
  seed(store, 'chat', 'v2v2v2v2v2v2', T0 + 100 * MIN, 3, { latency_ms: 9000 });
  // v3 is slightly slower than v1, and much faster than v2.
  seed(store, 'chat', 'v3v3v3v3v3v3', T0 + 200 * MIN, 30, { latency_ms: 1100 });
  // v4 does not have enough requests yet.
  seed(store, 'chat', 'v4v4v4v4v4v4', T0 + 300 * MIN, 19, { latency_ms: 5000 });

  const [feature] = analyseRegressions(store.db, 0);
  assert.deepEqual(
    feature?.versions.map((v) => [v.status, v.compared_to]),
    [
      ['baseline', null],
      ['insufficient_data', null],
      ['ok', 'v1v1v1v1v1v1'],
      ['insufficient_data', null],
    ],
  );
  assert.equal(feature?.regressed, false);
  store.close();
});

test('a later fix clears the feature-level flag but keeps the history', () => {
  const store = new Store(':memory:');
  seed(store, 'chat', 'v1v1v1v1v1v1', T0, 20);
  seed(store, 'chat', 'v2v2v2v2v2v2', T0 + 100 * MIN, 20, { latency_ms: 3000 });
  seed(store, 'chat', 'v3v3v3v3v3v3', T0 + 200 * MIN, 20, { latency_ms: 1000 });
  const [feature] = analyseRegressions(store.db, 0);
  assert.deepEqual(feature?.versions.map((v) => v.status), ['baseline', 'regressed', 'ok']);
  assert.equal(feature?.regressed, false);
  store.close();
});

test('version order uses first-ever sighting; stats use only the window', () => {
  const store = new Store(':memory:');
  // v1 has been around for a long time and is still in use inside the window.
  seed(store, 'chat', 'v1v1v1v1v1v1', T0, 50, { latency_ms: 400 });
  seed(store, 'chat', 'v2v2v2v2v2v2', T0 + 1000 * MIN, 25, { latency_ms: 1000 });
  seed(store, 'chat', 'v1v1v1v1v1v1', T0 + 1100 * MIN, 25, { latency_ms: 1000 });

  const windowStart = T0 + 900 * MIN;
  const [feature] = analyseRegressions(store.db, windowStart);
  const [first, second] = feature?.versions ?? [];
  assert.equal(first?.fingerprint, 'v1v1v1v1v1v1'); // older, although its in-window requests are newer
  assert.equal(first?.first_seen, T0);
  assert.equal(first?.requests, 25);
  assert.equal(first?.avg_latency_ms, 1000); // the old 400ms requests are outside the window
  assert.equal(second?.status, 'ok');
  store.close();
});

test('requests without a feature or a fingerprint are ignored; thresholds are configurable', () => {
  const store = new Store(':memory:');
  seed(store, 'chat', 'v1v1v1v1v1v1', T0, 5);
  seed(store, 'chat', 'v2v2v2v2v2v2', T0 + 100 * MIN, 5, { latency_ms: 1200 });
  for (let i = 0; i < 30; i++) {
    store.insertRequest(makeRecord({ ts: T0 + i, feature: null, fingerprint: 'zzzzzzzzzzzz' }));
    store.insertRequest(makeRecord({ ts: T0 + i, feature: 'nofp', fingerprint: null }));
  }
  assert.deepEqual(analyseRegressions(store.db, 0).map((f) => f.feature), ['chat']);
  assert.equal(analyseRegressions(store.db, 0)[0]?.regressed, false);

  const strict = { ...DEFAULT_THRESHOLDS, minRequests: 5, latencyIncrease: 0.1 };
  assert.equal(analyseRegressions(store.db, 0, strict)[0]?.regressed, true);
  store.close();
});

test('GET /_ledger/api/regressions returns features, versions and the thresholds in force', async (t) => {
  const ledger = await startApp('http://127.0.0.1:9');
  t.after(() => ledger.close());
  const now = Date.now();
  seed(ledger.app.store, 'summarise', 'v1v1v1v1v1v1', now - 120 * MIN, 20);
  seed(ledger.app.store, 'summarise', 'v2v2v2v2v2v2', now - 60 * MIN, 20, { cost_usd: 0.05 });

  const res = await send(`${ledger.url}/_ledger/api/regressions?since=1d`, { method: 'GET' });
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body.toString());
  assert.deepEqual(body.thresholds, DEFAULT_THRESHOLDS);
  assert.equal(body.features[0].feature, 'summarise');
  assert.equal(body.features[0].regressed, true);
  assert.deepEqual(body.features[0].versions[1].flags.map((f: { metric: string }) => f.metric), ['cost']);
});
