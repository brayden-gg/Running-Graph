# Backend race analysis (step 8)

Race calculations run locally, keyed by activity ID, independently of any open
browser tab. Only imported `Run` activities with `workout_type = 1` are eligible.
Analysis runs automatically after imported activities finish weather processing;
page loads and status checks never start jobs. See [analysis automation](analysis-automation.md).

## Commands

```sh
python3 scripts/storage.py analysis-status
python3 scripts/storage.py analysis-backfill --dry-run
python3 scripts/storage.py analysis-backfill --limit 10
python3 scripts/storage.py analysis-history 8903630679
python3 scripts/storage.py analysis-preview 8903630679 --hills 100
```

Repeat the batch command to resume. Completed results are cached by activity
version, weather row, calculator source, prediction/adapter code hashes and
settings. Changed inputs make a new result pending; old results remain intact.
The default batch limit is 10, maximum 500. Failed calculations stop the batch;
an explicit rerun retries pending work. Ctrl-C preserves completed rows and
allows resumption.

`analysis-preview` calculates one imported race with a hypothetical ascent and
descent in feet. It is read-only and does not append results. The frontend's
custom climbing control uses this backend preview endpoint. Opening a race
displays cached values without contacting a calculator website.

## Calculator source and compatibility

The old Runworks PHP endpoint now redirects to a
[static calculator archive](https://www.runworks.com/calculator.html). The archive
publishes a [client-side port](https://www.runworks.com/calculator.js) of its
original calculator. This app caches that source under
`data/calculator-sources/SHA256/calculator.js` and verifies its exact hash before
execution. The pinned hash is:

`15bc883b5b212cb68ed0aebd5276c8f967b23cd9fc3de65a2143945bc849b6d0`

For a fresh checkout, explicitly prepare the pinned source once:

```sh
python3 scripts/storage.py analysis-source
# Or copy a previously downloaded original without network access:
python3 scripts/storage.py analysis-source --file /path/to/calculator.js
```

If the remote source changes, this command refuses it; review the new version
before changing the pin. The source is kept in private local data with its URL,
hash and timestamp, not copied into this repository. Node executes it in a
separate process with VM time limits, no injected `require`/filesystem/network
APIs, and dynamic code generation disabled. VM isolation is not a general
security boundary; the source remains a reviewed and hash-pinned dependency.
Calculation jobs themselves require no network access and send no activity data
to Runworks or Open-Meteo.

Structured output blocks replace the former browser HTML-table parsing. The
existing distance/time prediction functions, unit conversions, assumed equal
ascent/descent and legacy `Time.toString()` rounding are preserved. Testing
against the recovered data reproduced all six displayed equivalent distances
and flat-course times exactly for all **116 usable legacy records**. This is a
compatibility check, not proof of physiological accuracy.

## Inputs, missing data, and status

- Saved `original` fields contain the inferred race name/distance/time. The
  generation provenance also records calculator inputs and their code hashes.
  Inferred event distance, description-derived time and elevation assumptions
  still need human review; generated rows remain `unverified` estimates.
- Zero-distance manual races use title matches from `commonEvents`. A unique
  highest match supplies the event distance; absent or tied matches leave analysis
  missing. Positive recorded distances retain the existing predictor behavior.
  Inferred distances are marked `text_prediction` in provenance. Legacy results
  produced by the zero-distance division bug remain archived and are withheld.
  The two Merrimack activities were refreshed from Strava after their correction
  to 1609.4 m and 400 m; both now have current analysis.
- Temperature adjustments use the linked Open-Meteo apparent temperature and
  record the exact weather row ID. If weather is unavailable, temperature fields
  remain missing; base and hill-adjusted estimates can still be produced.
- The legacy calculator rejects exactly 0°F. This case is explicitly marked
  unsupported, with temperature-adjusted fields omitted.
- Temperature-adjusted chart axes no longer substitute unadjusted results when
  temperature calculations are missing.
- A failed attempt does not hide a previous successful result for the same
  activity version. Changed activity data or a newer weather version withholds
  stale generated results until they are recalculated.

## Preservation and inspection

Each batch creates `data/analysis-jobs/UNIQUE-DIRECTORY/` containing:

- `plan.json`: pending activity IDs, inputs, cache signatures and warnings.
- `database-before-generation.sqlite3`: full pre-batch database backup.
- `events.jsonl`: flushed per-activity completion/failure records.
- `result.json`: counts, errors, interruption status and remaining work.

Every completed or failed attempt appends a `race_analysis` row with its source
and inputs. Each row commits independently. Neither old analyses nor JSON files
are deleted or overwritten by analysis generation. A process killed between a
row commit and a log write resumes correctly from the database cache.

The first batch completed **120 analyses**, with **2 blocked** for zero distance.
All **118 recovered analyses** remain alongside those new rows. **49** generated
results include temperature adjustments; **71** lack weather and omit those
fields. No weather or Strava requests were made during generation. Re-running
the completed batch is a no-op until inputs or calculation code change.

The batch is archived under `data/analysis-jobs/20261109T043443Z-e50fc75335d4/`.
Its `verification.json` records source-file preservation, unchanged previous
database rows, compatibility comparisons, complete cached coverage for eligible
inputs and database integrity. Local hill preview and frontend lookup were also
verified without database writes.

The original `/runCalc/:query` HTML proxy is retired with HTTP 410. The frontend
uses `/analysis/:id/hills/:hills` for local previews, with validated IDs and
nonnegative climbing values. All other results come from the read-only
`/getData` lookup.
