# Historical weather: samples and resumable backfill

This adapter uses the [Open-Meteo Historical Weather API](https://open-meteo.com/en/docs/historical-weather-api).
Single-activity requests and an explicit resumable batch command are available.
The approved initial backfill is complete. The frontend now reads this weather by activity ID from SQLite.

```sh
python3 scripts/storage.py weather-fetch 3706182948
python3 scripts/storage.py weather-history 3706182948
# Optional: append a fresh retrieval, retaining every previous version.
python3 scripts/storage.py weather-fetch 3706182948 --refresh
python3 -m unittest discover -s tests -v
```

The activity must already exist in SQLite. Each request sends its start location
and UTC date to Open-Meteo. No Strava API calls or API keys are needed for the
noncommercial endpoint. Provider usage terms and attribution still apply; see
[Open-Meteo terms](https://open-meteo.com/en/terms).

## Model, timing, and units

- ERA5 is explicitly selected for a consistent model across the existing history.
  It is reanalysis (a reconstructed estimate), not a measurement at the runner's
  exact location. It has roughly 25 km grid spacing and about five days of delay.
- One UTC day's hourly data is fetched. Select the hour at or immediately before
  the activity start (0–59 minutes earlier). Both actual start and selected hour
  are recorded. No timezone guessing, interpolation, or whole-run average is used.
- API temperature and apparent temperature are explicitly requested in Fahrenheit;
  wind in mph. Response units are checked before accepting data. Relative humidity
  is converted from 0–100 percent to the app's existing 0–1 fraction.
- Recent dates, invalid coordinates, and absent locations are recorded as
  unavailable, with no network request. Recent dates can be retried later. Indoor
  activities without outdoor coordinates are not assigned guessed weather.

## Preservation and diagnosis

Each available, unavailable, or failed attempt appends a `weather` row with its
activity ID, provider, status, timestamp, and request provenance. A successful
cached result with the same start time/location and adapter version avoids a
network call. `--refresh` appends a version; it never replaces an existing row.
Failed attempts do not invalidate earlier successful cached weather.

Every noncached operation creates `data/weather-fetches/UNIQUE-DIRECTORY/` with:

- `request.json`: request inputs, activity hash, model, sampling method and units.
- `response.json`: exact provider response bytes, when a response was received;
  its hash is recorded in the request provenance.
- `database-before-fetch.sqlite3`: full database backup before inserting the row.
- `result.json`: resulting row ID and normalized data or failure reason.

The original JSON files, analysis records, existing weather rows, and all previous
archives remain intact. No schema change is required. HTTP failures (including
429), invalid units, missing hourly values, and timeouts are recorded as failed;
the CLI exits unsuccessfully and does not automatically retry. Run one storage
writer at a time, as with imports and migrations.

Sample validation and backfill are complete. The frontend uses ID-linked weather
and Open-Meteo attribution; remaining Dark Sky calls have been retired.
Temperature-adjusted analysis remains unverified until recalculated with the
replacement weather.

## Validated samples

These live responses passed unit, timestamp and required-field checks. This
validates the integration, not the exact weather experienced on the run.

| Activity ID | Start date (UTC) | Temperature | Feels like | Humidity | Wind |
| --- | --- | --- | --- | --- | --- |
| 3706182948 | 2020-07-03 | 74.3°F | 77.7°F | 82% | 9.0 mph |
| 6613223851 | 2022-01-31 | 23.6°F | 15.3°F | 51% | 4.8 mph |
| 8810860733 | 2023-04-01 | 39.0°F | 31.0°F | 92% | 11.7 mph |

The initial DNS and Python CA-bundle failures are retained as failed attempts.
The adapter now uses the OS CA bundle when Python has no default CA file;
certificate and hostname verification remain enabled.

## Step 5: resumable backfill

Inspect coverage without making requests, writing records, or creating files:

```sh
python3 scripts/storage.py weather-backfill --dry-run
```

After approving the transfer of activity dates and start coordinates to
Open-Meteo, run a bounded batch (100 activities by default):

```sh
python3 scripts/storage.py weather-backfill --limit 100
# The existing dataset fits in this explicitly larger batch:
python3 scripts/storage.py weather-backfill --limit 2075
```

Rerun the same command to resume. It skips successful weather cached for the
current start date/location and adapter version. Missing-location results are
also reused. Changed inputs become pending again. Recent dates become eligible
when ERA5's date availability permits; an earlier "archive not ready" result
does not permanently suppress them.

Requests are sequential, with at least one second between request starts.
`--delay` may increase spacing to as much as 60 seconds; the minimum is enforced.
A batch accepts at most 4000 activities. These bounds are below the provider's
[published limits](https://open-meteo.com/en/terms) for this dataset, but other
traffic using the same IP can also consume quota. Any HTTP/provider/validation
failure stops the batch immediately, without retrying. Wait for the applicable
limit to reset before resuming after a 429.

Each completed activity commits separately. Ctrl-C leaves completed records
intact. If interrupted between the commit and the progress log, the database
cache still allows the next invocation to resume correctly. A nonzero exit code
indicates a failed or interrupted batch.

Each nonempty batch creates `data/weather-backfills/UNIQUE-DIRECTORY/`:

- `plan.json`: all pending activity IDs, unavailable reasons, and batch settings.
- `database-before-backfill.sqlite3`: one full pre-batch backup, shared by all
  writes in this batch instead of a full copy per activity.
- `events.jsonl`: flushed progress records with activity ID, weather row ID,
  status and the per-attempt archive path.
- `result.json`: final counts and pending work after completion or Ctrl-C.

The per-attempt `weather-fetches` directories still retain raw responses,
request inputs and hashes. Their provenance points to the shared batch backup.
Standalone `weather-fetch` keeps its own pre-fetch database backup as before.
Nothing is deleted or pruned. Use one storage writer at a time.

The initial bulk execution was blocked by automatic approval review. The user
then explicitly approved sending the activity start dates and coordinates to
Open-Meteo, and the backfill completed successfully.

Final coverage: **2075 activities**, **1510 with weather** (3 original samples
plus 1507 new downloads), **565 unavailable because no usable location exists**,
and **zero pending**. There were no backfill request failures. The two earlier
sample environment failures remain preserved in history.

The completed run is in
`data/weather-backfills/20261109T030730Z-74cdad97976a/`. Its `verification.json`
records successful checks of all 1510 raw response hashes, normalization and UTC
hour selections, source-file hashes, database integrity, the pre-batch backup,
and preservation of all preexisting records including 118 race analyses.
Repeating the backfill was verified to make no requests or writes when coverage
is complete. Historical weather is now displayed through ID lookups; analysis recalculation
remains a separately reviewed step.


## Step 6: frontend weather connection

Restart `node index.js` and refresh the page to load this change. `/getData` reads
cached weather and analysis using the read-only `frontend-data` command. Browsing
makes no weather-provider requests. Activity synchronization still uses the JSON
activity file, and a new activity needs an import and weather retrieval before
it has cached weather. Import and bounded weather processing are now connected;
see [weather-automation.md](weather-automation.md).

Weather follows activity IDs through filtering and reordering. The reader checks
the recorded request signature against the current activity's start date and
coordinates. Changed inputs are marked stale until retrieved again. A failed
refresh does not hide an older successful result for unchanged inputs. The
frontend checks required numeric values and units before plotting or formatting.
Unavailable weather has an explicit message and is omitted from weather axes.

The compact local activity preview shows saved weather values. The detailed
provider timestamp is retained in the weather data rather than displayed beneath
the card. The page links to Open-Meteo for attribution. The former Strava iframe
has been replaced; see [activity-preview.md](activity-preview.md). Recovered race
calculations retain their unverified labels.

The original weather JSON, all SQLite records, and all archives remain intact.
Old positional repair routes are disabled to prevent their array slicing from
altering archived source data. There are no remaining runtime Dark Sky calls.


## Automatic processing after import

The server now starts bounded weather processing after successful activity
imports. See [weather-automation.md](weather-automation.md) for the independent
Resume/Retry Weather controls, worker locking, current coverage and provider
request behavior. Analysis automation remains a separate next step.
