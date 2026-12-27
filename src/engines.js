import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { openSync, closeSync } from 'node:fs';
import { createRequire } from 'node:module';

export function openSqlite(file) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major > 23 || (major === 23 && minor >= 4) || (major === 22 && minor >= 13)) {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    return new DatabaseSync(file, {readOnly:true});
  }
  // Older Node releases use the system SQLite shell in safe, read-only mode.
  return {
    prepare(sql) {
      return { all() {
        const res = spawnSync('sqlite3', ['-init','/dev/null','-safe','-readonly','-json',file,sql],
          {encoding:'utf8',timeout:30000});
        if (res.status !== 0) throw new Error('SQLite query failed; check sqlite3 >= 3.40 and the backup');
        return JSON.parse(res.stdout.trim() || '[]');
      }};
    },
    close() {},
  };
}

function docker(args, timeout, input, phase) {
  const res = spawnSync('docker', args, {
    timeout, encoding:'utf8', killSignal:'SIGKILL',
    stdio:[input ?? 'ignore','pipe','ignore'],
  });
  if (res.status !== 0) throw new Error(`${phase} failed (${res.error?.code ?? res.status ?? res.signal})`);
  return res.stdout.trim();
}

// A fresh server per drill: no published ports, host mounts or production credentials.
export function withServer(engine, file, timeout, verify) {
  const pg = engine === 'postgres';
  const name = `restore-smoke-${randomUUID()}`;
  const image = pg ? 'postgres:17-alpine' : 'mysql:8.4';
  const env = pg ? ['-e','POSTGRES_HOST_AUTH_METHOD=trust','-e','POSTGRES_DB=drill']
    : ['-e','MYSQL_ALLOW_EMPTY_PASSWORD=yes','-e','MYSQL_DATABASE=drill'];
  const client = pg ? ['psql','-X','-qAt','-v','ON_ERROR_STOP=1','-U','postgres','drill']
    : ['mysql','--binary-mode','-NBr','-uroot','drill'];
  const exec = ['exec','-i',name,...client];
  try {
    docker(['run','-d','--network=none','--name',name,...env,image],timeout,null,`start ${image}`);
    // During initialization the official images run a temporary socket-only server.
    const ready = pg ? 'pg_isready -h 127.0.0.1 -U postgres -d drill'
      : 'mysqladmin -h127.0.0.1 ping';
    docker(['exec',name,'sh','-c',`until ${ready} >/dev/null 2>&1; do sleep 0.3; done`],
      timeout,null,'server startup');
    const fd = openSync(file,'r');
    try {
      docker(exec,timeout,fd,'SQL import');
    } finally {
      closeSync(fd);
    }
    verify(sql => {
      const query = `START TRANSACTION READ ONLY; ${sql}; ROLLBACK;`;
      const raw = docker([...exec,pg ? '-c' : '-e',query],timeout,null,'read-only check');
      if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)) {
        throw new Error('expected one numeric result');
      }
      return [[Number(raw)]];
    });
  } finally {
    const rm = spawnSync('docker',['rm','-fv',name],{timeout:15000,encoding:'utf8'});
    if (rm.status !== 0 && !rm.stderr?.includes('No such container') && rm.error?.code !== 'ENOENT') {
      throw new Error(`Check Docker cleanup for ${name}`);
    }
  }
}
