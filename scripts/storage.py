#!/usr/bin/env python3
"""Additive SQLite migration tools. Never modifies or removes source JSON files."""

import argparse
import hashlib
import json
from pathlib import Path
import sqlite3
import sys
from datetime import datetime, timezone
from uuid import uuid4

ROOT = Path(__file__).resolve().parent.parent
SCHEMA = Path(__file__).with_name("schema.sql")
SOURCE_NAMES = ("strava-data.json", "weather-data.json", "race-analysis.json")
SCHEMA_VERSION = 1


def sha256(raw):
    return hashlib.sha256(raw).hexdigest()


def canonical_json(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def read_only(database):
    connection = sqlite3.connect(Path(database).resolve().as_uri() + "?mode=ro", uri=True)
    connection.row_factory = sqlite3.Row
    return connection


def require_schema(connection):
    version = connection.execute("PRAGMA user_version").fetchone()[0]
    if version != SCHEMA_VERSION:
        raise ValueError(f"Unsupported database version {version}; expected {SCHEMA_VERSION}. No automatic upgrade attempted.")


def load_sources(source_directory, activities_only=False):
    sources = {}
    parsed = {}
    for name in SOURCE_NAMES:
        if activities_only and name != "strava-data.json":
            optional = source_directory / name
            if optional.exists():
                sources[name] = optional.read_bytes()
            continue
        raw = (source_directory / name).read_bytes()
        value = json.loads(raw)
        if not isinstance(value, list):
            raise ValueError(f"{name} must contain an array")
        sources[name] = raw
        parsed[name] = value
    old_backup = source_directory / "strava-data.before-repair.json.bak"
    if old_backup.exists():
        sources[old_backup.name] = old_backup.read_bytes()
    activities = parsed["strava-data.json"]
    if not activities:
        raise ValueError("Refusing an empty activity import; inspect the source first")
    seen = set()
    rows = []
    for index, activity in enumerate(activities):
        if not isinstance(activity, dict):
            raise ValueError(f"Activity at index {index} is not an object")
        activity_id = activity.get("id")
        if type(activity_id) is not int or not 0 < activity_id <= 2**63 - 1 or activity.get("errors"):
            raise ValueError(f"Invalid activity at index {index}; source left untouched")
        if activity_id in seen:
            raise ValueError(f"Duplicate activity ID {activity_id}; resolve explicitly before importing")
        seen.add(activity_id)
        payload = canonical_json(activity)
        rows.append((index, activity_id, sha256(payload.encode("utf8")), payload))
    return sources, rows


def import_data(source_directory, database, archive_directory, activities_only=False):
    source_directory = Path(source_directory).resolve()
    database = Path(database).resolve()
    archive_directory = Path(archive_directory).resolve()
    # Validate everything before creating or changing the database.
    sources, rows = load_sources(source_directory, activities_only)
    if database.exists():
        with read_only(database) as existing:
            require_schema(existing)
    timestamp = datetime.now(timezone.utc).isoformat()
    snapshot = archive_directory / (datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid4().hex[:12])
    snapshot.mkdir(parents=True, exist_ok=False)
    manifest = {
        "created_at": timestamp,
        "source_directory": str(source_directory),
        "activity_count": len(rows),
        "import_kind": "activities-only" if activities_only else "legacy-snapshot",
        "sources": {name: {"sha256": sha256(raw), "byte_count": len(raw)} for name, raw in sources.items()},
    }
    for name, raw in sources.items():
        with (snapshot / name).open("xb") as output:
            output.write(raw)
    with (snapshot / "manifest.json").open("x") as output:
        json.dump(manifest, output, indent=2)
        output.write("\n")
    # Detect edits during the snapshot operation. The snapshot remains for diagnosis.
    for name, raw in sources.items():
        if (source_directory / name).read_bytes() != raw:
            raise ValueError(f"{name} changed during import; database was not changed. Retry when writes have stopped.")
    if database.exists():
        backup_path = snapshot / "database-before-import.sqlite3"
        with read_only(database) as existing, sqlite3.connect(backup_path) as backup:
            existing.backup(backup)
    database.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(database)
    try:
        connection.execute("PRAGMA foreign_keys = ON")
        version = connection.execute("PRAGMA user_version").fetchone()[0]
        if version == 0:
            # An unrelated existing DB must never be initialized as ours.
            if connection.execute("SELECT COUNT(*) FROM sqlite_master WHERE type='table'").fetchone()[0]:
                raise ValueError("Database already contains an unknown schema")
            connection.executescript("BEGIN IMMEDIATE;\n" + SCHEMA.read_text() + "\nCOMMIT;")
        require_schema(connection)
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            cursor = connection.execute(
                "INSERT INTO import_runs(created_at, snapshot_directory, activity_count) VALUES (?, ?, ?)",
                (timestamp, str(snapshot), len(rows)),
            )
            import_id = cursor.lastrowid
            for name, details in manifest["sources"].items():
                connection.execute("INSERT INTO import_sources VALUES (?, ?, ?, ?)",
                                   (import_id, name, details["sha256"], details["byte_count"]))
            for index, activity_id, digest, payload in rows:
                connection.execute("INSERT INTO activities VALUES (?, ?) ON CONFLICT(activity_id) DO NOTHING",
                                   (activity_id, import_id))
                connection.execute("INSERT INTO activity_versions VALUES (?, ?, ?, ?) ON CONFLICT(activity_id, payload_sha256) DO NOTHING",
                                   (activity_id, digest, payload, import_id))
                connection.execute("INSERT INTO import_activities VALUES (?, ?, ?, ?)",
                                   (import_id, index, activity_id, digest))
            if connection.execute("PRAGMA foreign_key_check").fetchall():
                raise ValueError("Import failed foreign-key validation")
        return {"import_id": import_id, "imported_activities": len(rows), "database": str(database), "snapshot": str(snapshot)}
    finally:
        connection.close()


def inspect_database(database):
    with read_only(database) as connection:
        require_schema(connection)
        counts = {table: connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
                  for table in ("activities", "activity_versions", "import_runs", "weather", "race_analysis")}
        integrity = [row[0] for row in connection.execute("PRAGMA integrity_check")]
        foreign_keys = [list(row) for row in connection.execute("PRAGMA foreign_key_check")]
        snapshots = []
        for row in connection.execute("SELECT s.*, r.snapshot_directory FROM import_sources s JOIN import_runs r ON r.id=s.import_id"):
            path = Path(row["snapshot_directory"]) / row["filename"]
            valid = path.is_file() and sha256(path.read_bytes()) == row["sha256"]
            snapshots.append({"import_id": row["import_id"], "filename": row["filename"], "hash_matches": valid})
        return {"counts": counts, "integrity": integrity, "foreign_key_errors": foreign_keys,
                "snapshots": snapshots, "ok": integrity == ["ok"] and not foreign_keys and all(s["hash_matches"] for s in snapshots)}


def activity_import_status(source_directory, database):
    source_directory = Path(source_directory).resolve()
    database = Path(database).resolve()
    digest = sha256((source_directory / "strava-data.json").read_bytes())
    if not database.exists():
        return {"phase": "pending", "source_sha256": digest, "import_id": None, "imported_activities": 0}
    with read_only(database) as connection:
        require_schema(connection)
        row = connection.execute("""SELECT r.id,r.created_at,r.activity_count,s.sha256 FROM import_runs r
            JOIN import_sources s ON s.import_id=r.id AND s.filename='strava-data.json'
            ORDER BY r.id DESC LIMIT 1""").fetchone()
    return {"phase": "current" if row and row["sha256"] == digest else "pending", "source_sha256": digest,
            "import_id": row["id"] if row else None, "lastImportedAt": row["created_at"] if row else None,
            "imported_activities": row["activity_count"] if row else 0}


def refresh_geography(source_directory, database):
    from geography import refresh
    try:
        return refresh(Path(database).resolve().parent, json.loads((Path(source_directory) / "strava-data.json").read_bytes()))
    except (OSError, ValueError, sqlite3.Error) as error:
        # An optional location cache must not undo or block a valid activity import.
        return {"phase": "failed", "message": str(error)}


def sync_import(source_directory, database, archive_directory):
    status = activity_import_status(source_directory, database)
    if status["phase"] == "current":
        return {**status, "added_activities": 0, "added_versions": 0, "skipped": True,
                "geography": refresh_geography(source_directory, database)}
    # Reuse the existing validated, transactional importer and exact-byte snapshots.
    before_activities = before_versions = 0
    if Path(database).exists():
        with read_only(database) as connection:
            before_activities = connection.execute("SELECT COUNT(*) FROM activities").fetchone()[0]
            before_versions = connection.execute("SELECT COUNT(*) FROM activity_versions").fetchone()[0]
            incoming = json.loads((Path(source_directory) / "strava-data.json").read_bytes())
            if not isinstance(incoming, list):
                raise ValueError("Activity source must contain an array")
            for activity in incoming:
                if not isinstance(activity, dict) or activity.get("resource_state") != 2:
                    continue
                previous = connection.execute("SELECT payload_json FROM current_activities WHERE activity_id=?", (activity.get("id"),)).fetchone()
                if previous and json.loads(previous[0]).get("resource_state") == 3:
                    raise ValueError(f"Refusing to downgrade detailed activity {activity.get('id')} to a summary; full version retained")
    result = import_data(source_directory, database, archive_directory, activities_only=True)
    with read_only(database) as connection:
        added_activities = connection.execute("SELECT COUNT(*) FROM activities").fetchone()[0] - before_activities
        added_versions = connection.execute("SELECT COUNT(*) FROM activity_versions").fetchone()[0] - before_versions
    return {**result, **activity_import_status(source_directory, database), "skipped": False,
            "added_activities": added_activities, "added_versions": added_versions,
            "geography": refresh_geography(source_directory, database)}


def history(database, activity_id):
    with read_only(database) as connection:
        require_schema(connection)
        rows = connection.execute("""
            SELECT ia.import_id, ia.source_index, r.created_at, r.snapshot_directory,
                   v.payload_sha256, v.payload_json
            FROM import_activities ia JOIN import_runs r ON r.id=ia.import_id
            JOIN activity_versions v USING (activity_id, payload_sha256)
            WHERE ia.activity_id=? ORDER BY ia.import_id
        """, (activity_id,)).fetchall()
        return [{**dict(row), "payload_json": json.loads(row["payload_json"])} for row in rows]


def export_activities(database, output, import_id=None):
    with read_only(database) as connection:
        require_schema(connection)
        if import_id is None:
            rows = connection.execute("SELECT payload_json FROM current_activities ORDER BY activity_id")
        else:
            if not connection.execute("SELECT 1 FROM import_runs WHERE id=?", (import_id,)).fetchone():
                raise ValueError(f"Unknown import {import_id}")
            rows = connection.execute("""
                SELECT v.payload_json FROM import_activities ia
                JOIN activity_versions v USING(activity_id, payload_sha256)
                WHERE ia.import_id=? ORDER BY ia.source_index
            """, (import_id,))
        activities = [json.loads(row[0]) for row in rows]
    # Never overwrite an existing file, including an original source file.
    with Path(output).open("x") as destination:
        json.dump(activities, destination, ensure_ascii=False, allow_nan=False)
    return {"exported_activities": len(activities), "output": str(Path(output).resolve())}


def frontend_analysis(database, activities_file):
    """Read-only ID lookup; exclude analysis recovered from a different activity version."""
    activities = json.loads(Path(activities_file).read_bytes())
    current = {activity["id"]: activity for activity in activities if isinstance(activity, dict) and activity.get("id")}
    result = {}
    stale = 0
    invalid_inputs = 0
    with read_only(database) as connection:
        require_schema(connection)
        rows = connection.execute("""SELECT * FROM race_analysis r
            WHERE r.id=(SELECT MAX(other.id) FROM race_analysis other WHERE other.activity_id=r.activity_id AND other.status != 'failed')
        """)
        for row in rows:
            activity = current.get(row["activity_id"])
            if not activity or activity.get("type") != "Run" or activity.get("workout_type") != 1:
                continue
            provenance = json.loads(row["provenance_json"])
            distance = activity.get("distance")
            predicted_distance = provenance.get("input", {}).get("distance")
            text_distance = (distance == 0 and provenance.get("generation_key") and
                             provenance.get("distance_source") == "text_prediction" and
                             type(predicted_distance) in (int, float) and 0 < predicted_distance < float("inf"))
            if type(distance) not in (int, float) or distance < 0 or (distance == 0 and not text_distance):
                invalid_inputs += 1
                continue
            if provenance.get("activity_payload_sha256") != sha256(canonical_json(activity).encode("utf8")):
                stale += 1
                continue
            if row["status"] == "failed":
                continue
            if provenance.get("generation_key"):
                from weather import cached_result, request_for, request_signature
                _, unavailable = request_for(activity)
                _, signature = request_signature(activity)
                weather = cached_result(connection, activity["id"], signature, unavailable)
                weather_id = weather["weather_id"] if weather and weather["status"] == "available" else None
                if row["weather_id"] != weather_id:
                    stale += 1
                    continue
            result[str(row["activity_id"])] = {"activity_id": row["activity_id"], "status": row["status"],
                                                "kind": "generated" if provenance.get("generation_key") else "recovered",
                                                "payload": json.loads(row["payload_json"])}
    return {"analysisByActivityId": result, "analysisInfo": {
        "available": len(result), "unverified": sum(r["status"] == "unverified" for r in result.values()),
        "stale": stale,
        "generated": sum(r["kind"] == "generated" for r in result.values()),
        "invalidInputs": invalid_inputs,
    }}


def frontend_data(database, activities_file):
    from weather import frontend_weather
    from geography import frontend
    try:
        geography = frontend(Path(database).resolve().parent, json.loads(Path(activities_file).read_bytes()))
    except (OSError, ValueError, sqlite3.Error):
        geography = {"geographyByActivityId": {}, "geographyOptions": [], "geographyInfo": {"warning": "Scoring locations are unavailable; check the geographic cache"}}
    return {**frontend_analysis(database, activities_file), **frontend_weather(database, activities_file), **geography}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=Path, default=ROOT / "data" / "running.sqlite3")
    commands = parser.add_subparsers(dest="command", required=True)
    importer = commands.add_parser("import", help="Snapshot originals and import activities; never delete records")
    importer.add_argument("--source-directory", type=Path, default=ROOT)
    importer.add_argument("--archive-directory", type=Path, default=ROOT / "data" / "archive")
    auto_importer = commands.add_parser("sync-import", help="Import saved activities only if the source changed; no network")
    auto_importer.add_argument("--source-directory", type=Path, default=ROOT)
    auto_importer.add_argument("--archive-directory", type=Path, default=ROOT / "data" / "archive")
    import_reader = commands.add_parser("import-status", help="Read-only source/import freshness status")
    import_reader.add_argument("--source-directory", type=Path, default=ROOT)
    commands.add_parser("inspect", help="Read-only integrity, count and archive hash checks")
    historian = commands.add_parser("history", help="Read-only activity versions and import provenance")
    historian.add_argument("activity_id", type=int)
    analysis_migrator = commands.add_parser("migrate-analysis", help="Recover unique race-analysis matches from an archived import")
    analysis_migrator.add_argument("--import-id", type=int, help="Default: latest completed activity import")
    analysis_migrator.add_argument("--dry-run", action="store_true", help="Report counts without writing anything")
    analysis_reader = commands.add_parser("analysis-history", help="Read-only recovered analysis and matching evidence")
    analysis_reader.add_argument("activity_id", type=int)
    frontend_reader = commands.add_parser("frontend-analysis", help="Read-only ID lookup for the Express app")
    frontend_reader.add_argument("--activities-file", type=Path, default=ROOT / "strava-data.json")
    data_reader = commands.add_parser("frontend-data", help="Read-only ID-linked weather and analysis for Express")
    data_reader.add_argument("--activities-file", type=Path, default=ROOT / "strava-data.json")
    weather_fetcher = commands.add_parser("weather-fetch", help="Fetch and cache ONE imported activity's historical weather")
    weather_fetcher.add_argument("activity_id", type=int)
    weather_fetcher.add_argument("--refresh", action="store_true", help="Append a new version even if cached; retains old records")
    weather_reader = commands.add_parser("weather-history", help="Read-only weather records, requests, and source evidence")
    weather_reader.add_argument("activity_id", type=int)
    backfiller = commands.add_parser("weather-backfill", help="Resume missing weather in a bounded, throttled batch")
    backfiller.add_argument("--limit", type=int, default=100, help="Maximum activities to process (default 100, max 4000)")
    backfiller.add_argument("--delay", type=float, default=1.0, help="Minimum seconds between request starts (at least 1)")
    backfiller.add_argument("--dry-run", action="store_true", help="Report coverage and pending work without changing anything")
    backfiller.add_argument("--progress-every", type=int, default=25, choices=range(1, 1001), metavar="1..1000")
    commands.add_parser("weather-status", help="Read-only weather coverage and active-worker status")
    source_installer = commands.add_parser("analysis-source", help="Cache the reviewed, hash-pinned calculator JavaScript")
    source_installer.add_argument("--file", type=Path, help="Use an already downloaded public source instead of a network request")
    generator = commands.add_parser("analysis-backfill", help="Resume local race analysis; no activity data leaves this computer")
    generator.add_argument("--limit", type=int, default=10)
    generator.add_argument("--dry-run", action="store_true")
    commands.add_parser("analysis-status", help="Read-only calculated, pending and blocked race-analysis counts")
    previewer = commands.add_parser("analysis-preview", help="Read-only local calculation for one race and hypothetical climbing")
    previewer.add_argument("activity_id", type=int)
    previewer.add_argument("--hills", type=float, default=68)
    exporter = commands.add_parser("export", help="Export activities to a NEW file; refuses overwrite")
    exporter.add_argument("--output", type=Path, required=True)
    exporter.add_argument("--import-id", type=int, help="Restore an import's original order; default is latest known version per ID")
    args = parser.parse_args()
    try:
        if args.command == "import":
            result = import_data(args.source_directory, args.database, args.archive_directory)
        elif args.command == "sync-import":
            result = sync_import(args.source_directory, args.database, args.archive_directory)
        elif args.command == "import-status":
            result = activity_import_status(args.source_directory, args.database)
        elif args.command == "inspect":
            result = inspect_database(args.database)
        elif args.command == "history":
            result = history(args.database, args.activity_id)
        elif args.command == "migrate-analysis":
            from migrate_analysis import migrate_analysis
            result = migrate_analysis(args.database, args.import_id, args.dry_run)
        elif args.command == "analysis-history":
            from migrate_analysis import analysis_history
            result = analysis_history(args.database, args.activity_id)
        elif args.command == "frontend-analysis":
            result = frontend_analysis(args.database, args.activities_file)
        elif args.command == "frontend-data":
            result = frontend_data(args.database, args.activities_file)
        elif args.command == "weather-fetch":
            from weather import fetch_weather
            result = fetch_weather(args.database, args.activity_id, args.refresh)
        elif args.command == "weather-history":
            from weather import weather_history
            result = weather_history(args.database, args.activity_id)
        elif args.command == "weather-backfill":
            from weather_backfill import backfill
            def progress(event):
                if event["processed"] == 1 or event["processed"] % args.progress_every == 0 or event["status"] == "failed":
                    print(json.dumps(event), file=sys.stderr, flush=True)
            result = backfill(args.database, args.limit, args.delay, args.dry_run, progress=progress)
        elif args.command == "weather-status":
            from weather_backfill import status
            result = status(args.database)
        elif args.command == "analysis-source":
            from generate_analysis import prepare_source
            result = prepare_source(args.database, args.file)
        elif args.command == "analysis-backfill":
            from generate_analysis import generate
            result = generate(args.database, args.limit, args.dry_run,
                              progress=lambda event: print(json.dumps(event), file=sys.stderr, flush=True))
        elif args.command == "analysis-status":
            from generate_analysis import status
            result = status(args.database)
        elif args.command == "analysis-preview":
            from generate_analysis import preview
            result = preview(args.database, args.activity_id, args.hills)
        else:
            result = export_activities(args.database, args.output, args.import_id)
        print(json.dumps(result, indent=2))
        if args.command == "inspect" and not result["ok"]:
            return 1
        if args.command == "weather-fetch" and result["status"] == "failed":
            return 1
        if args.command == "weather-backfill" and (result.get("stopped_on_error") or result.get("interrupted")):
            return 1
        if args.command == "analysis-backfill" and (result.get("error") or result.get("interrupted")):
            return 1
    except (OSError, ValueError, sqlite3.Error) as error:
        print(f"Storage operation failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
