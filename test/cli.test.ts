import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/db.ts';
import { parsePricing } from '../src/pricing.ts';
import { reprice } from '../src/reprice.ts';
import { renderTable } from '../src/table.ts';
import { json, makeRecord, postJson, send, startMockUpstream } from './helpers.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

interface Finished {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run the real CLI entry point in a child process, with a clean LLMLEDGER_* environment. */
function cli(args: string[], cwd: string): { child: ChildProcess; done: Promise<Finished>; output: () => string } {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('LLMLEDGER_')) env[k] = v;
  const child = spawn(process.execPath, [CLI, ...args], { cwd, env });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
  child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
  const done = new Promise<Finished>((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
  return { child, done, output: () => stdout };
}

async function waitFor(read: () => string, pattern: RegExp, ms = 10_000): Promise<RegExpExecArray> {
  const deadline = Date.now() + ms;
  for (;;) {
    const match = pattern.exec(read());
    if (match) return match;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${pattern} in:\n${read()}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'llmledger-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('renderTable aligns columns and separates the footer', () => {
  const text = renderTable(
    [{ header: 'NAME' }, { header: 'N', align: 'right' }],
    [['alpha', '1'], ['b', '1,000']],
    ['TOTAL', '1,001'],
  );
  assert.equal(text, ['NAME       N', '-----  -----', 'alpha      1', 'b      1,000', '-----  -----', 'TOTAL  1,001'].join('\n'));
});

test('--help and --version work; bad usage exits 2', async (t) => {
  const dir = tempDir(t);
  const help = await cli(['--help'], dir).done;
  assert.equal(help.code, 0);
  assert.match(help.stdout, /llmledger start/);
  assert.match(help.stdout, /llmledger report/);
  assert.equal(help.stderr, '', 'no warnings should leak into CLI output');

  const version = await cli(['--version'], dir).done;
  assert.match(version.stdout, /^\d+\.\d+\.\d+\n$/);

  assert.equal((await cli([], dir).done).code, 2);
  assert.equal((await cli(['frobnicate'], dir).done).code, 2);
  assert.equal((await cli(['report', '--nope'], dir).done).code, 2);

  const missing = await cli(['report', '--db', 'nope.db'], dir).done;
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /No ledger database/);
});

test('start proxies real traffic, serves the API, and shuts down cleanly; report reads the result', async (t) => {
  const dir = tempDir(t);
  const upstream = await startMockUpstream((req, res) => {
    const body = JSON.parse(req.body.toString()) as { model: string };
    json(res, 200, { model: body.model, usage: { prompt_tokens: 2000, completion_tokens: 1000 } });
  });
  t.after(() => upstream.close());
  writeFileSync(
    join(dir, 'pricing.json'),
    JSON.stringify({ models: { 'gpt-test': { input: 1, output: 2 } } }),
  );

  const server = cli(
    ['start', '--port', '0', '--db', 'ledger.db', '--pricing', 'pricing.json',
      '--openai-base-url', upstream.url, '--anthropic-base-url', upstream.url],
    dir,
  );
  t.after(() => server.child.kill('SIGKILL'));
  const match = await waitFor(server.output, /listening on (http:\/\/127\.0\.0\.1:\d+)/);
  const base = match[1] as string;

  const key = 'sk-cli-test-SECRET-0123456789';
  const call = (model: string, feature: string): Promise<unknown> =>
    postJson(`${base}/openai/v1/chat/completions`, { model, messages: [{ role: 'system', content: 's' }] }, {
      authorization: `Bearer ${key}`,
      'x-ledger-feature': feature,
      'x-ledger-user': 'cli-user',
    });
  await call('gpt-test', 'search');
  await call('gpt-test', 'search');
  await call('gpt-test', 'chat');
  await call('unlisted-model', 'chat');

  const summary = JSON.parse((await send(`${base}/_ledger/api/summary`, { method: 'GET' })).body.toString());
  assert.equal(summary.requests, 4);
  assert.equal(summary.unpriced_requests, 1);
  assert.equal((await send(`${base}/`, { method: 'GET' })).status, 200);

  server.child.kill('SIGTERM');
  const finished = await server.done;
  assert.equal(finished.code, 0, finished.stderr);
  assert.match(finished.stdout, /POST \/openai\/v1\/chat\/completions -> 200/);
  assert.equal(finished.stdout.includes(key), false);
  assert.equal(finished.stderr.includes(key), false);
  assert.equal(readFileSync(join(dir, 'ledger.db')).includes(key), false);

  const report = await cli(['report', '--db', 'ledger.db', '--since', '1h'], dir).done;
  assert.equal(report.code, 0, report.stderr);
  const lines = report.stdout.split('\n');
  assert.match(lines[0] ?? '', /since 1h, by feature/);
  assert.match(lines[2] ?? '', /^FEATURE\s+REQUESTS\s+COST\s+INPUT\s+CACHED\s+OUTPUT\s+ERRORS\s+AVG LATENCY$/);
  // each priced call: 2000 * $1/M + 1000 * $2/M = $0.004
  assert.match(report.stdout, /^search\s+2\s+\$0\.008\s+4,000\s+0\s+2,000\s+0\s+\d+ ms$/m);
  assert.match(report.stdout, /^chat\s+2\s+\$0\.004\*\s+4,000\s+0\s+2,000\s+0\s+\d+ ms$/m);
  assert.match(report.stdout, /^TOTAL\s+4\s+\$0\.012\*\s+8,000/m);
  assert.match(report.stdout, /1 request\(s\) used a model with no entry/);

  const byModel = await cli(['report', '--db', 'ledger.db', '--by', 'model', '--json'], dir).done;
  const parsed = JSON.parse(byModel.stdout) as { rows: { key: string; cost_usd: number | null }[] };
  assert.deepEqual(
    parsed.rows.map((r) => [r.key, r.cost_usd]),
    [['gpt-test', 0.012], ['unlisted-model', null]],
  );
  const byUser = await cli(['report', '--db', 'ledger.db', '--by', 'user'], dir).done;
  assert.match(byUser.stdout, /^cli-user\s+4\s/m);
  assert.equal((await cli(['report', '--db', 'ledger.db', '--by', 'colour'], dir).done).code, 1);

  // Add the missing model to the pricing file and reprice.
  writeFileSync(
    join(dir, 'pricing.json'),
    JSON.stringify({ models: { 'gpt-test': { input: 1, output: 2 }, 'unlisted-model': { input: 10, output: 10 } } }),
  );
  const repriced = await cli(['reprice', '--db', 'ledger.db', '--pricing', 'pricing.json'], dir).done;
  assert.equal(repriced.code, 0, repriced.stderr);
  assert.match(repriced.stdout, /4 request\(s\) with usage examined, 1 cost\(s\) changed, 0 still without a price/);
  const after = await cli(['report', '--db', 'ledger.db', '--by', 'model', '--json'], dir).done;
  // 3 * $0.004 + (2000 + 1000) * $10/M
  const total = (JSON.parse(after.stdout) as { total: { cost_usd: number } }).total.cost_usd;
  assert.ok(Math.abs(total - 0.042) < 1e-9, String(total));
});

test('reprice fills in newly priced models and leaves usage-less rows alone', () => {
  const store = new Store(':memory:');
  const a = store.insertRequest(makeRecord({ model: 'new-model', input_tokens: 1_000_000, output_tokens: 0, cost_usd: null }));
  const b = store.insertRequest(makeRecord({ model: 'gpt-test', input_tokens: 1000, output_tokens: 0, cached_tokens: 0, cost_usd: 99 }));
  const c = store.insertRequest(makeRecord({ model: 'new-model', status: 500, input_tokens: null, output_tokens: null, cost_usd: null }));
  const d = store.insertRequest(makeRecord({ model: 'still-unknown', cost_usd: null }));

  const pricing = parsePricing({ models: { 'new-model': { input: 4, output: 8 }, 'gpt-test': { input: 1, output: 2 } } });
  assert.deepEqual(reprice(store.db, pricing, 0), { examined: 3, changed: 2, unpriced: 1 });
  assert.equal(store.getRequest(a)?.cost_usd, 4);
  assert.equal(store.getRequest(b)?.cost_usd, 0.001);
  assert.equal(store.getRequest(c)?.cost_usd, null);
  assert.equal(store.getRequest(d)?.cost_usd, null);
  // Running it again changes nothing.
  assert.deepEqual(reprice(store.db, pricing, 0), { examined: 3, changed: 0, unpriced: 1 });
  store.close();
});
