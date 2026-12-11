import json
from pathlib import Path
import sqlite3
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import geography as geo


def square(x, y, size=1):
    return [(x, y), (x+size, y), (x+size, y+size), (x, y+size), (x, y)]


def feature(code, rings, kind='state'):
    return {'place_id': 'US-'+code if kind == 'state' else 'COUNTRY-'+code, 'name': code, 'kind': kind,
            'country': 'USA' if kind == 'state' else code, 'rings': [(geo.ring_bbox(r), r) for r in rings]}


class GeometryTests(unittest.TestCase):
    def test_point_in_polygon_holes_islands_and_shared_edges(self):
        rings = [(geo.ring_bbox(r), r) for r in [square(0, 0, 4), square(1, 1), square(8, 8)]]
        self.assertEqual(geo.feature_contains((.5, .5), rings), 'inside')
        self.assertEqual(geo.feature_contains((1.5, 1.5), rings), 'outside')
        self.assertEqual(geo.feature_contains((8.5, 8.5), rings), 'inside')
        self.assertEqual(geo.feature_contains((4, 2), rings), 'edge')
        result = geo.classify({'start_latlng': [.5, 1]}, [feature('MA', [square(0, 0)]), feature('NY', [square(1, 0)])])
        self.assertEqual(result['status'], 'unassigned')

    def test_state_precedes_coarse_country_and_us_never_counts_twice(self):
        boundaries = [feature('MA', [square(0, 0)]), feature('USA', [square(-1, -1, 5)], 'country'), feature('CAN', [square(5, 5)], 'country')]
        self.assertEqual(geo.classify({'start_latlng': [.5, .5]}, boundaries)['place_id'], 'US-MA')
        self.assertEqual(geo.classify({'start_latlng': [5.5, 5.5]}, boundaries)['place_id'], 'COUNTRY-CAN')
        self.assertEqual(geo.classify({'start_latlng': [2, 2]}, boundaries)['status'], 'unassigned')
        for coords in [None, [], [True, 1], [100, 1], [1, float('nan')]]:
            self.assertEqual(geo.classify({'start_latlng': coords}, boundaries)['status'], 'unassigned')

    def test_shapefile_parser_retains_rings_and_trims_dbf_null_padding(self):
        ring = square(0, 0)
        body = struct.pack('<I4d2I', 5, 0, 0, 1, 1, 1, len(ring)) + struct.pack('<I', 0) + b''.join(struct.pack('<dd', *p) for p in ring)
        shape = bytes(100) + struct.pack('>II', 1, len(body)//2) + body
        header = bytearray(32)
        struct.pack_into('<IHH', header, 4, 1, 65, 9)
        field = bytearray(32); field[:4] = b'NAME'; field[11] = ord('C'); field[16] = 8
        attrs = bytes(header) + bytes(field) + b'\r' + b' ' + b'Canada\0\0'
        with tempfile.TemporaryDirectory() as root:
            filename = Path(root)/'fixture.zip'
            with ZipFile(filename, 'w') as archive:
                archive.writestr('fixture.shp', shape); archive.writestr('fixture.dbf', attrs)
            records = geo.read_shapes(filename)
        self.assertEqual(records[0][0]['NAME'], 'Canada')
        self.assertEqual(records[0][1][0], ring)


class CacheTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(); self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.states = self.root/'states.zip'; self.states.write_bytes(b'fixture states')
        self.countries = self.root/'countries.zip'; self.countries.write_bytes(b'fixture countries')
        self.boundaries = [feature(code, [square(0, 0)] if code == 'MA' else []) for code in geo.US_STATES] + [feature('CAN', [square(5, 5)], 'country')]
        self.mock = patch.object(geo, 'features', return_value=self.boundaries); self.mock.start(); self.addCleanup(self.mock.stop)
        geo.prepare(self.root, self.states, self.countries)
        self.activity = {'id': 11, 'type': 'Run', 'distance': 5000, 'start_latlng': [.5, .5]}

    def test_cache_is_idempotent_and_coordinate_reversions_reuse_history(self):
        self.assertEqual(geo.refresh(self.root, [self.activity])['processed'], 1)
        self.assertEqual(geo.refresh(self.root, [self.activity])['processed'], 0)
        self.activity['start_latlng'] = [5.5, 5.5]
        geo.refresh(self.root, [self.activity])
        self.assertEqual(geo.frontend(self.root, [self.activity])['geographyByActivityId']['11']['place']['place_id'], 'COUNTRY-CAN')
        self.activity['start_latlng'] = [.5, .5]
        self.assertEqual(geo.refresh(self.root, [self.activity])['processed'], 0)
        self.assertEqual(geo.frontend(self.root, [self.activity])['geographyByActivityId']['11']['place']['place_id'], 'US-MA')
        with geo.connect(geo.cache_path(self.root), True) as c:
            self.assertEqual(c.execute('SELECT COUNT(*) FROM assignments').fetchone()[0], 2)

    def test_manual_corrections_clear_to_automatic_and_preserve_history(self):
        geo.refresh(self.root, [self.activity])
        geo.set_override(self.root, [self.activity], 11, 'COUNTRY-CAN')
        record = geo.frontend(self.root, [self.activity])['geographyByActivityId']['11']
        self.assertEqual(record['source'], 'manual')
        self.assertEqual(record['place']['place_id'], 'COUNTRY-CAN')
        geo.set_override(self.root, [self.activity], 11, None)
        self.assertEqual(geo.frontend(self.root, [self.activity])['geographyByActivityId']['11']['place']['place_id'], 'US-MA')
        with geo.connect(geo.cache_path(self.root), True) as c:
            self.assertEqual(c.execute('SELECT COUNT(*) FROM overrides').fetchone()[0], 2)
        self.assertTrue(list((geo.cache_path(self.root).parent/'backups').glob('before-location-correction-*')))

    def test_manual_without_gps_and_changed_coordinates_do_not_reuse_stale_assignments(self):
        self.activity['start_latlng'] = []
        geo.refresh(self.root, [self.activity])
        geo.set_override(self.root, [self.activity], 11, 'US-MA')
        self.assertEqual(geo.frontend(self.root, [self.activity])['geographyInfo']['manual'], 1)
        self.activity['start_latlng'] = [5.5, 5.5]
        self.assertEqual(geo.frontend(self.root, [self.activity])['geographyByActivityId']['11']['status'], 'unassigned')

    def test_reads_are_readonly_and_unknown_places_or_modified_sources_fail_safely(self):
        geo.refresh(self.root, [self.activity])
        database = geo.cache_path(self.root); before = database.read_bytes()
        geo.frontend(self.root, [self.activity])
        self.assertEqual(database.read_bytes(), before)
        with self.assertRaises(ValueError): geo.set_override(self.root, [self.activity], 11, 'not-a-place')
        with geo.connect(database, True) as connection:
            source = json.loads(geo.active_dataset(connection)['sources_json'])['states']
        geo.source_path(database, source).write_bytes(b'modified')
        with self.assertRaises(ValueError): geo.refresh(self.root, [{**self.activity, 'id': 22}])
        self.assertEqual(database.read_bytes(), before)

    def test_missing_dataset_does_not_create_anything_during_reads(self):
        directory = self.root/'missing'
        self.assertIn('warning', geo.frontend(directory, [self.activity])['geographyInfo'])
        self.assertFalse(directory.exists())

    def test_boundary_snapshots_survive_replaced_downloads_and_new_versions_preserve_old_rows(self):
        geo.refresh(self.root, [self.activity])
        self.states.write_bytes(b'new downloaded boundary version')
        self.assertEqual(geo.refresh(self.root, [{**self.activity, 'id': 22}])['processed'], 1)
        geo.prepare(self.root, self.states, self.countries)
        self.assertEqual(geo.refresh(self.root, [self.activity])['processed'], 1)
        with geo.connect(geo.cache_path(self.root), True) as connection:
            self.assertEqual(connection.execute('SELECT COUNT(*) FROM datasets').fetchone()[0], 2)
            self.assertEqual(connection.execute('SELECT COUNT(*) FROM assignments').fetchone()[0], 3)
        self.assertEqual(len(list((geo.cache_path(self.root).parent/'boundaries').glob('*.zip'))), 3)
