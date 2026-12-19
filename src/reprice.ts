import type { DatabaseSync } from 'node:sqlite';
import { costFor } from './pricing.ts';
import type { PricingTable } from './pricing.ts';

export interface RepriceResult {
  /** Rows examined (those that have token counts). */
  examined: number;
  /** Rows whose stored cost changed. */
  changed: number;
  /** Rows that still have no price after this run. */
  unpriced: number;
}

interface Row {
  id: number;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
}

/**
 * Recompute stored costs from stored token counts using `pricing`. Useful after
 * adding a missing model to pricing.json or correcting a price.
 *
 * Caveat: the ledger does not keep the 5-minute / 1-hour split of Anthropic
 * cache writes, so repriced rows bill all cache writes at the 5-minute rate.
 */
export function reprice(db: DatabaseSync, pricing: PricingTable, since: number): RepriceResult {
  const rows = db
    .prepare(
      `SELECT id, model, input_tokens, output_tokens, cached_tokens, cache_write_tokens, cost_usd
         FROM requests
        WHERE ts >= ? AND (input_tokens IS NOT NULL OR output_tokens IS NOT NULL)`,
    )
    .all(since) as unknown as Row[];
  const update = db.prepare('UPDATE requests SET cost_usd = ? WHERE id = ?');
  const result: RepriceResult = { examined: rows.length, changed: 0, unpriced: 0 };

  db.exec('BEGIN');
  try {
    for (const row of rows) {
      const cost = costFor(pricing, [row.model], row);
      if (cost === null) result.unpriced++;
      if (cost !== row.cost_usd) {
        update.run(cost, row.id);
        result.changed++;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return result;
}
