import { fileURLToPath } from 'node:url';
import type { Budgets } from './budgets.ts';
import { DEFAULT_THRESHOLDS } from './regression.ts';
import type { RegressionThresholds } from './regression.ts';

export interface Config {
  host: string;
  port: number;
  /** SQLite file path, or `:memory:`. */
  dbPath: string;
  pricingPath: string;
  /** Base URLs the provider prefixes forward to. No trailing slash needed. */
  upstreams: {
    openai: string;
    anthropic: string;
  };
  /** Opt-in: persist request and response bodies. Off by default. */
  storeBodies: boolean;
  /** Largest request body the proxy will accept, in bytes. */
  maxBodyBytes: number;
  /** Suppress the per-request log line. */
  quiet: boolean;
  /**
   * When set, the dashboard and ledger API require HTTP Basic auth with this
   * value as the password (any username). Proxied provider traffic is unaffected.
   */
  dashboardToken: string | null;
  /** Thresholds for flagging a prompt version as worse than its predecessor. */
  regression: RegressionThresholds;
  /** Monthly USD budgets per feature (`*` = all traffic). Reported, never enforced. */
  budgets: Budgets;
}

/** pricing.json shipped at the package root (one level above src/ or dist/). */
export const BUNDLED_PRICING_PATH = fileURLToPath(new URL('../pricing.json', import.meta.url));

export function defaultConfig(): Config {
  return {
    host: '127.0.0.1',
    port: 4141,
    dbPath: 'llmledger.db',
    pricingPath: BUNDLED_PRICING_PATH,
    upstreams: {
      openai: 'https://api.openai.com',
      anthropic: 'https://api.anthropic.com',
    },
    storeBodies: false,
    maxBodyBytes: 32 * 1024 * 1024,
    quiet: false,
    dashboardToken: null,
    regression: { ...DEFAULT_THRESHOLDS },
    budgets: {},
  };
}
