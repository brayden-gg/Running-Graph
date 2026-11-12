# Analysis after weather

Restart `node index.js` and refresh the page to use the updated workflow:
Strava download → local activity import → weather → local race analysis.
Activities still sync through JSON; changing the primary activity store is deferred.

After an import, a current weather cache starts analysis immediately. Otherwise,
the final successful weather batch starts it. Failed or unfinished weather leaves
analysis waiting. Analysis runs locally against the pinned calculator source;
it makes no Strava or weather requests and never downloads calculator code.

Analysis processes races continuously in internal batches of at most **25 races**.
Successful batches automatically continue until all eligible races are calculated.
**Continue Analysis** continues interrupted work; **Retry Analysis** retries errors
without repeating sync, import or weather. Automatic handoffs skip known failures.
Progress and errors are independent of the other stages. The chart reloads when
a worker finishes. Opening a page or polling status never launches processing.

`GET /sync-status` includes `analysisStatus`; `POST /process-analysis` starts a
local continuation after import and weather are complete. Status distinguishes
calculated races, eligible pending races and records needing input review. A
missing or modified pinned calculator source is reported separately; see
[analysis.md](analysis.md) for source preparation and diagnostic commands.

Successful results are reused when the activity version, weather row, prediction
code, calculation worker, pinned calculator and settings match. Workflow/status
code changes alone do not invalidate calculations. When changing calculation
semantics in the Python orchestration, increment `VERSION` in
`scripts/generate_analysis.py`. Changed inputs append new results and retain old
ones. All calculations remain unverified estimates.

The Python worker holds `data/analysis-backfill.lock`; duplicate workers fail
before calculating. The lock releases on process exit and status detects a
worker surviving a Node restart. Browser closure does not stop a worker. A Node
restart can interrupt the automatic weather-to-analysis handoff; use **Continue
Analysis** once weather finishes. Completed rows survive interruption, and the
each batch subprocess has a two-minute timeout. Keep one manual storage writer at a time.

Every nonempty batch retains its plan, full pre-batch SQLite backup, per-result
journal and final report in `data/analysis-jobs/`. No source JSON, prior analysis
or weather records are deleted or overwritten.

Continue Analysis and Retry Analysis are labels on the single workflow button.

## Verification

The earlier automation check completed 122 races and left two zero-distance
Merrimack entries blocked. Those entries have since been refreshed from Strava
with corrected distances of 1609.4 m and 400 m. All **124 races** now have current
calculations, with **zero pending or blocked**. The predictor update recalculated
results locally; all 240 previous analysis rows remain alongside 124 new versions.
Source snapshots and pre-batch SQLite backups preserve the prior data. No weather
requests were needed.

Zero-distance manual races now use a unique title prediction. Unmatched or
ambiguous titles have no analysis; the original division-by-zero results remain
archived and withheld.

Automated tests cover handoff ordering, cache compatibility, changed inputs,
blocked records, read-only status, duplicate worker locks, separate retries,
background polling and local-only execution.
