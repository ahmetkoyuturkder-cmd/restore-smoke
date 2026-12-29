# restore-smoke

Prove a SQLite restore actually works, in CI. Tiny CLI with no npm dependencies:
run your own restore command from the config directory, then check the restored
database read-only.

Install with `npm install -g restore-smoke`.

Requires Node >= 22.13 (`node:sqlite`). On Node 22 and 24 the runtime prints an
`ExperimentalWarning` about SQLite on stderr; stdout stays clean JSON.

## Usage

```sh
restore-smoke --config restore-smoke.json [--junit report.xml]
```

Exit codes: `0` passed, `1` a restore/check failed, `2` bad arguments/config,
`130`/`143`/`129` interrupted by SIGINT/SIGTERM/SIGHUP (the temp dir and any
restore processes are cleaned up first).

Completed runs print JSON to stdout. Restore command output is discarded.
Keep secrets out of check names, SQL and command arguments.

## Config

```json
{
  "command": ["sh", "restore.sh", "s3://bucket/app.sqlite.gz"],
  "database": "data/app.sqlite",
  "timeoutMs": 30000,
  "checks": [
    { "name": "notes", "sql": "SELECT COUNT(*) FROM notes", "min": 1 },
    { "name": "latest", "sql": "SELECT MAX(id) FROM notes", "min": 100 }
  ]
}
```

- `command` (required): argv array, not a shell string. Runs with cwd = config file's directory.
- `database` (required): relative path inside the temp dir where the restore must write the file.
- `timeoutMs` (optional, default 30000): restore command and its child processes are killed after this.
- `checks` (optional): each runs one SQL statement on the read-only connection and must return a single finite number, checked against `min`/`max`. Reserved names: `restore`, `integrity_check`, `database_open`, `run`.

## Restore command contract

The restore command receives two env vars:

- `RESTORE_SMOKE_DIR`: temporary directory (deleted afterwards)
- `RESTORE_SMOKE_DB`: absolute path where the restored SQLite file must end up

Example (Litestream, tested against v0.5.21):

```sh
#!/bin/sh
exec litestream restore -o "$RESTORE_SMOKE_DB" "$1"
```

## What runs, in order

1. The command runs from the config directory and must write to `RESTORE_SMOKE_DB` in the temporary directory. On timeout the CLI attempts to stop the process tree.
2. The restored path must exist inside the temp dir after resolving symlinks.
3. `PRAGMA integrity_check` on a read-only connection.
4. Each configured SQL check; a write query fails because the connection is read-only.

## Limits

- The restore command is trusted and not sandboxed: it runs with your user's rights. Only run configs you control.
- WAL sidecars (`-wal`, `-shm`) must be restored next to the database file. A missing `-wal` is not detectable from the database alone, so add a freshness/count check (`MAX(id)`, row count) to catch stale restores.
- One database per run; no cloud download, scheduling, repair, or hosted dashboard.

## Use in GitHub Actions

```yaml
- run: npx --yes restore-smoke --config restore-smoke.json --junit restore-smoke.xml
```

## Development

```sh
npm test
```

The Litestream end-to-end test is skipped unless `litestream` is on `PATH` or
`LITESTREAM_BIN` points to the binary:

```sh
LITESTREAM_BIN=/path/to/litestream npm test
```

CI (`.github/workflows/ci.yml`) runs the suite on Node 22.13, 22, 24, 26 and
repeats it with a real Litestream 0.5.21 binary on Linux.
