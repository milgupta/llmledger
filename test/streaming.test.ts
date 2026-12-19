import assert from 'node:assert/strict';
import type http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { hashPrompt } from '../src/fingerprint.ts';
import { postJson, startApp, startMockUpstream } from './helpers.ts';

const SSE_HEADERS = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' };

const frame = (payload: unknown, event?: string): string =>
  (event ? `event: ${event}\n` : '') + `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;

/** A promise plus its resolver, for letting the test and the mock upstream signal each other. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = (): void => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const OPENAI_FRAMES = [
  frame({ id: 'c1', model: 'gpt-test', choices: [{ index: 0, delta: { role: 'assistant', content: 'Hel' } }], usage: null }),
  frame({ id: 'c1', model: 'gpt-test', choices: [{ index: 0, delta: { content: 'lo' } }], usage: null }),
  frame({ id: 'c1', model: 'gpt-test', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: null }),
  frame({
    id: 'c1',
    model: 'gpt-test',
    choices: [],
    usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 20 } },
  }),
  frame('[DONE]'),
];

test('OpenAI stream is relayed chunk by chunk, not buffered, and usage is recorded', async (t) => {
  const firstChunkSeenByCaller = gate();
  const upstream = await startMockUpstream(async (_req, res) => {
    res.writeHead(200, SSE_HEADERS);
    res.write(OPENAI_FRAMES[0]);
    // Hold the rest of the stream until the caller has *received* the first
    // chunk through the proxy. A proxy that buffered the whole response would
    // never deliver it, and this would time out instead of passing.
    await firstChunkSeenByCaller.wait;
    await sleep(30);
    for (const f of OPENAI_FRAMES.slice(1)) {
      res.write(f);
      await sleep(5);
    }
    res.end();
  });
  const ledger = await startApp(upstream.url);
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });

  const res = await withTimeout(
    postJson(
      `${ledger.url}/openai/v1/chat/completions`,
      {
        model: 'gpt-test',
        stream: true,
        stream_options: { include_usage: true },
        messages: [
          { role: 'system', content: 'Stream politely.' },
          { role: 'user', content: 'hi' },
        ],
      },
      { 'x-ledger-feature': 'chat', 'x-ledger-user': 'u7', authorization: 'Bearer sk-x' },
      { onChunk: () => firstChunkSeenByCaller.open() },
    ),
    5000,
    'the streamed response (was it buffered?)',
  );
  await ledger.app.flush();

  assert.equal(res.status, 200);
  assert.match(String(res.headers['content-type']), /^text\/event-stream/);
  assert.equal(res.body.toString(), OPENAI_FRAMES.join(''));
  assert.ok(res.chunks.length >= 2, 'expected the body to arrive in several chunks');
  assert.equal(res.chunks[0]?.data.toString(), OPENAI_FRAMES[0]);

  const row = ledger.app.store.getRequest(1);
  assert.ok(row);
  assert.equal(row.stream, true);
  assert.equal(row.status, 200);
  assert.equal(row.model, 'gpt-test');
  assert.equal(row.feature, 'chat');
  assert.equal(row.user, 'u7');
  assert.equal(row.input_tokens, 100);
  assert.equal(row.cached_tokens, 20);
  assert.equal(row.output_tokens, 30);
  assert.equal(row.cost_usd, (100 * 1 + 20 * 0.5 + 30 * 2) / 1e6);
  assert.equal(row.fingerprint, hashPrompt('Stream politely.'));
  // First byte arrived before the upstream's deliberate 30ms pause ended; the total did not.
  assert.ok(row.ttfb_ms !== null && row.ttfb_ms >= 0);
  assert.ok(row.latency_ms >= row.ttfb_ms + 25, `latency ${row.latency_ms} vs ttfb ${row.ttfb_ms}`);
});

const ANTHROPIC_FRAMES = [
  frame(
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        content: [],
        usage: { input_tokens: 40, output_tokens: 1, cache_read_input_tokens: 500, cache_creation_input_tokens: 60 },
      },
    },
    'message_start',
  ),
  frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start'),
  frame({ type: 'ping' }, 'ping'),
  frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Bonjour ✓' } }, 'content_block_delta'),
  frame({ type: 'content_block_stop', index: 0 }, 'content_block_stop'),
  frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 90 } }, 'message_delta'),
  frame({ type: 'message_stop' }, 'message_stop'),
];

test('Anthropic stream: usage from message_start and message_delta, bytes untouched', async (t) => {
  const whole = Buffer.from(ANTHROPIC_FRAMES.join(''));
  const upstream = await startMockUpstream(async (_req, res) => {
    res.writeHead(200, SSE_HEADERS);
    // Deliberately awkward 7-byte slices: events, lines and a multi-byte
    // character all get split across network chunks.
    for (let i = 0; i < whole.length; i += 7) {
      res.write(whole.subarray(i, i + 7));
      if (i % 70 === 0) await sleep(1);
    }
    res.end();
  });
  const ledger = await startApp(upstream.url);
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });

  const res = await postJson(
    `${ledger.url}/anthropic/v1/messages`,
    {
      model: 'claude-test',
      max_tokens: 200,
      stream: true,
      system: [{ type: 'text', text: 'Réponds en français.' }],
      messages: [{ role: 'user', content: 'salut' }],
    },
    { 'x-api-key': 'sk-ant-x', 'anthropic-version': '2023-06-01', 'x-ledger-feature': 'translate' },
  );
  await ledger.app.flush();

  assert.ok(res.body.equals(whole), 'stream bytes were altered');
  const row = ledger.app.store.getRequest(1);
  assert.ok(row);
  assert.equal(row.provider, 'anthropic');
  assert.equal(row.stream, true);
  assert.equal(row.feature, 'translate');
  assert.equal(row.input_tokens, 40);
  assert.equal(row.output_tokens, 90);
  assert.equal(row.cached_tokens, 500);
  assert.equal(row.cache_write_tokens, 60);
  // 40*3 + 90*15 + 500*0.3 + 60*3.75 = 1845 per 1e6
  assert.equal(row.cost_usd, 0.001845);
  assert.equal(row.fingerprint, hashPrompt('Réponds en français.'));
  assert.ok(row.ttfb_ms !== null && row.ttfb_ms <= row.latency_ms);
});

test('OpenAI responses stream: usage from response.completed', async (t) => {
  const frames = [
    frame({ type: 'response.created', response: { id: 'r1', model: 'gpt-test', usage: null } }, 'response.created'),
    frame({ type: 'response.output_text.delta', delta: 'Hi' }, 'response.output_text.delta'),
    frame(
      {
        type: 'response.completed',
        response: { id: 'r1', model: 'gpt-test', usage: { input_tokens: 15, output_tokens: 5 } },
      },
      'response.completed',
    ),
  ];
  const upstream = await startMockUpstream((_req, res) => {
    res.writeHead(200, SSE_HEADERS);
    for (const f of frames) res.write(f);
    res.end();
  });
  const ledger = await startApp(upstream.url);
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });

  const res = await postJson(`${ledger.url}/openai/v1/responses`, { model: 'gpt-test', stream: true, input: 'hi' });
  await ledger.app.flush();

  assert.equal(res.body.toString(), frames.join(''));
  const row = ledger.app.store.getRequest(1);
  assert.equal(row?.stream, true);
  assert.equal(row?.input_tokens, 15);
  assert.equal(row?.output_tokens, 5);
  assert.equal(row?.cost_usd, (15 * 1 + 5 * 2) / 1e6);
});

test('stream without usage events records null tokens and null cost', async (t) => {
  const upstream = await startMockUpstream((_req, res) => {
    res.writeHead(200, SSE_HEADERS);
    res.end(frame({ model: 'gpt-test', choices: [{ delta: { content: 'x' } }] }) + frame('[DONE]'));
  });
  const ledger = await startApp(upstream.url);
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });

  await postJson(`${ledger.url}/openai/v1/chat/completions`, { model: 'gpt-test', stream: true, messages: [] });
  await ledger.app.flush();

  const row = ledger.app.store.getRequest(1);
  assert.equal(row?.stream, true);
  assert.equal(row?.input_tokens, null);
  assert.equal(row?.output_tokens, null);
  assert.equal(row?.cost_usd, null);
});

test('caller disconnecting mid-stream aborts the upstream and is recorded', async (t) => {
  const upstreamClosed = gate();
  let upstreamRes: http.ServerResponse | undefined;
  const upstream = await startMockUpstream((_req, res) => {
    upstreamRes = res;
    res.on('close', () => upstreamClosed.open());
    res.writeHead(200, SSE_HEADERS);
    res.write(ANTHROPIC_FRAMES[0]);
    // ...and then never finishes.
  });
  const ledger = await startApp(upstream.url);
  t.after(async () => {
    await ledger.close();
    await upstream.close();
  });

  const controller = new AbortController();
  const response = await fetch(`${ledger.url}/anthropic/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ledger-feature': 'chat' },
    body: JSON.stringify({ model: 'claude-test', stream: true, messages: [] }),
    signal: controller.signal,
  });
  const reader = response.body?.getReader();
  assert.ok(reader);
  const first = await reader.read();
  assert.ok(first.value && first.value.length > 0);
  controller.abort();

  await withTimeout(upstreamClosed.wait, 5000, 'the upstream connection to be torn down');
  await ledger.app.flush();
  assert.equal(upstreamRes?.writableFinished, false);

  const row = ledger.app.store.getRequest(1);
  assert.equal(row?.status, 200);
  assert.equal(row?.error, 'client_closed');
  assert.equal(row?.stream, true);
  // What was seen before the disconnect is still recorded.
  assert.equal(row?.input_tokens, 40);
});
