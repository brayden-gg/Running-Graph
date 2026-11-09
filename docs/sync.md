# Resumable Strava synchronization

Restart `node index.js`, refresh the page, and use **Sync Strava**. A large sync
can pause after a bounded batch; the button becomes **Resume Sync**. Each click
continues the existing run rather than starting at page 1. There is no automatic
retry or background Strava polling while idle.

## Request limits and progress

Each invocation permits at most **50 activity API requests**, including 401
retries of those requests. OAuth token exchanges are separate. This is a batch
budget, not a promise that quota is available: other application traffic and
previous batches also consume Strava quota. HTTP 429 stops immediately, preserves
progress, and does not trigger reauthorization.

When the response includes usable rate-limit or Retry-After headers, the reset
time is saved in the checkpoint. Further Resume clicks before that time return
the saved state without another activity API request. Both overall and read
limits are considered; daily exhaustion takes precedence over the quarter-hour
reset. If headers do not identify a reset, the page asks you to wait before
resuming. See [Strava's rate-limit documentation](https://developers.strava.com/docs/rate-limits/).

The status endpoint is local and read-only. It reports pending discovery or
download progress across server restarts. The last successful sync timestamp is
updated only once the entire discovery window and download queue are complete.
Incomplete batches and rate-limit failures do not count as successful syncs.

## Discovery

The initial request uses a fixed UTC upper time bound. Later requests move
backward through activity time, overlapping the boundary second and deduplicating
IDs. This prevents new, newer uploads from shifting the older pages mid-run.
Activities sharing a timestamp are traversed using additional pages within that
time window. Every successful page commits discovered IDs and the next cursor
before the next request. Failed pages are retried on a later explicit Resume.

Discovery stops at the run's original most-recent known activity or at the end
of the remote list. Details are downloaded oldest first after discovery finishes.
Activities uploaded with newer timestamps during the run are picked up by a
subsequent new sync. This remains incremental synchronization, not a complete
reconciliation of backdated uploads, historical edits, or deletions. Those need
a separate reviewed repair workflow. A discovered activity that later becomes
unavailable is retained in the queue for review rather than silently discarded.

## Files and preservation

- `data/strava-sync/checkpoints/`: append-only, numbered checkpoint versions with
  a SHA-256 digest. The newest committed `.json` is authoritative. Incomplete
  `.tmp` files are ignored; previous checkpoints remain available for diagnosis.
- `data/strava-sync/receipts/RUN-ID/ACTIVITY-ID.json`: downloaded activity payload
  plus its digest. Each is committed before advancing the checkpoint. A receipt
  left by an interruption before checkpoint advancement is reused, not fetched
  again. Failed API responses are never stored as activity payloads.
- `data/activity-sync-snapshots/`: exact previous `strava-data.json` copies before
  merging a batch's completed downloads. Existing activity order and records are
  retained, and completed IDs are deduplicated.
- `data/sync-history/`: completion events keyed by run ID. Retrying after a crash
  during finalization reuses the same completion event.

All new checkpoint, receipt and completion files are committed through a
temporary file and rename. A restart replays saved receipts into the activity
file before making more requests. A corrupt authoritative checkpoint or pending
receipt stops the operation with an error; the tools do not automatically reset,
delete, or skip that data. Source JSON snapshots and all prior versions remain.

Run one application instance/storage writer at a time. The server rejects
overlapping Sync requests in that instance. For diagnosis, preserve the whole
`data/strava-sync/` directory and the source JSON before attempting a repair.
Read the newest checkpoint's `state` to inspect the phase, cursor, queue,
downloaded count and pause reason. Do not edit it casually: its digest is checked.

## Verification and remaining integration

Tests cover discovery and download restarts, bounded requests, tied timestamps,
new uploads, partial failures, interrupted source/checkpoint writes, idempotent
completion, reset-time handling, and corrupted persistence. Tests use temporary
directories and mocked Strava responses. No live sync was performed to verify
this change, and existing source files and SQLite records were not modified.

Sync still writes activities to JSON and now automatically attempts local SQLite
import after each batch. Import failures have an independent retry button and do
not restart discovery or detail downloads. See [activity-import.md](activity-import.md).
Successful imports now start bounded weather processing; see
[weather-automation.md](weather-automation.md). Weather completion starts local race analysis; see [analysis-automation.md](analysis-automation.md).

## Knowing when to resume

A saved rate-limit reset time appears beside the sync status with a live
countdown. Resume Sync is disabled until that time, then becomes available with
“Rate-limit reset reached. You can try Resume Sync.” The countdown survives page
reloads through the saved checkpoint and ticks locally without API requests.
It does not resume automatically. Another user of the same quota may still
consume capacity, so the reset time permits a retry rather than guaranteeing it.

A normal batch pause is immediately resumable. If Strava's response supplied no
usable reset time, the page says so and leaves manual retry available. Existing
weather/import/analysis processing can independently keep the sync button disabled.

## One workflow button

The page has one action button. Its label changes to show the next operation:
Sync Strava, Resume Sync, Continue/Retry Import, Continue/Retry Weather,
Continue/Retry Analysis, or Connect Strava. Separate per-stage status text remains
visible. During processing the button shows the running stage and is disabled.

Saved local work takes priority over another Strava request, so weather, analysis
or import can be recovered while Strava is cooling down. Once saved processing
is complete, the button resumes an unfinished sync or checks for new activities.
A Strava countdown disables only an action that would call Strava. Successful
weather and analysis batches continue automatically without button presses.

While any sync, activity import, weather or analysis job is running, the page
polls local status once per second. This includes an import already running when
the page opens. Saved chart data and coverage counts refresh every five seconds
during processing and when a stage finishes. Polling never launches remote work.
