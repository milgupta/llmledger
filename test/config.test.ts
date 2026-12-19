import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BUNDLED_PRICING_PATH, defaultConfig, loadConfig } from '../src/config.ts';
import { DEFAULT_THRESHOLDS } from '../src/regression.ts';

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'llmledger-config-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('defaults are private by default', () => {
  const config = loadConfig({ cwd: tmpdir(), env: {} });
  assert.deepEqual(config, defaultConfig());
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.storeBodies, false);
  assert.equal(config.dashboardToken, null);
  assert.equal(config.pricingPath, BUNDLED_PRICING_PATH);
  assert.equal(config.upstreams.openai, 'https://api.openai.com');
  assert.equal(config.upstreams.anthropic, 'https://api.anthropic.com');
});

test('config file is picked up from cwd; paths resolve relative to it', () => {
  withDir((dir) => {
    writeFileSync(
      join(dir, 'llmledger.config.json'),
      JSON.stringify({
        port: 9000,
        db: 'data/ledger.db',
        pricing: 'my-pricing.json',
        upstreams: { openai: 'http://localhost:1234' },
        budgets: { search: 50, '*': 200 },
        regression: { minRequests: 5, costIncrease: 0.5 },
        _comment: 'keys starting with _ are ignored',
      }),
    );
    const config = loadConfig({ cwd: dir, env: {} });
    assert.equal(config.port, 9000);
    assert.equal(config.dbPath, join(dir, 'data/ledger.db'));
    assert.equal(config.pricingPath, join(dir, 'my-pricing.json'));
    assert.equal(config.upstreams.openai, 'http://localhost:1234');
    assert.equal(config.upstreams.anthropic, 'https://api.anthropic.com');
    assert.deepEqual(config.budgets, { search: 50, '*': 200 });
    assert.deepEqual(config.regression, { ...DEFAULT_THRESHOLDS, minRequests: 5, costIncrease: 0.5 });
  });
});

test('precedence: flags over environment over file', () => {
  withDir((dir) => {
    writeFileSync(join(dir, 'c.json'), JSON.stringify({ port: 1, host: 'file-host', db: 'file.db' }));
    const config = loadConfig({
      cwd: dir,
      configPath: 'c.json',
      env: { LLMLEDGER_PORT: '2', LLMLEDGER_HOST: 'env-host', LLMLEDGER_STORE_BODIES: 'true', LLMLEDGER_DB: '' },
      flags: { port: '3' },
    });
    assert.equal(config.port, 3);
    assert.equal(config.host, 'env-host');
    assert.equal(config.dbPath, join(dir, 'file.db')); // empty env var counts as unset
    assert.equal(config.storeBodies, true);
  });
});

test('environment variables cover upstreams and the dashboard token', () => {
  const config = loadConfig({
    cwd: tmpdir(),
    env: {
      LLMLEDGER_OPENAI_BASE_URL: 'http://127.0.0.1:1111',
      LLMLEDGER_ANTHROPIC_BASE_URL: 'http://127.0.0.1:2222/base',
      LLMLEDGER_DASHBOARD_TOKEN: 'tok',
      LLMLEDGER_PRICING: '/tmp/p.json',
    },
  });
  assert.deepEqual(config.upstreams, { openai: 'http://127.0.0.1:1111', anthropic: 'http://127.0.0.1:2222/base' });
  assert.equal(config.dashboardToken, 'tok');
  assert.equal(config.pricingPath, '/tmp/p.json');
});

test('bad configuration is rejected with a message that names the problem', () => {
  withDir((dir) => {
    const load = (doc: unknown): unknown => {
      writeFileSync(join(dir, 'c.json'), typeof doc === 'string' ? doc : JSON.stringify(doc));
      return loadConfig({ cwd: dir, configPath: 'c.json', env: {} });
    };
    assert.throws(() => load({ prot: 1 }), /unknown key "prot"/);
    assert.throws(() => load({ port: 70000 }), /port must be an integer/);
    assert.throws(() => load({ upstreams: { openai: 'not a url' } }), /not a valid URL/);
    assert.throws(() => load({ upstreams: { openai: 'ftp://x' } }), /must be http/);
    assert.throws(() => load({ upstreams: { gemini: 'http://x' } }), /unknown upstream/);
    assert.throws(() => load({ storeBodies: 'yes' }), /must be true or false/);
    assert.throws(() => load({ budgets: { a: 'lots' } }), /non-negative number/);
    assert.throws(() => load({ regression: { latency: 1 } }), /unknown regression threshold/);
    assert.throws(() => load('{ nope'), /not valid JSON/);
    assert.throws(() => loadConfig({ cwd: dir, configPath: 'missing.json', env: {} }), /cannot read/);
    assert.throws(() => loadConfig({ cwd: dir, env: {}, flags: { port: 'abc' } }), /port must be an integer/);
    assert.throws(() => loadConfig({ cwd: dir, env: { LLMLEDGER_STORE_BODIES: 'maybe' } }), /expected a boolean/);
  });
});

test('the example config file in the repository is valid', () => {
  const example = fileURLToPath(new URL('../llmledger.config.example.json', import.meta.url));
  const config = loadConfig({ cwd: tmpdir(), configPath: example, env: {} });
  assert.equal(config.port, 4141);
  assert.equal(config.pricingPath, BUNDLED_PRICING_PATH);
  assert.deepEqual(config.regression, DEFAULT_THRESHOLDS);
  assert.deepEqual(Object.keys(config.budgets), ['search', 'support-chat', '*']);
});
