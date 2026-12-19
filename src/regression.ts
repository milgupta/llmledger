import type { DatabaseSync } from 'node:sqlite';
import { IS_ERROR_SQL } from './queries.ts';

/**
 * When is a prompt version "meaningfully worse" than the one before it?
 * These are deliberately simple heuristics, not significance tests.
 */
export interface RegressionThresholds {
  /** Both versions need at least this many requests in the window to be compared. */
  minRequests: number;
  /** Flag if average latency rose by more than this fraction (0.25 = 25%)... */
  latencyIncrease: number;
  /** ...and by at least this many milliseconds, so tiny absolute shifts are ignored. */
  latencyMinDeltaMs: number;
  /** Flag if average output tokens rose by more than this fraction... */
  outputTokensIncrease: number;
  /** ...and by at least this many tokens. */
  outputTokensMinDelta: number;
  /** Flag if the error rate rose by more than this many points (0.05 = 5 percentage points). */
  errorRateIncrease: number;
  /** Flag if average cost per request rose by more than this fraction. */
  costIncrease: number;
}

export const DEFAULT_THRESHOLDS: RegressionThresholds = {
  minRequests: 20,
  latencyIncrease: 0.25,
  latencyMinDeltaMs: 100,
  outputTokensIncrease: 0.25,
  outputTokensMinDelta: 10,
  errorRateIncrease: 0.05,
  costIncrease: 0.2,
};

export type Metric = 'latency' | 'output_tokens' | 'error_rate' | 'cost';

export interface Flag {
  metric: Metric;
  previous: number;
  current: number;
  /** Relative change for latency, output tokens and cost; absolute change for error rate. */
  change: number;
}

export type VersionStatus =
  /** First version with enough data: nothing to compare against. */
  | 'baseline'
  /** Compared with the previous version and within every threshold. */
  | 'ok'
  /** Worse than the previous version on at least one metric. */
  | 'regressed'
  /** Too few requests in the window to judge. */
  | 'insufficient_data';

export interface VersionStats {
  fingerprint: string;
  /** First time this version was ever seen (not limited to the window). */
  first_seen: number;
  last_seen: number;
  requests: number;
  /** Mean latency of successful requests, ms. */
  avg_latency_ms: number | null;
  /** Mean output tokens of successful requests. */
  avg_output_tokens: number | null;
  /** Failed requests / all requests, 0..1. */
  error_rate: number;
  /** Mean cost of requests that could be priced, USD. */
  cost_per_request: number | null;
  models: string[];
  status: VersionStatus;
  /** Fingerprint of the version this one was compared against, if any. */
  compared_to: string | null;
  flags: Flag[];
}

export interface FeatureVersions {
  feature: string;
  /** Oldest first. */
  versions: VersionStats[];
  /** True when the most recent comparable version is flagged. */
  regressed: boolean;
}

type Comparable = Pick<
  VersionStats,
  'avg_latency_ms' | 'avg_output_tokens' | 'error_rate' | 'cost_per_request'
>;

/** Compare one version's stats with its predecessor's and list every threshold it breaks. */
export function compareVersions(
  previous: Comparable,
  current: Comparable,
  th: RegressionThresholds = DEFAULT_THRESHOLDS,
): Flag[] {
  const flags: Flag[] = [];

  const relative = (
    metric: Metric,
    prev: number | null,
    cur: number | null,
    minIncrease: number,
    minDelta: number,
  ): void => {
    if (prev === null || cur === null || prev <= 0) return;
    const delta = cur - prev;
    if (delta > prev * minIncrease && delta >= minDelta) {
      flags.push({ metric, previous: prev, current: cur, change: delta / prev });
    }
  };

  relative('latency', previous.avg_latency_ms, current.avg_latency_ms, th.latencyIncrease, th.latencyMinDeltaMs);
  relative(
    'output_tokens',
    previous.avg_output_tokens,
    current.avg_output_tokens,
    th.outputTokensIncrease,
    th.outputTokensMinDelta,
  );
  const errorDelta = current.error_rate - previous.error_rate;
  if (errorDelta > th.errorRateIncrease) {
    flags.push({
      metric: 'error_rate',
      previous: previous.error_rate,
      current: current.error_rate,
      change: errorDelta,
    });
  }
  relative('cost', previous.cost_per_request, current.cost_per_request, th.costIncrease, 0);
  return flags;
}

interface VersionRow {
  feature: string;
  fingerprint: string;
  first_seen: number;
  last_seen: number;
  requests: number;
  avg_latency_ms: number | null;
  avg_output_tokens: number | null;
  error_rate: number;
  cost_per_request: number | null;
  models: string | null;
}

/**
 * For every feature, list its prompt versions (fingerprints) seen since
 * `since`, oldest first, and flag each one that is worse than the nearest
 * earlier version with enough data.
 *
 * Requests without an `x-ledger-feature` header or without a fingerprint are
 * not part of any version and are ignored here.
 */
export function analyseRegressions(
  db: DatabaseSync,
  since: number,
  thresholds: RegressionThresholds = DEFAULT_THRESHOLDS,
): FeatureVersions[] {
  const rows = db
    .prepare(
      `SELECT r.feature, r.fingerprint,
              (SELECT MIN(ts) FROM requests f
                WHERE f.feature = r.feature AND f.fingerprint = r.fingerprint) AS first_seen,
              MAX(r.ts) AS last_seen,
              COUNT(*) AS requests,
              AVG(CASE WHEN NOT ${IS_ERROR_SQL} THEN r.latency_ms END) AS avg_latency_ms,
              AVG(CASE WHEN NOT ${IS_ERROR_SQL} THEN r.output_tokens END) AS avg_output_tokens,
              AVG(${IS_ERROR_SQL}) AS error_rate,
              AVG(r.cost_usd) AS cost_per_request,
              GROUP_CONCAT(DISTINCT r.model) AS models
         FROM requests r
        WHERE r.ts >= ? AND r.feature IS NOT NULL AND r.fingerprint IS NOT NULL
        GROUP BY r.feature, r.fingerprint
        ORDER BY r.feature ASC, first_seen ASC, r.fingerprint ASC`,
    )
    .all(since) as unknown as VersionRow[];

  const features = new Map<string, VersionStats[]>();
  for (const row of rows) {
    const versions = features.get(row.feature) ?? [];
    features.set(row.feature, versions);

    const stats: VersionStats = {
      fingerprint: row.fingerprint,
      first_seen: row.first_seen,
      last_seen: row.last_seen,
      requests: row.requests,
      avg_latency_ms: row.avg_latency_ms,
      avg_output_tokens: row.avg_output_tokens,
      error_rate: row.error_rate,
      cost_per_request: row.cost_per_request,
      models: row.models ? row.models.split(',').sort() : [],
      status: 'insufficient_data',
      compared_to: null,
      flags: [],
    };

    if (stats.requests >= thresholds.minRequests) {
      // Compare against the nearest earlier version that itself has enough data,
      // skipping short-lived experiments in between.
      const previous = versions.findLast((v) => v.requests >= thresholds.minRequests);
      if (!previous) {
        stats.status = 'baseline';
      } else {
        stats.compared_to = previous.fingerprint;
        stats.flags = compareVersions(previous, stats, thresholds);
        stats.status = stats.flags.length > 0 ? 'regressed' : 'ok';
      }
    }
    versions.push(stats);
  }

  const out: FeatureVersions[] = [];
  for (const [feature, versions] of features) {
    const latest = versions.findLast((v) => v.status !== 'insufficient_data');
    out.push({ feature, versions, regressed: latest?.status === 'regressed' });
  }
  // Features needing attention first, then alphabetical.
  return out.sort((a, b) => Number(b.regressed) - Number(a.regressed) || a.feature.localeCompare(b.feature));
}
