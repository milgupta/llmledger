import assert from 'node:assert/strict';
import { test } from 'node:test';
import { budgetReport, parseBudgets } from '../src/budgets.ts';
import { Store } from '../src/db.ts';
import { makeRecord, send, startApp } from './helpers.ts';

const NOW = Date.UTC(2026, 5, 15, 12); // mid-June 2026

function seeded(): Store {
  const store = new Store(':memory:');
  const add = (ts: number, feature: string | null, cost_usd: number | null): number =>
    store.insertRequest(makeRecord({ ts, feature, cost_usd }));
  add(Date.UTC(2026, 5, 1, 0, 0, 1), 'search', 10);
  add(Date.UTC(2026, 5, 10), 'search', 15);
  add(Date.UTC(2026, 5, 10), 'search', null); // unpriced: contributes nothing
  add(Date.UTC(2026, 5, 12), 'chat', 120);
  add(Date.UTC(2026, 5, 12), null, 5);
  add(Date.UTC(2026, 4, 31, 23, 59), 'search', 1000); // May: previous month
  return store;
}

test('month-to-date spend per feature against its budget', () => {
  const store = seeded();
  const report = budgetReport(store.db, { search: 100, chat: 100, idle: 50, '*': 300 }, NOW);
  assert.equal(report.month, '2026-06');
  assert.equal(report.month_start, Date.UTC(2026, 5, 1));
  // Sorted by how much of the budget is used.
  assert.deepEqual(report.budgets, [
    { feature: 'chat', budget_usd: 100, spent_usd: 120, used: 1.2, over: true },
    { feature: '*', budget_usd: 300, spent_usd: 150, used: 0.5, over: false },
    { feature: 'search', budget_usd: 100, spent_usd: 25, used: 0.25, over: false },
    { feature: 'idle', budget_usd: 50, spent_usd: 0, used: 0, over: false },
  ]);
  store.close();
});

test('the month rolls over at the UTC boundary', () => {
  const store = seeded();
  const may = budgetReport(store.db, { search: 2000 }, Date.UTC(2026, 4, 31, 23, 59, 59));
  assert.equal(may.month, '2026-05');
  assert.equal(may.budgets[0]?.spent_usd, 1000);
  const july = budgetReport(store.db, { search: 2000 }, Date.UTC(2026, 6, 1));
  assert.equal(july.budgets[0]?.spent_usd, 0);
  store.close();
});

test('no budgets configured yields an empty list; a zero budget with spend is over', () => {
  const store = seeded();
  assert.deepEqual(budgetReport(store.db, {}, NOW).budgets, []);
  assert.deepEqual(budgetReport(store.db, { chat: 0 }, NOW).budgets, [
    { feature: 'chat', budget_usd: 0, spent_usd: 120, used: 1, over: true },
  ]);
  store.close();
});

test('parseBudgets validates the config section', () => {
  assert.deepEqual(parseBudgets(undefined), {});
  assert.deepEqual(parseBudgets({ search: 100, '*': 500 }), { search: 100, '*': 500 });
  assert.throws(() => parseBudgets([100]), /must be an object/);
  assert.throws(() => parseBudgets({ search: '100' }), /non-negative number/);
  assert.throws(() => parseBudgets({ search: -1 }), /non-negative number/);
});

test('GET /_ledger/api/budgets reflects configured budgets', async (t) => {
  const ledger = await startApp('http://127.0.0.1:9', { budgets: { search: 10 } });
  t.after(() => ledger.close());
  ledger.app.store.insertRequest(makeRecord({ feature: 'search', cost_usd: 4 }));

  const res = await send(`${ledger.url}/_ledger/api/budgets`, { method: 'GET' });
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body.toString());
  assert.match(body.month, /^\d{4}-\d{2}$/);
  assert.deepEqual(body.budgets, [{ feature: 'search', budget_usd: 10, spent_usd: 4, used: 0.4, over: false }]);
});
