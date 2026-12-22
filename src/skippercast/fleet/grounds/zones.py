"""Pro Grounds zone map (private): where the fleet's catch evidence points, per official 1' block and season.

Spec 007 check 2, first version for ports whose boats carry no position transponder (``track_data``
is ``"none"``): the zone evidence is the public CDFW CRFS catch-per-angler grid for one species group,
set against an expected-effort baseline built from the matched daily counts. Nothing here says where a
fish was caught; every row says which evidence it rests on.

Method, per area (the region config's port ``region``) and season:

1. **Fleet trips.** Matched boat-days (``counts`` + ``match``) from the area's ports whose catch holds
   the species group, each with a one-way reach from its trip type (``TRIP_RANGE_NM``, an assumption, or
   a private table measured at ports with tracked boats, ``parse_ranges``). Unknown trip types are skipped
   and counted.
   Boat identity is only ``likely`` (``match``), so it is used to count different boats and owners and
   for nothing else, and every zone says so (``boat_identity``).
2. **Fleet groups.** Trips are grouped by departure port and reach band, and a band reaches only the blocks
   within its reach of its own port, over water: the straight line plus the detour around land (``parse_water``). A band with fewer than ``min_boats`` boats or ``min_owners`` owners is
   merged into its shorter neighbour at the same port (the merged band keeps the shorter reach) until every
   band passes; a port whose trips fail together is left out, never lent to another port. Each zone's fleet evidence is the union of
   whole bands that reach it, so two zones can only differ by whole passing bands. Bands can still share
   boats or owners, so a shown count could step by one or two from one zone to the next. Such a zone
   shows the smaller zone's evidence instead and says so (``evidence_partial``), until no count gives one
   or two away. ``differencing_violations`` finds these, and checks the blocks once more before they are scored:
   one that still gives a boat or owner away is left out.
3. **Zones.** CRFS 1' blocks (``BlockBox`` = ``<10' block>-<row><col>``) within reach of a band. A
   block is shown only with at least ``min_boats`` boats and ``min_owners`` owners of reaching trips.
   A block wholly inside mapped marine protected areas is left out (``screen_blocks``). Every mapped area
   counts as closed, also one that allows some take, so some legal ground is missing. A block partly
   inside is shown with its protected share and the areas' names.
4. **Score.** Expected effort spreads each band's trips over the blocks it reaches with a distance
   decay from the band's port (``exp(-d / decay_nm)``) times the block's open share: where boats
   would go if distance and protected areas alone decided. Observed effort is the block's CRFS survey sample share among the same blocks.
   ``effort_ratio`` = (observed share + 1/n) / (expected share + 1/n) over the n shown blocks (> 1: more
   fishing than distance predicts; the uniform pseudo-share keeps a block at the reach edge, where the
   expected share is near zero, from reading as a huge ratio);
   ``catch_ratio`` = block catch per angler / the sample-weighted mean of the shown blocks.
5. **Depth limits.** A trip on a day when only one side of the legal depth line was open is evidence for that
   side only, and only when every label it landed is known to be open there or not of the group; any other trip that day is
   evidence only for water north of the limits (``depth``). Bands are made per port and open side, so trips under different limits never mix,
   and a block counts for a band only when some unprotected water in it was open to those trips.
6. **Order.** ``survey_rank`` is the only order the map gives: the share of the season's shown blocks with a
   smaller survey samples x catch per angler (ties count half). It is the one ranking that was tested, as
   written beforehand, on where tracked boats fished from other ports. ``effort_ratio`` did not pass that
   kind of test: it stays as evidence and must not be used to order blocks.

Gaps this version names instead of guessing: no sea state or SST in the baseline; areas closed to
groundfish only (exclusion areas) are not screened; blocks across the national border keep the land or sea side
of the line's last point; CRFS samples are not split by the limits of their own years;
the baseline knows only the area's charter ports, while the CRFS grid holds no charter trips: it comes from
CDFW's surveys of private and rental boats at public launch sites (ds3185 metadata). So the order says where
private boats were sampled and caught fish. Sampling varies by place, and catch pools 2021-2024 (samples span 2004-2024); reach
bands are assumptions unless a measured table is given.
"""
from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
from dataclasses import dataclass, replace
from datetime import date as Date
import json
import math
import re
from typing import TYPE_CHECKING, Any, Callable, Iterable, Mapping, Sequence
from urllib.parse import urlencode

from ... import http
from .match import CONFIDENCE

if TYPE_CHECKING:
    from . import depth

__all__ = ["Area", "Band", "Block", "GROUPS", "TRIP_RANGE_NM", "Trip", "build_zones", "differencing_violations",
           "distance_nm", "fetch_areas", "fetch_blocks", "fleet_bands", "group_fish", "load_trips", "parse_areas",
           "parse_blocks", "parse_ranges", "parse_water", "protected_share", "screen_blocks", "trip_range"]

# Species groups by the publisher's labels. "rcgl" follows CDFW's grid: rockfish (incl. "rockcod",
# bocaccio, bolina), cabezon, greenling and lingcod.
GROUPS = {
    "rcgl": re.compile(r"rock\s*(fish|cod)|bocaccio|bolina|vermilion|chilipepper|treefish|cabezon|greenling"
                       r"|ling\s*cod", re.I),
}
# One-way reach by the publisher's trip type, nautical miles (first pattern wins).
TRIP_RANGE_NM: tuple[tuple[str, float], ...] = (
    (r"1/2|half|twilight|\b[1-6]\s*hour", 8.0),
    (r"3/4|\b[7-9]\s*hour", 15.0),
    (r"full|\b1[0-4]\s*hour", 25.0),
    (r"overnight|extended|\d+(\.\d+)?\s*day|\b(1[5-9]|[2-9]\d)\s*hour", 50.0),
)
MAX_REACH_NM = 200.0
MISSING = -9999
CRFS_FIELDS = ("BlockBox", "CPUA_All", "All_21_24", "Samples", "Catch", "Trip")
AREA_FIELDS = ("NAME", "Type")
SHARE_STEPS = 12               # a block's protected share is sampled on a 12 x 12 grid (about 150 m apart)
EDGE_DEG = 1e-9                # a hole's corner this close to its outer ring touches it (about 0.1 mm)
MIN_AREA_DEG2 = 1e-12          # a ring with less surface than this (about 0.01 m2) is a line or a point
EARTH_NM = 3440.065


@dataclass(frozen=True)
class Trip:
    key: int
    vessel: str
    owner: str
    port: str
    season: str
    reach_nm: float
    anglers: int
    fish: int
    side: str | None = None    # where its catch was open (``depth.SIDES`` or ``depth.OUTSIDE``); None: no limit


@dataclass(frozen=True)
class Band:
    port: str
    reach_nm: float
    trips: tuple[Trip, ...]
    side: str | None = None

    @property
    def boats(self) -> int:
        return len({t.vessel for t in self.trips})

    @property
    def owners(self) -> int:
        return len({t.owner for t in self.trips})


@dataclass(frozen=True)
class Block:
    block: str                 # "561-59"
    ten_minute: str            # "561"
    center: tuple[float, float]  # (lat, lon)
    ring: tuple[tuple[float, float], ...]  # (lon, lat)
    cpua: float                # recent (2021-2024) catch per angler when present, else the whole period
    cpua_period: str
    samples: int
    protected: float = 0.0     # share of the block inside mapped protected areas
    protected_areas: tuple[str, ...] = ()
    sides: tuple[tuple[str, float], ...] = ()  # share of the block open to trips of each ``Trip.side``

    def open_share(self, side: str | None) -> float:
        """The share neither protected nor on the closed side; asking for a side nobody measured raises."""
        return 1 - self.protected if side is None else dict(self.sides)[side]


@dataclass(frozen=True)
class Area:
    """One mapped marine protected area; rings as (lon, lat), outer rings clockwise and holes the other way."""
    name: str
    rings: tuple[tuple[tuple[float, float], ...], ...]


def distance_nm(a: tuple[float, float], b: tuple[float, float]) -> float:
    lat1, lon1, lat2, lon2 = map(math.radians, (*a, *b))
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 2 * EARTH_NM * math.asin(math.sqrt(h))


def trip_range(trip_type: str | None, ranges: Sequence[tuple[str, float]] = TRIP_RANGE_NM) -> float | None:
    for pattern, nm in ranges:
        if trip_type and re.search(pattern, trip_type, re.I):
            return nm
    return None


def parse_ranges(doc: Any) -> tuple[tuple[str, float], ...]:
    """A reach table ``[[trip-type pattern, one-way nautical miles], ...]``; the first pattern that fits wins."""
    try:
        ranges = tuple((str(re.compile(pattern).pattern), float(nm)) for pattern, nm in doc)
    except (TypeError, ValueError, re.error) as error:
        raise ValueError(f"unreadable reach table: {error}") from error
    if not ranges or not all(pattern and 0 < nm <= MAX_REACH_NM for pattern, nm in ranges):
        raise ValueError(f"a reach table needs patterns with a reach over 0 and up to {MAX_REACH_NM:g} nm")
    return ranges


def parse_water(doc: Any, ports: Mapping[str, tuple[float, float]], *, source: str, layer_edit: Any,
                reach_nm: float) -> dict[str, dict[str, float]]:
    """Per port, the water distance of each block that a straight line gets wrong (``scripts/build_grounds_water.py``).

    A block that is not listed is as far as the straight line says. That holds only for the blocks the file was made
    from, inside its radius and for a port it could measure, at the place it measured from, so anything else raises."""
    try:
        if doc["source"] != source or doc["layer_last_edit"] != layer_edit or layer_edit is None:
            raise ValueError("made for another version of the survey layer: run scripts/build_grounds_water.py again")
        if not reach_nm <= doc["radius_nm"]:
            raise ValueError(f"measured to {doc['radius_nm']} nm, but trips reach {reach_nm} nm")
        found = {}
        for port, point in ports.items():
            if doc["ports"].get(port) is None:
                raise ValueError(f"no water distances for port {port!r}")
            if tuple(doc["points"][port]) != tuple(point):
                raise ValueError(f"port {port!r} has moved since: run scripts/build_grounds_water.py again")
            found[port] = {str(block): math.inf if nm is None else float(nm) for block, nm in doc["ports"][port].items()}
            if not all(nm > 0 for nm in found[port].values()):
                raise ValueError(f"a distance of port {port!r} is not above zero")
    except (AttributeError, KeyError, TypeError) as error:
        raise ValueError(f"unreadable water distances: {error!r}") from error
    return found


def group_fish(catches: Iterable[Mapping[str, Any]], group: re.Pattern) -> int:
    return sum(int(c.get("count") or 0) for c in catches if group.search(str(c.get("species") or "")))


def _season(day: str, seasons: Mapping[str, Sequence[int]]) -> str | None:
    month = Date.fromisoformat(day).month
    return next((name for name, months in seasons.items() if month in months), None)


def load_trips(rows: Iterable[Mapping[str, Any]], *, port_of: Callable[[str | None], str | None],
               area_ports: Mapping[str, tuple[float, float]], seasons: Mapping[str, Sequence[int]],
               group: re.Pattern, ranges: Sequence[tuple[str, float]] = TRIP_RANGE_NM,
               rules: depth.Rules | None = None) -> tuple[list[Trip], Counter]:
    """Matched group trips from the area's ports (exact duplicate rows from overlapping windows once).

    With ``rules``, each trip carries the side of the depth line open that day; a day they do not cover is left out."""
    trips, skipped, seen = [], Counter(), set()
    for row in rows:
        ident = json.dumps({k: row.get(k) for k in ("date", "boat", "landing_slug", "trip_type", "anglers",
                                                   "catches")}, sort_keys=True)
        if ident in seen:
            skipped["duplicate"] += 1
            continue
        seen.add(ident)
        port = port_of(row.get("city"))
        if port not in area_ports:
            skipped["other-area"] += 1
            continue
        found = row.get("match") or {}
        fish = group_fish(row.get("catches") or (), group)
        labels = [str(c.get("species") or "") for c in row.get("catches") or () if int(c.get("count") or 0) > 0]
        reach = trip_range(row.get("trip_type"), ranges)
        season = _season(str(row.get("date")), seasons)
        # An unknown owner is never counted as a distinct owner (it could be any of the others): the trip
        # is left out, so the 3-owner floor only ever counts owners that are actually known.
        reason = ("unmatched" if not found.get("matched") else "unknown-owner" if not found.get("operator_id")
                  else "no-group-catch" if fish <= 0
                  else "unknown-trip-type" if reach is None else "no-anglers" if not row.get("anglers")
                  else "no-season" if season is None
                  else "no-depth-rule" if rules and not rules.covers(Date.fromisoformat(str(row["date"]))) else None)
        if reason or port is None or reach is None or season is None:
            skipped[reason or "unreadable"] += 1
            continue
        trips.append(Trip(len(trips), str(found["vessel_id"]), str(found["operator_id"]),
                          port, season, reach, int(row["anglers"]), fish,
                          rules.open_side(Date.fromisoformat(str(row["date"])), area_ports[port], reach, labels) if rules else None))
    return trips, skipped


def fleet_bands(trips: Sequence[Trip], min_boats: int = 3, min_owners: int = 3) -> tuple[list[Band], list[Band]]:
    """Reach bands of each port and open side with >= min_boats boats and >= min_owners owners, and the dropped rest."""
    kept: list[Band] = []
    lost: list[Band] = []
    for port, side in sorted({(t.port, t.side) for t in trips}, key=lambda k: (k[0], k[1] or "")):
        passing, failing = _port_bands(port, side, [t for t in trips if (t.port, t.side) == (port, side)],
                                       min_boats, min_owners)
        kept += passing
        lost += failing
    return kept, lost


def _port_bands(port: str, side: str | None, trips: Sequence[Trip], min_boats: int,
                min_owners: int) -> tuple[list[Band], list[Band]]:
    by_reach: dict[float, list[Trip]] = defaultdict(list)
    for t in trips:
        by_reach[t.reach_nm].append(t)
    bands = [Band(port, r, tuple(ts), side) for r, ts in sorted(by_reach.items())]
    ok = lambda b: b.boats >= min_boats and b.owners >= min_owners  # noqa: E731
    while len(bands) > 1 and not all(ok(b) for b in bands):
        i = next(i for i, b in enumerate(bands) if not ok(b))
        j = i - 1 if i > 0 else i + 1                     # the shorter neighbour, else the next one
        lo, hi = sorted((i, j))
        merged = Band(port, min(bands[lo].reach_nm, bands[hi].reach_nm), bands[lo].trips + bands[hi].trips, side)
        bands[lo:hi + 1] = [merged]
    kept = [b for b in bands if ok(b)]
    return kept, [b for b in bands if not ok(b)]


def parse_blocks(features: Iterable[Mapping[str, Any]]) -> tuple[list[Block], Counter]:
    """CRFS features (WGS84 polygons) as blocks; a missing (-9999) value is unavailable, never zero."""
    blocks, skipped = [], Counter()
    for f in features:
        a, rings = f.get("attributes") or {}, (f.get("geometry") or {}).get("rings") or []
        box = str(a.get("BlockBox") or "")
        m = re.fullmatch(r"(\d+)-(\d{1,3})", box)
        if not m or not rings:
            skipped["unreadable"] += 1
            continue
        recent, whole = a.get("All_21_24"), a.get("CPUA_All")
        cpua, period = ((recent, "2021-2024") if recent not in (None, MISSING)
                        else (whole, "2004-2024") if whole not in (None, MISSING) else (None, None))
        if cpua is None or period is None or not a.get("Samples"):
            skipped["no-catch-value"] += 1
            continue
        ring = tuple((float(x), float(y)) for x, y in rings[0])
        lons, lats = [p[0] for p in ring], [p[1] for p in ring]
        center = ((min(lats) + max(lats)) / 2, (min(lons) + max(lons)) / 2)
        blocks.append(Block(box, m.group(1), center, ring, float(cpua), period, int(a["Samples"])))
    return blocks, skipped


def fetch_blocks(get: Callable[[str], http.Response], layer_url: str,
                 bbox: tuple[float, float, float, float], page: int = 1000) -> tuple[list[dict], dict]:
    """Every CRFS feature in ``bbox`` (lon/lat min, max) as WGS84, paged; the layer's edit stamp."""
    return _fetch(get, layer_url, bbox, CRFS_FIELDS, "CRFS", page)


def fetch_areas(get: Callable[[str], http.Response], layer_url: str,
                bbox: tuple[float, float, float, float], page: int = 1000) -> tuple[list[dict], dict]:
    """Every protected area touching ``bbox`` or a block that sticks out of it (blocks are 1' wide)."""
    pad = 2 / 60
    return _fetch(get, layer_url, (bbox[0] - pad, bbox[1] - pad, bbox[2] + pad, bbox[3] + pad), AREA_FIELDS,
                  "protected-area", page)


def fetch_line(get: Callable[[str], http.Response], layer_url: str, page: int = 1000) -> tuple[list[dict], dict]:
    """Every piece of the depth-line layer, wherever it lies: which pieces a build needs is checked by ``depth``."""
    return _fetch(get, layer_url, (-180.0, -90.0, 180.0, 90.0), ("area_name", "START_Fath"), "depth-line", page)


def _fetch(get: Callable[[str], http.Response], layer_url: str, bbox: tuple[float, float, float, float],
           fields: Sequence[str], label: str, page: int) -> tuple[list[dict], dict]:
    meta = json.loads(get(f"{layer_url}?f=json").body or b"{}")
    names = {f.get("name") for f in meta.get("fields") or ()}
    missing = [n for n in fields if n not in names]
    if missing:
        raise ValueError(f"{label} layer schema changed: missing {missing}")
    features: list[dict] = []
    last: list[dict] = []
    while True:
        query = {"where": "1=1", "geometry": ",".join(f"{v:.4f}" for v in bbox),
                 "geometryType": "esriGeometryEnvelope", "inSR": 4326, "spatialRel": "esriSpatialRelIntersects",
                 "outFields": ",".join(fields), "outSR": 4326, "returnGeometry": "true",
                 "orderByFields": "OBJECTID", "resultOffset": len(features), "resultRecordCount": page, "f": "json"}
        doc = json.loads(get(f"{layer_url}/query?{urlencode(query)}").body or b"{}")
        if "error" in doc or "features" not in doc:
            raise ValueError(f"{label} query failed: {str(doc.get('error'))[:200]}")
        features += doc["features"]
        if not doc.get("exceededTransferLimit"):
            break
        if not doc["features"] or doc["features"] == last:   # more is promised, but this page did not advance
            raise ValueError(f"{label} answer is incomplete: it stopped after {len(features)} features")
        last = doc["features"]
    return features, {"data_last_edit": (meta.get("editingInfo") or {}).get("dataLastEditDate"),
                      "name": meta.get("name")}


def parse_areas(features: Iterable[Mapping[str, Any]]) -> list[Area]:
    """Protected areas from the layer's features. An unreadable or empty answer raises: a closure that was not
    read must stop the build, never pass as open water."""
    areas = []
    for f in features:
        name = str((f.get("attributes") or {}).get("NAME") or "").strip()
        try:
            rings = tuple(tuple((float(x), float(y)) for x, y, *_ in ring)
                          for ring in (f.get("geometry") or {}).get("rings") or [])
        except (TypeError, ValueError):
            rings = ()
        if not name or not _readable(rings):
            raise ValueError("protected-area feature without a name or a readable boundary")
        areas.append(Area(name, rings))
    if not areas:
        raise ValueError("the protected-area layer returned nothing for this area")
    return areas


def _crosses(x: float, y: float, ring: Sequence[tuple[float, float]]) -> bool:
    hit = False
    for (x1, y1), (x2, y2) in zip(ring, (*ring[1:], ring[0]), strict=True):
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
            hit = not hit
    return hit


def _signed_area(ring: Sequence[tuple[float, float]]) -> float:
    """Square degrees, positive when clockwise; measured from the first corner so a small ring keeps its digits."""
    x0, y0 = ring[0]
    return sum((x2 - x0) * (y1 - y0) - (x1 - x0) * (y2 - y0) for (x1, y1), (x2, y2) in zip(ring, ring[1:])) / 2


def _clockwise(ring: Sequence[tuple[float, float]]) -> bool:
    return _signed_area(ring) > 0


def _on_edge(x: float, y: float, ring: Sequence[tuple[float, float]]) -> bool:
    for (x1, y1), (x2, y2) in zip(ring, ring[1:]):
        dx, dy = x2 - x1, y2 - y1
        t = max(0.0, min(1.0, ((x - x1) * dx + (y - y1) * dy) / ((dx * dx + dy * dy) or 1.0)))
        if math.hypot(x - x1 - t * dx, y - y1 - t * dy) <= EDGE_DEG:
            return True
    return False


def _inner_point(ring: Sequence[tuple[float, float]]) -> tuple[float, float]:
    """A point inside the ring: the middle of its widest stretch, halfway between two corner latitudes."""
    lats = sorted({y for _, y in ring})
    low, high = max(zip(lats, lats[1:]), key=lambda pair: pair[1] - pair[0])
    y = (low + high) / 2
    cuts = sorted((x2 - x1) * (y - y1) / (y2 - y1) + x1
                  for (x1, y1), (x2, y2) in zip(ring, ring[1:]) if (y1 > y) != (y2 > y))
    west, east = max(zip(cuts[::2], cuts[1::2]), key=lambda pair: pair[1] - pair[0])
    return (west + east) / 2, y


def _readable(rings: Sequence[Sequence[tuple[float, float]]]) -> bool:
    """Whether the rings draw closed water: finite closed rings with a surface, and every hole inside an outer ring.

    A ring drawn the wrong way round reads as a hole, that is as open water. So each hole must lie in one outer ring
    and must open water that is closed without it."""
    for ring in rings:
        if (len(ring) < 4 or ring[0] != ring[-1] or not all(abs(x) <= 180 and abs(y) <= 90 for x, y in ring)
                or abs(_signed_area(ring)) < MIN_AREA_DEG2):
            return False
    outers = [r for r in rings if _clockwise(r)]
    holes = [r for r in rings if not _clockwise(r)]
    for hole in holes:
        if not any(all(_crosses(*p, outer) or _on_edge(*p, outer) for p in hole) for outer in outers):
            return False
        point = _inner_point(hole)
        if sum(_crosses(*point, r) for r in outers) <= sum(_crosses(*point, r) for r in holes if r is not hole):
            return False
    return bool(outers)


def _box(block: Block) -> tuple[float, float, float, float]:
    lons, lats = [p[0] for p in block.ring], [p[1] for p in block.ring]
    return min(lons), min(lats), max(lons), max(lats)


def _points(block: Block) -> list[tuple[float, float]]:
    west, south, east, north = _box(block)
    steps = [(i + 0.5) / SHARE_STEPS for i in range(SHARE_STEPS)]
    points = [(west + i * (east - west), south + j * (north - south)) for i in steps for j in steps]
    return [p for p in points if _crosses(*p, block.ring)] or [(block.center[1], block.center[0])]


def _holders(block: Block, areas: Iterable[Area]) -> Callable[[float, float], set[str]] | None:
    """The names of the areas that hold a point of the block, or None when no area comes near it. A point is inside
    when more outer rings than holes hold it, so an outer ring drawn inside another one never reads as a hole."""
    west, south, east, north = _box(block)
    near = []
    for area in areas:
        rings = [r for r in area.rings if min(p[0] for p in r) <= east and max(p[0] for p in r) >= west
                 and min(p[1] for p in r) <= north and max(p[1] for p in r) >= south]
        if rings:
            near.append((area.name, [(ring, 1 if _clockwise(ring) else -1) for ring in rings]))
    if not near:
        return None
    return lambda x, y: {name for name, rings in near if sum(sign for ring, sign in rings if _crosses(x, y, ring)) > 0}


def protected_share(block: Block, areas: Iterable[Area]) -> tuple[float, tuple[str, ...]]:
    """The share of the block inside any area, and those areas' names."""
    holders = _holders(block, areas)
    if holders is None:
        return 0.0, ()
    found = [holders(x, y) for x, y in _points(block)]
    return sum(map(bool, found)) / len(found), tuple(sorted(set().union(*found)))


def side_shares(block: Block, areas: Iterable[Area], line: depth.Line) -> tuple[tuple[str, float], ...]:
    """The share of the block open under each one-sided limit: outside every area and on that side of the line.
    North of the limits' own latitude both sides are open; ``OUTSIDE`` is the share there."""
    from .depth import OUTSIDE

    holders, box = _holders(block, areas), _box(block)
    split = line.near(*box) or box[1] < line.south_of < box[3]
    points = _points(block) if holders or split else [(block.center[1], block.center[0])]
    free = [p for p in points if not (holders and holders(*p))]
    shore = [y >= line.south_of or line.shoreward(x, y) for x, y in free]
    sea = [y >= line.south_of or not line.shoreward(x, y) for x, y in free]
    north = sum(y >= line.south_of for _, y in free)
    return ("shoreward", sum(shore) / len(points)), ("seaward", sum(sea) / len(points)), (OUTSIDE, north / len(points))


def screen_blocks(blocks: Iterable[Block], areas: Sequence[Area]) -> tuple[list[Block], int]:
    """Blocks with some water outside every area, each with its protected share; the count left out."""
    kept, closed = [], 0
    for block in blocks:
        share, names = protected_share(block, areas)
        if share >= 1.0:
            closed += 1
        else:
            kept.append(replace(block, protected=share, protected_areas=names))
    return kept, closed


def _strength(trips: int, samples: int) -> str:
    return "strong" if trips >= 100 and samples >= 30 else "fair" if trips >= 20 and samples >= 10 else "thin"


def build_zones(blocks: Sequence[Block], bands: Sequence[Band], ports: Mapping[str, tuple[float, float]], *,
                season: str, group: str, min_boats: int = 3, min_owners: int = 3,
                decay_nm: float = 10.0,
                water: Mapping[str, Mapping[str, float]] | None = None) -> tuple[list[dict], Counter]:
    """Zone rows for one season: shown blocks with fleet, survey and score evidence; counts of the rest.

    ``water`` (``parse_water``) gives the distance of the blocks that lie behind land; without it lines are straight."""
    counts: Counter = Counter()
    line = {(b.block, port): distance_nm(b.center, ports[port]) for b in blocks for port in {x.port for x in bands}}
    away = {(block, port): water[port].get(block, nm) if water else nm for (block, port), nm in line.items()}
    near = {b.block: [band for band in bands if away[b.block, band.port] <= band.reach_nm] for b in blocks}
    reach = {b.block: [band for band in near[b.block] if b.open_share(band.side) > 0] for b in blocks}

    partial = _hold_back_small_steps(reach, min_boats, min_owners)

    def weight(b: Block, band: Band) -> float:
        return math.exp(-away[b.block, band.port] / decay_nm) * b.open_share(band.side)

    band_total = {id(band): sum(weight(b, band) for b in blocks if band in reach[b.block]) for band in bands}
    candidates = []
    for b in blocks:
        reaching = reach[b.block]
        if not reaching:
            counts["closed-by-depth-limit" if near[b.block] else "too-far-over-water"
                   if any(line[b.block, band.port] <= band.reach_nm for band in bands) else "out-of-fleet-reach"] += 1
            continue
        trips = {t.key: t for band in reaching for t in band.trips}
        boats, owners = len({t.vessel for t in trips.values()}), len({t.owner for t in trips.values()})
        if boats < min_boats or owners < min_owners:
            counts["suppressed-few-boats-or-owners"] += 1
            continue
        expected = sum(len(band.trips) * weight(b, band) / band_total[id(band)] for band in reaching)
        candidates.append((b, trips, boats, owners, expected))
    # The last privacy check comes before any score, so that shares and ranks are of the blocks really shown.
    leaks = {large for _, large in differencing_violations(
        [{"zone": c[0].block, "_trip_keys": c[1]} for c in candidates],
        {key: t for c in candidates for key, t in c[1].items()}, min_boats, min_owners)}
    held = {frozenset(c[1]) for c in candidates if c[0].block in leaks}
    counts["differencing-suppressed"] = sum(frozenset(c[1]) in held for c in candidates)
    candidates = [c for c in candidates if frozenset(c[1]) not in held]
    sample_total = sum(b.samples for b, *_ in candidates) or 1
    expected_total = sum(e for *_, e in candidates) or 1.0
    mean_cpua = sum(b.cpua * b.samples for b, *_ in candidates) / sample_total
    values = sorted(b.cpua * b.samples for b, *_ in candidates)
    zones = []
    prior = 1.0 / len(candidates) if candidates else 0.0   # uniform pseudo-share: bounds the ratio at the reach edge
    for b, trips, boats, owners, expected in candidates:
        anglers = sum(t.anglers for t in trips.values())
        observed_share, expected_share = b.samples / sample_total, expected / expected_total
        value = b.cpua * b.samples
        rank = (bisect_left(values, value) + bisect_right(values, value)) / 2 / len(values)
        zones.append({
            "zone": b.block, "ten_minute_block": b.ten_minute, "species_group": group, "season": season,
            "track_data": "none",
            "fleet": {"trips": len(trips), "boats": boats, "owners": owners, "boat_identity": CONFIDENCE,
                      "fish_per_angler": round(sum(t.fish for t in trips.values()) / anglers, 2),
                      "ports": sorted({t.port for t in trips.values()}),
                      "reach_nm": max(band.reach_nm for band in reach[b.block]),
                      "basis": "trips whose trip-type reach covers the block (modelled, not observed)",
                      "evidence_partial": b.block in partial},
            "survey": {"source": "CDFW CRFS", "anglers": "private and rental boats", "samples_all_periods": b.samples, "catch_per_angler": b.cpua,
                       "period": b.cpua_period},
            "protected": {"share": round(b.protected, 3), "areas": list(b.protected_areas)},
            "open_when_fished": {side or "all depths": round(b.open_share(side), 3)
                                 for side in sorted({band.side for band in reach[b.block]}, key=str)},
            "score": {"survey_rank": round(rank, 3),
                      "effort_ratio": round((observed_share + prior) / (expected_share + prior), 3),
                      "catch_ratio": round(b.cpua / mean_cpua, 3) if mean_cpua else None,
                      "observed_share": round(observed_share, 5), "expected_share": round(expected_share, 5),
                      "distance_nm": round(min(away[b.block, band.port] for band in reach[b.block]), 1)},
            "strength": _strength(len(trips), b.samples),
            "_trip_keys": sorted(trips),
        })
        counts["shown"] += 1
        counts["evidence-partial"] += b.block in partial
    return zones, counts


def _hold_back_small_steps(reach: dict[str, list[Band]], min_boats: int, min_owners: int) -> set[str]:
    """Give blocks the bands of a smaller shown block until no two or three shown counts give away 1..min-1 boats
    or owners. Changes ``reach``; returns the blocks that now show less than reaches them. Every swap takes trips
    away, so this ends."""
    trips = {t.key: t for bands in reach.values() for band in bands for t in band.trips}
    partial: set[str] = set()
    while True:
        alike: dict[tuple[int, ...], list[str]] = defaultdict(list)
        for block, bands in reach.items():
            alike[tuple(id(band) for band in bands)].append(block)
        rows = []
        for blocks in alike.values():
            keys = [t.key for band in reach[blocks[0]] for t in band.trips]
            if (len({trips[k].vessel for k in keys}) >= min_boats and len({trips[k].owner for k in keys}) >= min_owners):
                rows.append({"zone": blocks[0], "_trip_keys": keys})
        rows.sort(key=lambda row: len(row["_trip_keys"]))      # the largest smaller set is found last, and is used
        swaps = {large: reach[small] for small, large in differencing_violations(rows, trips, min_boats, min_owners)}
        if not swaps:
            return partial
        for blocks in alike.values():
            if blocks[0] in swaps:
                reach.update(dict.fromkeys(blocks, swaps[blocks[0]]))
                partial.update(blocks)


def differencing_violations(zones: Sequence[Mapping[str, Any]], trips: Mapping[int, Trip],
                            min_boats: int = 3, min_owners: int = 3) -> list[tuple[str, str]]:
    """(smaller, larger) zones whose shown counts together give away a group of 1..min-1 boats or owners.

    Two zones, one holding all trips of the other: the added trips must come from enough boats and owners, and the
    counts may rise by none or by enough. Three zones, one holding exactly the trips of the two others: those two may
    share none or enough, because their counts minus the joint count give the shared number."""
    sets: dict[frozenset, str] = {}
    for z in zones:
        sets.setdefault(frozenset(z["_trip_keys"]), z["zone"])
    who = {keys: ({trips[k].vessel for k in keys}, {trips[k].owner for k in keys}) for keys in sets}
    least = (min_boats, min_owners)
    bad = []
    items = list(sets.items())
    for a, za in items:
        for b, zb in items:
            if a < b:
                rest = [trips[k] for k in b - a]
                added = ({t.vessel for t in rest}, {t.owner for t in rest})
                if (any(len(x) < n for x, n in zip(added, least, strict=True))
                        or any(0 < len(y - x) < n for x, y, n in zip(who[a], who[b], least, strict=True))):
                    bad.append((za, zb))
            elif len(a) >= len(b) and not b < a and a != b and a | b in sets:
                if any(0 < len(x & y) < n for x, y, n in zip(who[a], who[b], least, strict=True)):
                    bad.append((za, sets[a | b]))
    return bad
