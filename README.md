![restore-smoke — Test your SQLite backup before you need it](https://raw.githubusercontent.com/ahmetkoyuturkder-cmd/restore-smoke/main/docs/banner.svg)

[![npm](https://img.shields.io/npm/v/restore-smoke?color=147d70)](https://www.npmjs.com/package/restore-smoke)
[![CI](https://github.com/ahmetkoyuturkder-cmd/restore-smoke/actions/workflows/ci.yml/badge.svg)](https://github.com/ahmetkoyuturkder-cmd/restore-smoke/actions)
[![Node 22.13+](https://img.shields.io/badge/Node.js-22.13%2B-147d70)](https://nodejs.org/)
[![MIT](https://img.shields.io/badge/license-MIT-354762)](https://github.com/ahmetkoyuturkder-cmd/restore-smoke/blob/main/LICENSE)

**Would your app find its data after a restore?** `restore-smoke` runs your restore command, opens the restored SQLite file read-only, checks its integrity and tests your data against SQL thresholds. No npm dependencies.

![Example summary: restore and integrity pass, but zero notes fails the minimum count of one](https://raw.githubusercontent.com/ahmetkoyuturkder-cmd/restore-smoke/main/docs/checks.svg)

## Try it locally

With Node.js 22.13+ and a POSIX shell, run these commands in an **empty directory**. The example creates a sample backup with one note.

```sh
npm install -g restore-smoke
node -e "const db = new (require('node:sqlite').DatabaseSync)('backup.sqlite'); db.exec('CREATE TABLE notes(id INTEGER PRIMARY KEY); INSERT INTO notes VALUES (1)'); db.close()"
```

Save this as `restore-smoke.json` next to the backup:

```json
{
  "command": ["sh", "-c", "cp backup.sqlite \"$RESTORE_SMOKE_DB\""],
  "database": "app.sqlite",
  "checks": [
    { "name": "notes", "sql": "SELECT COUNT(*) FROM notes", "min": 1 }
  ]
}
```

```sh
restore-smoke --config restore-smoke.json --junit report.xml
```

Expect `"status": "passed"` in the JSON output. Change `min` to `2` and run again to see a failure. Use `cp` only for a consistent, offline snapshot.

## Restore from Litestream

Replace `command` with the following array and point the URL at your replica. Tested with Litestream 0.5.21.

```json
["sh", "-c", "exec litestream restore -o \"$RESTORE_SMOKE_DB\" file:///backups/notes"]
```

The command runs from the **config file’s directory** with your permissions and environment. Only run trusted configs. Write the restored file to `RESTORE_SMOKE_DB`, inside the temporary `RESTORE_SMOKE_DIR`. The CLI removes that directory after the run.

| Setting | Meaning |
| --- | --- |
| `command` | Executable followed by arguments. Shell expansion requires an explicit shell. |
| `database` | Required relative output path inside the temporary directory. |
| `timeoutMs` | Restore command timeout, default `30000`. SQL checks have no timeout. |
| `checks` | Optional named queries. Return one numeric value and set inclusive `min` or `max` bounds. |

**Check freshness too.** A valid SQLite file can be stale. Restore any required `-wal` alongside the database. SQLite may recreate `-shm`. A missing WAL can go unnoticed. For a table with Unix timestamps in seconds, limit the age of the newest record:

```json
{ "name": "age_seconds", "sql": "SELECT unixepoch() - MAX(created_at) FROM events", "min": 0, "max": 86400 }
```

## CI results

```sh
restore-smoke --config restore-smoke.json --junit report.xml > result.json
```

| Exit | Meaning |
| --- | --- |
| `0` | Restore and all checks passed |
| `1` | Restore, verification or cleanup failed |
| `2` | Invalid arguments, config or report destination |

Restore command output is discarded. Keep secrets out of SQL, check names and arguments. Some Node versions print SQLite warnings to stderr.

## Development

Run `npm test` from the checkout. Install Litestream on `PATH` or set `LITESTREAM_BIN` to include the local replica integration test.

[Report an issue](https://github.com/ahmetkoyuturkder-cmd/restore-smoke/issues) · [MIT license](https://github.com/ahmetkoyuturkder-cmd/restore-smoke/blob/main/LICENSE)
