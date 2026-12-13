"""Publish a region's shelf depth contours from its reviewed survey grids (CI6-13).

scripts/build_depth_contours.py traces the contours from the region's
approved, bound bathymetry grids (the original survey GeoTIFFs at their
reviewed native cell size; each SHA-256 is recorded, not checked against a
pin) and writes catalog/depth-contours/<id>.geojson. The platform build
checks that file and writes its published form to
dist/regions/<id>/depth-contours.geojson, plus an overview form
(depth-contours-overview.geojson) that the Chart draws below
OVERVIEW_MAX_ZOOM. A region without an import publishes no contours.

The method, kept here so it is tested without the GIS stack:

- Depths are feet below the survey's own vertical datum. For the Morro Bay
  grids that datum is unverified: the GeoTIFFs declare none, and only the
  companion USGS report names MLLW. A regular NOAA BAG carries the datum its
  own metadata declares, copied verbatim (none declared reads as unverified);
  an ellipsoid-referenced BAG is refused. Grids of different declared datums
  never share a block. Every line says so; nothing here converts
  or certifies a datum.
- The 2 m grid is averaged into CELL_M blocks. A block counts only when every
  native cell inside it is valid water, so no block is filled, extended or
  interpolated across a survey gap: nothing creates coverage.
- `trace` runs marching squares over the block centres at every INTERVAL_FT
  multiple to SHELF_LIMIT_FT. A square draws only when its four corners are
  valid blocks, so lines stop where the reviewed grid stops.
- Overlaps merge cells in binding order within a group of one cell size and
  datum. In a single group, or if no grid can support the block on its own,
  a complete seam block is credited to its majority supplier. Across groups,
  the first complete grid in binding order wins with its own cells and
  provenance. Contour encoding uses the credited survey's source, date and datum.
- The survey-edge lines outline each survey's supported blocks: where the
  contours stop because there is no reviewed grid beyond.
- With an error-correction provenance grid (docs/seafloor-ec.md) a contour is
  cut into runs by block class (`provenance`: measured, filled, verified; a
  filled or verified run's id ends in that class). Unresolved blocks are
  `unresolved-area` polygons, never contours, and survey edges run round them.

The published form groups lines by their exact properties into one
MultiLineString per (source, depth), so a click on any line reads its own
source, survey date and datum. Coordinates have 5 decimals (about 1 m).
"""
from bisect import bisect_right
from datetime import date, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
import math
import re

from .contracts import atomic_json, owner_display_cleared, read_json
from .shoreline import simplify
from ..util.units import FT_PER_M

SCHEMA_VERSION = 1
UNSTATED_SURVEY_DATE = "unstated"
INTERVAL_FT = 30
# Every INDEX_FT multiple is an index line: drawn heavier and labelled at lower zoom.
INDEX_FT = 150
# Shelf only (CI6-13): deeper contours wait for a reviewed deep-water grid (CI6-16).
SHELF_LIMIT_FT = 600
CELL_M = 16
DECIMALS = 5
FT_V2 = 'ft-v2'
FT_V3 = 'ft-v3'
M_V1 = 'm-v1'
M_SHELF_LIMIT = 90  # Stay within the existing 300 ft shelf.
METRE_ZOOMS = range(8, 25)
M_LEVELS = {d: d % 5 == 0 for d in (*range(1, 11), *range(15, M_SHELF_LIMIT + 1, 5))}


def metre_rule(p, view):
    """m-v1 uses the kit's survey edge and one spacing-gated contour tier."""
    zoom = p.get('minzoom')
    if type(zoom) is not int or zoom not in METRE_ZOOMS or 'maxzoom' in p or 'depth_ft' in p:
        return False
    depth, cell = p.get('depth_m'), p.get('native_cell_m')
    if p.get('kind') == 'survey-edge':
        return ('depth_m' not in p and zoom == view['contours']['tiers'][0]['min_zoom']
                and p.get('index') is False)
    return (p.get('kind') == 'contour' and p.get('tier') == 'metre' and p.get('estimated') is True
            and type(cell) in (int, float) and 0 < cell <= 16
            and type(depth) is int and depth in M_LEVELS and p.get('index') is M_LEVELS[depth])


def v3_levels(tier):
    """Index levels can fall between the ordinary minor multiples."""
    limit = V2_SHELF_LIMIT_FT
    index = (range(tier['index_every_ft'], limit + 1, tier['index_every_ft'])
             if 'index_every_ft' in tier else tier['index_ft'])
    index = {d for d in index if 0 < d <= limit}
    return {d: d in index for d in sorted(index | set(range(tier['minor_ft'], limit + 1, tier['minor_ft'])))}


def v3_tiers(view, cell, *, certified):
    pier = view['pier_view']['contours_tier']
    eligible = sorted((t for t in view['contours']['tiers'] if t['name'] != pier and cell <= t['max_cell_m']),
                      key=lambda t: t['min_zoom'])
    for i, tier in enumerate(eligible):
        yield tier, eligible[i + 1]['min_zoom'] if i + 1 < len(eligible) else None
    if certified and cell <= 1:
        yield from ((t, None) for t in view['contours']['tiers'] if t['name'] == pier and cell <= t['max_cell_m'])


def v3_view(digest):
    from skippercast import style
    if not isinstance(digest, str) or not SHA256.fullmatch(digest):
        raise ValueError('invalid contours digest')
    for version, entry in style._read_index(style._STYLE_DIR)['versions'].items():
        if entry.get('status') in ('active', 'rolling') and entry.get('digests', {}).get('contours') == digest:
            return style.load(version).view('contours')
    raise ValueError('unknown contours digest')


def v3_rule(props, view):
    """The tier of a valid depth line, or None for a mismatched claim."""
    cell, depth = props.get('native_cell_m'), props.get('depth_ft')
    if type(cell) not in (int, float) or not 0 < cell or type(depth) is not int:
        return None
    for tier, stop in v3_tiers(view, cell, certified=True):
        if props.get('tier') == tier['name'] and props.get('minzoom') == tier['min_zoom']:
            levels = v3_levels(tier)
            if (depth in levels and props.get('index') is levels[depth] and props.get('estimated') is True
                    and (props.get('maxzoom') == stop if stop is not None else 'maxzoom' not in props)):
                return tier
    return None
V2_SHELF_LIMIT_FT = 300
V2_CELL_M = 10
V2_NATIVE_MAX_CELL_M = 2
V2_NATIVE_ZOOM = 14
V2_INDEX_FT = (60, 150, 300)
# Additions at each app zoom (not MapLibre zoom), with no duplicate depths.
V2_DEPTHS = {
    8: (60, 120, 180, 240, 300),
    11: (30, 90, 150, 210, 270),
    13: (10, 20, 40, 50, 70, 80, 100),
    15: (5, 15, 25),
}
V2_MINZOOM = {depth: zoom for zoom, depths in V2_DEPTHS.items() for depth in depths}
# Shared owner, kept at its historical five decimals so builder bytes and the packages/coast mirror stay unchanged.
FEET_PER_M = round(FT_PER_M, DECIMALS)
UNVERIFIED_DATUM = 'unverified source datum'
KINDS = ('contour', 'survey-edge', 'unresolved-area')
# Legacy ft-v1 size budgets (decoded bytes); the build fails past them.
MAX_BYTES = 1_000_000
OVERVIEW_MAX_BYTES = 64_000
# Full: owner amendment in ROLL-A-CONTOUR-BYTES-DISPOSITION.md (Morro v2: 1,523,139 B).
# Overview: MAP-DESIGN-LOCK §4, “overview ≤ 300 KB”.
V2_MAX_BYTES = 3_000_000
V2_OVERVIEW_MAX_BYTES = 300_000
# At MapLibre zoom 11 (where the map opens) one pixel is about 31 m here, so 60 m is about 2 pixels.
OVERVIEW_TOLERANCE_M = 60
OVERVIEW_MIN_SPAN_M = 300
OVERVIEW_DECIMALS = 4
# web/map/depth-contours.ts DETAIL_ZOOM is the MapLibre zoom the full form loads from.
OVERVIEW_MAX_ZOOM = 12
# Age limit: the Chart withholds the contours once their oldest source review is this old (review_expires).
SOURCE_REVIEW_DAYS = 365
YEAR = re.compile(r'\d{4}(-\d{2}(-\d{2})?)?')
SHA256 = re.compile(r'[0-9a-f]{64}')
SURVEY_DATE = re.compile(r'([0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2}))?)?')


def size_budgets(collection) -> tuple[int, int]:
    """Return the full and overview byte limits for the full collection's set."""
    if collection['provenance'].get('set') in (FT_V2, FT_V3, M_V1):
        return V2_MAX_BYTES, V2_OVERVIEW_MAX_BYTES
    return MAX_BYTES, OVERVIEW_MAX_BYTES


def levels(low_ft, high_ft, interval=INTERVAL_FT, limit=SHELF_LIMIT_FT):
    """The contour depths (ft) inside [low_ft, high_ft]: multiples of `interval`, at least one interval, at most `limit`."""
    first = max(interval, math.ceil(low_ft / interval) * interval)
    return list(range(first, min(limit, math.floor(high_ft / interval) * interval) + 1, interval))


def v2_intervals():
    return [{'minzoom': zoom, 'depths_ft': list(depths),
             **({'native_max_cell_m': V2_NATIVE_MAX_CELL_M} if zoom == 15 else {})}
            for zoom, depths in V2_DEPTHS.items()]


def _cross(grid, edge, level):
    """The crossing point of `level` on the edge between grid nodes, as (x, y) in column/row units."""
    (ra, ca), (rb, cb) = edge
    va, vb = grid[ra][ca], grid[rb][cb]
    t = (level - va) / (vb - va)
    return (ca + t * (cb - ca), ra + t * (rb - ra))


def _square_links(v, nodes, level):
    """The one or two segments `level` makes across a square, as pairs of edge keys (or none)."""
    above = [x >= level for x in v]
    if all(above) or not any(above):
        return ()
    edges = [tuple(sorted((nodes[i], nodes[(i + 1) % 4]))) for i in range(4)]
    crossed = [edges[i] for i in range(4) if above[i] != above[(i + 1) % 4]]
    if len(crossed) == 2:
        return ((crossed[0], crossed[1]),)
    # A saddle: corners top-left, top-right, bottom-right, bottom-left; edges top, right, bottom, left.
    top, right, bottom, left = edges
    if above[0] == (sum(v) / 4 >= level):
        # The top-left and bottom-right corners join through the centre: cut off the other two.
        return ((top, right), (bottom, left))
    return ((left, top), (right, bottom))


def _walk(links):
    """Chain the segment graph into lines: open lines from an end first, then closed rings, in key order."""
    seen, chains = set(), []
    starts = sorted(k for k, v in links.items() if len(v) == 1) + sorted(k for k, v in links.items() if len(v) != 1)
    for start in starts:
        if start in seen:
            continue
        chain, previous, here = [start], None, start
        seen.add(start)
        while True:
            step = [q for q in links[here] if q != previous and (q not in seen or (q == start and len(chain) > 2))]
            if not step:
                break
            previous, here = here, step[0]
            chain.append(here)
            if here == start:
                break
            seen.add(here)
        if len(chain) >= 2:
            chains.append(chain)
    return chains


def _clean_chain(points):
    """Drop consecutive duplicate coordinates and chains with no geometric extent.

    Compare exactly: short real lines survive, as does a ring's closing point.
    """
    clean = []
    for point in points:
        if not clean or point != clean[-1]:
            clean.append(point)
    return clean if len(clean) >= 2 else []


def trace(grid, depths, squares=False):
    """Marching squares: {depth: lines} of each depth in `depths` across `grid` (rows of numbers, None where invalid).

    Points are (column, row) in grid units, node (r, c) at (c, r). A square draws only when all four
    corners are valid, so a line ends at the first square that touches a gap or the grid edge. A value
    equal to the depth counts as at or past it, so a line never runs through a node. Saddles are split
    by the mean of the four corners. A closed ring repeats its first point last. The output order is
    deterministic. With `squares` each line is (points, cells): cells[k] is the (row, column) of the square
    that traced the segment from points[k] to points[k + 1], even where that segment lies on a shared edge.
    """
    wanted = sorted(set(depths))
    if not wanted:
        return {}
    links, cell = {d: {} for d in wanted}, {d: {} for d in wanted}
    rows, cols = len(grid), len(grid[0]) if grid else 0
    for r in range(rows - 1):
        upper, lower = grid[r], grid[r + 1]
        for c in range(cols - 1):
            v = (upper[c], upper[c + 1], lower[c + 1], lower[c])
            if None in v:
                continue
            low, high = min(v), max(v)
            crossing = wanted[bisect_right(wanted, low):bisect_right(wanted, high)]
            if not crossing:
                continue
            nodes = ((r, c), (r, c + 1), (r + 1, c + 1), (r + 1, c))
            for d in crossing:
                graph = links[d]
                for p, q in _square_links(v, nodes, d):
                    graph.setdefault(p, []).append(q)
                    graph.setdefault(q, []).append(p)
                    if squares:  # two edges belong to one square only, so the pair names the square that traced it
                        cell[d][p, q] = cell[d][q, p] = (r, c)
    if not squares:
        return {d: [points for chain in _walk(links[d])
                    if (points := _clean_chain(_cross(grid, edge, d) for edge in chain))]
                for d in wanted}
    out = {d: [] for d in wanted}
    for d in wanted:
        for chain in _walk(links[d]):
            points, cells = [], []
            for k, edge in enumerate(chain):  # as _clean_chain, keeping the square of each segment kept
                point = _cross(grid, edge, d)
                if not points or point != points[-1]:
                    cells += [cell[d][chain[k - 1], edge]] if points else []
                    points.append(point)
            if len(points) >= 2:
                out[d].append((points, cells))
    return out


def feature_lines(geometry):
    """The lines of a LineString or MultiLineString geometry."""
    return [geometry['coordinates']] if geometry['type'] == 'LineString' else geometry['coordinates']


def omitted_sources(region, sources, listed_ids):
    """The region's bound bathymetry surveys not in `listed_ids`, in binding order, each with its catalog review_status
    copied verbatim. A bound id missing from the catalog raises ValueError."""
    listed, omitted = set(listed_ids), []
    for ident in region['source_bindings']['bathymetry']:
        if ident in listed:
            continue
        if ident not in sources:
            raise ValueError(f"Bathymetry binding {ident} of {region['id']} is not in the source catalog")
        omitted.append({'source_id': ident, 'review_status': sources[ident]['review_status']})
    return omitted


def _survey_date(value):
    """True for a real ASCII `YYYY`, `YYYY-MM` or `YYYY-MM-DD` Gregorian date (checked, never rewritten)."""
    m = SURVEY_DATE.fullmatch(value) if isinstance(value, str) else None
    if not m:
        return False
    try:
        date(int(m[1]), int(m[2] or 1), int(m[3] or 1))
    except ValueError:
        return False
    return True


def selected_survey_date(source):
    """Read the reviewed catalog date, using the R5b token only when neither field is present."""
    if 'survey_date' in source:
        value = source['survey_date']
    elif 'survey_year' in source:
        value = str(source['survey_year'])
    else:
        return UNSTATED_SURVEY_DATE
    if not _survey_date(value):
        raise ValueError('Invalid reviewed survey date or year')
    return value


class _ContoursHeld(ValueError):
    """An explicit publication hold on the region's contour import."""


def _bound_bathymetry(ident, source, bound, allowed):
    return ident in bound and source.get('review_status') in allowed and 'bathymetry' in source.get('needs', [])


def _public_display_allowed(source):
    display = source.get('rights', {}).get('public_display')
    return source.get('publication_allowed') is not False and display not in ('private', 'excluded')


def _require_not_held(collection, region):
    features = collection.get('features') or []
    parts = [collection, collection.get('provenance') or {}, *features,
             *(f.get('properties') for f in features if isinstance(f, dict))]
    if any(isinstance(part, dict) and 'publication_held' in part for part in parts):
        raise _ContoursHeld(f"Depth contours for {region['id']} are held and cannot be published")


def check_contours(collection, region, sources):
    """Raise ValueError unless `collection` is an in-region contour set from approved, bound survey grids.

    `sources` is the catalog by id. Every feature must name one of the region's approved bathymetry
    bindings with its survey date and vertical datum (the source entry also carries the grid hash);
    contours must follow the named feet set (the legacy intervals if unnamed); every point must lie inside the region.
    A held collection (a `publication_held` key anywhere: see check_held_contours) is never publishable.
    Explicit catalog denials also block publication; legacy sources keep their reviewed policy.
    """
    _require_not_held(collection, region)
    _check(collection, region, sources, {'approved'})
    for entry in collection['provenance'].get('sources', []):
        ident = str(entry.get('source_id'))
        if not _public_display_allowed(sources[ident]):
            raise ValueError(f"Depth contour source {ident} is not cleared for public display")


def omitted_selected_sources(selected, sources, listed):
    """Admitted selector families that did not contribute, in source ID order."""
    return [{'source_id': ident, 'review_status': sources[ident]['review_status']}
            for ident in sorted(set(selected).difference(listed))]


def check_selected_contours(collection, region, sources, selected, *, view=None):
    """Check selected R5b contours; survey dates may be explicitly unstated."""
    _require_not_held(collection, region)

    def selected_bathymetry(ident, source, bound, allowed):
        return (ident in bound and 'bathymetry' in source.get('needs', ())
                and (source.get('review_status') in allowed or owner_display_cleared(source.get('rights') or {})))

    _check(collection, region, sources, {'approved'}, binding=selected_bathymetry, selected=set(selected), view=view)
    for entry in collection['provenance'].get('sources', []):
        ident = str(entry.get('source_id'))
        source = sources[ident]
        rights = source.get('rights') or {}
        if rights.get('public_display') != 'allowed' or (
            source.get('publication_allowed') is False and not owner_display_cleared(rights)
        ):
            raise ValueError(f"Depth contour source {ident} is not cleared for public display")


def _is_reviewed_pointer(pointer, region_id):
    return (isinstance(pointer, dict) and pointer.get('schema') == 'sc-relief-pointer/1'
            and pointer.get('status') == 'reviewed' and pointer.get('private') is False
            and pointer.get('region') == region_id and isinstance(pointer.get('sources'), list))


def _read_reviewed_pointer(root, region_id):
    try:
        pointer = read_json(Path(root) / 'catalog/relief' / f'{region_id}.json')
    except (OSError, ValueError):
        return None
    return pointer if _is_reviewed_pointer(pointer, region_id) else None


def _is_modern_contour(provenance):
    return isinstance(provenance, dict) and provenance.get('set') in (FT_V2, FT_V3, M_V1)


def _pointer_source_ids(pointer):
    return {row['id'] for row in pointer['sources']
            if isinstance(row, dict) and isinstance(row.get('id'), str)}


def _eligible_selected_source(source):
    # Keep in step with the relief selector's public_refusal(selected=True).
    if not isinstance(source, dict):
        return False
    needs, rights = source.get('needs'), source.get('rights')
    return (isinstance(needs, (list, tuple)) and 'bathymetry' in needs
            and isinstance(rights, dict) and rights.get('public_display') == 'allowed'
            and (owner_display_cleared(rights) or (source.get('review_status') == 'approved'
                                                   and source.get('publication_allowed') is not False)))


def _selected_source_ids(provenance, region_id):
    omitted = provenance.get('sources_omitted')
    if not isinstance(omitted, list) or any(not isinstance(row, dict) for row in omitted):
        raise ValueError(f"Selected depth contours for {region_id} must state sources_omitted as a list of objects")
    listed = provenance.get('sources', [])
    if not isinstance(listed, list) or any(not isinstance(row, dict) for row in listed):
        raise ValueError(f"Selected depth contours for {region_id} must state sources as a list of objects")
    ids = set()
    for row in listed + omitted:
        ident = row.get('source_id')
        if not isinstance(ident, str) or not ident:
            raise ValueError(f"Invalid depth contour source ID {ident!r} for {region_id}")
        ids.add(ident)
    return ids


def check_catalog_contours(collection, region, sources, pointer):
    """Check a catalog import; return the derived source set, or None for strict static imports."""
    region_id = region['id']
    try:
        provenance = collection.get('provenance')
        if not (_is_reviewed_pointer(pointer, region_id) and _is_modern_contour(provenance)):
            check_contours(collection, region, sources)
            return None
        _require_not_held(collection, region)
        selected = _selected_source_ids(provenance, region_id)
        release_ids = _pointer_source_ids(pointer)
        for ident in sorted(selected):
            if ident not in release_ids or not _eligible_selected_source(sources.get(ident)):
                raise ValueError(f"Depth contour source {ident} is not eligible for the reviewed relief release of {region_id}")
        check_selected_contours(collection, region, sources, selected)
        return selected
    except (AttributeError, KeyError, TypeError) as error:
        raise ValueError(f"Malformed depth contour import for {region_id}: {error}") from error


def held_sources(collection, sources):
    """The listed sources whose catalog review_status is not `approved`, in listed order, with that status verbatim."""
    statuses = [(str(s.get('source_id')), (sources.get(str(s.get('source_id'))) or {}).get('review_status'))
                for s in (collection.get('provenance') or {}).get('sources', [])]
    return [{'source_id': ident, 'review_status': status} for ident, status in statuses if status != 'approved']


def check_held_contours(collection, region, sources, *, view=None):
    """Raise ValueError unless `collection` is a held (private, never published) contour set.

    The same shape checks as check_contours, except a listed source may be `approved` or `candidate`;
    public-display clearance is not required. The provenance must say `publication_held: true`
    and list every non-approved source in `held_sources`.
    """
    _check(collection, region, sources, {'approved', 'candidate'}, view=view)
    provenance = collection['provenance']
    if provenance.get('publication_held') is not True or provenance.get('held_sources') != held_sources(collection, sources):
        raise ValueError(f"Depth contours for {region['id']} do not state their publication hold and held sources")


def _check(collection, region, sources, allowed, *, binding=_bound_bathymetry, selected=None, view=None):
    """Shared shape checks; by default use the region's static bathymetry bindings."""
    provenance = collection.get('provenance') or {}
    if collection.get('type') != 'FeatureCollection' or provenance.get('region_id') != region['id']:
        raise ValueError(f"Depth contours for {region['id']} are not its FeatureCollection")
    v2 = provenance.get('set') == FT_V2
    v3 = provenance.get('set') == FT_V3
    metre = provenance.get('set') == M_V1
    if 'set' in provenance and not (v2 or v3 or metre):
        raise ValueError(f"Depth contours for {region['id']} have an unknown contour set")
    if v3 or metre:
        view = view if view is not None else v3_view(provenance.get('contours'))
        intervals_ok = provenance.get('contours') == view.digest('contours')
    elif v2:
        intervals_ok = provenance.get('intervals') == v2_intervals() and provenance.get('index_depths_ft') == list(V2_INDEX_FT)
    else:
        intervals_ok = provenance.get('interval_ft') == INTERVAL_FT
    if provenance.get('features') != len(collection['features']) or not intervals_ok:
        raise ValueError(f"Depth contours for {region['id']} have incomplete provenance")
    if metre:
        if provenance.get('units') != 'm' or provenance.get('shelf_limit_m') != M_SHELF_LIMIT or 'shelf_limit_ft' in provenance:
            raise ValueError(f"Depth contours for {region['id']} do not state metres and the shelf limit")
    elif provenance.get('shelf_limit_ft') != (V2_SHELF_LIMIT_FT if v2 or v3 else SHELF_LIMIT_FT) or provenance.get('units') != 'ft':
        raise ValueError(f"Depth contours for {region['id']} do not state feet and the shelf limit")
    bound = set(region.get('source_bindings', {}).get('bathymetry', [])) if selected is None else selected
    listed = {str(s.get('source_id')): s for s in provenance.get('sources', [])}
    for ident, entry in listed.items():
        reviewed = sources.get(ident) or {}
        if not binding(ident, reviewed, bound, allowed):
            raise ValueError(f"Depth contour source {ident} is not an approved bathymetry binding of {region['id']}")
        survey_date = entry.get('survey_date')
        date_ok = _survey_date(survey_date) or (selected is not None and survey_date == UNSTATED_SURVEY_DATE)
        if not SHA256.fullmatch(str(entry.get('sha256'))) or not date_ok or not entry.get('vertical_datum'):
            raise ValueError(f"Depth contour source {ident} lacks its grid hash, survey date or datum")
        counts = entry.get('provenance_counts', {})
        if not isinstance(entry.get('ec_version', ''), str) or not isinstance(counts, dict) \
                or not set(counts) <= {*ec.PROVENANCE_CLASSES, 'unresolved'} or not all(_count(n, 0) for n in counts.values()):
            raise ValueError(f"Depth contour source {ident} misstates its error-correction version or class counts")
    if 'sources_omitted' in provenance:
        if selected is None:
            omitted = omitted_sources(region, sources, listed)
        else:
            omitted = omitted_selected_sources(selected, sources, listed)
        if provenance['sources_omitted'] != omitted:
            raise ValueError(f"Depth contours for {region['id']} misstate the omitted bound surveys")
    west, south, east, north = region['bounds']
    for feature in collection['features']:
        p, geometry = feature.get('properties') or {}, feature.get('geometry') or {}
        if p.get('kind') not in KINDS or p.get('source_id') not in listed:
            raise ValueError(f"Depth contour {feature.get('id')} has no kind or an unlisted source")
        entry = listed[p['source_id']]
        if p.get('survey_date') != entry['survey_date'] or p.get('vertical_datum') != entry['vertical_datum']:
            raise ValueError(f"Depth contour {feature.get('id')} lacks its source's survey date or datum")
        if 'provenance' in p and p['provenance'] not in ec.PROVENANCE_CLASSES:
            raise ValueError(f"Depth contour {feature.get('id')} has an unknown provenance class")
        if v2:
            _check_v2_zoom(feature, p, entry)
        if metre and not metre_rule(p, view):
            raise ValueError(f"Depth contour {feature.get('id')} has an invalid m-v1 tier or depth")
        if p['kind'] == ec.UNRESOLVED_KIND:
            _check_area(feature, p, geometry, region)
            continue
        if p['kind'] == 'contour':
            depth = p.get('depth_ft')
            if v3 and v3_rule(p, view) is None:
                raise ValueError(f"Depth contour {feature.get('id')} has an invalid ft-v3 tier or depth")
            if not (v2 or v3 or metre) and (not isinstance(depth, int) or isinstance(depth, bool) or depth <= 0 or depth % INTERVAL_FT
                           or depth > SHELF_LIMIT_FT or p.get('index') is not (depth % INDEX_FT == 0)):
                raise ValueError(f"Depth contour {feature.get('id')} is not a {INTERVAL_FT} ft shelf contour")
            # A filled or verified run says so in its id; a measured run (or one without provenance) never does.
            named = next((c for c in ec.PROVENANCE_CLASSES[1:] if str(feature.get('id')).endswith(f'-{c}')), 'measured')
            if named != p.get('provenance', 'measured'):
                raise ValueError(f"Depth contour {feature.get('id')} id does not name its provenance class")
        lines = {'LineString': [geometry.get('coordinates')], 'MultiLineString': geometry.get('coordinates')}.get(geometry.get('type'))
        if not lines or any(len(line) < 2 or any(not (west <= x <= east and south <= y <= north) for x, y in line)
                            for line in lines):
            raise ValueError(f"Depth contour {feature.get('id')} is not a line inside {region['id']}")


def _check_v2_zoom(feature, p, entry):
    """Check the v2 display range; maxzoom, when present, is exclusive (native replaces coarse at z14)."""
    zoom, stop = p.get('minzoom'), p.get('maxzoom')
    error = f"Depth contour {feature.get('id')} has invalid ft-v2 depth, index or zoom"
    if type(zoom) is not int or ('maxzoom' in p and type(stop) is not int):
        raise ValueError(error)
    if p['kind'] != 'contour':
        if zoom != 8 or stop is not None or p.get('index') is not False:
            raise ValueError(error)
        return
    depth = p.get('depth_ft')
    start = V2_MINZOOM.get(depth) if type(depth) is int else None
    cell = entry.get('native_cell_m')
    native = type(cell) in (int, float) and 0 < cell <= V2_NATIVE_MAX_CELL_M
    if start is None or p.get('index') is not (depth in V2_INDEX_FT) or p.get('estimated') is not True:
        raise ValueError(error)
    if zoom >= V2_NATIVE_ZOOM:
        if not native or zoom != max(V2_NATIVE_ZOOM, start) or stop is not None or p.get('provenance', 'measured') != 'measured':
            raise ValueError(error)
    elif zoom != start or (stop is not None and (not native or stop != V2_NATIVE_ZOOM)):
        raise ValueError(error)


def _count(value, least):
    return isinstance(value, int) and not isinstance(value, bool) and value >= least


def _check_area(feature, p, geometry, region):
    """An unresolved-area: a known reason, a block count, a shoal hint only for a conflict, polygons inside the region."""
    west, south, east, north = region['bounds']
    hint = p.get(ec.SHOAL_HINT_KEY)
    if p.get('reason') not in ec.UNRESOLVED_REASONS or not _count(p.get('blocks'), 1) or (
            ec.SHOAL_HINT_KEY in p and (p['reason'] != 'conflict' or not _count(hint, -math.inf))):
        raise ValueError(f"Unresolved area {feature.get('id')} lacks a known reason or block count, or misplaces a shoal hint")
    polys = {'Polygon': [geometry.get('coordinates')], 'MultiPolygon': geometry.get('coordinates')}.get(geometry.get('type'))
    if not polys or any(not poly or any(len(ring) < 4 or any(not (west <= x <= east and south <= y <= north) for x, y in ring)
                                        for ring in poly) for poly in polys):
        raise ValueError(f"Unresolved area {feature.get('id')} is not a polygon inside {region['id']}")


def _overview_line(line, tolerance_m, scale):
    """A line simplified to `tolerance_m`, rounded to OVERVIEW_DECIMALS, deduplicated, and its larger bbox span (m)."""
    short = [[round(x, OVERVIEW_DECIMALS), round(y, OVERVIEW_DECIMALS)] for x, y in simplify(line, tolerance_m, scale)]
    short = [p for i, p in enumerate(short) if i == 0 or p != short[i - 1]]
    xs, ys = [p[0] * scale[0] for p in short], [p[1] * scale[1] for p in short]
    return short, max(max(xs) - min(xs), max(ys) - min(ys))


def overview_contours(collection, tolerance_m=OVERVIEW_TOLERANCE_M):
    """The overview form: each line simplified to `tolerance_m` and rounded to OVERVIEW_DECIMALS; a line spanning
    less than OVERVIEW_MIN_SPAN_M (a ring round a single pinnacle, a stub at a survey edge) is left out. Same features
    and properties; the full form, loaded from OVERVIEW_MAX_ZOOM, keeps every line."""
    west, south, east, north = collection['provenance']['bounds']
    scale = (111_320 * math.cos(math.radians((south + north) / 2)), 110_540)
    features = []
    v3 = collection['provenance'].get('set') in (FT_V3, M_V1)
    for feature in collection['features']:
        if collection['provenance'].get('set') in (FT_V2, FT_V3, M_V1) and feature['properties']['minzoom'] >= OVERVIEW_MAX_ZOOM + 1:
            continue  # app zoom is one more than MapLibre zoom; these features need only the full form.
        if v3:
            # Native clipping must survive the overview projection; an unconstrained
            # simplification could reconnect a contour across a masked or dry cell.
            features.append(feature)
            continue
        if feature['geometry']['type'] in ('Polygon', 'MultiPolygon'):
            # An unresolved area: rings simplified alike; a polygon spanning less than OVERVIEW_MIN_SPAN_M is left out.
            polys = feature['geometry']['coordinates']
            polys = [[_overview_line(ring, tolerance_m, scale) for ring in poly]
                     for poly in ([polys] if feature['geometry']['type'] == 'Polygon' else polys)]
            kept = [[ring for ring, _ in poly if len(ring) >= 4] for poly in polys
                    if len(poly[0][0]) >= 4 and poly[0][1] >= OVERVIEW_MIN_SPAN_M]
            if kept:
                features.append({**feature, 'geometry': {'type': 'MultiPolygon', 'coordinates': kept}})
            continue
        lines = []
        for line in feature_lines(feature['geometry']):
            short, span = _overview_line(line, tolerance_m, scale)
            if len(short) >= 2 and span >= OVERVIEW_MIN_SPAN_M and not (short[0] == short[-1] and len(short) < 4):
                lines.append(short)
        if lines:
            features.append({**feature, 'geometry': {'type': 'MultiLineString', 'coordinates': lines}})
    provenance = {**collection['provenance'], 'features': len(features), 'coordinate_decimals': OVERVIEW_DECIMALS,
                  'overview': {'tolerance_m': tolerance_m, 'min_span_m': OVERVIEW_MIN_SPAN_M, 'max_zoom': OVERVIEW_MAX_ZOOM,
                               'note': 'Drawn below max_zoom only; the full contours load at and above it.'}}
    if v3:
        provenance.pop('coordinate_decimals', None)
        provenance['overview'] = {'max_zoom': OVERVIEW_MAX_ZOOM}
    return {**collection, 'provenance': provenance, 'features': features}


def review_expires(collection, sources):
    """The date the published contours are withheld from: SOURCE_REVIEW_DAYS after the oldest source review."""
    reviewed = []
    for entry in collection['provenance']['sources']:
        stamp = str((sources.get(entry['source_id']) or {}).get('reviewed_at', ''))
        if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', stamp[:10]):
            raise ValueError(f"Depth contour source {entry['source_id']} has no review date")
        reviewed.append(date.fromisoformat(stamp[:10]))
    return (min(reviewed) + timedelta(days=SOURCE_REVIEW_DAYS)).isoformat()


def _uses_withdrawn_source(path, region, sources, pointer=None):
    # Check the previous generation's source IDs, not the incoming import's.
    try:
        previous = read_json(path)
    except (FileNotFoundError, ValueError):
        return False  # No identifiable prior contour publication at this path.
    provenance = previous.get('provenance') if isinstance(previous, dict) else None
    if not isinstance(provenance, dict) or provenance.get('region_id') != region['id']:
        return False
    try:
        if pointer is not None and _is_modern_contour(provenance):
            release_ids = _pointer_source_ids(pointer)
            return any(ident not in release_ids or not _eligible_selected_source(sources.get(ident))
                       for ident in _selected_source_ids(provenance, region['id']))
        # Static omissions are informational; only listed bindings can be withdrawn.
        bound = set(region.get('source_bindings', {}).get('bathymetry', []))
        for entry in provenance.get('sources', []):
            ident = str(entry.get('source_id'))
            source = sources.get(ident) or {}
            if not _bound_bathymetry(ident, source, bound, {'approved'}) or not _public_display_allowed(source):
                return True
    except (ValueError, AttributeError, KeyError, TypeError):
        return False  # A malformed prior artifact cannot establish a withdrawn source.
    return False


def _stage_and_replace(full, overview, collection, light, region_id):
    full_budget, overview_budget = size_budgets(collection)
    full.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=full.parent) as staging:
        staging = Path(staging)
        for path, value, budget in ((full, collection, full_budget), (overview, light, overview_budget)):
            size = atomic_json(staging / path.name, value)['bytes']
            if size > budget:
                raise ValueError(f"{path.name} for {region_id} is {size} bytes, over its {budget}-byte budget")
        for path in (full, overview):
            (staging / path.name).replace(path)


def published_pair(collection, region, sources, pointer):
    """Stamp and validate the same way for the primary and any retained chart."""
    selected = check_catalog_contours(collection, region, sources, pointer)
    # Append stamped keys in fixed order, regardless of where they appeared in the catalog provenance.
    stamped = ('review_expires', 'review_days', 'sources_omitted')
    provenance = collection['provenance']
    listed = [s['source_id'] for s in provenance['sources']]
    collection = {**collection, 'provenance': {
        **{k: v for k, v in provenance.items() if k not in stamped},
        'review_expires': review_expires(collection, sources),
        'review_days': SOURCE_REVIEW_DAYS,
        'sources_omitted': (omitted_sources(region, sources, listed) if selected is None
                            else omitted_selected_sources(selected, sources, listed)),
    }}
    light = overview_contours(collection)
    check_catalog_contours(light, region, sources, pointer)
    return collection, light


def publish_depth_contours(root, region, output, sources):
    """Check both byte budgets before replacing the contour pair in `output`.

    Both forms carry `review_expires`, the date the Chart withholds them from (the layer's age limit), and
    `sources_omitted`, the bound surveys (or selected families) not drawn, with their catalog review_status.
    Returns the published paths (full, overview), or None and removes both files if the import is absent.
    On refusal, keep the old pair unless the import is explicitly held or the old layer uses a withdrawn source.
    """
    source = Path(root) / 'catalog/depth-contours' / f"{region['id']}.geojson"
    full, overview = Path(output) / 'depth-contours.geojson', Path(output) / 'depth-contours-overview.geojson'
    if not source.is_file():
        full.unlink(missing_ok=True)
        overview.unlink(missing_ok=True)
        return None
    collection = None
    pointer = _read_reviewed_pointer(root, region['id'])
    try:
        collection = read_json(source)
        collection, light = published_pair(collection, region, sources, pointer)
        _stage_and_replace(full, overview, collection, light, region['id'])
    except (ValueError, AttributeError, KeyError, TypeError) as error:
        provenance = collection.get('provenance') if isinstance(collection, dict) else None
        release = pointer if _is_modern_contour(provenance) else None
        if isinstance(error, _ContoursHeld) or any(
                _uses_withdrawn_source(path, region, sources, release) for path in (full, overview)):
            full.unlink(missing_ok=True)
            overview.unlink(missing_ok=True)
        if not isinstance(error, ValueError):
            raise ValueError(f"Malformed depth contour import for {region['id']}: {error}") from error
        raise
    return f"regions/{region['id']}/depth-contours.geojson", f"regions/{region['id']}/depth-contours-overview.geojson"


# Last: seafloor_ec imports SHA256 from this module (the EC5 GeoJSON property contract is defined there).
from . import seafloor_ec as ec  # noqa: E402
