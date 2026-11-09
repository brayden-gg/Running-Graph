from datetime import datetime, timezone
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from storage import import_data, inspect_database
from weather import fetch_weather, frontend_weather, normalize, request_for, weather_history
from weather_backfill import backfill, backfill_plan, is_running, status


class WeatherTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.database = self.root / "data" / "running.sqlite3"
        self.activity = {"id": 11, "start_date": "2020-07-03T03:38:25Z", "start_latlng": [42.3, -71.1], "name": "Night run"}
        self.calls = 0

    def seed(self):
        for name, value in {"strava-data.json": [self.activity], "weather-data.json": [], "race-analysis.json": []}.items():
            (self.root / name).write_text(json.dumps(value))
        import_data(self.root, self.database, self.root / "archive")

    def response(self):
        request, _ = request_for(self.activity)
        return {"hourly_units": {"time": "unixtime", "temperature_2m": "°F", "apparent_temperature": "°F",
                                  "relative_humidity_2m": "%", "wind_speed_10m": "mp/h"},
                "hourly": {"time": [request["selected_hour"]], "temperature_2m": [70], "apparent_temperature": [72],
                           "relative_humidity_2m": [65], "wind_speed_10m": [5]}}

    def download(self, url):
        self.calls += 1
        return 200, json.dumps(self.response()).encode()

    def test_request_uses_utc_hour_and_explicit_units_and_model(self):
        request, error = request_for(self.activity)
        self.assertIsNone(error)
        self.assertEqual(request["parameters"]["start_date"], "2020-07-03")
        self.assertEqual(datetime.fromtimestamp(request["selected_hour"], timezone.utc).hour, 3)
        self.assertEqual(request["parameters"]["models"], "era5")
        self.assertEqual(request["parameters"]["temperature_unit"], "fahrenheit")
        self.assertEqual(request["parameters"]["wind_speed_unit"], "mph")

    def test_normalization_checks_units_missing_values_and_ranges(self):
        request, _ = request_for(self.activity)
        self.assertEqual(normalize(self.response(), request)["humidity"], 0.65)
        for variable, value in [("temperature_2m", None), ("relative_humidity_2m", 101), ("wind_speed_10m", -1)]:
            response = self.response()
            response["hourly"][variable] = [value]
            with self.assertRaises(ValueError):
                normalize(response, request)
        response = self.response()
        response["hourly_units"]["temperature_2m"] = "°C"
        with self.assertRaises(ValueError):
            normalize(response, request)
        response = self.response()
        response["hourly"]["time"] = []
        with self.assertRaises(ValueError):
            normalize(response, request)

    def test_cache_refresh_versions_raw_response_and_backup(self):
        self.seed()
        before = {p.name: p.read_bytes() for p in self.root.glob("*.json")}
        first = fetch_weather(self.database, 11, downloader=self.download)
        cached = fetch_weather(self.database, 11, downloader=self.download)
        self.assertTrue(cached["cached"])
        self.assertEqual(self.calls, 1)
        refreshed = fetch_weather(self.database, 11, refresh=True, downloader=self.download)
        self.assertEqual(self.calls, 2)
        self.assertEqual(len(weather_history(self.database, 11)), 2)
        self.assertNotEqual(first["weather_id"], refreshed["weather_id"])
        archive = Path(first["archive_directory"])
        self.assertTrue((archive / "response.json").is_file())
        self.assertEqual(inspect_database(archive / "database-before-fetch.sqlite3")["counts"]["weather"], 0)
        self.assertEqual(before, {p.name: p.read_bytes() for p in self.root.glob("*.json")})

    def test_changed_inputs_invalidate_cache(self):
        self.seed()
        fetch_weather(self.database, 11, downloader=self.download)
        self.activity["start_latlng"] = [43, -72]
        self.seed()
        result = fetch_weather(self.database, 11, downloader=self.download)
        self.assertFalse(result["cached"])
        self.assertEqual(self.calls, 2)

    def test_missing_location_makes_no_request(self):
        self.activity["start_latlng"] = []
        self.seed()
        result = fetch_weather(self.database, 11, downloader=self.download)
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(self.calls, 0)

    def test_429_stops_without_retry_and_preserves_previous_success(self):
        self.seed()
        fetch_weather(self.database, 11, downloader=self.download)
        calls = []
        def limited(url):
            calls.append(url)
            return 429, b'{"error":true,"reason":"Rate limit"}'
        result = fetch_weather(self.database, 11, refresh=True, downloader=limited)
        self.assertEqual(result["status"], "failed")
        self.assertEqual(len(calls), 1)
        self.assertEqual([r["status"] for r in weather_history(self.database, 11)], ["available", "failed"])

    def test_recent_dates_and_invalid_coordinates_are_unavailable(self):
        activity = {**self.activity, "start_date": "2026-11-07T03:00:00Z"}
        request, reason = request_for(activity, now=datetime(2026, 11, 8, tzinfo=timezone.utc))
        self.assertIsNone(request)
        self.assertIn("not ready", reason)
        self.assertIsNone(request_for({**self.activity, "start_latlng": [91, -71]})[0])

    def seed_multiple(self):
        self.seed()
        (self.root / "strava-data.json").write_text(json.dumps([
            self.activity, {**self.activity, "id": 22}, {**self.activity, "id": 33, "start_latlng": []}]))
        import_data(self.root, self.database, self.root / "archive")

    def test_backfill_bounds_and_resumes_without_duplicate_requests(self):
        self.seed_multiple()
        first = backfill(self.database, limit=1, downloader=self.download)
        self.assertEqual(first["processed"], 1)
        self.assertEqual(first["remaining"], 2)
        second = backfill(self.database, limit=10, downloader=self.download)
        self.assertEqual(second["results"], {"available": 1, "unavailable": 1})
        self.assertEqual(second["remaining"], 0)
        self.assertEqual(self.calls, 2)
        before = self.database.read_bytes()
        done = backfill(self.database, downloader=self.download)
        self.assertEqual(done["processed"], 0)
        self.assertEqual(self.database.read_bytes(), before)
        self.assertEqual(self.calls, 2)

    def test_backfill_stops_on_provider_failure_and_retries_only_on_resume(self):
        self.seed_multiple()
        failed = backfill(self.database, downloader=lambda url: (429, b'{"error":true}'))
        self.assertTrue(failed["stopped_on_error"])
        self.assertEqual(failed["requests"], 1)
        self.assertEqual(failed["remaining"], 3)
        resumed = backfill(self.database, limit=1, downloader=self.download)
        self.assertEqual(resumed["results"], {"available": 1})
        self.assertEqual([r["status"] for r in weather_history(self.database, 11)], ["failed", "available"])

    def test_backfill_spacing_and_one_shared_backup(self):
        self.seed_multiple()
        clock = [0]
        sleeps = []
        def sleep(seconds):
            sleeps.append(seconds)
            clock[0] += seconds
        result = backfill(self.database, limit=10, downloader=self.download, sleeper=sleep, monotonic=lambda: clock[0])
        self.assertEqual(sleeps, [1.0])
        archive = Path(result["archive_directory"])
        self.assertEqual(len(list(self.database.parent.rglob("database-before-backfill.sqlite3"))), 1)
        self.assertEqual(len(list(self.database.parent.rglob("database-before-fetch.sqlite3"))), 0)
        backup = archive / "database-before-backfill.sqlite3"
        self.assertEqual(inspect_database(backup)["counts"]["weather"], 0)
        for activity_id in [11, 22, 33]:
            self.assertEqual(weather_history(self.database, activity_id)[0]["provenance_json"]["database_backup"], str(backup))

    def test_backfill_dry_run_is_read_only_and_validates_limits(self):
        self.seed_multiple()
        before = self.database.read_bytes()
        result = backfill(self.database, dry_run=True)
        self.assertEqual(result["pending_requests"], 2)
        self.assertEqual(result["pending_unavailable"], 1)
        self.assertEqual(self.database.read_bytes(), before)
        self.assertFalse((self.database.parent / "weather-backfills").exists())
        for options in [{"delay": 0}, {"limit": 0}, {"delay": float("nan")}, {"limit": 4001}]:
            with self.assertRaises(ValueError):
                backfill(self.database, **options)

    def test_frontend_weather_by_id_and_stale_detection(self):
        self.seed()
        fetch_weather(self.database, 11, downloader=self.download)
        activities_file = self.root / "strava-data.json"
        activities_file.write_text(json.dumps([{"id": 22, "start_latlng": []}, self.activity]))
        before = self.database.read_bytes()
        result = frontend_weather(self.database, activities_file)
        self.assertEqual(result["weatherByActivityId"]["11"]["payload"]["temperature"], 70)
        self.assertEqual(result["weatherByActivityId"]["22"]["status"], "unavailable")
        self.assertEqual(self.database.read_bytes(), before)
        # Rename changes do not invalidate weather; input time/location changes do.
        activities_file.write_text(json.dumps([{**self.activity, "name": "Renamed"}]))
        self.assertEqual(frontend_weather(self.database, activities_file)["weatherInfo"]["available"], 1)
        activities_file.write_text(json.dumps([{**self.activity, "start_latlng": [43, -72]}]))
        result = frontend_weather(self.database, activities_file)
        self.assertEqual(result["weatherByActivityId"]["11"]["status"], "stale")
        self.assertEqual(result["weatherInfo"]["stale"], 1)

    def test_frontend_weather_handles_failure_and_prefers_cached_success(self):
        self.seed()
        activities_file = self.root / "strava-data.json"
        fetch_weather(self.database, 11, downloader=lambda url: (429, b'{}'))
        result = frontend_weather(self.database, activities_file)
        self.assertEqual(result["weatherByActivityId"]["11"]["status"], "missing")
        fetch_weather(self.database, 11, downloader=self.download)
        fetch_weather(self.database, 11, refresh=True, downloader=lambda url: (429, b'{}'))
        result = frontend_weather(self.database, activities_file)
        self.assertEqual(result["weatherByActivityId"]["11"]["status"], "available")

    def test_weather_status_is_read_only_and_duplicate_workers_are_locked(self):
        self.seed()
        before = self.database.read_bytes()
        self.assertEqual(status(self.database)["phase"], "pending")
        self.assertEqual(self.database.read_bytes(), before)
        self.assertFalse((self.database.parent / "weather-backfill.lock").exists())
        def download_while_locked(url):
            self.assertTrue(is_running(self.database))
            self.assertEqual(status(self.database)["phase"], "running")
            with self.assertRaisesRegex(ValueError, "already running"):
                backfill(self.database, downloader=self.download)
            return self.download(url)
        backfill(self.database, downloader=download_while_locked)
        self.assertFalse(is_running(self.database))
        self.assertEqual(status(self.database)["phase"], "current")


if __name__ == "__main__":
    unittest.main()
