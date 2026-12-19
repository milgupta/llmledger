import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractSystemPrompt, fingerprintRequest, hashPrompt } from '../src/fingerprint.ts';

test('fingerprint is stable, 12 hex chars, and changes with the prompt', () => {
  const a = hashPrompt('You are a helpful assistant.');
  assert.match(a, /^[0-9a-f]{12}$/);
  assert.equal(a, hashPrompt('You are a helpful assistant.'));
  assert.notEqual(a, hashPrompt('You are a terse assistant.'));
});

test('line endings and trailing whitespace do not change the fingerprint', () => {
  assert.equal(hashPrompt('line one\nline two'), hashPrompt('  line one  \r\nline two\n\n'));
  // ...but leading indentation inside the prompt is meaningful
  assert.notEqual(hashPrompt('a\n  b'), hashPrompt('a\nb'));
});

test('OpenAI chat: system and developer messages are used, user content is ignored', () => {
  const base = {
    model: 'm',
    messages: [
      { role: 'system', content: 'Be brief.' },
      { role: 'developer', content: [{ type: 'text', text: 'Use JSON.' }] },
      { role: 'user', content: 'question one' },
    ],
  };
  assert.equal(extractSystemPrompt('openai', base), 'Be brief.\n\nUse JSON.');
  const otherUser = { ...base, messages: [...base.messages.slice(0, 2), { role: 'user', content: 'question two' }] };
  assert.equal(fingerprintRequest('openai', base), fingerprintRequest('openai', otherUser));
});

test('OpenAI responses: instructions plus system input items', () => {
  const body = {
    model: 'm',
    instructions: 'Top-level instructions.',
    input: [
      { role: 'system', content: [{ type: 'input_text', text: 'Inline system.' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
    ],
  };
  assert.equal(extractSystemPrompt('openai', body), 'Top-level instructions.\n\nInline system.');
  assert.equal(extractSystemPrompt('openai', { model: 'm', input: 'just a string' }), null);
});

test('Anthropic: system as string and as text blocks hash the same', () => {
  const asString = { system: 'You are Claude.', messages: [{ role: 'user', content: 'hi' }] };
  const asBlocks = {
    system: [{ type: 'text', text: 'You are Claude.', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'different' }],
  };
  assert.equal(fingerprintRequest('anthropic', asString), fingerprintRequest('anthropic', asBlocks));
  assert.equal(fingerprintRequest('anthropic', asString), hashPrompt('You are Claude.'));
});

test('requests without a system prompt, or with a non-object body, have no fingerprint', () => {
  assert.equal(fingerprintRequest('openai', { messages: [{ role: 'user', content: 'hi' }] }), null);
  assert.equal(fingerprintRequest('anthropic', { messages: [] }), null);
  assert.equal(fingerprintRequest('openai', null), null);
  assert.equal(fingerprintRequest('openai', 'text'), null);
  assert.equal(fingerprintRequest('anthropic', { system: '' }), null);
});
