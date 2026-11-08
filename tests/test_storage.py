import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location("storage", Path(__file__).resolve().parents[1] / "scripts" / "storage.py")
storage = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(storage)


class StorageTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.database = self.root / "data" / "running.sqlite3"
        self.archive = self.root / "data" / "archive"
        self.originals = [{"id": 22, "name": "Run", "unknown_field": {"nested": [1, "é"]}}, {"id": 11, "name": "Race"}]
        self.write_activities(self.originals)
        (self.root / "weather-data.json").write_text('[{"error":"No location data"}]')
        (self.root / "race-analysis.json").write_text('[{"error":"Not a race"}]')

    def write_activities(self, activities):
        (self.root / "strava-data.json").write_text(json.dumps(activities))

    def run_import(self):
        return storage.import_data(self.root, self.database, self.archive)

    def test_import_preserves_sources_and_exact_snapshots(self):
        before = {name: (self.root / name).read_bytes() for name in storage.SOURCE_NAMES}
        result = self.run_import()
        for name, raw in before.items():
            self.assertEqual((self.root / name).read_bytes(), raw)
            self.assertEqual((Path(result["snapshot"]) / name).read_bytes(), raw)
        report = storage.inspect_database(self.database)
        self.assertTrue(report["ok"])
        self.assertEqual(report["counts"]["activities"], 2)
        self.assertEqual(report["counts"]["weather"], 0)
        self.assertEqual(report["counts"]["race_analysis"], 0)

    def test_repeat_import_deduplicates_versions_and_backs_up_database(self):
        self.run_import()
        second = self.run_import()
        report = storage.inspect_database(self.database)
        self.assertEqual(report["counts"]["activity_versions"], 2)
        self.assertEqual(report["counts"]["import_runs"], 2)
        backup = Path(second["snapshot"]) / "database-before-import.sqlite3"
        self.assertEqual(storage.inspect_database(backup)["counts"]["import_runs"], 1)

    def test_changed_records_keep_old_version_and_absent_activities(self):
        self.run_import()
        changed = {**self.originals[0], "name": "Corrected run"}
        self.write_activities([changed])
        self.run_import()
        records = storage.history(self.database, 22)
        self.assertEqual([r["payload_json"]["name"] for r in records], ["Run", "Corrected run"])
        self.assertEqual(storage.inspect_database(self.database)["counts"]["activities"], 2)
        output = self.root / "latest.json"
        storage.export_activities(self.database, output)
        self.assertEqual({x["id"] for x in json.loads(output.read_text())}, {11, 22})

    def test_export_round_trip_and_no_overwrite(self):
        self.run_import()
        output = self.root / "export.json"
        storage.export_activities(self.database, output, 1)
        self.assertEqual(json.loads(output.read_text()), self.originals)
        with self.assertRaises(FileExistsError):
            storage.export_activities(self.database, output, 1)

    def test_invalid_input_does_not_change_database(self):
        self.run_import()
        original_database = self.database.read_bytes()
        for invalid in ([{"id": 22}, {"id": 22}], [{"message": "Rate Limit Exceeded"}], [], [{"id": True}]):
            self.write_activities(invalid)
            with self.assertRaises(ValueError):
                self.run_import()
            self.assertEqual(self.database.read_bytes(), original_database)

    def test_transaction_rolls_back_on_database_failure(self):
        self.run_import()
        with sqlite3.connect(self.database) as connection:
            connection.execute("CREATE TRIGGER reject_import BEFORE INSERT ON import_activities BEGIN SELECT RAISE(ABORT, 'test failure'); END")
        self.write_activities([{"id": 33}])
        with self.assertRaises(sqlite3.IntegrityError):
            self.run_import()
        counts = storage.inspect_database(self.database)["counts"]
        self.assertEqual(counts["import_runs"], 1)
        self.assertEqual(counts["activities"], 2)
        self.assertEqual(counts["activity_versions"], 2)

    def test_archive_damage_is_reported(self):
        result = self.run_import()
        (Path(result["snapshot"]) / "weather-data.json").write_text("changed")
        self.assertFalse(storage.inspect_database(self.database)["ok"])

    def test_unknown_schema_is_rejected(self):
        self.database.parent.mkdir()
        with sqlite3.connect(self.database) as connection:
            connection.execute("PRAGMA user_version=2")
        before = self.database.read_bytes()
        with self.assertRaises(ValueError):
            self.run_import()
        self.assertEqual(self.database.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
