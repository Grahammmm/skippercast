"""K-17: the boat record scan catches a row in each kind of file and leaves names alone, landings and survey vessels."""
import bz2
import gzip
import io
import json
import lzma
import tarfile
import zipfile

import pytest

from scripts import check_boat_records as scan
from tests._support import ROOT

# A real listed name, read at run time so this file holds none.
BOAT = json.loads((ROOT / scan.LIST).read_text(encoding='utf-8'))[1]['name']
NAMES = scan.Names([BOAT])
# A made-up name on no list, in two parts so that the scan does not find it in this file.
NEW = 'Nobody ' + 'Knows'


def found(path, text):
    return [kinds for _, kinds, _ in scan.scan(path, text.encode(), NAMES)]


def test_a_boat_row_is_caught_in_six_kinds_of_file():
    row = {'date': '2026-10-01', 'boat': BOAT, 'anglers': 22, 'catches': [{'species': 'Lingcod', 'count': 12}]}
    files = {
        'data/x.json': json.dumps({'reports': [row]}),
        'data/x.csv': f'date,boat,anglers\n2026-10-01,{BOAT},22\n',
        'docs/x.md': f'| Boat | Date |\n| --- | --- |\n| {BOAT} | October 1 |\n',
        'dist/x.html': f'<table><tr><td>{BOAT}</td>\n<td>Oct 1</td><td>$95</td></tr></table>',
        'tests/x.mjs': f"const reports = [{{date: '2026-10-07', boat: '{BOAT}', port: 'Morro Bay'}}];\n",
        'e2e/x.sql': f"INSERT INTO trips VALUES('t1','{BOAT}','2026-10-03',22);\n",
    }
    for path, text in files.items():
        assert found(path, text), path


def test_each_kind_is_named():
    assert 'date' in found('a.md', f'The boat {BOAT} went out on October 1.')[0]
    assert 'fare' in found('a.md', f'The boat {BOAT} charges $95.')[0]
    assert 'count' in found('a.md', f'The boat {BOAT} landed 12 lingcod.')[0]
    assert 'area' in found('a.md', f'The boat {BOAT} fished near Point Sal.')[0]


def test_a_boat_on_no_list_is_caught_by_the_shape_of_its_record():
    beside = {'date': {'date': '2026-10-01'}, 'area': {'area': 'the old kelp line'}, 'fare': {'fare': 95}, 'count': {'anglers': 9}}
    for kind, facts in beside.items():
        for field in ('boat', 'boatName', 'vessel_name'):
            assert found('data/x.json', json.dumps([{field: NEW, **facts}])) == [[kind]], (field, kind)
        assert found('data/x.json', json.dumps({'boats': [{'name': NEW, **facts}]})) == [[kind]], kind
        assert found('data/x.json', json.dumps({'boats': {NEW: facts}})) == [[kind]], kind
    assert found('data/x.json', json.dumps({'date': '2026-10-01', 'boats': [NEW]})) == [['date']]
    files = {
        'data/x.csv': f'date,boat\n2026-10-01,{NEW}\n',
        'data/x.jsonl': json.dumps({'boat': NEW, 'date': '2026-10-01'}) + '\n',
        'docs/x.md': f'| Boat | Date |\n| --- | --- |\n| {NEW} | October 1 |\n',
        'docs/y.md': f'Boat: {NEW}\nDate: October 1\n',
        'dist/x.html': f'<table><tr><th>Boat</th><th>Fare</th></tr><tr><td>{NEW}</td>\n<td>$95</td></tr></table>',
        'tests/x.mjs': f"const reports = [{{date: '2026-10-07', boat: '{NEW}'}}];\n",
        'e2e/x.sql': f"INSERT INTO advisor_boats(id,name,created_at) VALUES('b1','{NEW}','2026-10-03');\n",
    }
    for path, text in files.items():
        assert found(path, text), path


def test_sql_null_is_not_a_boat_but_quoted_text_and_later_rows_are_checked():
    insert = 'INSERT INTO trips(boat_name,date) VALUES '
    missing = "( NULL ,date('now','+1 day')),(nUlL,'2026-10-02')"
    assert not found('seed.sql', insert + missing + ';')
    for name in ('NULL', NEW):
        assert found('seed.sql', insert + missing + f",('{name}','2026-10-03');") == [['date']]


def test_a_boats_field_without_a_record_or_a_name_is_not_caught():
    for row in ({'boat': NEW}, {'boat': NEW, 'date': None, 'area': ''}, {'boat': 'Example Star', 'date': '2026-10-01', 'anglers': 9},
                {'boat': 'a boat', 'date': '2026-10-01'}, {'boat': 'offshore, in the lee', 'kayak': 'Near the harbor', 'date': '2026-10-01'},
                {'boat': {'name': '2019 Parker 23'}, 'date': '2026-10-01'}, {'boat': 'art/one-boat.webp', 'date': '2026-10-01'}, {'boat': 'ab' * 32, 'date': '2026-10-01'}):
        assert not found('data/x.json', json.dumps([row])), row
    assert not found('dist/x.js', '{"planner.float.boat":"Name of the boat","planner.float.date":"2026-10-01"}')


def packed(kind, name, data):
    box = io.BytesIO()
    if kind == 'zip':
        with zipfile.ZipFile(box, 'w', zipfile.ZIP_DEFLATED) as file:
            file.writestr(name, data)
    elif kind == 'tar':
        with tarfile.open(fileobj=box, mode='w:gz') as file:
            entry = tarfile.TarInfo(name)
            entry.size = len(data)
            file.addfile(entry, io.BytesIO(data))
    elif kind == 'pmtiles':
        body = gzip.compress(data)
        head = bytearray(b'PMTiles\3' + bytes(119))
        head[56:72] = (127).to_bytes(8, 'little') + len(body).to_bytes(8, 'little')
        head[97] = head[98] = 2
        return bytes(head) + body
    else:
        return {'gz': gzip, 'bz2': bz2, 'xz': lzma}[kind].compress(data)
    return box.getvalue()


@pytest.mark.parametrize('kind, path', [('gz', 'x.json.gz'), ('bz2', 'x.json.bz2'), ('xz', 'x.json.xz'), ('zip', 'x.zip'), ('tar', 'x.tgz'), ('gz', 'no-ending')])
def test_a_compressed_file_is_opened_and_read(kind, path):
    row = json.dumps([{'boat': NEW, 'date': '2026-10-01'}]).encode()
    data = packed(kind, 'x.json', row)
    if path != 'no-ending':
        assert scan.scan(path, data, NAMES) == [(0, ['date'], scan.scan('x.json', row, NAMES)[0][2])]
        assert not scan.scan(path, packed(kind, 'x.json', b'[{"depth_m": 40}]'), NAMES)
    assert scan.scan('box.zip', packed('zip', path, data), NAMES), 'one inside another'


def test_a_boat_in_a_map_tile_is_caught():
    assert scan.scan('x.pmtiles', packed('pmtiles', '', f'\0\0name\0\0The boat {BOAT} fished here on October 1.\0'.encode()), NAMES)
    assert not scan.scan('x.pmtiles', packed('pmtiles', '', b'\0\0depth_m\0\0reef'), NAMES)


def test_a_compressed_file_that_cannot_be_read_is_refused(monkeypatch):
    good = packed('gz', '', b'[]' * 400)
    for path, data in {'x.json.br': b'any', 'x.zst': b'any', 'x.bin': b'\x28\xb5\x2f\xfd..', 'x.pdf': b'%PDF-1.7', 'x.parquet': b'PAR1', 'x.gz': good[:20],
                       'y.gz': b'not packed', 'x.zip': b'PK\3\4 broken'}.items():
        assert found_bytes(path, data) == [[scan.SHUT]], path
    assert not found_bytes('x.json.gz', good)
    monkeypatch.setattr(scan, 'UNPACKED_MAX', 500)
    for kind in ('gz', 'bz2', 'xz', 'zip', 'tar'):
        assert found_bytes('x.' + kind, packed(kind, 'x.json', b'[]' * 400)) == [[scan.SHUT]], f'{kind}: too large'


def found_bytes(path, data):
    return [kinds for _, kinds, _ in scan.scan(path, data, NAMES)]


def test_the_report_names_no_boat(monkeypatch, capsys):
    rows = json.dumps([{'boat': NEW, 'date': '2026-10-01'}, {'boat': BOAT, 'anglers': 9}]).encode()
    monkeypatch.setattr(scan, 'tree', lambda ref: iter([('data/x.json', rows), ('data/x.zip', packed('zip', f'{NEW}.json', rows)), ('x.br', b'')]))
    monkeypatch.setattr(scan, 'allowed', dict)
    assert scan.main([]) == 1
    text = capsys.readouterr().out
    assert text.count('a named boat beside') == 4 and text.count(scan.SHUT) == 1
    assert NEW not in text and BOAT not in text


def test_a_file_name_with_a_boat_and_a_date_is_caught():
    slug = BOAT.lower().replace(' ', '-')
    assert scan.scan(f'docs/{slug}-2026-10-01.png', b'\0', NAMES)
    assert not scan.scan(f'art/{slug}-boat.webp', b'\0', NAMES)


def test_what_may_stay_is_not_caught():
    assert not found('a.md', f'The boat {BOAT} is based here.')
    assert not found('data/x.json', json.dumps({'source': 'NOAA survey', 'vessel': 'R/V Paper Lantern', 'date': '2019-06-01', 'depth_m': 40}))
    assert not found('a.html', '<p>Virg’s Landing, 1169 Market Avenue, Morro Bay. Open since October 1.</p>')
    assert not found('a.md', f'{BOAT} Landing, 12 Example Street, trips from October 1.')
