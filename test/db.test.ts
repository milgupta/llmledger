import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/db.ts';
import { makeRecord } from './helpers.ts';

test('insertRequest round-trips every field', () => {
  const store = new Store(':memory:');
  const rec = makeRecord({
    ts: 1_700_000_000_000,
    provider: 'anthropic',
    endpoint: '/v1/messages',
    model: 'claude-test',
    stream: true,
    ttfb_ms: 42,
    cached_tokens: 5,
    cache_write_tokens: 7,
    cost_usd: 0.0123,
  });
  const id = store.insertRequest(rec);
  assert.deepEqual(store.getRequest(id), { id, ...rec });
  assert.equal(store.countRequests(), 1);
  store.close();
});

test('null tokens, cost, feature and user are preserved as null', () => {
  const store = new Store(':memory:');
  const id = store.insertRequest(
    makeRecord({
      feature: null,
      user: null,
      model: null,
      input_tokens: null,
      output_tokens: null,
      cached_tokens: null,
      cache_write_tokens: null,
      cost_usd: null,
      fingerprint: null,
    }),
  );
  const row = store.getRequest(id);
  assert.equal(row?.cost_usd, null);
  assert.equal(row?.input_tokens, null);
  assert.equal(row?.feature, null);
  assert.equal(row?.fingerprint, null);
  store.close();
});

test('bodies are only stored when passed explicitly', () => {
  const store = new Store(':memory:');
  const a = store.insertRequest(makeRecord());
  const b = store.insertRequest(makeRecord(), { request_body: '{"q":1}', response_body: '{"a":2}' });
  assert.equal(store.getBodies(a), undefined);
  assert.deepEqual(store.getBodies(b), { request_body: '{"q":1}', response_body: '{"a":2}' });
  store.close();
});

test('data persists across reopen of a file database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'llmledger-db-'));
  try {
    const path = join(dir, 'ledger.db');
    const first = new Store(path);
    first.insertRequest(makeRecord({ feature: 'persisted' }));
    first.close();
    const second = new Store(path);
    assert.equal(second.countRequests(), 1);
    assert.equal(second.getRequest(1)?.feature, 'persisted');
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the requests table has no column that could hold credentials', () => {
  const store = new Store(':memory:');
  const cols = (store.db.prepare('PRAGMA table_info(requests)').all() as { name: string }[]).map(
    (c) => c.name,
  );
  for (const col of cols) {
    assert.doesNotMatch(col, /auth|key|header|secret|token$/i, `unexpected column ${col}`);
  }
  store.close();
});
