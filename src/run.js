import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, lstatSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { sqliteQuery, withServer } from './engines.js';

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

  const { engine = 'sqlite', command, database, timeoutMs = 30_000, queryTimeoutMs = timeoutMs, checks = [] } = input;
  if (!['sqlite', 'postgres', 'mysql'].includes(engine)) throw new Error('unknown engine');
  if (engine !== 'sqlite' && !checks?.length) throw new Error('SQL dumps require application checks');

  if (!Array.isArray(command) || command.length === 0 ||
      command.some((arg) => typeof arg !== 'string' || arg.length === 0 || arg.includes('\0'))) {
    throw new Error('config.command must be a non-empty array of strings');
  }

  if (typeof database !== 'string' || /[:\0]/.test(database) ||
      database.split(/[\\/]/).some(part => !part || /[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))) {
    throw new Error('config.database must be a relative path inside the temporary directory');
  }

  for (const [key,value] of Object.entries({timeoutMs,queryTimeoutMs})) {
    if (!Number.isInteger(value) || value <= 0 || value > 2147483647) {
      throw new Error(`config.${key} must be a positive integer up to 2147483647`);
    }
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
    const { manifestKey } = check;
    if (manifestKey !== undefined) {
      if (typeof manifestKey !== 'string' || !/^[a-zA-Z][\w.-]{0,63}$/.test(manifestKey) ||
          min !== undefined || max !== undefined) throw new Error('manifestKey requires a metric name and no min/max');
      return { name, sql, manifestKey };
    }
    return { name, sql, ...(min !== undefined && { min }), ...(max !== undefined && { max }) };
  });

  const { sqliteChecks, backup } = input;
  for (const [key, options, allowed] of [
    ['sqliteChecks', sqliteChecks, ['foreignKeys','userVersion','applicationId','quickCheck']],
    ['backup', backup, ['maxAgeSeconds','heartbeatSql','maxLagSeconds','markerSql']]
  ]) {
    if (options === undefined) continue;
    if (!options || typeof options !== 'object' || Array.isArray(options) ||
        !Object.keys(options).length || Object.keys(options).some(k => !allowed.includes(k))) {
      throw new Error(`invalid config.${key} options`);
    }
  }
  const names = [];
  if (!backup && checks.some(c=>c.manifestKey)) names.push('backup_manifest');
  if (sqliteChecks) {
    if (sqliteChecks.quickCheck !== undefined && typeof sqliteChecks.quickCheck !== 'boolean') throw new Error('quickCheck must be boolean');
    if (sqliteChecks.quickCheck) names.push('quick_check');
    if (engine !== 'sqlite') throw new Error('sqliteChecks requires SQLite');
    const { foreignKeys, userVersion, applicationId } = sqliteChecks;
    if (foreignKeys !== undefined && typeof foreignKeys !== 'boolean') throw new Error('foreignKeys must be boolean');
    if (foreignKeys) names.push('foreign_key_check');
    for (const [name, value] of [['user_version',userVersion],['application_id',applicationId]]) {
      if (value === undefined) continue;
      if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647) throw new Error(`${name} must be a signed 32-bit integer`);
      names.push(name);
    }
  }
  if (backup) {
    names.push('backup_manifest');
    for (const key of ['maxAgeSeconds','maxLagSeconds']) {
      if (backup[key] !== undefined && (!Number.isSafeInteger(backup[key]) || backup[key] < 0)) {
        throw new Error(`${key} must be a non-negative integer`);
      }
    }
    if ((backup.heartbeatSql === undefined) !== (backup.maxLagSeconds === undefined)) {
      throw new Error('heartbeatSql and maxLagSeconds must be specified together');
    }
    for (const key of ['heartbeatSql','markerSql']) {
      const sql = backup[key];
      if (sql !== undefined && (typeof sql !== 'string' || !/^\s*select\b/i.test(sql) || sql.includes('\0'))) {
        throw new Error(`${key} must be a SELECT`);
      }
    }
    if (backup.maxAgeSeconds !== undefined) names.push('backup_age');
    if (backup.heartbeatSql) names.push('data_freshness');
    if (backup.markerSql) names.push('transaction_marker');
  }
  if (names.some(name => seen.has(name))) throw new Error('custom check conflicts with an enabled built-in check');
  return { engine, command: [...command], database, timeoutMs, queryTimeoutMs, checks: normalizedChecks, sqliteChecks, backup };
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

function checkIntegrity(query, name) {
  const started = performance.now();
  try {
    const rows = query(`PRAGMA ${name}`);
    const values = rows.map((row) => Object.values(row)[0]);
    if (values.length === 1 && values[0] === 'ok') {
      return { name, status: 'passed', durationMs: elapsed(started), value: 'ok' };
    }
    return failedCheck(name, started, `${name} returned: ${values.slice(0, 5).join('; ')}`);
  } catch (error) {
    return failedCheck(name, started, messageOf(error));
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

function checkBackup(results, query, options, workdir, metrics) {
  const started = performance.now();
  const now = Math.floor(Date.now()/1000);
  let manifest;
  try {
    const file = join(workdir, 'backup.json');
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) throw new Error();
    manifest = JSON.parse(readFileSync(file,'utf8'));
    for (const {manifestKey} of metrics) {
      if (!Number.isSafeInteger(manifest.metrics?.[manifestKey])) throw new Error();
    }
    const { startedAt, finishedAt, marker } = manifest;
    if (![startedAt,finishedAt].every(Number.isSafeInteger) || startedAt < 0 ||
        finishedAt < startedAt || finishedAt > now ||
        (options.markerSql && !Number.isSafeInteger(marker))) throw new Error();
  } catch {
    results.push(failedCheck('backup_manifest', started, 'missing, unsafe or invalid backup.json; check Unix seconds, clock, marker and metrics'));
    return;
  }
  const { startedAt, finishedAt, marker } = manifest;
  results.push({name:'backup_manifest',status:'passed',startedAt,finishedAt,durationMs:elapsed(started)});
  if (options.maxAgeSeconds !== undefined) {
    const value = now - finishedAt;
    const max = options.maxAgeSeconds;
    results.push({name:'backup_age',value,max,durationMs:0,status:value > max ? 'failed' : 'passed',
      ...(value > max && {message:`backup is ${value}s old, maximum ${max}s`})});
  }
  if (options.heartbeatSql) {
    const result = runSqlCheck(query,{name:'data_freshness',sql:options.heartbeatSql,
      min:Math.max(0,startedAt-options.maxLagSeconds),max:finishedAt});
    if (result.status === 'passed') {
      result.detail = result.value > startedAt ? 'captured_during_backup' : 'fresh_at_start';
    }
    results.push(result);
  }
  if (options.markerSql) {
    results.push(runSqlCheck(query,{name:'transaction_marker',sql:options.markerSql,min:marker,max:marker}));
  }
  return manifest.metrics;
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
  const stat = lstatSync(dbPath);
  if (!realDb.startsWith(realWorkdir + sep) || !stat.isFile() || stat.nlink !== 1) {
    report.checks.push(failedCheck('integrity_check', integrityStarted, 'restored database resolves outside the temporary directory'));
    return;
  }

  const openStarted = performance.now();
  if (!stat.size) {
    report.checks.push(failedCheck('database_open', openStarted, 'empty restore file'));
    return;
  }
  function verify(query) {
    const { foreignKeys, userVersion, applicationId } = config.sqliteChecks ?? {};
    if (foreignKeys) report.checks.push(runSqlCheck(query,{
      name:'foreign_key_check',sql:'SELECT COUNT(*) FROM pragma_foreign_key_check',max:0
    }));
    for (const [name, expected] of [['user_version',userVersion],['application_id',applicationId]]) {
      if (expected !== undefined) report.checks.push(runSqlCheck(query,{
        name, sql:`SELECT ${name} FROM pragma_${name}`,min:expected,max:expected
      }));
    }
    const linked = config.checks.filter(c=>c.manifestKey);
    const metrics = (config.backup || linked.length)
      ? checkBackup(report.checks,query,config.backup ?? {},workdir,linked) : undefined;
    for (const check of config.checks) {
      if (!check.manifestKey) report.checks.push(runSqlCheck(query,check));
      else if (metrics) {
        const expected = metrics[check.manifestKey];
        report.checks.push(runSqlCheck(query,{...check,min:expected,max:expected}));
      }
    }
  }
  if (config.engine !== 'sqlite') {
    withServer(config.engine, realDb, config.timeoutMs, config.queryTimeoutMs, query => {
      report.checks.push({name:'database_open',status:'passed',durationMs:elapsed(openStarted)});
      verify(query);
    });
    return;
  }
  for (const suffix of ['-wal','-shm','-journal']) {
    const sidecar = lstatSync(realDb + suffix,{throwIfNoEntry:false});
    if (sidecar && (!sidecar.isFile() || sidecar.nlink !== 1)) {
      report.checks.push(failedCheck('database_open',openStarted,'unsafe SQLite sidecar'));
      return;
    }
  }
  const query = sqliteQuery(realDb, config.queryTimeoutMs);
  report.checks.push(checkIntegrity(query, config.sqliteChecks?.quickCheck ? 'quick_check' : 'integrity_check'));
  if (report.checks.at(-1).status === 'passed') {
    verify(query);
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
    if (check.detail && check.status === 'passed') {
      lines.push(`  <testcase name="${xmlEscape(check.name)}" time="${time}"><system-out>${xmlEscape(check.detail)}</system-out></testcase>`);
    } else if (check.status === 'passed') {
      lines.push(`  <testcase name="${xmlEscape(check.name)}" time="${time}"/>`);
    } else {
      lines.push(`  <testcase name="${xmlEscape(check.name)}" time="${time}"><failure message="${xmlEscape(check.message ?? 'failed')}"/></testcase>`);
    }
  }
  lines.push('</testsuite>', '');
  return lines.join('\n');
}
