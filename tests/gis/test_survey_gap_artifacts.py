"""Clip artifacts in the survey detail: hair-thin "no survey" polygons the zone stage leaves where surveyed areas meet.

South Big Sur (0.02 m) and Point Arguello (0.002 m) have only these, so their key showed a "no survey" chip and the
release carried a gap companion for an area that does not exist. ``detail_document`` leaves out a no-survey polygon
only when shapely shows no 10 cm disc fits anywhere inside it.

Believable bugs: a compact real gap (2 m x 1.5 m) or a real gap joined to a seam dropped by a ratio test; a
MultiPolygon losing its real parts with its seams; zero-area or nearly-10 cm strips judged the wrong way; a region
with only seams still shipping a gap companion.
"""
import json

import pytest

pytest.importorskip('shapely')

from skippercast.relief import receipts, survey_delivery as sd  # noqa: E402
from tests.unit.test_survey_detail import (  # noqa: E402
    CATALOG_A, LAT0, LON0, M_LAT, M_LON, REGION, SQUARE, detail_of, feature, none_feature, run, strip, upstream, zone_doc)


def detail(*features):
    return json.loads(sd.detail_document(json.dumps(zone_doc(feature('estimated', ['grid-a']), *features)).encode(),
                                         REGION, CATALOG_A))


def none_geometries(out):
    return [f['geometry'] for f in out['features'] if f['properties']['tier'] == 'none']


def test_seams_are_left_out_and_real_parts_kept():
    real_square = strip(100.0, 100.0, west=LON0 + 0.01)
    out = detail(
        none_feature({'type': 'Polygon', 'coordinates': strip(0.02)}),               # South Big Sur-like seam
        none_feature({'type': 'MultiPolygon', 'coordinates': [strip(0.002, south=LAT0 + 0.01), real_square,
                                                              strip(0.08, south=LAT0 + 0.02)]}),
        feature('none', []))
    # The 0.02 m polygon is gone; the 0.002 m and 0.08 m parts leave the MultiPolygon; the real square and SQUARE stay.
    assert none_geometries(out) == [{'type': 'MultiPolygon', 'coordinates': [real_square]},
                                    {'type': 'Polygon', 'coordinates': SQUARE}]
    assert out['features'][0]['properties']['sources'] == ['grid-a']


def test_a_compact_gap_and_a_gap_joined_to_a_seam_are_kept():
    # The returned version dropped a 2 m x 1.5 m rectangle (2 x area / perimeter = 0.857 m).
    compact = strip(1.5, 2.0)
    # A 0.3 m square with a 0.02 m x 1000 m seam attached (one polygon): its area / perimeter is ~0.01 m, but a 10 cm
    # disc fits in the square, so the whole polygon stays.
    w, s, n = LON0, LAT0 + 0.01, LAT0 + 0.01 + 0.3 * M_LAT
    tail = [[w, s], [w + 1000 * M_LON, s], [w + 1000 * M_LON, s + 0.02 * M_LAT], [w + 0.3 * M_LON, s + 0.02 * M_LAT],
            [w + 0.3 * M_LON, n], [w, n], [w, s]]
    out = detail(none_feature({'type': 'Polygon', 'coordinates': compact}),
                 none_feature({'type': 'Polygon', 'coordinates': [tail]}),
                 none_feature({'type': 'Polygon', 'coordinates': strip(0.12, south=LAT0 + 0.02)}))
    assert none_geometries(out) == [{'type': 'Polygon', 'coordinates': c} for c in (compact, [tail],
                                                                                    strip(0.12, south=LAT0 + 0.02))]


def test_zero_area_seam_is_left_out():
    flat = [[[LON0, LAT0], [LON0 + 0.01, LAT0], [LON0 + 0.02, LAT0], [LON0, LAT0]]]
    assert none_geometries(detail(none_feature({'type': 'Polygon', 'coordinates': flat}))) == []


def test_region_whose_only_no_survey_area_is_seams_ships_no_gap(tmp_path, capsys):
    # South Big Sur / Point Arguello: no real unsurveyed area, so no tier-none in the detail and survey_gap holds.
    region = receipts.Region(tmp_path, REGION)
    seams = none_feature({'type': 'MultiPolygon', 'coordinates': [strip(0.02), strip(0.0024, south=LAT0 + 0.01)]})
    upstream(region, zone_doc(feature('estimated', ['grid-a']), seams, feature('estimated', ['grid-b'])))
    assert run(region, 'survey_detail', '--scope', 'public') == 0
    _, raw = detail_of(region)
    assert [f['properties']['tier'] for f in json.loads(raw)['features']] == ['estimated', 'estimated']
    with pytest.raises(ValueError, match='no tier-none area'):
        sd.gap_document(raw)
    assert run(region, 'survey_gap', '--scope', 'public') != 0
    assert not (region.dir / sd.GAP_DECODED_PATH).exists()
    capsys.readouterr()
