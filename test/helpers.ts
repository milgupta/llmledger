import { defaultConfig } from '../src/config.ts';
import type { Config } from '../src/config.ts';
import type { RequestRecord } from '../src/db.ts';
import { parsePricing } from '../src/pricing.ts';
import type { PricingTable } from '../src/pricing.ts';
import { createApp } from '../src/server.ts';
import type { App } from '../src/server.ts';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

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

// ---------------------------------------------------------------------------
// In-process HTTP fixtures: a mock provider upstream, an llmledger app wired to
// it, and a raw HTTP client that does not decompress or buffer behind our back.
// ---------------------------------------------------------------------------


export interface SeenRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export type MockHandler = (seen: SeenRequest, res: http.ServerResponse) => void | Promise<void>;

export interface MockUpstream {
  url: string;
  /** Every request the upstream received, in order. */
  requests: SeenRequest[];
  close(): Promise<void>;
}

/** Start a fake provider API. The handler decides what each request gets back. */
export async function startMockUpstream(handler: MockHandler): Promise<MockUpstream> {
  const requests: SeenRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const seen: SeenRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      requests.push(seen);
      void handler(seen, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function json(res: http.ServerResponse, status: number, payload: unknown, headers: http.OutgoingHttpHeaders = {}): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers });
  res.end(body);
}

/** Prices chosen so expected costs are easy to compute by hand. */
export const TEST_PRICING: PricingTable = parsePricing({
  models: {
    'gpt-test': { input: 1, output: 2, cached_input: 0.5 },
    'claude-test': { input: 3, output: 15, cached_input: 0.3, cache_write: 3.75 },
  },
});

export interface TestApp {
  app: App;
  url: string;
  logs: string[];
  close(): Promise<void>;
}

/** Start llmledger on an ephemeral port with both providers pointed at `upstreamUrl`. */
export async function startApp(upstreamUrl: string, overrides: Partial<Config> = {}): Promise<TestApp> {
  const logs: string[] = [];
  const config: Config = {
    ...defaultConfig(),
    port: 0,
    dbPath: ':memory:',
    upstreams: { openai: upstreamUrl, anthropic: upstreamUrl },
    ...overrides,
  };
  const app = createApp(config, { pricing: TEST_PRICING, log: (line) => logs.push(line) });
  const port = await app.listen();
  return { app, url: `http://127.0.0.1:${port}`, logs, close: () => app.close() };
}

export interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** Each body chunk as it arrived, with milliseconds since the request was sent. */
  chunks: { at: number; data: Buffer }[];
}

export interface SendOptions {
  method?: string;
  headers?: http.OutgoingHttpHeaders;
  body?: string | Buffer;
  /** Called for every body chunk as it arrives. */
  onChunk?: (data: Buffer) => void;
}

/** Minimal HTTP client: no redirects, no decompression, chunk timings preserved. */
export function send(url: string, options: SendOptions = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const req = http.request(url, { method: options.method ?? 'POST', headers: options.headers, agent: false }, (res) => {
      const chunks: { at: number; data: Buffer }[] = [];
      res.on('data', (data: Buffer) => {
        chunks.push({ at: performance.now() - started, data });
        options.onChunk?.(data);
      });
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks.map((c) => c.data)),
          chunks,
        }),
      );
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

/** POST a JSON body through the proxy with the given extra headers. */
export function postJson(
  url: string,
  payload: unknown,
  headers: http.OutgoingHttpHeaders = {},
  extra: Pick<SendOptions, 'onChunk'> = {},
): Promise<RawResponse> {
  return send(url, {
    ...extra,
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
}
