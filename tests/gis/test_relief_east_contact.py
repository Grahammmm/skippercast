"""The refusal measures the remaining inland contact, not the original ocean or an exempt edge."""

import json

import pytest
from pyproj import Transformer
from shapely import reverse, union_all
from shapely.errors import GEOSException
from shapely.geometry import LineString, Point, Polygon, box

from skippercast.relief import water


# Literal projected metres, with a vertex dividing one interval at y=250.
_FRAME = box(-1000, 0, 0, 1000)
_EAST = LineString([(0, 0), (0, 250), (0, 1000)])
_SEED = Point(-1000, 500)
_SHORE = LineString([(1000, 0), (1000, 1000)])
_WEST = box(-1000, 100, -100, 900)
_POINT_TOUCH = Polygon([(-200, 400), (0, 500), (-200, 600)])


def _cut(ocean, east=_EAST):
    # The distant shoreline keeps the entire frame in the clearance core; the existing cuts
    # cannot clear the contact. Exercise the real refusal rather than throwing a mock error.
    return water._cut_east(ocean, _FRAME, east, _SEED, _SHORE, 18, 250)


def _refused(ocean, east=_EAST):
    with pytest.raises(ValueError, match='^ocean still reaches the east frame after connectivity cuts: ') as caught:
        _cut(ocean, east)
    assert caught.type is ValueError
    return str(caught.value), json.loads(str(caught.value).partition(': ')[2])


def _lon_lat(y):
    inverse = Transformer.from_crs(3310, 4326, always_xy=True)
    return [round(v, 6) for v in inverse.transform(0, y)]


def _span(south, north, kind='interval'):
    return {'kind': kind, 'from_lon_lat': _lon_lat(south), 'to_lon_lat': _lon_lat(north), 'length_m': north - south}


def test_separated_intervals_and_point_are_measured_without_bridging_gaps():
    ocean = union_all([_WEST, box(-200, 200, 0, 300), _POINT_TOUCH, box(-200, 700, 0, 850)])
    message, diagnostic = _refused(ocean)
    assert diagnostic == {
        'length_crs': 'EPSG:3310', 'contact_length_m': 250.0, 'omitted_contacts': 0,
        'contacts': [_span(200, 300), _span(500, 500, 'point'), _span(700, 850)],
    }
    assert _refused(reverse(ocean))[0] == message


def test_point_only_touch_still_refuses_at_zero_metres():
    _, diagnostic = _refused(union_all([_WEST, _POINT_TOUCH]))
    assert diagnostic['contact_length_m'] == 0
    assert diagnostic['contacts'] == [_span(500, 500, 'point')]


@pytest.mark.parametrize('exempt', [False, True], ids=['no east contact', 'open water below cutoff'])
def test_safe_cases_return_the_same_geometry(exempt):
    ocean = union_all([_WEST, box(-200, 200, 0, 300)]) if exempt else _WEST
    east = LineString([(0, 400), (0, 1000)]) if exempt else _EAST
    kept, dropped, arcs = _cut(ocean, east)
    assert kept is ocean and (dropped, arcs) == ([], [])


def test_open_water_is_not_counted_but_inland_contact_still_refuses():
    ocean = union_all([_WEST, box(-200, 200, 0, 300), box(-200, 700, 0, 850)])
    _, diagnostic = _refused(ocean, LineString([(0, 400), (0, 1000)]))
    assert diagnostic['contact_length_m'] == 150.0
    assert diagnostic['contacts'] == [_span(700, 850)]


def test_bounded_details_keep_the_full_length_and_omitted_count():
    starts = range(110, 880, 10)
    ocean = union_all([_WEST, *(box(-200, y, 0, y + 2) for y in reversed(starts))])
    message, diagnostic = _refused(ocean)
    assert diagnostic['contacts'] == [_span(y, y + 2) for y in starts[:8]]
    assert diagnostic['omitted_contacts'] == len(starts) - 8
    assert diagnostic['contact_length_m'] == 2 * len(starts)
    assert len(message.encode()) < 2000


def test_diagnostic_error_still_refuses_without_exposing_library_message(monkeypatch):
    def unavailable(*args):
        raise GEOSException('not part of the held diagnostic')

    monkeypatch.setattr(water, '_east_contact', unavailable)
    _, diagnostic = _refused(union_all([_WEST, _POINT_TOUCH]))
    assert diagnostic == {'contact_details': 'unavailable'}
