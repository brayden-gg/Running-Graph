# Automatic activity import

Restart `node index.js` and refresh after this change. Each Sync/Resume batch
attempts to import saved activity JSON into SQLite after Strava processing, even
if Strava stopped with a rate-limit error or partial progress. Successful import
hands off to continuous weather processing, then local race analysis. See [weather-automation.md](weather-automation.md).

## Separate sync and import stages

- Strava sync retains its existing checkpoint, download receipts, request budget,
  and successful-sync timestamp semantics.
- A local import runs after the sync engine has merged completed downloads into
  `strava-data.json`. Even an unchanged or discovery-only batch checks whether
  earlier saved activities still need import.
- The page reports activity-import status separately. A failed import does not
  turn successful Strava downloads into a failed remote sync or discard partial
  downloads. An HTTP 429 still reports Strava's rate limit independently of the
  import outcome.
- **Retry Import** calls `POST /import-activities` without making Strava
  requests. It can import an existing local backlog before another remote sync.
- The server serializes sync and import work in this instance, and repeated
  local import requests share one subprocess. Use one storage writer at a time.

Status is reconstructed from the live activity-file hash and latest committed
import metadata. After a restart, an uncommitted/failed import remains pending;
an already committed import is recognized as current. No in-memory success flag
is required for resumption.

## Preservation and no-op retries

`sync-import` reuses the original validated, transactional importer. Changed
input creates a new exact-byte source archive and full pre-import database
backup under `data/archive/`. It then appends import history and only inserts
missing activity IDs/payload versions. Previous versions, original files, weather
and race analyses remain intact. No deletion or retention policy is applied.

An unchanged activity-file hash skips the import completely: no new database
rows, archive directory or backup are created. This freshness check is distinct
from the full integrity checks offered by `inspect`.

Unlike the historical `import` command, automatic activity import only requires
`strava-data.json`. The old weather/analysis JSON files and pre-repair backup are
copied if present. Their raw bytes are retained but unrelated invalid legacy
weather/analysis contents do not block activity import. The manifest identifies
the operation as `activities-only`.

The input is still validated for duplicate/missing IDs, API error objects and an
empty dataset. A known full-detail version (`resource_state: 3`) cannot be
replaced with an explicit summary (`resource_state: 2`); import fails with the
full version retained. Existing legacy summary records remain preserved and may
be enriched in a later detail-repair workflow. Unknown legacy detail-state values
are preserved rather than invented.

## Commands and diagnosis

```sh
# Read-only freshness check; does not import or make network requests.
python3 scripts/storage.py import-status
# Retry local import without syncing Strava.
python3 scripts/storage.py sync-import
# Check database integrity, relationships and archived hashes.
python3 scripts/storage.py inspect
```

The Node bridge is `server/activityImport.js`; it uses Python 3 from PATH with a
two-minute process timeout and no third-party packages. If Python or SQLite is
unavailable, the page keeps downloaded activities and offers Retry Import on the workflow button.
Validation/schema errors must be resolved before retrying. The database
transaction rolls back on failure; any already-created source snapshots remain.
If a process is interrupted after commit but before returning its result, the
next retry detects the committed source hash and becomes a no-op.

The importer itself makes no provider requests. After it returns successfully,
the server may start the independent weather worker. Missing weather remains
explicit until processed; missing or stale race analysis awaits the next stage.

## Verified local backlog

This change imported **94 additional detailed activities**, bringing the database
from **2,075 to 2,169 activities**, with **94 new payload versions**. The original
2,075 activity/version records, all weather and analysis rows, and source files
were retained. A repeated import was verified to make no database or archive
changes. The import backup and snapshots are under
`data/archive/20261109T060542Z-6895ead2f95b/`.

The current dataset also contains **127 legacy summary records** inherited from
the original import. They were retained, not newly downloaded or converted into
full-detail records. This operation made no Strava requests.

When geographic boundaries are installed, activity import also caches new or
changed running start locations locally for the [state/country points axis](state-country-points.md).
This uses its own append-only cache and makes no external requests.
