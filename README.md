# restore-smoke

An open-source developer tool by [Blay](https://heyblay.online).

Test a **SQLite, PostgreSQL or MySQL** backup from the command line. Run your own restore command, check the recovered data with SQL and send JSON or JUnit XML to CI.

A backup with one note passes `PRAGMA integrity_check`. If you expected two notes, the **same backup** should fail your build.

![Terminal demo: the restore and integrity checks pass twice. Raising the minimum from one note to two changes the exit code from 0 to 1.](https://raw.githubusercontent.com/ahmetkoyuturkder-cmd/restore-smoke/main/docs/demo.gif)

The demo uses `jq` to shorten the JSON report. The standard SQLite path uses Node.js 22.13+ with no npm dependencies.

## Try it locally

In an empty directory, create a one-row backup using Node.js and a POSIX shell:

```sh
npm install -g restore-smoke
node -e "const db = new (require('node:sqlite').DatabaseSync)('backup.sqlite'); db.exec('CREATE TABLE notes(id INTEGER PRIMARY KEY); INSERT INTO notes VALUES (1)'); db.close()"
```

Save this as `restore-smoke.json` next to the backup:

```json
{
  "command": ["node", "-e", "require('node:fs').copyFileSync('backup.sqlite', process.env.RESTORE_SMOKE_DB)"],
  "database": "app.sqlite",
  "checks": [
    { "name": "notes", "sql": "SELECT COUNT(*) FROM notes", "min": 1 }
  ]
}
```

```sh
restore-smoke --config restore-smoke.json --junit report.xml
```

Expect `"status": "passed"`. Change `min` to `2` and run again. The `notes` check now fails and the CLI exits with code `1`. Only copy a consistent, offline snapshot.

To reproduce the compact output in the demo, save the two configurations as `one.json` and `two.json` and run:

```sh
restore-smoke --config two.json > run.json
echo $?
jq -r '.checks[] | .name + "  " + .status' run.json
```

## PostgreSQL and MySQL

Use Docker with Linux containers. The command writes a **plain SQL dump** to `RESTORE_SMOKE_DB`. The CLI imports it into a fresh database named `drill` and runs your queries inside read-only transactions. No database ports are published. The container and its anonymous volumes are removed after the test.

```json
{
  "engine": "postgres",
  "command": ["node", "-e", "require('node:fs').copyFileSync('backup.sql', process.env.RESTORE_SMOKE_DB)"],
  "database": "restore.sql",
  "timeoutMs": 120000,
  "queryTimeoutMs": 10000,
  "checks": [
    { "name": "orders", "sql": "SELECT COUNT(*) FROM orders", "min": 1 }
  ]
}
```

For PostgreSQL use `pg_dump --no-owner --no-acl` in plain format. For MySQL set `"engine": "mysql"` and use a single-database `mysqldump` without `CREATE DATABASE` or `USE`. Pre-pull `postgres:17-alpine` or `mysql:8.4` in CI. Only use trusted dumps and configs. Server tests check import and query results; they do not run a physical integrity scan.

## SQLite with Litestream

Replace `command` with the following array and point the URL at your replica. Tested with Litestream 0.5.21.

```json
["sh", "-c", "exec litestream restore -o \"$RESTORE_SMOKE_DB\" file:///backups/notes"]
```

## Configuration and safety

The command runs from the **config file’s directory** with your permissions and environment. Only run trusted configs and backups. Write the restored file to `RESTORE_SMOKE_DB`, inside the temporary `RESTORE_SMOKE_DIR`. The CLI removes that directory after the run. Use regular files: linked database files and linked SQLite sidecars are rejected.

| Setting | Meaning |
| --- | --- |
| `command` | Executable followed by arguments. Shell expansion requires an explicit shell. |
| `engine` | `sqlite` (default), `postgres` or `mysql`. |
| `database` | Required relative output path inside the temporary directory. |
| `timeoutMs` | Per restore command, server start and import step, default `30000` ms. |
| `queryTimeoutMs` | Per SQL check, including SQLite integrity verification. Defaults to `timeoutMs`. Includes process startup. |
| `checks` | Required for server dumps, optional for SQLite. Use a single `SELECT` returning one number. Bounds `min` and `max` are inclusive. |

Timeouts fail the run. Increase the limit for large backups. Native SQLite runs each check in a separate read-only process. The Windows examples use Node for copying files; the Litestream shell snippet requires `sh`. Server checks require Linux containers.

**Check freshness too.** A valid SQLite file can be stale. Restore any required `-wal` alongside the database. SQLite may recreate `-shm`. A missing WAL can go unnoticed. For a table with Unix timestamps in seconds, limit the age of the newest record:

```json
{ "name": "age_seconds", "sql": "SELECT unixepoch() - MAX(created_at) FROM events", "min": 0, "max": 86400 }
```

## Optional verification in 1.1.0

Existing configs keep their behavior. Add either section below to your config.
For example, this POSIX command copies a SQLite backup and its matching manifest
from the config directory:

```json
{
  "database": "app.sqlite",
  "command": ["sh", "-c", "cp app.sqlite \"$RESTORE_SMOKE_DB\" && cp backup.json \"$RESTORE_SMOKE_DIR/backup.json\""],
  "sqliteChecks": {
    "foreignKeys": true,
    "userVersion": 7,
    "applicationId": 42
  },
  "backup": {
    "maxAgeSeconds": 86400,
    "heartbeatSql": "SELECT MAX(recorded_at) FROM heartbeat",
    "maxLagSeconds": 900,
    "markerSql": "SELECT MAX(id) FROM backup_markers"
  }
}
```

`sqliteChecks` runs after SQLite integrity verification. `foreignKeys` counts
violations that `integrity_check` misses. The two signed 32-bit IDs check
`PRAGMA user_version` and `PRAGMA application_id` for exact equality. Set them
only if your app maintains them. Each check is optional.

### Backup age and data freshness

For any engine, enabling `backup` requires the restore command to place the
original backup job's `backup.json` in `RESTORE_SMOKE_DIR`. Use a regular file
up to 64 KiB. Example (historical Unix seconds; replace with real job times):

```json
{"startedAt": 1767232800, "finishedAt": 1767232980, "marker": 123}
```

Use a trusted manifest from the same backup. Generating timestamps at restore
time defeats the age check. The CLI does not authenticate the manifest.
Missing files, reversed times and future completion times fail verification.

- `maxAgeSeconds` limits elapsed time since `finishedAt`. For rarely updated
  databases you can use this alone. Server engines still require `checks`.
- `heartbeatSql` and `maxLagSeconds` go together. Return one numeric Unix
  timestamp. The inclusive window is `startedAt - maxLagSeconds` through
  `finishedAt`. A heartbeat after the start but within the window passes with
  `captured_during_backup`; an earlier valid one passes with `fresh_at_start`.
  JSON `detail` and JUnit `system-out` distinguish the two. A NULL result fails.
- `markerSql` compares one number to the manifest's `marker` (a safe integer).
  Have your backup job commit a unique increasing marker before copying and
  record its ID. The CLI never inserts markers. Avoid overlapping jobs with
  the `MAX(id)` example. Use non-secret IDs because reports include values.

All thresholds are non-negative integers. Run with synchronized clocks.
Separate failures for `backup_age`, `data_freshness` and `transaction_marker`
let you distinguish a stale snapshot from a stale application.

## CI results

```sh
restore-smoke --config restore-smoke.json --junit report.xml > result.json
```

| Exit | Meaning |
| --- | --- |
| `0` | Restore and all checks passed |
| `1` | Restore, verification or cleanup failed |
| `2` | Invalid arguments, config or report destination |

Use `--verbose` for timings and check results on stderr. `--debug` also identifies common failures such as permission errors or refused connections from the last 8 KiB of restore stderr. Raw command output is never printed. Keep secrets out of SQL, check names and arguments.

## Older Node releases

`npm install -g restore-smoke-legacy` provides `restore-smoke-legacy` for Node 18, 20 and 22.0–22.12 on POSIX. It uses the same config and requires the system `sqlite3` command (3.40+) for SQLite. Node 18 and 20 no longer receive security updates.

## Test results and package signatures

[View the 1.0.1 test report](https://github.com/ahmetkoyuturkder-cmd/restore-smoke/blob/main/reports/1.0.1/README.md) · [GitHub Actions](https://github.com/ahmetkoyuturkder-cmd/restore-smoke/actions/runs/52134616321)

| macOS arm64 checks on the 1.0.1 source | Passed |
| --- | ---: |
| Node 22, 24 and 26, including Litestream | 75/75 |
| Legacy on Node 18, 20 and 22.5 | 18/18 |
| Full suite with PostgreSQL 17, MySQL 8.4 and Litestream | 27/27 |

Counts include repeat runs of the same tests across runtimes. Both 1.0.1 packages passed `npm audit signatures`. This verifies the npm registry signatures, not the security of the code. The report and per-run JSON files ship in `reports/1.0.1/` starting with 1.0.2.

## Development

Run `npm test` from the checkout on Node 22.13+. Set `DOCKER_TESTS=1` to test both server engines. Install Litestream on `PATH` or set `LITESTREAM_BIN` to include the local replica integration test. `npm run build` prepares `dist/main` and `dist/legacy`, including the README in each package manifest.

## Compare a restore with its snapshot (1.2.0)

Record metrics from the same consistent snapshot as the backup. Keep that manifest
with the backup and have your trusted restore command copy it to
`$RESTORE_SMOKE_DIR/backup.json`. Example (Unix seconds):

```json
{"startedAt":1700000000,"finishedAt":1700000002,"metrics":{"items":3,"lastId":2,"updated":1700000000}}
```

Add these fields to your SQLite config. The final check exercises an application's
startup query: the active account must have a settings row.

```json
{
  "sqliteChecks": {"foreignKeys":true,"quickCheck":true},
  "checks": [
    {"name":"children","sql":"SELECT COUNT(*) FROM items","manifestKey":"items"},
    {"name":"last_order","sql":"SELECT MAX(rowid) FROM orders","manifestKey":"lastId"},
    {"name":"latest_change","sql":"SELECT MAX(updated_at) FROM orders","manifestKey":"updated"},
    {"name":"startup","sql":"SELECT COUNT(*) FROM settings JOIN accounts ON accounts.id=settings.account_id WHERE accounts.active=1","min":1}
  ]
}
```

`manifestKey` requires exact equality with a safe integer, without `min` or `max`.
Missing metrics fail the manifest check. Use integer timestamps and nonempty tables
for `MAX` (NULL fails). Prefer a stable integer primary key; implicit SQLite rowids
can change after VACUUM and are unavailable on WITHOUT ROWID tables. Matching maxima
can miss deleted rows. Counts do not prove that every value is correct.

`quickCheck` replaces the default `integrity_check` with `quick_check`, skipping
UNIQUE and index-to-table consistency checks. Foreign keys remain independent.
Keep the default for full drills.

## Support

If restore-smoke caught a bad backup for you, I'd love to hear what went wrong. [Share a reproducible example](https://github.com/ahmetkoyuturkder-cmd/restore-smoke/issues/new) with dummy data, or star the [repository](https://github.com/ahmetkoyuturkder-cmd/restore-smoke).

For financial support, look for the **Sponsor** button on GitHub once enrollment is complete.

[Report an issue](https://github.com/ahmetkoyuturkder-cmd/restore-smoke/issues) · [MIT license](https://github.com/ahmetkoyuturkder-cmd/restore-smoke/blob/main/LICENSE)
