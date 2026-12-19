import http from 'node:http';
import https from 'node:https';
import { performance } from 'node:perf_hooks';
import type { Transform } from 'node:stream';
import zlib from 'node:zlib';
import type { Config } from './config.ts';
import type { Provider, RequestRecord, Store } from './db.ts';
import { fingerprintRequest } from './fingerprint.ts';
import { costFor } from './pricing.ts';
import type { PricingTable } from './pricing.ts';
import { StreamSink } from './sse.ts';
import { EMPTY_INFO, infoFromJson, isObject } from './usage.ts';
import type { ResponseInfo } from './usage.ts';

export interface ProxyContext {
  config: Config;
  store: Store;
  pricing: PricingTable;
  log: (line: string) => void;
}

export interface Route {
  provider: Provider;
  /** Path to request on the upstream, e.g. `/v1/chat/completions`. */
  rest: string;
}

const PREFIXES: [string, Provider][] = [
  ['/openai', 'openai'],
  ['/anthropic', 'anthropic'],
];

/** Map `/openai/v1/...` or `/anthropic/v1/...` to a provider and upstream path. */
export function matchRoute(pathname: string): Route | null {
  for (const [prefix, provider] of PREFIXES) {
    if (pathname === prefix) return { provider, rest: '/' };
    if (pathname.startsWith(prefix + '/')) return { provider, rest: pathname.slice(prefix.length) };
  }
  return null;
}

/** Headers that describe one hop of the connection and must not be forwarded. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** Prefix of the attribution headers. Everything under it stays inside the proxy. */
const LEDGER_HEADER_PREFIX = 'x-ledger-';

function connectionTokens(headers: http.IncomingHttpHeaders): Set<string> {
  const value = headers['connection'];
  const tokens = new Set<string>();
  if (typeof value === 'string') {
    for (const t of value.split(',')) tokens.add(t.trim().toLowerCase());
  }
  return tokens;
}

/** Headers to send upstream: everything the caller sent except hop-by-hop and `x-ledger-*`. */
export function upstreamHeaders(
  headers: http.IncomingHttpHeaders,
  bodyLength: number,
): http.OutgoingHttpHeaders {
  const drop = connectionTokens(headers);
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(name) || drop.has(name)) continue;
    if (name === 'host' || name === 'content-length') continue;
    if (name.startsWith(LEDGER_HEADER_PREFIX)) continue;
    out[name] = value;
  }
  if (bodyLength > 0) out['content-length'] = bodyLength;
  return out;
}

function downstreamHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const drop = connectionTokens(headers);
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || drop.has(name)) continue;
    out[name] = value;
  }
  return out;
}

/** Read an attribution header: trimmed, length-capped, empty treated as absent. */
function attribution(value: string | string[] | undefined, maxLen = 200): string | null {
  const v = Array.isArray(value) ? value[0] : value;
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : null;
}

class BodyTooLargeError extends Error {}

function readBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new BodyTooLargeError());
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
    req.on('aborted', () => reject(new Error('aborted')));
  });
}

export function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Consumes decoded response bytes and reports what it learned at the end. */
interface Sink {
  push(chunk: Buffer): void;
  result(): ResponseInfo;
}

/** Largest non-streaming response the proxy will hold in memory to look for usage. */
const MAX_ANALYSE_BYTES = 16 * 1024 * 1024;
/** Cap on each stored body when body storage is enabled. */
const MAX_STORED_BODY_BYTES = 1024 * 1024;

/** Collects a JSON response body and reads usage out of it once complete. */
class JsonSink implements Sink {
  private chunks: Buffer[] = [];
  private size = 0;
  private overflow = false;
  private readonly provider: Provider;

  constructor(provider: Provider) {
    this.provider = provider;
  }

  push(chunk: Buffer): void {
    if (this.overflow) return;
    this.size += chunk.length;
    if (this.size > MAX_ANALYSE_BYTES) {
      this.overflow = true;
      this.chunks = [];
      return;
    }
    this.chunks.push(chunk);
  }

  result(): ResponseInfo {
    if (this.overflow) return EMPTY_INFO;
    return infoFromJson(this.provider, tryParseJson(Buffer.concat(this.chunks).toString('utf8')));
  }
}

function createDecoder(encoding: string): Transform | null | 'unsupported' {
  switch (encoding.trim().toLowerCase()) {
    case '':
    case 'identity':
      return null;
    case 'gzip':
    case 'x-gzip':
      return zlib.createGunzip();
    case 'deflate':
      return zlib.createInflate();
    case 'br':
      return zlib.createBrotliDecompress();
    default:
      return 'unsupported';
  }
}

/**
 * Observes the response as it passes through. The caller always receives the
 * upstream bytes untouched; the tap works on its own (decompressed) copy.
 */
class ResponseTap {
  private readonly sink: Sink;
  private readonly decoder: Transform | null = null;
  private failed = false;
  private captured: Buffer[] | null;
  private capturedSize = 0;

  constructor(sink: Sink, contentEncoding: string, captureBody: boolean) {
    this.sink = sink;
    this.captured = captureBody ? [] : null;
    const decoder = createDecoder(contentEncoding);
    if (decoder === 'unsupported') {
      this.failed = true;
    } else if (decoder) {
      this.decoder = decoder;
      decoder.on('data', (chunk: Buffer) => this.consume(chunk));
      decoder.on('error', () => {
        this.failed = true;
      });
    }
  }

  private consume(chunk: Buffer): void {
    this.sink.push(chunk);
    if (this.captured && this.capturedSize < MAX_STORED_BODY_BYTES) {
      const room = MAX_STORED_BODY_BYTES - this.capturedSize;
      this.captured.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
      this.capturedSize += Math.min(chunk.length, room);
    }
  }

  push(chunk: Buffer): void {
    if (this.failed) return;
    if (this.decoder) this.decoder.write(chunk);
    else this.consume(chunk);
  }

  async finish(): Promise<{ info: ResponseInfo; body: string | null }> {
    const decoder = this.decoder;
    if (decoder && !this.failed) {
      await new Promise<void>((resolve) => {
        decoder.once('end', resolve);
        decoder.once('error', resolve);
        decoder.end();
      });
    }
    const body = this.captured && !this.failed ? Buffer.concat(this.captured).toString('utf8') : null;
    return { info: this.failed ? EMPTY_INFO : this.sink.result(), body };
  }
}

interface Outcome {
  status: number;
  /** True when the upstream answered with an event stream. */
  stream: boolean;
  /** Milliseconds from request arrival to the first response body byte. */
  ttfbMs: number | null;
  /** Transport-level failure tag, if any. */
  error: string | null;
  info: ResponseInfo;
  responseBody: string | null;
}

function buildTarget(base: string, rest: string, search: string): URL {
  const target = new URL(base);
  target.pathname = target.pathname.replace(/\/+$/, '') + rest;
  target.search = search;
  return target;
}

/**
 * Send the request upstream and relay the response to the caller as it arrives.
 * Resolves once the exchange is over, however it ended; never rejects.
 */
function forward(
  ctx: ProxyContext,
  route: Route,
  search: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: Buffer,
  t0: number,
): Promise<Outcome> {
  return new Promise((resolve) => {
    let settled = false;
    let status = 0;
    let stream = false;
    let ttfbMs: number | null = null;
    let tap: ResponseTap | null = null;

    const settle = async (error: string | null): Promise<void> => {
      if (settled) return;
      settled = true;
      const finished = tap ? await tap.finish() : { info: EMPTY_INFO, body: null };
      resolve({
        status: status || 499,
        stream,
        ttfbMs,
        error,
        info: finished.info,
        responseBody: finished.body,
      });
    };

    const target = buildTarget(ctx.config.upstreams[route.provider], route.rest, search);
    const lib = target.protocol === 'https:' ? https : http;
    const upstreamReq = lib.request(
      target,
      { method: req.method, headers: upstreamHeaders(req.headers, body.length) },
      (upstreamRes) => {
        status = upstreamRes.statusCode ?? 502;
        stream = /^text\/event-stream/i.test(String(upstreamRes.headers['content-type'] ?? ''));
        tap = new ResponseTap(
          stream ? new StreamSink(route.provider) : new JsonSink(route.provider),
          String(upstreamRes.headers['content-encoding'] ?? ''),
          ctx.config.storeBodies,
        );
        res.writeHead(status, upstreamRes.statusMessage, downstreamHeaders(upstreamRes.headers));
        res.flushHeaders();
        res.socket?.setNoDelay(true);

        const activeTap = tap;
        upstreamRes.on('data', (chunk: Buffer) => {
          if (ttfbMs === null) ttfbMs = performance.now() - t0;
          activeTap.push(chunk);
          // Relay each chunk as soon as it arrives (this is what keeps SSE
          // streaming); only pause the upstream if the caller is slow to read.
          if (!res.write(chunk)) {
            upstreamRes.pause();
            res.once('drain', () => upstreamRes.resume());
          }
        });
        upstreamRes.on('end', () => {
          res.end();
          void settle(null);
        });
        upstreamRes.on('close', () => {
          if (!upstreamRes.complete) {
            res.destroy();
            void settle('upstream_aborted');
          }
        });
      },
    );

    upstreamReq.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      if (res.headersSent) {
        res.destroy();
        void settle('upstream_aborted');
        return;
      }
      status = 502;
      sendJson(res, 502, {
        error: {
          type: 'llmledger_upstream_unreachable',
          message: `llmledger could not reach the ${route.provider} upstream (${err.code ?? err.message}).`,
        },
      });
      void settle('upstream_unreachable');
    });

    res.on('close', () => {
      if (!res.writableFinished) {
        upstreamReq.destroy();
        void settle('client_closed');
      }
    });

    upstreamReq.end(body);
  });
}

/**
 * Handle one proxied request end to end: forward it, relay the response, and
 * (for POSTs) write one ledger row afterwards. The returned promise resolves
 * after the row is written.
 */
export async function proxyRequest(
  ctx: ProxyContext,
  route: Route,
  search: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const ts = Date.now();
  const t0 = performance.now();

  // A socket error on either side is handled through 'close' below; without a
  // listener an 'error' event would be thrown and take the whole process down.
  req.on('error', () => {});
  res.on('error', () => {});

  // Read attribution up front. These headers are dropped before forwarding.
  const feature = attribution(req.headers['x-ledger-feature']);
  const user = attribution(req.headers['x-ledger-user']);
  // Optional explicit version label, for prompts whose system text varies per
  // request (interpolated names, dates, retrieved context) and so never hashes the same.
  const promptVersion = attribution(req.headers['x-ledger-prompt-version'], 64);

  let body: Buffer;
  try {
    body = await readBody(req, ctx.config.maxBodyBytes);
  } catch (err) {
    if (err instanceof BodyTooLargeError && !res.headersSent) {
      sendJson(res, 413, {
        error: {
          type: 'llmledger_body_too_large',
          message: `Request body exceeds llmledger's limit of ${ctx.config.maxBodyBytes} bytes.`,
        },
      });
    } else {
      res.destroy();
    }
    return;
  }

  const requestText = body.length > 0 ? body.toString('utf8') : '';
  const requestJson = requestText ? tryParseJson(requestText) : undefined;
  const requestModel =
    isObject(requestJson) && typeof requestJson['model'] === 'string' ? requestJson['model'] : null;

  const outcome = await forward(ctx, route, search, req, res, body, t0);
  const latencyMs = performance.now() - t0;

  if (!ctx.config.quiet) {
    ctx.log(
      `${req.method} /${route.provider}${route.rest} -> ${outcome.status} ${Math.round(latencyMs)}ms` +
        (requestModel ? ` model=${requestModel}` : '') +
        (feature ? ` feature=${feature}` : '') +
        (outcome.error ? ` error=${outcome.error}` : ''),
    );
  }

  // Only calls that can incur usage are ledgered; GETs (model lists etc.) pass straight through.
  if (req.method !== 'POST') return;

  const { info } = outcome;
  const stream = outcome.stream || (isObject(requestJson) && requestJson['stream'] === true);
  const record: RequestRecord = {
    ts,
    provider: route.provider,
    endpoint: route.rest,
    model: requestModel ?? info.model,
    feature,
    user,
    status: outcome.status,
    error: outcome.error ?? info.error ?? (outcome.status >= 400 ? `http_${outcome.status}` : null),
    stream,
    latency_ms: latencyMs,
    ttfb_ms: stream ? outcome.ttfbMs : null,
    input_tokens: info.usage?.input_tokens ?? null,
    output_tokens: info.usage?.output_tokens ?? null,
    cached_tokens: info.usage?.cached_tokens ?? null,
    cache_write_tokens: info.usage?.cache_write_tokens ?? null,
    cost_usd: costFor(ctx.pricing, [requestModel, info.model], info.usage),
    fingerprint: promptVersion ?? fingerprintRequest(route.provider, requestJson),
  };

  try {
    ctx.store.insertRequest(
      record,
      ctx.config.storeBodies
        ? {
            request_body: requestText.slice(0, MAX_STORED_BODY_BYTES),
            response_body: outcome.responseBody,
          }
        : undefined,
    );
  } catch (err) {
    // The caller already has their response; a ledger failure must not break the proxy.
    ctx.log(`llmledger: failed to record request: ${(err as Error).message}`);
  }
}
