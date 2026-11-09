"""Bounded, sequential, resumable historical weather backfills."""

from collections import Counter
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
import time
from uuid import uuid4

from storage import read_only, require_schema
from weather import cached_result, download, fetch_weather, request_for, request_signature


def backfill_plan(database):
    pending = []
    cached = Counter()
    with read_only(database) as connection:
        require_schema(connection)
        for row in connection.execute("SELECT activity_id, payload_json FROM current_activities ORDER BY activity_id"):
            activity = json.loads(row["payload_json"])
            request, unavailable = request_for(activity)
            _, signature = request_signature(activity)
            result = cached_result(connection, row["activity_id"], signature, unavailable)
            if result:
                cached[result["status"]] += 1
            else:
                pending.append({"activity_id": row["activity_id"], "requires_request": request is not None,
                                "unavailable_reason": unavailable})
    return {"total_activities": len(pending) + sum(cached.values()), "cached": dict(cached),
            "pending": len(pending), "pending_requests": sum(p["requires_request"] for p in pending),
            "pending_unavailable": sum(not p["requires_request"] for p in pending), "activities": pending}


def backfill(database, limit=100, delay=1.0, dry_run=False, downloader=download,
             progress=None, sleeper=time.sleep, monotonic=time.monotonic):
    if type(limit) is not int or not 1 <= limit <= 4000:
        raise ValueError("Batch limit must be between 1 and 4000 activities")
    if not isinstance(delay, (int, float)) or not 1 <= delay <= 60:
        raise ValueError("Request spacing must be between 1 and 60 seconds")
    database = Path(database).resolve()
    plan = backfill_plan(database)
    summary = {k: v for k, v in plan.items() if k != "activities"}
    summary.update(batch_limit=limit, request_spacing_seconds=delay)
    if dry_run or not plan["pending"]:
        return {**summary, "dry_run": dry_run, "processed": 0, "remaining": plan["pending"], "stopped_on_error": False}
    archive = database.parent / "weather-backfills" / (datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid4().hex[:12])
    archive.mkdir(parents=True, exist_ok=False)
    with (archive / "plan.json").open("x") as file:
        json.dump({**plan, "batch_limit": limit, "request_spacing_seconds": delay}, file, indent=2)
    backup = archive / "database-before-backfill.sqlite3"
    with read_only(database) as existing, sqlite3.connect(backup) as destination:
        existing.backup(destination)
    counts = Counter()
    processed = 0
    requests = 0
    last_request_start = None

    def paced_download(url):
        nonlocal last_request_start, requests
        if last_request_start is not None:
            remaining = delay - (monotonic() - last_request_start)
            if remaining > 0:
                sleeper(remaining)
        last_request_start = monotonic()
        requests += 1
        return downloader(url)

    stopped = False
    interrupted = False
    failure = None
    with (archive / "events.jsonl").open("x") as journal:
        try:
            for item in plan["activities"][:limit]:
                result = fetch_weather(database, item["activity_id"], downloader=paced_download, batch_backup=backup)
                processed += 1
                counts[result["status"]] += 1
                event = {"processed": processed, "activity_id": item["activity_id"], "weather_id": result["weather_id"],
                         "status": result["status"], "cached": result["cached"], "requests": requests,
                         "archive_directory": result.get("archive_directory")}
                journal.write(json.dumps(event) + "\n")
                journal.flush()
                if progress:
                    progress(event)
                if result["status"] == "failed":
                    stopped = True
                    failure = result["payload"]["error"]
                    break
        except KeyboardInterrupt:
            interrupted = True
    result = {**summary, "processed": processed, "requests": requests, "results": dict(counts),
              "remaining": backfill_plan(database)["pending"], "stopped_on_error": stopped,
              "interrupted": interrupted, "error": failure, "archive_directory": str(archive)}
    with (archive / "result.json").open("x") as file:
        json.dump(result, file, indent=2)
    return result
