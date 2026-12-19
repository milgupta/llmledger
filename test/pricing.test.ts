import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { computeCost, costFor, findPrice, loadPricing, parsePricing } from '../src/pricing.ts';
import type { PricingTable, Usage } from '../src/pricing.ts';

const table: PricingTable = parsePricing({
  models: {
    'alpha': { input: 2, output: 10 },
    'alpha-mini': { input: 0.5, output: 2, cached_input: 0.05 },
    'beta-*': { input: 1, output: 1 },
    'beta-large*': { input: 9, output: 9 },
    'claude-x': { input: 3, output: 15, cached_input: 0.3, cache_write: 3.75, cache_write_1h: 6 },
    'tiered': {
      input: 1,
      output: 5,
      long_context: { above_input_tokens: 1000, input: 2, output: 10 },
    },
  },
});

const usage = (u: Partial<Usage>): Usage => ({
  input_tokens: 0,
  output_tokens: 0,
  cached_tokens: 0,
  cache_write_tokens: 0,
  ...u,
});

test('exact model id matches', () => {
  assert.equal(findPrice(table, 'alpha')?.input, 2);
  assert.equal(findPrice(table, 'alpha-mini')?.input, 0.5);
});

test('dated snapshots match their base model', () => {
  assert.equal(findPrice(table, 'alpha-2026-01-31')?.input, 2);
  assert.equal(findPrice(table, 'alpha-mini-2026-01-31')?.input, 0.5);
  assert.equal(findPrice(table, 'claude-x-20260131')?.input, 3);
  assert.equal(findPrice(table, 'alpha-latest')?.input, 2);
});

test('a plain key does not match a different model that merely shares the prefix', () => {
  assert.equal(findPrice(table, 'alpha-pro'), null);
  assert.equal(findPrice(table, 'alphabet'), null);
  assert.equal(findPrice(table, 'alpha-2'), null);
});

test('wildcard keys prefix-match and the longest prefix wins', () => {
  assert.equal(findPrice(table, 'beta-small')?.input, 1);
  assert.equal(findPrice(table, 'beta-large-v2')?.input, 9);
});

test('unknown, empty and null models have no price', () => {
  assert.equal(findPrice(table, 'gamma'), null);
  assert.equal(findPrice(table, ''), null);
  assert.equal(findPrice(table, null), null);
});

test('cost is tokens times per-million rates', () => {
  const price = findPrice(table, 'alpha');
  // 1000 * $2/M + 500 * $10/M = 0.002 + 0.005
  assert.equal(computeCost(price, usage({ input_tokens: 1000, output_tokens: 500 })), 0.007);
});

test('cached tokens use the cached rate when present, else the input rate', () => {
  const u = usage({ input_tokens: 1000, cached_tokens: 2000, output_tokens: 0 });
  // 1000 * 0.5/M + 2000 * 0.05/M
  assert.equal(computeCost(findPrice(table, 'alpha-mini'), u), 0.0006);
  // no cached_input on alpha: 3000 * 2/M
  assert.equal(computeCost(findPrice(table, 'alpha'), u), 0.006);
});

test('cache writes are split into 5-minute and 1-hour rates', () => {
  const u = usage({
    input_tokens: 100,
    output_tokens: 10,
    cached_tokens: 1000,
    cache_write_tokens: 400,
    cache_write_1h_tokens: 100,
  });
  // 100*3 + 10*15 + 1000*0.3 + 300*3.75 + 100*6 = 300+150+300+1125+600 = 2475 per 1e6
  assert.equal(computeCost(findPrice(table, 'claude-x'), u), 0.002475);
});

test('long-context rates apply only above the prompt-size threshold', () => {
  const price = findPrice(table, 'tiered');
  assert.equal(computeCost(price, usage({ input_tokens: 1000, output_tokens: 100 })), 0.0015);
  assert.equal(computeCost(price, usage({ input_tokens: 1001, output_tokens: 100 })), 0.003002);
  // cached tokens count towards prompt size
  assert.equal(
    computeCost(price, usage({ input_tokens: 1, cached_tokens: 1000, output_tokens: 0 })),
    0.002002,
  );
});

test('unknown model or missing usage yields null, never a guess', () => {
  assert.equal(computeCost(null, usage({ input_tokens: 5 })), null);
  assert.equal(computeCost(findPrice(table, 'alpha'), null), null);
  assert.equal(
    computeCost(findPrice(table, 'alpha'), {
      input_tokens: null,
      output_tokens: null,
      cached_tokens: null,
      cache_write_tokens: null,
    }),
    null,
  );
  assert.equal(costFor(table, ['nope', null, undefined], usage({ input_tokens: 5 })), null);
});

test('costFor falls back to later candidate ids', () => {
  assert.equal(costFor(table, ['my-alias', 'alpha'], usage({ input_tokens: 1_000_000 })), 2);
});

test('parsePricing rejects malformed entries', () => {
  assert.throws(() => parsePricing({}), /missing "models"/);
  assert.throws(() => parsePricing({ models: { a: { input: 1 } } }), /output must be a number/);
  assert.throws(() => parsePricing({ models: { a: { input: -1, output: 1 } } }), /non-negative/);
  assert.throws(() => parsePricing({ models: { a: { input: 1, output: 1, inptu: 2 } } }), /unknown field/);
});

test('the bundled pricing.json loads and cites its sources', async () => {
  const path = fileURLToPath(new URL('../pricing.json', import.meta.url));
  const loaded = loadPricing(path);
  assert.ok(Object.keys(loaded.models).length > 0);
  const raw = (await import('node:fs')).readFileSync(path, 'utf8');
  const doc = JSON.parse(raw) as { _sources: string[]; _retrieved: string };
  assert.ok(doc._sources.every((s) => /https:\/\//.test(s)));
  assert.match(doc._retrieved, /^\d{4}-\d{2}-\d{2}$/);
});
