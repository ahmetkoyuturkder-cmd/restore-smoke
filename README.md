# restore-smoke

Run a SQLite restore drill from the command line. `restore-smoke` runs your restore command, opens the result read-only and checks both SQLite integrity and your own SQL assertions.

A backup with one note passes `PRAGMA integrity_check`. If you expected two notes, the **same backup** should fail your build.

![Terminal demo: the restore and integrity checks pass twice. Raising the minimum from one note to two changes the exit code from 0 to 1.](https://raw.githubusercontent.com/ahmetkoyuturkder-cmd/restore-smoke/main/docs/demo.gif)

The demo uses `jq` to shorten the JSON report. The CLI itself only needs Node.js 22.13+.

## Try it locally

In an empty directory, create a one-row backup using Node.js and a POSIX shell:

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

Expect `"status": "passed"`. Change `min` to `2` and run again. The `notes` check now fails and the CLI exits with code `1`. Use `cp` only for a consistent, offline snapshot.

To reproduce the compact output in the demo, save the two configurations as `one.json` and `two.json` and run:

```sh
restore-smoke --config two.json > run.json
echo $?
jq -r '.checks[] | .name + "  " + .status' run.json
```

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
