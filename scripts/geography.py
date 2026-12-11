"""Offline state/country assignment with append-only cache and manual corrections."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import math
from pathlib import Path
import sqlite3
import struct
from uuid import uuid4
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
VERSION = 'start-point-v3'
US_STATES = set('AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split())
SCHEMA = '''
CREATE TABLE IF NOT EXISTS datasets(id TEXT PRIMARY KEY, created_at TEXT NOT NULL, sources_json TEXT NOT NULL, catalog_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS assignments(id INTEGER PRIMARY KEY, activity_id INTEGER NOT NULL, input_key TEXT NOT NULL, dataset_id TEXT NOT NULL REFERENCES datasets(id), status TEXT NOT NULL, place_id TEXT, reason TEXT, created_at TEXT NOT NULL, UNIQUE(activity_id,input_key,dataset_id));
CREATE TABLE IF NOT EXISTS overrides(id INTEGER PRIMARY KEY, activity_id INTEGER NOT NULL, input_key TEXT NOT NULL, place_id TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS overrides_by_activity ON overrides(activity_id,id);
PRAGMA user_version=1;
'''

def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False)

def digest(raw):
    return hashlib.sha256(raw).hexdigest()

def now():
    return datetime.now(timezone.utc).isoformat()

def cache_path(data_directory):
    return Path(data_directory) / 'geography' / 'locations.sqlite3'

def connect(database, readonly=False):
    connection = sqlite3.connect(Path(database).resolve().as_uri() + '?mode=ro', uri=True) if readonly else sqlite3.connect(database)
    connection.row_factory = sqlite3.Row
    connection.execute('PRAGMA foreign_keys=ON')
    if connection.execute('PRAGMA user_version').fetchone()[0] != 1:
        connection.close()
        raise ValueError('Unsupported geography cache version; original data retained')
    return connection

def backup(database, label):
    database = Path(database)
    if not database.exists():
        return
    directory = database.parent / 'backups'
    directory.mkdir(exist_ok=True)
    destination = directory / f'{label}-{uuid4().hex}.sqlite3'
    with sqlite3.connect(database) as source, sqlite3.connect(destination) as target:
        source.backup(target)

def read_shapes(filename):
    """Read polygon XY rings and DBF attributes from a trusted boundary ZIP.

    Rings are retained, including holes and disconnected islands. PolygonZ/M
    records use the same XY prefix; additional dimensions are not needed.
    """
    with ZipFile(filename) as archive:
        shp = next(n for n in archive.namelist() if n.endswith('.shp'))
        dbf = shp[:-4] + '.dbf'
        shape = archive.read(shp)
        attributes = archive.read(dbf)
        encoding = 'utf-8'
        if shp[:-4] + '.cpg' in archive.namelist():
            encoding = archive.read(shp[:-4] + '.cpg').decode().strip()
            if encoding == '1252': encoding = 'cp1252'
        count, header_length, record_length = struct.unpack_from('<IHH', attributes, 4)
        fields = []
        position = 32
        while attributes[position] != 13:
            name = attributes[position:position + 11].split(b'\0')[0].decode('ascii')
            fields.append((name, attributes[position + 16]))
            position += 32
        records = []
        for i in range(count):
            record = attributes[header_length + i * record_length:header_length + (i + 1) * record_length]
            values, offset = {}, 1
            for name, length in fields:
                values[name] = record[offset:offset + length].decode(encoding).strip(' \x00')
                offset += length
            records.append(None if record[:1] == b'*' else values)
        position, result = 100, []
        while position < len(shape):
            _, words = struct.unpack_from('>II', shape, position)
            body = shape[position + 8:position + 8 + words * 2]
            position += 8 + words * 2
            kind = struct.unpack_from('<I', body)[0]
            rings = []
            if kind in (5, 15, 25):
                parts, points = struct.unpack_from('<II', body, 36)
                indices = list(struct.unpack_from('<' + 'I' * parts, body, 44)) + [points]
                xy = list(struct.iter_unpack('<dd', body[44 + 4 * parts:44 + 4 * parts + points * 16]))
                rings = [xy[indices[i]:indices[i + 1]] for i in range(parts)]
            elif kind != 0:
                raise ValueError('Boundary source contains non-polygon geometry')
            result.append(rings)
        if len(result) != len(records):
            raise ValueError('Boundary geometry and attribute counts differ')
        return [(values, rings) for values, rings in zip(records, result) if values and rings]

def ring_bbox(ring):
    return (min(p[0] for p in ring), min(p[1] for p in ring), max(p[0] for p in ring), max(p[1] for p in ring))

def bbox_contains(bounds, point):
    return bounds[0] <= point[0] <= bounds[2] and bounds[1] <= point[1] <= bounds[3]

def point_in_ring(point, ring):
    """Return inside/outside/edge. Even/odd crossing supports either winding."""
    x, y = point
    inside = False
    for (ax, ay), (bx, by) in zip(ring, ring[1:] + ring[:1]):
        if abs((x - ax) * (by - ay) - (y - ay) * (bx - ax)) <= 1e-12 and min(ax, bx) - 1e-10 <= x <= max(ax, bx) + 1e-10 and min(ay, by) - 1e-10 <= y <= max(ay, by) + 1e-10:
            return 'edge'
        if (ay > y) != (by > y) and x < (bx - ax) * (y - ay) / (by - ay) + ax:
            inside = not inside
    return 'inside' if inside else 'outside'

def feature_contains(point, rings):
    inside = False
    for bounds, ring in rings:
        if not bbox_contains(bounds, point):
            continue
        relation = point_in_ring(point, ring)
        if relation == 'edge': return 'edge'
        if relation == 'inside': inside = not inside
    return 'inside' if inside else 'outside'

def features(states, countries):
    result = []
    for values, rings in read_shapes(states):
        code = values['STUSPS']
        if code in US_STATES:
            result.append({'place_id': 'US-' + code, 'name': values['NAME'], 'kind': 'state', 'country': 'USA', 'rings': [(ring_bbox(r), r) for r in rings]})
    for values, rings in read_shapes(countries):
        code = values['ADM0_A3']
        result.append({'place_id': 'COUNTRY-' + code, 'name': values['ADMIN'], 'kind': 'country', 'country': code, 'rings': [(ring_bbox(r), r) for r in rings]})
    return result

def coordinates(activity):
    value = activity.get('start_latlng')
    if isinstance(value, list) and len(value) == 2 and all(type(v) in (int, float) and math.isfinite(v) for v in value) and abs(value[0]) <= 90 and abs(value[1]) <= 180:
        return value
    return None

def input_key(activity):
    return digest(canonical(coordinates(activity)).encode())

def classify(activity, boundaries):
    coords = coordinates(activity)
    if coords is None:
        return {'status': 'unassigned', 'place_id': None, 'reason': 'No valid starting coordinates'}
    point = (coords[1], coords[0])
    for kind in ('state', 'country'):
        matches, edge = [], False
        for feature in boundaries:
            if feature['kind'] != kind: continue
            relation = feature_contains(point, feature['rings'])
            if relation == 'edge': edge = True
            if relation == 'inside': matches.append(feature)
        if edge or len(matches) > 1:
            return {'status': 'unassigned', 'place_id': None, 'reason': 'Starting point is on or ambiguously overlaps a boundary'}
        if len(matches) == 1:
            feature = matches[0]
            if feature['country'] == 'USA' and kind == 'country':
                return {'status': 'unassigned', 'place_id': None, 'reason': 'US starting point could not be assigned to one of the 50 states'}
            return {'status': 'assigned', 'place_id': feature['place_id'], 'reason': None}
    return {'status': 'unassigned', 'place_id': None, 'reason': 'Starting point is outside the available boundaries'}

def prepare(data_directory, states, countries):
    database = cache_path(data_directory)
    database.parent.mkdir(parents=True, exist_ok=True)
    sources = {}
    snapshots = database.parent / 'boundaries'
    snapshots.mkdir(exist_ok=True)
    for name, filename in [('states', states), ('countries', countries)]:
        raw = Path(filename).read_bytes()
        checksum = digest(raw)
        archived = snapshots / f'{checksum}.zip'
        if archived.exists():
            if digest(archived.read_bytes()) != checksum:
                raise ValueError('Archived boundary source changed; original files retained')
        else:
            with archived.open('xb') as destination: destination.write(raw)
        sources[name] = {'path': str(archived.relative_to(database.parent)), 'sha256': checksum}
    identifier = digest(canonical({'algorithm': VERSION, 'sources': {k: v['sha256'] for k, v in sources.items()}}).encode())
    boundaries = features(states, countries)
    catalog = [{k: f[k] for k in ('place_id', 'name', 'kind', 'country')} for f in boundaries if f['place_id'] != 'COUNTRY-USA']
    if len([p for p in catalog if p['kind'] == 'state']) != 50 or len({p['place_id'] for p in catalog}) != len(catalog):
        raise ValueError('Expected 50 unique US states and unique country codes')
    backup(database, 'before-boundary-setup')
    if not database.exists():
        with sqlite3.connect(database) as connection: connection.executescript(SCHEMA)
    with connect(database) as connection:
        connection.execute('INSERT OR IGNORE INTO datasets VALUES(?,?,?,?)', (identifier, now(), canonical(sources), canonical(catalog)))
    return {'dataset_id': identifier, 'places': len(catalog), 'database': str(database)}


def active_dataset(connection):
    return connection.execute('SELECT * FROM datasets ORDER BY created_at DESC LIMIT 1').fetchone()


def source_path(database, source):
    path = Path(source['path'])
    return path if path.is_absolute() else Path(database).parent / path


def refresh(data_directory, activities):
    database = cache_path(data_directory)
    if not database.exists(): return {'phase': 'unavailable', 'message': 'Offline geographic boundaries have not been prepared'}
    with connect(database) as connection:
        dataset = active_dataset(connection)
        if not dataset: return {'phase': 'unavailable', 'message': 'No geographic boundary dataset is available'}
        known = {(r['activity_id'], r['input_key']) for r in connection.execute('SELECT activity_id,input_key FROM assignments WHERE dataset_id=?', (dataset['id'],))}
        pending = [a for a in activities if a.get('type') == 'Run' and (a['id'], input_key(a)) not in known]
        if not pending: return {'phase': 'current', 'processed': 0}
        sources = json.loads(dataset['sources_json'])
        for source in sources.values():
            if digest(source_path(database, source).read_bytes()) != source['sha256']: raise ValueError('Geographic boundary source was modified; cache history retained')
        boundaries = features(source_path(database, sources['states']), source_path(database, sources['countries']))
        backup(database, 'before-location-backfill')
        for activity in pending:
            assignment = classify(activity, boundaries)
            connection.execute('INSERT OR IGNORE INTO assignments(activity_id,input_key,dataset_id,status,place_id,reason,created_at) VALUES(?,?,?,?,?,?,?)',
                               (activity['id'], input_key(activity), dataset['id'], assignment['status'], assignment['place_id'], assignment['reason'], now()))
            connection.commit()
        return {'phase': 'current', 'processed': len(pending)}


def frontend(data_directory, activities):
    database = cache_path(data_directory)
    if not database.exists(): return {'geographyByActivityId': {}, 'geographyOptions': [], 'geographyInfo': {'warning': 'State/country points: offline boundaries have not been prepared'}}
    with connect(database, readonly=True) as connection:
        dataset = active_dataset(connection)
        if not dataset: raise ValueError('No geographic boundary dataset')
        catalog = json.loads(dataset['catalog_json'])
        places = {p['place_id']: p for p in catalog}
        assigned = {(r['activity_id'], r['input_key']): dict(r) for r in connection.execute('SELECT * FROM assignments WHERE dataset_id=? ORDER BY id', (dataset['id'],))}
        overrides = {r['activity_id']: dict(r) for r in connection.execute('SELECT * FROM overrides ORDER BY id')}
        result, counts = {}, {'assigned': 0, 'unassigned': 0, 'manual': 0}
        for activity in activities:
            if activity.get('type') != 'Run': continue
            key = input_key(activity)
            record = assigned.get((activity['id'], key))
            if not record or record['input_key'] != key:
                record = {'status': 'unassigned', 'place_id': None, 'reason': 'Starting point needs local location processing'}
            override = overrides.get(activity['id'])
            manual = bool(override and override['input_key'] == key and override['place_id'] in places)
            if manual: record = {'status': 'assigned', 'place_id': override['place_id'], 'reason': None}
            place = places.get(record['place_id'])
            status = 'assigned' if place else 'unassigned'
            counts[status] += 1
            if manual: counts['manual'] += 1
            result[str(activity['id'])] = {'activity_id': activity['id'], 'input_key': key, 'start_latlng': coordinates(activity),
                'status': status, 'place': place, 'reason': record['reason'], 'source': 'manual' if manual else 'boundary', 'dataset_id': dataset['id']}
        return {'geographyByActivityId': result, 'geographyOptions': sorted(catalog, key=lambda p: (p['kind'] != 'state', p['name'])), 'geographyInfo': {**counts, 'dataset_id': dataset['id']}}


def set_override(data_directory, activities, activity_id, place_id):
    activity = next((a for a in activities if a['id'] == activity_id and a.get('type') == 'Run'), None)
    if not activity: raise ValueError('Location corrections require a saved running activity')
    database = cache_path(data_directory)
    with connect(database, readonly=True) as connection:
        dataset = active_dataset(connection)
        places = {p['place_id'] for p in json.loads(dataset['catalog_json'])}
    if place_id is not None and place_id not in places: raise ValueError('Unknown state or country')
    backup(database, 'before-location-correction')
    with connect(database) as connection:
        connection.execute('INSERT INTO overrides(activity_id,input_key,place_id,created_at) VALUES(?,?,?,?)', (activity_id, input_key(activity), place_id, now()))
    return {'activity_id': activity_id, 'place_id': place_id, 'source': 'manual' if place_id else 'boundary'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data-directory', type=Path, default=ROOT / 'data')
    parser.add_argument('--activities-file', type=Path, default=ROOT / 'strava-data.json')
    commands = parser.add_subparsers(dest='command', required=True)
    setup = commands.add_parser('prepare'); setup.add_argument('--states', type=Path, required=True); setup.add_argument('--countries', type=Path, required=True)
    commands.add_parser('backfill'); commands.add_parser('frontend')
    correction = commands.add_parser('override'); correction.add_argument('activity_id', type=int); correction.add_argument('--place'); correction.add_argument('--clear', action='store_true')
    args = parser.parse_args()
    try:
        if args.command == 'prepare': result = prepare(args.data_directory, args.states, args.countries)
        else:
            activities = json.loads(args.activities_file.read_bytes())
            if args.command == 'backfill': result = refresh(args.data_directory, activities)
            elif args.command == 'frontend': result = frontend(args.data_directory, activities)
            else:
                if args.clear == bool(args.place): raise ValueError('Use either --place PLACE_ID or --clear')
                result = set_override(args.data_directory, activities, args.activity_id, args.place)
        print(json.dumps(result, ensure_ascii=False))
    except (OSError, ValueError, sqlite3.Error, KeyError, StopIteration) as error:
        parser.exit(1, f'Geographic lookup failed: {error}\n')

if __name__ == '__main__': main()
