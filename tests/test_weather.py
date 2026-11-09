from datetime import datetime, timezone
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from storage import import_data, inspect_database
from weather import fetch_weather, normalize, request_for, weather_history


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


if __name__ == "__main__":
    unittest.main()
