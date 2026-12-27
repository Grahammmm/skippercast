"""Drive the water stage through the real region CLI with a synthetic CUSP manifest and tiles."""

import hashlib
import json
import math
import socket
from zipfile import ZipFile

import pytest
from pyproj import CRS, Transformer
import shapefile
from shapely.geometry import LineString, Point, shape

from scripts.relief import region as cli
from scripts.shoreline import import_cusp as cusp
from skippercast.paths import repo_root
from skippercast.platform.shoreline import feature_lines, slim_shoreline
from skippercast.relief import water
from tests.unit.test_cusp_shoreline import NOAA, tile

_REGION = 'synthetic-coast'
_BOUNDS = [-120.0, 38.0, -119.95, 38.04]  # Frame tiles: 12/682/1579 (offshore) and 12/683/1579 (coast).
_FRAME = (-120.0, 38.0, -119.95, 38.04)
_WEST, _EAST, _DECOY = '12/682/1579', '12/683/1579', '12/690/1570'
_OFFSHORE = '12/680/1579'  # Outside the frame; sorts before the unavailable frame tile.
_OUTPUTS = ('water.geojson', 'water.json')


def _sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _line(name, accuracy, *lonlat):
    """One NOAA feature for tile ``name`` with positions given in degrees."""
    z, x, y = map(int, name.split('/'))
    points = []
    for lon, lat in lonlat:
        row = (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * 2 ** z
        points.append((round(((lon + 180) / 360 * 2 ** z - x) * 4096), round((row - y) * 4096)))
    props = dict(NOAA) if accuracy is None else dict(NOAA, HOR_ACC=accuracy)
    if accuracy is None:
        del props['HOR_ACC']
    return props, points


def _coast(accuracy='18'):
    # A north-south coast with the land side at the inland east frame edge.
    return _line(_EAST, accuracy, (-119.962, 38.06), (-119.962, 37.997))


_ISLAND = _line(_EAST, '4.31', (-119.968, 38.019), (-119.966, 38.019), (-119.966, 38.021),
                (-119.968, 38.021), (-119.968, 38.019))


class Inputs:
    def __init__(self, root):
        self.root = root
        self.dir = root / 'cusp'
        self.manifest = self.dir / 'manifest.json'
        self.config = root / 'region.json'
        self.out = root / 'out'
        self.region = self.out / _REGION
        self.write_config({'id': _REGION, 'bounds': _BOUNDS})

    def write_config(self, doc):
        self.config.write_text(json.dumps(doc), encoding='utf-8')

    def tile_path(self, name):
        return self.dir / 'tiles' / f'{name}.pbf'

    def write(self, tiles, regions=None):
        """``tiles`` maps a tile id to its features, or to None for an unavailable row."""
        rows = []
        for name, features in tiles.items():
            if features is None:
                rows.append({'status': 'unavailable', 'tile': name})
                continue
            path = self.tile_path(name)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(tile(features))
            rows.append({'bytes': path.stat().st_size, 'path': str(path), 'sha256': _sha(path),
                         'status': 'served', 'tile': name})
        doc = {'regions': {_REGION: {'bounds': _BOUNDS}} if regions is None else regions, 'tiles': rows}
        self.manifest.parent.mkdir(parents=True, exist_ok=True)
        self.manifest.write_text(json.dumps(doc), encoding='utf-8')
        return doc


def _off_frame_coast(accuracy):
    return _line(_DECOY, accuracy, (-119.4, 38.6), (-119.39, 38.6))


def _default_tiles(coast='18'):
    return {_WEST: None, _EAST: [_coast(coast), _ISLAND], _DECOY: [_off_frame_coast('2')]}


@pytest.fixture
def held(tmp_path):
    inputs = Inputs(tmp_path)
    inputs.write(_default_tiles())
    return inputs


def _run(inputs, out=None):
    return cli.main(['water', '--out', str(out or inputs.out), '--region', _REGION,
                     '--region-config', str(inputs.config), '--shoreline-manifest', str(inputs.manifest)])


def _receipt_path(region):
    return region / 'stages' / 'water.json'


def _receipt(region):
    return json.loads(_receipt_path(region).read_bytes())


def _inputs(inputs, tiles=(_EAST, _DECOY)):
    return [{'path': str(inputs.manifest), 'role': 'shoreline-manifest', 'sha256': _sha(inputs.manifest)},
            {'path': str(inputs.config), 'role': 'region', 'sha256': _sha(inputs.config)},
            *[{'path': str(inputs.tile_path(name)), 'role': 'shoreline-tile', 'sha256': _sha(inputs.tile_path(name))}
              for name in tiles]]


def _output_paths(region):
    return [region / 'water' / name for name in _OUTPUTS]


def _no_output(region):
    assert not (region / 'water').exists()


def _expected(inputs):
    """The same decode the reviewed builder does, scored by the public RMSC-09 function."""
    doc = json.loads(inputs.manifest.read_bytes())
    data = {row['tile']: inputs.tile_path(row['tile']).read_bytes() for row in doc['tiles'] if row['status'] == 'served'}
    collection = cusp.extract(_REGION, _BOUNDS, get=lambda t: data.get('/'.join(map(str, t))))
    published = slim_shoreline(collection)
    lines = [(LineString(c), float(f['properties']['HOR_ACC']))
             for f in published['features'] for c in feature_lines(f['geometry'])]
    close_m = max(a for _, a in lines)
    return water.ocean_polygon(lines, _FRAME, close_m=close_m, connect_m=250.0)


@pytest.mark.parametrize('coast,off_frame,close_m,accuracies', [
    pytest.param('18', False, water.CLOSE_M, [4.31, 18.0], id='C1: in-frame-only north-B parity at 18 m'),
    pytest.param('12', True, 12.0, [2.0, 4.31, 12.0], id='C1: close_m is the decoded maximum HOR_ACC, not a fixed 18'),
])
def test_C1_receipt_and_outputs(held, monkeypatch, capsys, coast, off_frame, close_m, accuracies):
    """C1: Dropping a listed tile, re-typing the radii or decoding unlisted bytes changes this receipt or report."""
    def offline(*args, **kwargs):
        raise AssertionError('the water stage must not open a network connection')

    monkeypatch.setattr(socket.socket, 'connect', offline)
    monkeypatch.setattr(socket, 'getaddrinfo', offline)
    tiles = _default_tiles(coast)
    if not off_frame:
        del tiles[_DECOY]
    served = tuple(name for name in (_EAST, _DECOY) if name in tiles)
    held.write(tiles)
    # The reviewed builder's constants (build_water.py:67, sha256 5b17edd6...): the rule's north-B instance and the
    # connectivity radius, pinned here so neither is re-typed silently.
    assert (water.CLOSE_M, water.CONNECT_M) == (18.0, 250.0)
    assert _run(held) == 0
    receipt = _receipt(held.region)
    assert capsys.readouterr() == (f'[water] OK generation {receipt["generation"][:12]}: 2 outputs, attempt 1\n', '')
    assert (receipt['status'], receipt['rc'], receipt['held_reason'], receipt['error']) == ('ok', 0, None, None)
    assert receipt['inputs'] == _inputs(held, served)
    assert receipt['params'] == {'close_m': 'max stated HOR_ACC', 'connect_m': 250.0}
    assert receipt['metrics'] == {'close_m': close_m, 'connect_m': 250.0}
    assert (receipt['upstream'], receipt['target']) == ([], 'water')
    geojson, report_path = _output_paths(held.region)
    assert receipt['outputs'] == [{'path': f'water/{p.name}', 'sha256': _sha(p), 'bytes': p.stat().st_size}
                                  for p in (geojson, report_path)]

    expected_water, expected_report = _expected(held)
    assert json.loads(geojson.read_bytes()) == json.loads(json.dumps(water.to_geojson(expected_water, _REGION)))
    assert json.loads(report_path.read_bytes()) == {
        'region': _REGION, 'region_bounds_wgs84': _BOUNDS, 'frame_wgs84': _BOUNDS,
        'close_m': close_m, 'connect_m': 250.0, 'hor_acc_values_m': accuracies,
        'unavailable_tiles': [_WEST], 'report': expected_report,
        'inputs': {'manifest_sha256': _sha(held.manifest),
                   'tiles': [{'tile': name, 'sha256': _sha(held.tile_path(name))} for name in served]},
    }
    assert expected_report['displacement_bound_m'] == 2 * close_m
    ocean = shape(json.loads(geojson.read_bytes())['features'][0]['geometry'])
    # Offshore (in the unavailable west tile), island interior, inland.
    assert [ocean.contains(Point(lon, 38.02)) for lon in (-119.99, -119.967, -119.955)] == [True, False, False]


def test_C1_off_frame_maximum_sets_close_m(held):
    """C1: A frame-only maximum ignores the largest verified shoreline accuracy."""
    held.write({**_default_tiles(), _DECOY: [_off_frame_coast('36')]})
    assert _run(held) == 0
    report = json.loads(_output_paths(held.region)[1].read_bytes())
    assert report['hor_acc_values_m'] == [4.31, 18.0, 36.0]
    assert (report['close_m'], report['connect_m'], report['report']['displacement_bound_m']) == (36.0, 250.0, 72.0)


def test_C2_lists_all_unavailable_manifest_tiles(held):
    """C2: Extract provenance misses off-frame rows; manifest order is not report order."""
    held.write({**_default_tiles(), _OFFSHORE: None})
    assert _run(held) == 0
    report = json.loads(_output_paths(held.region)[1].read_bytes())
    assert report['unavailable_tiles'] == [_OFFSHORE, _WEST]


def _assert_failed(inputs, error):
    receipt = _receipt(inputs.region)
    assert (receipt['status'], receipt['rc'], receipt['error'], receipt['outputs']) == ('failed', 1, error, [])
    _no_output(inputs.region)


@pytest.mark.parametrize('case,error', [
    pytest.param('region', 'ReceiptError: region config id differs from the requested region',
                 id='C1: refuse another region config'),
    pytest.param('manifest', 'ValueError: unreadable shoreline manifest: JSONDecodeError: '
                             'Expecting value: line 1 column 1 (char 0)', id='C1: refuse an unreadable manifest'),
])
def test_C1_refusals(held, case, error):
    """C1: A wrong region or unreadable custody must not produce an ocean."""
    if case == 'region':
        held.write_config({'id': 'other-region', 'bounds': _BOUNDS})
    else:
        held.manifest.write_bytes(b'not json')
    assert _run(held) == 1
    _assert_failed(held, error)


def _assert_held(inputs, reason, capsys, tiles=(_EAST, _DECOY)):
    receipt = _receipt(inputs.region)
    assert capsys.readouterr() == (f'[water] HELD generation {receipt["generation"][:12]}: {reason}\n', '')
    assert (receipt['status'], receipt['held_reason'], receipt['error'], receipt['outputs']) == ('held', reason, None, [])
    assert receipt['inputs'] == _inputs(inputs, tiles)
    _no_output(inputs.region)
    return receipt


@pytest.mark.parametrize('regions,shown', [
    pytest.param({_REGION: {'bounds': [-120.0, 38.0, -119.96, 38.04]}}, [-120.0, 38.0, -119.96, 38.04],
                 id='C2: manifest bounds stop short of the region'),
    pytest.param({'other-region': {'bounds': _BOUNDS}}, None, id='C2: manifest has no bounds for the region'),
])
def test_C2_manifest_does_not_cover_region(held, capsys, regions, shown):
    """C2: Tiles that happen to exist do not stand in for a manifest that never covered the region."""
    held.write(_default_tiles(), regions)
    assert _run(held) == 4
    _assert_held(held, f'shoreline manifest does not cover region synthetic-coast: manifest bounds {shown}, '
                       f'region bounds {_BOUNDS}', capsys)


def test_C2_runner_blocks_missing_served_tile(held, capsys, monkeypatch):
    """C2: A listed served tile that is gone never reaches build and cannot shrink the shoreline."""
    path = held.tile_path(_EAST)
    path.rename(path.with_suffix('.absent'))

    def unexpected_build(*args):
        pytest.fail('blocked inputs must not invoke build')

    monkeypatch.setattr(water, 'build', unexpected_build)
    assert _run(held) == 3
    assert capsys.readouterr() == (f'[water] BLOCKED generation -: input missing: {path}\n', '')
    assert not _receipt_path(held.region).exists()
    _no_output(held.region)


def test_C2_mismatched_tile(held, capsys):
    """C2: A changed tile is held at its manifest pin, not re-pinned to the local bytes."""
    doc = json.loads(held.manifest.read_bytes())
    pinned = next(row['sha256'] for row in doc['tiles'] if row['tile'] == _EAST)
    held.tile_path(_EAST).write_bytes(tile([_coast()]))
    assert _run(held) == 4
    _assert_held(held, f'SHA-256 mismatch for shoreline tile {_EAST}: expected {pinned}, '
                       f'observed {_sha(held.tile_path(_EAST))}', capsys)


def test_C2_frame_tile_not_listed(held, capsys):
    """C2: A frame tile with no manifest row is missing, not certified empty like an unavailable row."""
    tiles = _default_tiles()
    del tiles[_WEST]
    held.write(tiles)
    assert _run(held) == 4
    _assert_held(held, f"shoreline manifest lists no served or unavailable row for frame tiles ['{_WEST}']", capsys)


@pytest.mark.parametrize('name,accuracy,reason', [
    pytest.param(_EAST, None, 'shoreline feature cusp-12-683-1579-0 states no positive HOR_ACC: None',
                 id='C1: hold a feature without HOR_ACC'),
    pytest.param(_EAST, '0', "shoreline feature cusp-12-683-1579-0 states no positive HOR_ACC: '0'",
                 id='C1: hold a zero HOR_ACC'),
    pytest.param(_EAST, '300', 'maximum stated HOR_ACC 300.0 m exceeds connect_m 250.0 m',
                 id='C1: hold a maximum HOR_ACC above connect_m'),
    pytest.param(_DECOY, None, 'shoreline feature cusp-12-690-1570-0 states no positive HOR_ACC: None',
                 id='C1: hold an off-frame feature without HOR_ACC'),
    pytest.param(_DECOY, '300', 'maximum stated HOR_ACC 300.0 m exceeds connect_m 250.0 m',
                 id='C1: hold an off-frame maximum above connect_m'),
])
def test_C1_unusable_accuracy(held, capsys, name, accuracy, reason):
    """C1: Frame-only validation wrongly accepts unusable accuracies on off-frame shoreline."""
    features = [_coast(accuracy), _ISLAND] if name == _EAST else [_off_frame_coast(accuracy)]
    held.write({**_default_tiles(), name: features})
    assert _run(held) == 4
    _assert_held(held, reason, capsys)


@pytest.mark.parametrize('tiles,reason,inputs', [
    pytest.param({_WEST: [_line(_WEST, '18', (-119.9999, 38.06), (-119.9999, 37.997))]},
                 'expected exactly one component at the west-frame seed', (_WEST, _EAST, _DECOY),
                 id='C2: a shoreline 8 m inside the west edge leaves no west-connected ocean'),
    pytest.param({_EAST: []}, 'no shoreline lines in the frame of region synthetic-coast', (_EAST, _DECOY),
                 id='C2: hold a frame without shoreline'),
])
def test_C2_no_usable_ocean(held, capsys, tiles, reason, inputs):
    """C2: When the opening yields no single seaward ocean, the stage holds with ocean_polygon's own reason."""
    held.write(dict(_default_tiles(), **tiles))
    assert _run(held) == 4
    _assert_held(held, reason, capsys, inputs)


def test_east_contact_holds_with_pinned_inputs_and_no_mask(held, capsys, tmp_path):
    """With only an island, the entire checked eastern meridian stays connected to the west seed."""
    held.write({**_default_tiles(), _EAST: [_ISLAND]})
    assert _run(held) == 4
    reason = _receipt(held.region)['held_reason']
    receipt = _assert_held(held, reason, capsys)
    prefix, separator, payload = reason.partition(': ')
    assert prefix == 'ocean still reaches the east frame after connectivity cuts' and separator
    w, s, e, n = _BOUNDS
    ends = [[e, s], [e, n]]
    # Independent projected polyline along the same meridian, in 0.005 degree steps.
    forward = Transformer.from_crs(4326, 3310, always_xy=True)
    length = round(LineString([forward.transform(e, s + i * 0.005) for i in range(9)]).length, 1)
    assert json.loads(payload) == {
        'frame_wgs84': [w, s, e, n], 'connect_frame_wgs84': [w, s, e, n],
        'checked_east_lon_lat': ends, 'length_crs': 'EPSG:3310', 'contact_length_m': length,
        'contacts': [{'kind': 'interval', 'from_lon_lat': ends[0], 'to_lon_lat': ends[1], 'length_m': length}],
        'omitted_contacts': 0, 'shoreline_proxy': 'NOAA CUSP manifest tiles',
        'bathymetry_vertical_datum': 'unknown',
    }
    assert str(held.root) not in reason
    assert list((held.region / receipt['failed_dir']).iterdir()) == []

    other = tmp_path / 'repeat'
    assert _run(held, other) == 4
    assert _receipt(other / _REGION)['held_reason'] == reason
    _no_output(other / _REGION)


def test_C2_unlisted_displacement(held, capsys, monkeypatch):
    """C2: An over-bound boundary sample away from a listed cut holds, and its report is kept unchanged."""
    real = water.ocean_polygon
    outlier = [-119.96, 38.02]

    def displaced(*args, **kwargs):
        geometry, report = real(*args, **kwargs)
        return geometry, dict(report, unlisted_beyond_bound=[outlier])

    monkeypatch.setattr(water, 'ocean_polygon', displaced)
    assert _run(held) == 4
    receipt = _assert_held(held, '1 boundary samples lie beyond 36.0 m of the shoreline and are not at a listed cut',
                           capsys)
    kept = json.loads((held.region / receipt['failed_dir'] / 'water.json').read_bytes())
    assert kept['report'] == dict(_expected(held)[1], unlisted_beyond_bound=[outlier])


def test_C3_receipt_no_op_and_clean_output_bytes(held, tmp_path, capsys, monkeypatch):
    """C3: Rebuilding a done generation or embedding output-root/time data in outputs breaks reuse."""
    second = tmp_path / 'fresh-out'
    assert _run(held) == _run(held, second) == 0
    capsys.readouterr()
    receipt = _receipt(held.region)
    assert _receipt(second / _REGION)['generation'] == receipt['generation']
    receipt_bytes = _receipt_path(held.region).read_bytes()
    expected = [path.read_bytes() for path in _output_paths(held.region)]
    assert [path.read_bytes() for path in _output_paths(second / _REGION)] == expected

    def unexpected_build(*args):
        pytest.fail('a done generation must not invoke build')

    monkeypatch.setattr(water, 'build', unexpected_build)
    assert _run(held) == 0
    assert capsys.readouterr() == (
        f'[water] DONE generation {receipt["generation"][:12]}: no work: receipt ok, outputs re-hash, upstream current\n',
        '',
    )
    assert _receipt_path(held.region).read_bytes() == receipt_bytes
    assert [path.read_bytes() for path in _output_paths(held.region)] == expected


@pytest.mark.parametrize('case', ['approved clip', 'wrong archive SHA', 'missing provenance only'])
def test_bulk_cusp(held, monkeypatch, case):
    """Refuse substituted bytes; exclude unapproved or off-frame lines before scoring and retain custody."""
    base = held.dir / 'N35W125'
    with shapefile.Writer(str(base), shapeType=shapefile.POLYLINE) as writer:
        for field in ('DAT_SET_CR', 'SOURCE_ID', 'SRC_CITA', 'SRC_DATE', 'HOR_ACC'):
            writer.field(field, 'C')
        # Held features must not influence accuracy, geometry or the receipt.
        for x, south, north, creator, source, citation, date, accuracy in (
            (-119.962, 37.99, 38.06, 'NOAA', 'A', 'Survey A', '20200101', '18'),
            (-119.980, 37.99, 38.06, 'USFWS', 'B', 'Survey B', '20200101', '300'),
            (-119.980, 37.99, 38.06, 'NOAA', 'C', '', '20200102', '18'),
            (-119.980, 37.99, 38.06, 'NOAA', 'D', 'Survey D', '', '300'),
            (-119.962, 38.08, 38.10, 'NOAA', 'E', 'Survey E', '20200101', '300'),
            (-119.980, 37.99, 38.06, 'NOAA', 'F', 'Survey F', '20200230', '300'),
            (-119.980, 37.99, 38.06, 'NOAA', '', 'Survey G', '20200101', '18'),
        ):
            if case == 'missing provenance only' and source == 'A':
                continue
            writer.line([[(x, south), (x, north)]])
            writer.record(creator, source, citation, date, accuracy)
    archive = base.with_suffix('.zip')
    with ZipFile(archive, 'w') as zip_file:
        zip_file.writestr(base.name + '.prj', CRS.from_epsg(4269).to_wkt())
        for ext in ('.shp', '.shx', '.dbf'):
            zip_file.write(base.with_suffix(ext), base.name + ext)
    pin = _sha(archive)
    monkeypatch.setattr(water, '_BULK_ARCHIVES', {base.name: ([-121, 37, -119, 39],
                                                           '0' * 64 if case == 'wrong archive SHA' else pin)})
    assert cli.main(['water', '--out', str(held.out), '--region', _REGION, '--region-config', str(held.config),
                     '--shoreline-bulk', str(held.dir)]) == (0 if case == 'approved clip' else 4)
    receipt = _receipt(held.region)
    if case != 'approved clip':
        reason = 'SHA-256 mismatch' if case == 'wrong archive SHA' else 'no shoreline lines in the frame'
        assert receipt['status'] == 'held' and reason in receipt['held_reason']
        _no_output(held.region)
        return
    geojson, report_path = _output_paths(held.region)
    report = json.loads(report_path.read_bytes())
    assert set(report) == {'region', 'region_bounds_wgs84', 'frame_wgs84', 'close_m', 'connect_m',
                           'hor_acc_values_m', 'unavailable_tiles', 'report', 'inputs'}
    assert receipt['inputs'][1] == {'path': str(archive), 'role': 'shoreline-bulk-archive', 'sha256': pin}
    assert [row['sha256'] for row in receipt['outputs']] == [_sha(geojson), _sha(report_path)]
    assert report['hor_acc_values_m'] == [18.0] and report['unavailable_tiles'] == []
    assert report['inputs']['archives'] == [{'cell': base.name, 'sha256': pin}]
    assert report['inputs']['records'] == [
        {'cell': base.name, 'index': 0, 'DAT_SET_CR': 'NOAA', 'SOURCE_ID': 'A',
         'SRC_CITA': 'Survey A', 'SRC_DATE': '20200101', 'HOR_ACC': '18'},
    ]
    ocean = shape(json.loads(geojson.read_bytes())['features'][0]['geometry'])
    assert ocean.bounds == pytest.approx((-120.0, 38.0, -119.962, 38.04), abs=0.0004)
    assert ocean.contains(Point(-119.97, 38.02)) and not ocean.contains(Point(-119.955, 38.02))


@pytest.mark.parametrize('closed', [False, True], ids=['C4: open mouth floods east and holds',
                                                         'C4: pinned mouth closure and NOAA island ring'])
def test_bulk_cusp_mouth_closure_and_island(held, monkeypatch, closed):
    """A region closure file is a pinned input named in water.json; an unprovenanced NOAA island ring stays dry."""
    base = held.dir / 'N35W125'
    with shapefile.Writer(str(base), shapeType=shapefile.POLYLINE) as writer:
        for field in ('DAT_SET_CR', 'SOURCE_ID', 'SRC_CITA', 'SRC_DATE', 'HOR_ACC'):
            writer.field(field, 'C')
        for south, north in ((37.99, 38.015), (38.025, 38.06)):  # a ~1.1 km mouth at 38.015-38.025
            writer.line([[(-119.962, south), (-119.962, north)]])
            writer.record('NOAA', 'A', 'Survey A', '20200101', '18')
        writer.line([[(-119.99, 38.019), (-119.988, 38.019), (-119.988, 38.021), (-119.99, 38.021), (-119.99, 38.019)]])
        writer.record('NOAA', '', '', '20120403', '6')  # island ring lacking provenance
    archive = base.with_suffix('.zip')
    with ZipFile(archive, 'w') as zip_file:
        zip_file.writestr(base.name + '.prj', CRS.from_epsg(4269).to_wkt())
        for ext in ('.shp', '.shx', '.dbf'):
            zip_file.write(base.with_suffix(ext), base.name + ext)
    monkeypatch.setattr(water, '_BULK_ARCHIVES', {base.name: ([-121, 37, -119, 39], _sha(archive))})
    closures = held.config.parent / water.CLOSURES
    if closed:
        closures.write_text(json.dumps({'region': _REGION, 'closures': [
            {'id': 'mouth', 'name': 'Synthetic mouth', 'line': [[-119.962, 38.015], [-119.962, 38.025]]}]}))
    code = cli.main(['water', '--out', str(held.out), '--region', _REGION, '--region-config', str(held.config),
                     '--shoreline-bulk', str(held.dir)])
    receipt = _receipt(held.region)
    if not closed:
        assert code == 4 and 'still reaches the east frame' in receipt['held_reason']
        diagnostic = json.loads(receipt['held_reason'].partition(': ')[2])
        assert diagnostic['shoreline_proxy'] == 'NOAA CUSP bulk archives'
        assert diagnostic['bathymetry_vertical_datum'] == 'unknown'
        assert {'path': str(archive), 'role': 'shoreline-bulk-archive', 'sha256': _sha(archive)} in receipt['inputs']
        assert receipt['outputs'] == []
        _no_output(held.region)
        return
    assert code == 0
    assert {'path': str(closures), 'role': 'mouth-closures', 'sha256': _sha(closures)} in receipt['inputs']
    geojson, report_path = _output_paths(held.region)
    report = json.loads(report_path.read_bytes())
    assert [(row['id'], row['name']) for row in report['report']['approximate_closures']] == [('mouth', 'Synthetic mouth')]
    assert report['report']['approximate_island_rings'] == 1 and report['close_m'] == 18.0
    assert [row['SRC_DATE'] for row in report['inputs']['island_records']] == ['20120403']
    ocean = shape(json.loads(geojson.read_bytes())['features'][0]['geometry'])
    assert ocean.contains(Point(-119.97, 38.02)) and not ocean.contains(Point(-119.989, 38.02))
    assert not ocean.contains(Point(-119.955, 38.02))


def _zip_layer(base, rows, fields):
    """Write ``rows`` of (points, record) as a NAD83 polyline shapefile zipped beside ``base``."""
    with shapefile.Writer(str(base), shapeType=shapefile.POLYLINE) as writer:
        for field in fields:
            writer.field(field, 'C')
        for points, record in rows:
            writer.line([points])
            writer.record(*record)
    archive = base.with_suffix('.zip')
    with ZipFile(archive, 'w') as zip_file:
        zip_file.writestr(base.name + '.prj', CRS.from_epsg(4269).to_wkt())
        for ext in ('.shp', '.shx', '.dbf'):
            zip_file.write(base.with_suffix(ext), base.name + ext)
    return archive


@pytest.mark.parametrize('case', ['no admission', 'substitute', 'wrong original SHA', 'no original dir',
                                  'replaced row has a source ID'])
def test_bulk_cusp_region_source_admission(held, monkeypatch, case):
    """A pinned water-sources.json admits named blank-citation projects and swaps a named row for an original."""
    cell = held.dir / 'N35W125'
    gap = [(-119.962, 38.015), (-119.962, 38.025)]
    gap_id = 'B' if case == 'replaced row has a source ID' else ''
    cell_zip = _zip_layer(cell, [
        ([(-119.962, 37.99), (-119.962, 38.015)], ('NOAA', 'A', '', '20200101', '18')),
        ([(-119.962, 38.025), (-119.962, 38.06)], ('NOAA', 'A', '', '20200101', '18')),
        (gap, ('NOAA', gap_id, 'USDA-FSA', '20100503', '9')),  # row 2: the reach to replace
        ([(-119.980, 37.99), (-119.980, 38.06)], ('NOAA', 'Z', '', '20200101', '18')),  # not admitted
    ], _BULK_FIELDS_ORDER)
    monkeypatch.setattr(water, '_BULK_ARCHIVES', {cell.name: ([-121, 37, -119, 39], _sha(cell_zip))})
    originals = held.root / 'originals'
    originals.mkdir()
    original = _zip_layer(originals / 'orig', [
        ([(-119.9621, 37.99), (-119.9621, 38.06)], ('GX', 'Natural.Mean High Water', '5.0', '1')),
        ([(-119.9621, 37.99), (-119.9621, 38.06)], ('GY', 'Natural.Mean High Water', '5.0', '2')),
    ], ('SOURCE_ID', 'ATTRIBUTE', 'HOR_ACC', 'FEATURE_ID'))
    sources = held.config.parent / water.SOURCES
    if case != 'no admission':
        sources.write_text(json.dumps({'region': _REGION, 'admit_blank_citation_source_ids': ['A'], 'substitutes': [{
            'id': 'orig-gx', 'name': 'Synthetic original', 'approximate': 'within 250 m',
            'archive': original.name, 'sha256': '0' * 64 if case == 'wrong original SHA' else _sha(original),
            'layer': 'orig', 'SOURCE_ID': 'GX', 'ATTRIBUTE': 'Natural.Mean High Water',
            'replaces': {'cell': cell.name, 'rows': [2]}}]}))
    args = ['water', '--out', str(held.out), '--region', _REGION, '--region-config', str(held.config),
            '--shoreline-bulk', str(held.dir)]
    if case != 'no original dir':
        args += ['--shoreline-original', str(originals)]
    code = cli.main(args)
    receipt = _receipt(held.region)
    reasons = {'no admission': 'no shoreline lines in the frame', 'wrong original SHA': 'SHA-256 mismatch for NOAA original',
               'no original dir': 'pass --shoreline-original', 'replaced row has a source ID': 'are not NOAA rows lacking'}
    if case in reasons:
        assert code == 4 and receipt['status'] == 'held' and reasons[case] in receipt['held_reason']
        _no_output(held.region)
        return
    assert code == 0
    assert {'path': str(sources), 'role': 'water-sources', 'sha256': _sha(sources)} in receipt['inputs']
    assert {'path': str(original), 'role': 'shoreline-original-archive', 'sha256': _sha(original)} in receipt['inputs']
    geojson, report_path = _output_paths(held.region)
    report = json.loads(report_path.read_bytes())
    assert [row['index'] for row in report['inputs']['records']] == [0, 1]  # Z stays out; row 2 is replaced
    admitted = report['inputs']['water_sources']
    assert admitted['sha256'] == _sha(sources) and admitted['admit_blank_citation_source_ids'] == ['A']
    [substitute] = admitted['approximate_substitutes']
    assert (substitute['id'], substitute['name'], substitute['features']) == ('orig-gx', 'Synthetic original', 1)
    assert 1100 < substitute['length_m'] < 1700  # the 1.1 km gap plus 250 m corridors, not the whole original
    assert report['hor_acc_values_m'] == [5.0, 18.0] and report['close_m'] == 18.0
    ocean = shape(json.loads(geojson.read_bytes())['features'][0]['geometry'])
    assert ocean.contains(Point(-119.97, 38.02)) and not ocean.contains(Point(-119.955, 38.02))


_BULK_FIELDS_ORDER = ('DAT_SET_CR', 'SOURCE_ID', 'SRC_CITA', 'SRC_DATE', 'HOR_ACC')


@pytest.mark.parametrize('case', ['open east and admitted row', 'no open east', 'no admitted row',
                                  'admitted row already gated', 'open east outside frame', 'admitted row absent',
                                  'cited collection year', 'uncited collection year', 'null open east'])
def test_bulk_cusp_open_east_and_admitted_rows(held, monkeypatch, case):
    """A coast that leaves the east edge needs a pinned open-east latitude; a named NOAA row lacking a source ID
    closes a gap only when water-sources.json admits it. Both are listed approximate; the inland edge stays checked."""
    cell = held.dir / 'N35W125'
    date = '2010' if 'collection year' in case else '20100503'
    citation = '' if case == 'uncited collection year' else 'USDA-FSA'
    cell_zip = _zip_layer(cell, [
        ([(-119.962, 38.06), (-119.962, 38.025)], ('NOAA', 'A', 'Survey A', '20200101', '18')),
        ([(-119.962, 38.025), (-119.962, 38.02)], ('NOAA', '', citation, date, '9')),  # row 1: no source ID
        ([(-119.962, 38.02), (-119.962, 38.015), (-119.94, 38.015)], ('NOAA', 'A', 'Survey A', '20200101', '18')),
    ], _BULK_FIELDS_ORDER)
    monkeypatch.setattr(water, '_BULK_ARCHIVES', {cell.name: ([-121, 37, -119, 39], _sha(cell_zip))})
    doc = {'region': _REGION, 'admit_noaa_rows': [{'cell': cell.name, 'rows': [1]}], 'open_east_below_lat': 38.016}
    if case == 'no open east':
        del doc['open_east_below_lat']
    elif case == 'no admitted row':
        del doc['admit_noaa_rows']
    elif case == 'admitted row already gated':
        doc['admit_noaa_rows'][0]['rows'] = [0, 1]
    elif case == 'open east outside frame':
        doc['open_east_below_lat'] = 38.05
    elif case == 'admitted row absent':
        doc['admit_noaa_rows'][0]['rows'] = [1, 7]
    elif case == 'null open east':
        doc['open_east_below_lat'] = None
    sources = held.config.parent / water.SOURCES
    sources.write_text(json.dumps(doc))
    code = cli.main(['water', '--out', str(held.out), '--region', _REGION, '--region-config', str(held.config),
                     '--shoreline-bulk', str(held.dir)])
    receipt = _receipt(held.region)
    reasons = {'no open east': 'still reaches the east frame', 'no admitted row': 'still reaches the east frame',
               'admitted row already gated': 'which the gate already admits',
               'open east outside frame': 'strictly inside the frame', 'admitted row absent': "('N35W125', 7)",
               'uncited collection year': 'lacks a source date',
               'null open east': 'open_east_below_lat must be a finite latitude'}
    if case in reasons:
        assert code == 4 and receipt['status'] == 'held' and reasons[case] in receipt['held_reason']
        _no_output(held.region)
        return
    assert code == 0
    assert {'path': str(sources), 'role': 'water-sources', 'sha256': _sha(sources)} in receipt['inputs']
    geojson, report_path = _output_paths(held.region)
    report = json.loads(report_path.read_bytes())
    assert [(row['index'], row.get('approximate')) for row in report['inputs']['records']] == [
        (0, None), (1, True), (2, None)]
    assert report['inputs']['records'][1]['SRC_DATE'] == date
    admitted = report['inputs']['water_sources']
    assert admitted['approximate_admitted_rows'] == [{'cell': cell.name, 'index': 1}]
    assert admitted['approximate_open_east_below_lat'] == 38.016
    assert report['report']['approximate_open_east_below_lat'] == 38.016
    assert report['hor_acc_values_m'] == [9.0, 18.0] and report['close_m'] == 18.0
    ocean = shape(json.loads(geojson.read_bytes())['features'][0]['geometry'])
    assert ocean.contains(Point(-119.97, 38.03)) and ocean.contains(Point(-119.955, 38.005))  # open water east
    assert not ocean.contains(Point(-119.955, 38.03))  # inland behind the admitted row stays dry


@pytest.mark.parametrize('case', ['island frame', 'no island frame', 'gap in an island', 'island frame and open east',
                                  'island frame not boolean'])
def test_bulk_cusp_island_frame(held, monkeypatch, case):
    """An island-only frame (no mainland) has only NOAA island rows without a source ID. A reviewed island_frame
    opens every frame edge and admits those dated rows as approximate shoreline; a gap an island could flood
    through holds the stage."""
    cell = held.dir / 'N35W125'
    second_half = ([(-119.96, 38.03), (-119.965, 38.03)] if case == 'gap in an island'
                   else [(-119.96, 38.03), (-119.965, 38.03), (-119.965, 38.025)])
    cell_zip = _zip_layer(cell, [
        # Island A: one closed ring, cited collection year.
        ([(-119.99, 38.005), (-119.985, 38.005), (-119.985, 38.01), (-119.99, 38.01), (-119.99, 38.005)],
         ('NOAA', '', 'USGS', '2010', '9')),
        # Island B: two open rows that meet at both ends.
        ([(-119.965, 38.025), (-119.96, 38.025), (-119.96, 38.03)], ('NOAA', '', '', '20120403', '5')),
        (second_half, ('NOAA', '', '', '20120403', '5')),
        # Island C: cut by the north frame edge; its clipped ends lie on the edge.
        ([(-119.975, 38.045), (-119.975, 38.035), (-119.97, 38.035), (-119.97, 38.045)],
         ('NOAA', '', '', '20120403', '5')),
    ], _BULK_FIELDS_ORDER)
    monkeypatch.setattr(water, '_BULK_ARCHIVES', {cell.name: ([-121, 37, -119, 39], _sha(cell_zip))})
    sources = held.config.parent / water.SOURCES
    doc = {'region': _REGION, 'island_frame': True}
    if case == 'island frame and open east':
        doc['open_east_below_lat'] = 38.02
    elif case == 'island frame not boolean':
        doc['island_frame'] = 'yes'
    if case != 'no island frame':
        sources.write_text(json.dumps(doc))
    code = cli.main(['water', '--out', str(held.out), '--region', _REGION, '--region-config', str(held.config),
                     '--shoreline-bulk', str(held.dir)])
    receipt = _receipt(held.region)
    reasons = {'no island frame': 'no shoreline lines in the frame',
               'gap in an island': '2 shoreline ends in the island frame stop short',
               'island frame and open east': 'an island frame has no inland east edge',
               'island frame not boolean': 'island_frame must be true or false'}
    if case in reasons:
        assert code == 4 and receipt['status'] == 'held' and reasons[case] in receipt['held_reason']
        _no_output(held.region)
        return
    assert code == 0
    assert {'path': str(sources), 'role': 'water-sources', 'sha256': _sha(sources)} in receipt['inputs']
    geojson, report_path = _output_paths(held.region)
    report = json.loads(report_path.read_bytes())
    assert [(row['index'], row['approximate']) for row in report['inputs']['records']] == [
        (0, True), (1, True), (2, True), (3, True)]
    assert report['inputs']['records'][0]['SRC_DATE'] == '2010'  # a collection year stays verbatim
    assert 'island_records' not in report['inputs']
    assert report['inputs']['water_sources']['approximate_island_frame'] is True
    assert report['report']['approximate_open_frame'] is True and report['report']['open_shore_ends'] == []
    assert report['report']['unlisted_beyond_bound'] == []
    assert report['hor_acc_values_m'] == [5.0, 9.0] and report['close_m'] == 9.0
    ocean = shape(json.loads(geojson.read_bytes())['features'][0]['geometry'])
    # Open water at all four frame edges; the three island interiors stay dry.
    assert all(ocean.contains(Point(p)) for p in ((-119.999, 38.02), (-119.951, 38.02), (-119.975, 38.001),
                                                  (-119.955, 38.039)))
    assert not any(ocean.contains(Point(p)) for p in ((-119.9875, 38.0075), (-119.9625, 38.0275),
                                                      (-119.9725, 38.039)))


def test_island_frame_open_ends_tolerate_bridged_gaps():
    """A gap the close_m buffer bridges is not an open end; a wider one is listed once per stranded end."""
    forward = water.Transformer.from_crs(4326, 3310, always_xy=True)
    inverse = water.Transformer.from_crs(3310, 4326, always_xy=True)
    edge = water._project(LineString([(-120, 38), (-120, 38.04)]), forward)
    ring = [(-119.965, 38.025), (-119.96, 38.025), (-119.96, 38.03), (-119.965, 38.03)]
    narrow = water._project(water.MultiLineString([ring + [(-119.965, 38.02505)]]), forward)
    assert water._open_shore_ends(narrow, edge, 5.0, inverse) == []
    wide = water._project(water.MultiLineString([ring + [(-119.965, 38.027)]]), forward)
    assert water._open_shore_ends(wide, edge, 5.0, inverse) == [[-119.965, 38.025], [-119.965, 38.027]]


def test_santa_barbara_water_sources_parse():
    """The reviewed Santa Barbara admission adds only its listed rows, the open-east latitude and the Edison Canal end."""
    data = (repo_root() / 'regions/santa-barbara-channel/water-sources.json').read_bytes()
    admit, substitutes, extra = water._read_sources(data, 'santa-barbara-channel')
    assert len(admit) == 10 and substitutes == []
    assert extra['open_east_below_lat'] == 34.048
    rows = {index for cell, index in extra['admit_rows'] if cell == 'N30W120'}
    west = {index for cell, index in extra['admit_rows'] if cell == 'N30W125'}
    assert len(rows) == 186 and len(west) == 22 and len(extra['admit_rows']) == 208
    assert {330, 370, 484, 836, 839, 840, 841, 842, 843, 1305, 1306, 1307, 1314, 1315, 1316} <= rows
    # The island north coasts (Santa Cruz 384/493/510/595, Santa Rosa 441/445/561/562, San Miguel 307/427/431).
    assert {384, 493, 510, 595, 1252} <= rows and {307, 427, 431, 441, 445, 561, 562} <= west
    closures = json.loads((repo_root() / 'regions/santa-barbara-channel/water-closures.json').read_bytes())
    assert closures['region'] == 'santa-barbara-channel'
    assert [row['id'] for row in closures['closures']] == ['edison-canal-north-end']


def test_santa_monica_palos_verdes_water_sources_parse():
    """The reviewed Santa Monica-Palos Verdes admission adds 12 NGS projects, the Port of LA rim rows and Ballona Creek."""
    data = (repo_root() / 'regions/santa-monica-palos-verdes/water-sources.json').read_bytes()
    admit, substitutes, extra = water._read_sources(data, 'santa-monica-palos-verdes')
    assert len(admit) == 12 and 'p-CA1101' in admit and substitutes == []
    assert extra['open_east_below_lat'] == 33.775  # North of the Port of LA (max 33.7712 N); channels leave east.
    assert sorted(extra['admit_rows']) == [('N30W120', index)
                                           for index in (173, 177, 178, 181, 182, 186, 188, 189, 692, 749, 1335)]
    closures = json.loads((repo_root() / 'regions/santa-monica-palos-verdes/water-closures.json').read_bytes())
    assert closures['region'] == 'santa-monica-palos-verdes'
    assert [row['id'] for row in closures['closures']] == ['ballona-creek-channel']


def test_san_pedro_orange_county_water_sources_parse():
    """The reviewed San Pedro-Orange County admission adds 21 NGS projects, the harbour rim rows and three channel ends."""
    data = (repo_root() / 'regions/san-pedro-orange-county/water-sources.json').read_bytes()
    admit, substitutes, extra = water._read_sources(data, 'san-pedro-orange-county')
    assert len(admit) == 21 and 'GC11920' in admit and substitutes == []
    assert extra['open_east_below_lat'] is None
    assert sorted(extra['admit_rows']) == [('N30W120', index) for index in (
        *range(1, 14), *range(173, 185), *range(186, 191), 192, 193, 690, 691, 692, 693, 777, 778, 779, 786,
        863, 864, 865, 1026, 1027, 1147, 1195, *range(1292, 1297), 1372, 1374)]
    closures = json.loads((repo_root() / 'regions/san-pedro-orange-county/water-closures.json').read_bytes())
    assert closures['region'] == 'san-pedro-orange-county'
    assert [row['id'] for row in closures['closures']] == [
        'los-cerritos-channel', 'san-gabriel-river', 'huntington-harbour-edinger']


def test_bodega_point_reyes_water_sources_parse():
    """The reviewed Bodega admission adds only the 26 Bodega Harbor rim rows; the harbour entrance is not closed."""
    data = (repo_root() / 'regions/bodega-point-reyes/water-sources.json').read_bytes()
    admit, substitutes, extra = water._read_sources(data, 'bodega-point-reyes')
    assert admit == set() and substitutes == [] and extra['open_east_below_lat'] is None
    assert sorted(extra['admit_rows']) == [('N35W125', index) for index in range(5645, 5671)]
    closures = json.loads((repo_root() / 'regions/bodega-point-reyes/water-closures.json').read_bytes())
    assert 'bodega-harbor-entrance' not in {row['id'] for row in closures['closures']}


def test_point_reyes_pigeon_water_sources_parse():
    """The reviewed Point Reyes-Pigeon admission adds only the 5 Pillar Point Harbor north-rim rows; closures unchanged."""
    data = (repo_root() / 'regions/point-reyes-pigeon/water-sources.json').read_bytes()
    admit, substitutes, extra = water._read_sources(data, 'point-reyes-pigeon')
    assert admit == set() and substitutes == [] and extra['open_east_below_lat'] is None
    assert sorted(extra['admit_rows']) == [('N35W125', index) for index in range(12, 17)]
    closures = json.loads((repo_root() / 'regions/point-reyes-pigeon/water-closures.json').read_bytes())
    assert len(closures['closures']) == 5 and 'golden-gate' in {row['id'] for row in closures['closures']}


def test_san_diego_water_sources_parse():
    """The reviewed San Diego admission adds the 34 bay-rim/Coronado rows (not 1357/1358) and closes three bay gaps."""
    data = (repo_root() / 'regions/san-diego/water-sources.json').read_bytes()
    admit, substitutes, extra = water._read_sources(data, 'san-diego')
    assert 'GC10871' in admit and [row['id'] for row in substitutes] == ['ca1101a-gc10871-mhw']
    rows = {index for cell, index in extra['admit_rows'] if cell == 'N30W120'}
    assert len(extra['admit_rows']) == len(rows) == 34 and {14, 794, 1297, 1299} <= rows
    assert not rows & {1357, 1358} and not rows & {795, 797, 805}  # HOR_ACC 18 m rows; CA1101A replaces the others.
    closures = json.loads((repo_root() / 'regions/san-diego/water-closures.json').read_bytes())
    assert closures['region'] == 'san-diego'
    assert {row['id'] for row in closures['closures']} == {'sweetwater-river-channel', 'ballast-point-gap', 'la-playa-gap'}


_SOUTH_WEST, _SOUTH_EAST = '12/682/1580', '12/683/1580'  # Needed only by a frame grown 1 km.
_HARBOUR = Point(-119.975, 38.035)  # Meets the ocean only round a breakwater end north of the frame (38.04).


def _harbour_tiles():
    # The breakwater crosses the 682/683 tile seam at -119.9707; both halves meet within close_m.
    return {_WEST: [_line(_WEST, '18', (-119.9707, 38.03), (-119.985, 38.03), (-119.985, 38.045))],
            _EAST: [_coast(), _ISLAND, _line(_EAST, '18', (-119.962, 38.03), (-119.9707, 38.03))],
            _SOUTH_WEST: None, _SOUTH_EAST: [_line(_SOUTH_EAST, '18', (-119.962, 37.998), (-119.962, 37.97))],
            _DECOY: [_off_frame_coast('2')]}


def _write_pad(inputs, pad=1, region=_REGION, **extra):
    path = inputs.config.parent / water.FRAME_PAD
    path.write_text(json.dumps({'region': region, 'connect_pad_km': pad, 'reason': 'synthetic frame-cut harbour',
                                **extra}))
    return path


def test_east_contact_locates_checked_part_of_padded_frame(held):
    held.write({**_default_tiles(), _EAST: [_ISLAND], _SOUTH_WEST: None, _SOUTH_EAST: None})
    path = _write_pad(held, open_east_below_lat=38.016)
    assert _run(held) == 4
    receipt = _receipt(held.region)
    diagnostic = json.loads(receipt['held_reason'].partition(': ')[2])
    padded = list(water._pad_frame(_FRAME, 1))
    assert diagnostic['frame_wgs84'] == _BOUNDS
    assert diagnostic['connect_frame_wgs84'] == padded
    ends = [[padded[2], 38.016], padded[2:]]
    assert diagnostic['checked_east_lon_lat'] == ends
    [span] = diagnostic['contacts']
    assert [span['from_lon_lat'], span['to_lon_lat']] == ends
    assert receipt['inputs'] == [*_inputs(held), {'path': str(path), 'role': 'water-frame', 'sha256': _sha(path)}]
    assert receipt['outputs'] == []
    _no_output(held.region)


def test_C5_frame_pad_keeps_a_frame_cut_harbour(held, tmp_path):
    """C5: A pinned water-frame.json pad keeps a harbour cut off by the frame edge; output stays in the frame."""
    held.write(_harbour_tiles())
    assert _run(held) == 0
    plain = shape(json.loads(_output_paths(held.region)[0].read_bytes())['features'][0]['geometry'])
    assert not plain.contains(_HARBOUR) and plain.contains(Point(-119.99, 38.02))

    path = _write_pad(held)
    padded_out = tmp_path / 'padded-out'
    assert _run(held, padded_out) == 0
    region = padded_out / _REGION
    receipt = _receipt(region)
    assert {'path': str(path), 'role': 'water-frame', 'sha256': _sha(path)} in receipt['inputs']
    geojson, report_path = _output_paths(region)
    ocean = shape(json.loads(geojson.read_bytes())['features'][0]['geometry'])
    assert ocean.contains(_HARBOUR) and ocean.contains(Point(-119.99, 38.02))
    assert not ocean.contains(Point(-119.955, 38.02)) and not ocean.contains(Point(-119.967, 38.02))
    assert water.box(*_FRAME).covers(ocean) and ocean.contains(plain.buffer(-1e-5))
    report = json.loads(report_path.read_bytes())
    assert report['frame_wgs84'] == _BOUNDS
    assert report['inputs']['water_frame'] == {'sha256': _sha(path), 'approximate_connect_pad_km': 1}
    assert report['report']['approximate_connect_pad_km'] == 1
    w, s, e, n = report['report']['connect_frame_wgs84']
    assert w < _FRAME[0] and s < _FRAME[1] and e > _FRAME[2] and n > _FRAME[3]
    assert report['report']['unlisted_beyond_bound'] == []


def test_C5_frame_pad_passes_an_open_east_latitude(held, tmp_path):
    """C5: open_east_below_lat in water-frame.json reaches ocean_polygon and is listed approximate.

    Here the grown east edge south of 38.01 is land, so the ocean equals the pad-only run.
    """
    held.write(_harbour_tiles())
    _write_pad(held)
    assert _run(held) == 0
    pad_only = json.loads(_output_paths(held.region)[0].read_bytes())
    path = _write_pad(held, open_east_below_lat=38.01)
    out = tmp_path / 'open-east-out'
    assert _run(held, out) == 0
    geojson, report_path = _output_paths(out / _REGION)
    assert json.loads(geojson.read_bytes()) == pad_only
    report = json.loads(report_path.read_bytes())
    assert report['inputs']['water_frame'] == {'sha256': _sha(path), 'approximate_connect_pad_km': 1,
                                               'approximate_open_east_below_lat': 38.01}
    assert report['report']['approximate_open_east_below_lat'] == 38.01


def test_C5_frame_pad_needs_listed_tiles(held, capsys):
    """C5: Tiles the grown frame needs are held like frame tiles when the manifest lists none."""
    path = _write_pad(held)
    assert _run(held) == 4
    reason = (f"shoreline manifest lists no served or unavailable row for frame tiles "
              f"['{_SOUTH_WEST}', '{_SOUTH_EAST}']")
    receipt = _receipt(held.region)
    assert capsys.readouterr() == (f'[water] HELD generation {receipt["generation"][:12]}: {reason}\n', '')
    assert receipt['inputs'] == [*_inputs(held), {'path': str(path), 'role': 'water-frame', 'sha256': _sha(path)}]
    _no_output(held.region)


@pytest.mark.parametrize('pad,region,reason', [
    pytest.param(0, _REGION, 'connect_pad_km must be a number in (0, 10]', id='C5: hold a zero pad'),
    pytest.param(25, _REGION, 'connect_pad_km must be a number in (0, 10]', id='C5: hold an oversized pad'),
    pytest.param(1, 'other-region', "lists region 'other-region'", id='C5: hold another region pad'),
])
def test_C5_frame_pad_refusals(held, capsys, pad, region, reason):
    held.write(_harbour_tiles())
    _write_pad(held, pad, region)
    assert _run(held) == 4
    assert _receipt(held.region)['held_reason'] == f'unreadable {water.FRAME_PAD}: {reason}'
    _no_output(held.region)


@pytest.mark.parametrize('lat', [pytest.param('38.01', id='C5: hold a text latitude'),
                                 pytest.param(True, id='C5: hold a boolean latitude'),
                                 pytest.param(None, id='C5: hold a null latitude')])
def test_C5_frame_pad_holds_a_bad_open_east_latitude(held, lat):
    held.write(_harbour_tiles())
    _write_pad(held, open_east_below_lat=lat)
    assert _run(held) == 4
    assert _receipt(held.region)['held_reason'] == (
        f'unreadable {water.FRAME_PAD}: open_east_below_lat must be a finite latitude')
    _no_output(held.region)


def test_C5_frame_pad_is_tile_path_only(held, monkeypatch):
    monkeypatch.setattr(water, '_BULK_ARCHIVES', {})
    _write_pad(held)
    assert cli.main(['water', '--out', str(held.out), '--region', _REGION, '--region-config', str(held.config),
                     '--shoreline-bulk', str(held.dir)]) == 4
    assert _receipt(held.region)['held_reason'] == f'{water.FRAME_PAD} applies only to --shoreline-manifest'


def test_monterey_water_frame_parses():
    """The reviewed Monterey pad is 2 km: 1 km stops short of Point Pinos (36.637) above the 36.625 frame edge."""
    doc = json.loads((repo_root() / 'regions/monterey-point-sur' / water.FRAME_PAD).read_bytes())
    assert doc['region'] == 'monterey-point-sur' and water._check_pad(doc['connect_pad_km']) == 2
    frame = water._frame_bounds(json.loads((repo_root() / 'regions/monterey-point-sur/region.json').read_bytes())['bounds'])
    assert frame[3] == 36.625 and water._pad_frame(frame, 2)[3] > 36.637 > water._pad_frame(frame, 1)[3]


def test_point_arguello_water_frame_parses():
    """The reviewed Point Arguello pad reaches south of Point Conception (34.449); the east edge opens below 34.47."""
    doc = json.loads((repo_root() / 'regions/point-arguello-conception' / water.FRAME_PAD).read_bytes())
    assert doc['region'] == 'point-arguello-conception' and water._check_pad(doc['connect_pad_km']) == 1
    frame = water._frame_bounds(json.loads((repo_root() / 'regions/point-arguello-conception/region.json')
                                           .read_bytes())['bounds'])
    assert frame[1] == 34.45 and water._pad_frame(frame, 1)[1] < 34.449
    assert frame[1] < doc['open_east_below_lat'] < frame[3]
