#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { abortActiveRuns, runRestoreSmoke, toJunit, validateConfig } from './run.js';

const bin = process.argv[1].endsWith('restore-smoke-legacy') ? 'restore-smoke-legacy' : 'restore-smoke';
const usage = `Usage: ${bin} --config <file> [--junit <file>] [--verbose] [--debug]

Runs a trusted restore command from the config directory, then checks the
restored SQLite, PostgreSQL or MySQL database. Prints JSON and exits 0 (pass), 1 (failed)
or 2 (invalid arguments/config).

Environment passed to the restore command:
  RESTORE_SMOKE_DIR  temporary working directory
  RESTORE_SMOKE_DB   absolute path for the SQLite file or plain SQL dump

--verbose  Print check results on stderr
--debug    Also classify common command failures without printing raw logs
`;

let values;
try {
  ({ values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      config: { type: 'string' },
      junit: { type: 'string' },
      verbose: { type: 'boolean' },
      debug: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
  }));
} catch (error) {
  console.error(`restore-smoke: ${error.message}`);
  process.exit(2);
}

if (values.help) {
  process.stdout.write(usage);
  process.exit(0);
}
if (!values.config) {
  console.error('restore-smoke: --config <file> is required');
  process.exit(2);
}

const configPath = resolve(values.config);
let config;
try {
  config = validateConfig(JSON.parse(readFileSync(configPath, 'utf8')));
} catch (error) {
  console.error(`restore-smoke: ${error.message}`);
  process.exit(2);
}

for (const [signal, code] of [['SIGINT', 130], ['SIGHUP', 129], ['SIGTERM', 143]]) {
  process.once(signal, () => {
    abortActiveRuns();
    process.exit(code);
  });
}

const report = await runRestoreSmoke(config, { baseDir: dirname(configPath), debug: values.debug });
if (values.verbose || values.debug) {
  for (const check of report.checks) {
    console.error(`${JSON.stringify(check.name)} ${check.status} (${check.durationMs}ms)`);
    if (values.debug && check.hint) console.error(`restore: ${check.hint}`);
  }
}
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

if (values.junit) {
  try {
    writeFileSync(resolve(values.junit), toJunit(report));
  } catch (error) {
    console.error(`restore-smoke: could not write JUnit report: ${error.message}`);
    process.exitCode = 2;
  }
}
if (process.exitCode !== 2) process.exitCode = report.status === 'passed' ? 0 : 1;
