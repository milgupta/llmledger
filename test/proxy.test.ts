import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { hashPrompt } from '../src/fingerprint.ts';
import { json, postJson, send, startApp, startMockUpstream } from './helpers.ts';

const OPENAI_CHAT_REQUEST = {
  model: 'gpt-test',
  messages: [
    { role: 'system', content: 'You are a search assistant.' },
    { role: 'user', content: 'find me a thing' },
  ],
};

const OPENAI_CHAT_RESPONSE = {
  id: 'chatcmpl-1',
  object: 'chat.completion',
  model: 'gpt-test-2026-01-01',
  choices: [{ index: 0, message: { role: 'assistant', content: 'Here.' }, finish_reason: 'stop' }],
  usage: {
    prompt_tokens: 1000,
    completion_tokens: 200,
    total_tokens: 1200,
    prompt_tokens_details: { cached_tokens: 400 },
  },
};

test('OpenAI chat completion is forwarded untouched and recorded', async (t) => {
  const upstream = await startMockUpstream((_req, res) =>
    json(res, 200, OPENAI_CHAT_RESPONSE, { 'x-request-id': 'req_abc', 'openai-processing-ms': '12' }),
  );
  const ledger = await startApp(upstream.url);
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });

  const before = Date.now();
  const res = await postJson(`${ledger.url}/openai/v1/chat/completions?foo=bar`, OPENAI_CHAT_REQUEST, {
    authorization: 'Bearer sk-caller-key',
    'x-ledger-feature': 'search',
    'x-ledger-user': 'user-42',
  });
  await ledger.app.flush();

  // The caller sees exactly what the upstream sent.
  assert.equal(res.status, 200);
  assert.equal(res.body.toString(), JSON.stringify(OPENAI_CHAT_RESPONSE));
  assert.equal(res.headers['x-request-id'], 'req_abc');
  assert.equal(res.headers['openai-processing-ms'], '12');
  assert.equal(res.headers['content-type'], 'application/json');

  // The upstream sees exactly what the caller sent, at the un-prefixed path.
  const seen = upstream.requests[0];
  assert.ok(seen);
  assert.equal(seen.method, 'POST');
  assert.equal(seen.url, '/v1/chat/completions?foo=bar');
  assert.equal(seen.body.toString(), JSON.stringify(OPENAI_CHAT_REQUEST));

  const row = ledger.app.store.getRequest(1);
  assert.ok(row);
  assert.ok(row.ts >= before && row.ts <= Date.now());
  assert.equal(row.provider, 'openai');
  assert.equal(row.endpoint, '/v1/chat/completions');
  assert.equal(row.model, 'gpt-test');
  assert.equal(row.feature, 'search');
  assert.equal(row.user, 'user-42');
  assert.equal(row.status, 200);
  assert.equal(row.error, null);
  assert.equal(row.stream, false);
  assert.ok(row.latency_ms >= 0);
  assert.equal(row.ttfb_ms, null);
  // OpenAI's prompt_tokens includes cached tokens; the ledger keeps them disjoint.
  assert.equal(row.input_tokens, 600);
  assert.equal(row.cached_tokens, 400);
  assert.equal(row.output_tokens, 200);
  // 600 * $1/M + 400 * $0.5/M + 200 * $2/M
  assert.equal(row.cost_usd, 0.0012);
  assert.equal(row.fingerprint, hashPrompt('You are a search assistant.'));
});

test('OpenAI responses-style usage is understood', async (t) => {
  const upstream = await startMockUpstream((_req, res) =>
    json(res, 200, {
      id: 'resp_1',
      object: 'response',
      model: 'gpt-test',
      output: [],
      usage: { input_tokens: 50, output_tokens: 70, input_tokens_details: { cached_tokens: 10 } },
    }),
  );
  const ledger = await startApp(upstream.url);
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });

  await postJson(`${ledger.url}/openai/v1/responses`, {
    model: 'gpt-test',
    instructions: 'Summarise.',
    input: 'long text',
  });
  await ledger.app.flush();

  const row = ledger.app.store.getRequest(1);
  assert.equal(row?.endpoint, '/v1/responses');
  assert.equal(row?.input_tokens, 40);
  assert.equal(row?.cached_tokens, 10);
  assert.equal(row?.output_tokens, 70);
  assert.equal(row?.cost_usd, (40 * 1 + 10 * 0.5 + 70 * 2) / 1e6);
  assert.equal(row?.fingerprint, hashPrompt('Summarise.'));
});

test('Anthropic message is forwarded and recorded with cache token classes', async (t) => {
  const reply = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    content: [{ type: 'text', text: 'Hi' }],
    stop_reason: 'end_turn',
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 2000,
      cache_creation_input_tokens: 300,
    },
  };
  const upstream = await startMockUpstream((_req, res) => json(res, 200, reply));
  const ledger = await startApp(upstream.url);
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });

  const res = await postJson(
    `${ledger.url}/anthropic/v1/messages`,
    { model: 'claude-test', max_tokens: 100, system: 'Be kind.', messages: [{ role: 'user', content: 'hi' }] },
    { 'x-api-key': 'sk-ant-caller', 'anthropic-version': '2023-06-01', 'x-ledger-feature': 'chat' },
  );
  await ledger.app.flush();

  assert.equal(res.body.toString(), JSON.stringify(reply));
  assert.equal(upstream.requests[0]?.url, '/v1/messages');
  assert.equal(upstream.requests[0]?.headers['anthropic-version'], '2023-06-01');

  const row = ledger.app.store.getRequest(1);
  assert.equal(row?.provider, 'anthropic');
  assert.equal(row?.model, 'claude-test');
  assert.equal(row?.feature, 'chat');
  assert.equal(row?.user, null);
  assert.equal(row?.input_tokens, 100);
  assert.equal(row?.output_tokens, 50);
  assert.equal(row?.cached_tokens, 2000);
  assert.equal(row?.cache_write_tokens, 300);
  // 100*3 + 50*15 + 2000*0.3 + 300*3.75 = 2775 per 1e6
  assert.equal(row?.cost_usd, 0.002775);
  assert.equal(row?.fingerprint, hashPrompt('Be kind.'));
});

test('x-ledger-* headers are stripped; credentials and other headers pass through', async (t) => {
  const upstream = await startMockUpstream((_req, res) => json(res, 200, OPENAI_CHAT_RESPONSE));
  const ledger = await startApp(upstream.url);
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });

  await postJson(`${ledger.url}/openai/v1/chat/completions`, OPENAI_CHAT_REQUEST, {
    authorization: 'Bearer sk-secret-openai',
    'x-api-key': 'sk-secret-anthropic',
    'openai-organization': 'org_123',
    'x-custom-trace': 'trace-9',
    'x-ledger-feature': 'search',
    'x-ledger-user': 'user-42',
    'x-ledger-anything-else': 'internal',
  });
  await ledger.app.flush();

  const headers = upstream.requests[0]?.headers ?? {};
  assert.equal(headers['authorization'], 'Bearer sk-secret-openai');
  assert.equal(headers['x-api-key'], 'sk-secret-anthropic');
  assert.equal(headers['openai-organization'], 'org_123');
  assert.equal(headers['x-custom-trace'], 'trace-9');
  assert.equal(headers['content-type'], 'application/json');
  assert.deepEqual(
    Object.keys(headers).filter((h) => h.startsWith('x-ledger')),
    [],
  );
  // Host is rewritten for the upstream, not leaked from the proxy address.
  assert.equal(headers['host'], new URL(upstream.url).host);
});

test('x-ledger-prompt-version overrides the computed fingerprint and is not forwarded', async (t) => {
  const upstream = await startMockUpstream((_req, res) => json(res, 200, OPENAI_CHAT_RESPONSE));
  const ledger = await startApp(upstream.url);
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });

  const templated = (name: string): unknown => ({
    model: 'gpt-test',
    messages: [{ role: 'system', content: `You are helping ${name}.` }],
  });
  await postJson(`${ledger.url}/openai/v1/chat/completions`, templated('Ann'), { 'x-ledger-prompt-version': 'greeter-v3' });
  await postJson(`${ledger.url}/openai/v1/chat/completions`, templated('Bob'), { 'x-ledger-prompt-version': 'greeter-v3' });
  await postJson(`${ledger.url}/openai/v1/chat/completions`, templated('Cy'));
  await ledger.app.flush();

  assert.equal(ledger.app.store.getRequest(1)?.fingerprint, 'greeter-v3');
  assert.equal(ledger.app.store.getRequest(2)?.fingerprint, 'greeter-v3');
  assert.equal(ledger.app.store.getRequest(3)?.fingerprint, hashPrompt('You are helping Cy.'));
  assert.equal(upstream.requests[0]?.headers['x-ledger-prompt-version'], undefined);
});

test('API keys never reach the database file or the log, even with body storage on', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'llmledger-keys-'));
  const upstream = await startMockUpstream((_req, res) => json(res, 200, OPENAI_CHAT_RESPONSE));
  const ledger = await startApp(upstream.url, { dbPath: join(dir, 'ledger.db'), storeBodies: true });
  t.after(async () => {
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const openaiKey = 'sk-proj-THISISASECRETOPENAIKEY1234567890';
  const anthropicKey = 'sk-ant-api03-THISISASECRETANTHROPICKEY';
  await postJson(`${ledger.url}/openai/v1/chat/completions`, OPENAI_CHAT_REQUEST, {
    authorization: `Bearer ${openaiKey}`,
    'x-ledger-feature': 'search',
  });
  await postJson(
    `${ledger.url}/anthropic/v1/messages`,
    { model: 'claude-test', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] },
    { 'x-api-key': anthropicKey },
  );
  // Both keys did reach the upstream...
  assert.equal(upstream.requests[0]?.headers['authorization'], `Bearer ${openaiKey}`);
  assert.equal(upstream.requests[1]?.headers['x-api-key'], anthropicKey);

  // ...but closing the app (which checkpoints the WAL) leaves no trace of them on disk.
  await ledger.close();
  const files = readdirSync(dir);
  assert.ok(files.includes('ledger.db'));
  for (const file of files) {
    const bytes = readFileSync(join(dir, file));
    for (const secret of [openaiKey, anthropicKey, 'Bearer ']) {
      assert.equal(bytes.includes(secret), false, `${file} contains ${secret.slice(0, 10)}…`);
    }
    // Sanity check that the scan can find things: the stored body is in there.
    if (file === 'ledger.db') assert.ok(bytes.includes('find me a thing'));
  }
  const log = ledger.logs.join('\n');
  assert.ok(log.length > 0);
  assert.equal(log.includes(openaiKey), false);
  assert.equal(log.includes(anthropicKey), false);
});

test('request and response bodies are not stored unless enabled', async (t) => {
  const upstream = await startMockUpstream((_req, res) => json(res, 200, OPENAI_CHAT_RESPONSE));
  const off = await startApp(upstream.url);
  const on = await startApp(upstream.url, { storeBodies: true });
  t.after(async () => {
    await off.close();
    await on.close();
    await upstream.close();
  });

  await postJson(`${off.url}/openai/v1/chat/completions`, OPENAI_CHAT_REQUEST);
  await postJson(`${on.url}/openai/v1/chat/completions`, OPENAI_CHAT_REQUEST);
  await off.app.flush();
  await on.app.flush();

  assert.equal(off.app.store.getBodies(1), undefined);
  const bodyCount = off.app.store.db.prepare('SELECT COUNT(*) AS n FROM bodies').get() as { n: number };
  assert.equal(bodyCount.n, 0);
  assert.deepEqual(on.app.store.getBodies(1), {
    request_body: JSON.stringify(OPENAI_CHAT_REQUEST),
    response_body: JSON.stringify(OPENAI_CHAT_RESPONSE),
  });
});

test('unknown model: tokens are recorded, cost is null', async (t) => {
  const upstream = await startMockUpstream((_req, res) =>
    json(res, 200, { model: 'mystery-9000', usage: { prompt_tokens: 11, completion_tokens: 22 } }),
  );
  const ledger = await startApp(upstream.url);
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });

  await postJson(`${ledger.url}/openai/v1/chat/completions`, { model: 'mystery-9000', messages: [] });
  await ledger.app.flush();

  const row = ledger.app.store.getRequest(1);
  assert.equal(row?.model, 'mystery-9000');
  assert.equal(row?.input_tokens, 11);
  assert.equal(row?.output_tokens, 22);
  assert.equal(row?.cost_usd, null);
  assert.equal(row?.fingerprint, null);
});

test('upstream error responses pass through with their status and are tagged', async (t) => {
  const errorBody = { type: 'error', error: { type: 'rate_limit_error', message: 'Slow down, user said: secret words' } };
  const upstream = await startMockUpstream((_req, res) => json(res, 429, errorBody, { 'retry-after': '7' }));
  const ledger = await startApp(upstream.url);
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });

  const res = await postJson(`${ledger.url}/anthropic/v1/messages`, { model: 'claude-test', messages: [] });
  await ledger.app.flush();

  assert.equal(res.status, 429);
  assert.equal(res.headers['retry-after'], '7');
  assert.equal(res.body.toString(), JSON.stringify(errorBody));
  const row = ledger.app.store.getRequest(1);
  assert.equal(row?.status, 429);
  assert.equal(row?.error, 'rate_limit_error');
  assert.equal(row?.input_tokens, null);
  assert.equal(row?.cost_usd, null);
});

test('unreachable upstream yields a 502 and a ledger row', async (t) => {
  // Grab a port that nothing is listening on.
  const dead = await startMockUpstream(() => {});
  await dead.close();
  const ledger = await startApp(dead.url);
  t.after(() => ledger.close());

  const res = await postJson(`${ledger.url}/openai/v1/chat/completions`, OPENAI_CHAT_REQUEST);
  await ledger.app.flush();

  assert.equal(res.status, 502);
  const payload = JSON.parse(res.body.toString()) as { error: { type: string } };
  assert.equal(payload.error.type, 'llmledger_upstream_unreachable');
  const row = ledger.app.store.getRequest(1);
  assert.equal(row?.status, 502);
  assert.equal(row?.error, 'upstream_unreachable');
});

test('compressed responses are relayed byte-for-byte and still analysed', async (t) => {
  const gz = zlib.gzipSync(JSON.stringify(OPENAI_CHAT_RESPONSE));
  const upstream = await startMockUpstream((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': gz.length });
    res.end(gz);
  });
  const ledger = await startApp(upstream.url);
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });

  const res = await postJson(`${ledger.url}/openai/v1/chat/completions`, OPENAI_CHAT_REQUEST, {
    'accept-encoding': 'gzip',
  });
  await ledger.app.flush();

  assert.equal(upstream.requests[0]?.headers['accept-encoding'], 'gzip');
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.ok(res.body.equals(gz), 'body bytes were altered');
  assert.equal(ledger.app.store.getRequest(1)?.output_tokens, 200);
});

test('upstream base URL may carry a path prefix', async (t) => {
  const upstream = await startMockUpstream((_req, res) => json(res, 200, OPENAI_CHAT_RESPONSE));
  const ledger = await startApp(upstream.url, {
    upstreams: { openai: `${upstream.url}/gateway/`, anthropic: upstream.url },
  });
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });

  await postJson(`${ledger.url}/openai/v1/chat/completions`, OPENAI_CHAT_REQUEST);
  assert.equal(upstream.requests[0]?.url, '/gateway/v1/chat/completions');
});

test('GET requests are proxied but not ledgered; unknown routes are 404', async (t) => {
  const upstream = await startMockUpstream((_req, res) => json(res, 200, { data: [{ id: 'gpt-test' }] }));
  const ledger = await startApp(upstream.url);
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });

  const models = await send(`${ledger.url}/openai/v1/models`, { method: 'GET' });
  assert.equal(models.status, 200);
  assert.equal(upstream.requests[0]?.url, '/v1/models');

  const unknown = await send(`${ledger.url}/v1/chat/completions`, { method: 'POST', body: '{}' });
  assert.equal(unknown.status, 404);
  assert.equal(upstream.requests.length, 1);

  await ledger.app.flush();
  assert.equal(ledger.app.store.countRequests(), 0);
});

test('oversized request bodies are rejected with 413 and never forwarded', async (t) => {
  const upstream = await startMockUpstream((_req, res) => json(res, 200, {}));
  const ledger = await startApp(upstream.url, { maxBodyBytes: 1024 });
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });

  const res = await postJson(`${ledger.url}/openai/v1/chat/completions`, { model: 'gpt-test', pad: 'x'.repeat(4096) });
  assert.equal(res.status, 413);
  assert.equal(upstream.requests.length, 0);
});
