import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type http from 'node:http';
import { budgetReport } from './budgets.ts';
import type { Config } from './config.ts';
import type { Store } from './db.ts';
import { sendJson } from './proxy.ts';
import {
  BREAKDOWN_DIMENSIONS,
  DAY_MS,
  HOUR_MS,
  breakdown,
  isDimension,
  recentRequests,
  summary,
  timeseries,
} from './queries.ts';
import { analyseRegressions } from './regression.ts';
import { parseSince } from './time.ts';

export interface LedgerContext {
  config: Config;
  store: Store;
}

class BadRequest extends Error {}

/** The dashboard is one static file with inline CSS and JS; it only talks to /_ledger/api. */
const DASHBOARD_HTML = readFileSync(new URL('./dashboard.html', import.meta.url));

const DASHBOARD_PATHS = new Set(['/', '/_ledger', '/_ledger/']);

const DASHBOARD_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-length': DASHBOARD_HTML.length,
  'cache-control': 'no-cache',
  // Inline assets only, same-origin fetches only, no framing.
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

function sinceParam(params: URLSearchParams, fallback: string, now: number): number {
  try {
    return parseSince(params.get('since') ?? fallback, now);
  } catch (err) {
    throw new BadRequest((err as Error).message);
  }
}

/** HTTP Basic check against the configured dashboard token (any username). */
function authorised(config: Config, req: http.IncomingMessage): boolean {
  const token = config.dashboardToken;
  if (!token) return true;
  const header = req.headers['authorization'];
  if (typeof header !== 'string' || !header.startsWith('Basic ')) return false;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const password = Buffer.from(decoded.slice(decoded.indexOf(':') + 1));
  const expected = Buffer.from(token);
  return password.length === expected.length && timingSafeEqual(password, expected);
}

function api(ctx: LedgerContext, path: string, params: URLSearchParams): unknown {
  const db = ctx.store.db;
  const now = Date.now();

  if (path === 'summary') {
    const since = sinceParam(params, '7d', now);
    return { since, until: now, ...summary(db, since) };
  }

  if (path === 'breakdown') {
    const by = params.get('by') ?? 'feature';
    if (!isDimension(by)) {
      throw new BadRequest(`"by" must be one of: ${BREAKDOWN_DIMENSIONS.join(', ')}`);
    }
    const since = sinceParam(params, '7d', now);
    return { since, until: now, by, rows: breakdown(db, by, since) };
  }

  if (path === 'timeseries') {
    const since = sinceParam(params, '7d', now);
    const requested = params.get('bucket');
    if (requested !== null && requested !== 'hour' && requested !== 'day') {
      throw new BadRequest('"bucket" must be "hour" or "day"');
    }
    const bucket = requested ?? (since > 0 && now - since <= 2 * DAY_MS ? 'hour' : 'day');
    return {
      since,
      until: now,
      bucket,
      buckets: timeseries(db, since, now, bucket === 'hour' ? HOUR_MS : DAY_MS),
    };
  }

  if (path === 'requests') {
    const limit = Number(params.get('limit') ?? '50');
    if (!Number.isFinite(limit) || limit < 1) throw new BadRequest('"limit" must be a positive number');
    return {
      rows: recentRequests(db, {
        since: sinceParam(params, 'all', now),
        feature: params.get('feature') ?? undefined,
        user: params.get('user') ?? undefined,
        model: params.get('model') ?? undefined,
        limit,
      }),
    };
  }

  if (path === 'regressions') {
    const since = sinceParam(params, '30d', now);
    return {
      since,
      until: now,
      thresholds: ctx.config.regression,
      features: analyseRegressions(db, since, ctx.config.regression),
    };
  }

  if (path === 'budgets') return budgetReport(db, ctx.config.budgets, now);

  const single = /^requests\/(\d+)$/.exec(path);
  if (single) {
    const id = Number(single[1]);
    const request = ctx.store.getRequest(id);
    if (!request) return undefined;
    // `bodies` is null unless the proxy was started with body storage enabled.
    return { request, bodies: ctx.store.getBodies(id) ?? null };
  }

  return undefined;
}

/**
 * Serve the dashboard (`/`, `/_ledger`) and `/_ledger/api/...`. Returns false if the path is not a ledger path, so the
 * caller can fall through to its own 404.
 */
export function handleLedger(
  ctx: LedgerContext,
  url: URL,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): boolean {
  const path = url.pathname;
  const isDashboard = DASHBOARD_PATHS.has(path);
  if (!isDashboard && !path.startsWith('/_ledger/api/')) return false;

  if (!authorised(ctx.config, req)) {
    res.writeHead(401, { 'www-authenticate': 'Basic realm="llmledger", charset="UTF-8"' });
    res.end('Unauthorized');
    return true;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: { message: 'The ledger API is read-only (GET).' } });
    return true;
  }

  if (isDashboard) {
    res.writeHead(200, DASHBOARD_HEADERS);
    res.end(req.method === 'HEAD' ? undefined : DASHBOARD_HTML);
    return true;
  }

  try {
    const payload = api(ctx, path.slice('/_ledger/api/'.length), url.searchParams);
    if (payload === undefined) sendJson(res, 404, { error: { message: `No such ledger endpoint: ${path}` } });
    else sendJson(res, 200, payload);
  } catch (err) {
    if (err instanceof BadRequest) sendJson(res, 400, { error: { message: err.message } });
    else throw err;
  }
  return true;
}
