#!/usr/bin/env node
// node:sqlite is stable enough for local use but still emits an experimental
// warning on every start; silence just that one so the CLI output stays clean.
const _emit = process.emit;
process.emit = function (name, data, ...rest) {
  if (name === 'warning' && data?.name === 'ExperimentalWarning' && /SQLite/i.test(data.message ?? '')) return false;
  return _emit.call(process, name, data, ...rest);
};

await import('../src/names.js');   // first: it reads the settings given under the new name
// The board's hook runs beside every tool a session uses, so it loads none of the rest.
if (process.argv[2] === 'board') await (await import('../src/board-client.js')).runBoard(process.argv.slice(3));
else if (['link', 'unlink'].includes(process.argv[2])) await (await import('../src/link-client.js')).runLink(process.argv[2], process.argv.slice(3));
else {
  const { runCli } = await import('../src/cli.js');
  await runCli(process.argv.slice(2));
}
