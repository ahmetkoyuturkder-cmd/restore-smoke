import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function createDb(sql) {
  return [process.execPath,'-e',process.env.LEGACY_TEST
    ? `require('node:child_process').execFileSync('sqlite3',[process.env.RESTORE_SMOKE_DB,${JSON.stringify(sql)}])`
    : `new (require('node:sqlite').DatabaseSync)(process.env.RESTORE_SMOKE_DB).exec(${JSON.stringify(sql)})`];
}
const makeDb = createDb('CREATE TABLE x(id)');

test('manifest metrics catch missing children despite unchanged maxima', t => {
  const command = createDb(`CREATE TABLE notes(updated_at INTEGER);
    INSERT INTO notes VALUES(100),(200); CREATE TABLE items(id INTEGER); INSERT INTO items VALUES(1)`);
  const checks = ['COUNT(*) FROM items','MAX(rowid) FROM notes','MAX(updated_at) FROM notes']
    .map((expr,i)=>({name:`metric${i}`,sql:`SELECT ${expr}`,manifestKey:`m${i}`}));
  function check(metrics) {
    const manifest = JSON.stringify({startedAt:1,finishedAt:2,metrics});
    const write = `require('fs').writeFileSync(process.env.RESTORE_SMOKE_DIR+'/backup.json',${JSON.stringify(manifest)})`;
    return run(t,{command:[command[0],'-e',command[2]+';'+write],checks,sqliteChecks:{quickCheck:true}});
  }
  const result = check({m0:3,m1:2,m2:200});
  assert.equal(result.status,1,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).checks.slice(1).map(c=>[c.name,c.status]),[
    ['quick_check','passed'],['backup_manifest','passed'],['metric0','failed'],['metric1','passed'],['metric2','passed']
  ]);
  assert.equal(check({m0:1,m1:2,m2:200}).status,0);
  assert.equal(check({m0:1,m1:2}).status,1);
  assert.equal(check({m0:1,m1:2,m2:'200'}).status,1);
  assert.equal(run(t,{command,sqliteChecks:{quickCheck:'yes'}}).status,2);
});

test('SQLite integrity alone misses orphan rows; check IDs independently', t => {
  const sql = `PRAGMA foreign_keys=OFF; CREATE TABLE p(id INTEGER PRIMARY KEY);
    CREATE TABLE c(id REFERENCES p); INSERT INTO c VALUES(1);
    PRAGMA user_version=7; PRAGMA application_id=42;`;
  const command = createDb(sql);
  const res = run(t,{command,sqliteChecks:{foreignKeys:true,userVersion:7,applicationId:43}});
  assert.equal(res.status,1,res.stderr);
  assert.deepEqual(JSON.parse(res.stdout).checks.slice(1).map(c=>[c.name,c.status,c.value]),[
    ['integrity_check','passed','ok'],['foreign_key_check','failed',1],
    ['user_version','passed',7],['application_id','failed',42]
  ]);
});

function snapshot(t, manifest, backup, ...flags) {
  const script = `require('node:fs').writeFileSync(require('node:path').join(process.env.RESTORE_SMOKE_DIR,'backup.json'),${JSON.stringify(JSON.stringify(manifest))});`;
  return run(t,{command:[...makeDb.slice(0,2),script+makeDb[2]],backup},...flags);
}

test('backup age, heartbeat and marker have independent outcomes', t => {
  const res = snapshot(t,{startedAt:1000,finishedAt:1100,marker:7},
    {maxAgeSeconds:60,heartbeatSql:'SELECT 1050',maxLagSeconds:10,markerSql:'SELECT 6'});
  assert.equal(res.status,1);
  const checks = JSON.parse(res.stdout).checks;
  assert.equal(checks.find(c=>c.name==='backup_age').status,'failed');
  assert.equal(checks.find(c=>c.name==='data_freshness').detail,'captured_during_backup');
  assert.equal(checks.find(c=>c.name==='transaction_marker').status,'failed');
});

test('heartbeat window includes both edges; a missing or invalid manifest fails closed', t => {
  const now = Math.floor(Date.now()/1000);
  const manifest = {startedAt:now-60,finishedAt:now,marker:7};
  for (const offset of [-71,-70,-60,0,1]) {
    const res = snapshot(t,manifest,{maxAgeSeconds:600,heartbeatSql:`SELECT ${now+offset}`,maxLagSeconds:10,markerSql:'SELECT 7'});
    assert.equal(res.status,offset < -70 || offset > 0 ? 1 : 0,res.stdout);
  }
  for (const invalid of [{}, {startedAt:10,finishedAt:9}, {startedAt:now,finishedAt:now+600}]) {
    assert.equal(snapshot(t,invalid,{maxAgeSeconds:60}).status,1);
  }
  assert.equal(run(t,{command:makeDb,backup:{maxAgeSeconds:60}}).status,1);
});

test('JUnit distinguishes a write captured during backup from a failure', t => {
  const dir = mkdtempSync(join(tmpdir(),'manifest-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'report.xml');
  const res = snapshot(t,{startedAt:100,finishedAt:110},{heartbeatSql:'SELECT 110',maxLagSeconds:0},'--junit',file);
  assert.equal(res.status,0,res.stderr);
  assert.match(readFileSync(file,'utf8'),/<system-out>captured_during_backup<\/system-out>/);
});

test('reject ambiguous verification settings before restore', t => {
  for (const options of [{sqliteChecks:{userVersion:1.5}}, {sqliteChecks:{foreignKeys:'yes'}},
    {backup:{maxAgeSeconds:-1}}, {backup:{heartbeatSql:'SELECT 1'}}, {backup:{unknown:1}},
    {sqliteChecks:{foreignKeys:true},checks:[{name:'foreign_key_check',sql:'SELECT 0'}]}]) {
    assert.equal(run(t,{command:makeDb,...options}).status,2);
  }
});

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
    config.command[2] += `;require("fs").writeFileSync(process.env.RESTORE_SMOKE_DIR+"/backup.json",'{"startedAt":100,"finishedAt":110,"marker":1}')`;
    config.backup = {heartbeatSql:'SELECT 105',maxLagSeconds:10,markerSql:'SELECT MAX(id) FROM notes'};
    const good = run(t,config);
    assert.equal(good.status,0,good.stdout);
    assert.equal(JSON.parse(good.stdout).checks.find(c=>c.name==='data_freshness').detail,'captured_during_backup');
    config.command[2] = `require("fs").writeFileSync(process.env.RESTORE_SMOKE_DB,"INVALID SQL;")`;
    const bad = run(t,config);
    assert.equal(bad.status,1);
    assert.match(JSON.parse(bad.stdout).error,/SQL import failed/);
  });
}
