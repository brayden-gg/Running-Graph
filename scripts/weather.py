"""Historical weather samples, cached by activity ID and request inputs."""

from datetime import datetime, timedelta, timezone
import json
import math
from pathlib import Path
import sqlite3
import ssl
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import urlopen
from uuid import uuid4

from storage import canonical_json, read_only, require_schema, sha256

PROVIDER = "open-meteo-era5"
ADAPTER_VERSION = "open-meteo-v1"
ENDPOINT = "https://archive-api.open-meteo.com/v1/archive"
VARIABLES = ("temperature_2m", "apparent_temperature", "relative_humidity_2m", "wind_speed_10m")


def number(value):
    return type(value) in (int, float) and math.isfinite(value)


def request_for(activity, now=None):
    coords = activity.get("start_latlng")
    if not isinstance(coords, list) or len(coords) != 2:
        return None, "No location data"
    if not all(number(v) for v in coords) or not -90 <= coords[0] <= 90 or not -180 <= coords[1] <= 180:
        return None, "Invalid location data"
    try:
        start = datetime.fromisoformat(activity["start_date"].replace("Z", "+00:00"))
        if start.utcoffset() is None:
            raise ValueError("Timestamp needs a timezone")
        start = start.astimezone(timezone.utc)
    except (KeyError, ValueError, AttributeError, TypeError):
        return None, "Invalid activity start time"
    now = now or datetime.now(timezone.utc)
    if start.date() > (now - timedelta(days=5)).date():
        return None, "ERA5 archive not ready for this date; retry after at least five days"
    if start.year < 1940:
        return None, "Activity predates ERA5 archive"
    day = start.date().isoformat()
    parameters = {"latitude": coords[0], "longitude": coords[1], "start_date": day, "end_date": day,
                  "hourly": ",".join(VARIABLES), "models": "era5", "temperature_unit": "fahrenheit",
                  "wind_speed_unit": "mph", "timezone": "GMT", "timeformat": "unixtime"}
    return {"url": ENDPOINT + "?" + urlencode(parameters), "parameters": parameters,
            "activity_start_time": int(start.timestamp()),
            "selected_hour": int(start.replace(minute=0, second=0, microsecond=0).timestamp())}, None


def normalize(response, request):
    if not isinstance(response, dict) or response.get("error"):
        raise ValueError("Weather provider returned an error")
    expected = {"time": "unixtime", "temperature_2m": "°F", "apparent_temperature": "°F",
                "relative_humidity_2m": "%", "wind_speed_10m": "mp/h"}
    units = response.get("hourly_units", {})
    if any(units.get(key) != value for key, value in expected.items()):
        raise ValueError("Unexpected weather units; refusing to store incorrectly scaled values")
    hourly = response.get("hourly", {})
    times = hourly.get("time", [])
    if not isinstance(times, list) or times.count(request["selected_hour"]) != 1:
        raise ValueError("Requested UTC hour missing or duplicated in weather response")
    index = times.index(request["selected_hour"])
    values = []
    for key in VARIABLES:
        series = hourly.get(key)
        if not isinstance(series, list) or len(series) != len(times) or not number(series[index]):
            raise ValueError(f"Missing or invalid weather value: {key}")
        values.append(series[index])
    temperature, apparent, humidity, wind = values
    if not 0 <= humidity <= 100 or wind < 0:
        raise ValueError("Weather humidity or wind outside valid range")
    return {"time": request["selected_hour"], "temperature": temperature, "apparentTemperature": apparent,
            "humidity": humidity / 100, "windSpeed": wind,
            "units": {"temperature": "fahrenheit", "apparentTemperature": "fahrenheit", "humidity": "fraction", "windSpeed": "mph"}}


def download(url):
    context = ssl.create_default_context()
    # Some macOS Python installs lack their own CA file. Add the OS CA bundle;
    # keep certificate and hostname verification enabled.
    if not ssl.get_default_verify_paths().cafile and Path("/etc/ssl/cert.pem").is_file():
        context.load_verify_locations(cafile="/etc/ssl/cert.pem")
    try:
        with urlopen(url, timeout=30, context=context) as response:
            return response.status, response.read()
    except HTTPError as error:
        return error.code, error.read()


def request_signature(activity):
    inputs = {"adapter": ADAPTER_VERSION, "provider": PROVIDER,
              "start_date": activity.get("start_date"), "start_latlng": activity.get("start_latlng")}
    return inputs, sha256(canonical_json(inputs).encode("utf8"))


def cached_result(connection, activity_id, signature, unavailable):
    for cached in connection.execute("SELECT * FROM weather WHERE activity_id=? AND provider=? AND status != 'failed' ORDER BY id DESC", (activity_id, PROVIDER)):
        payload = json.loads(cached["payload_json"])
        same_inputs = json.loads(cached["provenance_json"]).get("request_signature") == signature
        useful = (not unavailable and cached["status"] == "available") or (
            unavailable and cached["status"] == "unavailable" and payload.get("error") == unavailable)
        if same_inputs and useful:
            return {"activity_id": activity_id, "weather_id": cached["id"], "status": cached["status"],
                    "cached": True, "payload": payload}
    return None


def fetch_weather(database, activity_id, refresh=False, downloader=download, batch_backup=None):
    database = Path(database).resolve()
    with read_only(database) as connection:
        require_schema(connection)
        row = connection.execute("SELECT * FROM current_activities WHERE activity_id=?", (activity_id,)).fetchone()
        if row is None:
            raise ValueError(f"Activity {activity_id} is not imported")
        activity = json.loads(row["payload_json"])
        request, unavailable = request_for(activity)
        inputs, signature = request_signature(activity)
        if not refresh:
            cached = cached_result(connection, activity_id, signature, unavailable)
            if cached:
                return cached
        activity_hash = row["payload_sha256"]
    if batch_backup is not None and not Path(batch_backup).is_file():
        raise ValueError("Batch backup is missing; refusing to write weather")
    timestamp = datetime.now(timezone.utc).isoformat()
    archive = database.parent / "weather-fetches" / (datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid4().hex[:12])
    archive.mkdir(parents=True, exist_ok=False)
    provenance = {**inputs, "activity_payload_sha256": activity_hash, "request_signature": signature,
                  "request": request, "archive_directory": str(archive),
                  "hour_selection": "UTC hour at or immediately before activity start; no interpolation",
                  "data_kind": "ERA5 reanalysis estimate at the activity start location"}
    status = "unavailable" if unavailable else "available"
    payload = {"error": unavailable} if unavailable else None
    if request:
        try:
            http_status, raw = downloader(request["url"])
            with (archive / "response.json").open("xb") as file:
                file.write(raw)
            provenance.update(http_status=http_status, response_sha256=sha256(raw))
            if http_status != 200:
                raise ValueError(f"Weather provider HTTP {http_status}; no automatic retry")
            payload = normalize(json.loads(raw), request)
        except (OSError, URLError, ValueError) as error:
            status = "failed"
            payload = {"error": str(error)}
    if batch_backup is None:
        batch_backup = archive / "database-before-fetch.sqlite3"
        with read_only(database) as existing, sqlite3.connect(batch_backup) as backup:
            existing.backup(backup)
    provenance["database_backup"] = str(Path(batch_backup).resolve())
    with (archive / "request.json").open("x") as file:
        json.dump(provenance, file, indent=2)
    with sqlite3.connect(database) as connection:
        connection.execute("PRAGMA foreign_keys=ON")
        cursor = connection.execute("""INSERT INTO weather
            (activity_id,provider,weather_time,retrieved_at,status,payload_json,provenance_json)
            VALUES (?,?,?,?,?,?,?)""", (activity_id, PROVIDER, payload.get("time"), timestamp, status,
                                         canonical_json(payload), canonical_json(provenance)))
        weather_id = cursor.lastrowid
    result = {"activity_id": activity_id, "activity_name": activity.get("name"), "weather_id": weather_id,
              "status": status, "cached": False, "payload": payload, "archive_directory": str(archive)}
    with (archive / "result.json").open("x") as file:
        json.dump(result, file, indent=2)
    return result


def weather_history(database, activity_id):
    with read_only(database) as connection:
        require_schema(connection)
        return [{**dict(row), "payload_json": json.loads(row["payload_json"]),
                 "provenance_json": json.loads(row["provenance_json"])} for row in connection.execute(
                     "SELECT * FROM weather WHERE activity_id=? ORDER BY id", (activity_id,))]


def frontend_weather(database, activities_file):
    activities = json.loads(Path(activities_file).read_bytes())
    records = {}
    counts = {"available": 0, "unavailable": 0, "missing": 0, "stale": 0}
    with read_only(database) as connection:
        require_schema(connection)
        for activity in activities:
            activity_id = activity.get("id")
            if not activity_id:
                continue
            request, unavailable = request_for(activity)
            _, signature = request_signature(activity)
            cached = cached_result(connection, activity_id, signature, unavailable)
            if cached:
                record = {"activity_id": activity_id, "provider": PROVIDER,
                          "status": cached["status"], "payload": cached["payload"]}
            elif unavailable:
                record = {"activity_id": activity_id, "status": "unavailable", "payload": {"error": unavailable}}
            else:
                previous = connection.execute("SELECT provenance_json FROM weather WHERE activity_id=? AND provider=?", (activity_id, PROVIDER)).fetchall()
                same_inputs = any(json.loads(row[0]).get("request_signature") == signature for row in previous)
                status = "stale" if previous and not same_inputs else "missing"
                record = {"activity_id": activity_id, "status": status, "payload": {"error":
                    "Weather needs refreshing after an activity change" if status == "stale" else "Weather has not been fetched successfully for this activity"}}
            records[str(activity_id)] = record
            counts[record["status"]] += 1
    return {"weatherByActivityId": records, "weatherInfo": counts}
