#!/usr/bin/env python3
"""Fish Brain wave 2 slice (a) (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md): every public shore place on the
Morro Bay & Avila coast for the private spot evaluator, written to catalog/advisor/fish-brain-shore-public.geojson.

Reads the same two public ArcGIS layers as scripts/collect_shore_habitat.py (NOAA ESI 2006 Central California shoreline,
California Coastal Commission access inventory) for the same bbox, from responses saved once with their receipts:

    python scripts/advisor/import-fish-brain-shore.py --sources DIR   # DIR: noaa.json, access.json, receipts.json

Each response must match its receipt's url and sha256, so a rebuild reproduces the committed file byte for byte.

- A place starts at a public, open, named Coastal Commission "Beach Access" point (the importer's filter). It keeps only
  original ESI shoreline vertices (no interpolation or buffering) of runs whose seaward class is a beach (ESI 3A, 3B, 4,
  5, 6A) or a natural rocky shore (1A, 1C, 2A), when the run passes within NEAR_M of the point; only vertices within
  WINDOW_M of the point are kept, in contiguous runs. Man-made structures, riprap, flats and marsh are never a place.
- Vertices of the six hand-reviewed beaches (catalog/shore-habitat/morro-bay.geojson) and their access points are left
  out, so no stretch is indexed twice and the reviewed places keep their ids and bytes.
- Points that share a kept vertex of the same shore kind become one place, named north to south from its points.
- Each place names its nearest forecast point (regions/morro-bay/region.json) and the distance to it.
- Access points keep factual fields only (id, name, coordinates, public flag); never photos, descriptions, phones or links.
  They are inventory references, not a hand review: accessReviewed is false on every place.

Fish Brain only: the public map's shore layer is unchanged. Early, unproven; not a fishing mark or a navigation product.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sys
from pathlib import Path
from urllib.parse import urlencode

ROOT = Path(__file__).resolve().parents[2]
OUT = 'catalog/advisor/fish-brain-shore-public.geojson'
REVIEWED = 'catalog/shore-habitat/morro-bay.geojson'
REGION_JSON = 'regions/morro-bay/region.json'
REGION = 'morro-bay'
VERSION = 'fb-shore-public-v1'
NOAA = 'https://services2.arcgis.com/C8EMgrsFcRFL6LrL/arcgis/rest/services/Central_California_ESI_2006_test/FeatureServer'
ACCESS = 'https://services9.arcgis.com/wwVnNW92ZHUIr0V0/arcgis/rest/services/AccessPoints/FeatureServer'
BBOX = (-121.35, 34.92, -120.51, 35.82)
NEAR_M, SAND_REACH_M, WINDOW_M, REVIEWED_M = 250.0, 1700.0, 600.0, 25.0
FAR_POINT_KM = 15.0
KINDS = {
    '3A': ('sand', 'fine to medium-grained sand beach'), '3B': ('sand', 'scarp and steep slope in sand'),
    '4': ('sand', 'coarse-grained sand beach'), '5': ('gravel', 'mixed sand and gravel beach'), '6A': ('gravel', 'gravel beach'),
    '1A': ('rocky', 'exposed rocky shore'), '1C': ('rocky', 'exposed rocky cliff with boulder talus'),
    '2A': ('rocky', 'exposed wave-cut platform in bedrock'),
}
KIND_WORDS = {'sand': 'sandy beach', 'gravel': 'sand and gravel beach', 'rocky': 'rocky shore'}
ACCESS_NOTE = ('Public approach listed in the California Coastal Commission access inventory; not reviewed by hand for '
               'this place. Recheck access, posted closures, private property and wave run-up on arrival.')


def query_url(base):
    return base + '?' + urlencode({'where': '1=1', 'geometry': ','.join(map(str, BBOX)), 'geometryType': 'esriGeometryEnvelope',
                                   'inSR': '4326', 'outSR': '4326', 'outFields': '*', 'f': 'geojson'})


URLS = {'noaa': query_url(NOAA + '/3/query'), 'access': query_url(ACCESS + '/0/query')}


def load(directory: Path):
    receipts = json.loads((directory / 'receipts.json').read_text())
    bodies = {}
    for key, url in URLS.items():
        body = (directory / f'{key}.json').read_bytes()
        r = receipts.get(key) or {}
        if r.get('url') != url or r.get('responseSha256') != hashlib.sha256(body).hexdigest() or r.get('bytes') != len(body):
            raise SystemExit(f'{key}: saved response does not match its receipt (url, sha256 or size)')
        data = json.loads(body)
        if data.get('type') != 'FeatureCollection' or data.get('exceededTransferLimit') or data.get('error'):
            raise SystemExit(f'{key}: not a complete FeatureCollection')
        bodies[key] = data
    return bodies, {k: {x: receipts[k][x] for x in ('url', 'fetchedAt', 'responseSha256', 'bytes')} for k in URLS}


def metres(a, b):
    return math.hypot((b[0] - a[0]) * 111_320 * math.cos(math.radians((a[1] + b[1]) / 2)), (b[1] - a[1]) * 110_540)


def blank(v):
    return not str(v or '').strip()


def esi_kind(p):
    """(code, kind) for a shoreline run by its seaward class, or None. A multi-class run without a seaward class is ambiguous."""
    seaward = str(p.get('Seaward_shoretype1') or '').split(':')[0].strip()
    code = seaward or (str(p.get('ESI') or '').strip() if '/' not in str(p.get('ESI') or '') else '')
    return (code, KINDS[code][0]) if code in KINDS and p.get('LINE') == 'S' else None


def open_access(f):
    p, g = f.get('properties') or {}, f.get('geometry') or {}
    return (g.get('type') == 'Point' and p.get('O_PUBLIC') == 'Yes' and p.get('AccessType') == 'Beach Access'
            and str(p.get('Archived') or '').strip().lower() != 'yes' and blank(p.get('Date_Closd')) and blank(p.get('ClosureCom'))
            and not blank(p.get('Name')))


def slug(s):
    return re.sub(r'[^a-z0-9]+', '-', s.lower().replace('ñ', 'n')).strip('-')


def runs(indices):
    """Contiguous runs of sorted vertex indices, each of at least two vertices."""
    out, cur = [], []
    for i in sorted(indices):
        if cur and i != cur[-1] + 1:
            out.append(cur)
            cur = []
        cur.append(i)
    out.append(cur)
    return [r for r in out if len(r) >= 2]


def build(bodies, receipts, root=ROOT):
    reviewed = json.loads((root / REVIEWED).read_text())
    rev_ids = {a['id'] for f in reviewed['features'] for a in f['properties'].get('access', [])}
    rev_ids |= {f['properties']['id'] for f in reviewed['features']}
    rev_pts = [c for f in reviewed['features'] for line in (
        [f['geometry']['coordinates']] if f['geometry']['type'] == 'LineString' else f['geometry']['coordinates']) for c in line]
    points = [p for p in json.loads((root / REGION_JSON).read_text())['forecast_points'] if not p.get('offshore')]

    shore = {}
    for f in bodies['noaa']['features']:
        k = esi_kind(f['properties'])
        if k and (f.get('geometry') or {}).get('type') == 'LineString':
            shore[f['properties']['OBJECTID']] = (k, f['geometry']['coordinates'])
    access = sorted((f for f in bodies['access']['features'] if open_access(f) and f'ccc-{f["properties"]["OBJECTID"]}' not in rev_ids),
                    key=lambda f: (-f['geometry']['coordinates'][1], f['geometry']['coordinates'][0]))

    # Kept (objectid, vertex index) per access point and shore kind. The approach meets the shore at its nearest vertex of
    # that kind (within NEAR_M; within SAND_REACH_M for an approach the inventory lists as serving a sandy beach, as at
    # the dunes, where the approach starts at the car park, and only when that beach is the nearest shoreline of any
    # class, so a long reach never crosses a bay or harbour to another shore); the place keeps vertices within WINDOW_M
    # of that landing.
    every = [line for f in bodies['noaa']['features'] if (f.get('geometry') or {}).get('type') == 'LineString'
             for line in [f['geometry']['coordinates']]]
    kept = {}
    for f in access:
        a, aid = f['geometry']['coordinates'], f['properties']['OBJECTID']
        sandy = str(f['properties'].get('SNDY_BEACH') or '').strip() == 'Yes'
        nearest_any = min(metres(a, v) for line in every for v in line)
        for kind in sorted({k for (_, k), _ in shore.values()}):
            lines = {oid: line for oid, ((_, k), line) in shore.items() if k == kind}
            land = min(((metres(a, v), v) for line in lines.values() for v in line), default=None)
            reach = SAND_REACH_M if sandy and kind == 'sand' and land and land[0] <= nearest_any else NEAR_M
            if land is None or land[0] > reach:
                continue
            for oid, line in lines.items():
                idx = {i for i, v in enumerate(line) if metres(land[1], v) <= WINDOW_M and not any(metres(v, r) <= REVIEWED_M for r in rev_pts)}
                if idx and runs(idx):
                    kept.setdefault((aid, kind), set()).update((oid, i) for i in idx)

    # Union access points that share a kept vertex of the same kind.
    parent = {key: key for key in kept}

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x
    owner = {}
    for key in sorted(kept):
        for v in kept[key]:
            other = owner.setdefault((key[1], v), key)
            if other != key:
                parent[find(key)] = find(other)
    groups = {}
    for key in kept:
        groups.setdefault(find(key), []).append(key)

    by_id = {f['properties']['OBJECTID']: f for f in access}
    order = {f['properties']['OBJECTID']: i for i, f in enumerate(access)}
    kinds_at = {}
    for key in kept:
        kinds_at.setdefault(key[0], set()).add(key[1])
    features, used = [], set(rev_ids)
    for members in sorted(groups.values(), key=lambda m: min(order[a] for a, _ in m)):
        kind = members[0][1]
        aids = sorted({a for a, _ in members}, key=lambda a: order[a])
        verts = set().union(*(kept[m] for m in members))
        lines, objects, codes = [], [], set()
        for oid in sorted({o for o, _ in verts}):
            (code, _), line = shore[oid]
            for r in runs({i for o, i in verts if o == oid}):
                lines.append([line[i] for i in r])
                objects.append(oid)
                codes.add(code)
        if not lines:
            continue
        names = [by_id[a]['properties']['Name'].strip() for a in aids]
        mixed = any(len(kinds_at[a]) > 1 for a in aids)
        name = names[0] if len(names) == 1 else f'{names[0]} to {names[-1]}'
        if mixed:
            name = f'{name} · {KIND_WORDS[kind]}'
        ident = slug(name)
        while ident in used:
            ident += '-2'
        used.add(ident)
        allv = [c for line in lines for c in line]
        mid = [sum(c[0] for c in allv) / len(allv), sum(c[1] for c in allv) / len(allv)]
        near = min(points, key=lambda p: metres(mid, [p['longitude'], p['latitude']]))
        km = round(metres(mid, [near['longitude'], near['latitude']]) / 1000, 1)
        features.append({'type': 'Feature', 'id': ident, 'geometry': {'type': 'MultiLineString', 'coordinates': lines},
            'properties': {
                'id': ident, 'name': name, 'areaId': near['id'], 'forecastPoint': {'id': near['id'], 'name': near['name'], 'km': km},
                'region': REGION, 'substrate': kind,
                'shoreClass': 'NOAA ESI ' + ', '.join(sorted(codes)) + ' · ' + ' and '.join(KINDS[c][1] for c in sorted(codes)),
                'sourceYear': 2006,
                'sourceUrl': NOAA + '/3/query?' + urlencode({'objectIds': ','.join(map(str, sorted(set(objects)))), 'outFields': '*', 'outSR': '4326', 'f': 'geojson'}),
                'sourceObjectIds': sorted(set(objects)),
                'geometryMethod': f'Original NOAA ESI 2006 vertices within {int(WINDOW_M)} m of a public access point; no interpolation, buffering or joins across gaps.',
                'accessReviewed': False,
                'access': [{'id': f'ccc-{a}', 'name': by_id[a]['properties']['Name'].strip(), 'coordinates': by_id[a]['geometry']['coordinates'],
                            'publicAccess': True, 'checkedAt': receipts['access']['fetchedAt'], 'note': ACCESS_NOTE} for a in aids],
                'license': 'NOAA ESI: no use constraints beyond stated mapping limitations; CCC access: factual coordinates/names only, source terms retained in provenance.',
                'attribution': 'NOAA NOS Office of Response and Restoration, Central California ESI (2006); California Coastal Commission access inventory.',
            }})
    return {'type': 'FeatureCollection', 'schemaVersion': 1, 'version': VERSION, 'regionId': REGION, 'label': 'early, unproven',
            'builtAt': receipts['access']['fetchedAt'], 'sourceYear': 2006,
            'method': 'Every public Coastal Commission beach approach on this coast joined to the original NOAA ESI 2006 shoreline runs near it (scripts/advisor/import-fish-brain-shore.py). Inventory references, not a hand review of access, hazards or rules. Fish Brain only; not a fishing mark or a navigation product.',
            'constants': {'near_m': NEAR_M, 'sand_reach_m': SAND_REACH_M, 'window_m': WINDOW_M, 'reviewed_m': REVIEWED_M, 'far_point_km': FAR_POINT_KM},
            'sourceChecks': receipts, 'excludes': {'path': REVIEWED, 'sha256': hashlib.sha256((root / REVIEWED).read_bytes()).hexdigest()},
            'features': features}


def render(doc):
    return json.dumps(doc, indent=1, ensure_ascii=False) + '\n'


def main(argv=None):
    ap = argparse.ArgumentParser(description='Fish Brain public shore places (wave 2 slice a)')
    ap.add_argument('--sources', required=True, type=Path)
    ap.add_argument('--check', action='store_true', help='fail if the committed file differs from a rebuild')
    args = ap.parse_args(argv)
    bodies, receipts = load(args.sources)
    text = render(build(bodies, receipts))
    if args.check:
        same = (ROOT / OUT).read_text() == text
        print('same' if same else 'DIFFERS')
        return 0 if same else 1
    (ROOT / OUT).write_text(text)
    doc = json.loads(text)
    print(f'{OUT}: {len(doc["features"])} places')
    for f in doc['features']:
        p = f['properties']
        print(f'  {p["id"]:55} {p["substrate"]:6} {p["areaId"]:7} {p["forecastPoint"]["km"]:5} km  {len(f["geometry"]["coordinates"])} runs  {len(p["access"])} approaches')
    return 0


if __name__ == '__main__':
    sys.exit(main())
