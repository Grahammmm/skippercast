"""Compile an optional, source-qualified copy of the immediately preceding feet chart.

The input is the previous catalogue file, unchanged, filed under its original
generation. The stage controller independently checks it against the base commit.
Only the primary m-v1 pair enters the new relief package. Both charts have their
own features, review dates, byte limits and SHA-256 pins.
"""
from datetime import date
from hashlib import sha256
from pathlib import Path
import re

from . import depth_contours as depths
from .contracts import read_json


PRIMARY = ('depth-contours.geojson', 'depth-contours-overview.geojson')
REFERENCE = ('depth-reference.geojson', 'depth-reference-overview.geojson')
DIRECTORY = 'catalog/depth-reference'


def _region(region):
    if not isinstance(region, str) or not re.fullmatch('[a-z0-9]+(?:-[a-z0-9]+)*', region):
        raise ValueError('invalid previous chart region')
    return region


def source_path(region, generation):
    _region(region)
    if not (isinstance(generation, str) and depths.SHA256.fullmatch(generation)):
        raise ValueError('invalid previous chart identity')
    return f'{DIRECTORY}/{region}/{generation}.geojson'


def previous_source(root, region):
    """Resolve just the recorded prior generation, refusing ambiguity or symlinks."""
    root = Path(root)
    parent = root / DIRECTORY / _region(region)
    if any(p.is_symlink() for p in (root / 'catalog', parent.parent, parent)):
        raise ValueError('previous chart directory cannot be a link')
    if not parent.exists():
        return None
    pointer = depths._read_reviewed_pointer(root, region)
    if not depths._is_reviewed_pointer(pointer, region) or not isinstance(pointer.get('previous'), dict):
        raise ValueError('previous chart needs a reviewed replacement')
    path = root / source_path(region, pointer['previous'].get('generation'))
    if not parent.is_dir() or list(parent.iterdir()) != [path] or path.is_symlink() or not path.is_file():
        raise ValueError('expected just the immediately preceding chart import')
    return path


def _check_chart(doc, kind, region, sources, pointer, today):
    if depths.check_catalog_contours(doc, region, sources, pointer) is None:
        raise ValueError('chart needs selected and reviewed sources')
    p = doc['provenance']
    if (p['set'] != kind or not doc['features'] or 'overview' in p or p['bounds'] != region['bounds']
            or p['contours'] != pointer['style']['contours'] or p['bounds'] != pointer['bounds']):
        raise ValueError(f'wrong {kind} chart, style or bounds')
    if today > date.fromisoformat(depths.review_expires(doc, sources)):
        raise ValueError(f'expired {kind} chart')
    admitted = {row['id']: row for row in pointer['sources']}
    for row in p['sources']:
        ident = row['source_id']
        public = admitted[ident]
        if (date.fromisoformat(sources[ident]['reviewed_at'][:10]) > today
                or public['rights']['public_display'] != 'allowed'
                or row['survey_date'] not in public['survey_dates']
                or not row['attribution'].strip() or row['attribution'] != public['attribution']
                or row['attribution'] != sources[ident]['rights']['attribution']):
            raise ValueError(f'{kind} chart source review, date or credit differs')


def _pin(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError('missing or linked chart file')
    return sha256(path.read_bytes()).hexdigest()


def publish_reference(root, region, output, sources, today):
    """Call just after publish_depth_contours. Never adopt stale output as a reference."""
    root, output = Path(root), Path(output)
    name = region['id']
    source = previous_source(root, name)
    full, overview = (output / leaf for leaf in REFERENCE)
    if source is None:
        if any(p.exists() or p.is_symlink() for p in (full, overview)):
            raise ValueError('orphan previous chart files')
        return None
    try:
        pointer = depths._read_reviewed_pointer(root, name)
        current, previous = pointer['generation'], pointer['previous']
        if (not depths.SHA256.fullmatch(current) or current == previous['generation']
                or previous['style']['contours'] != pointer['style']['contours']
                or 'publication_held' in pointer or 'publication_held' in previous):
            raise ValueError('previous chart generation or style differs')
        if any(path.is_symlink() for path in (output, full, overview, *(output / leaf for leaf in PRIMARY))):
            raise ValueError('chart files cannot be links')
        primary, old = read_json(output / PRIMARY[0]), read_json(source)
        _check_chart(primary, depths.M_V1, region, sources, pointer, today)
        _check_chart(old, depths.FT_V3, region, sources, pointer, today)
        if read_json(output / PRIMARY[1]) != depths.overview_contours(primary):
            raise ValueError('the primary chart overview is not its projection')
        pair = depths.published_pair(old, region, sources, pointer)
        depths._stage_and_replace(full, overview, *pair, name)
        pins = dict(generation=current, previous_generation=previous['generation'],
                    metre=_pin(output / PRIMARY[0]), metre_overview=_pin(output / PRIMARY[1]),
                    feet=_pin(full), feet_overview=_pin(overview))
        if len(set(pins.values())) != len(pins):
            raise ValueError('chart identities must be distinct')
        return pins
    except (KeyError, TypeError, AttributeError) as exc:
        raise ValueError(f'invalid prior chart for {name}') from exc
