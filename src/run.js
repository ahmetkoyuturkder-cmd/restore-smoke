import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { openSqlite, withServer } from './engines.js';

const RESERVED_NAMES = new Set(['restore', 'integrity_check', 'database_open', 'run']);
const activeRuns = new Set();

function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    // The child is spawned detached, so it leads its own process group and this kills its descendants too.
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // The process is already gone.
    }
  }
}

export function abortActiveRuns() {
  for (const entry of activeRuns) {
    try {
      entry.kill?.();
    } catch {
      // Best effort while shutting down.
    }
    if (entry.workdir) {
      try {
        rmSync(entry.workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Best effort while shutting down.
      }
    }
  }
  activeRuns.clear();
}

function elapsed(started) {
  return Math.round((performance.now() - started) * 100) / 100;
}

function messageOf(error) {
  return String(error instanceof Error ? error.message : error).slice(0, 1000);
}

export function validateConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('config must be a JSON object');
  }

  const { engine = 'sqlite', command, database, timeoutMs = 30_000, checks = [] } = input;
  if (!['sqlite', 'postgres', 'mysql'].includes(engine)) throw new Error('unknown engine');
  if (engine !== 'sqlite' && !checks?.length) throw new Error('SQL dumps require application checks');

  if (!Array.isArray(command) || command.length === 0 ||
      command.some((arg) => typeof arg !== 'string' || arg.length === 0)) {
    throw new Error('config.command must be a non-empty array of strings');
  }

  if (typeof database !== 'string' || database.length === 0 ||
      database.includes('\0') || isAbsolute(database) || /^[A-Za-z]:[\\/]/.test(database)) {
    throw new Error('config.database must be a relative path inside the temporary directory');
  }
  const normalized = database.replaceAll('\\', '/');
  const rel = relative('/restore-smoke-root', resolve('/restore-smoke-root', normalized));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('config.database must be a relative path inside the temporary directory');
  }

  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    throw new Error('config.timeoutMs must be a positive integer');
  }

  if (!Array.isArray(checks)) throw new Error('config.checks must be an array');
  const seen = new Set();
  const normalizedChecks = checks.map((check, index) => {
    if (!check || typeof check !== 'object' || Array.isArray(check)) {
      throw new Error(`config.checks[${index}] must be an object`);
    }
    const { name, sql, min, max } = check;
    if (typeof name !== 'string' || name.trim().length === 0 || RESERVED_NAMES.has(name) || seen.has(name)) {
      throw new Error(`config.checks[${index}].name must be unique, non-reserved and non-empty`);
    }
    seen.add(name);
    if (typeof sql !== 'string' || sql.trim().length === 0 || sql.includes('\0')) {
      throw new Error(`config.checks[${index}].sql must be non-empty`);
    }
    for (const [key, value] of [['min', min], ['max', max]]) {
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
        throw new Error(`config.checks[${index}].${key} must be a finite number`);
      }
    }
    if (min !== undefined && max !== undefined && min > max) {
      throw new Error(`config.checks[${index}].min must not exceed max`);
    }
    return { name, sql, ...(min !== undefined && { min }), ...(max !== undefined && { max }) };
  });

  return { engine, command: [...command], database, timeoutMs, checks: normalizedChecks };
}

function runRestoreCommand(command, { cwd, env, timeoutMs, entry, debug }) {
  return new Promise((resolvePromise) => {
    const started = performance.now();
    let timedOut = false;
    let settled = false;
    const child = spawn(command[0], command.slice(1), {
      cwd,
      env,
      stdio: debug ? ['ignore','ignore','pipe'] : 'ignore',
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    let diagnostic = '';
    child.stderr?.on('data', chunk => {
      diagnostic = (diagnostic + chunk.toString()).slice(-8192);
    });
    entry.kill = () => killTree(child);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      entry.kill = null;
      resolvePromise({ durationMs: elapsed(started), timedOut, exitCode: null, signal: null, ...result });
    };
    child.once('error', (error) => finish({ message: `restore command could not start (${error.code})` }));
    child.once('exit', () => child.stderr?.destroy());
    child.once('close', (exitCode, signal) => {
      const hint = ['permission denied','no such file','access denied','connection refused','not found','no space left','authentication failed','timed out']
        .find(reason => diagnostic.toLowerCase().includes(reason));
      finish({ exitCode, signal, hint });
    });
  });
}

function failedCheck(name, started, message) {
  return { name, status: 'failed', durationMs: elapsed(started), message };
}

function checkIntegrity(db) {
  const started = performance.now();
  try {
    const rows = db.prepare('PRAGMA integrity_check').all();
    const values = rows.map((row) => Object.values(row)[0]);
    if (values.length === 1 && values[0] === 'ok') {
      return { name: 'integrity_check', status: 'passed', durationMs: elapsed(started), value: 'ok' };
    }
    return failedCheck('integrity_check', started, `integrity_check returned: ${values.slice(0, 5).join('; ')}`);
  } catch (error) {
    return failedCheck('integrity_check', started, messageOf(error));
  }
}

function runSqlCheck(query, check) {
  const started = performance.now();
  try {
    const sql = check.sql.trim().replace(/;$/, '');
    if (!/^select\b/i.test(sql) || /;|\\/.test(sql)) throw new Error('expected one read-only SELECT');
    const rows = query(`SELECT * FROM (${sql}\n) AS smoke_result LIMIT 2`);
    if (rows.length > 1) throw new Error('query must return exactly one row');
    const row = rows[0];
    if (!row) return failedCheck(check.name, started, 'query returned no rows');
    const values = Object.values(row);
    if (values.length !== 1) return failedCheck(check.name, started, 'query must return exactly one column');
    const value = values[0];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return failedCheck(check.name, started, 'query must return a single finite number');
    }
    const result = { name: check.name, status: 'passed', durationMs: elapsed(started), value };
    if (check.min !== undefined) result.min = check.min;
    if (check.max !== undefined) result.max = check.max;
    if (check.min !== undefined && value < check.min) {
      return { ...result, status: 'failed', message: `value ${value} is below the expected minimum (at least ${check.min})` };
    }
    if (check.max !== undefined && value > check.max) {
      return { ...result, status: 'failed', message: `value ${value} is above the expected maximum ${check.max}` };
    }
    return result;
  } catch (error) {
    return failedCheck(check.name, started, messageOf(error));
  }
}

function checkRestoredDatabase(report, config, workdir, dbPath) {
  const integrityStarted = performance.now();
  let realWorkdir;
  let realDb;
  try {
    realWorkdir = realpathSync(workdir);
    realDb = realpathSync(dbPath);
  } catch {
    report.checks.push(failedCheck('integrity_check', integrityStarted, 'restored database was not created at config.database'));
    return;
  }
  if (!(realDb === realWorkdir || realDb.startsWith(realWorkdir + sep)) || !statSync(realDb).isFile()) {
    report.checks.push(failedCheck('integrity_check', integrityStarted, 'restored database resolves outside the temporary directory'));
    return;
  }

  const openStarted = performance.now();
  if (!statSync(realDb).size) {
    report.checks.push(failedCheck('database_open', openStarted, 'empty restore file'));
    return;
  }
  if (config.engine !== 'sqlite') {
    withServer(config.engine, realDb, config.timeoutMs, query => {
      report.checks.push({name:'database_open',status:'passed',durationMs:elapsed(openStarted)});
      for (const check of config.checks) report.checks.push(runSqlCheck(query,check));
    });
    return;
  }
  let db;
  try {
    db = openSqlite(realDb);
  } catch (error) {
    report.checks.push(failedCheck('database_open', openStarted, messageOf(error)));
    return;
  }

  try {
    report.checks.push(checkIntegrity(db));
    if (report.checks.at(-1).status === 'passed') {
      for (const check of config.checks) report.checks.push(runSqlCheck(sql => db.prepare(sql).all(), check));
    }
  } finally {
    try {
      db.close();
    } catch {
      // A failed close must not hide the check results.
    }
  }
}

export async function runRestoreSmoke(inputConfig, { baseDir = process.cwd(), tempRoot = tmpdir(), debug = false } = {}) {
  const config = validateConfig(inputConfig);
  const started = performance.now();
  const report = { status: 'failed', durationMs: 0, checks: [] };
  // shortcut: user-supplied restore commands are trusted, not sandboxed; harden before accepting untrusted configs.
  const entry = { workdir: null, kill: null };
  activeRuns.add(entry);
  let workdir;
  try {
    workdir = mkdtempSync(join(tempRoot, 'restore-smoke-'));
    entry.workdir = workdir;
    const dbPath = join(workdir, config.database);
    mkdirSync(dirname(dbPath), { recursive: true });

    const restore = await runRestoreCommand(config.command, {
      cwd: baseDir,
      env: { ...process.env, RESTORE_SMOKE_DIR: workdir, RESTORE_SMOKE_DB: dbPath },
      timeoutMs: config.timeoutMs,
      entry,
      debug,
    });
    const restoreCheck = {
      name: 'restore',
      status: restore.exitCode === 0 && !restore.timedOut && !restore.message ? 'passed' : 'failed',
      durationMs: restore.durationMs,
      exitCode: restore.exitCode,
      timedOut: restore.timedOut,
    };
    if (restore.timedOut) restoreCheck.message = `restore command exceeded ${config.timeoutMs}ms and was killed`;
    else if (restore.message) restoreCheck.message = restore.message;
    else if (restore.exitCode !== 0) restoreCheck.message = `restore command exited with code ${restore.exitCode ?? 'unknown'}${restore.signal ? ` (${restore.signal})` : ''}`;
    if (restoreCheck.status === 'failed' && restore.hint) restoreCheck.hint = restore.hint;
    report.checks.push(restoreCheck);

    if (restoreCheck.status === 'passed') checkRestoredDatabase(report, config, workdir, dbPath);
  } catch (error) {
    report.error = messageOf(error);
    report.checks.push({ name: 'run', status: 'failed', durationMs: 0, message: report.error });
  } finally {
    activeRuns.delete(entry);
    if (workdir) {
      try {
        rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch (error) {
        report.error = `temporary directory cleanup failed: ${messageOf(error)}`;
        report.checks.push(failedCheck('run',started,report.error));
      }
    }
    report.durationMs = elapsed(started);
    report.status = !report.error && report.checks.length > 0 &&
      report.checks.every((check) => check.status === 'passed') ? 'passed' : 'failed';
  }
  return report;
}

function xmlEscape(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function toJunit(report) {
  const failures = report.checks.filter((check) => check.status === 'failed').length;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuite name="restore-smoke" tests="${report.checks.length}" failures="${failures}" errors="0" time="${(report.durationMs / 1000).toFixed(3)}">`,
  ];
  for (const check of report.checks) {
    const time = ((check.durationMs ?? 0) / 1000).toFixed(3);
    if (check.status === 'passed') {
      lines.push(`  <testcase name="${xmlEscape(check.name)}" time="${time}"/>`);
    } else {
      lines.push(`  <testcase name="${xmlEscape(check.name)}" time="${time}"><failure message="${xmlEscape(check.message ?? 'failed')}"/></testcase>`);
    }
  }
  lines.push('</testsuite>', '');
  return lines.join('\n');
}
