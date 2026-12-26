import { existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.ts';
import type { Config, ConfigOverrides } from './config.ts';
import { Store } from './db.ts';
import { loadPricing } from './pricing.ts';
import { BREAKDOWN_DIMENSIONS, breakdown, isDimension, summary } from './queries.ts';
import type { Aggregate } from './queries.ts';
import { prune } from './prune.ts';
import { reprice } from './reprice.ts';
import { createApp } from './server.ts';
import { formatInt, formatMs, formatUsd, renderTable } from './table.ts';
import { parseSince, startOfUtcMonth } from './time.ts';

const HELP = `llmledger - a self-hosted ledger for LLM API spend

Usage:
  llmledger start   [options]   Run the proxy and dashboard
  llmledger report  [options]   Print a spend table from the ledger database
  llmledger reprice [options]   Recompute stored costs from the current pricing file
  llmledger prune   [options]   Delete old requests from the ledger database

Common options:
  --db <path>          SQLite database file            (default: llmledger.db)
  --config <path>      Config file                     (default: ./llmledger.config.json if present)
  --pricing <path>     Pricing file                    (default: the bundled pricing.json)

start:
  --port <n>               Port to listen on                 (default: 4141)
  --host <addr>            Address to bind                   (default: 127.0.0.1)
  --openai-base-url <url>  Where /openai/... is forwarded    (default: https://api.openai.com)
  --anthropic-base-url <url>  Where /anthropic/... is forwarded (default: https://api.anthropic.com)
  --store-bodies           Also store request and response bodies (off by default)
  --quiet                  Do not log each request

report:
  --since <span>       30m, 24h, 7d, 2w, all, or an ISO date    (default: 7d)
  --by <dimension>     feature, user, model or provider         (default: feature)
  --json               Print JSON instead of a table

reprice:
  --since <span>       Only reprice requests newer than this    (default: all)

prune:
  --older-than <span>  Delete requests older than this: 90d, 12w, or an ISO date (required)
  --bodies-only        Only delete stored bodies; keep the requests themselves
  --dry-run            Show what would be deleted without deleting it

  -h, --help           Show this help
  -v, --version        Show the version

Settings can also come from LLMLEDGER_* environment variables; see the README.`;

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const OPTIONS = {
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  db: { type: 'string' },
  config: { type: 'string' },
  pricing: { type: 'string' },
  port: { type: 'string' },
  host: { type: 'string' },
  'openai-base-url': { type: 'string' },
  'anthropic-base-url': { type: 'string' },
  'store-bodies': { type: 'boolean' },
  quiet: { type: 'boolean' },
  since: { type: 'string' },
  by: { type: 'string' },
  json: { type: 'boolean' },
  'older-than': { type: 'string' },
  'bodies-only': { type: 'boolean' },
  'dry-run': { type: 'boolean' },
} as const;

type Flags = ReturnType<typeof parseFlags>['values'];

function parseFlags(argv: string[]) {
  return parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
}

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  return pkg.version;
}

function configFromFlags(flags: Flags): Config {
  const overrides: ConfigOverrides = {
    host: flags.host,
    port: flags.port,
    db: flags.db,
    pricing: flags.pricing,
    openaiBaseUrl: flags['openai-base-url'],
    anthropicBaseUrl: flags['anthropic-base-url'],
    storeBodies: flags['store-bodies'],
    quiet: flags.quiet,
  };
  return loadConfig({ configPath: flags.config, flags: overrides });
}

/** Open an existing ledger for reading; refuse to silently create an empty one. */
function openExisting(config: Config): Store {
  if (config.dbPath !== ':memory:' && !existsSync(config.dbPath)) {
    throw new Error(`No ledger database at ${config.dbPath}. Run "llmledger start" first, or pass --db.`);
  }
  return new Store(config.dbPath);
}

async function start(flags: Flags, io: Io): Promise<number> {
  const config = configFromFlags(flags);
  const app = createApp(config, { log: io.out });
  const port = await app.listen();
  const shownHost = config.host.includes(':') ? `[${config.host}]` : config.host;
  const base = `http://${shownHost}:${port}`;

  io.out(`llmledger ${version()} listening on ${base}`);
  io.out(`  dashboard  ${base}/`);
  io.out(`  openai     ${base}/openai     -> ${config.upstreams.openai}`);
  io.out(`  anthropic  ${base}/anthropic  -> ${config.upstreams.anthropic}`);
  io.out(`  database   ${config.dbPath}`);
  io.out(`  pricing    ${config.pricingPath}`);
  if (config.storeBodies) io.out('  bodies     request and response bodies ARE being stored (--store-bodies)');
  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(config.host);
  if (!loopback && !config.dashboardToken) {
    io.err(
      `warning: listening on ${config.host} without a dashboard token. Anyone who can reach this port can ` +
        'read the ledger. Set LLMLEDGER_DASHBOARD_TOKEN or put llmledger behind your own auth.',
    );
  }

  return new Promise<number>((resolve) => {
    let stopping = false;
    const stop = (): void => {
      if (stopping) return;
      stopping = true;
      io.out('llmledger: shutting down');
      // Give in-flight responses a moment to finish, then cut the rest.
      const force = setTimeout(() => app.server.closeAllConnections(), 5000);
      force.unref();
      app.close().then(
        () => resolve(0),
        (err: unknown) => {
          io.err(`llmledger: error during shutdown: ${(err as Error).message}`);
          resolve(1);
        },
      );
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

function reportRow(key: string, a: Aggregate): string[] {
  return [
    key,
    formatInt(a.requests),
    formatUsd(a.cost_usd) + (a.unpriced_requests > 0 && a.cost_usd !== null ? '*' : ''),
    formatInt(a.input_tokens),
    formatInt(a.cached_tokens),
    formatInt(a.output_tokens),
    formatInt(a.errors),
    formatMs(a.avg_latency_ms),
  ];
}

function report(flags: Flags, io: Io): number {
  const by = flags.by ?? 'feature';
  if (!isDimension(by)) throw new Error(`--by must be one of: ${BREAKDOWN_DIMENSIONS.join(', ')}`);
  const sinceArg = flags.since ?? '7d';
  const since = parseSince(sinceArg);
  const store = openExisting(configFromFlags(flags));
  try {
    const rows = breakdown(store.db, by, since);
    const total = summary(store.db, since);
    if (flags.json) {
      io.out(JSON.stringify({ since, by, rows, total }, null, 2));
      return 0;
    }
    io.out(`llmledger report: ${sinceArg === 'all' ? 'all time' : `since ${sinceArg}`}, by ${by}\n`);
    if (rows.length === 0) {
      io.out('No requests recorded in this period.');
      return 0;
    }
    io.out(
      renderTable(
        [
          { header: by.toUpperCase() },
          { header: 'REQUESTS', align: 'right' },
          { header: 'COST', align: 'right' },
          { header: 'INPUT', align: 'right' },
          { header: 'CACHED', align: 'right' },
          { header: 'OUTPUT', align: 'right' },
          { header: 'ERRORS', align: 'right' },
          { header: 'AVG LATENCY', align: 'right' },
        ],
        rows.map((r) => reportRow(r.key ?? '(none)', r)),
        reportRow('TOTAL', total),
      ),
    );
    if (total.unpriced_requests > 0) {
      io.out(
        `\n* ${formatInt(total.unpriced_requests)} request(s) used a model with no entry in the pricing file; ` +
          'their cost is unknown and not included. Add the model, then run "llmledger reprice".',
      );
    }
    return 0;
  } finally {
    store.close();
  }
}

function repriceCommand(flags: Flags, io: Io): number {
  const config = configFromFlags(flags);
  const pricing = loadPricing(config.pricingPath);
  const store = openExisting(config);
  try {
    const result = reprice(store.db, pricing, parseSince(flags.since ?? 'all'));
    io.out(
      `Repriced using ${config.pricingPath}: ${formatInt(result.examined)} request(s) with usage examined, ` +
        `${formatInt(result.changed)} cost(s) changed, ${formatInt(result.unpriced)} still without a price.`,
    );
    return 0;
  } finally {
    store.close();
  }
}

function pruneCommand(flags: Flags, io: Io): number {
  const olderThan = flags['older-than'];
  if (olderThan === undefined) throw new Error('prune needs --older-than, e.g. --older-than 90d');
  // parseSince reads "all" as the beginning of time, which here would quietly delete nothing.
  if (olderThan.trim().toLowerCase() === 'all') throw new Error('--older-than needs a time span or a date, not "all"');
  const now = Date.now();
  const cutoff = parseSince(olderThan, now);
  if (cutoff > now) throw new Error(`--older-than ${olderThan} is in the future`);

  const bodiesOnly = flags['bodies-only'] ?? false;
  const dryRun = flags['dry-run'] ?? false;
  const store = openExisting(configFromFlags(flags));
  try {
    const result = prune(store.db, cutoff, { bodiesOnly, dryRun });
    const bodies = `${formatInt(result.bodies)} stored body record(s)`;
    io.out(
      `${dryRun ? 'Would delete' : 'Deleted'} ` +
        (bodiesOnly ? bodies : `${formatInt(result.requests)} request(s) and ${bodies}`) +
        ` from before ${new Date(cutoff).toISOString()}.`,
    );
    if (!bodiesOnly && cutoff > startOfUtcMonth(now)) {
      io.err('warning: the cutoff is inside the current month, so month-to-date budget figures will be too low.');
    }
    return 0;
  } finally {
    store.close();
  }
}

/** Run the CLI. Returns the process exit code. */
export async function run(argv: string[], io: Io): Promise<number> {
  let parsed: ReturnType<typeof parseFlags>;
  try {
    parsed = parseFlags(argv);
  } catch (err) {
    io.err(`llmledger: ${(err as Error).message}`);
    io.err('Run "llmledger --help" for usage.');
    return 2;
  }
  const { values: flags, positionals } = parsed;
  if (flags.version) {
    io.out(version());
    return 0;
  }
  const command = positionals[0];
  if (flags.help || command === undefined || command === 'help') {
    io.out(HELP);
    return flags.help || command === 'help' ? 0 : 2;
  }
  if (positionals.length > 1) {
    io.err(`llmledger: unexpected argument "${positionals[1]}"`);
    return 2;
  }
  try {
    switch (command) {
      case 'start':
        return await start(flags, io);
      case 'report':
        return report(flags, io);
      case 'reprice':
        return repriceCommand(flags, io);
      case 'prune':
        return pruneCommand(flags, io);
      default:
        io.err(`llmledger: unknown command "${command}". Run "llmledger --help" for usage.`);
        return 2;
    }
  } catch (err) {
    io.err(`llmledger: ${(err as Error).message}`);
    return 1;
  }
}
