import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { toStoredRequest } from './db.ts';
import type { StoredRequest } from './db.ts';

/**
 * What counts as a failed request. A caller hanging up mid-stream is recorded
 * (`client_closed`) but is not a failure of the model or the prompt.
 */
export const IS_ERROR_SQL = `(status >= 400 OR (error IS NOT NULL AND error <> 'client_closed'))`;

/** Aggregate columns shared by the summary and breakdown queries. */
const AGGREGATES = `
  COUNT(*)                                            AS requests,
  ROUND(SUM(cost_usd), 9)                             AS cost_usd,
  COALESCE(SUM(input_tokens), 0)                      AS input_tokens,
  COALESCE(SUM(output_tokens), 0)                     AS output_tokens,
  COALESCE(SUM(cached_tokens), 0)                     AS cached_tokens,
  COALESCE(SUM(cache_write_tokens), 0)                AS cache_write_tokens,
  COALESCE(SUM(${IS_ERROR_SQL}), 0)                   AS errors,
  AVG(latency_ms)                                     AS avg_latency_ms,
  AVG(ttfb_ms)                                        AS avg_ttfb_ms,
  COALESCE(SUM(cost_usd IS NULL AND output_tokens IS NOT NULL), 0) AS unpriced_requests
`;

export interface Aggregate {
  requests: number;
  /** Sum over priced requests. Null when nothing in the group could be priced. */
  cost_usd: number | null;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  errors: number;
  avg_latency_ms: number | null;
  avg_ttfb_ms: number | null;
  /** Requests that reported usage but whose model has no price entry. */
  unpriced_requests: number;
}

export function summary(db: DatabaseSync, since: number): Aggregate {
  const row = db.prepare(`SELECT ${AGGREGATES} FROM requests WHERE ts >= ?`).get(since);
  return { ...row } as unknown as Aggregate;
}

export const BREAKDOWN_DIMENSIONS = ['feature', 'user', 'model', 'provider'] as const;
export type Dimension = (typeof BREAKDOWN_DIMENSIONS)[number];

export function isDimension(value: string): value is Dimension {
  return (BREAKDOWN_DIMENSIONS as readonly string[]).includes(value);
}

export interface BreakdownRow extends Aggregate {
  /** The feature / user / model / provider. Null groups requests that had none. */
  key: string | null;
}

/** Totals per feature, user, model or provider, most expensive first. */
export function breakdown(db: DatabaseSync, by: Dimension, since: number): BreakdownRow[] {
  // `by` is checked against a fixed list above, so interpolating it is safe.
  const rows = db
    .prepare(
      `SELECT "${by}" AS key, ${AGGREGATES}
         FROM requests WHERE ts >= ?
        GROUP BY "${by}"
        ORDER BY COALESCE(SUM(cost_usd), 0) DESC, COUNT(*) DESC, "${by}" ASC`,
    )
    .all(since);
  return rows.map((r) => ({ ...r }) as unknown as BreakdownRow);
}

export interface TimeBucket {
  /** Bucket start, epoch milliseconds (UTC-aligned). */
  t: number;
  requests: number;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  errors: number;
}

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
const MAX_BUCKETS = 750;

/**
 * Spend and volume per time bucket between `since` and `until`, with empty
 * buckets filled in so charts have a continuous axis.
 */
export function timeseries(
  db: DatabaseSync,
  since: number,
  until: number,
  bucketMs: number,
): TimeBucket[] {
  // Interpolated as an integer literal: a bound JS number is a REAL in SQLite,
  // which would turn the integer division below into float division.
  const bucket = Math.max(1, Math.floor(bucketMs));
  let from = since;
  if (from <= 0) {
    const first = db.prepare('SELECT MIN(ts) AS t FROM requests').get() as { t: number | null };
    if (first.t === null) return [];
    from = first.t;
  }
  let start = Math.floor(from / bucket) * bucket;
  const end = Math.floor(until / bucket) * bucket;
  if ((end - start) / bucket + 1 > MAX_BUCKETS) start = end - (MAX_BUCKETS - 1) * bucket;

  const rows = db
    .prepare(
      `SELECT (ts / ${bucket}) * ${bucket} AS t,
              COUNT(*) AS requests,
              ROUND(COALESCE(SUM(cost_usd), 0), 9) AS cost_usd,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(${IS_ERROR_SQL}), 0) AS errors
         FROM requests WHERE ts >= ? AND ts <= ?
        GROUP BY 1 ORDER BY 1`,
    )
    .all(start, until) as unknown as TimeBucket[];

  const byStart = new Map(rows.map((r) => [r.t, r]));
  const out: TimeBucket[] = [];
  for (let t = start; t <= end; t += bucket) {
    const row = byStart.get(t);
    out.push(
      row ? { ...row } : { t, requests: 0, cost_usd: 0, input_tokens: 0, output_tokens: 0, errors: 0 },
    );
  }
  return out;
}

export interface RequestFilter {
  since?: number;
  feature?: string;
  user?: string;
  model?: string;
  limit?: number;
}

/** Most recent requests first. */
export function recentRequests(db: DatabaseSync, filter: RequestFilter = {}): StoredRequest[] {
  const where: string[] = ['ts >= ?'];
  const params: SQLInputValue[] = [filter.since ?? 0];
  for (const column of ['feature', 'user', 'model'] as const) {
    const value = filter[column];
    if (value !== undefined) {
      where.push(`"${column}" = ?`);
      params.push(value);
    }
  }
  const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 50)));
  const rows = db
    .prepare(`SELECT * FROM requests WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`)
    .all(...params, limit);
  return rows.map((r) => toStoredRequest(r));
}
