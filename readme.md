# Running Data Visualizer

Plot Strava activities against pace, distance, weather, kudos, private-note
presence and other metrics. Selecting a point opens a local preview with its
saved route, primary photo, splits and race analysis.

## Run

```sh
node index.js
```

Open `http://localhost:3000`. Node dependencies must be installed, and `python3`
must be available for SQLite storage, weather and analysis. Keep your existing
private `config.json` and data files; neither belongs in version control.

## Sync and recovery

One button shows the next action: Sync Strava, Resume Sync, Connect Strava, or
Continue/Retry for import, weather or analysis. Saved local work takes priority
over another Strava request. During a rate-limit pause, the page shows the known
reset time and a local countdown. Sync never resumes automatically.

Each Strava batch saves its downloads and imports them into SQLite. Weather
processing then runs with request throttling, followed by local race analysis.
Both continue through successful internal batches automatically. Errors and
interruptions retain completed work and make recovery available on the same
button. Status updates every second during processing; chart data refreshes
every five seconds and when stages finish.

Activities still sync through JSON. Weather and analysis are linked in SQLite by
Strava activity ID. Backups, source snapshots, previous versions and calculation
provenance are retained. The local preview works with a private Strava profile;
currently it uses the saved primary photo rather than downloading a full gallery.

## State/country mileage game

The **Year-to-date State/Country Points** axis counts each place's cumulative
mileage digits (1 point at 1 mile, 2 at 10, 3 at 100, etc.), resetting each local
calendar year. US states count separately; other countries count as a whole.
Starting locations are looked up locally, and uncertain totals are marked
partial. Select a run to review or correct its scoring location.
See [scoring rules, boundary setup and corrections](docs/state-country-points.md).

## Documentation

- [Storage, preservation and recovery](docs/storage.md)
- [Sync checkpoints and rate limits](docs/sync.md)
- [Activity import](docs/activity-import.md)
- [Weather processing](docs/weather-automation.md)
- [Race-analysis processing](docs/analysis-automation.md)
- [Activity preview](docs/activity-preview.md)

## Checks

```sh
node --test tests/*.test.js
python3 -m unittest discover -s tests
```

The tests use fixtures and mock remote APIs. They do not sync your real activities.

Remaining enhancements include enriching legacy summary activities, refreshing
edited activities by ID, full photo galleries, and making SQLite the primary
activity store.
