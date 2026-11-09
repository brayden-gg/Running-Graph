"""Resumable local race calculations using the pinned Runworks archive port."""

from collections import Counter
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
import subprocess
from uuid import uuid4
import fcntl

from migrate_analysis import time_number, numeric
from storage import canonical_json, read_only, require_schema, sha256
from weather import PROVIDER, cached_result, download, request_for, request_signature

VERSION = "runworks-local-v1"
SOURCE_URL = "https://www.runworks.com/calculator.js"
SOURCE_HASH = "15bc883b5b212cb68ed0aebd5276c8f967b23cd9fc3de65a2143945bc849b6d0"
DIRECTORY = Path(__file__).resolve().parent


def source_path(database):
    return Path(database).resolve().parent / "calculator-sources" / SOURCE_HASH / "calculator.js"


def prepare_source(database, filename=None):
    if filename:
        raw = Path(filename).read_bytes()
    else:
        status, raw = download(SOURCE_URL)
        if status != 200:
            raise ValueError(f"Calculator source HTTP {status}")
    if sha256(raw) != SOURCE_HASH:
        raise ValueError("Calculator source changed. Review the new source before changing its pinned hash.")
    target = source_path(database)
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        if target.read_bytes() != raw:
            raise ValueError("Cached calculator source was modified")
    else:
        with target.open("xb") as file:
            file.write(raw)
        with target.with_name("manifest.json").open("x") as file:
            json.dump({"url": SOURCE_URL, "sha256": SOURCE_HASH, "cached_at": datetime.now(timezone.utc).isoformat()}, file, indent=2)
    return {"source": str(target), "sha256": SOURCE_HASH}


def node_json(script, value, arguments=()):
    try:
        result = subprocess.run(["node", str(DIRECTORY / script), *map(str, arguments)],
                                input=canonical_json(value), text=True, capture_output=True, timeout=60, check=True)
    except (OSError, subprocess.SubprocessError) as error:
        raise ValueError(f"{script} failed; inspect calculator inputs/source and retry. No results fabricated.") from error
    return json.loads(result.stdout)


def analysis_plan(database, hills=68):
    if not numeric(hills) or not 0 <= hills <= 100000:
        raise ValueError("Hypothetical climbing must be between 0 and 100000 feet")
    with read_only(database) as connection:
        require_schema(connection)
        activities = [dict(row) for row in connection.execute("SELECT * FROM current_activities ORDER BY activity_id")]
        races = [row for row in activities if (lambda a: a.get("type") == "Run" and a.get("workout_type") == 1)(json.loads(row["payload_json"]))]
        prediction = node_json("analysis_candidates.js", [json.loads(row["payload_json"]) for row in races])
        predicted = {p["id"]: p for p in prediction["predictions"]}
        existing = [json.loads(row[0]) for row in connection.execute("SELECT provenance_json FROM race_analysis WHERE status != 'failed'")]
        jobs = []
        worker_hash = sha256((DIRECTORY / "calculate_analysis.js").read_bytes())
        for row in races:
            activity = json.loads(row["payload_json"])
            values = predicted[activity["id"]]
            original = {"name": activity["name"], "distance": values.get("distance"), "elapsed_time": time_number(values.get("elapsed_time"))}
            _, unavailable = request_for(activity)
            _, signature = request_signature(activity)
            weather = cached_result(connection, activity["id"], signature, unavailable)
            weather_id = weather["weather_id"] if weather and weather["status"] == "available" else None
            identity = {"calculation_version": VERSION, "activity_payload_sha256": row["payload_sha256"],
                        "weather_id": weather_id, "calculator_sha256": SOURCE_HASH,
                        "prediction_sha256": prediction["matcher_sha256"], "worker_sha256": worker_hash, "hills": hills,
                        "prediction_adapter_sha256": sha256((DIRECTORY / "analysis_candidates.js").read_bytes())}
            if activity.get("distance") == 0:
                identity["distance_source"] = "text_prediction"
            temperature = weather["payload"].get("apparentTemperature") if weather_id else None
            inputs = {"distance": original["distance"], "elapsed_time": original["elapsed_time"], "calculator_time": values.get("calculator_time"),
                      "elevation_gain": activity.get("total_elevation_gain"), "temperature": temperature, "hills": hills}
            key = sha256(canonical_json({"identity": identity, "input": inputs}).encode())
            # Preserve compatible results from the earlier file-hash-based cache.
            # Workflow/status edits must not invalidate unchanged calculations.
            cached = any(p.get("generation_key") and p.get("input") == inputs and
                         all(p.get(name) == value for name, value in identity.items()) for p in existing)
            blocked = None
            if not numeric(activity.get("distance")) or activity["distance"] < 0:
                blocked = "Recorded distance is missing or invalid"
            if not numeric(original["distance"]) or original["distance"] <= 0:
                blocked = "Race distance could not be inferred from the title"
            if not numeric(original["elapsed_time"]) or original["elapsed_time"] <= 0 or not numeric(activity.get("total_elevation_gain")) or activity["total_elevation_gain"] < 0:
                blocked = "Missing or invalid time or elevation inputs"
            jobs.append({"activity_id": activity["id"], "generation_key": key, "cached": cached,
                         "blocked": blocked,
                         "identity": identity, "original": original,
                         "input": inputs,
                         "input_warnings": ["Race distance/time are inferred by the existing prediction functions", "Total descent is assumed equal to total ascent"]})
    return jobs


def calculate_job(database, job):
    payload = node_json("calculate_analysis.js", job["input"], [source_path(database)])
    payload["original"] = job["original"]
    return payload


def preview(database, activity_id, hills=68):
    jobs = analysis_plan(database, hills)
    job = next((job for job in jobs if job["activity_id"] == activity_id), None)
    if job is None:
        raise ValueError("Activity must be an imported run marked as a race")
    if job["blocked"]:
        raise ValueError(job["blocked"])
    return {"activity_id": activity_id, "payload": calculate_job(database, job)}


def _generate(database, limit=10, dry_run=False, calculator=calculate_job, progress=None):
    if type(limit) is not int or not 1 <= limit <= 500:
        raise ValueError("Analysis batch limit must be between 1 and 500")
    database = Path(database).resolve()
    jobs = analysis_plan(database)
    pending = [job for job in jobs if not job["cached"] and not job["blocked"]]
    summary = {"races": len(jobs), "cached": sum(job["cached"] for job in jobs), "pending": len(pending), "batch_limit": limit,
               "blocked": [{"activity_id": job["activity_id"], "reason": job["blocked"]} for job in jobs if job["blocked"]]}
    if dry_run or not pending:
        return {**summary, "processed": 0, "remaining": len(pending), "dry_run": dry_run}
    source = source_path(database)
    if not source.is_file() or sha256(source.read_bytes()) != SOURCE_HASH:
        raise ValueError("Pinned calculator source missing or modified. Run analysis-source first.")
    archive = database.parent / "analysis-jobs" / (datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid4().hex[:12])
    archive.mkdir(parents=True, exist_ok=False)
    with (archive / "plan.json").open("x") as file:
        json.dump({**summary, "jobs": pending}, file, indent=2)
    with read_only(database) as existing, sqlite3.connect(archive / "database-before-generation.sqlite3") as backup:
        existing.backup(backup)
    counts = Counter()
    error = None
    interrupted = False
    with (archive / "events.jsonl").open("x") as journal:
        for job in pending[:limit]:
            status = "unverified"
            try:
                payload = calculator(database, job)
                if not isinstance(payload.get("equivalent_times"), dict) or not numeric(payload.get("toFlat")) or payload["toFlat"] <= 0:
                    raise ValueError("Incomplete calculator result")
                for distance in ("1 mile", "3000 m", "2 miles", "5K", "8K", "10K"):
                    if not numeric(payload["equivalent_times"].get(distance)) or payload["equivalent_times"][distance] <= 0:
                        raise ValueError("Invalid equivalent-time result")
                canonical_json(payload)
            except KeyboardInterrupt:
                interrupted = True
                break
            except (ValueError, OSError) as failure:
                status = "failed"
                error = str(failure)
                payload = {"error": error}
            provenance = {**job["identity"], "generation_key": job["generation_key"], "input": job["input"],
                          "input_warnings": job["input_warnings"], "archive_directory": str(archive), "calculator_source": str(source)}
            with sqlite3.connect(database) as connection:
                connection.execute("PRAGMA foreign_keys=ON")
                cursor = connection.execute("""INSERT INTO race_analysis
                    (activity_id,calculation_version,weather_id,created_at,status,payload_json,provenance_json)
                    VALUES (?,?,?,?,?,?,?)""", (job["activity_id"], VERSION, job["identity"]["weather_id"],
                       datetime.now(timezone.utc).isoformat(), status, canonical_json(payload), canonical_json(provenance)))
                analysis_id = cursor.lastrowid
            counts[status] += 1
            event = {"activity_id": job["activity_id"], "analysis_id": analysis_id, "status": status}
            journal.write(json.dumps(event) + "\n")
            journal.flush()
            if progress:
                progress(event)
            if error:
                break
    result = {**summary, "processed": sum(counts.values()), "results": dict(counts),
              "remaining": len(pending) - counts["unverified"], "error": error, "interrupted": interrupted, "archive_directory": str(archive)}
    with (archive / "result.json").open("x") as file:
        json.dump(result, file, indent=2)
    return result


def is_running(database):
    lockfile = Path(database).resolve().parent / "analysis-backfill.lock"
    if not lockfile.exists():
        return False
    with lockfile.open("rb") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
    return False


def status(database):
    jobs = analysis_plan(database)
    pending = sum(not job["cached"] and not job["blocked"] for job in jobs)
    blocked = [{"activity_id": job["activity_id"], "reason": job["blocked"]} for job in jobs if job["blocked"]]
    result = {"races": len(jobs), "cached": sum(job["cached"] for job in jobs), "pending": pending, "blocked": blocked,
              "phase": "pending" if pending else "blocked" if blocked else "current"}
    source = source_path(database)
    result["source_ready"] = source.is_file() and sha256(source.read_bytes()) == SOURCE_HASH
    if pending and not result["source_ready"]:
        result["phase"] = "source_missing"
    archives = Path(database).resolve().parent / "analysis-jobs"
    if pending and result["source_ready"] and archives.exists():
        latest = next(iter(sorted((p for p in archives.iterdir() if p.is_dir()), reverse=True)), None)
        if latest and (latest / "result.json").is_file():
            previous = json.loads((latest / "result.json").read_bytes())
            if previous.get("error"):
                result["phase"] = "failed"
    if is_running(database):
        result["phase"] = "running"
    return result


def generate(database, limit=10, dry_run=False, calculator=calculate_job, progress=None):
    if dry_run or not any(not j["cached"] and not j["blocked"] for j in analysis_plan(database)):
        return _generate(database, limit, dry_run, calculator, progress)
    lockfile = Path(database).resolve().parent / "analysis-backfill.lock"
    with lockfile.open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise ValueError("Analysis processing is already running") from error
        return _generate(database, limit, dry_run, calculator, progress)
