# SQLite migration and frontend data

The Express app still reads activities from the original JSON file.
It reads weather and recovered race analysis from SQLite by activity ID. SQLite activity
storage has not yet replaced Strava's JSON synchronization.
Step 2 imported activities. Step 3 recovers uniquely matched race analysis from
the archived source files. Historical weather is backfilled and connected to the frontend.

## Commands

Run from the project directory with Python 3 (no third-party packages required):

```sh
python3 scripts/storage.py import
python3 scripts/storage.py inspect
python3 scripts/storage.py history 8903630679
python3 -m unittest discover -s tests -v
node --test tests/*.test.js
```

Import creates `data/running.sqlite3` and a unique directory in `data/archive/`.
It makes no network requests. Stop the Node server while taking an import so
JSON writes don't race with the snapshot. Run one importer at a time.

Every import:

1. Validates the activity array, rejecting missing/invalid IDs and duplicates.
2. Copies the exact bytes of all three JSON files and the pre-repair backup,
   when present, to a new archive directory. No source files are edited.
3. Records SHA-256 hashes, sizes, timestamp, and source location in a manifest.
4. Backs up an existing SQLite database inside that same archive directory.
5. Inserts activities, versions, and source order in one transaction. A failed
   transaction rolls back; its source snapshots remain available for diagnosis.

Reimporting unchanged activities does not duplicate activities or payload
versions. Each execution adds an import-history entry. Changed activity payloads
create additional versions; old versions remain. Activities absent from a later
import remain in the database. There is no automatic deletion or pruning command.

## Schema and provenance

`scripts/schema.sql` is the versioned schema, currently version 1. Unknown schema
versions are rejected rather than automatically altered.

| Table/view | Purpose |
| --- | --- |
| `activities` | Stable Strava activity IDs and their first import |
| `activity_versions` | Complete JSON payloads identified by ID and payload hash |
| `import_runs`, `import_sources` | Import history, snapshot paths, source hashes |
| `import_activities` | Exact activity version and array index for each import |
| `current_activities` | Latest imported version per activity, retaining absent IDs |
| `weather` | Versioned ID-linked Open-Meteo results and retrieval attempts |
| `race_analysis` | Recovered analysis with source evidence; calculations remain unverified |

The original source snapshots preserve original formatting and all weather and
analysis entries, including unmatched placeholders. The SQLite payload preserves
the complete activity object semantically. Recovering a record's identity does
not establish that its old weather-adjusted calculations were correct.

The `inspect` command checks database integrity, foreign keys, and archived source
hashes. It exits with a failure status if any of these checks fail. It does not
contact Strava, repair records, or alter the database. Absolute archive paths are
stored for traceability; moving the project requires updating the path strategy
in a future migration (or keeping the archives at their recorded paths).

## Export and recovery

Export a specific import in its original activity order to a **new** file:

```sh
python3 scripts/storage.py export --import-id 1 --output /tmp/activities-import-1.json
```

Export the latest known version of every activity, ordered by ID:

```sh
python3 scripts/storage.py export --output /tmp/activities-latest.json
```

Export refuses to overwrite any existing destination. It does not replace the
app's source files. For byte-for-byte recovery, use the archived original rather
than the JSON export.

An existing database's pre-import backup is named
`database-before-import.sqlite3` inside that import's archive directory. Inspect
it without changing the active database:

```sh
python3 scripts/storage.py --database data/archive/IMPORT-DIRECTORY/database-before-import.sqlite3 inspect
```

For recovery, first copy a selected backup to a **new path**, then inspect it
with `--database`. Review it before deliberately switching any live application
to that database. Keep the original database and archives.

The whole `data/` directory is ignored by Git because it contains private
activity data. These local snapshots protect against migration mistakes, not
loss of the device or folder. Copy `data/` and the original JSON files to your
normal external backup location for that protection. No retention policy is
applied by these tools.

## Review checkpoint

The frontend analysis connection was moved ahead of weather replacement because
positional JSON lookups displayed race results on easy runs and workouts. Later,
separately reviewed steps will add a weather provider and move activity writes
to SQLite. New activity changes still need an explicit import to enter SQLite.

## Step 3: recovering race analysis

```sh
python3 scripts/storage.py migrate-analysis --import-id 1 --dry-run
python3 scripts/storage.py migrate-analysis --import-id 1
python3 scripts/storage.py analysis-history 8903630679
```

Node is required for this step. The matcher runs the existing `predictDistance`
and `predictTime` functions from `public/script.js` in an isolated context,
together with `public/time.js` and `public/commonEvents.js`. It does not launch
the frontend or contact any API. Code hashes are recorded in the migration plan.
If the function boundaries change, the matcher stops for review.

The selected import supplies both activity and analysis snapshots. Their hashes
and the activity versions are verified before matching. Current live JSON files
are not used. Omitting `--import-id` selects the latest completed import.

A record is linked only if its saved `original.name`, `original.distance`, and
`original.elapsed_time` exactly match one activity's name and predicted values,
that activity is marked as a race, and no other eligible analysis record claims
the same ID. There is no positional or fuzzy matching. Unmatched, ambiguous,
invalid, and conflicting records are left unlinked. "Not a race" placeholders
are not assigned to individual activities.

`toFlat`, `to60`, and `toFlat_and_to60` must have positive finite values. Legacy
`{"value": number}` wrappers (including `original.elapsed_time`) are normalized
to numbers for matching and in the database copy;
the original record remains intact in the source archive. Other fields are
preserved. This migration recovers identity, not calculation correctness:
all linked records have `status = 'unverified'` and `weather_id = NULL`.
Temperature-adjusted values need recalculation after trustworthy weather is
available.

Each applied migration creates `data/analysis-migrations/UNIQUE-DIRECTORY/`:

- `plan.json`: a decision for every source index, candidate IDs, matcher hashes,
  counts, and races lacking a match. The source archive holds the raw records.
- `database-before-migration.sqlite3`: a full pre-migration backup.
- `result.json`: inserted/skipped counts, written after the transaction commits.

A plan without a result indicates an interrupted or failed run; use
`analysis-history` and `inspect` to check database state before retrying. Inserted
rows carry a deterministic migration key, so rerunning the same recovery skips
existing records. Different source data or prediction logic creates additional
versions and never overwrites old analysis. There is no schema change in step 3.

The dry run makes no files or database changes. Applied migrations retain their
plans and backups, including attempts that fail during the transaction. Run only
one importer/migrator at a time. `inspect` checks core source snapshots and SQLite
integrity; use `analysis-history` to examine analysis provenance and its report
directory.

## Frontend analysis connection

Restart `node index.js` and refresh the browser after this change. Python 3 must
be available on the Node process's PATH. `server/analysisStore.js` runs the
read-only `frontend-data` command with a timeout; no additional packages or
database writes are needed to serve analysis.

`/getData` returns `analysisByActivityId`, `analysisInfo`, `weatherByActivityId`,
and `weatherInfo` instead of the legacy positional arrays. The browser attaches analysis only when both the ID matches and
the activity is a run classified as a race. The reader also compares the live
activity payload hash to the version used during recovery. Changed versions are
withheld until reimported and reviewed. Missing analysis stays missing.

The page labels recovered calculations as unverified and reports missing/stale
analysis. If SQLite or Python is unavailable, activities still load, with an
explicit warning and no fallback to positional analysis. Sync refreshes the
chart and ID lookups. Browser-driven analysis generation from array lengths is
removed, and `/updateRaceAnalysis` returns HTTP 409 without modifying files.
Generating new analysis by ID is documented in [analysis.md](analysis.md).

Weather is now attached by activity ID. Start-date or start-location changes
withhold cached weather until refreshed; renaming an activity does not invalidate
weather. Missing, unavailable and stale records remain explicit. There is no
fallback to the original weather array.

Weather commands, completed backfill coverage, and the frontend connection are
documented in [weather.md](weather.md). Positional `/delete/:until` and
`/reloadAtIndex/:index/:runId` commands now return HTTP 409 without modifying files.
The retired `/weather/:loc` route returns HTTP 410 without making a request.
Activity refresh by ID and analysis recalculation remain later steps.


## Step 7: browsing and explicit synchronization

Opening the page reads `/getData` and `/sync-status` only. It never calls Strava
or Open-Meteo automatically. Filters, axes, activity type and trend lines redraw
from the loaded dataset without navigation or fetches. Control choices remain
in the URL using `history.replaceState`, so bookmarked views still work. Invalid
regular expressions show an error while retaining the previous chart. Each axis
keeps independent distance options instead of mutating shared metric definitions.

**Sync Strava** explicitly invokes the update endpoint in bounded, resumable
batches. The button becomes **Resume Sync** when work remains and is disabled
while syncing; the server also rejects overlapping updates. Local status polls
show listing/download progress. A fully completed sync reloads cached data and
records its completion time in a new `data/sync-history/RUN-ID.json` file. This time
survives a server restart. Existing datasets do not acquire a fabricated previous
sync time: the page reports no recorded successful sync until one completes.

Failed, partial, or rate-limited updates do not advance the last successful time.
The page can reload partial saved downloads, retains its existing chart if that
reload fails, and does not retry automatically. HTTP 401 shows a **Connect
Strava** button; browsing no longer redirects to authorization. Connection only
begins when that button is clicked. HTTP 429 displays a rate-limit message.

Before any successful or partial sync replaces `strava-data.json`, its exact
previous bytes are copied to `data/activity-sync-snapshots/UUID.json`. The updated
file is then written via a temporary file and rename. Snapshots and sync history
are never automatically deleted. No source files, database records, or real
Strava data were changed during step 7 verification; API behavior was mocked.

Strava sync updates JSON activities and then attempts local SQLite import. Import
can be retried independently without making more Strava requests; see
[activity-import.md](activity-import.md). Weather now runs in bounded background
batches after import. Local analysis follows completed weather, with recovery on the same workflow button. Backend
generation is resumable by activity ID; see
[analysis.md](analysis.md) for input review, source pinning and recovery commands.

Strava discovery and downloads also persist their checkpoints across rate-limit
windows and server restarts. See [sync.md](sync.md) for request bounds, timestamp
handling, receipt replay, file integrity and recovery details.


## Weather pipeline handoff

A successful activity import now starts a bounded background weather batch.
Weather progress and failures are independent of Strava/import, with Continue/Retry
Weather labels on the single workflow button. See [weather-automation.md](weather-automation.md). This does
not change the current JSON-to-SQLite activity workflow; SQLite-primary storage
remains deferred. Analysis now follows weather; see [analysis-automation.md](analysis-automation.md).
