import type { Provider } from './db.ts';
import type { Usage } from './pricing.ts';

type Json = Record<string, unknown>;

export function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * OpenAI usage, in either shape:
 *  - Chat Completions: `prompt_tokens`, `completion_tokens`, `prompt_tokens_details.cached_tokens`
 *  - Responses:        `input_tokens`,  `output_tokens`,     `input_tokens_details.cached_tokens`
 *
 * OpenAI's prompt/input count *includes* cached tokens, so they are subtracted
 * here to keep `input_tokens` and `cached_tokens` disjoint.
 */
export function normaliseOpenAIUsage(u: unknown): Usage | null {
  if (!isObject(u)) return null;
  const totalIn = num(u['prompt_tokens']) ?? num(u['input_tokens']);
  const out = num(u['completion_tokens']) ?? num(u['output_tokens']);
  if (totalIn === null && out === null) return null;
  const details = u['prompt_tokens_details'] ?? u['input_tokens_details'];
  const cached = isObject(details) ? (num(details['cached_tokens']) ?? 0) : 0;
  return {
    input_tokens: totalIn === null ? null : Math.max(0, totalIn - cached),
    output_tokens: out,
    cached_tokens: cached,
    cache_write_tokens: 0,
  };
}

/**
 * Anthropic usage. `input_tokens` already excludes cache reads and writes,
 * which are reported separately.
 */
export function normaliseAnthropicUsage(u: unknown): Usage | null {
  if (!isObject(u)) return null;
  const input = num(u['input_tokens']);
  const output = num(u['output_tokens']);
  if (input === null && output === null) return null;
  const creation = u['cache_creation'];
  return {
    input_tokens: input,
    output_tokens: output,
    cached_tokens: num(u['cache_read_input_tokens']) ?? 0,
    cache_write_tokens: num(u['cache_creation_input_tokens']) ?? 0,
    cache_write_1h_tokens: isObject(creation) ? (num(creation['ephemeral_1h_input_tokens']) ?? 0) : 0,
  };
}

export function normaliseUsage(provider: Provider, u: unknown): Usage | null {
  return provider === 'anthropic' ? normaliseAnthropicUsage(u) : normaliseOpenAIUsage(u);
}

/**
 * A short machine-readable tag from a provider error payload
 * (`{"error": {"type": "rate_limit_error", ...}}`). The human-readable
 * message is deliberately not kept: it can echo parts of the request.
 */
export function errorTag(json: unknown): string | null {
  if (!isObject(json)) return null;
  const err = json['error'];
  if (!isObject(err)) return null;
  const tag = err['type'] ?? err['code'];
  return typeof tag === 'string' && tag.length > 0 ? tag.slice(0, 80) : 'error';
}

/** What the proxy learns from looking at a response. */
export interface ResponseInfo {
  usage: Usage | null;
  /** Model id as reported by the provider (often a dated snapshot). */
  model: string | null;
  error: string | null;
}

export const EMPTY_INFO: ResponseInfo = { usage: null, model: null, error: null };

/** Read usage, model and error tag from a complete (non-streaming) JSON response. */
export function infoFromJson(provider: Provider, json: unknown): ResponseInfo {
  if (!isObject(json)) return EMPTY_INFO;
  return {
    usage: normaliseUsage(provider, json['usage']),
    model: typeof json['model'] === 'string' ? json['model'] : null,
    error: errorTag(json),
  };
}
