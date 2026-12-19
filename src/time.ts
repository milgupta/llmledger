const UNITS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

/**
 * Turn a `--since` / `?since=` value into an epoch-millisecond lower bound.
 * Accepts a relative span (`30m`, `24h`, `7d`, `2w`), `all`, or an ISO date.
 */
export function parseSince(value: string, now: number = Date.now()): number {
  const v = value.trim().toLowerCase();
  if (v === 'all') return 0;
  const rel = /^(\d+)([mhdw])$/.exec(v);
  if (rel) return now - Number(rel[1]) * (UNITS[rel[2] as string] as number);
  const abs = Date.parse(value);
  if (!Number.isNaN(abs)) return abs;
  throw new Error(`Invalid time span "${value}". Use e.g. 30m, 24h, 7d, 2w, all, or an ISO date.`);
}

/** Start of the UTC calendar month containing `now`. */
export function startOfUtcMonth(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}
