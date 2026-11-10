# Local activity preview

Selecting a point on the chart now displays the map-first preview from the
approved mockup, instead of Strava's public iframe. The title, local start time,
distance, moving/elapsed time, pace, elevation and weather come from the saved
activity. Existing descriptions, splits and race-analysis controls remain below.
Your Strava profile can stay private.

The saved route is decoded locally and drawn with Leaflet 1.9.4. Street-map tiles
load from Esri with attribution. The tile requests identify the geographic area
being viewed; the route line itself stays in the browser. If the map library
cannot load, a local route-only diagram remains available. Missing routes are
not invented, including for manual activities.

Gallery thumbnails switch between the route and available saved photos. The
current activity-detail imports contain the primary photo in multiple sizes;
these are treated as one photo, using the largest available size. Full Strava
photo galleries are not downloaded in this step. Missing or expired images show
a message and a View on Strava link. Selecting an activity does not call the
Strava API or change any imported data.

Files: `public/activityPreview.js`, `public/activityPreview.css`, and the activity
selection integration in `public/script.js`. The map library is pinned in
`public/index.html`. Refresh the page to load the changes.

Tests cover polyline decoding, malformed routes, fallback diagrams, escaped
activity names, safe photo URLs, primary-image deduplication, gallery switching,
image/tile errors, map cleanup, and the chart-detail integration.
