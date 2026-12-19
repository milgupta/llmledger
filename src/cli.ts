#!/usr/bin/env node
// node:sqlite is stable enough to use but still prints an ExperimentalWarning on
// Node 22. Filter that one warning out before anything imports it; every other
// warning is passed through untouched.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const message = typeof warning === 'string' ? warning : warning.message;
  if (message.includes('SQLite is an experimental feature')) return;
  (emitWarning as (...args: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

const { run } = await import('./commands.ts');
process.exitCode = await run(process.argv.slice(2), {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
});
