# Running Data Visualizer

### Plots Strava activities with historical Open-Meteo weather

![Example Graph](./Resources/Preview.png)

### SQLite migration

Activities still sync to JSON; weather and recovered race analysis are read from
SQLite by activity ID. Chart controls work locally; use **Sync Strava** to fetch
new activities. See [storage commands, provenance, and recovery](./docs/storage.md).

Large Strava updates save their progress; use **Resume Sync** to continue across
batches or rate-limit windows. See [sync and recovery details](./docs/sync.md).

Saved activities are automatically imported into SQLite after each sync batch.
If that local step fails, **Retry Activity Import** resumes it without calling
Strava. See [activity import details](./docs/activity-import.md).

Successful imports start weather processing, continuing automatically until done.
**Resume Weather** recovers interrupted work; see [weather automation](./docs/weather-automation.md).

Once weather is complete, local race analysis runs automatically. **Resume Analysis**
and **Retry Analysis** handle pending work independently; see [analysis automation](./docs/analysis-automation.md).

One workflow button shows the next available action, including connection and
recovery. It prioritizes unfinished saved processing before another Strava sync;
per-stage progress stays visible.

Selecting a chart point shows a local activity preview with its saved route,
primary photo, stats and weather. Your Strava profile can stay private. See
[activity preview details](./docs/activity-preview.md).

### Feature Ideas:

-   [x] Improve file structure
-   [x] Make dropdown menus more modular/OO
-   [x] Add support for other activity types
-   [ ] Replace massive JSON file with an actual database
-   [ ] Add an actual readme file with pictures, descriptions etc.
-   [ ] Allow for annotations based on season/injuries/PRs
