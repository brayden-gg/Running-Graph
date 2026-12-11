# Year-to-date state/country points

Choose **Year-to-date State/Country Points** on either chart axis. Scores are
computed from all saved running activities before chart filters, in chronological
order. Filtering the chart does not remove mileage from the game totals.

The **Year-to-date Mileage at Current Place** axis shows that run's location
bucket in miles instead of points. For example, MA 5 miles → RI 2 miles → MA
3 miles gives values 5, 2, 8. It resets each local calendar year, and runs without
assigned locations are omitted. Its tooltip includes the place, e.g. `RI: 2.0 mi`.

## Rules

- Each of the 50 US states is a separate bucket. Outside the US, use one bucket
  per country; provinces and foreign states are not separate buckets.
- Assign the entire recorded distance to the run's **starting point**.
- Sum distances in meters without rounding individual runs. One mile is
  1609.344 meters. A place earns 0 points below 1 mile, 1 at 1 mile, 2 at
  10 miles, 3 at 100 miles, 4 at 1,000 miles, and so on.
- Add the bucket scores after each run; reset on January 1 using the activity's
  local start date. If the local date is absent, use its saved IANA timezone.
  Runs with no usable date/timezone are reported, rather than assigned a guessed
  calendar year. Tied timestamps use activity ID as a stable tiebreaker.
- An unassigned positive-distance run adds no confirmed points and marks subsequent
  scores for that year **partial**. Zero-distance activities add no mileage.
  When the points axis is selected, the tooltip shows the cumulative score and
  location score compactly, for example `7, RI: 2`; the chart status reports omitted
  runs when this axis is selected.

For example: 1,050 miles in Massachusetts + 18 in New York + 5 in Canada gives
4 + 2 + 1 = **7 points**. A later run crossing a border remains entirely in the
starting location's bucket.

## Offline lookup and sources

The lookup runs in Python using point-in-polygon checks, including holes and
separate islands. It checks detailed US states first, then country polygons.
Coordinates never leave the computer for this lookup. There is no geocoding API,
API key, quota, or per-run network request.

The installed sources are:

| Boundary data | Source | Download SHA-256 |
| --- | --- | --- |
| Census TIGER/Line 2025 states | [Census state files](https://www2.census.gov/geo/tiger/TIGER2025/STATE/) | `59a220888a8d9be8117c4fcd38f542bd02d81abf0d198c78113595ad540dd957` |
| Natural Earth 1:10m countries, 5.1.1 | [Natural Earth countries](https://www.naturalearthdata.com/downloads/10m-cultural-vectors/10m-admin-0-countries/) | `ce1ac7036499a0edd641fbc093cd209a98f96a49d2eca8480aaacad35138a7f6` |

Natural Earth uses its country definitions, including some dependent territories,
and de facto boundaries. These are not legal boundary determinations. Country
coastlines are generalized, so points on small islands or close to shore may be
unassigned. D.C. and US territories are not automatically counted as states.
Missing coordinates, points on boundaries, multiple matching regions, and points
outside the source polygons are flagged. The lookup never chooses the nearest
state or country as a substitute.

## Review and correction

Select a run, open **Correct scoring location**, choose its state/country and
press **Save location**. The graph recalculates immediately. This also lets you
assign manual or indoor runs that have no GPS start point. Choose **Use starting
point automatically** to clear the correction and use the cached lookup again.

Corrections are linked to the activity ID and starting coordinates. Changing a
run's starting coordinates invalidates its previous lookup and correction; a
subsequent import processes the new point. Changing its date or distance
recalculates the score without needing a new geographic lookup.

## Preservation and recovery

Geographic data is separate from the original JSON and main SQLite database:

- `data/geography/locations.sqlite3` stores boundary dataset versions, append-only
  assignments and correction history. Assignments are cached by activity ID,
  normalized starting coordinates and boundary/algorithm version.
- `data/geography/boundaries/SHA256.zip` preserves exact downloaded boundary
  sources. Modified source files are rejected; old versions are never overwritten.
- `data/geography/backups/` holds a full cache backup before each backfill,
  correction or boundary setup change.

Read endpoints never create assignments or make network requests. Activity import
processes newly added or changed starting points locally when a dataset is
installed. An unavailable geographic cache does not discard imported activities
or block weather/analysis. Geographic data and backups live in the ignored
`data/` directory; copy that directory with your other backups.

Initial setup for a new checkout (no extra Python dependencies):

```sh
mkdir -p data/geography/sources
curl -sSL --fail https://www2.census.gov/geo/tiger/TIGER2025/STATE/tl_2025_us_state.zip -o data/geography/sources/tl_2025_us_state.zip
curl -sSL --fail https://naciscdn.org/naturalearth/10m/cultural/ne_10m_admin_0_countries.zip -o data/geography/sources/ne_10m_admin_0_countries.zip
python3 scripts/geography.py prepare --states data/geography/sources/tl_2025_us_state.zip --countries data/geography/sources/ne_10m_admin_0_countries.zip
python3 scripts/geography.py backfill
```

Local maintenance:

```sh
# Read cached assignments and correction options (no writes):
python3 scripts/geography.py frontend
# Fill missing assignments from installed sources (no network):
python3 scripts/geography.py backfill
# Correct one saved run; replace the example activity ID:
python3 scripts/geography.py override 123456789 --place US-MA
python3 scripts/geography.py override 123456789 --clear
```

Preserve the entire geography directory before repairs. Re-run backfill to resume
interrupted work; each completed assignment commits independently. Repeated
backfill is a no-op. Geometry behavior changes require incrementing `VERSION`
in `scripts/geography.py`; changed source checksums create a new dataset version.
The existing main SQLite schema and Strava source files are unchanged.
