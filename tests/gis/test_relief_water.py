"""Synthetic geometry contracts for the regional water builder."""

import json
import math

import pytest
import shapely
from pyproj import Transformer
from shapely.geometry import LineString, MultiPolygon, Point, Polygon, box

from scripts.build_survey_zone import _water
from skippercast.relief.water import _displacement, ocean_polygon, to_geojson

FRAME = (-120.025, 37.98, -119.975, 38.02)
TO_METRES = Transformer.from_crs(4326, 3310, always_xy=True)
TO_DEGREES = Transformer.from_crs(3310, 4326, always_xy=True)
Y = TO_METRES.transform(-120, 38)[1]


def _line(*xy):
    return LineString([TO_DEGREES.transform(x, Y + y) for x, y in xy])


def _point(x, y):
    return Point(TO_DEGREES.transform(x, Y + y))


def _ocean(*lines, frame=FRAME, connect_m=250):
    return ocean_polygon([(line, 18) for line in lines], frame, close_m=18, connect_m=connect_m)


def test_c1_west_ocean_with_island(tmp_path):
    """C1: Keep all and only the west component, including its island hole."""
    coast = _line((0, -4000), (0, 4000))
    island = _line((-800, -100), (-600, -100), (-600, 100), (-800, 100), (-800, -100))
    # A largest-area fill or a union of both sides would include this inland point.
    water, report = ocean_polygon([(coast, 18), (island, 4)],
                                  (-120.025004, 37.979998, -119.974993, 38.020014),
                                  close_m=18, connect_m=250)
    assert isinstance(water, Polygon)
    assert water.is_valid
    assert len(water.interiors) == 1
    assert [water.contains(_point(x, 0)) for x in (-1000, -700, -500, 500)] == [True, False, True, False]
    assert water.bounds[0:2] == (-120.025, 37.98)
    assert water.bounds[3] == 38.02001
    assert box(-120.025, 37.98, -119.975, 38.02001).covers(water)
    assert report["cut_arcs"] == []
    assert len(report["components_dropped"]) == 2  # inland and island interior
    island_inside, mainland = report["components_dropped"]
    assert island_inside["area_m2_epsg3310"] == (200 - 2 * 18) ** 2
    assert box(*island_inside["bounds_wgs84"]).contains(_point(-700, 0))
    assert box(*mainland["bounds_wgs84"]).contains(_point(500, 0))
    assert report["unlisted_beyond_bound"] == []
    path = tmp_path / "island-water.geojson"
    path.write_text(json.dumps(to_geojson(water, "synthetic-coast"), allow_nan=False), encoding="utf-8")
    assert _water(path).equals(shapely.transform(water, TO_METRES.transform, interleaved=False))


@pytest.mark.parametrize("reaches_east", [
    pytest.param(True, id="C1: cut and list narrow river leading east"),
    pytest.param(False, id="C1: retain an otherwise identical dead-end inlet"),
])
def test_c1_river_cut_only_for_east_connection(reaches_east):
    """C1: Connectivity cutting must not erase an inland-ending inlet."""
    lower = _line((0, -4000), (0, -650), (550, -650), (550, -55), (4000, -55))
    upper = _line((0, 4000), (0, 650), (550, 650), (550, 55), (4000, 55))
    lines = [lower, upper]
    if not reaches_east:
        lines.append(_line((1550, -55), (1550, 55)))
    water, report = _ocean(*lines)
    assert [water.contains(_point(x, 0)) for x in (-500, 250, 1100)] == [True, True, not reaches_east]
    assert water.intersection(LineString([(FRAME[2], FRAME[1]), (FRAME[2], FRAME[3])])).is_empty
    if reaches_east:
        assert len(report["components_dropped"]) == 3
        assert len(report["cut_arcs"]) == 1
        arc, = report["cut_arcs"]
        assert set(arc) == {"from_lon_lat", "to_lon_lat", "mid_lon_lat", "length_m"}
        x, y = TO_METRES.transform(*arc["mid_lon_lat"])
        assert 300 < x < 650 and abs(y - Y) < 4
        assert arc["length_m"] > 74  # crosses the 110 m river's 74 m clearance core
        assert report["max_displacement_m"] > report["displacement_bound_m"]
    else:
        assert report["cut_arcs"] == []
        assert len(report["components_dropped"]) == 3
    assert report["unlisted_beyond_bound"] == []


@pytest.mark.parametrize("gap,opens", [
    pytest.param(35, False, id="C2: close the 35 m break without exceeding 2r"),
    pytest.param(50, True, id="C2: a break wider than 2r stays open"),
])
def test_c2_opening_gap_threshold(gap, opens):
    """C2: Opening (not snapping) preserves the wider break as a water passage."""
    lower = _line((0, -4000), (0, -gap / 2))
    upper = _line((0, gap / 2), (0, 4000))
    # Back wall separates the bay from the inland frame edge. No east cut can
    # mask whether the shoreline opening itself closed the break.
    back = _line((650, -4000), (650, 4000))
    water, report = _ocean(lower, upper, back)
    assert [water.contains(_point(x, 0)) for x in (-100, 100, 900)] == [True, opens, False]
    assert len(report["components_dropped"]) == (1 if opens else 2)
    maximum = report["max_displacement_m"]
    assert type(maximum) is float
    assert maximum == round(maximum, 2)
    assert (0 if opens else 18) < maximum <= 36
    assert report.keys() == {"cut_arcs", "components_dropped", "max_displacement_m",
                             "displacement_bound_m", "unlisted_beyond_bound"}
    assert report["displacement_bound_m"] == 36
    assert report["cut_arcs"] == report["unlisted_beyond_bound"] == []


@pytest.mark.parametrize("offset,cut_x,flagged", [
    pytest.param(40, None, True, id="C2: list uncut samples 40 m from the line"),
    pytest.param(36.5, None, False, id="C2: allow the half-metre tolerance"),
    pytest.param(40, 59, False, id="C2: exempt samples within radius plus one metre of a listed cut"),
    pytest.param(40, 59.01, True, id="C2: do not exempt samples beyond the cut margin"),
])
def test_c2_displacement_sampler(offset, cut_x, flagged):
    """C2: Thresholds gate individual 2 m samples, not the reported maximum."""
    shore = LineString([(offset, Y + 5), (offset, Y)])
    source = LineString([(0, Y - 10), (0, Y + 10)])
    cuts = [] if cut_x is None else [LineString([(cut_x, Y - 10), (cut_x, Y + 10)])]
    expected = sorted([round(lon, 5), round(lat, 5)]
                      for lon, lat in (TO_DEGREES.transform(offset, Y + dy) for dy in (0, 1, 3, 5)))
    assert _displacement(shore, source, cuts, 18, TO_DEGREES) == {
        "max_displacement_m": offset,
        "displacement_bound_m": 36,
        "unlisted_beyond_bound": expected if flagged else [],
    }


@pytest.mark.parametrize("frame,coast,radii,error", [
    pytest.param(FRAME, [(0, -4000), (0, 4000)], (18, 17), "finite radii", id="C1: refuse inconsistent radii"),
    pytest.param(FRAME, [(0, -4000), (0, 4000)], (19, 250), "maximum stated", id="C1: refuse unstated opening radius"),
    pytest.param((0, 0, -1, 1), [(0, -4000), (0, 4000)], (18, 250), "ordered WGS84", id="C1: refuse invalid frame"),
    pytest.param((-120, 38, -119.999999, 39), [(0, -4000), (0, 4000)], (18, 250), "vanishes", id="C1: refuse collapsed frame"),
    pytest.param(FRAME, [(0, 0), (0, 0)], (18, 250), "nonempty 2D", id="C1: refuse degenerate shoreline"),
    pytest.param(FRAME, [(-4000, 0), (-1800, 0), (0, 4000)], (18, 250), "west-frame seed", id="C1: refuse obstructed west seed"),
    pytest.param(FRAME, [(-4000, 100), (4000, 100)], (18, 250), "west-frame seed", id="C1: refuse missing west cut core"),
    pytest.param(FRAME, [(-4000, -4000), (-3000, -3000)], (18, 250), "still reaches the east", id="C1: refuse unresolved east leak"),
])
def test_c1_refuses_without_guessing(frame, coast, radii, error):
    """C1: Fail closed rather than synthesize shoreline or guess a component."""
    with pytest.raises(ValueError, match=error) as exc:
        ocean_polygon([(_line(*coast), 18)], frame, close_m=radii[0], connect_m=radii[1])
    assert exc.type is ValueError


def _mouth(half_gap):
    return _line((0, -4000), (0, -half_gap)), _line((0, half_gap), (0, 4000))


def test_c4_mouth_closure_seals_a_wide_opening():
    """C4: An 800 m opening floods east and is refused; a listed closure along the NOAA ends seals it."""
    lower, upper = _mouth(400)
    with pytest.raises(ValueError, match="still reaches the east"):
        _ocean(lower, upper)
    closure = _line((0, -400), (0, 400))
    water, report = ocean_polygon([(lower, 18), (upper, 18)], FRAME, close_m=18, connect_m=250,
                                  closures=[("mouth", closure)])
    assert [water.contains(_point(x, 0)) for x in (-500, 500)] == [True, False]
    assert report["cut_arcs"] == [] and report["unlisted_beyond_bound"] == []
    (row,) = report["approximate_closures"]
    assert row["id"] == "mouth" and row["length_m"] == pytest.approx(800, abs=1)
    assert "approximate_island_rings" not in report


@pytest.mark.parametrize("closure,error", [
    pytest.param(((100, -400), (0, 400)), "must join the shoreline", id="C4: refuse a closure off the NOAA line"),
    pytest.param(((0, -1600), (0, 1600)), "longer than", id="C4: refuse a closure that redraws the coast"),
])
def test_c4_closure_refusals(closure, error):
    lower, upper = _mouth(1600 if error == "longer than" else 400)
    with pytest.raises(ValueError, match=error):
        ocean_polygon([(lower, 18), (upper, 18)], FRAME, close_m=18, connect_m=250,
                      closures=[("bad", _line(*closure))])


def test_c4_island_rings_bar_water_without_setting_close_m():
    """C4: A NOAA island ring without provenance stays land; it does not raise close_m."""
    coast = _line((0, -4000), (0, 4000))
    island = _line((-800, -100), (-600, -100), (-600, 100), (-800, 100), (-800, -100))
    water, report = ocean_polygon([(coast, 18)], FRAME, close_m=18, connect_m=250, islands=[island])
    assert [water.contains(_point(x, 0)) for x in (-1000, -700, -500)] == [True, False, True]
    assert report["approximate_island_rings"] == 1
    with pytest.raises(ValueError, match="closed 2D WGS84 island"):
        ocean_polygon([(coast, 18)], FRAME, close_m=18, connect_m=250, islands=[_line((-800, 0), (-600, 0))])


# A harbour that meets the ocean only north of the frame's north edge (y ~ +2224 m), round a
# breakwater whose end (y = 3000 m) lies outside the frame: Monterey harbour north of 36.625.
_HOOK = ((0, 1500), (-1500, 1500), (-1500, 3000))


@pytest.mark.parametrize("pad,harbour", [
    pytest.param(None, False, id="C5: frame-only connectivity drops the frame-cut harbour"),
    pytest.param(0.5, False, id="C5: a pad short of the breakwater end changes nothing"),
    pytest.param(2, True, id="C5: a 2 km pad reaches round the breakwater; output stays in the frame"),
])
def test_c5_connect_pad_keeps_a_frame_cut_harbour(pad, harbour):
    """C5: Water connected to the ocean just beyond the frame edge is ocean only with a pad."""
    coast, hook = _line((0, -8000), (0, 8000)), _line(*_HOOK)
    water, report = ocean_polygon([(coast, 18), (hook, 18)], FRAME, close_m=18, connect_m=250,
                                  connect_pad_km=pad)
    assert [water.contains(_point(x, y)) for x, y in ((-1000, 0), (-700, 1900), (500, 0))] == [True, harbour, False]
    assert box(*FRAME).covers(water)
    assert report["cut_arcs"] == report["unlisted_beyond_bound"] == []
    plain, _ = ocean_polygon([(coast, 18), (hook, 18)], FRAME, close_m=18, connect_m=250)
    if pad is None:
        assert "approximate_connect_pad_km" not in report
    else:
        assert report["approximate_connect_pad_km"] == pad
        w, s, e, n = report.pop("connect_frame_wgs84")
        assert w < FRAME[0] and s < FRAME[1] and e > FRAME[2] and n > FRAME[3]
        assert TO_METRES.transform(FRAME[0], 38)[0] - TO_METRES.transform(w, 38)[0] == pytest.approx(pad * 1000, rel=0.01)
    if not harbour:
        assert water.equals(plain)
    else:
        added = shapely.transform(water.difference(plain), TO_METRES.transform, interleaved=False)
        assert added.bounds[0] > TO_METRES.transform(-120, 38)[0] - 1500 - 1  # only the harbour strip
        assert shapely.transform(plain.difference(water), TO_METRES.transform, interleaved=False).area < 1


@pytest.mark.parametrize("kwargs,error", [
    pytest.param({"connect_pad_km": 0}, "connect_pad_km must be", id="C5: refuse a zero pad"),
    pytest.param({"connect_pad_km": 10.5}, "connect_pad_km must be", id="C5: refuse a pad that could cross a coast"),
    pytest.param({"connect_pad_km": True}, "connect_pad_km must be", id="C5: refuse a boolean pad"),
    pytest.param({"connect_pad_km": 2, "open_frame": True}, "inland east edge", id="C5: refuse a pad on an island frame"),
])
def test_c5_connect_pad_refusals(kwargs, error):
    with pytest.raises(ValueError, match=error):
        ocean_polygon([(_line((0, -8000), (0, 8000)), 18)], FRAME, close_m=18, connect_m=250, **kwargs)


# A headland whose tip (y = -2300 m) lies just south of the frame's south edge (y ~ -2224 m); east of it the
# coast runs out through the east edge, so the strip between coast and south edge meets the ocean only round
# the tip, outside the frame, and then runs into the open sea east of the frame: Point Conception at 34.45 N.
_HEADLAND = ((0, 8000), (0, -1500), (-500, -2300), (300, -1900), (4000, -1900))
_OPEN_EAST = _point(3200, -1700).y  # Above where the coast leaves the grown east edge (y = -1900 m).


@pytest.mark.parametrize("kwargs,strip", [
    pytest.param({}, False, id="C5: frame-only connectivity drops the strip east of the headland"),
    pytest.param({"connect_pad_km": 1, "open_east_below": _OPEN_EAST}, True,
                 id="C5: a pad round the tip with an open grown east edge keeps the strip"),
])
def test_c5_connect_pad_with_open_east_keeps_a_strip_past_a_headland(kwargs, strip):
    """C5: A strip that reaches the ocean round a headland tip just outside the frame, then runs out east."""
    water, report = ocean_polygon([(_line(*_HEADLAND), 18)], FRAME, close_m=18, connect_m=250, **kwargs)
    assert [water.contains(_point(x, y)) for x, y in ((-1500, 0), (1000, -2100), (1000, 0))] == [True, strip, False]
    assert box(*FRAME).covers(water)
    assert report["cut_arcs"] == report["unlisted_beyond_bound"] == []
    if strip:
        assert report["approximate_connect_pad_km"] == 1 and report["approximate_open_east_below_lat"] == _OPEN_EAST
        plain, _ = ocean_polygon([(_line(*_HEADLAND), 18)], FRAME, close_m=18, connect_m=250)
        assert water.contains(plain.buffer(-1e-6))
        added = shapely.transform(water.difference(plain), TO_METRES.transform, interleaved=False)
        big = [p for p in shapely.get_parts(added) if p.area > 100]  # dilation seams along the coast are < 100 m2
        assert len(big) == 1 and big[0].bounds[3] <= Y - 1900 + 19  # only the strip south of the east coast


def test_c5_connect_pad_alone_cannot_open_a_strip_that_runs_out_east():
    """C5: Without an open east edge the strip reaching round the tip leaks east and is refused."""
    with pytest.raises(ValueError, match="still reaches the east"):
        ocean_polygon([(_line(*_HEADLAND), 18)], FRAME, close_m=18, connect_m=250, connect_pad_km=1)


@pytest.mark.parametrize("multi", [
    pytest.param(False, id="C3: Polygon with an oriented hole"),
    pytest.param(True, id="C3: MultiPolygon with an oriented hole"),
])
def test_c3_to_geojson_round_trip(tmp_path, multi):
    """C3: Correct wrong winding and serve the real survey-zone loader."""
    # Deliberately reversed to detect a serializer that simply calls mapping.
    exterior = ((-120, 38), (-120, 38.02), (-119.98, 38.02), (-119.98, 38), (-120, 38))
    hole = ((-119.995, 38.005), (-119.985, 38.005), (-119.985, 38.015), (-119.995, 38.015),
            (-119.995, 38.005))
    extra = ((-120.02, 38), (-120.01, 38), (-120.01, 38.01), (-120.02, 38.01), (-120.02, 38))
    polygon = Polygon(exterior, [hole])
    geom = MultiPolygon([polygon, Polygon(extra)]) if multi else polygon
    rings = (exterior[::-1], hole[::-1])
    payload = json.dumps(to_geojson(geom, "synthetic-coast"), allow_nan=False)
    expected = {"type": "FeatureCollection", "features": [{
        "type": "Feature", "properties": {"region_id": "synthetic-coast"},
        "geometry": {"type": "MultiPolygon", "coordinates": (rings, (extra,))} if multi else
                    {"type": "Polygon", "coordinates": rings},
    }]}
    assert json.loads(payload) == json.loads(json.dumps(expected))
    path = tmp_path / "water.geojson"
    path.write_text(payload, encoding="utf-8")

    loaded = _water(path)
    assert loaded.is_valid
    assert loaded.equals(shapely.transform(geom, TO_METRES.transform, interleaved=False))


@pytest.mark.parametrize("geometry", [
    pytest.param(Point(-120, 38), id="C3: refuse non-polygon geometry"),
    pytest.param(Polygon(), id="C3: refuse empty geometry"),
    pytest.param(box(181, 38, 182, 39), id="C3: refuse out-of-range positions"),
    pytest.param(Polygon([(-120, 38), (-119, 38), (-119, math.inf)]), id="C3: refuse non-finite positions"),
    pytest.param(Polygon([(-120, 38, 1), (-119, 38, 1), (-119, 39, 1)]), id="C3: refuse non-2D positions"),
    pytest.param(Polygon([(-120, 38), (-119, 39), (-119, 38), (-120, 39)]), id="C3: refuse self-intersection"),
])
def test_c3_rejects_invalid_water(geometry):
    """C3: Do not emit a FeatureCollection with unreadable or invalid geometry."""
    with pytest.raises(ValueError) as exc:
        to_geojson(geometry, "synthetic-coast")
    assert exc.type is ValueError
