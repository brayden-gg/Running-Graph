# Running Data Visualizer

### Uses the Strava and Darksky APIs to plot various metrics

![Example Graph](./Resources/Preview.png)

### SQLite migration

Activities still sync to JSON; weather and recovered race analysis are read from
SQLite by activity ID. Chart controls work locally; use **Sync Strava** to fetch
new activities. See [storage commands, provenance, and recovery](./docs/storage.md).

### Feature Ideas:

-   [x] Improve file structure
-   [x] Make dropdown menus more modular/OO
-   [x] Add support for other activity types
-   [ ] Replace massive JSON file with an actual database
-   [ ] Add an actual readme file with pictures, descriptions etc.
-   [ ] Allow for annotations based on season/injuries/PRs
