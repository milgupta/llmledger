import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';

export type Provider = 'openai' | 'anthropic';

/** One proxied request, as stored. Field names match the SQLite columns and the JSON API. */
export interface RequestRecord {
  /** Unix epoch milliseconds when the request arrived at the proxy. */
  ts: number;
  provider: Provider;
  /** Upstream path without the provider prefix, e.g. `/v1/chat/completions`. */
  endpoint: string;
  model: string | null;
  feature: string | null;
  user: string | null;
  /** HTTP status returned to the caller (502 if the upstream was unreachable). */
  status: number;
  /** Short machine-readable error tag (never a message body), or null. */
  error: string | null;
  stream: boolean;
  latency_ms: number;
  /** Time to first response body byte. Only recorded for streamed responses. */
  ttfb_ms: number | null;
  /** Input tokens billed at the normal rate (excludes cache reads and cache writes). */
  input_tokens: number | null;
  output_tokens: number | null;
  /** Input tokens served from the provider's prompt cache. */
  cached_tokens: number | null;
  /** Input tokens written to the provider's prompt cache (Anthropic). */
  cache_write_tokens: number | null;
  /** USD. Null when the model has no entry in pricing.json or usage was not reported. */
  cost_usd: number | null;
  /** Stable hash of the system prompt / instructions, or an explicit label. */
  fingerprint: string | null;
}

export interface StoredRequest extends RequestRecord {
  id: number;
}

export interface StoredBodies {
  request_body: string | null;
  response_body: string | null;
}

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS requests (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  ts                 INTEGER NOT NULL,
  provider           TEXT    NOT NULL,
  endpoint           TEXT    NOT NULL,
  model              TEXT,
  feature            TEXT,
  "user"             TEXT,
  status             INTEGER NOT NULL,
  error              TEXT,
  stream             INTEGER NOT NULL DEFAULT 0,
  latency_ms         INTEGER NOT NULL,
  ttfb_ms            INTEGER,
  input_tokens       INTEGER,
  output_tokens      INTEGER,
  cached_tokens      INTEGER,
  cache_write_tokens INTEGER,
  cost_usd           REAL,
  fingerprint        TEXT
);
CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests (ts);
CREATE INDEX IF NOT EXISTS idx_requests_feature_ts ON requests (feature, ts);
CREATE INDEX IF NOT EXISTS idx_requests_feature_fingerprint_ts ON requests (feature, fingerprint, ts);

-- Only populated when body storage is explicitly enabled.
CREATE TABLE IF NOT EXISTS bodies (
  request_id    INTEGER PRIMARY KEY REFERENCES requests (id) ON DELETE CASCADE,
  request_body  TEXT,
  response_body TEXT
);
`;

const INSERT = `
INSERT INTO requests (
  ts, provider, endpoint, model, feature, "user", status, error, stream,
  latency_ms, ttfb_ms, input_tokens, output_tokens, cached_tokens,
  cache_write_tokens, cost_usd, fingerprint
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

/**
 * Thin wrapper around a SQLite database file. All access is synchronous
 * (`node:sqlite`), which is fine here: writes are single-row inserts that
 * happen after the response has already been sent to the caller.
 */
export class Store {
  readonly db: DatabaseSync;
  readonly path: string;
  private readonly insertStatement: StatementSync;

  constructor(path: string) {
    this.path = path;
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.migrate();
    this.insertStatement = this.db.prepare(INSERT);
  }

  private migrate(): void {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
    if (row.user_version > SCHEMA_VERSION) {
      throw new Error(
        `Database ${this.path} has schema version ${row.user_version}, ` +
          `but this build of llmledger only understands up to ${SCHEMA_VERSION}.`,
      );
    }
    this.db.exec(SCHEMA);
    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  /** Insert a request row (and optionally its bodies). Returns the new row id. */
  insertRequest(r: RequestRecord, bodies?: StoredBodies): number {
    const result = this.insertStatement.run(
      r.ts,
      r.provider,
      r.endpoint,
      r.model,
      r.feature,
      r.user,
      r.status,
      r.error,
      r.stream ? 1 : 0,
      Math.round(r.latency_ms),
      r.ttfb_ms === null ? null : Math.round(r.ttfb_ms),
      r.input_tokens,
      r.output_tokens,
      r.cached_tokens,
      r.cache_write_tokens,
      r.cost_usd,
      r.fingerprint,
    );
    const id = Number(result.lastInsertRowid);
    if (bodies) {
      this.db
        .prepare('INSERT INTO bodies (request_id, request_body, response_body) VALUES (?, ?, ?)')
        .run(id, bodies.request_body, bodies.response_body);
    }
    return id;
  }

  getRequest(id: number): StoredRequest | undefined {
    const row = this.db.prepare('SELECT * FROM requests WHERE id = ?').get(id);
    return row ? toStoredRequest(row) : undefined;
  }

  getBodies(id: number): StoredBodies | undefined {
    const row = this.db
      .prepare('SELECT request_body, response_body FROM bodies WHERE request_id = ?')
      .get(id);
    return row ? ({ ...row } as unknown as StoredBodies) : undefined;
  }

  countRequests(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM requests').get() as { n: number };
    return row.n;
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }
}

/** Convert a raw SQLite row into a plain object with a real boolean for `stream`. */
export function toStoredRequest(row: Record<string, unknown>): StoredRequest {
  return { ...row, stream: row['stream'] === 1 } as unknown as StoredRequest;
}
