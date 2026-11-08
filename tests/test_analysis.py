import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from migrate_analysis import analysis_history, classify, migrate_analysis
from storage import frontend_analysis, import_data, inspect_database


class AnalysisTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.database = self.root / "data" / "running.sqlite3"
        self.activity = {"id": 11, "name": "5k race", "workout_type": 1, "distance": 5000, "elapsed_time": 1200}
        self.record = {"original": {"name": "5k race", "distance": 5000, "elapsed_time": 1200},
                       "toFlat": 1190, "to60": {"value": 1180}, "toFlat_and_to60": 1170,
                       "unknown_field": {"preserve": True}}

    def seed(self, analyses=None, activities=None):
        for name, value in {"strava-data.json": activities or [self.activity], "weather-data.json": [],
                            "race-analysis.json": analyses if analyses is not None else [self.record, {"error": "Not a race"}]}.items():
            (self.root / name).write_text(json.dumps(value))
        return import_data(self.root, self.database, self.root / "archive")

    def test_recovery_retains_sources_provenance_and_normalizes_time(self):
        self.seed()
        before = {p.name: p.read_bytes() for p in self.root.glob("*.json")}
        result = migrate_analysis(self.database)
        self.assertEqual(result["inserted"], 1)
        self.assertEqual(result["counts"], {"matched": 1, "placeholder": 1})
        records = analysis_history(self.database, 11)
        self.assertEqual(records[0]["payload_json"]["to60"], 1180)
        self.assertEqual(records[0]["payload_json"]["unknown_field"], {"preserve": True})
        self.assertEqual(records[0]["status"], "unverified")
        self.assertIsNone(records[0]["weather_id"])
        self.assertEqual(records[0]["provenance_json"]["source_index"], 0)
        self.assertEqual(before, {p.name: p.read_bytes() for p in self.root.glob("*.json")})
        backup = Path(result["report_directory"]) / "database-before-migration.sqlite3"
        self.assertEqual(inspect_database(backup)["counts"]["race_analysis"], 0)

    def test_rerun_does_not_duplicate(self):
        self.seed()
        migrate_analysis(self.database)
        result = migrate_analysis(self.database)
        self.assertEqual(result["inserted"], 0)
        self.assertEqual(result["already_present"], 1)
        self.assertEqual(len(analysis_history(self.database, 11)), 1)

    def test_time_wrappers_match_predicted_description_times(self):
        activity = {**self.activity, "elapsed_time": 1210, "description": "20:00"}
        record = {**self.record, "original": {**self.record["original"], "elapsed_time": {"value": 1200}}}
        self.seed(analyses=[record], activities=[activity])
        result = migrate_analysis(self.database)
        self.assertEqual(result["inserted"], 1)
        recovered = analysis_history(self.database, 11)[0]
        self.assertEqual(recovered["payload_json"]["original"]["elapsed_time"], 1200)
        self.assertIn("original.elapsed_time", recovered["provenance_json"]["normalized_fields"])

    def test_dry_run_is_read_only_and_uses_archive_not_live_files(self):
        self.seed()
        (self.root / "race-analysis.json").write_text("[]")
        before = self.database.read_bytes()
        result = migrate_analysis(self.database, dry_run=True)
        self.assertEqual(result["counts"]["matched"], 1)
        self.assertEqual(before, self.database.read_bytes())
        self.assertFalse((self.database.parent / "analysis-migrations").exists())

    def test_tampered_archive_is_rejected(self):
        imported = self.seed()
        (Path(imported["snapshot"]) / "race-analysis.json").write_text("[]")
        before = self.database.read_bytes()
        with self.assertRaisesRegex(ValueError, "hash check"):
            migrate_analysis(self.database)
        self.assertEqual(before, self.database.read_bytes())

    def test_ambiguous_candidates_are_not_linked(self):
        self.seed(activities=[self.activity, {**self.activity, "id": 22}])
        result = migrate_analysis(self.database)
        self.assertEqual(result["counts"]["ambiguous"], 1)
        self.assertEqual(result["inserted"], 0)

    def test_competing_records_are_not_linked(self):
        self.seed(analyses=[self.record, {**self.record, "toFlat": 1185}])
        result = migrate_analysis(self.database)
        self.assertEqual(result["counts"]["conflicting_records"], 2)
        self.assertEqual(result["inserted"], 0)

    def test_invalid_unmatched_and_nonrace_are_reported(self):
        prediction = {**self.record["original"], "id": 11}
        records = [None, {"original": {}}, {**self.record, "to60": None},
                   {**self.record, "original": {**self.record["original"], "name": "Other race"}}]
        decisions = classify(records, [prediction], [self.activity])
        self.assertEqual([d["status"] for d in decisions], ["invalid", "invalid", "invalid", "unmatched"])
        nonrace = classify([self.record], [prediction], [{**self.activity, "workout_type": 0}])
        self.assertEqual(nonrace[0]["status"], "not_marked_race")

    def test_failed_transaction_leaves_no_partial_analysis(self):
        self.seed()
        with sqlite3.connect(self.database) as connection:
            connection.execute("CREATE TRIGGER reject_analysis BEFORE INSERT ON race_analysis BEGIN SELECT RAISE(ABORT, 'test failure'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            migrate_analysis(self.database)
        self.assertEqual(analysis_history(self.database, 11), [])

    def test_frontend_lookup_uses_id_and_withholds_changed_activities(self):
        self.seed()
        migrate_analysis(self.database)
        activities_file = self.root / "strava-data.json"
        # Reordering or inserting other activities must not move the association.
        activities_file.write_text(json.dumps([{"id": 22, "name": "Easy run", "type": "Run"},
                                                {**self.activity, "type": "Run"}]))
        # Source-version changes are deliberately withheld, even with the same ID.
        result = frontend_analysis(self.database, activities_file)
        self.assertEqual(result["analysisInfo"]["stale"], 1)
        self.assertEqual(result["analysisByActivityId"], {})
        # Import the actual Strava type before recovering a matching version.
        self.activity["type"] = "Run"
        self.seed()
        migrate_analysis(self.database)
        activities_file.write_text(json.dumps([{"id": 22, "name": "Easy run", "type": "Run"}, self.activity]))
        result = frontend_analysis(self.database, activities_file)
        self.assertEqual(list(result["analysisByActivityId"]), ["11"])
        self.assertEqual(result["analysisByActivityId"]["11"]["status"], "unverified")
        self.assertEqual(result["analysisInfo"]["stale"], 0)


if __name__ == "__main__":
    unittest.main()
