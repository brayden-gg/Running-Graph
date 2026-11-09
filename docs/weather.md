# Historical weather: sample validation (step 4)

This adapter uses the [Open-Meteo Historical Weather API](https://open-meteo.com/en/docs/historical-weather-api).
Only explicit single-activity requests are enabled. There is no automatic or bulk
backfill and the frontend has not switched weather sources in this step.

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

Next review: inspect a few actual provider samples and confirm units/time
selection. A separately approved step will add a resumable, throttled backfill,
then wire ID-linked weather into the frontend and replace the remaining Dark Sky
routes and attribution. Temperature-adjusted analysis remains unverified until
recalculated with the replacement weather.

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
