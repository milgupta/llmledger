import type { DatabaseSync } from 'node:sqlite';

export interface PruneOptions {
  /** Delete stored bodies but keep the request rows, and so all reporting. */
  bodiesOnly?: boolean;
  /** Count what would be deleted without deleting it. */
  dryRun?: boolean;
}

export interface PruneResult {
  /** Request rows deleted (or that would be). Always 0 with `bodiesOnly`. */
  requests: number;
  /** Stored bodies deleted (or that would be). */
  bodies: number;
}

/**
 * Delete requests that arrived before `cutoff` (epoch milliseconds), along with
 * their stored bodies. A request exactly at the cutoff is kept, matching the
 * inclusive lower bound that `--since` uses.
 */
export function prune(db: DatabaseSync, cutoff: number, options: PruneOptions = {}): PruneResult {
  const count = (sql: string): number => (db.prepare(sql).get(cutoff) as { n: number }).n;

  // Overwrite deleted content with zeros instead of leaving it in free pages:
  // bodies hold whatever users typed.
  db.exec('PRAGMA secure_delete = ON');
  // Take the write lock before counting, so a running proxy cannot change the
  // numbers between the counts and the deletes.
  db.exec(options.dryRun ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    const result: PruneResult = {
      requests: options.bodiesOnly ? 0 : count('SELECT COUNT(*) AS n FROM requests WHERE ts < ?'),
      bodies: count('SELECT COUNT(*) AS n FROM bodies JOIN requests ON requests.id = bodies.request_id WHERE ts < ?'),
    };
    if (!options.dryRun) {
      db.prepare('DELETE FROM bodies WHERE request_id IN (SELECT id FROM requests WHERE ts < ?)').run(cutoff);
      if (!options.bodiesOnly) db.prepare('DELETE FROM requests WHERE ts < ?').run(cutoff);
    }
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
