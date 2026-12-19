import { readFileSync } from 'node:fs';

/** Token counts for one request, already normalised across providers. */
export interface Usage {
  /** Input tokens billed at the normal rate (excludes cache reads/writes). */
  input_tokens: number | null;
  output_tokens: number | null;
  /** Input tokens read from the prompt cache. */
  cached_tokens: number | null;
  /** Input tokens written to the prompt cache (all TTLs). */
  cache_write_tokens: number | null;
  /** Subset of `cache_write_tokens` written with a 1-hour TTL, when reported. */
  cache_write_1h_tokens?: number | null;
}

/** USD per 1,000,000 tokens. */
export interface PriceRates {
  input: number;
  output: number;
  cached_input?: number;
  cache_write?: number;
  cache_write_1h?: number;
}

export interface ModelPrice extends PriceRates {
  /** Alternative rates for requests whose total prompt exceeds a size threshold. */
  long_context?: PriceRates & { above_input_tokens: number };
}

export interface PricingTable {
  models: Record<string, ModelPrice>;
}

/** Suffixes that identify a dated snapshot or alias of the same model. */
const SNAPSHOT_SUFFIX = /^-(\d{4}-\d{2}-\d{2}|\d{8}|latest)$/;

const RATE_FIELDS = ['input', 'output', 'cached_input', 'cache_write', 'cache_write_1h'] as const;

function validateRates(where: string, value: unknown, extraKeys: string[] = []): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`pricing: ${where} must be an object`);
  }
  const obj = value as Record<string, unknown>;
  for (const key of ['input', 'output']) {
    if (typeof obj[key] !== 'number') throw new Error(`pricing: ${where}.${key} must be a number`);
  }
  for (const [key, v] of Object.entries(obj)) {
    if (key.startsWith('_')) continue;
    if (key === 'long_context' && extraKeys.includes(key)) continue;
    if (![...RATE_FIELDS, ...extraKeys].includes(key as never)) {
      throw new Error(`pricing: ${where} has unknown field "${key}"`);
    }
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      throw new Error(`pricing: ${where}.${key} must be a non-negative number`);
    }
  }
}

/** Validate a parsed pricing document. Throws with a readable message on bad input. */
export function parsePricing(doc: unknown): PricingTable {
  if (typeof doc !== 'object' || doc === null) throw new Error('pricing: file must be a JSON object');
  const models = (doc as Record<string, unknown>)['models'];
  if (typeof models !== 'object' || models === null || Array.isArray(models)) {
    throw new Error('pricing: missing "models" object');
  }
  const out: Record<string, ModelPrice> = {};
  for (const [name, price] of Object.entries(models)) {
    if (name.startsWith('_')) continue;
    validateRates(`models["${name}"]`, price, ['long_context']);
    const lc = (price as Record<string, unknown>)['long_context'];
    if (lc !== undefined) validateRates(`models["${name}"].long_context`, lc, ['above_input_tokens']);
    out[name] = price as ModelPrice;
  }
  return { models: out };
}

export function loadPricing(path: string): PricingTable {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`pricing: cannot read ${path}: ${(err as Error).message}`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new Error(`pricing: ${path} is not valid JSON: ${(err as Error).message}`);
  }
  return parsePricing(doc);
}

/**
 * Find the price entry for a model id.
 *
 *  1. An exact key wins.
 *  2. Otherwise a key matches if the id is that key plus a snapshot suffix
 *     (`-2024-08-06`, `-20251001`, `-latest`), or if the key ends in `*` and
 *     the id starts with the part before the `*`. The longest matching key wins.
 *  3. Otherwise there is no price. Callers must record a null cost, not a guess.
 *
 * Plain "starts with" matching is deliberately opt-in (`*`): without that,
 * `gpt-5.4` would silently price `gpt-5.4-pro`, which costs many times more.
 */
export function findPrice(table: PricingTable, model: string | null | undefined): ModelPrice | null {
  if (!model) return null;
  const exact = table.models[model];
  if (exact) return exact;
  let best: { len: number; price: ModelPrice } | null = null;
  for (const [key, price] of Object.entries(table.models)) {
    let matchLen = -1;
    if (key.endsWith('*')) {
      const prefix = key.slice(0, -1);
      if (prefix.length > 0 && model.startsWith(prefix)) matchLen = prefix.length;
    } else if (model.startsWith(key) && SNAPSHOT_SUFFIX.test(model.slice(key.length))) {
      matchLen = key.length;
    }
    if (matchLen > (best?.len ?? -1)) best = { len: matchLen, price };
  }
  return best?.price ?? null;
}

/**
 * Cost in USD for one request, or null if it cannot be computed honestly
 * (no price entry, or the provider reported no usage at all).
 */
export function computeCost(price: ModelPrice | null, usage: Usage | null): number | null {
  if (!price || !usage) return null;
  if (usage.input_tokens === null && usage.output_tokens === null) return null;
  const input = usage.input_tokens ?? 0;
  const output = usage.output_tokens ?? 0;
  const cached = usage.cached_tokens ?? 0;
  const cacheWrite = usage.cache_write_tokens ?? 0;
  const cacheWrite1h = Math.min(usage.cache_write_1h_tokens ?? 0, cacheWrite);
  const cacheWrite5m = cacheWrite - cacheWrite1h;

  const lc = price.long_context;
  const rates: PriceRates = lc && input + cached + cacheWrite > lc.above_input_tokens ? lc : price;
  const writeRate = rates.cache_write ?? rates.input;

  const micros =
    input * rates.input +
    output * rates.output +
    cached * (rates.cached_input ?? rates.input) +
    cacheWrite5m * writeRate +
    cacheWrite1h * (rates.cache_write_1h ?? writeRate);
  // Prices are per million tokens; round to 1e-9 USD to hide float noise.
  return Math.round(micros * 1000) / 1e9;
}

/** Convenience: look up and compute in one step, trying each candidate model id in order. */
export function costFor(
  table: PricingTable,
  models: (string | null | undefined)[],
  usage: Usage | null,
): number | null {
  for (const model of models) {
    const price = findPrice(table, model);
    if (price) return computeCost(price, usage);
  }
  return null;
}
