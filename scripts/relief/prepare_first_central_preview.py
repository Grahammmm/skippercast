#!/usr/bin/env python3
"""Assemble private Central chart files or a paired Morro replacement. No PR, upload or approval."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / 'src'), str(ROOT)]

from scripts import build_sources_register as sources  # noqa: E402
from scripts.relief import morro_stage_controller as controller  # noqa: E402
from skippercast.relief import previous_chart  # noqa: E402
from skippercast.platform import contour_reference as reference  # noqa: E402
from scripts.relief.central_region_packet_compare import _link, _read_stage  # noqa: E402
from skippercast.platform import build as platform  # noqa: E402
from skippercast.relief import envelope, package, qa as relief_qa, receipts, stage_regions, survey_delivery  # noqa: E402

ORIGIN = 'https://github.com/Grahammmm/skippercast.git'
DETAIL = 'layers/contours/contours.geojson'
OVERVIEW = 'layers/contours/contours-overview.geojson'
FISH_BRAIN_BUILD = 'scripts/advisor/build-fish-brain-regions.mjs'


def git(tree, *args):
    return subprocess.check_output(['git', '-C', str(tree), *args], text=True, timeout=120).strip()


def trusted_base(root, base):
    if (not re.fullmatch('[a-f0-9]{40}', base) or git(root, 'remote', 'get-url', 'origin') != ORIGIN
            or git(root, 'rev-parse', 'HEAD', 'FETCH_HEAD', 'refs/remotes/origin/main').split() != [base] * 3
            or git(root, 'status', '--porcelain')):
        raise ValueError('need a clean checkout at the freshly fetched protected main SHA')


def checked_output(root, stage, relative):
    raw = package.artifact_path(root, relative).read_bytes()
    expected = (receipts.sha256_bytes(raw), len(raw))
    rows = [(r['sha256'], r['bytes']) for r in stage['outputs'] if r['path'] == relative]
    if rows != [expected]:
        raise ValueError(f'{stage["stage"]}: output changed: {relative}')
    return raw


def lineage(served, region, replace=False):
    """Rollback lineage for a candidate that replaces a served pointer (as envelope.build_pointer).

    Without replace the served pointer must be terrain-only (a first contour preview). With replace it must
    already have contours: a rebuild of a served contour region (fine nearshore detail) replaces both."""
    if served is None:
        if replace:
            raise ValueError('--replace needs a served pointer with contours')
        return None
    if served.get('region') != region:
        raise ValueError('the served pointer is another region')
    if ((served.get('style') or {}).get('contours') is not None) != replace:
        raise ValueError('--replace needs a served pointer with contours' if replace else
                         'the served pointer already has contours; not a first contour preview (use --replace)')
    prior = {key: served[key] for key in ('generation', 'release_sha256', 'envelope_sha256', 'sha256')}
    if 'style' in served:
        prior['style'] = served['style']
    return prior


def verified_inputs(review, region, pin, served=None, replace=False):
    v = envelope.verify_artifacts(review)
    root = review.parents[2]
    if (v.envelope_sha256, v.release['region']) != (pin, region):
        raise ValueError('envelope pin or region differs')
    packed, qa, env, contour = (_read_stage(root, name) for name in ('package', 'qa', 'envelope', 'contours'))
    for child, parent in ((env, packed), (env, qa), (qa, packed), (qa, contour), (packed, contour)):
        _link(child, parent)
    for stage, path, digest in ((env, f'review/{v.generation}/envelope.json', pin),
                                (packed, f'release/{v.generation}/release.json', v.release_sha256),
                                (qa, f'qa/{v.generation}/qa.json', v.qa_sha256)):
        if receipts.sha256_bytes(checked_output(root, stage, path)) != digest:
            raise ValueError(f'{stage["stage"]}: bytes differ from the envelope chain')
    pair = tuple(checked_output(root, contour, path) for path in (DETAIL, OVERVIEW))
    detail_pin = receipts.sha256_bytes(pair[0])
    if [(row['path'], row['sha256']) for row in qa['inputs'] if row['role'] == 'contours'] != [(DETAIL, detail_pin)]:
        raise ValueError('detail contour is not the QA-bound input')
    release = v.release
    style = release['style']['contours']
    for path, raw in zip((DETAIL, OVERVIEW), pair, strict=True):
        doc = package.decode_document(raw)
        p = doc['provenance']
        if not style or p.get('region_id') != region or p.get('publication_held') or p.get('contours') != style:
            raise ValueError('contour provenance differs from the release')
        # Older QA could seal an empty contour pair as PASS. Check the exact bytes even on reuse.
        relief_qa.contour_counts(doc, region, required_path=path)
    archive, = (row for row in v.layers if row['path'] == package.ARCHIVE)
    # The existing wire schema requires this status literal. It is not an R8 verdict.
    pointer = {key: release[key] for key in (*package.METADATA, 'generation', 'digest_root_sha256', 'style')}
    pointer.update(schema='sc-relief-pointer/1', status='reviewed', private=False,
                   previous=lineage(served, region, replace),
                   envelope_sha256=pin, release_sha256=v.release_sha256,
                   bytes=archive['bytes'], sha256=archive['sha256'], **envelope.survey_pointer_member(release))
    package.validate_schema(pointer, package.pointer_schema())
    # A replacement must not silently drop the served survey key (a fine build run without --survey).
    # survey_gap may go only when the fine detail has no tier-none area left (no_survey_left).
    if replace and 'survey_detail' in (served or {}) and 'survey_detail' not in pointer:
        raise ValueError('the served pointer has survey_detail and the candidate has none; rebuild with --survey')
    if replace and 'survey_gap' in (served or {}) and 'survey_gap' not in pointer:
        no_survey_left(root, pointer['survey_detail'])
    return pointer, pair


def no_survey_left(root, pins):
    """A replacement may drop the served gap companion only when its detail has no tier-none area left: the Chart
    draws the no-survey hatch with Layers closed from that companion alone (package.check_survey allows a detail
    without one)."""
    raw = package.artifact_path(root, survey_delivery.DECODED_PATH).read_bytes()
    if (receipts.sha256_bytes(raw), len(raw)) != (pins['decoded']['sha256'], pins['decoded']['bytes']):
        raise ValueError('survey detail bytes differ from the release pins')
    if any((feature.get('properties') or {}).get('tier') == 'none' for feature in json.loads(raw)['features']):
        raise ValueError('the served pointer has survey_gap and the candidate detail still has no-survey areas; '
                         'rebuild with --survey detail-and-gap')


def rebuild_fish_brain(tree):
    """Rebuild the Fish Brain door list, which records each region's relief pointer (tests/test_fish_brain_door.mjs
    fails on drift); return its path when the new pointer changed it. Stage scope admits only that field."""
    subprocess.run(['node', str(tree / FISH_BRAIN_BUILD)], cwd=tree, check=True, timeout=120,
                   stdout=subprocess.DEVNULL)
    return {controller.FISH_BRAIN} if git(tree, 'diff', '--name-only', '--', controller.FISH_BRAIN) else set()


def candidate_paths_ok(changed, paths, ptr, replace):
    """A first preview changes exactly its paths. A replacement changes the pointer and may leave the rest as
    served: region.json, the Sources page, and the contours when only the survey layers were rebuilt (Fort Bragg
    resumed with --survey after #4258 dropped them: same contours, new pointer)."""
    if not replace:
        return changed == paths
    return changed <= paths and ptr in changed


def pointer_json(pointer, *, retain_previous):
    """Paired phone charts read both overviews. Avoid shipping indentation in their public pointer."""
    if retain_previous:
        return json.dumps(pointer, sort_keys=True, separators=(',', ':')) + '\n'
    return json.dumps(pointer, sort_keys=True, indent=2) + '\n'


def assemble(root, base, region, review, pin, out, replace=False, *, retain_previous=False):
    if retain_previous and not replace:
        raise ValueError('retaining a previous chart requires --replace')
    root = root.resolve(strict=True)
    if len(review.parents) < 3 or review.absolute() != review.resolve(strict=True):
        raise ValueError('use the canonical envelope path')
    out = out.parent.resolve(strict=True) / out.name
    if out.exists() or out.is_symlink() or any(out.is_relative_to(p) for p in (ROOT, root, review.parents[2])):
        raise ValueError('choose a new private output directory outside the checkout and regional build')
    trusted_base(root, base)
    declaration = stage_regions.read(region, root)
    morro = region == controller.preview.REGION
    if morro:
        if not (replace and retain_previous):
            raise ValueError('Morro needs --replace --retain-previous')
        if declaration != stage_regions.StageRegion('morro', 'fit-whole-line', False):
            raise ValueError('expected the dedicated Morro contour declaration')
    elif declaration != stage_regions.StageRegion('central', 'fit-whole-line', False):
        raise ValueError('expected a protected Central whole-line contour declaration')
    ptr, detail = controller.preview.pointer_path(region), controller.preview.contours_path(region)
    if bool(git(root, 'ls-tree', base, '--', detail)) != replace:
        raise ValueError('--replace needs served contours' if replace else 'not a first relief and contour preview')
    # A region served terrain-only (Fort Bragg) gets its first contours here: the candidate replaces that pointer
    # and records it as rollback lineage; a pointer that already has contours needs --replace (lineage()).
    served = (package.decode_document(git(root, 'show', f'{base}:{ptr}').encode())
              if git(root, 'ls-tree', base, '--', ptr) else None)
    pointer, pair = verified_inputs(review, region, pin, served, replace)
    chart = [f'dist/regions/{region}/{name}' for name in controller.CONTOUR_FILES]
    paths = {ptr, detail, *chart, f'dist/regions/{region}/region.json', 'dist/sources.html'}
    with tempfile.TemporaryDirectory(dir=out.parent, prefix='.first-central-preview-') as scratch:
        tree = Path(scratch) / 'base'
        # A worktree can live on the scratch filesystem while its Git objects live on root.
        # Borrow the pinned controller's objects only for this temporary build. The output
        # contains regular files and has no dependency on the temporary Git directory.
        subprocess.run(['git', 'clone', '--local', '--shared', '--quiet', '--no-checkout', str(root), str(tree)],
                       check=True, timeout=120)
        git(tree, 'checkout', '--quiet', '--detach', base)
        if retain_previous:
            paths |= previous_chart.retain(tree, region, served)
        with (tree / ptr).open('w' if served else 'x', encoding='utf-8') as stream:
            stream.write(pointer_json(pointer, retain_previous=retain_previous))
        with (tree / detail).open('wb' if replace else 'xb') as stream:
            stream.write(pair[0])
        platform.build(tree)
        if retain_previous:
            for leaf, name in zip(reference.REFERENCE, chart, strict=True):
                if ((tree / name).with_name(leaf).read_bytes() !=
                        subprocess.check_output(['git', '-C', str(tree), 'cat-file', 'blob', f'{base}:{name}'])):
                    raise ValueError(f'previous chart differs from protected base: {leaf}')
        if sources.main(['--root', str(tree)]) or sources.main(['--root', str(tree), '--check']):
            raise ValueError('Sources rebuild failed')
        paths |= rebuild_fish_brain(tree)
        for path, raw in zip(chart, pair, strict=True):
            # Repository publishing may change review metadata, not the QA'd geometry or attributes.
            generated = package.decode_document((tree / path).read_bytes())
            if generated['features'] != package.decode_document(raw)['features']:
                raise ValueError(f'published contours differ from pinned features: {path}')
        git(tree, 'add', '--', *sorted(paths))
        changed = set(git(tree, 'diff', '--cached', '--name-only').splitlines())
        if not candidate_paths_ok(changed, paths, ptr, replace) or git(tree, 'diff', '--name-only') \
                or git(tree, 'ls-files', '--others', '--exclude-standard'):
            raise ValueError('candidate does not change exactly the first-preview paths')
        if morro:
            # The attended Morro stage still checks the actual PR commit. Before exporting even
            # local files, reproduce the paired index and require the complete Morro data change.
            def before(path):
                return subprocess.check_output(['git', '-C', str(tree), 'cat-file', 'blob', f'{base}:{path}'])

            retained = previous_chart.verify(tree, region, changed, before, lambda path: (tree / path).read_bytes())
            if changed - {'dist/sources.html'} != controller.DATA_PATHS | retained:
                raise ValueError('Morro requires a complete paired replacement with only its own data')
        paths = changed
        git(tree, 'diff', '--cached', '--check')
        result = Path(scratch) / 'result'
        result.mkdir(mode=0o700)
        for path in sorted(paths):
            target = result / 'overlay' / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(tree / path, target)
        hashes = {path: receipts.sha256_file(result / 'overlay' / path) for path in sorted(paths)}
        assets = result / 'draft-assets'
        draft = controller.prepare_assets(tree / ptr, hashes[ptr], review.parents[2] / 'layers/public', assets, region)
        manifest = json.loads((assets / controller.ASSET_MANIFEST).read_bytes())
        record = {'mode': 'offline; no candidate PR, upload or release', 'protected_base': base,
                  'region': region, 'envelope': pin, 'paths': hashes, 'draft': draft,
                  'objects': {name: receipts.sha256_file(assets / name) for name in manifest['assets']}}
        (result / 'assembly.json').write_text(json.dumps(record, indent=2, sort_keys=True) + '\n', encoding='utf-8')
        # Claim the final name exclusively; the receipt appears only after both directories.
        out.mkdir(mode=0o700)
        for name in ('overlay', 'draft-assets', 'assembly.json'):
            (result / name).rename(out / name)
    return record


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--controller', type=Path, default=ROOT)
    parser.add_argument('--base', required=True)
    parser.add_argument('--region', required=True)
    parser.add_argument('--envelope', type=Path, required=True)
    parser.add_argument('--envelope-sha256', required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--replace', action='store_true',
                        help='replace a served pointer AND its contours (a fine rebuild of a served contour region)')
    parser.add_argument('--retain-previous', action='store_true',
                        help='bind the previous reviewed feet chart to a complete metre replacement')
    args = parser.parse_args(argv)
    try:
        record = assemble(args.controller, args.base, args.region, args.envelope, args.envelope_sha256, args.out,
                          args.replace, retain_previous=args.retain_previous)
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError, sources.RegisterError) as exc:
        print(f'FIRST CENTRAL PREVIEW REFUSED: {exc}', file=sys.stderr)
        return 2
    print(json.dumps(record, sort_keys=True))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
