"""The only optional addition to a complete feet-to-metres replacement.

A prior import must come from the exact protected base. Reproduce the old
public derivatives under current source rules and verify them against both
the base and the proposed files. Never execute code from the candidate.
"""
from datetime import datetime, timezone
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

from skippercast.platform import contour_reference as ref, depth_contours as depths
from skippercast.platform.contracts import atomic_json, indexed
from skippercast.relief.package import decode_document


def retain(tree, region, previous):
    """In a private assembly tree, before overwriting the primary import."""
    name = ref.source_path(region, previous['generation'])
    src = tree / 'catalog/depth-contours' / f'{region}.geojson'
    dest = tree / name
    if (src.resolve(strict=True) != src or dest.resolve() != dest or dest.parent.exists()
            or decode_document(src.read_bytes())['provenance']['set'] != depths.FT_V3):
        raise ValueError('expected a single regular previous feet import')
    dest.parent.mkdir(parents=True)
    with dest.open('xb') as handle:
        handle.write(src.read_bytes())
    return {name, *(f'dist/regions/{region}/{leaf}' for leaf in ref.REFERENCE)}


def readback_charts(region, index, pointer, read):
    """Check a preview against the same names and pins consumed by the Chart."""
    if index.get('id') != region:
        raise ValueError('wrong preview chart region')
    listed = index.get('chart_files', [])
    if not isinstance(listed, list) or not all(isinstance(leaf, str) for leaf in listed):
        raise ValueError('invalid preview chart list')
    if 'contour_reference' not in index:
        if set(ref.REFERENCE).intersection(listed):
            raise ValueError('unbound previous chart')
        if pointer['style']['contours'] is not None:
            for leaf in ref.PRIMARY:
                read(leaf)
        return
    files = (*ref.PRIMARY, *ref.REFERENCE)
    previous = pointer.get('previous')
    if (not isinstance(previous, dict) or not pointer['style']['contours']
            or not set(files) <= set(listed) or len(set(listed)) != len(listed)):
        raise ValueError('incomplete previous chart offer')
    expected = dict(generation=pointer.get('generation'), previous_generation=previous.get('generation'))
    for key, leaf in zip(('metre', 'metre_overview', 'feet', 'feet_overview'), files, strict=True):
        expected[key] = sha256(read(leaf)).hexdigest()
    if (not all(isinstance(pin, str) and depths.SHA256.fullmatch(pin) for pin in expected.values())
            or len(set(expected.values())) != len(expected) or index['contour_reference'] != expected):
        raise ValueError('preview charts do not match pointer and pins')


def verify(tree, region, changed, before, after, *, today=None):
    """Return exact additional paths only after reproducing a complete replacement."""
    prefix = f'dist/regions/{region}/'
    pointer, source = f'catalog/relief/{region}.json', f'catalog/depth-contours/{region}.geojson'
    index = prefix + 'region.json'
    old, new = (decode_document(read(pointer)) for read in (before, after))
    if not depths._is_reviewed_pointer(old, region) or not depths._is_reviewed_pointer(new, region):
        raise ValueError('requires reviewed public chart pointers')
    lineage = {key: old[key] for key in ('generation', 'release_sha256', 'envelope_sha256', 'sha256', 'style')}
    if new['previous'] != lineage:
        raise ValueError('previous chart is not from this protected base')
    saved = ref.source_path(region, old['generation'])
    extra = {saved, index, *(prefix + leaf for leaf in ref.REFERENCE)}
    required = extra | {pointer, source, *(prefix + leaf for leaf in ref.PRIMARY)}
    if not required <= set(changed):
        raise ValueError('only a complete replacement can retain a previous chart')
    if before(source) != after(saved):
        raise ValueError('previous chart differs from the prior catalogue import')
    for key in (saved, source):
        decode_document(after(key))
    config = decode_document(before(f'regions/{region}/region.json'))
    if config['id'] != region:
        raise ValueError('previous chart region mismatch')
    sources = indexed(decode_document(before('catalog/sources.json')), 'sources')
    doc = decode_document(before(index))
    listed = doc.pop('chart_files')
    if (doc['id'] != region or 'contour_reference' in doc or not set(ref.PRIMARY) <= set(listed)
            or len(set(listed)) != len(listed) or set(ref.REFERENCE).intersection(listed)):
        raise ValueError('expected an unpaired base chart')
    with TemporaryDirectory() as scratch:
        output = Path(scratch)
        depths.publish_depth_contours(tree, config, output, sources)
        pins = ref.publish_reference(tree, config, output, sources, today or datetime.now(timezone.utc).date())
        if not pins:
            raise ValueError('previous chart was not published')
        for current, prior in zip(ref.PRIMARY, ref.REFERENCE, strict=True):
            if (output / current).read_bytes() != after(prefix + current):
                raise ValueError('primary chart differs from catalogue projection')
            if (output / prior).read_bytes() != after(prefix + prior) or before(prefix + current) != after(prefix + prior):
                raise ValueError('previous chart must match both the base and its current projection')
        doc.update(contour_reference=pins, chart_files=sorted([*listed, *ref.REFERENCE]))
        atomic_json(output / 'region.json', doc)
        if (output / 'region.json').read_bytes() != after(index):
            raise ValueError('expected exactly the bound chart index')
    return extra
