import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Config } from './config.ts';
import { Store } from './db.ts';
import { handleLedger } from './ledger.ts';
import { loadPricing } from './pricing.ts';
import type { PricingTable } from './pricing.ts';
import { matchRoute, proxyRequest, sendJson } from './proxy.ts';
import type { ProxyContext } from './proxy.ts';

export interface App {
  readonly server: http.Server;
  readonly store: Store;
  readonly config: Config;
  /** Start listening. Resolves with the bound port (useful when `config.port` is 0). */
  listen(): Promise<number>;
  /** Resolves once every in-flight request has been written to the ledger. */
  flush(): Promise<void>;
  /** Stop accepting connections, wait for in-flight work, close the database. */
  close(): Promise<void>;
}

export interface AppOptions {
  /** Supply a pricing table directly instead of reading `config.pricingPath`. */
  pricing?: PricingTable;
  log?: (line: string) => void;
}

export function createApp(config: Config, options: AppOptions = {}): App {
  const store = new Store(config.dbPath);
  const ctx: ProxyContext = {
    config,
    store,
    pricing: options.pricing ?? loadPricing(config.pricingPath),
    log: options.log ?? ((line) => console.log(line)),
  };
  const inFlight = new Set<Promise<void>>();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://llmledger.invalid');

    if (url.pathname === '/_ledger/health') {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (handleLedger({ config, store }, url, req, res)) return;

    const route = matchRoute(url.pathname);
    if (route) {
      const work = proxyRequest(ctx, route, url.search, req, res).catch((err: unknown) => {
        ctx.log(`llmledger: unexpected proxy error: ${(err as Error).message}`);
        if (!res.headersSent) {
          sendJson(res, 500, { error: { type: 'llmledger_internal_error', message: 'Internal proxy error.' } });
        } else {
          res.destroy();
        }
      });
      inFlight.add(work);
      void work.finally(() => inFlight.delete(work));
      return;
    }

    sendJson(res, 404, {
      error: {
        type: 'llmledger_unknown_route',
        message:
          `No route for ${url.pathname}. Send provider traffic to /openai/... or /anthropic/...` +
          ' (for example /openai/v1/chat/completions or /anthropic/v1/messages).',
      },
    });
  });

  const flush = async (): Promise<void> => {
    while (inFlight.size > 0) await Promise.all(inFlight);
  };

  return {
    server,
    store,
    config,
    listen: () =>
      new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          server.off('error', reject);
          resolve((server.address() as AddressInfo).port);
        });
      }),
    flush,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
      });
      await flush();
      store.close();
    },
  };
}
