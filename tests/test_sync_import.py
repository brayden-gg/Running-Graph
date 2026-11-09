import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location("storage", Path(__file__).resolve().parents[1] / "scripts/storage.py")
storage = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(storage)


class SyncImportTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.database = self.root / "data/running.sqlite3"
        self.archive = self.root / "data/archive"
        self.write([{"id": 11, "name": "First run", "resource_state": 3}])

    def write(self, records):
        (self.root / "strava-data.json").write_text(json.dumps(records))

    def run_import(self):
        return storage.sync_import(self.root, self.database, self.archive)

    def test_bootstrap_only_requires_activity_file(self):
        self.assertEqual(storage.activity_import_status(self.root, self.database)["phase"], "pending")
        result = self.run_import()
        self.assertEqual(result["phase"], "current")
        self.assertEqual(result["added_activities"], 1)
        self.assertEqual(result["added_versions"], 1)
        self.assertTrue(storage.inspect_database(self.database)["ok"])

    def test_unchanged_retry_does_not_write_or_make_another_archive(self):
        self.run_import()
        before = self.database.read_bytes()
        directories = list(self.archive.iterdir())
        result = self.run_import()
        self.assertTrue(result["skipped"])
        self.assertEqual(self.database.read_bytes(), before)
        self.assertEqual(list(self.archive.iterdir()), directories)

    def test_new_activity_and_changed_version_preserve_existing_payload(self):
        self.run_import()
        self.write([{"id": 22, "name": "New run"}, {"id": 11, "name": "Corrected title"}])
        result = self.run_import()
        self.assertEqual(result["added_activities"], 1)
        self.assertEqual(result["added_versions"], 2)
        self.assertEqual([r["payload_json"]["name"] for r in storage.history(self.database, 11)], ["First run", "Corrected title"])
        self.assertEqual(storage.inspect_database(self.database)["counts"]["activities"], 2)

    def test_unrelated_legacy_data_is_archived_without_blocking_activity_import(self):
        (self.root / "weather-data.json").write_bytes(b'old, invalid weather file')
        (self.root / "race-analysis.json").write_text('[]')
        result = self.run_import()
        self.assertEqual((Path(result["snapshot"]) / "weather-data.json").read_bytes(), b'old, invalid weather file')
        self.assertEqual((self.root / "weather-data.json").read_bytes(), b'old, invalid weather file')
        self.assertTrue(storage.inspect_database(self.database)["ok"])

    def test_failed_transaction_remains_pending_and_can_retry_without_network(self):
        self.run_import()
        with sqlite3.connect(self.database) as connection:
            connection.execute("CREATE TRIGGER reject_sync_import BEFORE INSERT ON import_activities BEGIN SELECT RAISE(ABORT, 'test import failure'); END")
        self.write([{"id": 22}, {"id": 11}])
        with self.assertRaises(sqlite3.IntegrityError):
            self.run_import()
        self.assertEqual(storage.activity_import_status(self.root, self.database)["phase"], "pending")
        self.assertEqual(storage.inspect_database(self.database)["counts"]["activities"], 1)
        with sqlite3.connect(self.database) as connection:
            connection.execute("DROP TRIGGER reject_sync_import")
        self.assertEqual(self.run_import()["phase"], "current")

    def test_status_is_read_only_and_source_errors_leave_database_untouched(self):
        self.run_import()
        before = self.database.read_bytes()
        self.assertEqual(storage.activity_import_status(self.root, self.database)["phase"], "current")
        self.assertEqual(self.database.read_bytes(), before)
        for invalid in [[{"id": 11}, {"id": 11}], [{"message": "Rate Limit Exceeded"}], []]:
            self.write(invalid)
            with self.assertRaises(ValueError):
                self.run_import()
            self.assertEqual(self.database.read_bytes(), before)

    def test_summary_cannot_replace_known_full_details(self):
        self.run_import()
        before = self.database.read_bytes()
        self.write([{"id": 11, "name": "Summary response", "resource_state": 2}])
        with self.assertRaisesRegex(ValueError, "downgrade"):
            self.run_import()
        self.assertEqual(self.database.read_bytes(), before)
        self.assertEqual(storage.history(self.database, 11)[0]["payload_json"]["resource_state"], 3)


if __name__ == "__main__":
    unittest.main()
