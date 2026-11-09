import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import generate_analysis as generation
from storage import frontend_analysis, import_data, inspect_database, sha256

DISTANCES = ("1 mile", "3000 m", "2 miles", "5K", "8K", "10K")


class GenerationTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.database = self.root / "data" / "running.sqlite3"
        self.activity = {"id": 11, "name": "5k race", "type": "Run", "workout_type": 1,
                         "distance": 5000, "elapsed_time": 1200, "total_elevation_gain": 0}
        self.activities = [self.activity, {**self.activity, "id": 22, "name": "Easy run", "workout_type": 0}]
        self.seed()
        source = self.root / "fixture.js"
        source.write_bytes(b"test source fixture")
        patcher = patch.object(generation, "SOURCE_HASH", sha256(source.read_bytes()))
        patcher.start()
        self.addCleanup(patcher.stop)
        generation.prepare_source(self.database, source)

    def seed(self):
        for name, payload in {"strava-data.json": self.activities, "weather-data.json": [], "race-analysis.json": []}.items():
            (self.root / name).write_text(json.dumps(payload))
        import_data(self.root, self.database, self.root / "archive")

    def calculate(self, database, job):
        return {"equivalent_times": {key: 1200 for key in DISTANCES}, "toFlat": 1190,
                "original": job["original"], "temperature_adjustment_status": "weather_unavailable"}

    def test_only_races_generate_and_rerun_is_noop(self):
        first = generation.generate(self.database, calculator=self.calculate)
        self.assertEqual(first["processed"], 1)
        self.assertEqual(first["remaining"], 0)
        second = generation.generate(self.database, calculator=lambda *_: self.fail("Unexpected recalculation"))
        self.assertEqual(second["processed"], 0)
        self.assertEqual(inspect_database(self.database)["counts"]["race_analysis"], 1)
        result = frontend_analysis(self.database, self.root / "strava-data.json")
        self.assertEqual(result["analysisByActivityId"]["11"]["kind"], "generated")

    def test_failure_is_retained_and_explicit_retry_resumes(self):
        failed = generation.generate(self.database, calculator=lambda *_: (_ for _ in ()).throw(ValueError("Invalid source output")))
        self.assertEqual(failed["results"], {"failed": 1})
        self.assertEqual(failed["remaining"], 1)
        recovered = generation.generate(self.database, calculator=self.calculate)
        self.assertEqual(recovered["remaining"], 0)
        with sqlite3.connect(self.database) as connection:
            self.assertEqual(connection.execute("SELECT status FROM race_analysis ORDER BY id").fetchall(), [("failed",), ("unverified",)])

    def test_zero_distance_is_blocked_and_dry_run_is_read_only(self):
        self.activities = [{**self.activity, "distance": 0, "name": "Manual race"}]
        self.seed()
        before = self.database.read_bytes()
        plan = generation.generate(self.database, dry_run=True)
        self.assertEqual(len(plan["blocked"]), 1)
        self.assertEqual(plan["pending"], 0)
        self.assertEqual(self.database.read_bytes(), before)
        self.assertFalse((self.database.parent / "analysis-jobs").exists())

    def test_changed_activity_creates_new_version_and_keeps_previous_result(self):
        generation.generate(self.database, calculator=self.calculate)
        self.activity["elapsed_time"] = 1190
        self.seed()
        result = generation.generate(self.database, calculator=self.calculate)
        self.assertEqual(result["processed"], 1)
        self.assertEqual(inspect_database(self.database)["counts"]["race_analysis"], 2)

    def test_backup_sources_and_original_analysis_are_preserved(self):
        before = {p.name: p.read_bytes() for p in self.root.glob("*.json")}
        result = generation.generate(self.database, calculator=self.calculate)
        archive = Path(result["archive_directory"])
        self.assertEqual(inspect_database(archive / "database-before-generation.sqlite3")["counts"]["race_analysis"], 0)
        self.assertEqual(before, {p.name: p.read_bytes() for p in self.root.glob("*.json")})
        self.assertTrue((archive / "events.jsonl").is_file())

    def test_source_tampering_is_rejected_before_generation(self):
        generation.source_path(self.database).write_text("modified")
        with self.assertRaisesRegex(ValueError, "source missing or modified"):
            generation.generate(self.database, calculator=self.calculate)
        self.assertEqual(inspect_database(self.database)["counts"]["race_analysis"], 0)

    def test_interrupt_can_resume_and_failed_attempt_does_not_hide_good_result(self):
        result = generation.generate(self.database, calculator=lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))
        self.assertTrue(result["interrupted"])
        self.assertEqual(result["remaining"], 1)
        generation.generate(self.database, calculator=self.calculate)
        with sqlite3.connect(self.database) as connection:
            row = connection.execute("SELECT activity_id,calculation_version,weather_id,created_at,payload_json,provenance_json FROM race_analysis").fetchone()
            connection.execute("INSERT INTO race_analysis(activity_id,calculation_version,weather_id,created_at,payload_json,provenance_json,status) VALUES(?,?,?,?,?,?,'failed')", row)
        self.assertIn("11", frontend_analysis(self.database, self.root / "strava-data.json")["analysisByActivityId"])

    def test_workflow_hash_changes_reuse_legacy_cache_but_input_changes_do_not(self):
        generation.generate(self.database, calculator=self.calculate)
        with sqlite3.connect(self.database) as connection:
            raw = connection.execute("SELECT provenance_json FROM race_analysis").fetchone()[0]
            provenance = json.loads(raw)
            provenance["generator_sha256"] = "old workflow implementation"
            provenance["generation_key"] = "legacy identity hash"
            connection.execute("UPDATE race_analysis SET provenance_json=?", (json.dumps(provenance),))
        self.assertTrue(generation.analysis_plan(self.database)[0]["cached"])
        with sqlite3.connect(self.database) as connection:
            provenance["input"]["elevation_gain"] = 999
            connection.execute("UPDATE race_analysis SET provenance_json=?", (json.dumps(provenance),))
        self.assertFalse(generation.analysis_plan(self.database)[0]["cached"])

    def test_status_is_read_only_reports_blocked_and_detects_worker_lock(self):
        import fcntl
        self.activities = [{**self.activity, "distance": 0, "name": "Manual race"}]
        self.seed()
        before = self.database.read_bytes()
        status = generation.status(self.database)
        self.assertEqual(status["phase"], "blocked")
        self.assertEqual(status["pending"], 0)
        self.assertEqual(len(status["blocked"]), 1)
        self.assertEqual(self.database.read_bytes(), before)
        lockfile = self.database.parent / "analysis-backfill.lock"
        self.assertFalse(lockfile.exists())
        with lockfile.open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(generation.status(self.database)["phase"], "running")
        self.assertEqual(generation.status(self.database)["phase"], "blocked")

    def test_duplicate_writer_fails_before_calculating(self):
        import fcntl
        with (self.database.parent / "analysis-backfill.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaisesRegex(ValueError, "already running"):
                generation.generate(self.database, calculator=lambda *_: self.fail("Duplicate calculation"))
        self.assertEqual(inspect_database(self.database)["counts"]["race_analysis"], 0)

    def test_zero_distance_race_uses_text_prediction_and_is_visible(self):
        self.activities = [{**self.activity, "distance": 0, "name": "Merrimack Meet - Mile"}]
        self.seed()
        job = generation.analysis_plan(self.database)[0]
        self.assertIsNone(job["blocked"])
        self.assertEqual(job["input"]["distance"], 1609.34)
        generation.generate(self.database, calculator=self.calculate)
        self.assertIn("11", frontend_analysis(self.database, self.root / "strava-data.json")["analysisByActivityId"])

    def test_ambiguous_zero_distance_title_has_no_analysis(self):
        self.activities = [{**self.activity, "distance": 0, "name": "Invite"}]
        self.seed()
        self.assertTrue(generation.analysis_plan(self.database)[0]["blocked"])
        self.assertEqual(generation.generate(self.database)["processed"], 0)

    def test_zero_distance_relay_prediction_and_old_bug_results_are_withheld(self):
        self.activities = [{**self.activity, "distance": 0, "name": "Merrimack Meet - 4x4 Split"}]
        self.seed()
        self.assertEqual(generation.analysis_plan(self.database)[0]["input"]["distance"], 400)
        generation.generate(self.database, calculator=self.calculate)
        with sqlite3.connect(self.database) as connection:
            provenance = json.loads(connection.execute("SELECT provenance_json FROM race_analysis").fetchone()[0])
            provenance.pop("distance_source")
            connection.execute("UPDATE race_analysis SET provenance_json=?", (json.dumps(provenance),))
        result = frontend_analysis(self.database, self.root / "strava-data.json")
        self.assertEqual(result["analysisByActivityId"], {})
        self.assertEqual(result["analysisInfo"]["invalidInputs"], 1)
