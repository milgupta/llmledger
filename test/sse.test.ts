import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SseParser, StreamSink } from '../src/sse.ts';
import type { SseEvent } from '../src/sse.ts';

function parse(pieces: (string | Buffer)[]): SseEvent[] {
  const events: SseEvent[] = [];
  const parser = new SseParser((e) => events.push(e));
  for (const piece of pieces) parser.push(Buffer.from(piece));
  parser.end();
  return events;
}

test('parses events, event names, comments and multi-line data', () => {
  const events = parse([
    ': keep-alive comment\n\n',
    'event: greeting\ndata: hello\n\n',
    'data: line one\ndata: line two\n\n',
    'data:no-space\n\n',
    'id: 7\nretry: 100\ndata: with other fields\n\n',
  ]);
  assert.deepEqual(events, [
    { event: 'greeting', data: 'hello' },
    { event: '', data: 'line one\nline two' },
    { event: '', data: 'no-space' },
    { event: '', data: 'with other fields' },
  ]);
});

test('handles CRLF and bare CR line endings', () => {
  assert.deepEqual(parse(['event: a\r\ndata: 1\r\n\r\ndata: 2\r\rdata: 3\n\n']), [
    { event: 'a', data: '1' },
    { event: '', data: '2' },
    { event: '', data: '3' },
  ]);
});

test('is insensitive to where chunk boundaries fall', () => {
  const text = 'event: x\r\ndata: {"text":"héllo wörld ✓"}\r\n\r\ndata: second\n\ndata: third\n\n';
  const whole = parse([text]);
  assert.equal(whole.length, 3);
  const bytes = Buffer.from(text);
  // Every possible single split point, including inside CRLF and inside multi-byte characters.
  for (let i = 1; i < bytes.length; i++) {
    assert.deepEqual(parse([bytes.subarray(0, i), bytes.subarray(i)]), whole, `split at byte ${i}`);
  }
  // One byte at a time.
  assert.deepEqual(parse([...bytes].map((b) => Buffer.from([b]))), whole);
});

test('dispatches a trailing event that is missing its blank line', () => {
  assert.deepEqual(parse(['data: a\n\ndata: tail']), [
    { event: '', data: 'a' },
    { event: '', data: 'tail' },
  ]);
});

const sse = (...events: unknown[]): Buffer =>
  Buffer.from(events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join(''));

test('StreamSink: OpenAI chat usage comes from the final include_usage chunk', () => {
  const sink = new StreamSink('openai');
  sink.push(
    sse(
      { id: 'c1', model: 'gpt-test-2026', choices: [{ delta: { content: 'Hi' } }], usage: null },
      { id: 'c1', model: 'gpt-test-2026', choices: [{ delta: {}, finish_reason: 'stop' }], usage: null },
      {
        id: 'c1',
        model: 'gpt-test-2026',
        choices: [],
        usage: { prompt_tokens: 30, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 10 } },
      },
      '[DONE]',
    ),
  );
  assert.deepEqual(sink.result(), {
    usage: { input_tokens: 20, output_tokens: 12, cached_tokens: 10, cache_write_tokens: 0 },
    model: 'gpt-test-2026',
    error: null,
  });
});

test('StreamSink: OpenAI chat stream without include_usage reports no usage', () => {
  const sink = new StreamSink('openai');
  sink.push(sse({ model: 'gpt-test', choices: [{ delta: { content: 'Hi' } }] }, '[DONE]'));
  assert.equal(sink.result().usage, null);
});

test('StreamSink: OpenAI responses usage comes from response.completed', () => {
  const sink = new StreamSink('openai');
  sink.push(
    sse(
      { type: 'response.created', response: { id: 'r1', model: 'gpt-test', usage: null } },
      { type: 'response.output_text.delta', delta: 'Hi' },
      {
        type: 'response.completed',
        response: {
          id: 'r1',
          model: 'gpt-test',
          error: null,
          usage: { input_tokens: 9, output_tokens: 4, input_tokens_details: { cached_tokens: 0 } },
        },
      },
    ),
  );
  assert.deepEqual(sink.result(), {
    usage: { input_tokens: 9, output_tokens: 4, cached_tokens: 0, cache_write_tokens: 0 },
    model: 'gpt-test',
    error: null,
  });
});

test('StreamSink: Anthropic usage merges message_start with the last message_delta', () => {
  const sink = new StreamSink('anthropic');
  sink.push(
    sse(
      {
        type: 'message_start',
        message: {
          model: 'claude-test',
          usage: { input_tokens: 25, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 40 },
        },
      },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } },
      { type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 8 } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 17 } },
      { type: 'message_stop' },
    ),
  );
  assert.deepEqual(sink.result(), {
    usage: {
      input_tokens: 25,
      output_tokens: 17,
      cached_tokens: 100,
      cache_write_tokens: 40,
      cache_write_1h_tokens: 0,
    },
    model: 'claude-test',
    error: null,
  });
});

test('StreamSink: mid-stream error events are tagged', () => {
  const anthropic = new StreamSink('anthropic');
  anthropic.push(sse({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
  assert.equal(anthropic.result().error, 'overloaded_error');

  const openai = new StreamSink('openai');
  openai.push(sse({ error: { type: 'server_error', message: 'boom' } }));
  assert.equal(openai.result().error, 'server_error');
});

test('StreamSink ignores malformed data lines', () => {
  const sink = new StreamSink('openai');
  sink.push(Buffer.from('data: {not json\n\ndata: 42\n\n'));
  sink.push(sse({ usage: { prompt_tokens: 1, completion_tokens: 2 } }));
  assert.equal(sink.result().usage?.output_tokens, 2);
});
