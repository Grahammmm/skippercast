"""Stage policy read from the caller's trusted checkout, never from a candidate.

The ONE declaration is catalog/stage-regions.json (reviewed repository data, not a release artefact and
not a build input). A region may be declared before it has any relief pointer, so a new region's first
data PR can be staged and its first build packaged correctly; a contour flip is a one-line data PR.
"""
from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
import re

TRUSTED_ROOT = Path(__file__).resolve().parents[3]
CATALOG = Path('catalog/relief')
DECLARATION = Path('catalog/stage-regions.json')
SCHEMA = 'sc-stage-regions/1'
REGION_ID = re.compile(r'[a-z0-9]+(?:-[a-z0-9]+)*')
GROUPS = ('central', 'morro')
MODES = ('fit-whole-line', 'none')


@dataclass(frozen=True)
class StageRegion:
    group: str
    contours: str
    terrain_only: bool


def stage_target(region: str, facts: StageRegion) -> tuple[str, str]:
    """Worker and feeds bucket for a region from the trusted declaration."""
    if facts.group == 'morro':
        return 'skippercast-morro-stage', 'skippercast-feeds-stage'
    worker = f'skippercast-central-{region}-stage'
    bucket = f'skippercast-feeds-central-{region}-stage'
    if not REGION_ID.fullmatch(region) or max(len(worker), len(bucket)) > 63:
        raise ValueError('region ID cannot form a valid stage Worker and bucket name')
    return worker, bucket


def _table(root: Path) -> dict:
    path = root / DECLARATION
    if path.is_symlink():
        raise ValueError('stage declaration must be a regular file')
    if not path.is_file():
        return {}
    doc = json.loads(path.read_bytes())
    if (not isinstance(doc, dict) or doc.keys() != {'schema', 'regions'} or doc['schema'] != SCHEMA
            or not isinstance(doc['regions'], dict)):
        raise ValueError('invalid stage declaration file')
    return doc['regions']


def _check(region: str, row: object, root: Path) -> StageRegion:
    if (not isinstance(row, dict) or row.keys() != {'group', 'contours'}
            or row['group'] not in GROUPS or row['contours'] not in MODES):
        raise ValueError(f'{region}: invalid stage declaration')
    if (region == 'morro-bay') != (row['group'] == 'morro'):
        raise ValueError(f'{region}: Morro has an exclusive stage group')
    config = root / 'regions' / region / 'region.json'
    if config.is_symlink() or not config.is_file():
        raise ValueError(f'{region}: declared region has no regions/{region}/region.json')
    if row['contours'] == 'none':
        if row['group'] != 'central':
            raise ValueError(f'{region}: terrain-only stage requires the central group')
        pointer = root / CATALOG / f'{region}.json'
        if pointer.is_symlink():
            raise ValueError(f'{region}: pointer must be a regular file')
        if pointer.is_file():  # an existing release must itself pin no contour style
            doc = json.loads(pointer.read_bytes())
            if not isinstance(doc, dict) or doc.get('region') != region:
                raise ValueError(f'{region}: pointer identity mismatch')
            style = doc.get('style')
            if not (isinstance(style, dict) and 'contours' in style and style['contours'] is None):
                raise ValueError(f'{region}: terrain-only stage requires explicit null contour style')
    return StageRegion(row['group'], row['contours'], row['contours'] == 'none')


def read(region: str, root: Path = TRUSTED_ROOT) -> StageRegion | None:
    if not isinstance(region, str) or len(region) > 64 or not REGION_ID.fullmatch(region):
        return None
    table = _table(root)
    if region not in table:
        return None
    return _check(region, table[region], root)


def declarations(root: Path = TRUSTED_ROOT) -> dict[str, StageRegion]:
    table = _table(root)
    rows = {}
    for region in sorted(table):
        if not isinstance(region, str) or len(region) > 64 or not REGION_ID.fullmatch(region):
            raise ValueError(f'invalid declared region id {region!r}')
        rows[region] = _check(region, table[region], root)
    return rows
