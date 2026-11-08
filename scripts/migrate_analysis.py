"""Conservatively recover legacy analysis identity from a verified import snapshot."""

from collections import Counter, defaultdict
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import sqlite3
import subprocess
from uuid import uuid4

from storage import canonical_json, read_only, require_schema, sha256

VERSION = "legacy-analysis-recovery-v1"
TIME_FIELDS = ("toFlat", "to60", "toFlat_and_to60")


def numeric(value):
    return type(value) in (int, float) and math.isfinite(value)


def time_number(value):
    if isinstance(value, dict) and set(value) == {"value"} and numeric(value["value"]):
        return value["value"]
    return value


def fingerprint(record):
    if not isinstance(record, dict) or not isinstance(record.get("name"), str):
        return None
    distance = record.get("distance")
    elapsed_time = time_number(record.get("elapsed_time"))
    if not all(numeric(value) and value > 0 for value in (distance, elapsed_time)):
        return None
    return record["name"], distance, elapsed_time


def normalize(record):
    result = dict(record)
    changed = []
    for field in TIME_FIELDS:
        value = result.get(field)
        if time_number(value) is not value:
            value = time_number(value)
            result[field] = value
            changed.append(field)
        if not numeric(value) or value <= 0:
            raise ValueError(f"Invalid calculated time: {field}")
    original = result.get("original")
    if isinstance(original, dict) and isinstance(original.get("elapsed_time"), dict):
        result["original"] = {**original, "elapsed_time": time_number(original["elapsed_time"])}
        changed.append("original.elapsed_time")
    return result, changed


def classify(analyses, predictions, activities):
    candidates = defaultdict(list)
    by_id = {activity["id"]: activity for activity in activities}
    for prediction in predictions:
        key = fingerprint(prediction)
        if key is not None:
            candidates[key].append(prediction["id"])
    decisions = []
    for index, record in enumerate(analyses):
        decision = {"source_index": index, "candidate_ids": []}
        if not isinstance(record, dict):
            decision["status"] = "invalid"
        elif "original" not in record:
            decision["status"] = "placeholder" if record.get("error") == "Not a race" else "invalid"
        else:
            key = fingerprint(record["original"])
            ids = candidates.get(key, []) if key is not None else []
            decision["candidate_ids"] = ids
            if key is None:
                decision["status"] = "invalid"
            elif not ids:
                decision["status"] = "unmatched"
            elif len(ids) > 1:
                decision["status"] = "ambiguous"
            elif by_id[ids[0]].get("workout_type") != 1:
                decision["status"] = "not_marked_race"
            else:
                try:
                    _, changed = normalize(record)
                    canonical_json(record)
                    decision.update(status="matched", normalized_fields=changed)
                except ValueError:
                    decision["status"] = "invalid"
        decisions.append(decision)
    # A unique candidate per record is insufficient if two records claim one ID.
    claims = Counter(d["candidate_ids"][0] for d in decisions if d["status"] == "matched")
    for decision in decisions:
        if decision["status"] == "matched" and claims[decision["candidate_ids"][0]] > 1:
            decision["status"] = "conflicting_records"
    return decisions


def migrate_analysis(database, import_id=None, dry_run=False):
    database = Path(database).resolve()
    with read_only(database) as connection:
        require_schema(connection)
        if import_id is None:
            import_id = connection.execute("SELECT MAX(id) FROM import_runs").fetchone()[0]
        run = connection.execute("SELECT * FROM import_runs WHERE id=?", (import_id,)).fetchone()
        if run is None:
            raise ValueError(f"Unknown import {import_id}")
        snapshot = Path(run["snapshot_directory"])
        source_hashes = {}
        inputs = {}
        for name in ("strava-data.json", "race-analysis.json"):
            source = connection.execute("SELECT sha256 FROM import_sources WHERE import_id=? AND filename=?", (import_id, name)).fetchone()
            raw = (snapshot / name).read_bytes()
            if source is None or sha256(raw) != source[0]:
                raise ValueError(f"Archived {name} failed its hash check; migration stopped")
            inputs[name] = json.loads(raw)
            source_hashes[name] = source[0]
        imported = {row[0]: row[1] for row in connection.execute(
            "SELECT activity_id, payload_sha256 FROM import_activities WHERE import_id=?", (import_id,))}
        activities = inputs["strava-data.json"]
        if len(imported) != len(activities) or any(
            imported.get(activity["id"]) != sha256(canonical_json(activity).encode("utf8")) for activity in activities
        ):
            raise ValueError("Activity snapshot does not match the imported database versions")
    helper = Path(__file__).with_name("analysis_candidates.js")
    try:
        process = subprocess.run(["node", str(helper)], input=canonical_json(activities), text=True,
                                 capture_output=True, check=True, timeout=60)
    except (subprocess.SubprocessError, OSError) as error:
        raise ValueError("Prediction matcher failed; check Node and scripts/analysis_candidates.js. No migration applied.") from error
    matched = json.loads(process.stdout)
    analyses = inputs["race-analysis.json"]
    decisions = classify(analyses, matched["predictions"], activities)
    linked = {d["candidate_ids"][0] for d in decisions if d["status"] == "matched"}
    report = {
        "migration_version": VERSION, "import_id": import_id,
        "source_snapshot": str(snapshot), "source_hashes": source_hashes,
        "matcher_sha256": matched["matcher_sha256"], "code_hashes": matched["source_hashes"],
        "helper_sha256": sha256(helper.read_bytes()),
        "counts": dict(Counter(d["status"] for d in decisions)),
        "races_without_matched_analysis": [a["id"] for a in activities if a.get("workout_type") == 1 and a["id"] not in linked],
        "normalized_records": sum(bool(d.get("normalized_fields")) for d in decisions if d["status"] == "matched"),
        "decisions": decisions,
    }
    if dry_run:
        return {**{k: v for k, v in report.items() if k != "decisions"}, "dry_run": True}
    timestamp = datetime.now(timezone.utc).isoformat()
    output = database.parent / "analysis-migrations" / (datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid4().hex[:12])
    output.mkdir(parents=True, exist_ok=False)
    with (output / "plan.json").open("x") as file:
        json.dump(report, file, indent=2)
    with read_only(database) as existing, sqlite3.connect(output / "database-before-migration.sqlite3") as backup:
        existing.backup(backup)
    inserted = skipped = 0
    with sqlite3.connect(database) as connection:
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute("BEGIN IMMEDIATE")
        existing_keys = {json.loads(row[0]).get("migration_key") for row in connection.execute("SELECT provenance_json FROM race_analysis")}
        for decision in decisions:
            if decision["status"] != "matched":
                continue
            index = decision["source_index"]
            activity_id = decision["candidate_ids"][0]
            record = analyses[index]
            normalized, _ = normalize(record)
            identity = {"version": VERSION, "analysis_source_sha256": source_hashes["race-analysis.json"],
                        "source_index": index, "activity_id": activity_id,
                        "activity_payload_sha256": imported[activity_id], "matcher_sha256": matched["matcher_sha256"]}
            migration_key = sha256(canonical_json(identity).encode("utf8"))
            if migration_key in existing_keys:
                skipped += 1
                continue
            provenance = {**identity, "migration_key": migration_key, "import_id": import_id,
                          "source_snapshot": str(snapshot), "source_record_sha256": sha256(canonical_json(record).encode("utf8")),
                          "evidence": "Exact name, predicted distance and predicted elapsed time; unique in both directions",
                          "normalized_fields": decision["normalized_fields"],
                          "weather_validation": "Original weather association unknown; temperature adjustments require recalculation",
                          "report_directory": str(output)}
            connection.execute("""INSERT INTO race_analysis
                (activity_id, calculation_version, weather_id, created_at, status, payload_json, provenance_json)
                VALUES (?, ?, NULL, ?, 'unverified', ?, ?)""",
                (activity_id, VERSION, timestamp, canonical_json(normalized), canonical_json(provenance)))
            existing_keys.add(migration_key)
            inserted += 1
        if connection.execute("PRAGMA foreign_key_check").fetchall():
            raise ValueError("Analysis migration failed foreign-key validation")
    result = {k: v for k, v in report.items() if k != "decisions"}
    result.update(inserted=inserted, already_present=skipped, report_directory=str(output))
    with (output / "result.json").open("x") as file:
        json.dump(result, file, indent=2)
    return result


def analysis_history(database, activity_id):
    with read_only(database) as connection:
        require_schema(connection)
        rows = connection.execute("SELECT * FROM race_analysis WHERE activity_id=? ORDER BY id", (activity_id,)).fetchall()
        return [{**dict(row), "payload_json": json.loads(row["payload_json"]),
                 "provenance_json": json.loads(row["provenance_json"])} for row in rows]
