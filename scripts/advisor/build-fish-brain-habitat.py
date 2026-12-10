#!/usr/bin/env python3
"""Fish Brain FB06 (specs 014 FB06, AGE-2296): the dated habitat index behind the private spot evaluator.

Reads held inputs once and writes catalog/advisor/fish-brain-habitat.json (summaries only: no rasters, images or new
coordinates). Every record names its source, data age and footprint; outside a footprint it reads "not measured here"
and carries no value. Early, unproven; not a fishing mark, a catch figure or a navigation product.

    python scripts/advisor/build-fish-brain-habitat.py --coned-dir <held CoNED central 1 m tiles> [--check]

Layers, per place in catalog/advisor/fish-brain-spots.json:
- foreshore_slope (shore stretches): USGS CoNED central California topobathy DEM (NOAA OCM 8657, NAVD88). Transects
  every 20 m along the stretch, along its seaward normal; the slope runs from the last +2 m sample landward of the
  ESI shoreline vertex to the first 0 m sample seaward of it. Covered only when at least 80% of transects are valid.
  Offshore substrate never fills the foreshore; sand stays the NOAA ESI 2006 class.
- depth_band (sea cells): CoNED depth below NAVD88 inside the cell circle.
- structure (sea cells): "possible rocky structure" only when the whole circle lies inside one of the two privately
  reviewed CoNED sample windows, after the 30 m near-land edge mask and the 6-91 m depth band; everywhere else
  "not measured here". No rugosity class is computed outside the windows.
- substrate_cdfw (D0134, CDFW predicted nearshore substrate, BIOS ds3091) and substrate_usgs (D0123, USGS Morro
  CMECS substrate): not held / not qualified on this build, so they read "not measured here" and are never filled.
"""
from __future__ import annotations

import argparse
import glob
import hashlib
import json
import math
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = 'catalog/advisor/fish-brain-habitat.json'
SPOTS = 'catalog/advisor/fish-brain-spots.json'
SHORE_HABITAT = 'catalog/shore-habitat/morro-bay.geojson'
PUBLIC_SHORE = 'catalog/advisor/fish-brain-shore-public.geojson'
VERSION = 'fb06-habitat-v1'
REGION = 'morro-bay'

STRETCH_M = 400          # must match scripts/advisor/build-fish-brain-spots.mjs (checked against its lengths)
STATION_M = 20           # transect spacing along a stretch
TRANSECT_M = 150         # transect half-length either side of the ESI shoreline vertex
HI_M, LO_M = 2.0, 0.0    # foreshore band, metres NAVD88
MIN_RUN_M, MAX_RUN_M = 2.0, 200.0
COVERED_SHARE = 0.8      # share of transects / circle cells that must be valid for "covered"
WINDOW_HALF_M = 1600     # reviewed sample windows are 3.2 km squares
BAND_M = (6.0, 91.0)     # 20-300 ft
EDGE_PX = 30             # near-land edge mask, 1 m pixels
ROUGH_M = 0.35           # local relief (9 m window std) above which a pixel is rough
ROUGH_PATCH_M2 = 200
ROUGH_SHARE = 0.10       # rough share of the measured band for "possible rocky structure"
MEASURED_SHARE = 0.5     # measured band share of the circle needed to say anything about structure
GRADE_STEEP, GRADE_GENTLE = 0.1, 1 / 30

CONED = {
    'source_id': 'usgs-coned-ca-8657',
    'title': 'USGS CoNED Central California topobathymetric DEM (1 m), NOAA OCM Digital Coast 8657',
    'doi': 'https://doi.org/10.5066/F76H4GCW',
    'datum': 'NAVD88 (not chart datum)',
    'compiled': '2017',
    'surveys': '1929-2017',
    'caveat': 'A 2017 compilation of past surveys, interpolated and blended; beaches change with seasons and storms. '
              'Not for navigation.',
}
# The two CoNED sample windows reviewed on 2026-12-07 (private review; only this summary ships). Public headland
# reference points for 3.2 km review squares, not fishing marks.
WINDOWS = [
    {'id': 'point-buchon', 'name': 'Point Buchon', 'centre': (-120.915, 35.248), 'reviewed': '2026-12-07'},
    {'id': 'piedras-blancas', 'name': 'Piedras Blancas', 'centre': (-121.292, 35.657), 'reviewed': '2026-12-07'},
]
D0134 = {'source_id': 'D0134', 'title': 'CDFW Predicted Nearshore Benthic Substrates of California (BIOS ds3091)',
         'url': 'https://filelib.wildlife.ca.gov/Public/BDB/GIS/BIOS/metadata/ds3091.html', 'held': False,
         'why': 'layer not held on this build (no new downloads)'}
D0123 = {'source_id': 'D0123', 'title': 'USGS benthic habitat offshore of Morro Bay, ver. 1.1 (CMECS substrate)',
         'url': 'https://doi.org/10.5066/P9HEZNRO', 'held': False,
         'why': 'substrate class not qualified: 0 verified class tables for these blocks in the DS781 audit'}

NOT_MEASURED = 'not measured here'


# ---------------------------------------------------------------------------------------------------------------
# Geometry shared with build-fish-brain-spots.mjs (same cuts, same local metres)

def metres(a, b):
    return math.hypot((b[0] - a[0]) * 111_320 * math.cos(math.radians((a[1] + b[1]) / 2)), (b[1] - a[1]) * 110_540)


def offset(p, bearing, m):
    lon, lat = p
    return (lon + m * math.sin(math.radians(bearing)) / (111_320 * math.cos(math.radians(lat))),
            lat + m * math.cos(math.radians(bearing)) / 110_540)


def canonical(line):
    a, z = line[0], line[-1]
    return list(reversed(line)) if z[1] > a[1] or (z[1] == a[1] and z[0] < a[0]) else line


def _ends_key(x):
    return (-x[0][1], x[0][0], -x[-1][1], x[-1][0])


def stretches(line):
    """Cut a line at vertices into pieces of about STRETCH_M (as the spots builder does)."""
    cum = [0.0]
    for i in range(1, len(line)):
        cum.append(cum[-1] + metres(line[i - 1], line[i]))
    total = cum[-1]
    k = max(1, round_half_up(total / STRETCH_M))
    cuts = [0]
    for j in range(1, k):
        want = total * j / k
        best = cuts[-1] + 1
        for i in range(best, len(line) - 1):
            if abs(cum[i] - want) < abs(cum[best] - want):
                best = i
        if best < len(line) - 1 and best > cuts[-1]:
            cuts.append(best)
    cuts.append(len(line) - 1)
    return [{'points': line[cuts[i]:end + 1], 'length': cum[end] - cum[cuts[i]]} for i, end in enumerate(cuts[1:])]


def round_half_up(x):
    """JavaScript Math.round."""
    return math.floor(x + 0.5)


def shore_geometry(habitat):
    """{stretch id: points} in the spots builder's order and ids."""
    out = {}
    for f in habitat['features']:
        p, g = f['properties'], f['geometry']
        parts = [g['coordinates']] if g['type'] == 'LineString' else g['coordinates']
        lines = sorted((canonical([tuple(v[:2]) for v in l]) for l in parts if len(l) >= 2), key=_ends_key)
        n = 0
        for line in lines:
            for s in stretches(line):
                n += 1
                out[f"{p['id']}-{n}"] = s
    return out


def stretch_geometry(geometry, s):
    """The points and length of one spots record: a stretch, or (wave 2 i2) a piece of a stretch too curved for one
    facing, which names that stretch and its vertex span (piece_of). None when neither is found."""
    if not s.get('piece_of'):
        return geometry.get(s['id'])
    parent = geometry.get(s['piece_of']['id'])
    if parent is None:
        return None
    i, j = s['piece_of']['vertices']
    pts = parent['points'][i:j + 1]
    return {'points': pts, 'length': sum(metres(pts[k - 1], pts[k]) for k in range(1, len(pts)))}


def stations(points, step=STATION_M):
    """Points every `step` m along a polyline (both ends included when the spacing allows)."""
    cum = [0.0]
    for i in range(1, len(points)):
        cum.append(cum[-1] + metres(points[i - 1], points[i]))
    total, out, i = cum[-1], [], 1
    n = max(1, int(total // step))
    for k in range(n + 1):
        want = total * k / n if n else 0.0
        while i < len(points) - 1 and cum[i] < want:
            i += 1
        seg = cum[i] - cum[i - 1]
        t = 0.0 if seg == 0 else min(1.0, max(0.0, (want - cum[i - 1]) / seg))
        out.append((points[i - 1][0] + t * (points[i][0] - points[i - 1][0]),
                    points[i - 1][1] + t * (points[i][1] - points[i - 1][1])))
    return out


# ---------------------------------------------------------------------------------------------------------------
# Footprint logic (numpy only; tests/gis/test_fish_brain_habitat_build.py drives it with synthetic arrays)

def foreshore_slope(profile, centre, step_m=1.0, hi=HI_M, lo=LO_M):
    """tan(beta) of the foreshore from one landward-to-seaward elevation profile, or None.

    `centre` is the index of the shoreline vertex. Walk landward from it to the first sample at or above `hi` and
    seaward to the first at or below `lo`; any gap (NaN) between them, or a run outside MIN_RUN_M..MAX_RUN_M,
    makes the transect invalid. Sea stacks or reefs further out never move the result.
    """
    import numpy as np
    p = np.asarray(profile, dtype='float64')
    if not 0 <= centre < p.size or np.isnan(p[centre]):
        return None
    i2 = next((i for i in range(centre, -1, -1) if not np.isnan(p[i]) and p[i] >= hi), None)
    i0 = next((i for i in range(centre, p.size) if not np.isnan(p[i]) and p[i] <= lo), None)
    if i2 is None or i0 is None or i0 <= i2 or np.isnan(p[i2:i0 + 1]).any():
        return None
    x2 = i2 + ((p[i2] - hi) / (p[i2] - p[i2 + 1]) if p[i2] > hi and p[i2 + 1] < p[i2] else 0.0)
    x0 = i0 - ((lo - p[i0]) / (p[i0 - 1] - p[i0]) if p[i0] < lo and p[i0 - 1] > p[i0] else 0.0)
    run = (x0 - x2) * step_m
    if not MIN_RUN_M <= run <= MAX_RUN_M:
        return None
    return (hi - lo) / run


def slope_record(slopes, n_transects):
    """One foreshore_slope record from the per-transect slopes (None = invalid transect)."""
    import numpy as np
    valid = [s for s in slopes if s is not None]
    share = len(valid) / n_transects if n_transects else 0.0
    rec = {'layer': 'foreshore_slope', 'source_id': CONED['source_id'], 'data_age': f"compiled {CONED['compiled']}",
           'covered_share': round(share, 2), 'transects': n_transects}
    if share >= COVERED_SHARE:
        q25, q50, q75 = (float(np.percentile(valid, q)) for q in (25, 50, 75))
        rec.update(footprint='covered', value={'tan_beta_p50': round(q50, 3), 'tan_beta_p25_p75': [round(q25, 3), round(q75, 3)],
                                               'grade': slope_grade(q50)},
                   text=f"Measured here: foreshore about 1 in {round_half_up(1 / q50)} ({slope_grade(q50)}), "
                        f"0 to +2 m NAVD88, median of {len(valid)} transects; CoNED, compiled {CONED['compiled']}")
    else:
        rec.update(footprint='partial' if valid else 'not-measured', value=None,
                   text=f"{NOT_MEASURED[0].upper()}{NOT_MEASURED[1:]}: foreshore slope "
                        f"({len(valid)} of {n_transects} transects valid; CoNED, compiled {CONED['compiled']})")
    return rec


def slope_grade(tan_beta):
    """A plain word for the measured slope: steep at 1 in 10 or steeper, gentle flatter than 1 in 30."""
    return 'steep' if tan_beta >= GRADE_STEEP else 'gentle' if tan_beta < GRADE_GENTLE else 'moderate'


def circle_mask(shape, radius_px):
    import numpy as np
    yy, xx = np.mgrid[0:shape[0], 0:shape[1]]
    cy, cx = (shape[0] - 1) / 2, (shape[1] - 1) / 2
    return (yy - cy) ** 2 + (xx - cx) ** 2 <= radius_px ** 2


def depth_record(z, radius_px):
    """depth_band record from a 1 m elevation box (NaN = no data) centred on the cell."""
    import numpy as np
    inside = circle_mask(z.shape, radius_px)
    valid = inside & ~np.isnan(z)
    share = float(valid.sum() / inside.sum())
    sea = valid & (np.nan_to_num(z, nan=99.0) < 0)
    rec = {'layer': 'depth_band', 'source_id': CONED['source_id'], 'data_age': f"compiled {CONED['compiled']}",
           'covered_share': round(share, 2)}
    if share >= COVERED_SHARE and sea.any():
        d = -z[sea]
        p5, p50, p95 = (round(float(np.percentile(d, q)), 1) for q in (5, 50, 95))
        rec.update(footprint='covered', value={'depth_m_p5_p50_p95': [p5, p50, p95], 'datum': 'NAVD88'},
                   text=f"Measured here: depth about {round_half_up(p5)}-{round_half_up(p95)} m below NAVD88 (middle "
                        f"{round_half_up(p50)} m) across this cell; CoNED, compiled {CONED['compiled']}")
    else:
        rec.update(footprint='partial' if valid.any() else 'not-measured', value=None,
                   text=f"Not measured here: depth ({round(share * 100)}% of the cell has CoNED data)")
    return rec


def inside_window(cx, cy, radius_m, windows):
    """The reviewed window (in the same metric CRS) that wholly contains the circle, or None."""
    for w in windows:
        if abs(cx - w['x']) + radius_m <= WINDOW_HALF_M and abs(cy - w['y']) + radius_m <= WINDOW_HALF_M:
            return w
    return None


def rough_share(z, inside):
    """Rough share of the measured 6-91 m band inside `inside` (render.py method), and the measured share."""
    import numpy as np
    from scipy import ndimage as nd
    valid = ~np.isnan(z)
    fill = np.where(valid, z, np.nanmean(z) if valid.any() else 0.0)
    m = nd.uniform_filter(fill, 9)
    rug = np.sqrt(np.maximum(nd.uniform_filter(fill * fill, 9) - m * m, 0))
    depth = -fill
    band = valid & (depth >= BAND_M[0]) & (depth <= BAND_M[1])
    rock = band & (rug > ROUGH_M)
    rock = nd.binary_closing(nd.binary_opening(rock, iterations=1), iterations=2)
    lab, n = nd.label(rock)
    if n:
        sizes = nd.sum(rock, lab, range(1, n + 1))
        rock = np.isin(lab, 1 + np.where(np.asarray(sizes) >= ROUGH_PATCH_M2)[0])
    nearland = nd.binary_dilation(~valid | (fill > 2), iterations=EDGE_PX)   # render.py: land is no data or above +2 m
    measured = inside & band & ~nearland
    msum = int(measured.sum())
    return (float((rock & measured).sum() / msum) if msum else 0.0), float(msum / inside.sum())


def structure_record(z, radius_px, window):
    """structure record. `window` is the reviewed window wholly containing the circle, or None."""
    rec: dict = {'layer': 'structure', 'source_id': CONED['source_id'], 'data_age': f"compiled {CONED['compiled']}"}
    if window is None:
        rec.update(footprint='not-measured', window=None, covered_share=0.0, value=None,
                   text='Not measured here: structure is measured only inside the two reviewed CoNED sample windows '
                        f"({', '.join(w['name'] for w in WINDOWS)})")
        return rec
    share, measured = rough_share(z, circle_mask(z.shape, radius_px))
    rec.update(window=window['id'], covered_share=round(measured, 2))
    if measured < MEASURED_SHARE:
        rec.update(footprint='partial', value=None,
                   text=f"Not measured here: structure (only {round(measured * 100)}% of the cell is 6-91 m deep and "
                        f"clear of the near-land edge, {window['name']} window)")
    elif share >= ROUGH_SHARE:
        rec.update(footprint='covered', value={'rough_share_of_band': round(share, 3), 'class': 'possible rocky structure'},
                   text=f"Measured here: possible rocky structure, about {round(share * 100)}% of the 6-91 m band rough "
                        f"at 1 m ({window['name']} window, reviewed {window['reviewed']}); CoNED, compiled {CONED['compiled']}")
    else:
        rec.update(footprint='covered', value={'rough_share_of_band': round(share, 3), 'class': 'little rough relief'},
                   text=f"Measured here: little rough relief, about {round(share * 100)}% of the 6-91 m band "
                        f"({window['name']} window, reviewed {window['reviewed']}); CoNED, compiled {CONED['compiled']}")
    return rec


def held_layer_record(layer, src):
    return {'layer': layer, 'source_id': src['source_id'], 'data_age': None, 'footprint': 'not-measured',
            'covered_share': 0.0, 'value': None, 'text': f"Not measured here: {src['title']} ({src['why']})"}


# ---------------------------------------------------------------------------------------------------------------
# Raster access (rasterio; held tiles only)

class Mosaic:
    def __init__(self, tile_dir):
        import rasterio
        self.paths = sorted(glob.glob(os.path.join(tile_dir, '*', '*.tif')) + glob.glob(os.path.join(tile_dir, '*.tif')))
        if not self.paths:
            raise SystemExit(f'no CoNED tiles under {tile_dir}')
        self.ds = [rasterio.open(p) for p in self.paths]
        crs = {str(d.crs) for d in self.ds}
        if len(crs) != 1 or any(d.res != (1.0, 1.0) for d in self.ds):
            raise SystemExit(f'expected one CRS and 1 m tiles, got {crs}')
        self.crs = self.ds[0].crs
        self.used = set()

    def to_xy(self, lonlat):
        from rasterio.warp import transform
        xs, ys = transform('EPSG:4326', self.crs, [p[0] for p in lonlat], [p[1] for p in lonlat])
        return xs, ys

    def box(self, x, y, half):
        """1 m elevation box (float64, NaN = no data) of side 2*half centred on (x, y); first valid tile wins."""
        import numpy as np
        from rasterio.windows import from_bounds
        n = int(2 * half)
        out = np.full((n, n), np.nan)
        for p, d in zip(self.paths, self.ds):
            b = d.bounds
            if b.right < x - half or b.left > x + half or b.top < y - half or b.bottom > y + half:
                continue
            a = d.read(1, window=from_bounds(x - half, y - half, x + half, y + half, d.transform), boundless=True,
                       masked=True, out_shape=(n, n)).astype('float64').filled(np.nan)
            if d.nodata is not None:
                a[a == d.nodata] = np.nan
            take = np.isnan(out) & ~np.isnan(a)
            if take.any():
                self.used.add(p)
            out[take] = a[take]
        return out

    def sample(self, xs, ys):
        import numpy as np
        out = np.full(len(xs), np.nan)
        for p, d in zip(self.paths, self.ds):
            b = d.bounds
            pick = [i for i, (x, y) in enumerate(zip(xs, ys)) if np.isnan(out[i]) and b.left <= x < b.right and b.bottom < y <= b.top]
            if not pick:
                continue
            vals = [v[0] for v in d.sample([(xs[i], ys[i]) for i in pick], masked=False)]
            for i, v in zip(pick, vals):
                if v != d.nodata and not np.isnan(v):
                    out[i] = float(v)
                    self.used.add(p)
        return out


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 22), b''):
            h.update(chunk)
    return h.hexdigest()


def build(tile_dir, metadata_xml=None):
    spots_text = (ROOT / SPOTS).read_text()
    spots = json.loads(spots_text)
    habitat_text = (ROOT / SHORE_HABITAT).read_text()
    public_text = (ROOT / PUBLIC_SHORE).read_text()
    # Wave 2 (AGE-2378): the public shore places sit beside the reviewed beaches in the spots index, in that order.
    geometry = shore_geometry({'features': json.loads(habitat_text)['features'] + json.loads(public_text)['features']})
    mosaic = Mosaic(tile_dir)
    places = {}
    for s in spots['shore']:
        g = stretch_geometry(geometry, s)
        if g is None or len(g['points']) != s['vertices'] or round_half_up(g['length']) != s['length_m']:
            raise SystemExit(f"{s['id']}: stretch geometry differs from {SPOTS}; rebuild that first")
        if s['normal_deg'] is None:
            rec = {'layer': 'foreshore_slope', 'source_id': CONED['source_id'], 'data_age': f"compiled {CONED['compiled']}",
                   'footprint': 'not-measured', 'covered_share': 0.0, 'transects': 0, 'value': None,
                   'text': 'Not measured here: foreshore slope (no seaward facing for this stretch)'}
        else:
            slopes, n = [], 0
            for st in stations(g['points']):
                line = [offset(st, s['normal_deg'], m) for m in range(-TRANSECT_M, TRANSECT_M + 1)]
                xs, ys = mosaic.to_xy(line)
                slopes.append(foreshore_slope(mosaic.sample(xs, ys), TRANSECT_M))
                n += 1
            rec = slope_record(slopes, n)
        places[s['id']] = {'kind': 'shore', 'records': [rec]}
    wx, wy = mosaic.to_xy([w['centre'] for w in WINDOWS])
    windows = [dict(w, x=x, y=y) for w, x, y in zip(WINDOWS, wx, wy)]
    for c in spots['sea']:
        (x,), (y,) = mosaic.to_xy([tuple(c['centre'])])
        r = c['radius_m']
        z = mosaic.box(x, y, r + EDGE_PX + 10)
        pad = EDGE_PX + 10
        core = z[pad:-pad, pad:-pad]
        w = inside_window(x, y, r, windows)
        places[c['id']] = {'kind': 'sea', 'records': [
            depth_record(core, r),
            structure_record(z, r, w),
            held_layer_record('substrate_cdfw', D0134),
            held_layer_record('substrate_usgs', D0123),
        ]}
    tiles = [{'name': Path(p).name, 'sha256': sha256_file(p)} for p in sorted(mosaic.used)]
    coned = dict(CONED, tiles=tiles)
    if metadata_xml:
        coned['metadata_sha256'] = sha256_file(metadata_xml)
    return {
        'schema_version': 1, 'version': VERSION, 'region_id': REGION, 'label': 'early, unproven',
        'method': 'Dated habitat features for the FB04/FB05 spot evaluator (scripts/advisor/build-fish-brain-habitat.py). '
                  'Each record names its source, data age and footprint; outside a footprint it reads "not measured here" '
                  'and carries no value, and a missing layer is never filled from a neighbour or from hillshade. '
                  '"Possible rocky structure" appears only inside the two reviewed CoNED sample windows after the near-land '
                  'edge and 6-91 m depth masks. Summaries only: no rasters, images or new coordinates. Not a fishing mark, '
                  'a catch figure or a navigation product.',
        'constants': {'station_m': STATION_M, 'transect_m': TRANSECT_M, 'foreshore_navd88_m': [LO_M, HI_M],
                      'covered_share': COVERED_SHARE, 'window_m': 2 * WINDOW_HALF_M, 'band_m': list(BAND_M),
                      'edge_m': EDGE_PX, 'rough_relief_m': ROUGH_M, 'rough_share': ROUGH_SHARE,
                      'measured_share': MEASURED_SHARE, 'grade_tan_beta': {'steep_at_least': GRADE_STEEP,
                                                                           'gentle_below': round(GRADE_GENTLE, 4)}},
        'built_from': {'spots': {'path': SPOTS, 'version': spots['version'],
                                 'sha256': hashlib.sha256(spots_text.encode()).hexdigest()},
                       'shore_habitat': {'path': SHORE_HABITAT, 'sha256': hashlib.sha256(habitat_text.encode()).hexdigest()},
                       'shore_public': {'path': PUBLIC_SHORE, 'sha256': hashlib.sha256(public_text.encode()).hexdigest()}},
        'sources': {'coned': coned, 'D0134': D0134, 'D0123': D0123,
                    # Each window's footprint (public headland reference point, square half-side in the build CRS), so the
                    # evaluator can check a place against it rather than trust a record's window id.
                    'windows': [{'id': w['id'], 'name': w['name'], 'reviewed': w['reviewed'],
                                 'footprint': {'centre': list(w['centre']), 'half_m': WINDOW_HALF_M}} for w in WINDOWS]},
        'places': places,
    }


def render(index):
    return json.dumps(index, indent=1, ensure_ascii=False) + '\n'


def main(argv=None):
    ap = argparse.ArgumentParser(description='Build the Fish Brain FB06 habitat index from held inputs.')
    ap.add_argument('--coned-dir', required=True, help='directory of held CoNED central 1 m GeoTIFF tiles')
    ap.add_argument('--metadata-xml', help='the held CoNED 8657 metadata XML (its sha256 is recorded)')
    ap.add_argument('--check', action='store_true', help='fail if the committed file differs; write nothing')
    a = ap.parse_args(argv)
    text = render(build(a.coned_dir, a.metadata_xml))
    out = ROOT / OUT
    if a.check:
        same = out.exists() and out.read_text() == text
        print(f'{OUT}: {"up to date" if same else "DIFFERS"}')
        return 0 if same else 1
    out.write_text(text)
    idx = json.loads(text)
    for pid, p in idx['places'].items():
        print(pid, ' | '.join(f"{r['layer']}={r['footprint']}" for r in p['records']))
    print(f"{OUT}: {len(idx['places'])} places, {len(idx['sources']['coned']['tiles'])} tiles")
    return 0


if __name__ == '__main__':
    sys.exit(main())
