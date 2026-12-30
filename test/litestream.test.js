import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runRestoreSmoke } from '../src/run.js';

function findLitestream() {
  for (const candidate of [process.env.LITESTREAM_BIN, 'litestream'].filter(Boolean)) {
    const probe = spawnSync(candidate, ['version'], { encoding: 'utf8' });
    if (probe.status === 0) return candidate;
  }
  return null;
}

const litestream = findLitestream();

test(
  'restores a real Litestream backup end to end',
  { skip: !litestream && 'litestream binary not found (set LITESTREAM_BIN or install litestream)' },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'restore-smoke-litestream-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const live = join(dir, 'app.sqlite');
    const db = new DatabaseSync(live);
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO notes (body) VALUES (?)');
    for (let i = 1; i <= 5; i++) insert.run(`note ${i}`);
    db.close();

    const replicaUrl = `file://${join(dir, 'replica')}`;
    const replicate = spawnSync(litestream, ['replicate', '-once', live, replicaUrl], {
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(replicate.status, 0, replicate.stderr || replicate.stdout);
    assert.ok(existsSync(join(dir, 'replica', 'ltx')), 'litestream did not write a file replica');

    const restoreScript = join(dir, 'restore.sh');
    writeFileSync(restoreScript, '#!/bin/sh\nexec "$1" restore -o "$RESTORE_SMOKE_DB" "$2"\n', { mode: 0o755 });

    const report = await runRestoreSmoke({
      command: ['sh', restoreScript, litestream, replicaUrl],
      database: 'data/app.sqlite',
      timeoutMs: 30000,
      checks: [
        { name: 'row_count', sql: 'SELECT COUNT(*) FROM notes', min: 5, max: 5 },
        { name: 'latest_id', sql: 'SELECT MAX(id) FROM notes', min: 5 },
      ],
    }, { baseDir: dir });

    assert.equal(report.status, 'passed', JSON.stringify(report, null, 2));
    assert.deepEqual(report.checks.map((check) => [check.name, check.status]), [
      ['restore', 'passed'],
      ['integrity_check', 'passed'],
      ['row_count', 'passed'],
      ['latest_id', 'passed'],
    ]);

    const timestamp = new Date().toISOString();
    // Keep the next transaction outside the timestamp's millisecond.
    await new Promise(resolve => setTimeout(resolve, 20));
    const next = new DatabaseSync(live);
    next.exec("INSERT INTO notes(body) VALUES ('later')");
    next.close();
    const second = spawnSync(litestream, ['replicate','-once',live,replicaUrl], {timeout:30000,encoding:'utf8'});
    assert.equal(second.status,0,second.stderr);
    for (const [flags,count] of [[['-timestamp',timestamp],5],[[],6]]) {
      const restored = await runRestoreSmoke({
        command:['sh','-c','url=$1; shift; exec "$@" -o "$RESTORE_SMOKE_DB" "$url"',
          'restore',replicaUrl,litestream,'restore',...flags],
        database:'app.sqlite', checks:[{name:'notes',sql:'SELECT COUNT(*) FROM notes',min:count,max:count}]
      },{baseDir:dir});
      assert.equal(restored.status,'passed',JSON.stringify(restored));
    }
  },
);
