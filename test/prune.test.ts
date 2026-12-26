import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/commands.ts';
import { Store } from '../src/db.ts';
import { prune } from '../src/prune.ts';
import { makeRecord } from './helpers.ts';

const DAY = 86_400_000;
const bodies = (text: string) => ({ request_body: text, response_body: text });

function seeded(path: string, now: number) {
  const store = new Store(path);
  const old = store.insertRequest(makeRecord({ ts: now - 100 * DAY }), bodies('OLD-BODY-MARKER'));
  const oldBare = store.insertRequest(makeRecord({ ts: now - 91 * DAY }));
  const recent = store.insertRequest(makeRecord({ ts: now - DAY }), bodies('RECENT-BODY-MARKER'));
  return { store, old, oldBare, recent };
}

async function cli(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(args, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function tempDb(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'llmledger-prune-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'ledger.db');
}

test('prune deletes old requests with their bodies and keeps newer ones', () => {
  const now = Date.now();
  const { store, old, oldBare, recent } = seeded(':memory:', now);
  assert.deepEqual(prune(store.db, now - 90 * DAY), { requests: 2, bodies: 1 });
  assert.equal(store.getRequest(old), undefined);
  assert.equal(store.getBodies(old), undefined);
  assert.equal(store.getRequest(oldBare), undefined);
  assert.equal(store.getBodies(recent)?.request_body, 'RECENT-BODY-MARKER');
  assert.deepEqual(prune(store.db, now - 90 * DAY), { requests: 0, bodies: 0 });
  store.close();
});

test('a request exactly at the cutoff is kept', () => {
  const store = new Store(':memory:');
  const at = store.insertRequest(makeRecord({ ts: 1000 }));
  const before = store.insertRequest(makeRecord({ ts: 999 }));
  assert.deepEqual(prune(store.db, 1000), { requests: 1, bodies: 0 });
  assert.ok(store.getRequest(at));
  assert.equal(store.getRequest(before), undefined);
  store.close();
});

test('bodiesOnly keeps the request rows; dryRun changes nothing', () => {
  const now = Date.now();
  const { store, old, recent } = seeded(':memory:', now);
  const cutoff = now - 90 * DAY;
  assert.deepEqual(prune(store.db, cutoff, { dryRun: true }), { requests: 2, bodies: 1 });
  assert.deepEqual(prune(store.db, cutoff, { dryRun: true, bodiesOnly: true }), { requests: 0, bodies: 1 });
  assert.equal(store.countRequests(), 3);
  assert.ok(store.getBodies(old));

  assert.deepEqual(prune(store.db, cutoff, { bodiesOnly: true }), { requests: 0, bodies: 1 });
  assert.equal(store.countRequests(), 3);
  assert.equal(store.getBodies(old), undefined);
  assert.ok(store.getBodies(recent));
  store.close();
});

test('pruned body text is gone from the database file', async (t) => {
  const db = tempDb(t);
  seeded(db, Date.now()).store.close();
  assert.ok(readFileSync(db).includes('OLD-BODY-MARKER'));
  const result = await cli('prune', '--db', db, '--older-than', '90d');
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /^Deleted 2 request\(s\) and 1 stored body record\(s\) from before /);
  assert.equal(readFileSync(db).includes('OLD-BODY-MARKER'), false);
  assert.ok(readFileSync(db).includes('RECENT-BODY-MARKER'));
});

test('prune --dry-run reports without deleting', async (t) => {
  const db = tempDb(t);
  seeded(db, Date.now()).store.close();
  const result = await cli('prune', '--db', db, '--older-than', '90d', '--dry-run');
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /^Would delete 2 request\(s\)/);
  const store = new Store(db);
  assert.equal(store.countRequests(), 3);
  store.close();
});

test('prune refuses a missing, unbounded or future cutoff and deletes nothing', async (t) => {
  const db = tempDb(t);
  seeded(db, Date.now()).store.close();
  for (const args of [[], ['--older-than', 'all'], ['--older-than', ' ALL '], ['--older-than', '2999-01-01'], ['--older-than', 'soon'], ['--since', '90d']]) {
    const result = await cli('prune', '--db', db, ...args);
    assert.equal(result.code, 1, `prune ${args.join(' ')}`);
  }
  const store = new Store(db);
  assert.equal(store.countRequests(), 3);
  store.close();
});

test('prune warns when it removes spend from the current budget month', async (t) => {
  const db = tempDb(t);
  const store = new Store(db);
  store.insertRequest(makeRecord({ ts: Date.now() - 1 }));
  store.close();
  const bodiesOnly = await cli('prune', '--db', db, '--older-than', '0m', '--bodies-only');
  assert.equal(bodiesOnly.err, '');
  const result = await cli('prune', '--db', db, '--older-than', '0m');
  assert.equal(result.code, 0, result.err);
  assert.match(result.err, /budget/);
});
