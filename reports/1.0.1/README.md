# restore-smoke · Verification report

**Release tested:** 1.0.1 · **Date:** 2026-12-27 · **Platform:** macOS 26.6.2, Apple Silicon

[Source commit e8c5b76](https://github.com/ahmetkoyuturkder-cmd/restore-smoke/commit/e8c5b76c457b0592d5837057eebc9d9ee31ce8cf) · [Remote CI jobs and logs](https://github.com/ahmetkoyuturkder-cmd/restore-smoke/actions/runs/52134616321)

## Local test record

Each JSON file lists test names and durations extracted from the Node test runner's JUnit output. All seven runs completed without failures or skips. The full run repeats the core suite and adds two Docker tests.

| Suite | Node.js | Passed | Record |
| --- | --- | ---: | --- |
| SQLite + Litestream | 22.24.0 | 25/25 | [JSON](macos-22.24.0.json) |
| SQLite + Litestream | 24.24.0 | 25/25 | [JSON](macos-24.24.0.json) |
| SQLite + Litestream | 26.15.1 | 25/25 | [JSON](macos-26.15.1.json) |
| Legacy compatibility | 18.20.8 | 6/6 | [JSON](legacy-18.json) |
| Legacy compatibility | 20.20.2 | 6/6 | [JSON](legacy-20.json) |
| Legacy compatibility | 22.5.0 | 6/6 | [JSON](legacy-22.5.0.json) |
| Full integration | 26.5.0 | 27/27 | [JSON](integration-26.5.0.json) |

The integration run used Litestream 0.5.21, Docker 29.7.2, `postgres:17-alpine` and `mysql:8.4`. It exercised restore failures, timeouts, WAL recovery, SQL assertions, invalid imports and process cleanup. The remote Windows and Linux jobs are tracked separately in GitHub Actions.

## npm registry signatures

`npm audit signatures` returned **2 packages have verified registry signatures** for `restore-smoke@1.0.1` and `restore-smoke-legacy@1.0.1` installed together in an empty directory with lifecycle scripts disabled.

Registry key ID: `SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U`

This is a maintainer test record. Registry signatures verify package integrity against npm's signing key. They do not certify source provenance, security, compliance or recovery of a particular user's data. No independent certification is claimed.

## Reproduce

In a clean directory with npm:

```sh
npm install --ignore-scripts restore-smoke@1.0.1 restore-smoke-legacy@1.0.1
npm audit signatures
```

The packages target different Node versions, so an engine warning is expected during this joint signature check. For runtime testing use the matching Node version from the table. In a checkout of the source commit, with Litestream on PATH and Docker available:

```sh
node --test --test-reporter=junit
DOCKER_TESTS=1 node --test --test-reporter=junit
```

For Legacy, install the system `sqlite3` CLI and run:

```sh
npm run build
LEGACY_TEST=1 node --test --test-reporter=junit test/engines.test.js
```
