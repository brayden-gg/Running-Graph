# SQLite migration: step 2

The Express app still reads and writes the original JSON files. SQLite is an
additive migration copy for review, not the application's live storage yet.
No records are matched to weather or analysis in this step.

## Commands

Run from the project directory with Python 3 (no third-party packages required):

```sh
python3 scripts/storage.py import
python3 scripts/storage.py inspect
python3 scripts/storage.py history 8903630679
python3 -m unittest discover -s tests -p 'test_storage.py' -v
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
| `weather`, `race_analysis` | Empty ID-linked tables reserved for later migration |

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

Step 2 imports activities only. Later, separately reviewed steps will migrate
the matched analysis/weather, add a weather provider, and switch Express to
SQLite. Until then, new changes made by the running app require another explicit
import to appear in SQLite.
