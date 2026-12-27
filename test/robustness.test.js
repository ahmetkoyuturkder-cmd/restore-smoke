import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runRestoreSmoke, toJunit, validateConfig } from '../src/run.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'restore-smoke-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeBackup(file, notes = ['first']) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO notes (body) VALUES (?)');
  for (const note of notes) insert.run(note);
  db.close();
}

function spawnTreeHelper(dir, pidFile) {
  const helper = join(dir, 'spawn-child.mjs');
  writeFileSync(helper, `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));
    setInterval(() => {}, 1000);
  `);
  return helper;
}

async function waitFor(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await delay(25);
  }
  return false;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

test('timeout kills processes spawned by the restore helper', { skip: process.platform === 'win32' }, async (t) => {
  const dir = tempDir(t);
  const tempRoot = tempDir(t);
  const pidFile = join(dir, 'grandchild.pid');
  const helper = spawnTreeHelper(dir, pidFile);

  const report = await runRestoreSmoke({
    command: [process.execPath, helper],
    database: 'data/app.sqlite',
    timeoutMs: 1500,
    checks: [],
  }, { baseDir: dir, tempRoot });

  assert.equal(report.status, 'failed');
  assert.equal(report.checks[0].timedOut, true);
  assert.ok(existsSync(pidFile), 'helper did not spawn its child in time');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(await waitFor(() => !alive(pid), 3000), `grandchild process ${pid} survived the timeout`);
});

test('SIGTERM cleans up the temporary directory and restore processes', { skip: process.platform === 'win32' }, async (t) => {
  const dir = tempDir(t);
  const tempRoot = tempDir(t);
  const pidFile = join(dir, 'grandchild.pid');
  const helper = spawnTreeHelper(dir, pidFile);
  const configPath = join(dir, 'restore-smoke.json');
  writeFileSync(configPath, JSON.stringify({
    command: [process.execPath, helper],
    database: 'data/app.sqlite',
    timeoutMs: 60000,
    checks: [],
  }));

  const child = spawn(process.execPath, [cli, '--config', configPath], {
    env: { ...process.env, TMPDIR: tempRoot },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  const exited = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));

  assert.ok(
    await waitFor(() => existsSync(pidFile) && readdirSync(tempRoot).length > 0),
    'restore helper did not start',
  );
  const pid = Number(readFileSync(pidFile, 'utf8'));
  child.kill('SIGTERM');
  const { code } = await exited;

  assert.equal(code, 143);
  assert.equal(stdout, '');
  assert.deepEqual(readdirSync(tempRoot), []);
  assert.ok(await waitFor(() => !alive(pid), 3000), `grandchild process ${pid} survived SIGTERM`);
});

test('reads a WAL-mode backup restored with its -wal sidecar', async (t) => {
  const dir = tempDir(t);
  const backupDir = join(dir, 'backup');
  mkdirSync(backupDir);
  const live = join(dir, 'live.sqlite');
  const writer = new DatabaseSync(live);
  writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  writer.prepare('INSERT INTO notes (body) VALUES (?)').run('in main db');
  const keeper = new DatabaseSync(live);
  writer.prepare('INSERT INTO notes (body) VALUES (?)').run('only in wal');
  copyFileSync(live, join(backupDir, 'app.sqlite'));
  copyFileSync(`${live}-wal`, join(backupDir, 'app.sqlite-wal'));
  writer.close();
  keeper.close();
  assert.ok(statSync(join(backupDir, 'app.sqlite-wal')).size > 0);

  const helper = join(dir, 'wal-helper.mjs');
  writeFileSync(helper, `
    import { copyFileSync } from 'node:fs';
    for (const suffix of ['', '-wal']) copyFileSync(process.argv[2] + suffix, process.env.RESTORE_SMOKE_DB + suffix);
  `);
  const report = await runRestoreSmoke({
    command: [process.execPath, helper, join(backupDir, 'app.sqlite')],
    database: 'data/app.sqlite',
    checks: [{ name: 'rows', sql: 'SELECT COUNT(*) FROM notes', min: 2, max: 2 }],
  }, { baseDir: dir });

  assert.equal(report.status, 'passed', JSON.stringify(report));
  assert.equal(report.checks.find((check) => check.name === 'rows').value, 2);
});

test('fails when the restore command succeeds without producing the database', async (t) => {
  const dir = tempDir(t);
  const report = await runRestoreSmoke({
    command: [process.execPath, '-e', 'process.exit(0)'],
    database: 'data/app.sqlite',
    checks: [{ name: 'rows', sql: 'SELECT COUNT(*) FROM notes' }],
  }, { baseDir: dir });

  assert.equal(report.status, 'failed');
  assert.deepEqual(report.checks.map((check) => check.name), ['restore', 'integrity_check']);
  assert.match(report.checks[1].message, /not created/);
});

test('fails when the restored database is a symlink outside the temporary directory', async (t) => {
  const dir = tempDir(t);
  const external = join(dir, 'external.sqlite');
  makeBackup(external, ['a']);
  const helper = join(dir, 'symlink-helper.mjs');
  writeFileSync(helper, `
    import { symlinkSync } from 'node:fs';
    symlinkSync(process.argv[2], process.env.RESTORE_SMOKE_DB);
  `);
  const report = await runRestoreSmoke({
    command: [process.execPath, helper, external],
    database: 'data/app.sqlite',
    checks: [{ name: 'rows', sql: 'SELECT COUNT(*) FROM notes' }],
  }, { baseDir: dir });

  assert.equal(report.status, 'failed');
  assert.equal(report.checks[0].status, 'passed');
  assert.match(report.checks[1].message, /outside the temporary directory/);
  assert.equal(report.checks.length, 2);
});

test('SQL checks must return one finite number within bounds', async (t) => {
  const dir = tempDir(t);
  const backup = join(dir, 'backup.sqlite');
  makeBackup(backup, ['one', 'two']);
  const helper = join(dir, 'copy-helper.mjs');
  writeFileSync(helper, `
    import { copyFileSync } from 'node:fs';
    copyFileSync(process.argv[2], process.env.RESTORE_SMOKE_DB);
  `);
  const report = await runRestoreSmoke({
    command: [process.execPath, helper, backup],
    database: 'data/app.sqlite',
    checks: [
      { name: 'text', sql: 'SELECT body FROM notes LIMIT 1' },
      { name: 'two_columns', sql: 'SELECT id, body FROM notes LIMIT 1' },
      { name: 'no_rows', sql: 'SELECT id FROM notes WHERE 0' },
      { name: 'too_many', sql: 'SELECT COUNT(*) FROM notes', max: 1 },
      { name: 'ok', sql: 'SELECT COUNT(*) FROM notes', min: 2, max: 2 },
    ],
  }, { baseDir: dir });

  assert.equal(report.status, 'failed');
  const byName = Object.fromEntries(report.checks.map((check) => [check.name, check]));
  assert.match(byName.text.message, /single finite number/);
  assert.match(byName.two_columns.message, /exactly one column/);
  assert.match(byName.no_rows.message, /no rows/);
  assert.match(byName.too_many.message, /above the expected maximum 1/);
  assert.equal(byName.too_many.value, 2);
  assert.equal(byName.ok.status, 'passed');
});

test('rejects invalid configs before running anything', () => {
  const valid = { command: ['true'], database: 'data/app.sqlite' };
  const cases = [
    [null, /object/],
    [[], /object/],
    [{}, /command/],
    [{ ...valid, command: [] }, /command/],
    [{ ...valid, command: 'true' }, /command/],
    [{ ...valid, command: [''] }, /command/],
    [{ ...valid, command: ['echo', 1] }, /command/],
    [{ ...valid, database: undefined }, /database/],
    [{ ...valid, database: '/tmp/app.sqlite' }, /relative/],
    [{ ...valid, database: '../app.sqlite' }, /relative/],
    [{ ...valid, database: 'data/../../app.sqlite' }, /relative/],
    [{ ...valid, database: '..\\app.sqlite' }, /relative/],
    [{ ...valid, database: '.' }, /relative/],
    [{ ...valid, database: 'C:\\app.sqlite' }, /relative/],
    [{ ...valid, timeoutMs: 0 }, /timeoutMs/],
    [{ ...valid, timeoutMs: 1.5 }, /timeoutMs/],
    [{ ...valid, timeoutMs: '100' }, /timeoutMs/],
    [{ ...valid, checks: 'x' }, /checks/],
    [{ ...valid, checks: [null] }, /checks\[0\]/],
    [{ ...valid, checks: [{ name: 'restore', sql: 'SELECT 1' }] }, /name/],
    [{ ...valid, checks: [{ name: 'a', sql: 'SELECT 1' }, { name: 'a', sql: 'SELECT 2' }] }, /name/],
    [{ ...valid, checks: [{ name: 'a', sql: '  ' }] }, /sql/],
    [{ ...valid, checks: [{ name: 'a', sql: 'SELECT 1', min: Number.NaN }] }, /min/],
    [{ ...valid, checks: [{ name: 'a', sql: 'SELECT 1', max: Infinity }] }, /max/],
    [{ ...valid, checks: [{ name: 'a', sql: 'SELECT 1', min: 5, max: 1 }] }, /exceed/],
  ];
  for (const [input, pattern] of cases) {
    assert.throws(() => validateConfig(input), pattern, `expected rejection for ${JSON.stringify(input)}`);
  }
  assert.deepEqual(validateConfig(valid).checks, []);
});

test('JUnit output escapes XML special characters', () => {
  const report = {
    status: 'failed',
    durationMs: 12,
    checks: [
      { name: 'ok', status: 'passed', durationMs: 1 },
      { name: 'bad<&>', status: 'failed', durationMs: 1, message: `value < 2 & "quoted" 'single'` },
    ],
  };
  const xml = toJunit(report);
  assert.match(xml, /tests="2" failures="1" errors="0"/);
  assert.match(xml, /name="bad&lt;&amp;&gt;"/);
  assert.match(xml, /message="value &lt; 2 &amp; &quot;quoted&quot; &apos;single&apos;"/);
  assert.doesNotMatch(xml, /<&>/);
});

test('CLI handles help, missing config and unknown flags', () => {
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: restore-smoke/);

  const missing = spawnSync(process.execPath, [cli], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--config/);
  assert.equal(missing.stdout, '');

  const unknown = spawnSync(process.execPath, [cli, '--config', 'x.json', '--bogus'], { encoding: 'utf8' });
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stdout, '');
});

test('CLI exits 2 on an invalid config file', (t) => {
  const dir = tempDir(t);
  const configPath = join(dir, 'bad.json');
  writeFileSync(configPath, JSON.stringify({ command: 'not-an-array', database: 'a.sqlite' }));
  const res = spawnSync(process.execPath, [cli, '--config', configPath], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /command/);
  assert.equal(res.stdout, '');
});
