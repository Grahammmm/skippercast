"""K-17: the boat record scan catches a row in each kind of file and leaves names alone, landings and survey vessels."""
import importlib.util
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('check_boat_records', ROOT / 'scripts/check_boat_records.py')
scan = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(scan)
# A real listed name, read at run time so this file holds none.
BOAT = json.loads((ROOT / scan.LIST).read_text(encoding='utf-8'))[1]['name']
NAMES = scan.Names([BOAT])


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


def test_a_row_for_a_boat_on_no_list_is_caught_and_a_made_up_one_is_not():
    assert found('data/x.json', json.dumps([{'boat': 'Nobody Knows', 'date': '2026-10-01', 'anglers': 9}]))
    assert not found('data/x.json', json.dumps([{'boat': 'Example Star', 'date': '2026-10-01', 'anglers': 9}]))


def test_a_file_name_with_a_boat_and_a_date_is_caught():
    slug = BOAT.lower().replace(' ', '-')
    assert scan.scan(f'docs/{slug}-2026-10-01.png', b'\0', NAMES)
    assert not scan.scan(f'art/{slug}-boat.webp', b'\0', NAMES)


def test_what_may_stay_is_not_caught():
    assert not found('a.md', f'The boat {BOAT} is based here.')
    assert not found('data/x.json', json.dumps({'source': 'NOAA survey', 'vessel': 'R/V Paper Lantern', 'date': '2019-06-01', 'depth_m': 40}))
    assert not found('a.html', '<p>Virg’s Landing, 1169 Market Avenue, Morro Bay. Open since October 1.</p>')
    assert not found('a.md', f'{BOAT} Landing, 12 Example Street, trips from October 1.')
