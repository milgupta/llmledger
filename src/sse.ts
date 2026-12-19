import { StringDecoder } from 'node:string_decoder';
import type { Provider } from './db.ts';
import { errorTag, isObject, normaliseUsage } from './usage.ts';
import type { ResponseInfo } from './usage.ts';

export interface SseEvent {
  /** Value of the `event:` field, or '' if the event had none. */
  event: string;
  /** `data:` lines joined with newlines. */
  data: string;
}

/**
 * Incremental Server-Sent Events parser. Feed it bytes in whatever pieces the
 * network delivers; it calls `onEvent` once per complete event. Handles LF,
 * CRLF and CR line endings, multi-line data, comments, and multi-byte
 * characters or line endings split across chunks.
 */
export class SseParser {
  private readonly decoder = new StringDecoder('utf8');
  private readonly onEvent: (event: SseEvent) => void;
  private buffer = '';
  private eventName = '';
  private dataLines: string[] = [];

  constructor(onEvent: (event: SseEvent) => void) {
    this.onEvent = onEvent;
  }

  push(chunk: Buffer): void {
    this.buffer += this.decoder.write(chunk);
    this.drain(false);
  }

  /** Signal end of stream; dispatches a final event that lacked its blank line. */
  end(): void {
    this.buffer += this.decoder.end();
    this.drain(true);
    this.dispatch();
  }

  private drain(final: boolean): void {
    let start = 0;
    for (;;) {
      let i = start;
      while (i < this.buffer.length && this.buffer[i] !== '\n' && this.buffer[i] !== '\r') i++;
      if (i >= this.buffer.length) break;
      // A CR at the very end might be the first half of a CRLF; wait for more.
      if (this.buffer[i] === '\r' && i === this.buffer.length - 1 && !final) break;
      this.line(this.buffer.slice(start, i));
      start = this.buffer[i] === '\r' && this.buffer[i + 1] === '\n' ? i + 2 : i + 1;
    }
    this.buffer = this.buffer.slice(start);
    if (final && this.buffer.length > 0) {
      this.line(this.buffer);
      this.buffer = '';
    }
  }

  private line(line: string): void {
    if (line === '') {
      this.dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') this.dataLines.push(value);
    else if (field === 'event') this.eventName = value;
  }

  private dispatch(): void {
    if (this.dataLines.length > 0) {
      this.onEvent({ event: this.eventName, data: this.dataLines.join('\n') });
    }
    this.eventName = '';
    this.dataLines = [];
  }
}

/**
 * Watches a provider's event stream for the events that carry usage.
 *
 * OpenAI Chat Completions: the final chunk has a non-null `usage` when the
 *   caller set `stream_options.include_usage`. Without it there is no usage
 *   in the stream at all, and the ledger records null tokens.
 * OpenAI Responses: `response.completed` (or `.incomplete` / `.failed`)
 *   carries the full response object including `usage`.
 * Anthropic Messages: `message_start` carries input and cache token counts;
 *   each `message_delta` carries the cumulative output token count.
 */
export class StreamSink {
  private readonly provider: Provider;
  private readonly parser: SseParser;
  private rawUsage: Record<string, unknown> | null = null;
  private model: string | null = null;
  private error: string | null = null;

  constructor(provider: Provider) {
    this.provider = provider;
    this.parser = new SseParser((event) => this.onEvent(event));
  }

  push(chunk: Buffer): void {
    this.parser.push(chunk);
  }

  result(): ResponseInfo {
    this.parser.end();
    return {
      usage: normaliseUsage(this.provider, this.rawUsage),
      model: this.model,
      error: this.error,
    };
  }

  private onEvent(event: SseEvent): void {
    if (event.data === '[DONE]') return;
    let json: unknown;
    try {
      json = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!isObject(json)) return;
    if (this.provider === 'anthropic') this.onAnthropic(json);
    else this.onOpenAI(json);
  }

  private mergeUsage(usage: unknown): void {
    if (isObject(usage)) this.rawUsage = { ...this.rawUsage, ...usage };
  }

  private onOpenAI(json: Record<string, unknown>): void {
    if (typeof json['model'] === 'string') this.model = json['model'];
    this.mergeUsage(json['usage']);
    const response = json['response'];
    if (isObject(response)) {
      if (typeof response['model'] === 'string') this.model = response['model'];
      this.mergeUsage(response['usage']);
      this.error = errorTag(response) ?? this.error;
    }
    this.error = errorTag(json) ?? this.error;
    if (json['type'] === 'error' && this.error === null) {
      this.error = typeof json['code'] === 'string' ? json['code'].slice(0, 80) : 'error';
    }
  }

  private onAnthropic(json: Record<string, unknown>): void {
    switch (json['type']) {
      case 'message_start': {
        const message = json['message'];
        if (isObject(message)) {
          if (typeof message['model'] === 'string') this.model = message['model'];
          this.mergeUsage(message['usage']);
        }
        break;
      }
      case 'message_delta':
        this.mergeUsage(json['usage']);
        break;
      case 'error':
        this.error = errorTag(json) ?? 'error';
        break;
      default:
        break;
    }
  }
}
