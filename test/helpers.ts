import type { RequestRecord } from '../src/db.ts';

/** A complete request record with sensible defaults, for seeding stores in tests. */
export function makeRecord(overrides: Partial<RequestRecord> = {}): RequestRecord {
  return {
    ts: Date.now(),
    provider: 'openai',
    endpoint: '/v1/chat/completions',
    model: 'gpt-test',
    feature: 'search',
    user: 'u1',
    status: 200,
    error: null,
    stream: false,
    latency_ms: 100,
    ttfb_ms: null,
    input_tokens: 10,
    output_tokens: 20,
    cached_tokens: 0,
    cache_write_tokens: 0,
    cost_usd: 0.001,
    fingerprint: 'aaaaaaaaaaaa',
    ...overrides,
  };
}
