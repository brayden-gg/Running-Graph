# Automatic weather after activity import

Restart `node index.js` and refresh after this change. SQLite-primary activity
storage remains deferred: sync still saves full activity downloads to JSON and
imports them into SQLite. This step adds weather processing after that import.

The single workflow button displays Continue Weather or Retry Weather when
recovery is needed; these are labels for the same button, not separate controls.

## Workflow

1. Sync/Resume completes a bounded Strava batch and saves partial downloads.
2. Activity import attempts to bring SQLite up to date.
3. If import is current, the server checks weather coverage. Pending work starts
   background processing in batches of at most **25 activities**, with at least
   one second between request starts. Successful batches continue automatically
   until no work remains. A current cache makes this step a no-op.
4. The page displays weather progress independently of Strava/import. When the
   processing finishes, the page reloads saved chart data. **Continue Weather** is
   for interrupted work; **Retry Weather** retries errors without syncing Strava.

The same handoff runs after **Retry Import** succeeds. A failed import
leaves weather waiting; a failed/rate-limited Strava batch can still process
weather for full activities that were successfully saved and imported.

The final successful weather batch now starts local race analysis; see
[analysis-automation.md](analysis-automation.md). Opening the page or polling status never starts provider
requests. A worker already started continues if the browser tab is closed.

## Privacy, errors, and preservation

Weather lookups send activity start coordinates and UTC dates to Open-Meteo.
No Strava tokens, private notes or activity names are sent in those requests.
Activities without usable locations are recorded unavailable without a provider
request. Cached results are reused by the existing request signature, so reruns
skip completed work and select changed time/location inputs again.

The worker stops on provider/validation errors without automatic retries. The
page exposes **Retry Weather**; automatic handoffs do not repeatedly retry a
known failed batch. Completed records, raw provider responses and prior versions
remain saved. Source JSON files, activity records and analysis records are not
rewritten by weather processing.

Each batch uses the existing `weather-backfills` plan, event journal, result and
full pre-batch database backup, plus per-attempt raw responses/provenance under
`weather-fetches`. There is no deletion or pruning policy.

## Worker status and restart behavior

`server/weatherProcessor.js` starts the bounded Python CLI without holding open
the Sync request. It consumes per-activity progress lines and polls persistent
coverage after completion. `GET /sync-status` reports `weatherStatus` alongside
the other stages; `POST /process-weather` starts an independent continuation.

The Python worker holds an OS file lock at `data/weather-backfill.lock`. A second
weather worker fails before making requests. Status checks probe that lock
without modifying the file. This also detects a worker left running after a
Node restart. The lock releases when its process exits; completed rows let a new
worker resume without refetching them. This uses Python's Unix `fcntl` support
on the current macOS/Linux runtime.

Within the server, sync/import writes are blocked while weather is running.
Keep using one storage writer at a time when invoking manual commands.

```sh
# Read-only coverage and worker state:
python3 scripts/storage.py weather-status
# Manual continuation remains available:
python3 scripts/storage.py weather-backfill --limit 25
```

Each batch subprocess has a two-minute timeout; successful batches continue
without another click. If interrupted, completed rows
remain committed; the next status check shows remaining work for retry. A
damaged result/manifest or unavailable Python/SQLite reports an error instead of
discarding data or restarting Strava.

## Verification

Tests cover the automatic handoff, separate failure states, duplicate workers,
read-only status, cache reuse, missing locations, background UI polling, and
weather-only retries that never call Strava/import. The real subprocess path is
also tested with an unavailable-location fixture, making no external request.

The live backlog was processed after explicit approval to send 56 activities'
start coordinates and dates to Open-Meteo. Four bounded batches processed 94
activities: **56 new weather results** and **38 unavailable-location records**.
At that verification snapshot, coverage was **1566 available**, **603 unavailable**, **zero pending** across
2169 activities. Original JSON files were unchanged. Race analysis was not run
or modified as part of this stage.
