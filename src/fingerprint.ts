import { createHash } from 'node:crypto';
import type { Provider } from './db.ts';

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Pull plain text out of a message `content` value (string or array of typed parts). */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') parts.push(part);
    else if (isObject(part) && typeof part['text'] === 'string') parts.push(part['text']);
  }
  return parts.join('\n');
}

function instructionMessages(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  const out: string[] = [];
  for (const item of items) {
    if (!isObject(item)) continue;
    if (item['role'] === 'system' || item['role'] === 'developer') out.push(textOf(item['content']));
  }
  return out;
}

/**
 * Extract the instruction template from a request body: the part of the prompt
 * that the application author wrote, as opposed to per-request user input.
 *
 *  - Anthropic Messages: top-level `system` (string or text blocks).
 *  - OpenAI Chat Completions: every `system` / `developer` message, in order.
 *  - OpenAI Responses: `instructions`, then `system` / `developer` input items.
 *
 * Returns null when the request carries no such text.
 */
export function extractSystemPrompt(provider: Provider, body: unknown): string | null {
  if (!isObject(body)) return null;
  const parts: string[] = [];
  if (provider === 'anthropic') {
    parts.push(textOf(body['system']));
  } else {
    if (typeof body['instructions'] === 'string') parts.push(body['instructions']);
    parts.push(...instructionMessages(body['messages']));
    parts.push(...instructionMessages(body['input']));
  }
  const text = parts.filter((p) => p.length > 0).join('\n\n');
  return text.length > 0 ? text : null;
}

/** Normalise line endings and trailing whitespace so cosmetic edits don't create new versions. */
function normalise(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
}

/** 12 hex chars of SHA-256 over the normalised text. */
export function hashPrompt(text: string): string {
  return createHash('sha256').update(normalise(text), 'utf8').digest('hex').slice(0, 12);
}

/** Fingerprint of a request's system prompt, or null if it has none. */
export function fingerprintRequest(provider: Provider, body: unknown): string | null {
  const prompt = extractSystemPrompt(provider, body);
  return prompt === null ? null : hashPrompt(prompt);
}
