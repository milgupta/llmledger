/**
 * `npm run demo` — start llmledger on an in-memory database filled with
 * SYNTHETIC requests so you can look at the dashboard without sending real
 * traffic. Every number it shows is made up by this script (model names and
 * prices included); nothing here is a measurement of anything.
 */
import { defaultConfig } from '../src/config.ts';
import type { Provider, RequestRecord } from '../src/db.ts';
import { parsePricing } from '../src/pricing.ts';
import { createApp } from '../src/server.ts';

const DAY = 86_400_000;
const port = Number(process.env['PORT'] ?? 4141);

// Small deterministic PRNG so the demo looks the same on every run.
let seed = 42;
const rand = (): number => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};
const between = (lo: number, hi: number): number => lo + rand() * (hi - lo);
const pick = <T>(items: T[]): T => items[Math.floor(rand() * items.length)] as T;

const pricing = parsePricing({
  models: {
    'demo-large': { input: 3, output: 15, cached_input: 0.3 },
    'demo-small': { input: 0.25, output: 1.25 },
  },
});

interface Version {
  fingerprint: string;
  /** Days ago this prompt version went live. */
  from: number;
  latency: number;
  output: number;
  errorRate: number;
}
interface Feature {
  name: string;
  provider: Provider;
  model: string;
  perDay: number;
  input: number;
  versions: Version[];
}

const FEATURES: Feature[] = [
  {
    name: 'support-chat', provider: 'anthropic', model: 'demo-large', perDay: 60, input: 2400,
    versions: [
      { fingerprint: '3f9a1c0be2d4', from: 14, latency: 2100, output: 310, errorRate: 0.01 },
      // A wordier prompt shipped 4 days ago: slower, longer answers, pricier.
      { fingerprint: 'b71e55d09a3c', from: 4, latency: 3300, output: 520, errorRate: 0.015 },
    ],
  },
  {
    name: 'search-summaries', provider: 'openai', model: 'demo-small', perDay: 140, input: 900,
    versions: [
      { fingerprint: '0c44aa91f6e7', from: 14, latency: 800, output: 120, errorRate: 0.02 },
      { fingerprint: '9d2b7e13c5a8', from: 6, latency: 760, output: 105, errorRate: 0.02 },
    ],
  },
  {
    name: 'ticket-triage', provider: 'openai', model: 'demo-small', perDay: 45, input: 600,
    versions: [{ fingerprint: 'e5a0d87b21f3', from: 14, latency: 500, output: 40, errorRate: 0.005 }],
  },
  {
    name: 'doc-qa', provider: 'anthropic', model: 'experimental-model-x', perDay: 8, input: 5000,
    versions: [{ fingerprint: '77c1f02e9b6d', from: 9, latency: 4100, output: 260, errorRate: 0.03 }],
  },
];

const app = createApp(
  {
    ...defaultConfig(),
    port,
    dbPath: ':memory:',
    budgets: { 'support-chat': 12, 'search-summaries': 2, '*': 40 },
    // Nothing should be forwarded in demo mode; point upstreams at a closed port.
    upstreams: { openai: 'http://127.0.0.1:9', anthropic: 'http://127.0.0.1:9' },
  },
  { pricing },
);

const now = Date.now();
const USERS = ['ana', 'ben', 'chidi', 'dana', 'eli', 'fatima'];
const records: RequestRecord[] = [];
for (const feature of FEATURES) {
  for (let daysAgo = 14; daysAgo >= 0; daysAgo--) {
    const version = feature.versions.findLast((v) => v.from >= daysAgo);
    if (!version) continue;
    const count = Math.round(feature.perDay * between(0.6, 1.3));
    for (let i = 0; i < count; i++) {
      const ts = now - daysAgo * DAY - Math.floor(rand() * DAY);
      if (ts > now) continue;
      const failed = rand() < version.errorRate;
      const input = Math.round(feature.input * between(0.7, 1.4));
      const cached = feature.provider === 'anthropic' && rand() < 0.6 ? Math.round(input * 0.7) : 0;
      const output = Math.round(version.output * between(0.5, 1.6));
      const price = pricing.models[feature.model];
      const stream = feature.name === 'support-chat';
      const latency = version.latency * between(0.6, 1.5);
      const failure = pick<[number, string]>([[429, 'rate_limit_error'], [500, 'server_error'], [529, 'overloaded_error']]);
      records.push({
        ts,
        provider: feature.provider,
        endpoint: feature.provider === 'anthropic' ? '/v1/messages' : '/v1/chat/completions',
        model: feature.model,
        feature: feature.name,
        user: pick(USERS),
        status: failed ? failure[0] : 200,
        error: failed ? failure[1] : null,
        stream,
        latency_ms: failed ? between(40, 200) : latency,
        ttfb_ms: stream && !failed ? latency * between(0.1, 0.25) : null,
        input_tokens: failed ? null : input - cached,
        output_tokens: failed ? null : output,
        cached_tokens: failed ? null : cached,
        cache_write_tokens: failed ? null : 0,
        cost_usd:
          failed || !price
            ? null
            : ((input - cached) * price.input + cached * (price.cached_input ?? price.input) + output * price.output) / 1e6,
        fingerprint: version.fingerprint,
      });
    }
  }
}
// Insert in time order, as a live proxy would.
records.sort((a, b) => a.ts - b.ts);
app.store.db.exec('BEGIN');
for (const record of records) app.store.insertRequest(record);
app.store.db.exec('COMMIT');

await app.listen();
console.log(`llmledger demo: ${records.length} synthetic requests loaded (in memory, nothing is saved).`);
console.log(`Dashboard: http://127.0.0.1:${port}/`);
console.log('All figures are generated by scripts/demo.ts. Press Ctrl+C to stop.');
