#!/usr/bin/env python3
"""Measure how far each survey block lies from each fleet port over water, for the private Pro Grounds map (spec 007).

A straight line crosses land: from a bay port, or around a headland, a block can look closer than any boat can run. This
writes a private JSON file with, for every port, the blocks whose shortest water route is at least
``MIN_EXTRA_NM`` longer than the straight line, and ``null`` for a block with no water route inside ``RADIUS_NM``. A block
that is not listed is as far as the straight line says. ``skippercast.fleet.grounds`` reads the file and stops when the
survey layer has changed since, because a new block would not be in it, or when a port has moved.

Input: a depth grid as GeoTIFF in latitude and longitude, in metres, below zero = water. No route crosses a place without a
usable depth or outside the grid, and a port with such a place nearer than its open water gets no distances. GMRT serves a grid
(catalog id gmrt-synthesis, CC BY 4.0). It is a candidate source, so the output must not be committed or published. Needs numpy
and rasterio (the survey extra).

Usage: python scripts/build_grounds_water.py --region <id> --crfs-source <catalog id> --grid <file.tif> --grid-url <request> --output <private file>
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import heapq
import json
import math
from pathlib import Path
import sys

import numpy as np

from skippercast import http
from skippercast.fleet.config import load_region
from skippercast.fleet.grounds import zones
from skippercast.fleet.grounds.__main__ import _catalog_access_url, write_private

STEP_MIN = 0.25                # the route grid, minutes of arc (about 460 m north to south)
RADIUS_NM = 60.0
MIN_EXTRA_NM = 0.5             # a smaller detour changes no map: a block is about this wide
GRID_ERROR = 1.03              # a route in 16 directions is up to 3 percent longer than the line it follows
USABLE_M = -9000.0, 9000.0     # a value outside these is a missing depth the file does not declare, such as -9999 or infinity
START_NM = 3.0                 # a port further than this from open water has no route here
MOVES = [(i, j) for i in range(-2, 3) for j in range(-2, 3) if math.gcd(i, j) == 1]


def usable(z):
    """Where the depth grid holds a real depth or height. Every other value, also not-a-number, is a missing depth."""
    return (z >= USABLE_M[0]) & (z <= USABLE_M[1])


def passes(wet, i: int, j: int, di: int, dj: int) -> bool:
    """Whether a boat can go from (i, j) by (di, dj) without crossing land between the two cells."""
    if abs(di) == 2 or abs(dj) == 2:
        si, sj = (di > 0) - (di < 0), (dj > 0) - (dj < 0)
        first = (i + si, j) if abs(di) == 2 else (i, j + sj)
        return bool(wet[first] and wet[i + si, j + sj])
    return not (di and dj) or bool(wet[i + di, j] or wet[i, j + dj])


def routes(wet, start: tuple[int, int], cell_nm: tuple[float, float], limit: float) -> dict[tuple[int, int], float]:
    """Nautical miles over water from ``start`` to every water cell within ``limit``. The grid's edge counts as land."""
    best, heap = {start: 0.0}, [(0.0, start)]
    rows, cols = wet.shape
    while heap:
        far, (i, j) = heapq.heappop(heap)
        if far > best[i, j]:
            continue
        for di, dj in MOVES:
            a, b = i + di, j + dj
            if not (0 <= a < rows and 0 <= b < cols and wet[a, b]) or not passes(wet, i, j, di, dj):
                continue
            new = far + math.hypot(di * cell_nm[0], dj * cell_nm[1])
            if new <= limit and new < best.get((a, b), math.inf):
                best[a, b] = new
                heapq.heappush(heap, (new, (a, b)))
    return best


def open_water(wet):
    """The largest connected piece of water: a pond or a delta island below sea level is not a way out."""
    left, largest = wet.copy(), []
    rows, cols = wet.shape
    for i, j in zip(*np.nonzero(wet), strict=True):
        if not left[i, j]:
            continue
        left[i, j] = False
        piece, stack = [], [(int(i), int(j))]
        while stack:
            r, c = stack.pop()
            piece.append((r, c))
            for a, b in ((r + 1, c), (r - 1, c), (r, c + 1), (r, c - 1)):
                if 0 <= a < rows and 0 <= b < cols and left[a, b]:
                    left[a, b] = False
                    stack.append((a, b))
        if len(piece) > len(largest):
            largest = piece
    sea = np.zeros_like(wet)
    if largest:
        sea[tuple(np.array(largest).T)] = True
    return sea


class Sea:
    """Water cells of ``STEP_MIN`` around one port, read from the depth grid."""

    def __init__(self, z, transform, port: tuple[float, float]):
        self.port, step = port, STEP_MIN / 60
        self.cos = math.cos(math.radians(port[0]))
        self.cell_nm = STEP_MIN, STEP_MIN * self.cos
        n = math.ceil((RADIUS_NM + 2) / STEP_MIN)
        m = math.ceil((RADIUS_NM + 2) / STEP_MIN / self.cos)
        self.mid = n, m
        self.pixel = ~transform
        rows = [self._cut(port[1], port[0] + (i - n + d) * step, 1) for i in range(2 * n + 1) for d in (0.5, -0.5)]
        cols = [self._cut(port[1] + (j - m + d) * step, port[0], 0) for j in range(2 * m + 1) for d in (-0.5, 0.5)]
        wet = np.zeros((2 * n + 1, 2 * m + 1), bool)
        self.unknown = ~wet
        for i in range(2 * n + 1):
            if not 0 <= rows[2 * i] < rows[2 * i + 1] <= z.shape[0]:
                continue
            band = z[rows[2 * i]:rows[2 * i + 1]]
            total, missing = (np.concatenate([[0], np.cumsum(x.sum(axis=0))]) for x in (band < 0, ~usable(band)))
            for j in range(2 * m + 1):
                a, b = cols[2 * j], cols[2 * j + 1]
                self.unknown[i, j] = not 0 <= a < b <= z.shape[1] or missing[b] > missing[a]
                wet[i, j] = not self.unknown[i, j] and total[b] - total[a] >= 0.5 * band.shape[0] * (b - a)
        self.wet = open_water(wet)

    def _cut(self, lon: float, lat: float, axis: int) -> int:
        """The depth grid's column (axis 0) or row (axis 1) at a place; it can lie outside the grid."""
        p = self.pixel
        return round(p.a * lon + p.b * lat + p.c if axis == 0 else p.d * lon + p.e * lat + p.f)

    def cell(self, lat: float, lon: float) -> tuple[int, int]:
        return round((lat - self.port[0]) * 60 / STEP_MIN) + self.mid[0], round((lon - self.port[1]) * 60 / STEP_MIN) + self.mid[1]

    def start(self) -> tuple[int, int] | None:
        """The open-water cell nearest to the port; None when it is over ``START_NM`` away or an unknown cell is as near."""
        n, m = self.mid
        (water, cell), (unknown, _) = (
            min(((math.hypot((i - n) * self.cell_nm[0], (j - m) * self.cell_nm[1]), (int(i), int(j)))
                 for i, j in zip(*np.nonzero(cells), strict=True)), default=(math.inf, None)) for cells in (self.wet, self.unknown))
        return cell if water <= START_NM and water < unknown else None


def port_distances(sea: Sea, blocks: list[zones.Block]) -> dict[str, float | None] | None:
    """The blocks a straight line gets wrong, with their water distance; None when the port has no open water near it.

    The water distance is the straight line plus the detour: the route minus the route the same grid gives without land."""
    begin = sea.start()
    if begin is None:
        return None
    best, free = (routes(wet, begin, sea.cell_nm, RADIUS_NM * GRID_ERROR) for wet in (sea.wet, np.ones_like(sea.wet)))
    out: dict[str, float | None] = {}
    for block in sorted(blocks, key=lambda b: b.block):
        straight = zones.distance_nm(block.center, sea.port)
        if straight > RADIUS_NM:
            continue
        i, j = sea.cell(*block.center)
        # The centre itself can be a rock or a beach: the best of the cells inside the 1' block counts.
        cells = [(i + a, j + b) for a in (-1, 0, 1) for b in (-1, 0, 1)]
        detour = min((best[c] - free[c] for c in cells if c in best), default=math.inf)
        if straight + detour > RADIUS_NM:
            out[block.block] = None
        elif detour >= MIN_EXTRA_NM:
            out[block.block] = round(straight + detour, 1)
    return out


def main(argv: list[str] | None = None) -> int:
    import rasterio

    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--region", required=True)
    parser.add_argument("--crfs-source", required=True, help="catalog source id of the survey block grid")
    parser.add_argument("--grid", type=Path, required=True)
    parser.add_argument("--grid-url", required=True, help="the request that gave the grid, kept in the file")
    parser.add_argument("--output", type=Path, required=True, help="private file (0600), outside the repository")
    args = parser.parse_args(argv)
    ports = {p.id: p.point for p in load_region(args.region).ports}
    lats, lons = [p[0] for p in ports.values()], [p[1] for p in ports.values()]
    pad = (RADIUS_NM + 2) / 60
    bbox = min(lons) - 1.4 * pad, min(lats) - pad, max(lons) + 1.4 * pad, max(lats) + pad
    features, layer = zones.fetch_blocks(http.Session().get, _catalog_access_url(args.crfs_source), bbox, page=250)
    blocks, _ = zones.parse_blocks(features)
    with rasterio.open(args.grid) as src:
        if not src.crs or not src.crs.is_geographic:
            raise SystemExit("the grid is not in latitude and longitude")
        z, transform = src.read(1, masked=True).astype("float32").filled(np.nan), src.transform
    print("no usable depth, never crossed:", int((~usable(z)).sum()), "of", z.size, "places")
    found = {}
    for port, point in sorted(ports.items()):
        found[port] = port_distances(Sea(z, transform, point), blocks)
        row = found[port]
        print(port, "no open water near" if row is None else f"longer {sum(v is not None for v in row.values())} no route {sum(v is None for v in row.values())}",
              flush=True)
    head = {"schema_version": 1, "source": args.crfs_source, "layer_last_edit": layer["data_last_edit"], "radius_nm": RADIUS_NM,
            "min_extra_nm": MIN_EXTRA_NM, "points": ports, "made": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
            "grid": {"url": args.grid_url, "sha256": hashlib.sha256(args.grid.read_bytes()).hexdigest(),
                     "credit": "Global Multi-Resolution Topography (GMRT) Synthesis, Ryan et al. 2009, doi:10.1029/2008GC002332, CC BY 4.0"},
            "note": "Shortest water route in nautical miles from the port to the block, only where it is longer than the straight line. "
                    "null: no route within the radius. A port that is null has no open water near it on this grid. Not for navigation."}
    lines = [f"  {json.dumps(k)}: {json.dumps(v)}," for k, v in head.items()]
    rows = [f"    {json.dumps(port)}: {json.dumps(row, separators=(',', ':'))}" for port, row in found.items()]
    write_private(args.output, "{\n" + "\n".join(lines) + '\n  "ports": {\n' + ",\n".join(rows) + "\n  }\n}\n")
    print(args.output, args.output.stat().st_size, "bytes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
