"""Depth limits by date for the private Pro Grounds map (spec 007, FR-005).

Some seasons open only one side of a published depth line to boats. A trip on such a day is evidence only for
water on the open side, so ``zones`` keeps trips under different limits in different groups.

- The rules are a reviewed file (``zones --depth-rules``): the days it covers, the limits inside them, and the
  line they use. A trip on a day the file does not cover is left out, never read as "no limit".
- A limit names the species that may be taken on its open side; the group's other species are closed on both sides.
  A trip is evidence for that side only when each label it landed is a named species or on the rules' list of fish
  outside the group. Any other label (a closed species, "Rockfish" without the kind, a short or local name such as
  "Copper" or "Red Snapper") leaves only the water without limits (``OUTSIDE``): the group's own pattern misses such names.
- The line is the published legal line, a chain of waypoints. It is not the depth under a boat.
- **Shoreward** is the land side of the coastal line, or inside a closed line around an island or bank. The
  land lies east of the coastal line; ``Line.check_ports`` stops a build where that is not so.

A line that is incomplete stops the build: a missing piece would read as open water.
"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from datetime import date as Date
import math
from typing import Any, Iterable, Mapping, Sequence

from .zones import _crosses

__all__ = ["LINE_FIELDS", "Limit", "Line", "OUTSIDE", "Rules", "SIDES", "parse_line", "parse_rules"]

SIDES = ("shoreward", "seaward")
OUTSIDE = "north-of-limits"    # open to the whole group whatever the day's limit south of ``south_of``
LINE_FIELDS = ("area_name", "START_Fath")
JOIN_DEG = 1e-6                # line pieces whose ends are this close are one line (about 0.1 m)
END_DEG = 0.01                 # how far the line's ends may lie from the latitudes the rules give
END_PAD_DEG = 0.1              # beyond its ends the line is carried on north and south before turning inland
INLAND_DEG = 10.0

Point = tuple[float, float]    # (lon, lat)


@dataclass(frozen=True)
class Limit:
    first: Date
    last: Date
    open_side: str
    species: frozenset[str] | None  # the catch labels open on that side; None: the whole group


@dataclass(frozen=True)
class Rules:
    first: Date
    last: Date
    source: str                # catalog source id of the line layer
    fathoms: int
    south_of: float            # the limits hold south of this latitude
    names: tuple[str, ...]     # every line piece the layer must hold
    ends: tuple[float, float]  # the latitudes where the coastal line begins and ends
    limits: tuple[Limit, ...]
    others: frozenset[str]     # catch labels that are surely not of the group

    def covers(self, day: Date) -> bool:
        return self.first <= day <= self.last

    def open_side(self, day: Date, port: tuple[float, float], reach_nm: float, labels: Iterable[str]) -> str | None:
        """Where the catch could all be taken that day: one side, or ``OUTSIDE``. None when no limit holds in water a trip
        from ``port`` (lat, lon) can reach. ``labels``: every label with fish, also those the group's pattern does not know."""
        if port[0] - (reach_nm + 1) / 60 >= self.south_of:      # a block may stick out 1' beyond the reach
            return None
        limit = next((x for x in self.limits if x.first <= day <= x.last), None)
        if limit is None:
            return None
        return limit.open_side if limit.species is None or {_label(x) for x in labels} <= limit.species | self.others else OUTSIDE


@dataclass(frozen=True)
class Line:
    south_of: float
    rings: tuple[tuple[Point, ...], ...]

    def shoreward(self, lon: float, lat: float) -> bool:
        return any(_crosses(lon, lat, ring) for ring in self.rings)

    def near(self, west: float, south: float, east: float, north: float) -> bool:
        """Whether a piece of the line may cross the box; if not, the whole box lies on one side."""
        return any(min(x1, x2) <= east and max(x1, x2) >= west and min(y1, y2) <= north and max(y1, y2) >= south
                   for ring in self.rings for (x1, y1), (x2, y2) in zip(ring, ring[1:]))

    def check_ports(self, ports: Mapping[str, tuple[float, float]]) -> None:
        wrong = sorted(p for p, (lat, lon) in ports.items() if lat < self.south_of and not self.shoreward(lon, lat))
        if wrong:
            raise ValueError(f"the depth line puts these ports on its sea side: {wrong}")


def _label(text: str) -> str:
    return " ".join(text.casefold().split())


def _labels(value: Any) -> frozenset[str]:
    if not isinstance(value, list) or not value or not all(isinstance(x, str) and x.strip() for x in value):
        raise ValueError(f"expected a list of catch labels, not {value!r}")
    return frozenset(map(_label, value))


def parse_rules(doc: Any, group: str) -> Rules:
    """The reviewed rules for one species group; anything missing, out of order or overlapping raises."""
    try:
        if doc["species_group"] != group:
            raise ValueError(f"written for species group {doc['species_group']!r}, not {group!r}")
        line = doc["line"]
        limits = tuple(sorted((Limit(Date.fromisoformat(x["from"]), Date.fromisoformat(x["to"]), x["open_side"],
                                      None if x["open_species"] == "all" else _labels(x["open_species"]))
                               for x in doc["limits"]), key=lambda x: x.first))
        rules = Rules(Date.fromisoformat(doc["reviewed"]["from"]), Date.fromisoformat(doc["reviewed"]["to"]),
                      str(line["source"]), int(line["fathoms"]), float(line["south_of"]),
                      tuple(str(n) for n in line["names"]), (float(line["ends"][0]), float(line["ends"][1])), limits,
                      _labels(doc["not_in_group"]))
    except (LookupError, TypeError, ValueError) as error:
        raise ValueError(f"unreadable depth rules: {error}") from error
    days = [rules.first, *(d for x in limits for d in (x.first, x.last)), rules.last]
    if (days != sorted(days) or any(a.last >= b.first for a, b in zip(limits, limits[1:]))
            or any(x.open_side not in SIDES for x in limits) or not rules.names
            or not 90 >= rules.ends[0] >= rules.south_of > rules.ends[1] >= -90):
        raise ValueError("unreadable depth rules: limits must be in order inside the reviewed days, each with one open side, on a line that covers their water")
    return rules


def _touch(a: Point, b: Point) -> bool:
    return math.hypot(a[0] - b[0], a[1] - b[1]) <= JOIN_DEG


def _join(pieces: Sequence[Sequence[Point]]) -> list[list[Point]]:
    """Pieces that share an end become one line; a line whose own ends meet is closed."""
    todo, done = [list(p) for p in pieces], []
    while todo:
        line = todo.pop(0)
        grown = True
        while grown and not _touch(line[0], line[-1]):
            grown = False
            for i, other in enumerate(todo):
                if _touch(other[0], other[-1]):
                    continue
                for a, b in ((line, other), (line, other[::-1]), (other, line), (other[::-1], line)):
                    if _touch(a[-1], b[0]):
                        line, grown = a + b[1:], True
                        break
                if grown:
                    todo.pop(i)
                    break
        done.append(line)
    return done


def parse_line(features: Iterable[Mapping[str, Any]], rules: Rules, lowest: float) -> Line:
    """The rules' line from the layer's features; an incomplete line raises. South of the line's end, down to the
    ``lowest`` block, the land side goes on straight south."""
    pieces: dict[str, list[list[Point]]] = defaultdict(list)
    for f in features:
        a = f.get("attributes") or {}
        if a.get("START_Fath") != rules.fathoms or a.get("area_name") not in rules.names:
            continue
        paths = (f.get("geometry") or {}).get("paths") or []
        try:
            read = [[(float(x), float(y)) for x, y, *_ in path] for path in paths]
        except (TypeError, ValueError):
            read = []
        if not read or not all(len(p) > 1 and all(abs(x) <= 180 and abs(y) <= 90 for x, y in p) for p in read):
            raise ValueError(f"unreadable depth line: {a.get('area_name')}")
        pieces[a["area_name"]] += read
    missing = [n for n in rules.names if n not in pieces]
    if missing:
        raise ValueError(f"the depth line is incomplete: the layer no longer has {missing}")
    lines = [line for name in rules.names for line in _join(pieces[name])]
    rings = [line for line in lines if _touch(line[0], line[-1])]
    coast = [line if line[0][1] >= line[-1][1] else line[::-1] for line in lines if not _touch(line[0], line[-1])]
    if len(coast) != 1:
        raise ValueError(f"the depth line is incomplete: {len(coast)} open lines, expected one along the coast")
    (north_x, north), (south_x, south) = coast[0][0], coast[0][-1]
    if abs(north - rules.ends[0]) > END_DEG or abs(south - rules.ends[1]) > END_DEG:
        raise ValueError(f"the depth line is incomplete: it runs from {north:.2f} to {south:.2f} only")
    inland = max(x for x, _ in coast[0]) + INLAND_DEG
    top, bottom = north + END_PAD_DEG, min(south, lowest) - END_PAD_DEG
    land = [*coast[0], (south_x, bottom), (inland, bottom), (inland, top), (north_x, top), coast[0][0]]
    return Line(rules.south_of, tuple(tuple(r) for r in (land, *rings)))
