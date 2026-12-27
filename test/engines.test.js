import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL(process.env.LEGACY_TEST ? '../dist/legacy/src/cli.js' : '../src/cli.js', import.meta.url));
function run(t, config, ...flags) {
  const dir = mkdtempSync(join(tmpdir(), 'drill-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify({database:'backup', ...config}));
  return spawnSync(process.execPath, [cli, '--config', file, ...flags], {encoding:'utf8', timeout:120000});
}

test('diagnostics classify failures without exposing stderr or argv', t => {
  const config = {command:[process.execPath,'-e',`console.error('permission denied token=PRIVATE');process.exit(2)`]};
  const res = run(t,config,'--debug');
  assert.equal(res.status,1,res.stderr);
  assert.match(res.stderr,/permission denied/i);
  assert.doesNotMatch(res.stderr+res.stdout,/PRIVATE/);
  assert.equal(JSON.parse(res.stdout).status,'failed');
  assert.match(run(t,config,'--verbose').stderr,/restore.*failed/);
});

test('rejects unknown engine', t => {
  assert.equal(run(t,{engine:'oops',command:['false']}).status,2);
});

const makeDb = [process.execPath,'-e',process.env.LEGACY_TEST
  ? `require('node:child_process').execFileSync('sqlite3',[process.env.RESTORE_SMOKE_DB,'CREATE TABLE x(id)'])`
  : `new (require('node:sqlite').DatabaseSync)(process.env.RESTORE_SMOKE_DB).exec('CREATE TABLE x(id)')`];

test('reject unsafe paths and invalid query timeouts before restore', t => {
  for (const settings of [{database:'C:outside'}, {database:'file:stream'}, {queryTimeoutMs:0}, {queryTimeoutMs:1.2}]) {
    assert.equal(run(t,{command:makeDb,...settings}).status,2);
  }
});

test('interrupt a long SQLite check and keep running the next check', t => {
  const sql = 'SELECT sum(i) FROM (WITH RECURSIVE nums(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM nums WHERE i<50000000) SELECT i FROM nums)';
  const res = run(t,{command:makeDb, queryTimeoutMs:750,
    checks:[{name:'slow',sql},{name:'next',sql:'SELECT 1'}]});
  const checks = JSON.parse(res.stdout).checks;
  assert.equal(res.status,1);
  assert.match(checks[2].message,/timeout/i);
  assert.equal(checks[3].status,'passed');
});

test('reject a hard-linked SQLite journal before opening the database', t => {
  const res = run(t, {command:[process.execPath,'-e',`
    const fs = require('node:fs');
    const db = process.env.RESTORE_SMOKE_DB;
    fs.writeFileSync(db,'test');
    fs.writeFileSync(db+'.other','test');
    fs.linkSync(db+'.other',db+'-journal');
  `]});
  assert.equal(res.status,1);
  assert.match(JSON.parse(res.stdout).checks[1].message,/unsafe SQLite sidecar/);
});

test('SQLite scalar checks reject multiple rows', t => {
  const res = run(t,{command:makeDb,
    checks:[{name:'ok',sql:'SELECT 1',min:1},{name:'multi',sql:'SELECT 1 UNION ALL SELECT 2'}]});
  assert.equal(res.status,1,res.stderr);
  assert.deepEqual(JSON.parse(res.stdout).checks.map(x=>x.status),['passed','passed','passed','failed']);
});

if (process.env.DOCKER_TESTS) for (const engine of ['postgres','mysql']) {
  test(`${engine}: import SQL, verify, reject bad counts and writes`, t => {
    const sql = 'CREATE TABLE notes(id INTEGER); INSERT INTO notes VALUES (1);';
    const config = {engine,command:[process.execPath,'-e',`require("fs").writeFileSync(process.env.RESTORE_SMOKE_DB,${JSON.stringify(sql)})`],
      checks:[{name:'rows',sql:'SELECT COUNT(*) FROM notes',min:1},{name:'missing',sql:'SELECT COUNT(*) FROM notes',min:2},{name:'write',sql:'DELETE FROM notes'}]};
    config.queryTimeoutMs = 1500;
    config.checks.push({name:'slow', sql: engine === 'postgres' ? 'SELECT 1 FROM pg_sleep(5)' : 'SELECT SLEEP(5)'});
    const res = run(t,config);
    assert.equal(res.status,1,res.stderr);
    assert.deepEqual(JSON.parse(res.stdout).checks.map(x=>x.status),['passed','passed','passed','failed','failed','failed'],res.stdout);
    assert.match(JSON.parse(res.stdout).checks.at(-1).message,/timeout/i);
    config.checks = config.checks.slice(0,1);
    const good = run(t,config);
    assert.equal(good.status,0,good.stdout);
    config.command[2] = `require("fs").writeFileSync(process.env.RESTORE_SMOKE_DB,"INVALID SQL;")`;
    const bad = run(t,config);
    assert.equal(bad.status,1);
    assert.match(JSON.parse(bad.stdout).error,/SQL import failed/);
  });
}
