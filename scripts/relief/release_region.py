#!/usr/bin/env python3
"""Lead-only regional release operator. Read-only unless --apply is given."""
from __future__ import annotations

import argparse
import contextlib
import csv
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
from tempfile import TemporaryDirectory
from typing import Literal, overload
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'src'))
from skippercast.relief import envelope as review_chain, package, stage_transport as transport  # noqa: E402
from skippercast.relief import previous_chart, stage_regions  # noqa: E402

REPO = transport.REPOSITORY
API = f'repos/{REPO}'
WEB = f'https://github.com/{REPO}'
STAGE_DOMAIN = 'g4651.workers.dev'
LEGACY_STAGE = f'https://skippercast-central-stage.{STAGE_DOMAIN}'
HOME = Path.home() / 'agent-work'
SCOPE = HOME / 'modes/RELIEF-PUBLISH-SCOPE'
CLAIM = HOME / 'astra-scratch/pr_claim.sh'
VERDICTS = HOME / 'reports/reviews/VERDICTS.tsv'
TRANSPORT_HOLD = 'hold: relief transport pending'
SHA = re.compile(r'[0-9a-f]{40}')
REVIEWER = 'codex-reviewer'
HERMES_ROOT = Path.home() / '.hermes'
R8_DB_PATH = Path('kanban/boards/skippercast/kanban.db')
# The installed reader (#4488) keeps the live feet chart when the metre chart reads too sparse at a camera.
# R8 t_a8784534 (Morro first-390, z18): the reader swapped a short 45 m line for longer unlabelled feet lines; with no
# ft label in view, the depth sheet hits are what show which chart it drew (one source: watchReference switches it).
FEET_FALLBACK = ('The installed reader may draw the retained feet chart (depth-reference.geojson, byte-equal to the '
                 'live chart) instead of the metre chart: a preview image whose lines carry ft labels drew that '
                 'chart, so judge it against the live feet chart (any live feet line it does not draw is a loss), '
                 'not against the metre data. Where no ft label is in view, the '
                 'depth sheet decides: the reader draws one chart at a time (web/map/contour-reference.ts '
                 'watchReference switches the one data source; a fourfold longer feet line, or a twofold longer one '
                 'that spans the opening, replaces sparse metre lines), so an image the depth-hits feet list names '
                 '(continuous ink along the feet lines, none along any metre line) drew the retained feet chart too. '
                 'Scattered feet hits do not show which chart was drawn.')
FEET_DRAWN = ('drew the retained feet chart (ft labels, or named in the depth-hits feet list: continuous feet ink, '
              'no metre ink)')
# Terra RETURN on #4574: a changed pixel within 2 px of a long feet line gives that level a small map above 0, so the
# hits name the feet chart only when every feet line in view is inked along nearly all of its uncovered length.
FEET_INK, FEET_SEEN_PX, FEET_LONG_PX = 0.9, 20, 100
# Captain ruling (a), AGE-3459 4724472b: the reviewed metre style (#4238) has no labels, and the reader draws a line
# only inside its zoom range (web/map/depth-contours.ts visibleAt at floor(zoom)); neither is a loss.
METRE_DRAWN = ('Metre lines are thinner, lighter and unlabelled by design (#4238). A missing label is not a loss; a '
               'loss is a shipped metre line in view, in its zoom range, that the preview does not draw. Zoom range: '
               'the reader draws a metre line only where properties.minzoom <= floor(camera zoom) and, when '
               'properties.maxzoom is set, floor(camera zoom) < maxzoom (web/map/depth-contours.ts visibleAt); a '
               'shipped line outside its zoom range is not drawn by design, not a loss.')
# #4546 RETURN: a blank view is a metre loss only with an in-range shipped metre line in view. A metre miss makes the
# installed reader draw the retained feet chart (web/map/contour-reference.ts watchReference), so judge it as feet.
BLANK_VIEW = ('Where every shipped metre line in view is outside its zoom range, a blank metre chart is by design, '
              'not a metre loss; the installed reader takes that metre miss as its cue to draw the retained feet '
              'chart, so judge such a view by the feet rule that follows: a preview left blank there while live '
              'draws feet lines is a loss of those feet lines.')


class Refusal(ValueError):
    pass


def require(ok, message):
    if not ok:
        raise Refusal(message)


@overload
def command(*args: str, allow_missing: Literal[False] = False) -> bytes: ...


@overload
def command(*args: str, allow_missing: Literal[True]) -> bytes | None: ...


def command(*args, allow_missing=False):
    result = subprocess.run(args, cwd=ROOT, capture_output=True, timeout=600)
    if allow_missing and result.returncode == 1 and result.stderr.strip() == b'release not found':
        return None
    require(result.returncode == 0, f'{args[0]} {args[1]} failed (exit {result.returncode}); reconcile before retry')
    return result.stdout


def gh(*args):
    return json.loads(command('gh', *args))


def scope():
    try:
        allowed = SCOPE.read_bytes() in (b'ALL', b'ALL\n') and not SCOPE.is_symlink()
    except OSError:
        allowed = False
    require(allowed, 'RELIEF-PUBLISH-SCOPE must be exactly ALL; no release actions taken')


def check_r8_board():
    # A fenced worker can use its DB pin while a lead CLI can use --board.
    # Require both possible destinations to agree, regardless of precedence.
    pin = os.environ.get('HERMES_KANBAN_DB', '').strip()
    board_home = os.environ.get('HERMES_KANBAN_HOME', '').strip()
    profile_home = os.environ.get('HERMES_HOME', '')
    expected = (HERMES_ROOT / R8_DB_PATH).resolve()
    if pin:
        require((ROOT / Path(pin).expanduser()).resolve() == expected,
                'inherited Hermes database is not the SkipperCast R8 board')
    if board_home:
        database = ROOT / Path(board_home).expanduser() / R8_DB_PATH
    else:
        # On this host, standard profiles share the same board root. Do not
        # infer a board from a custom Hermes root, even with a matching pin.
        require(not profile_home or (ROOT / profile_home).resolve().is_relative_to(HERMES_ROOT.resolve()),
                'inherited Hermes home does not establish the SkipperCast R8 board')
        database = HERMES_ROOT / R8_DB_PATH
    require(database.resolve() == expected,
            'inherited Hermes database is not the SkipperCast R8 board')


def blob(commit, path):
    return command('git', 'show', f'{commit}:{path}')


def served(origin, path):
    agent = f'SkipperCast-Release/1.0 Python-urllib/{sys.version_info.major}.{sys.version_info.minor}'
    request = Request(origin + '/' + path, headers={'Cache-Control': 'no-cache', 'User-Agent': agent})
    try:
        with urlopen(request, timeout=30) as response:
            require(response.url == request.full_url, 'unexpected preview redirect')
            data = response.read(32 * 1024 * 1024 + 1)
    except HTTPError as error:
        error.close()
        raise Refusal(f'preview read refused: {path} (HTTP {error.code})') from None
    require(len(data) <= 32 * 1024 * 1024, 'preview response too large')
    return data


def pull(args):
    pr = gh('pr', 'view', str(args.pr), '-R', REPO, '--json',
            'headRefOid,baseRefName,headRepository,state,isDraft,labels,comments,mergeable')
    require(pr['headRefOid'] == args.head and pr['baseRefName'] == 'main'
            and (pr['headRepository'] or {}).get('nameWithOwner') == REPO and pr['state'] == 'OPEN',
            'PR must be open and at the pinned same-repository main candidate')
    labels = {item['name'].lower() for item in pr['labels']}
    others = labels - {TRANSPORT_HOLD}
    require(not any(word in label for label in others for word in ('hold', 'blocked', 'do not merge', 'do-not-merge'))
            and not any(c['body'].lstrip().upper().startswith(('HOLD', 'G HOLD', 'DO NOT MERGE'))
                        for c in pr['comments']), 'PR is held; leave it alone')
    return pr, labels


def preview(args, pointer_bytes, pointer):
    facts = stage_regions.read(args.region, ROOT)
    morro = args.region == 'morro-bay'
    if morro:
        require(facts == stage_regions.StageRegion('morro', 'fit-whole-line', False),
                'need the dedicated Morro preview declaration')
    elif facts is None or facts.group != 'central':
        raise Refusal('need a declared Central preview region')
    site = 'Morro' if morro else 'Central'
    workflow = 'stage-preview.yml' if morro else 'central-stage-preview.yml'
    run_path = f'{API}/actions/runs/{args.preview_run}'
    run = gh('api', run_path)
    require((run['event'], run['path'], run['head_branch'], run['conclusion']) == (
        'workflow_dispatch', f'.github/workflows/{workflow}', 'main', 'success'),
        f'need a successful {site} preview dispatched from main')
    artifacts = gh('api', f'{run_path}/artifacts')['artifacts']
    suffix = f'{args.region}-{args.head}'
    legacy = f'central-stage-preview-{suffix}'
    names = {f'morro-stage-preview-{args.head}'} if morro else {f'central-region-preview-{suffix}', legacy}
    matches = [item for item in artifacts if item['name'] in names]
    require(len(matches) == 1 and matches[0]['expired'] is False,
            'preview receipt does not bind this region and full candidate')
    # Preserve current custody and R8 bindings for old runs, not a fallback on read failure.
    worker, _ = stage_regions.stage_target(args.region, facts)
    origin = LEGACY_STAGE if matches[0]['name'] == legacy else f'https://{worker}.{STAGE_DOMAIN}'

    def current():
        return json.loads(served(origin, 'deploy.json'))['commit'] == args.head

    require(current(), f'{site} no longer serves this candidate')
    require(served(origin, f'catalog/relief/{args.region}.json') == pointer_bytes, 'served preview pointer differs')
    prefix = f'regions/{args.region}/'

    def checked(name):
        data = served(origin, prefix + name)
        require(data == blob(args.head, 'dist/' + prefix + name), f'preview {name} differs')
        return data

    try:
        index = package.decode_document(checked('region.json'))
        if morro:
            require('contour_reference' in index, 'Morro replacement must retain the previous chart')
        previous_chart.readback_charts(args.region, index, pointer, checked)
    except Refusal:
        raise
    except (KeyError, TypeError, ValueError, AttributeError) as exc:
        raise Refusal('invalid preview chart offer') from exc
    require(current(), f'{site} changed during preview readback')
    return origin


def approval_line(args, pointer):
    return f'APPROVED release {args.region} envelope={pointer["envelope_sha256"]}'


# The first Central preview stamps these from source review (central_preview_assets.derivatives).
CONTOUR_STAMP = ('review_expires', 'review_days')
CONTOUR_FILES = (('depth-contours.geojson', 'contours.geojson'),
                 ('depth-contours-overview.geojson', 'contours-overview.geojson'))


def main_commit():
    """Hosted main, not the local origin/main ref (which can be stale); its commit must be in this clone."""
    main = gh('api', f'{API}/git/ref/heads/main')['object']['sha']
    require(isinstance(main, str) and SHA.fullmatch(main), 'hosted main does not resolve to a commit')
    try:
        command('git', 'cat-file', '-e', f'{main}^{{commit}}')
    except Refusal:
        raise Refusal(f'hosted main {main} is not in this clone; git fetch origin, then retry') from None
    return main


COLLECTOR = 'scripts/relief/review-chart.mjs'
SETUP = 'SETUP (not a finding)'
SETUP_LINE = f'REFUSED: {SETUP}:'  # how main() prints a ready_checkout() refusal; the R8 body names this exact prefix


def ready_checkout(path):
    """The checkout whose review-chart.mjs --verify checks the chart views: hosted main's verifier, frozen dependencies.

    R8 reviewers picked their own checkouts: Santa Cruz t_6ef17876 ran a pre-#4537 verifier (other camera) and
    Fort Bragg t_a9b7d9ba had no @playwright/test (AGE-3460 30ceab41, AGE-3464 547d7377). Either is a setup
    problem, so refuse it as one before --verify instead of letting it read as a chain finding."""
    require(path, f'{SETUP}: --chart-views needs --checkout PATH, the absolute path of a SkipperCast checkout whose '
                  f'{COLLECTOR} is hosted main\'s and whose frozen node_modules are installed')
    require(Path(path).is_absolute(), f'{SETUP}: --checkout must be an absolute path')
    root = Path(path).resolve()
    main = main_commit()
    try:
        verifier = (root / COLLECTOR).read_bytes()
    except OSError:
        verifier = None
    require(verifier == blob(main, COLLECTOR),
            f'{SETUP}: {root}/{COLLECTOR} is not hosted main {main[:12]}\'s; in that checkout git fetch origin and '
            f'git checkout --detach {main[:12]}, or name another checkout')
    require((root / 'node_modules/@playwright/test/package.json').is_file(),
            f'{SETUP}: {root} has no frozen node_modules (@playwright/test missing); install them there or name '
            'another checkout')
    return root


def unchanged_contours(args):
    """R8 line when the candidate's dist contour pair is byte-identical to hosted main's, else ''."""
    main = main_commit()
    lines = []
    for staged_name, _ in CONTOUR_FILES:
        path = f'dist/regions/{args.region}/{staged_name}'
        try:
            staged_raw, main_raw = blob(args.head, path), blob(main, path)
        except Refusal:
            return ''
        if staged_raw != main_raw:
            return ''
        lines.append(f'regions/{args.region}/{staged_name} (SHA-256 {hashlib.sha256(staged_raw).hexdigest()})')
    # No main SHA here: the body (and so the R8 card) stays the same while main moves without touching the
    # pair, and run() re-derives this line against hosted main again right before publication.
    return ('Contours (release_region.py checked against hosted main when filed and again before publication): '
            'unchanged from main: ' + '; '.join(lines)
            + '. This PR does not change the served contours; local layers/contours is QA evidence, not shipped.\n')


def contour_lines(args, pointer):
    """Staged contour pair = main's (unchanged) or local layers/contours except the preview's expiry stamp."""
    if (pointer.get('style') or {}).get('contours') is None:
        return ''
    unchanged = unchanged_contours(args)
    if unchanged:
        return unchanged
    lines = []
    for staged_name, local_name in CONTOUR_FILES:
        staged_raw = blob(args.head, f'dist/regions/{args.region}/{staged_name}')
        local_path = args.out / args.region / 'layers' / 'contours' / local_name
        require(local_path.is_file(), f'local layers/contours/{local_name} is missing')
        local_raw = local_path.read_bytes()
        staged, local = json.loads(staged_raw), json.loads(local_raw)
        stamp = {key: staged['provenance'].pop(key) for key in CONTOUR_STAMP if key in staged['provenance']}
        require(staged == local and not set(CONTOUR_STAMP) & set(local['provenance']),
                f'staged {staged_name} differs from local layers/contours/{local_name} beyond the expiry stamp')
        stamped = ' and '.join(f'provenance.{key}={json.dumps(value)}' for key, value in stamp.items())
        lines.append(f'regions/{args.region}/{staged_name} (SHA-256 {hashlib.sha256(staged_raw).hexdigest()}) = '
                     f'layers/contours/{local_name} (SHA-256 {hashlib.sha256(local_raw).hexdigest()})'
                     + (f' plus only {stamped}' if stamped else ''))
    return ('Contours (release_region.py checked; compare by content, not bytes): '
            + '; '.join(lines) + '. The preview stamps only the source-review expiry fields '
            '(scripts/relief/central_preview_assets.py); any other difference is a finding.\n')


def chart_levels(args):
    """R8 line naming the shipped line levels: a wider metre step draws fewer lines than feet by design."""
    def levels(name, key):
        doc = json.loads(blob(args.head, f'dist/regions/{args.region}/{name}'))
        values = {row['properties'][key] for row in doc['features'] if key in (row.get('properties') or {})}
        require(values, f'{name} at the candidate has no {key} lines')
        return ', '.join(format(value, 'g') for value in sorted(values))

    return (f'Line levels in the shipped files (release_region.py read them from dist/ at the candidate): metre chart '
            f'{levels("depth-contours.geojson", "depth_m")} m; retained feet chart '
            f'{levels("depth-reference.geojson", "depth_ft")} ft. Where the metre steps are wider than the feet steps '
            '(e.g. 5 m = 16.4 ft against 10 ft), the metre chart has fewer lines than the live feet chart at the same '
            'camera; fewer lines than feet is the reviewed level set, not a loss. Judge the preview against the '
            'shipped metre data instead: a loss is any metre line the shipped data has in view, in its zoom range, '
            'that the preview image does not draw, including a partial loss (for example three shipped lines in '
            'view and one drawn), or a blank preview where the shipped data has a metre line in view and in its '
            f'zoom range. {METRE_DRAWN} {BLANK_VIEW} {FEET_FALLBACK}\n')


def chain_lines(args, origin, envelope, tag, reference):
    """R8 lines with the chain facts this script verified read-only; the reviewer is read-only too."""
    draft = tag.replace('relief-', 'relief-preview-', 1)
    rows = '\n'.join('\t'.join(map(str, row)) for row in sorted(reference))
    rerun = ['python', '-B', 'scripts/relief/release_region.py', '--region', args.region, '--pr', str(args.pr),
             '--head', args.head, '--preview-run', str(args.preview_run), '--out', str(args.out)]
    ready = ''
    if getattr(args, 'chart_views', None):
        rerun += ['--chart-views', args.chart_views, '--checkout', args.checkout]
        ready = (f' Its --verify runs {COLLECTOR} from the operator\'s ready checkout {args.checkout}, which had '
                 f'hosted main\'s {COLLECTOR} and installed @playwright/test when filed; use it read-only. A line that '
                 f'starts with "{SETUP_LINE}" names a checkout problem, however often it repeats: it is neither a '
                 'chain finding nor a verified chain, so report it as a limitation and ask the operator for a ready '
                 'checkout.')
    return (f'Chain (release_region.py checked read-only when filed and again before publication): {envelope} '
            f'(SHA-256 {hashlib.sha256(envelope.read_bytes()).hexdigest()}) verifies every layer and QA pin and names '
            f'the envelope and release SHA-256 of this pointer; the local release inventory equals the hosted draft '
            f'release {draft}: {len(reference)} assets, SHA-256 {hashlib.sha256(rows.encode()).hexdigest()} of the '
            f'name<TAB>size<TAB>digest lines (gh release view {draft} -R {REPO} --json assets; digest exactly as gh '
            'prints it, "sha256:<hex>"; lines sorted, joined by one newline, no trailing newline). '
            f'{origin}/deploy.json named commit {args.head} before and after the served pointer, region.json and '
            'chart files were read, and each equals its dist/ blob at the candidate. Re-derive any of these read-only; '
            'a mismatch is a finding. All of them in one read-only step: git fetch origin, then from a SkipperCast '
            'checkout at hosted main that contains the candidate, with its frozen node_modules already installed '
            '(installing them is the operator\'s step, not the reviewer\'s), run '
            f'{shlex.join(rerun)} (no --apply: it writes nothing and ends "Preview readback, local release and draft '
            'inventory match. No writes."; the review-chart.mjs --verify it runs for --chart-views starts no browser '
            'and writes no file, so it is allowed). Any REFUSED line is a finding if a second run repeats it; one '
            'that clears on that rerun was a network or transport error (for example SSLError or a timeout), not a '
            f'chain finding.{ready}\n')


def chain_receipt(args):
    """R8 line with r8_chain_receipt.py's last line, run read-only at filing; refuse a chain that does not pass."""
    if __package__:
        from . import r8_chain_receipt as receipt_script
    else:
        import r8_chain_receipt as receipt_script
    argv = ['--region', args.region, '--head', args.head, '--out', str(args.out), '--preview-run', str(args.preview_run)]
    printed = io.StringIO()
    with contextlib.redirect_stdout(printed):
        status = receipt_script.main(argv)
    lines = printed.getvalue().splitlines()
    failures = [line for line in lines if line.startswith('FAIL ')]
    failed = [line.split(':', 1)[0].removeprefix('FAIL ') for line in failures]
    # Print each FAIL line with its detail: only the detail tells a transport error (rerun once) from a chain fault.
    require(status == 0 and lines and lines[-1].startswith('CHAIN PASS '),
            f'R8 chain receipt does not pass (FAIL: {", ".join(failed) or "no last line"}); run '
            'scripts/relief/r8_chain_receipt.py with the same inputs and fix the chain before filing'
            + ''.join(f'\n  {line[:300]}' for line in failures))
    rerun = shlex.join(['python', '-B', 'scripts/relief/r8_chain_receipt.py', *argv])
    return (f'Chain receipt (replaces re-hashing the chain by hand): from the same checkout, run {rerun} (read-only, '
            f'writes nothing; it re-derives every pin above). When filed it printed {len(lines) - 1} OK lines and '
            f'ended with exactly: {lines[-1]}. Any FAIL line or a different last line is a finding, unless the FAIL '
            'names a network or transport error and clears on a second run.\n')


def chart_instructions(args, pointer, origin, pin):
    """The writer collects images. Only the independent reviewer can evaluate them."""
    folder = getattr(args, 'chart_views', None)
    paired = (pointer.get('previous') and (pointer.get('style') or {}).get('contours')
              and 'contour_reference' in package.decode_document(blob(args.head, f'dist/regions/{args.region}/region.json')))
    if not paired:
        require(folder is None, '--chart-views requires a paired chart')
        return ''
    collector = ('node', COLLECTOR)
    inputs = (args.region, origin, args.head, pin)
    if folder is None:
        message = ('Attended operator: collect offline comparison views for independent inspection from installed '
                   'main with frozen dependencies. The command checks mapgate automatically. On WAIT retry later. '
                   'Keep the private directory and repeat with --chart-views DIRECTORY.\n'
                   + ' '.join((*collector, *inputs)) + '\n')
        require(not getattr(args, 'apply', False), message)
        return message
    require(re.fullmatch(r'/tmp/review-chart-[a-zA-Z0-9]{6}', folder), 'expected a private review-chart directory')
    checkout = ready_checkout(getattr(args, 'checkout', None))
    try:
        digest = command('node', str(checkout / COLLECTOR), '--verify', folder, *inputs).decode().strip()
    except Refusal:
        raise Refusal('cannot verify chart views against current live and preview inputs; inspect before retrying') from None
    require(re.fullmatch('[a-f0-9]{64}', digest), 'missing verified chart manifest digest')
    same_reader(folder, digest)
    return chart_levels(args) + layers_bands(folder, digest) + geometry_sheets(folder, digest) + (
        f'Read-only evidence collected by the attended operator using review-chart.mjs: {folder}/views.json '
        f'(SHA-256 {digest}). Verify this digest and every PNG hash. Open and inspect all 26 images in that '
        'directory with a read-only image viewer. Compare live and preview at the same camera for First and Boat '
        'offline before, during and after Layers, plus desktop without onboarding. Report losses and any '
        'difference in reader hashes. Do not start a browser, run the '
        'collector or create files. Report inaccessible or insufficient evidence as a finding. The images and '
        'hashes are inputs only. Make your own decision.\n'
    )


def same_reader(folder, digest):
    """Views from two different depth readers do not compare one chart, so they are never filed (AGE-3460 c4faa9ab).

    A head whose preview predates a live reader change (#4522) serves the old reader; --verify still passes for
    views collected after that change, because they pin the current, different pair."""
    raw = (Path(folder) / 'views.json').read_bytes()
    require(hashlib.sha256(raw).hexdigest() == digest, 'chart manifest changed after verification')
    readers = json.loads(raw).get('readers') or {}
    live, stage = readers.get('live'), readers.get('preview')
    require(isinstance(live, str) and re.fullmatch('[a-f0-9]{64}', live) and live == stage,
            f'live and preview serve different depth readers (live {str(live)[:8]}, preview {str(stage)[:8]}); '
            'once hosted main with the live reader is served, merge it into the head with sign-off, dispatch a '
            'new preview and recollect the views')


def layers_bands(folder, digest):
    """R8 line with each Layers image's visible chart band, so a covered image is not read as missing evidence."""
    raw = (Path(folder) / 'views.json').read_bytes()
    require(hashlib.sha256(raw).hexdigest() == digest, 'chart manifest changed after verification')
    bands = [f'{row["file"].removesuffix(".png")} {format(row["ui"]["bottom"] - row["ui"]["top"], "g")}'
             for row in json.loads(raw)['images'] if '-layers-' in row['file']]
    require(bands, 'chart manifest has no Layers images')
    return ('Layers band (CSS px of chart visible between the top bar and the raised sheet, views.json '
            f'ui.bottom - ui.top): {"; ".join(bands)}. A band of 0 px or less is fully covered and cannot show a '
            'loss by itself (judge that camera on its chart and return images). In a visible band, judge the '
            'preview against the shipped metre data, as in the line-levels rule: any shipped metre line in the band, '
            'in its zoom range, that the preview band does not draw is a loss (a missing label is not), including a '
            'partial loss and one with no live feet line '
            'at that place; a live feet line with no metre line at the same place is the level-set difference, not '
            'a loss. A band whose lines carry ft labels, or that the depth-hits feet list names, drew the '
            'retained feet chart (see the line-levels rule): '
            'judge it against the live feet lines in that band. Report insufficient Layers evidence only if no '
            'visible Layers band has a shipped metre line in view.\n')


def geometry_sheets(folder, digest):
    """R8 lines naming the line-to-geometry sheets review-chart.mjs adds (R8 t_082d4067 / t_b9735861 asked for them)
    and its Depth on-minus-off sheets (R8 t_e6ec83f1 / t_8d608cb7 / t_076caf00: faint strokes vs relief shading)."""
    raw = (Path(folder) / 'views.json').read_bytes()
    require(hashlib.sha256(raw).hexdigest() == digest, 'chart manifest changed after verification')
    manifest = json.loads(raw)
    sheets, depth = manifest.get('sheets'), manifest.get('depth')
    # Views collected before #4552/#4556 have none of these, and --verify still accepts them; a card filed on them
    # carries no sheet evidence, whose absence R8 RETURNed (t_e6ec83f1, t_8d608cb7; AGE-3460 8508ebc4).
    missing = [name for name, absent in (
        ('*-geo.png line-to-geometry sheets', sheets is None),
        ('*-cover.png cover photographs', not all('cover' in row for row in manifest.get('images') or [{}])),
        ('*-off-*.png Depth-off images', manifest.get('off') is None),
        ('*-depth.png Depth on-minus-off sheets', depth is None)) if absent]
    require(not missing, f'{SETUP}: {folder} was collected by an older review-chart.mjs and has no '
                         f'{", ".join(missing)}; collect again from the --checkout (hosted main) with no view '
                         'argument and pass the new directory')
    return (f'Line-to-geometry sheets: {len(sheets)} files *-geo.png in that directory, each listed with its SHA-256 '
            'in views.json sheets (verified with the images). A sheet shows one image\'s chart opening three times: '
            'as captured (left), contrast-stretched so faint ink shows (middle; the stretch draws nothing new), and '
            'stretched with the shipped lines the reader keeps at that zoom drawn 1 px on top (right). On '
            'preview sheets magenta is the metre chart (lines in their zoom range only) and cyan the retained feet '
            'chart; on live sheets yellow is the served feet chart. views.json gives the px of line per level inside '
            'the opening. A camera model places the lines (Web Mercator, 512 px tiles at the app zoom minus 1, centre '
            'from the chart host\'s open-band padding), so first check the fit on the live sheets: yellow should lie '
            'on the live feet ink. Then compare each magenta line with the middle panel: ink along it is a drawn metre '
            'line, and a magenta line in open chart (not under a control) with no ink along it is a loss, unless that '
            f'image {FEET_DRAWN}, which is judged on the cyan lines by the feet rule. The '
            'sheets are an aid for reading faint, unlabelled metre lines; the screenshots stay the evidence.\n') + (
        f'Cover photographs: right after each of the {len(manifest["images"])} views the collector stacked a magenta '
        'layer directly above the map canvas and photographed the page again (files *-cover.png, each SHA-256 in '
        'views.json images cover, verified with the images). Where that photograph is still magenta the screenshot '
        'shows the chart; every other pixel is covered by a control, notice, card, marker or panel. The geo and depth '
        'sheets draw the shipped lines on uncovered chart pixels only, so a line that stops at a panel edge runs on '
        'under the panel and is not missing there. views.json sheets under gives, per chart, the share of its line in '
        'the opening that runs under a cover. A level whose line lies wholly under covers cannot be checked at this '
        'camera, which is not a loss.\n') + (
        f'Depth on-minus-off sheets: {len(depth)} files *-depth.png, each listed with its SHA-256 in views.json depth '
        f'(verified with the images). For each, the collector photographed the same page again after switching the '
        f'rail\'s Depth lines off ({len(manifest["off"])} files *-off-*.png in views.json off, verified the same way; '
        'on phones the chart image pairs with the return image taken with Depth lines off, which has the same '
        'camera, detent and opening). Relief shading, land and water are identical in both photographs, so the dark '
        'pixels of a depth sheet are exactly what the depth lines drew (lines and any labels), however faint they '
        'are on the screenshot. Unchanged pixels are a pale grey ghost of the photograph, so controls and notices '
        'over the chart stay recognisable; under them no line can show. The right panel draws the same shipped '
        'lines as the geo sheets, half-transparent and on uncovered chart pixels only: over ink they read dark, over '
        'unchanged chart pixels pale. views.json depth hits gives per level map, the share of its projected line on '
        'uncovered chart pixels inside the chart host with ink within 2 px (null when none of it is uncovered), and '
        'under, the share of that line under a cover. '
        'Check the fit on the live depth sheets first, then read each magenta line: dark along it is a drawn metre '
        'line, and a magenta line that stays pale is a loss, unless '
        f'that image {FEET_DRAWN}, judged on the cyan lines by the feet rule. '
        f'Depth-hits feet list (preview images that drew the retained feet chart): '
        f'{"; ".join(feet_chart_views(depth)) or "none"}. An image is named only when every feet level with at least '
        f'{FEET_SEEN_PX} px of uncovered line in the opening has map {FEET_INK} or more, one of them over at least '
        f'{FEET_LONG_PX} px, and no metre level has map above 0. Feet hits short of that, such as a few changed '
        'pixels near a long feet line, do not show which chart was drawn: there only ft labels show the feet chart, '
        'and otherwise a magenta line in open chart with no ink stays a loss. The depth '
        'sheets are an aid; the screenshots stay the evidence.\n')


def feet_chart_views(depth):
    """Preview depth sheets whose hits show the retained feet chart: continuous ink along every feet line in view
    (map >= FEET_INK on each with FEET_SEEN_PX uncovered px, one over FEET_LONG_PX) and no ink on any metre line.

    R8 t_a8784534 (Morro first-390 z18): 130/140 ft map 1, 45 m map 0, no ft label in view. Rows without hits
    (views before #4556) name nothing."""
    shown = []
    for row in depth:
        hits, px = row.get('hits') or {}, (row.get('px') or {}).get('feet') or {}
        seen = {}
        for label, hit in (hits.get('feet') or {}).items():
            uncovered = (px.get(label) or 0) * (1 - (hit.get('under') or 0))
            if hit.get('map') is not None and uncovered >= FEET_SEEN_PX:
                seen[label] = (hit['map'], uncovered)
        metre = [hit.get('map') or 0 for hit in (hits.get('metre') or {}).values()]
        if (seen and all(share >= FEET_INK for share, _ in seen.values())
                and any(uncovered >= FEET_LONG_PX for _, uncovered in seen.values()) and not any(metre)):
            shown.append(row['file'].removesuffix('-depth.png'))
    return shown


def review_request(args, pointer_bytes, pointer, origin, contours='', chain=''):
    pin = hashlib.sha256(pointer_bytes).hexdigest()
    envelope = pointer['envelope_sha256']
    title = f'[R8] {args.region} #{args.pr} @{args.head} run {args.preview_run}'
    verdict = approval_line(args, pointer)
    visual = chart_instructions(args, pointer, origin, pin)
    browser = '' if visual else (
        'Chart browser: foreground the tab first (e.g. CDP Page.bringToFront) and check document.visibilityState '
        'is "visible" (a hidden tab draws no frames, so the chart stays gray at "Loading the map"), then zoom out '
        'or pan until the coast shows (the opening camera can sit over water past the relief). '
    )
    body = (
        f'Independent artifact review only. PR: {WEB}/pull/{args.pr}\n'
        f'Candidate: {args.head}\nPointer SHA-256: {pin}\nEnvelope SHA-256: {envelope}\n'
        f'Preview: {WEB}/actions/runs/{args.preview_run}\nStage: {origin}/map?region={args.region}&layers=seafloor\n'
        f'Local review root: {args.out}/{args.region} (generation {pointer["generation"]}).\n'
        f'{contours}{chain}'
        'If region.json has contour_reference, check depth-reference.geojson and depth-reference-overview.geojson '
        'against the prior full and overview charts. Check the two sets of credits and units, and compare offline '
        'on both phones including Layers raised at the same camera. Report any newly empty view.\n'
        f'{visual}'
        'Verify the chain and all layers, compare staged public objects to the draft, and verify Sources and '
        'phone/desktop Chart (including contours if pinned and not for navigation). '
        f'{browser}Confirm the live preview '
        'commit before and after reading it. Do not print signed links or write any release files or settings.\n'
        f'Put exactly this line in your completed run summary if it all passes: {verdict}\n'
        'Otherwise return numbered findings; do not include an approval line.'
    )
    return title, body, verdict


def authenticate(doc, title, body, verdict):
    task = doc['task']
    require(task['assignee'] == REVIEWER and task['title'] == title and task['body'] == body,
            'R8 card does not bind these exact inputs and reviewer')
    if task['status'] in ('todo', 'ready', 'running'):
        return None
    runs = doc['runs']
    require(task['status'] == 'done', f'R8 {task["id"]} is {task["status"]}, not done; read its block reason or '
                                      f'findings (hermes kanban --board skippercast show {task["id"]})')
    require(runs, 'R8 is not complete; inspect its findings')
    latest = max(runs, key=lambda row: row['id'])
    summary = (latest['summary'] or '').splitlines()
    require(latest['profile'] == REVIEWER and latest['status'] == 'done' and latest['outcome'] == 'completed'
            and summary.count(verdict) == 1 and not any(line.lstrip().startswith('RETURN') for line in summary),
            'latest independent R8 run did not approve this exact envelope')
    return latest['id']


def code_gate(args):
    pr, labels = pull(args)
    require(TRANSPORT_HOLD in labels and not pr['isDraft'] and pr['mergeable'] == 'MERGEABLE',
            'need a ready candidate with the dedicated transport hold to prevent premature merge')
    checks = gh('pr', 'checks', str(args.pr), '-R', REPO, '--required', '--json', 'name,state')
    required = gh('api', f'{API}/branches/main/protection/required_status_checks')['contexts']
    require(required and set(required) <= {c['name'] for c in checks}
            and all(c['state'] in ('SUCCESS', 'SKIPPED') for c in checks)
            and any(c['state'] == 'SUCCESS' for c in checks), 'required PR CI is not green')
    with VERDICTS.open(newline='', encoding='utf-8') as file:
        reader = csv.reader(file, delimiter='\t')
        require(next(reader, None) == 'repo pr head verdict reviewer model time link'.split(), 'invalid code verdict index')
        latest = None
        for row in reader:
            require(len(row) == 8 and all(row) and row[3] in ('APPROVED', 'RETURN'), 'invalid code verdict record')
            if [row[0].lower(), *row[1:3]] == [REPO.lower(), str(args.pr), args.head]:
                latest = row[3]
    require(latest == 'APPROVED', 'need independent code APPROVED at this full PR head')
    pr, labels = pull(args)
    require(TRANSPORT_HOLD in labels and not pr['isDraft'] and pr['mergeable'] == 'MERGEABLE',
            'candidate review state changed during gate checks')
    returned = False
    for row in pr['comments']:
        text = row['body'].lstrip()
        if text.startswith(f'RETURN at {args.head}'):
            returned = True
        elif text.startswith(f'APPROVED at {args.head}'):
            returned = False
    require(not returned, 'exact-head code review has an unresolved RETURN')


def release_view(tag):
    raw = command('gh', 'release', 'view', tag, '-R', REPO, '--json',
                  'tagName,isDraft,isPrerelease,targetCommitish,assets,body', allow_missing=True)
    return json.loads(raw) if raw is not None else None


def inventory(release):
    rows = release['assets']
    names = {row['name'] for row in rows}
    require(len(names) == len(rows) and bool(rows) and all(row['state'] == 'uploaded' for row in rows),
            'hosted inventory missing, duplicated or incomplete')
    return {(row['name'], row['size'], row['digest']) for row in rows}


def staged_inventory(files):
    rows = set()
    for path in files:
        with path.open('rb') as data:
            digest = hashlib.file_digest(data, 'sha256').hexdigest()
        require(path.name.startswith(digest + '.'), 'staged asset name differs from its digest')
        rows.add((path.name, path.stat().st_size, f'sha256:{digest}'))
    return rows


def check_tag(tag, head):
    ref = f'refs/tags/{tag}'
    result = command('git', 'ls-remote', '--refs', WEB + '.git', ref).decode().strip()
    require(result in ('', f'{head}\t{ref}'), 'tag already points at another commit; do not retag')


def ensure_release(args, tag, files, expected, note, recheck):
    release = release_view(tag)
    if release is None:
        check_tag(tag, args.head)
        recheck()
        command('gh', 'release', 'create', tag, '-R', REPO, '--target', args.head, '--draft',
                '--latest=false', '--title', tag, '--notes', note, *(str(f) for f in files))
        release = release_view(tag)
    if release is None:
        raise Refusal('release creation has no readback; reconcile before retry')
    require(release['tagName'] == tag and not release['isPrerelease'] and release['targetCommitish'] == args.head
            and release['body'].strip() == note and inventory(release) == expected,
            'existing release does not match exact candidate, receipt and assets; do not overwrite it')
    if release['isDraft']:
        check_tag(tag, args.head)
        recheck()
        command('gh', 'release', 'edit', tag, '-R', REPO, '--draft=false', '--latest=false')
    published(args, tag, expected)


def published(args, tag, expected):
    """Read back the final release and its tag ref; both must name the exact candidate."""
    release = release_view(tag)
    if release is None:
        raise Refusal('published release readback differs')
    require(release['tagName'] == tag and not release['isDraft'] and not release['isPrerelease']
            and release['targetCommitish'] == args.head and inventory(release) == expected,
            'published release readback differs')
    ref = gh('api', f'{API}/git/ref/tags/{tag}')['object']
    require(ref['type'] == 'commit' and ref['sha'] == args.head, 'published tag does not target the candidate')
    return release


def draft_inventory(tag):
    preview_tag = tag.replace('relief-', 'relief-preview-', 1)
    reference = release_view(preview_tag)
    require(reference and reference['isDraft'] and reference['tagName'] == preview_tag,
            'need the exact draft preview release')
    return inventory(reference)


def review_inputs(args, pointer):
    """Refuse an unreviewable local chain or a missing hosted draft before filing R8."""
    generation = pointer['generation']
    directory = args.out / args.region
    envelope = directory / 'review' / generation / 'envelope.json'
    try:
        artifacts = review_chain.verify_artifacts(envelope)
        expected = transport.preview_inventory(directory, artifacts)
    except package.ReleaseError:
        raise Refusal('local release does not match the candidate or its QA and layer pins') from None
    require((artifacts.envelope_sha256, artifacts.release_sha256) ==
            (pointer['envelope_sha256'], pointer['release_sha256']),
            'local release does not match the candidate pointer')
    tag = transport.release_tag(pointer)
    reference = draft_inventory(tag)
    require(reference == expected, 'draft inventory differs from the verified local release')
    return directory / 'release' / generation, envelope, tag, reference


def run(args):
    scope()
    if args.apply:
        check_r8_board()
    pr, labels = pull(args)
    pointer_bytes = blob(args.head, f'catalog/relief/{args.region}.json')
    pointer = package.decode_document(pointer_bytes)
    package.validate_schema(pointer, package.pointer_schema())
    require(pointer['region'] == args.region, 'pointer region differs')
    if args.apply and TRANSPORT_HOLD not in labels:
        # A finished earlier run lifted the hold itself; anything else never had it.
        try:
            print(transported(args, pr, pointer))
        except Refusal as error:
            raise Refusal(f'apply requires the dedicated transport hold first ({error})') from None
        return
    origin = preview(args, pointer_bytes, pointer)
    release_dir, envelope, tag, reference_inventory = review_inputs(args, pointer)
    contours = contour_lines(args, pointer)
    chain = chain_lines(args, origin, envelope, tag, reference_inventory)
    if not getattr(args, 'review_packet', False):
        chain += chain_receipt(args)
    title, body, verdict = review_request(args, pointer_bytes, pointer, origin, contours, chain)
    if not args.apply:
        if args.review_packet:
            print(json.dumps({'schema': 'sc-preview-review/1', 'region': args.region, 'pr': args.pr,
                              'head': args.head, 'preview_run': args.preview_run,
                              'pointer_sha256': hashlib.sha256(pointer_bytes).hexdigest(),
                              'generation': pointer['generation'], 'envelope_sha256': pointer['envelope_sha256']},
                             sort_keys=True))
            return
        print(title)
        print('Preview readback, local release and draft inventory match. No writes.')
        if not args.chart_views:
            print(chart_instructions(args, pointer, origin, hashlib.sha256(pointer_bytes).hexdigest()), end='')
        return

    def recheck_preview():
        require(preview(args, pointer_bytes, pointer) == origin, 'preview origin changed')
        if getattr(args, 'chart_views', None):
            require(review_request(args, pointer_bytes, pointer, origin, contours, chain)[1] == body,
                    'chart evidence changed since R8 was filed')

    queue = ('hermes', 'kanban', '--board', 'skippercast')
    recheck_preview()
    scope()
    key = hashlib.sha256(f'{title}\n{body}'.encode()).hexdigest()
    result = json.loads(command(*queue, 'create', title, '--body', body, '--assignee', REVIEWER,
                                '--idempotency-key', f'relief-r8-{key}', '--json'))
    task_id = result['id']
    require(re.fullmatch(r't_[0-9a-f]+', task_id), 'invalid R8 task identifier')

    def review():
        doc = json.loads(command(*queue, 'show', task_id, '--json'))
        require(doc['task']['id'] == task_id, 'R8 readback names a different task')
        return authenticate(doc, title, body, verdict)

    run_id = review()
    if run_id is None:
        print(f'R8 pending: {task_id}; rerun with the same pins after review.')
        return

    def recheck():
        scope()
        code_gate(args)
        recheck_preview()
        # Hosted main (or the local pair) may have moved since R8 was filed: the same check must still hold.
        require(contour_lines(args, pointer) == contours, 'contour check changed since R8 was filed; rerun')
        require(review() == run_id, 'R8 changed during preparation')
        require(draft_inventory(tag) == reference_inventory, 'draft inventory changed during preparation')
        scope()

    recheck()

    note = release_note(args, task_id, run_id, verdict)
    with TemporaryDirectory(prefix='relief-release-') as tmp:
        scratch = Path(tmp)
        approval = scratch / 'approval.json'
        approval.write_text(json.dumps({'envelope_sha256': pointer['envelope_sha256'], 'verdict': verdict,
                                        'reviewer': REVIEWER, 'verdict_record': f'{task_id} run {run_id}'}) + '\n')

        def approval_from_queue(region, sha):
            require(region == args.region and sha == pointer['envelope_sha256'] and review() == run_id,
                    'release preparation asked for an unapproved envelope')
            return approval

        output = scratch / 'assets'
        require(transport.prepare_release(release_dir, envelope, scope_path=SCOPE,
                                          pointer=pointer, approval_from_queue=approval_from_queue,
                                          output=output) == tag, 'prepared tag differs')
        files = sorted(output.iterdir())
        expected = staged_inventory(files)
        require(expected == reference_inventory, 'prepared assets differ from draft preview bytes')
        ensure_release(args, tag, files, expected, note, recheck)
    pr, _ = pull(args)
    release_url = f'{WEB}/releases/tag/{tag}'
    comment = receipt(args, tag, task_id, run_id, len(expected))
    if not any(row['body'].strip() == comment for row in pr['comments']):
        scope()
        command('gh', 'pr', 'comment', str(args.pr), '-R', REPO, '--body', comment)
        require(any(row['body'].strip() == comment for row in pull(args)[0]['comments']), 'PR comment readback missing')
    # Final tag and PR receipt are read back under the writer claim: lift the technical hold so the
    # merge driver can merge the pointer with its own gates.
    if TRANSPORT_HOLD in pull(args)[1]:
        scope()
        command('gh', 'pr', 'edit', str(args.pr), '-R', REPO, '--remove-label', TRANSPORT_HOLD)
        require(TRANSPORT_HOLD not in pull(args)[1], 'transport hold is still on the PR; reconcile before retry')
    print(release_url)


RELEASE_R8 = re.compile(r'^R8 (t_[0-9a-f]+) run ([0-9]+); ', re.MULTILINE)


def release_note(args, task_id, run_id, verdict):
    return (f'Checked transport objects only. NOT FOR NAVIGATION.\n\n'
            f'R8 {task_id} run {run_id}; {verdict}.\n'
            f'Candidate: {WEB}/pull/{args.pr}/commits/{args.head}\n'
            f'Preview: {WEB}/actions/runs/{args.preview_run}')


def receipt(args, tag, task_id, run_id, count):
    site = 'Morro' if args.region == 'morro-bay' else 'Central'
    return (f'Relief transport verified at `{args.head}`: {WEB}/releases/tag/{tag}\n\n'
            f'R8 `{task_id}` run `{run_id}`; {site} preview run `{args.preview_run}`; '
            f'{count} assets match the reviewed draft by name, byte count and SHA-256. '
            'Transport is not a production deployment.')


def transported(args, pr, pointer):
    """Verify an earlier run's whole transport before a no-hold retry reports success: the final release and
    its tag ref name the exact candidate, its assets equal the reviewed draft, its note binds this PR, R8 and
    preview run, and the PR carries that run's complete receipt."""
    tag = transport.release_tag(pointer)
    expected = draft_inventory(tag)
    release = published(args, tag, expected)
    found = RELEASE_R8.search(release['body'])
    if found is None:
        raise Refusal('published release note names no R8 run')
    task_id, run_id = found.groups()
    verdict = approval_line(args, pointer)
    require(release['body'].strip() == release_note(args, task_id, run_id, verdict),
            'published release note does not bind this candidate, R8 approval and preview run')
    comment = receipt(args, tag, task_id, run_id, len(expected))
    require(any(row['body'].strip() == comment for row in pr['comments']), 'the exact transport receipt is not on the PR')
    return f'{WEB}/releases/tag/{tag}'


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--region', required=True)
    parser.add_argument('--pr', type=int, required=True)
    parser.add_argument('--head', required=True)
    parser.add_argument('--preview-run', type=int, required=True)
    parser.add_argument('--out', type=Path, required=True, help='local relief output root (contains region directories)')
    parser.add_argument('--chart-views', help='private review-chart directory required to file or reuse paired R8')
    parser.add_argument('--checkout', help='with --chart-views: absolute path of the ready SkipperCast checkout '
                                           '(hosted main review-chart.mjs, frozen node_modules) that runs --verify')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--apply', action='store_true')
    mode.add_argument('--review-packet', action='store_true', help='print checked preview pins as JSON, not a verdict')
    args = parser.parse_args(argv)
    if not transport.REGION.fullmatch(args.region) or not SHA.fullmatch(args.head) or min(args.pr, args.preview_run) < 1:
        parser.error('need a region ID, full lowercase candidate SHA, positive PR and run IDs')
    if bool(args.chart_views) != bool(args.checkout):
        # Printed like every other setup refusal, so it starts with SETUP_LINE too.
        print(f'REFUSED: {SETUP}: --chart-views and --checkout go together (--checkout is the ready checkout that '
              'runs review-chart.mjs --verify); nothing was read', file=sys.stderr)
        return 1
    args.out = args.out.resolve()
    try:
        if args.apply:
            # Use the fleet claim's canonical path and acquire its actual lock
            # in this process. Neither CLI arguments nor env hints confer custody.
            claim = Path(command('sh', str(CLAIM), 'path', REPO, str(args.pr)).decode().strip())
            require(claim.is_absolute(), 'PR writer claim path is invalid')
            with claim.open('ab') as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    print('REFUSED: PR writer claim is busy; no release actions taken', file=sys.stderr)
                    return 75
                run(args)
        else:
            run(args)
    except Refusal as error:
        print(f'REFUSED: {error}', file=sys.stderr)
        return 1
    except (OSError, KeyError, ValueError, TypeError, subprocess.SubprocessError):
        # Child API data or failure diagnostics may include signed URLs.
        print('REFUSED: missing or invalid release input; reconcile without printing provider responses', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
