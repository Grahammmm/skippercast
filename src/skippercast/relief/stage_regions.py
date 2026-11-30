"""Stage policy read from the caller's trusted checkout, never from a candidate."""
from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
import re

TRUSTED_ROOT = Path(__file__).resolve().parents[3]
CATALOG = Path('catalog/relief')
REGION_ID = re.compile(r'[a-z0-9]+(?:-[a-z0-9]+)*')


@dataclass(frozen=True)
class StageRegion:
    group: str
    contours: str
    terrain_only: bool


def read(region: str, root: Path = TRUSTED_ROOT) -> StageRegion | None:
    if not isinstance(region, str) or len(region) > 64 or not REGION_ID.fullmatch(region):
        return None
    path = root / CATALOG / f'{region}.json'
    if path.is_symlink() or not path.is_file():
        return None
    doc = json.loads(path.read_bytes())
    if not isinstance(doc, dict) or doc.get('region') != region:
        raise ValueError(f'{region}: pointer identity mismatch')
    if 'stage' not in doc:
        return None  # legacy pointer: no stage admission
    stage = doc['stage']
    if (not isinstance(stage, dict) or stage.keys() != {'group', 'contours'}
            or stage['group'] not in ('central', 'morro')
            or stage['contours'] not in ('fit-whole-line', 'none')):
        raise ValueError(f'{region}: invalid stage declaration')
    style = doc.get('style')
    terrain_only = isinstance(style, dict) and 'contours' in style and style['contours'] is None
    if stage['contours'] == 'none' and (stage['group'] != 'central' or not terrain_only):
        raise ValueError(f'{region}: terrain-only stage requires central group and explicit null contour style')
    if (region == 'morro-bay') != (stage['group'] == 'morro'):
        raise ValueError(f'{region}: Morro has an exclusive stage group')
    return StageRegion(stage['group'], stage['contours'], stage['contours'] == 'none' and terrain_only)


def declarations(root: Path = TRUSTED_ROOT) -> dict[str, StageRegion]:
    rows = {}
    for path in sorted((root / CATALOG).glob('*.json')):
        if path.name != 'pointer.schema.json' and (facts := read(path.stem, root)) is not None:
            rows[path.stem] = facts
    return rows
