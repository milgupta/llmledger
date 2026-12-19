import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBudgets } from './budgets.ts';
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

/** Values that can override the config file: environment first, then CLI flags. */
export interface ConfigOverrides {
  host?: string;
  port?: string | number;
  db?: string;
  pricing?: string;
  openaiBaseUrl?: string;
  anthropicBaseUrl?: string;
  storeBodies?: boolean;
  dashboardToken?: string;
  quiet?: boolean;
}

export const DEFAULT_CONFIG_FILE = 'llmledger.config.json';

const FILE_KEYS = new Set([
  'host',
  'port',
  'db',
  'pricing',
  'upstreams',
  'storeBodies',
  'dashboardToken',
  'budgets',
  'regression',
  'maxBodyBytes',
]);

function fail(message: string): never {
  throw new Error(`config: ${message}`);
}

function asString(name: string, v: unknown): string {
  if (typeof v !== 'string' || v.length === 0) fail(`"${name}" must be a non-empty string`);
  return v;
}

function asPort(v: unknown): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 65535) {
    fail(`port must be an integer between 0 and 65535, got ${JSON.stringify(v)}`);
  }
  return n;
}

function asBaseUrl(name: string, v: unknown): string {
  const s = asString(name, v);
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    fail(`${name} is not a valid URL: ${s}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') fail(`${name} must be http(s): ${s}`);
  return s;
}

/** Apply a parsed config file on top of `config`. Unknown keys are errors, to catch typos. */
export function applyConfigFile(config: Config, doc: unknown, baseDir: string): void {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) fail('file must contain a JSON object');
  const file = doc as Record<string, unknown>;
  for (const key of Object.keys(file)) {
    if (!FILE_KEYS.has(key) && !key.startsWith('_')) {
      fail(`unknown key "${key}" (known keys: ${[...FILE_KEYS].join(', ')})`);
    }
  }
  if (file['host'] !== undefined) config.host = asString('host', file['host']);
  if (file['port'] !== undefined) config.port = asPort(file['port']);
  // Relative paths in a config file are relative to that file.
  if (file['db'] !== undefined) {
    const db = asString('db', file['db']);
    config.dbPath = db === ':memory:' ? db : resolve(baseDir, db);
  }
  if (file['pricing'] !== undefined) config.pricingPath = resolve(baseDir, asString('pricing', file['pricing']));
  if (file['upstreams'] !== undefined) {
    const up = file['upstreams'];
    if (typeof up !== 'object' || up === null || Array.isArray(up)) fail('"upstreams" must be an object');
    for (const [name, value] of Object.entries(up)) {
      if (name !== 'openai' && name !== 'anthropic') fail(`unknown upstream "${name}"`);
      config.upstreams[name] = asBaseUrl(`upstreams.${name}`, value);
    }
  }
  if (file['storeBodies'] !== undefined) {
    if (typeof file['storeBodies'] !== 'boolean') fail('"storeBodies" must be true or false');
    config.storeBodies = file['storeBodies'];
  }
  if (file['dashboardToken'] !== undefined && file['dashboardToken'] !== null) {
    config.dashboardToken = asString('dashboardToken', file['dashboardToken']);
  }
  if (file['maxBodyBytes'] !== undefined) {
    const n = file['maxBodyBytes'];
    if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0) fail('"maxBodyBytes" must be a positive integer');
    config.maxBodyBytes = n;
  }
  config.budgets = { ...config.budgets, ...parseBudgets(file['budgets']) };
  if (file['regression'] !== undefined) {
    const reg = file['regression'];
    if (typeof reg !== 'object' || reg === null || Array.isArray(reg)) fail('"regression" must be an object');
    for (const [key, value] of Object.entries(reg)) {
      if (!(key in DEFAULT_THRESHOLDS)) {
        fail(`unknown regression threshold "${key}" (known: ${Object.keys(DEFAULT_THRESHOLDS).join(', ')})`);
      }
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        fail(`regression.${key} must be a non-negative number`);
      }
      config.regression[key as keyof RegressionThresholds] = value;
    }
  }
}

function applyOverrides(config: Config, o: ConfigOverrides): void {
  if (o.host !== undefined) config.host = asString('host', o.host);
  if (o.port !== undefined) config.port = asPort(o.port);
  if (o.db !== undefined) config.dbPath = asString('db', o.db);
  if (o.pricing !== undefined) config.pricingPath = asString('pricing', o.pricing);
  if (o.openaiBaseUrl !== undefined) config.upstreams.openai = asBaseUrl('OpenAI base URL', o.openaiBaseUrl);
  if (o.anthropicBaseUrl !== undefined) {
    config.upstreams.anthropic = asBaseUrl('Anthropic base URL', o.anthropicBaseUrl);
  }
  if (o.storeBodies !== undefined) config.storeBodies = o.storeBodies;
  if (o.dashboardToken !== undefined) config.dashboardToken = asString('dashboard token', o.dashboardToken);
  if (o.quiet !== undefined) config.quiet = o.quiet;
}

function envFlag(value: string | undefined): boolean | undefined {
  if (value === undefined || value === '') return undefined;
  if (/^(1|true|yes|on)$/i.test(value)) return true;
  if (/^(0|false|no|off)$/i.test(value)) return false;
  fail(`expected a boolean (1/0, true/false), got "${value}"`);
}

/** Read `LLMLEDGER_*` environment variables. Empty values count as unset. */
export function overridesFromEnv(env: NodeJS.ProcessEnv): ConfigOverrides {
  const get = (name: string): string | undefined => {
    const v = env[name];
    return v === undefined || v === '' ? undefined : v;
  };
  return {
    host: get('LLMLEDGER_HOST'),
    port: get('LLMLEDGER_PORT'),
    db: get('LLMLEDGER_DB'),
    pricing: get('LLMLEDGER_PRICING'),
    openaiBaseUrl: get('LLMLEDGER_OPENAI_BASE_URL'),
    anthropicBaseUrl: get('LLMLEDGER_ANTHROPIC_BASE_URL'),
    storeBodies: envFlag(get('LLMLEDGER_STORE_BODIES')),
    dashboardToken: get('LLMLEDGER_DASHBOARD_TOKEN'),
  };
}

export interface LoadConfigOptions {
  /** Explicit config file. If omitted, `llmledger.config.json` in `cwd` is used when present. */
  configPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  flags?: ConfigOverrides;
}

/**
 * Resolve the effective configuration.
 * Precedence, lowest to highest: built-in defaults, config file, environment, CLI flags.
 */
export function loadConfig(options: LoadConfigOptions = {}): Config {
  const cwd = options.cwd ?? process.cwd();
  const config = defaultConfig();

  const explicit = options.configPath !== undefined;
  const path = resolve(cwd, options.configPath ?? DEFAULT_CONFIG_FILE);
  if (explicit || existsSync(path)) {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (err) {
      fail(`cannot read ${path}: ${(err as Error).message}`);
    }
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch (err) {
      fail(`${path} is not valid JSON: ${(err as Error).message}`);
    }
    applyConfigFile(config, doc, dirname(path));
  }

  applyOverrides(config, overridesFromEnv(options.env ?? process.env));
  applyOverrides(config, options.flags ?? {});
  return config;
}
