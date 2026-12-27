import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
let runRestoreSmoke;
try {
  ({ runRestoreSmoke } = await import('../src/run.js'));
} catch {
  // The first TDD run intentionally has no implementation yet.
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'restore-smoke-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeBackup(file, notes) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO notes (body) VALUES (?)');
  for (const note of notes) insert.run(note);
  db.close();
}

function makeRestoreHelper(dir) {
  const helper = join(dir, 'restore-helper.mjs');
  writeFileSync(helper, `
    import { copyFileSync, mkdirSync } from 'node:fs';
    import { dirname } from 'node:path';
    const [backup] = process.argv.slice(2);
    mkdirSync(dirname(process.env.RESTORE_SMOKE_DB), { recursive: true });
    copyFileSync(backup, process.env.RESTORE_SMOKE_DB);
  `);
  return helper;
}

function setup(t, notes = ['first note', 'second note']) {
  const dir = tempDir(t);
  const backup = join(dir, 'backup.sqlite');
  makeBackup(backup, notes);
  const helper = makeRestoreHelper(dir);
  const config = {
    command: [process.execPath, helper, backup],
    database: 'data/app.sqlite',
    timeoutMs: 5000,
    checks: [{ name: 'notes', sql: 'SELECT COUNT(*) FROM notes', min: 2 }],
  };
  const configPath = join(dir, 'restore-smoke.json');
  writeFileSync(configPath, JSON.stringify(config));
  return { dir, backup, config, configPath };
}

function runCli(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
}

test('passes a real restore, integrity check and numeric SQL check', (t) => {
  const { configPath } = setup(t);
  const res = runCli(['--config', configPath]);

  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.status, 'passed');
  assert.deepEqual(report.checks.map((c) => [c.name, c.status]), [
    ['restore', 'passed'],
    ['integrity_check', 'passed'],
    ['notes', 'passed'],
  ]);
  assert.equal(report.checks[2].value, 2);
});

test('fails a bound and writes the failure to JUnit', (t) => {
  const { dir, configPath, config } = setup(t, ['only one']);
  config.checks[0].min = 2;
  writeFileSync(configPath, JSON.stringify(config));
  const junit = join(dir, 'report.xml');

  const res = runCli(['--config', configPath, '--junit', junit]);

  assert.equal(res.status, 1);
  const report = JSON.parse(res.stdout);
  assert.equal(report.status, 'failed');
  const notes = report.checks.find((c) => c.name === 'notes');
  assert.equal(notes.status, 'failed');
  assert.match(notes.message, /at least 2/);
  const xml = readFileSync(junit, 'utf8');
  assert.match(xml, /<testsuite[^>]*tests="3"[^>]*failures="1"/);
  assert.match(xml, /<failure message=".*at least 2/);
});

test('reports a failed restore command with its exit code', (t) => {
  const { dir, configPath, config } = setup(t);
  config.command = [process.execPath, '-e', 'process.exit(7)'];
  writeFileSync(configPath, JSON.stringify(config));

  const res = runCli(['--config', configPath]);

  assert.equal(res.status, 1);
  const report = JSON.parse(res.stdout);
  assert.equal(report.status, 'failed');
  assert.equal(report.checks.length, 1);
  assert.equal(report.checks[0].name, 'restore');
  assert.equal(report.checks[0].exitCode, 7);
});

test('stops a hanging restore at the timeout', (t) => {
  const { configPath, config } = setup(t);
  config.command = [process.execPath, '-e', 'setTimeout(() => {}, 10000)'];
  config.timeoutMs = 150;
  writeFileSync(configPath, JSON.stringify(config));

  const started = Date.now();
  const res = runCli(['--config', configPath]);
  const elapsed = Date.now() - started;

  assert.equal(res.status, 1);
  const report = JSON.parse(res.stdout);
  assert.equal(report.checks[0].name, 'restore');
  assert.equal(report.checks[0].timedOut, true);
  assert.ok(elapsed < 3000, `timeout took ${elapsed}ms`);
});

test('refuses a database path outside the temporary directory', (t) => {
  const { configPath, config } = setup(t);
  config.database = '../outside.sqlite';
  writeFileSync(configPath, JSON.stringify(config));

  const res = runCli(['--config', configPath]);

  assert.equal(res.status, 2);
  assert.match(res.stderr, /database.*inside/i);
  assert.equal(res.stdout, '');
});

test('a write query cannot mutate the restored database', (t) => {
  const { configPath, config } = setup(t);
  config.checks = [{ name: 'delete_attempt', sql: 'DELETE FROM notes' }];
  writeFileSync(configPath, JSON.stringify(config));

  const res = runCli(['--config', configPath]);

  assert.equal(res.status, 1);
  const report = JSON.parse(res.stdout);
  const check = report.checks.find((c) => c.name === 'delete_attempt');
  assert.equal(check.status, 'failed');
  assert.match(check.message, /readonly|read-only/i);
});

test('fails on a corrupted SQLite file', (t) => {
  const { backup, configPath } = setup(t, Array.from({ length: 40 }, (_, i) => `note ${i} `.repeat(60)));
  const bytes = readFileSync(backup);
  assert.ok(bytes.length > 8192, 'fixture should span several pages');
  bytes.fill(0xff, 4096, 8192);
  writeFileSync(backup, bytes);

  const res = runCli(['--config', configPath]);

  assert.equal(res.status, 1, res.stderr);
  const report = JSON.parse(res.stdout);
  const failed = report.checks.some((c) =>
    ['integrity_check', 'database_open'].includes(c.name) && c.status === 'failed');
  assert.ok(failed, JSON.stringify(report.checks));
});

test('removes its temporary directory after success and failure', async (t) => {
  const { backup, config, dir } = setup(t);
  const tempRoot = tempDir(t);

  assert.equal(typeof runRestoreSmoke, 'function', 'runRestoreSmoke export is missing');
  const ok = await runRestoreSmoke(config, { baseDir: dir, tempRoot });
  assert.equal(ok.status, 'passed');
  assert.deepEqual(readdirSync(tempRoot), []);

  const failed = await runRestoreSmoke(
    { ...config, command: [process.execPath, '-e', 'process.exit(1)'] },
    { baseDir: dir, tempRoot },
  );
  assert.equal(failed.status, 'failed');
  assert.deepEqual(readdirSync(tempRoot), []);
  assert.ok(existsSync(backup), 'the source backup must not be removed');
});
