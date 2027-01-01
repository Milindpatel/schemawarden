#!/usr/bin/env node
import { runCli } from './cli/run.js';

const code = await runCli(process.argv.slice(2), {
  fetch: globalThis.fetch,
  out: (l) => console.log(l),
  err: (l) => console.error(l),
  env: process.env,
});
process.exit(code);
