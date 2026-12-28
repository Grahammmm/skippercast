"""Offline regional ocean masks using the reviewed north-B shoreline opening.

Also the receipted region stage ``region.py water --region ID --out OUT
(--shoreline-manifest FILE | --shoreline-bulk DIR) [--region-config FILE]
[--us-boundary FILE]``. The stage uses hash-checked CUSP tiles or the approved
NOAA bulk selection offline, and writes ``water.geojson`` and ``water.json``.
An owner-reviewed US-waters polygon can clip the ocean; any remainder is
written as a no-survey feature in ``outside-us.geojson``.

A ``water-closures.json`` beside the region config lists approximate mouth
closures (G 2026-12-04: the official NOAA shoreline, approximate near river
mouths). Each joins the NOAA line at both ends and only removes water landward
of it; ``water.json`` lists them for the sources page.

A ``water-sources.json`` beside the region config is a reviewed, region-scoped
source admission for the bulk path (HOLDS S1: the official NOAA shoreline; where
sources disagree, mark it approximate). It may admit named NOAA project
``SOURCE_ID`` values whose rows lack ``SRC_CITA``, and replace named bulk rows
that lack provenance with an official NOAA project original (pinned archive in
``--shoreline-original DIR``), clipped to ``CONNECT_M`` corridors around those
rows. ``water.json`` lists each substitute as approximate for the sources page.
It may also admit named NOAA CUSP rows that lack provenance fields
(``admit_noaa_rows``) and declare the east frame edge open water south of a
latitude where the coast leaves the frame (``open_east_below_lat``); both are
listed as approximate in ``water.json``. An island-only frame with no mainland
(``island_frame``) opens every frame edge and admits the dated NOAA rows the
gate does not, all listed approximate; a shoreline end that closes neither on
other shoreline nor on the frame edge holds the stage.

A ``water-frame.json`` beside the region config (tile path only) grows the
frame by ``connect_pad_km`` for shoreline and connectivity only, so a bay that
meets the ocean just outside the frame edge (Monterey harbour north of the
frame) stays ocean; the output is clipped back to the frame and ``water.json``
lists the pad as approximate. It may also declare the grown east edge open
water south of ``open_east_below_lat`` (a coast that leaves the frame across
its south edge and runs out through the east edge, Point Conception), listed
as approximate too.
"""

from importlib.util import module_from_spec, spec_from_file_location
from io import BytesIO
import json
from math import ceil, cos, floor, fsum, isfinite, radians
from pathlib import Path
import re
from typing import Collection, Iterable, cast
from zipfile import ZipFile

import numpy as np
import shapely
from pyproj import CRS, Transformer
from pyproj.exceptions import ProjError
from shapely.errors import GEOSException
from shapely.geometry import GeometryCollection, LineString, MultiLineString, MultiPolygon, Point, Polygon, box, mapping, shape

from skippercast.paths import repo_root
from skippercast.platform import shoreline
from skippercast.relief import border, mosaic, receipts

_QUAD_SEGS = 8
_FRAME_GRID = 100_000
_FRAME_SEGMENT_DEG = 0.005
_OUTPUT_GRID = 0.000001
_EAST_CONTACT_LIMIT = 8
_EAST_REFUSAL = 'ocean still reaches the east frame after connectivity cuts'

# Reviewed north-B builder (scratch/sc-map-goal/north-b-inputs/water/build_water.py:67,
# sha256 5b17edd6b5e48d8617d754dd8af157cefef4cf8e864026a6fb909ad8ac338a00). Its rule is
# CLOSE_M = max stated HOR_ACC (:16, :581); 18.0 is that maximum in all three north-B
# regions. The stage applies the rule per region and keeps the connectivity constant.
CLOSE_M = 18.0
CONNECT_M = 250.0
# A mouth closure must stay a short barrier across an inlet, not a redrawn coast.
MAX_CLOSURE_M = 3000.0
CLOSURES = 'water-closures.json'
SOURCES = 'water-sources.json'
FRAME_PAD = 'water-frame.json'
# A connectivity pad reaches around a headland just outside the frame, not across a coast.
MAX_CONNECT_PAD_KM = 10.0
CUSP_SCRIPT = 'scripts/shoreline/import_cusp.py'
CODE_FILES = (CUSP_SCRIPT, 'skippercast.platform.shoreline', 'skippercast.relief.border')


def _project(geometry, transformer):
    return shapely.transform(geometry, transformer.transform, interleaved=False)


def _wgs84(geometry):
    xy = shapely.get_coordinates(geometry)
    return bool(np.isfinite(xy).all() and (np.abs(xy) <= [180, 90]).all())


def _frame_bounds(bounds):
    w, s, e, n = bounds
    if not (-180 <= w < e <= 180 and -90 <= s < n <= 90):
        raise ValueError("expected ordered WGS84 frame bounds")

    def snap(value, inward):
        scaled = value * _FRAME_GRID
        # Preserve points already on the grid despite binary floating point.
        nearest = round(scaled)
        cell = nearest if nearest / _FRAME_GRID == value else inward(scaled)
        return cell / _FRAME_GRID

    w, s, e, n = snap(w, ceil), snap(s, ceil), snap(e, floor), snap(n, floor)
    if not (w < e and s < n):
        raise ValueError("frame vanishes on the five-decimal grid")
    return w, s, e, n


def _check_pad(pad_km):
    if (isinstance(pad_km, bool) or not isinstance(pad_km, (int, float)) or not isfinite(pad_km)
            or not 0 < pad_km <= MAX_CONNECT_PAD_KM):
        raise ValueError(f"connect_pad_km must be a number in (0, {MAX_CONNECT_PAD_KM:g}]")
    return pad_km


def _pad_frame(bounds, pad_km):
    """Grow snapped frame bounds by about ``pad_km`` on every side, snapped to the same grid."""
    _check_pad(pad_km)
    w, s, e, n = bounds
    dlat = pad_km / 111.32
    dlon = pad_km / (111.32 * cos(radians((s + n) / 2)))
    return _frame_bounds((max(w - dlon, -180.0), max(s - dlat, -90.0), min(e + dlon, 180.0), min(n + dlat, 90.0)))


def _project_frame(bounds, forward, open_east_below=None):
    w, s, e, n = bounds
    mid = (s + n) / 2
    # Include the seed as a vertex. Projecting it separately onto a chord of
    # a curved meridian can leave it slightly outside the projected frame.
    # A region whose coast crosses the east edge declares the edge open water
    # south of that latitude; only the inland remainder is checked for leaks.
    low = s if open_east_below is None else open_east_below
    east_side = [(e, s), (e, n)] if open_east_below is None else [(e, s), (e, low), (e, n)]
    ring = LineString([*east_side, (w, n), (w, mid), (w, s), (e, s)])
    east = LineString([(e, low), (e, n)])
    return (
        Polygon(_project(shapely.segmentize(ring, _FRAME_SEGMENT_DEG), forward)),
        _project(shapely.segmentize(east, _FRAME_SEGMENT_DEG), forward),
        _project(Point(w, mid), forward),
    )


def _west_part(geometry, seed):
    parts = [p for p in shapely.get_parts(geometry) if isinstance(p, Polygon) and not p.is_empty]
    west = [i for i, p in enumerate(parts) if p.distance(seed) < 1e-6]
    if len(west) != 1:
        raise ValueError("expected exactly one component at the west-frame seed")
    return parts.pop(west[0]), parts


def _line_parts(geometry):
    if isinstance(geometry, LineString) and geometry.length:
        yield geometry
    elif isinstance(geometry, (GeometryCollection, MultiLineString)):
        for part in geometry.geoms:
            yield from _line_parts(part)


def _buffer(geometry, radius):
    return geometry.buffer(radius, quad_segs=_QUAD_SEGS)


def _east_refusal(details):
    return f'{_EAST_REFUSAL}: {receipts.canonical(details).decode()}'


def _east_contact(kept, east):
    """Measure only the refused, projected edge; merge adjacent chords, not gaps."""
    contact = kept.intersection(east)
    intervals = list(_line_parts(shapely.line_merge(contact)))
    points = [part for part in shapely.get_parts(contact) if isinstance(part, Point) and not part.is_empty]
    spans = []
    for part in intervals:
        ends = sorted((east.project(Point(xy)), xy) for xy in (part.coords[0], part.coords[-1]))
        spans.append((ends[0], ends[1], part.length, 'interval'))
    for point in points:
        end = (east.project(point), point.coords[0])
        spans.append((end, end, 0.0, 'point'))

    inverse = Transformer.from_crs(3310, 4326, always_xy=True)

    def lon_lat(end):
        return [round(v, 6) for v in inverse.transform(*end[1], errcheck=True)]

    return {
        'length_crs': 'EPSG:3310',
        'contact_length_m': round(fsum(part.length for part in intervals), 1),
        'contacts': [
            {'kind': kind, 'from_lon_lat': lon_lat(start), 'to_lon_lat': lon_lat(end), 'length_m': round(length, 1)}
            for start, end, length, kind in sorted(spans)[:_EAST_CONTACT_LIMIT]
        ],
        'omitted_contacts': max(0, len(spans) - _EAST_CONTACT_LIMIT),
    }


def _cut_east(ocean, frame, east, seed, lines, close_m, connect_m):
    if not ocean.intersects(east):
        return ocean, [], []

    # Re-open the clearance core at the larger radius, reconstruct it only
    # back to close_m, and remove only residual pieces that touch the east.
    # In particular this must not remove bays merely because they are narrow.
    west_core, _ = _west_part(frame.difference(_buffer(lines, connect_m)), seed)
    core = ocean.intersection(_buffer(west_core, connect_m - close_m))
    cut_pieces = [p for p in shapely.get_parts(ocean.difference(core)) if p.intersects(east)]
    cut_union = shapely.union_all(cut_pieces)
    kept, detached = _west_part(ocean.difference(cut_union), seed)
    if kept.intersects(east):
        try:
            details = _east_contact(kept, east)
        except (GEOSException, ProjError):
            # A diagnostic failure must not change the hold or echo library errors.
            details = {'contact_details': 'unavailable'}
        # ocean_polygon callers get a plain ValueError; the stage reads the measured contact from it.
        error = ValueError(_east_refusal(details))
        setattr(error, 'east_contact', details)
        raise error from None
    arcs = shapely.line_merge(kept.boundary.intersection(cut_union.buffer(0.5)))
    return kept, cut_pieces + detached, list(_line_parts(arcs))


def _position(point, inverse, decimals):
    return [round(v, decimals) for v in inverse.transform(point.x, point.y)]


def _open_shore_ends(lines_m, edge_m, close_m, inverse):
    """WGS84 ends of merged shoreline that stop short of the frame edge and of all other shoreline."""
    parts = list(_line_parts(shapely.line_merge(shapely.union_all(lines_m))))
    tree = shapely.STRtree(parts)
    ends = []
    for i, part in enumerate(parts):
        if part.is_closed:
            continue
        first, last = Point(part.coords[0]), Point(part.coords[-1])
        for end, other in ((first, last), (last, first)):
            if end.distance(edge_m) <= close_m or end.distance(other) <= 2 * close_m:
                continue
            near = tree.query(end, predicate='dwithin', distance=2 * close_m)
            if not any(j != i for j in near):
                ends.append(_position(end, inverse, 5))
    return sorted(ends)


def _displacement(shore_m, lines_m, cut_arcs_m, close_m, inverse):
    """Score the non-frame boundary in metres; listed cuts exempt flags, not the max."""
    bound = 2 * close_m
    cuts = shapely.union_all(cut_arcs_m)
    maximum = 0.0
    beyond = []
    for part in _line_parts(shore_m):
        steps = np.append(np.arange(0, part.length, 2.0), part.length)
        samples = shapely.line_interpolate_point(part, steps.tolist())
        distances = shapely.distance(samples, lines_m)
        maximum = max(maximum, float(distances.max()))
        outliers = samples[distances > bound + 0.5]
        if not cuts.is_empty:
            outliers = outliers[shapely.distance(outliers, cuts) > close_m + 1]
        beyond.extend(_position(p, inverse, 5) for p in outliers)
    return {
        "max_displacement_m": round(maximum, 2),
        "displacement_bound_m": bound,
        "unlisted_beyond_bound": sorted(beyond),
    }


def _output_polygon(ocean, frame_ll, inverse) -> Polygon | MultiPolygon:
    water = _project(ocean, inverse)
    if not water.is_valid:
        # Repair only projection artefacts of the derived polygon.
        water = shapely.union_all([
            p for p in shapely.get_parts(shapely.make_valid(water)) if isinstance(p, (Polygon, MultiPolygon))
        ])
    water = shapely.set_precision(water, _OUTPUT_GRID).intersection(frame_ll)
    polygons = [p for p in shapely.get_parts(water) if isinstance(p, Polygon) and p.area > 0]
    if not polygons:
        raise ValueError("empty ocean on the output grid")
    return cast(Polygon | MultiPolygon, shapely.orient_polygons(shapely.union_all(polygons).normalize()))


def ocean_polygon(
    lines: Iterable[tuple[LineString, float]],
    frame: tuple[float, float, float, float],
    *,
    close_m: float,
    connect_m: float,
    closures: Iterable[tuple[str, LineString]] = (),
    islands: Iterable[LineString] = (),
    open_east_below: float | None = None,
    open_frame: bool = False,
    connect_pad_km: float | None = None,
) -> tuple[Polygon | MultiPolygon, dict]:
    """Return a WGS84 ocean polygon and its review report, without I/O.

    ``lines`` pairs each WGS84 LineString with its stated horizontal accuracy
    in metres. Supply the maximum of these accuracies as ``close_m`` and a
    connectivity radius ``connect_m`` at least that large.
    ``frame`` is (west, south, east, north) in WGS84; the method
    assumes the ocean contains its west midpoint and the east edge is inland.
    An ambiguous seed or an unresolved east leak is refused.
    ``open_east_below`` (a latitude strictly inside the frame) declares the
    east edge open water south of it, where the coast leaves the frame; the
    edge north of it stays inland and leak-checked. It is reported as
    approximate.

    ``open_frame`` declares an island-only frame with no mainland: every frame
    edge is open water, so no edge is leak-checked. The west midpoint must
    still be open water. Instead, every shoreline end that neither reaches the
    frame edge within ``close_m`` nor meets other shoreline within
    ``2 * close_m`` (a gap an island interior could flood through) is listed
    in ``open_shore_ends``.

    ``connect_pad_km`` grows the frame by about that distance for the
    clearance, connectivity and east-leak check only (``lines`` should then
    cover the grown frame); the output is clipped back to ``frame``, so water
    that meets the ocean just beyond a frame edge stays ocean. The grown frame
    must still have an inland east edge (no ``open_frame``); with
    ``open_east_below`` the grown east edge is open water from the grown south
    edge up to that latitude. Dropped components and cut arcs then describe the
    grown frame. It is reported as approximate.

    ``closures`` pairs an id with a WGS84 LineString barrier across a mouth.
    Each must end within ``close_m`` of the shoreline at both ends and be at
    most ``MAX_CLOSURE_M`` long; it is reported as approximate, scored like
    shoreline and can only remove water.

    ``islands`` are closed WGS84 rings of NOAA shoreline that lack provenance
    fields; they are barriers like closures (only removing water) and are
    counted, not scored for ``close_m``.

    Dropped components describe the clearance-stage polygons (WGS84 bounds
    and EPSG:3310 areas). Cut arcs describe the clearance-stage cut seams as
    WGS84 positions and metric lengths, before the final close_m dilation.
    Unlisted displacements are reported, not refused.
    """
    if not (isfinite(close_m) and isfinite(connect_m) and 0 < close_m <= connect_m):
        raise ValueError("expected finite radii with 0 < close_m <= connect_m")
    bounds = _frame_bounds(frame)
    raw, accuracies = [], []
    for line, accuracy in lines:
        if (not isinstance(line, LineString) or line.is_empty or shapely.get_coordinate_dimension(line) != 2
                or not _wgs84(line) or not line.length or not isfinite(accuracy) or accuracy <= 0):
            raise ValueError("expected nonempty 2D WGS84 shoreline and positive horizontal accuracy")
        raw.append(line)
        accuracies.append(accuracy)
    if not raw or max(accuracies) != close_m:
        raise ValueError("close_m must equal the maximum stated shoreline accuracy")

    forward = Transformer.from_crs(4326, 3310, always_xy=True)
    inverse = Transformer.from_crs(3310, 4326, always_xy=True)
    frame_ll = box(*bounds)
    if open_east_below is not None and not (
            isinstance(open_east_below, (int, float)) and not isinstance(open_east_below, bool)
            and isfinite(open_east_below) and bounds[1] < open_east_below < bounds[3]):
        raise ValueError("open_east_below must be a latitude strictly inside the frame")
    if open_frame and open_east_below is not None:
        raise ValueError("an open frame has no inland east edge to open")
    connect = bounds
    if connect_pad_km is not None:
        if open_frame:
            raise ValueError("a connectivity pad needs a frame with an inland east edge")
        connect = _pad_frame(bounds, connect_pad_km)
    frame_m, east, seed = _project_frame(connect, forward, open_east_below)
    lines_m = _project(MultiLineString(raw), forward)
    approximate, barriers = [], []
    for ident, line in closures:
        if (not isinstance(line, LineString) or line.is_empty or shapely.get_coordinate_dimension(line) != 2
                or not _wgs84(line) or not line.length):
            raise ValueError(f"closure {ident!r}: expected a nonempty 2D WGS84 LineString")
        line_m = _project(line, forward)
        ends = (Point(line_m.coords[0]), Point(line_m.coords[-1]))
        if any(end.distance(lines_m) > close_m for end in ends):
            raise ValueError(f"closure {ident!r} must join the shoreline within {close_m} m at both ends")
        if line_m.length > MAX_CLOSURE_M:
            raise ValueError(f"closure {ident!r} is {line_m.length:.0f} m, longer than {MAX_CLOSURE_M:.0f} m")
        barriers.append(line_m)
        approximate.append({
            "id": ident,
            "from_lon_lat": _position(ends[0], inverse, 6),
            "to_lon_lat": _position(ends[1], inverse, 6),
            "length_m": round(line_m.length, 1),
        })
    rings = 0
    for ring in islands:
        if (not isinstance(ring, LineString) or not ring.is_closed or len(ring.coords) < 4
                or shapely.get_coordinate_dimension(ring) != 2 or not _wgs84(ring)):
            raise ValueError("expected closed 2D WGS84 island rings")
        barriers.append(_project(ring, forward))
        rings += 1
    if barriers:
        lines_m = MultiLineString([*shapely.get_parts(lines_m), *barriers])
    # Erode against the shoreline, not against the frame; dilate only the
    # retained ocean component and clip the result back to the same frame.
    ocean, dropped = _west_part(frame_m.difference(_buffer(lines_m, close_m)), seed)
    open_ends = []
    if open_frame:
        cut_dropped, arcs = [], []
        open_ends = _open_shore_ends(lines_m, frame_m.boundary, close_m, inverse)
    else:
        ocean, cut_dropped, arcs = _cut_east(ocean, frame_m, east, seed, lines_m, close_m, connect_m)
    water = _output_polygon(_buffer(ocean, close_m).intersection(frame_m), frame_ll, inverse)

    cut_arcs = []
    for arc in arcs:
        arc = arc.normalize()
        cut_arcs.append({
            "from_lon_lat": _position(arc.interpolate(0), inverse, 6),
            "to_lon_lat": _position(arc.interpolate(1, normalized=True), inverse, 6),
            "mid_lon_lat": _position(arc.interpolate(0.5, normalized=True), inverse, 6),
            "length_m": round(arc.length, 1),
        })
    dropped_components = [{
        "bounds_wgs84": [round(v, 6) for v in _project(p, inverse).bounds],
        "area_m2_epsg3310": round(p.area, 1),
    } for p in dropped + cut_dropped]
    cut_arcs.sort(key=lambda a: (a["from_lon_lat"], a["to_lon_lat"], a["mid_lon_lat"], a["length_m"]))
    dropped_components.sort(key=lambda p: (p["bounds_wgs84"], p["area_m2_epsg3310"]))
    shore = shapely.line_merge(water.boundary.difference(frame_ll.boundary))
    report = {
        "cut_arcs": cut_arcs,
        "components_dropped": dropped_components,
        **_displacement(_project(shore, forward), lines_m, arcs, close_m, inverse),
    }
    if approximate:
        report["approximate_closures"] = approximate
    if rings:
        report["approximate_island_rings"] = rings
    if open_east_below is not None:
        report["approximate_open_east_below_lat"] = open_east_below
    if open_frame:
        report["approximate_open_frame"] = True
        report["open_shore_ends"] = open_ends
    if connect_pad_km is not None:
        report["approximate_connect_pad_km"] = connect_pad_km
        report["connect_frame_wgs84"] = list(connect)
    return water, report


def to_geojson(geometry: Polygon | MultiPolygon, region: str) -> dict:
    """Return a single-feature RFC 7946 collection for the zone loader."""
    if (not isinstance(geometry, (Polygon, MultiPolygon)) or geometry.is_empty
            or shapely.get_coordinate_dimension(geometry) != 2 or not _wgs84(geometry) or not geometry.is_valid):
        raise ValueError("expected a valid, nonempty 2D WGS84 Polygon or MultiPolygon")
    return {"type": "FeatureCollection", "features": [{
        "type": "Feature",
        "properties": {"region_id": region},
        "geometry": mapping(shapely.orient_polygons(geometry)),
    }]}


# --- region.py water ---------------------------------------------------------------------------

# X1-CUSP-1923 approved these bytes and the NOAA subset with populated SOURCE_ID
# and SRC_CITA, not the resulting water geometry. Cell extents are the official 5° bins.
_BULK_ARCHIVES = {
    'N30W120': ((-120, 30, -115, 35), '5ef275e0da2f2ad5c535df6f112d44d07887706994bc9f22e557e2adcb6de2eb'),
    'N30W125': ((-125, 30, -120, 35), 'c7534557b9ba9e0277fbc816d9a4f6d2d0c576c573caef85496b2fe95bc87826'),
    'N35W125': ((-125, 35, -120, 40), 'c97c4a10c48425fae554b6e4b8dea86e8b910d2ba207faee3311864f126c0756'),
    'N40W125': ((-125, 40, -120, 45), 'f08b7001da6fab495414caa393cdc9853f82e22dedb57df24bdb53bf711e956a'),
}
_BULK_FIELDS = ('DAT_SET_CR', 'SOURCE_ID', 'SRC_CITA', 'SRC_DATE', 'HOR_ACC')


def add_arguments(parser):
    mosaic.add_region_config(parser)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--shoreline-manifest', type=Path,
                        help='admitted CUSP custody manifest listing the held shoreline tiles')
    source.add_argument('--shoreline-bulk', type=Path, metavar='DIR',
                        help='directory containing the pinned NOAA CUSP bulk ZIPs')
    parser.add_argument('--us-boundary', type=Path, help='owner-reviewed US-waters polygon GeoJSON')
    parser.add_argument('--shoreline-original', type=Path, metavar='DIR',
                        help=f'directory containing the pinned NOAA originals named by a region {SOURCES}')


def plan(ctx):
    if ctx.args.shoreline_bulk is not None:
        region = mosaic.region_config(ctx)
        inputs = [receipts.Input(region, 'region')]
        ctx.water_job = []
        if region.is_file():
            frame = box(*_frame_bounds(mosaic.read_json(region)['bounds']))
            ctx.water_job = [(cell, ctx.args.shoreline_bulk / f'{cell}.zip', pin)
                             for cell, (bounds, pin) in sorted(_BULK_ARCHIVES.items())
                             if frame.intersection(box(*bounds)).area > 0]
            inputs.extend(receipts.Input(path, 'shoreline-bulk-archive') for _, path, _ in ctx.water_job)
        if ctx.args.us_boundary is not None:
            inputs.append(receipts.Input(ctx.args.us_boundary, 'us-boundary'))
        _closure_input(ctx, inputs)
        _sources_input(ctx, inputs)
        return receipts.Plan(inputs, {'close_m': 'max stated HOR_ACC', 'connect_m': CONNECT_M})

    manifest = ctx.args.shoreline_manifest
    inputs = [receipts.Input(manifest, 'shoreline-manifest'), receipts.Input(mosaic.region_config(ctx), 'region')]
    # close_m follows from the listed tiles, which are inputs; build records the value it used.
    params = {'close_m': 'max stated HOR_ACC', 'connect_m': CONNECT_M}
    ctx.water_job = None
    if manifest.is_file():  # Otherwise the runner reports the missing input.
        data = manifest.read_bytes()
        try:
            doc = json.loads(data)
            rows = {row['tile']: row for row in doc['tiles']}
            served = [(tile, manifest.parent / row['path'], row['sha256'])
                      for tile, row in sorted(rows.items()) if row['status'] == 'served']
        except (ValueError, KeyError, TypeError) as exc:
            ctx.water_job = exc
        else:
            # Unavailable rows have no bytes by design: they are not inputs.
            ctx.water_job = (receipts.sha256_bytes(data), doc, rows, served)
            inputs.extend(receipts.Input(path, 'shoreline-tile') for _, path, _ in served)
    if ctx.args.us_boundary is not None:
        inputs.append(receipts.Input(ctx.args.us_boundary, 'us-boundary'))
    _closure_input(ctx, inputs)
    if frame_pad_path(ctx).is_file():
        inputs.append(receipts.Input(frame_pad_path(ctx), 'water-frame'))
    return receipts.Plan(inputs, params)


def frame_pad_path(ctx):
    return mosaic.region_config(ctx).parent / FRAME_PAD


def _open_east_lat(doc):
    """The optional open-east latitude: None when the key is absent; a present value (null too) must be finite."""
    if 'open_east_below_lat' not in doc:
        return None
    lat = doc['open_east_below_lat']
    if isinstance(lat, bool) or not isinstance(lat, (int, float)) or not isfinite(lat):
        raise ValueError('open_east_below_lat must be a finite latitude')
    return lat


def _connect_pad(ctx, region_id):
    """The pinned connectivity pad in km and optional open-east latitude, or Nones when the region lists no file."""
    pending = receipts.read_receipt(ctx.region.receipt_path('water', ctx.scope))
    assert pending is not None
    expected = next((row['sha256'] for row in pending['inputs'] if row['role'] == 'water-frame'), None)
    if expected is None:
        return None, None, None
    data = frame_pad_path(ctx).read_bytes()
    observed = receipts.sha256_bytes(data)
    if observed != expected:
        raise receipts.Held(f'SHA-256 mismatch for {FRAME_PAD}: expected {expected}, observed {observed}')
    try:
        doc = json.loads(data)
        if doc['region'] != region_id:
            raise ValueError(f"lists region {doc['region']!r}")
        if not (isinstance(doc['reason'], str) and doc['reason'].strip()):
            raise ValueError('expected a reason')
        pad = _check_pad(doc['connect_pad_km'])
        open_east = _open_east_lat(doc)
    except (ValueError, KeyError, TypeError) as exc:
        raise receipts.Held(f'unreadable {FRAME_PAD}: {exc}') from None
    return pad, open_east, expected


def closures_path(ctx):
    return mosaic.region_config(ctx).parent / CLOSURES


def _closure_input(ctx, inputs):
    path = closures_path(ctx)
    if path.is_file():
        inputs.append(receipts.Input(path, 'mouth-closures'))


def _closures(ctx, region_id):
    """The pinned approximate mouth closures, or none when the region lists no file."""
    pending = receipts.read_receipt(ctx.region.receipt_path('water', ctx.scope))
    assert pending is not None
    expected = next((row['sha256'] for row in pending['inputs'] if row['role'] == 'mouth-closures'), None)
    if expected is None:
        return []
    data = closures_path(ctx).read_bytes()
    observed = receipts.sha256_bytes(data)
    if observed != expected:
        raise receipts.Held(f'SHA-256 mismatch for {CLOSURES}: expected {expected}, observed {observed}')
    try:
        doc = json.loads(data)
        if doc['region'] != region_id:
            raise ValueError(f"lists region {doc['region']!r}")
        closures = [{'id': row['id'], 'name': row['name'], 'line': LineString(row['line'])} for row in doc['closures']]
        ids = [row['id'] for row in closures]
        if not closures or len(set(ids)) != len(ids) or not all(
                isinstance(row[key], str) and row[key].strip() for row in closures for key in ('id', 'name')):
            raise ValueError('expected closures with unique ids and names')
    except (ValueError, KeyError, TypeError, AttributeError, GEOSException) as exc:
        raise receipts.Held(f'unreadable {CLOSURES}: {exc}') from None
    return closures


def sources_path(ctx):
    return mosaic.region_config(ctx).parent / SOURCES


def _read_sources(data, region_id):
    """Parse a region source admission; raise ValueError (and friends) on any malformed field."""
    doc = json.loads(data)
    if doc['region'] != region_id:
        raise ValueError(f"lists region {doc['region']!r}")
    admit = doc.get('admit_blank_citation_source_ids', [])
    if not isinstance(admit, list) or not all(isinstance(v, str) and v.strip() for v in admit):
        raise ValueError('admit_blank_citation_source_ids must list nonempty strings')
    substitutes = doc.get('substitutes', [])
    ids = [row['id'] for row in substitutes]
    if len(set(ids)) != len(ids):
        raise ValueError('expected substitutes with unique ids')
    for row in substitutes:
        if not all(isinstance(row[key], str) and row[key].strip()
                   for key in ('id', 'name', 'approximate', 'archive', 'sha256', 'layer', 'SOURCE_ID', 'ATTRIBUTE')):
            raise ValueError(f"substitute {row.get('id')!r} lacks a named field")
        if Path(row['archive']).name != row['archive']:
            raise ValueError(f"substitute {row['id']!r} archive must be a file name")
        rows = row['replaces']['rows']
        if (not isinstance(row['replaces']['cell'], str) or not rows
                or not all(isinstance(v, int) and v >= 0 for v in rows)):
            raise ValueError(f"substitute {row['id']!r} must replace named bulk rows")
    open_east = _open_east_lat(doc)
    admit_rows = set()
    for group in doc.get('admit_noaa_rows', []):
        rows = group['rows']
        if (not isinstance(group['cell'], str) or group['cell'] not in _BULK_ARCHIVES or not rows
                or not all(isinstance(v, int) and not isinstance(v, bool) and v >= 0 for v in rows)):
            raise ValueError('admit_noaa_rows must name approved bulk cells and row indices')
        admit_rows.update((group['cell'], index) for index in rows)
    island_frame = doc.get('island_frame', False)
    if not isinstance(island_frame, bool):
        raise ValueError('island_frame must be true or false')
    if island_frame and open_east is not None:
        raise ValueError('an island frame has no inland east edge; drop open_east_below_lat')
    if not admit and not substitutes and open_east is None and not admit_rows and not island_frame:
        raise ValueError('admits, substitutes and opens nothing')
    return set(admit), substitutes, {'open_east_below_lat': open_east, 'admit_rows': admit_rows,
                                     'island_frame': island_frame}


def _sources_input(ctx, inputs):
    path = sources_path(ctx)
    if not path.is_file():
        return
    inputs.append(receipts.Input(path, 'water-sources'))
    if ctx.args.shoreline_original is None:
        return  # build holds when a substitute needs an original
    try:
        _, substitutes, _ = _read_sources(path.read_bytes(), mosaic.read_json(mosaic.region_config(ctx))['id'])
    except (ValueError, KeyError, TypeError, AttributeError, OSError):
        return  # build re-reads the pinned bytes and holds with the reason
    inputs.extend(receipts.Input(ctx.args.shoreline_original / row['archive'], 'shoreline-original-archive')
                  for row in substitutes)


def _sources(ctx, region_id):
    """The pinned region source admission, or ``(set(), [], None, {})`` when the region lists none."""
    pending = receipts.read_receipt(ctx.region.receipt_path('water', ctx.scope))
    assert pending is not None
    expected = next((row['sha256'] for row in pending['inputs'] if row['role'] == 'water-sources'), None)
    if expected is None:
        return set(), [], None, {}
    data = sources_path(ctx).read_bytes()
    observed = receipts.sha256_bytes(data)
    if observed != expected:
        raise receipts.Held(f'SHA-256 mismatch for {SOURCES}: expected {expected}, observed {observed}')
    try:
        admit, substitutes, extra = _read_sources(data, region_id)
    except (ValueError, KeyError, TypeError, AttributeError) as exc:
        raise receipts.Held(f'unreadable {SOURCES}: {exc}') from None
    if substitutes and ctx.args.shoreline_original is None:
        raise receipts.Held(f'{SOURCES} names NOAA originals; pass --shoreline-original DIR')
    attempt = {row['path']: row['sha256'] for row in pending['inputs'] if row['role'] == 'shoreline-original-archive'}
    for row in substitutes:
        path = ctx.args.shoreline_original / row['archive']
        got = receipts.sha256_bytes(path.read_bytes())
        if got != row['sha256'] or got != attempt.get(str(path)):
            raise receipts.Held(f"SHA-256 mismatch for NOAA original {row['archive']}: listed {row['sha256']}, "
                                f"attempt {attempt.get(str(path))}, observed {got}")
        row['path'] = path
    return admit, substitutes, expected, extra


def _substitute_lines(substitutes, replaced, scope, metric):
    """Clip each pinned NOAA original to ``CONNECT_M`` corridors around the rows it replaces."""
    import shapefile

    inverse = Transformer.from_crs(3310, 4326, always_xy=True)
    lines, report = [], []
    for row in substitutes:
        want = [(row['replaces']['cell'], index) for index in row['replaces']['rows']]
        missing = [key for key in want if key not in replaced]
        if missing:
            raise receipts.Held(f"substitute {row['id']!r}: bulk rows {missing} are not NOAA rows lacking "
                                'provenance in the frame')
        window = shapely.union_all([_project(replaced[key], metric) for key in want]).buffer(CONNECT_M)
        with ZipFile(row['path']) as archive:
            crs = CRS.from_wkt(archive.read(f"{row['layer']}.prj").decode('ascii'))
            forward = Transformer.from_crs(crs, 4326, always_xy=True)
            parts = {ext: BytesIO(archive.read(f"{row['layer']}.{ext}")) for ext in ('shp', 'shx', 'dbf')}
            with shapefile.Reader(**parts, encoding='latin-1') as reader:
                picked, length = 0, 0.0
                for feature in reader.iterShapeRecords():
                    attrs = feature.record.as_dict()
                    if (attrs.get('SOURCE_ID') != row['SOURCE_ID'] or attrs.get('ATTRIBUTE') != row['ATTRIBUTE']
                            or not feature.shape.points):
                        continue
                    geometry = _project(shape(feature.shape.__geo_interface__), forward).intersection(scope)
                    clipped = [part for line in _line_parts(geometry)
                               for part in _line_parts(_project(line, metric).intersection(window))]
                    if not clipped:
                        continue
                    accuracy = _accuracy(attrs, f"{row['id']}-{attrs.get('FEATURE_ID')}")
                    picked += 1
                    for part in clipped:
                        length += part.length
                        lines.append((_project(part, inverse), accuracy))
        if not picked:
            raise receipts.Held(f"substitute {row['id']!r}: no {row['SOURCE_ID']} {row['ATTRIBUTE']} line "
                                'within the replaced corridors')
        report.append({'id': row['id'], 'name': row['name'], 'approximate': row['approximate'],
                       'archive': row['archive'], 'sha256': row['sha256'], 'SOURCE_ID': row['SOURCE_ID'],
                       'replaces': row['replaces'], 'features': picked, 'length_m': round(length, 1)})
    return lines, report


def _cusp():
    """The merged CUSP importer; the stage uses its decoder with held bytes, never its fetch."""
    spec = spec_from_file_location('import_cusp', repo_root() / CUSP_SCRIPT)
    assert spec is not None and spec.loader is not None  # A tracked file of this checkout.
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _accuracy(properties, feature_id):
    raw = properties.get('HOR_ACC')
    try:
        value = float(raw)
    except (TypeError, ValueError):
        value = float('nan')
    if not (isfinite(value) and value > 0):
        raise receipts.Held(f'shoreline feature {feature_id} states no positive HOR_ACC: {raw!r}')
    return value


def _manifest_accuracies(cusp, held, frame_max):
    """Scan verified tile features before spatial clipping can discard them."""
    accuracies = set()
    support = None
    maximum = frame_max
    for tile, body in held.items():
        tile_id = tile.replace('/', '-')
        for layer in cusp.decode_tile(body):
            for index, feature in enumerate(layer['features']):
                if feature['type'] != 2:  # MVT LineString
                    continue
                accuracy = _accuracy(feature['properties'], f'cusp-{tile_id}-{index}')
                accuracies.add(accuracy)
                if accuracy > maximum:
                    maximum = accuracy
                    support = (tile, layer['extent'], feature['geometry'])
    return accuracies, support


def _reviewed_boundary(ctx):
    # Compare the exact bytes parsed by the loader with the runner's attempt pin.
    pending = receipts.read_receipt(ctx.region.receipt_path('water', ctx.scope))
    assert pending is not None  # The runner records the attempt before calling build.
    expected = next(row['sha256'] for row in pending['inputs'] if row['role'] == 'us-boundary')
    try:
        boundary, observed = border.load_boundary(ctx.args.us_boundary)
    except border.BorderError as exc:
        raise receipts.Held(str(exc)) from None
    if observed != expected:
        raise receipts.Held(f'SHA-256 mismatch for US-waters boundary: expected {expected}, observed {observed}')
    return boundary


def _bulk_lines(ctx, frame, admit: Collection[str] = (), replace: Collection[tuple[str, int]] = (),
                admit_rows: Collection[tuple[str, int]] = (), island_frame: bool = False):
    import shapefile  # Optional survey dependency; not needed by the tile path.

    scope = box(*frame)
    jobs = ctx.water_job
    coverage = shapely.union_all([box(*_BULK_ARCHIVES[cell][0]) for cell, _, _ in jobs])
    if not coverage.covers(scope):
        raise receipts.Held('approved CUSP bulk cells do not cover the region frame')
    pending = receipts.read_receipt(ctx.region.receipt_path('water', ctx.scope))
    assert pending is not None
    attempt_pins = {row['path']: row['sha256'] for row in pending['inputs'] if row['role'] == 'shoreline-bulk-archive'}
    source_date = _cusp().source_date
    lines, records, archives, islands, island_records, replaced = [], [], [], [], [], {}
    seen_rows = set()
    for cell, path, expected in jobs:
        data = path.read_bytes()
        observed = receipts.sha256_bytes(data)
        if observed != expected or observed != attempt_pins.get(str(path)):
            raise receipts.Held(f'SHA-256 mismatch for CUSP bulk cell {cell}: approved {expected}, '
                                f'attempt {attempt_pins.get(str(path))}, observed {observed}')
        archives.append({'cell': cell, 'sha256': expected})
        with ZipFile(BytesIO(data)) as archive:
            crs = CRS.from_wkt(archive.read(f'{cell}.prj').decode('ascii'))
            if not crs.equals(CRS.from_epsg(4269), ignore_axis_order=True):
                raise receipts.Held(f'CUSP bulk cell {cell} is not NAD83 (EPSG:4269)')
            forward = Transformer.from_crs(crs, 4326, always_xy=True)
            parts = {ext: BytesIO(archive.read(f'{cell}.{ext}')) for ext in ('shp', 'shx', 'dbf')}
            with shapefile.Reader(**parts, encoding='latin-1') as reader:
                if reader.shapeType != shapefile.POLYLINE or not set(_BULK_FIELDS) <= {f[0] for f in reader.fields}:
                    raise receipts.Held(f'CUSP bulk cell {cell} lacks the expected shoreline geometry or fields')
                for index, row in enumerate(reader.iterShapeRecords()):
                    props = {k: row.record[k] for k in _BULK_FIELDS}
                    if props['DAT_SET_CR'] != 'NOAA' or not row.shape.points:
                        continue
                    geometry = _project(shape(row.shape.__geo_interface__), forward)
                    cited = str(props['SRC_CITA'] or '').strip()
                    named = str(props['SOURCE_ID'] or '').strip()
                    dated = source_date(props['SRC_DATE'])
                    gated = bool(named and (cited or named in admit) and dated)
                    # A cited collection year is retained verbatim, never promoted to an exact date.
                    cited_year = cited and re.fullmatch(r'[12][0-9]{3}', str(props['SRC_DATE']))
                    # An island-only frame (reviewed island_frame) admits every dated NOAA row the gate does not,
                    # listed approximate (HOLDS S1) like a named admit_noaa_rows row.
                    framed = (island_frame and not gated and bool(dated or cited_year)
                              and (cell, index) not in replace and (cell, index) not in admit_rows)
                    if (cell, index) in admit_rows:
                        # A reviewed region file names this NOAA row; it is listed approximate (HOLDS S1).
                        if gated or not (dated or cited_year):
                            raise receipts.Held(f'{SOURCES} admits CUSP row {cell}/{index}, which the gate '
                                                'already admits or which lacks a source date')
                        seen_rows.add((cell, index))
                    elif not gated and not framed:
                        if (cell, index) in replace and not named:
                            # A substitute replaces this row; it is never shoreline or island itself.
                            replaced[(cell, index)] = geometry.intersection(scope)
                            continue
                        # A NOAA island ring without provenance fields still bars water (G 2026-12-04).
                        rings = [ring for ring in _line_parts(geometry)
                                 if ring.is_closed and len(ring.coords) >= 4 and scope.contains(ring)]
                        if rings:
                            islands.extend(rings)
                            island_records.append({'cell': cell, 'index': index, **_jsonable(props)})
                        continue
                    clipped = list(_line_parts(geometry.intersection(scope)))
                    if not clipped:
                        continue
                    accuracy = _accuracy(props, f'cusp-{cell}-{index}')
                    approximate = {'approximate': True} if (cell, index) in admit_rows or framed else {}
                    records.append({'cell': cell, 'index': index, **_jsonable(props), **approximate})
                    lines.extend((line, accuracy) for line in clipped)
    missing = sorted(set(admit_rows) - seen_rows)
    if missing:
        raise receipts.Held(f'{SOURCES} admits CUSP rows that are not NOAA rows in the frame cells: {missing}')
    inputs: dict = {'archives': archives, 'records': records}
    if island_records:
        inputs['island_records'] = island_records
    return lines, {accuracy for _, accuracy in lines}, (), inputs, islands, replaced


def _jsonable(props):
    return {k: v.isoformat() if hasattr(v, 'isoformat') else v for k, v in props.items()}


def _tile_lines(job, region_id, bounds, frame):
    if isinstance(job, Exception):
        raise ValueError(f'unreadable shoreline manifest: {type(job).__name__}: {job}')
    manifest_sha, doc, rows, served = job
    entry = doc.get('regions', {}).get(region_id)
    covered = entry.get('bounds') if isinstance(entry, dict) else None
    if not (isinstance(covered, list) and len(covered) == 4 and covered[0] <= bounds[0]
            and covered[1] <= bounds[1] and bounds[2] <= covered[2] and bounds[3] <= covered[3]):
        raise receipts.Held(f'shoreline manifest does not cover region {region_id}: '
                            f'manifest bounds {covered}, region bounds {bounds}')

    held, pins = {}, []
    for tile, path, expected in served:
        data = path.read_bytes()
        observed = receipts.sha256_bytes(data)
        if observed != expected:
            raise receipts.Held(f'SHA-256 mismatch for shoreline tile {tile}: expected {expected}, observed {observed}')
        held[tile] = data
        pins.append({'tile': tile, 'sha256': expected})

    cusp = _cusp()
    needed = ['/'.join(map(str, tile)) for tile in cusp.tiles_for(frame)]
    unavailable = {tile for tile, row in rows.items() if row['status'] == 'unavailable'}
    unlisted = [tile for tile in needed if tile not in held and tile not in unavailable]
    if unlisted:
        raise receipts.Held(f'shoreline manifest lists no served or unavailable row for frame tiles {unlisted}')

    # As the reviewed builder: the importer's extract, then the platform check and published form.
    collection = cusp.extract(region_id, frame, get=lambda tile: held.get('/'.join(map(str, tile))))
    frame_region = {'id': region_id, 'bounds': frame}
    shoreline.check_shoreline(collection, frame_region)
    published = shoreline.slim_shoreline(collection)
    shoreline.check_shoreline(published, frame_region)
    frame_accuracies = [_accuracy(feature['properties'], feature['id']) for feature in published['features']]
    lines = [(line, accuracy) for feature, accuracy in zip(published['features'], frame_accuracies)
             for line in map(LineString, shoreline.feature_lines(feature['geometry'])) if line.length]
    frame_max = max((accuracy for _, accuracy in lines), default=0.0)
    accuracies, support = _manifest_accuracies(cusp, held, frame_max)
    close_m = max(accuracies, default=0.0)
    _check_shoreline_input(lines, close_m, region_id)
    if support is not None:
        # The public API requires the maximum to be carried by real shoreline.
        # Keep the frame extract and include the source feature supplying the higher radius.
        tile, extent, geometry = support
        z, x, y = map(int, tile.split('/'))
        for points in cusp.lines(geometry):
            line = LineString([(cusp.tile_lon(x + px / extent, z), cusp.tile_lat(y + py / extent, z))
                               for px, py in points])
            if line.length:
                lines.append((line, close_m))
    return lines, accuracies, unavailable, {'manifest_sha256': manifest_sha, 'tiles': pins}


def _check_shoreline_input(lines, close_m, region_id):
    if close_m > CONNECT_M:
        raise receipts.Held(f'maximum stated HOR_ACC {close_m} m exceeds connect_m {CONNECT_M} m')
    if not lines:
        raise receipts.Held(f'no shoreline lines in the frame of region {region_id}')


def build(ctx, out_dir):
    boundary = _reviewed_boundary(ctx) if ctx.args.us_boundary is not None else None
    region_id = ctx.region.id
    config = mosaic.read_json(mosaic.region_config(ctx))
    if config['id'] != region_id:
        raise receipts.ReceiptError('region config id differs from the requested region')
    bounds = config['bounds']
    frame = _frame_bounds(bounds)
    connect = frame
    pad = None
    bulk = ctx.args.shoreline_bulk is not None
    if bulk:
        if frame_pad_path(ctx).is_file():
            raise receipts.Held(f'{FRAME_PAD} applies only to --shoreline-manifest')
        admit, substitutes, sources_sha, extra = _sources(ctx, region_id)
        replace = {(row['replaces']['cell'], index) for row in substitutes for index in row['replaces']['rows']}
        admit_rows = extra.get('admit_rows', set())
        open_east = extra.get('open_east_below_lat')
        island_frame = extra.get('island_frame', False)
        lines, accuracies, unavailable, source_inputs, islands, replaced = _bulk_lines(
            ctx, frame, admit, replace, admit_rows, island_frame)
        if sources_sha is not None:
            metric = Transformer.from_crs(4326, 3310, always_xy=True)
            extra_lines, approximate = _substitute_lines(substitutes, replaced, box(*frame), metric)
            lines.extend(extra_lines)
            accuracies = {accuracy for _, accuracy in lines}
            source_inputs['water_sources'] = {'sha256': sources_sha,
                                              'admit_blank_citation_source_ids': sorted(admit),
                                              'approximate_substitutes': approximate}
            if admit_rows:
                source_inputs['water_sources']['approximate_admitted_rows'] = [
                    {'cell': cell, 'index': index} for cell, index in sorted(admit_rows)]
            if open_east is not None:
                source_inputs['water_sources']['approximate_open_east_below_lat'] = open_east
            if island_frame:
                source_inputs['water_sources']['approximate_island_frame'] = True
        _check_shoreline_input(lines, max(accuracies, default=0.0), region_id)
    else:
        if sources_path(ctx).is_file():
            raise receipts.Held(f'{SOURCES} applies only to --shoreline-bulk')
        pad, open_east, pad_sha = _connect_pad(ctx, region_id)
        # A pad collects shoreline over the grown frame; its tiles must be listed like frame tiles.
        connect = frame if pad is None else _pad_frame(frame, pad)
        lines, accuracies, unavailable, source_inputs = _tile_lines(ctx.water_job, region_id, bounds, connect)
        if pad is not None:
            source_inputs['water_frame'] = {'sha256': pad_sha, 'approximate_connect_pad_km': pad}
            if open_east is not None:
                source_inputs['water_frame']['approximate_open_east_below_lat'] = open_east
        islands, island_frame = [], False
    close_m = max(accuracies)
    closures = _closures(ctx, region_id)
    try:
        water, report = ocean_polygon(lines, frame, close_m=close_m, connect_m=CONNECT_M,
                                      closures=[(row['id'], row['line']) for row in closures], islands=islands,
                                      open_east_below=open_east, open_frame=island_frame, connect_pad_km=pad)
    except ValueError as exc:  # For example no west-connected ocean, or an east leak after the cuts.
        contact = getattr(exc, 'east_contact', None)
        if contact is None:
            raise receipts.Held(str(exc)) from None
        # The same held receipt already pins the region and shoreline inputs by role and SHA-256.
        _, south, east, north = connect
        raise receipts.Held(_east_refusal({
            **contact, 'frame_wgs84': frame, 'connect_frame_wgs84': connect,
            'checked_east_lon_lat': [[east, south if open_east is None else open_east], [east, north]],
            'shoreline_proxy': 'NOAA CUSP bulk archives' if bulk else 'NOAA CUSP manifest tiles',
            'bathymetry_vertical_datum': 'unknown',
        })) from None
    names = {row['id']: row['name'] for row in closures}
    for row in report.get('approximate_closures', []):
        row['name'] = names[row['id']]

    if boundary is not None:
        # The shoreline report still scores the original coast, not the jurisdiction seam.
        water, outside = border.clip_to_us(water, boundary)
        no_survey = border.no_survey(outside)
        if no_survey is not None:
            (out_dir / 'outside-us.geojson').write_bytes(receipts.canonical(no_survey) + b'\n')

    geojson = {'type': 'FeatureCollection', 'features': []} if water.is_empty else to_geojson(water, region_id)
    (out_dir / 'water.geojson').write_bytes(receipts.canonical(geojson) + b'\n')
    (out_dir / 'water.json').write_bytes(receipts.canonical({
        'region': region_id, 'region_bounds_wgs84': bounds, 'frame_wgs84': list(frame),
        'close_m': close_m, 'connect_m': CONNECT_M, 'hor_acc_values_m': sorted(accuracies),
        'unavailable_tiles': sorted(unavailable),
        'report': report, 'inputs': source_inputs,
    }) + b'\n')
    beyond = report['unlisted_beyond_bound']
    if beyond:
        # The runner keeps out_dir, with water.json and its report, as the held attempt's failed_dir.
        raise receipts.Held(f"{len(beyond)} boundary samples lie beyond {report['displacement_bound_m']} m "
                            f"of the shoreline and are not at a listed cut")
    open_ends = report.get('open_shore_ends')
    if open_ends:
        raise receipts.Held(f'{len(open_ends)} shoreline ends in the island frame stop short of the frame edge and '
                            f'other shoreline (an island interior could flood), first at {open_ends[0]}')
    return {'close_m': close_m, 'connect_m': CONNECT_M}
