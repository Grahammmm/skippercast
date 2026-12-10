"""R7a: capture the fixed MB-08 Chart screenshots of one package, under a receipt.

    region.py shots --region <id> --out <OUT> --basemap <basemap.pmtiles> [--node /path/to/node] [--lon X --lat Y]

Runs scripts/relief/qa_shots.mjs on the current package's release.json. The receipt (inputs: the
release bytes and the basemap; upstream: package) is what lets `region.py qa` trust the pack: QA
accepts only a shots.json and PNGs that this stage recorded for the exact release it measures.
"""
from pathlib import Path
import re
import subprocess

from skippercast.paths import repo_root
from skippercast.relief import package, receipts

UPSTREAM = ('package',)
SCRIPT = 'scripts/relief/qa_shots.mjs'
CODE_FILES = (SCRIPT,)
TARGET = 'shots/{generation}'


def add_arguments(parser):
    parser.add_argument('--basemap', type=Path, required=True, help='local basemap PMTiles for the chart context')
    parser.add_argument('--node', type=Path, help='absolute path to Node >= 22 (default: node on PATH)')
    parser.add_argument('--lon', type=float, help='fixed camera longitude (default: region harbor inside the release, '
                                                  'else release centre)')
    parser.add_argument('--lat', type=float, help='fixed camera latitude (default: as --lon)')


def release_path(ctx):
    """The release.json that the current package receipt attests."""
    package_receipt = ctx.upstream['package']
    relative = f'release/{package_receipt["generation"]}/release.json'
    if not any(row['path'] == relative for row in package_receipt['outputs']):
        raise receipts.ReceiptError('the package receipt does not attest its release.json')
    return package.artifact_path(ctx.region.dir, relative)


def camera(ctx):
    """The fixed camera: --lon/--lat, else the region's reference harbor inside the release, else []
    (qa_shots.mjs then uses the release centre). The centre is open sea in many regions, where the
    z13/z15 shots show no Chart content and QA refuses the pack."""
    lon, lat = ctx.args.lon, ctx.args.lat
    if (lon is None) != (lat is None):
        raise receipts.ReceiptError('--lon and --lat go together')
    if lon is not None:
        return [lon, lat]
    try:
        config = package.decode_document((repo_root() / 'regions' / ctx.region.id / 'region.json').read_bytes())
    except FileNotFoundError:
        return []
    harbor = config.get('harbor') or {}
    point = [harbor.get('longitude'), harbor.get('latitude')]
    if not all(type(v) in (int, float) for v in point):
        return []
    w, s, e, n = package.decode_document(release_path(ctx).read_bytes())['bounds']
    return point if w <= point[0] <= e and s <= point[1] <= n else []


def node_executable(ctx):
    node = ctx.args.node
    if node is None:
        return 'node'
    if not node.is_absolute():
        raise receipts.ReceiptError('--node must name an absolute executable path')
    return str(node)


def node_major(node):
    try:
        version = subprocess.check_output([node, '--version'], cwd=repo_root(), text=True, timeout=10).strip()
    except (OSError, subprocess.SubprocessError) as exc:
        raise receipts.ReceiptError('shots needs Node >= 22 (CI pins 22); node --version failed') from exc
    match = re.fullmatch(r'v([0-9]+)\.[0-9]+\.[0-9]+', version)
    if not match or int(match[1]) < 22:
        raise receipts.ReceiptError(f'shots needs Node >= 22 (CI pins 22); found {version}')
    return int(match[1])


def plan(ctx):
    release = release_path(ctx)
    doc = package.decode_document(release.read_bytes())
    if doc.get('region') != ctx.region.id:
        raise receipts.ReceiptError('release.json region does not match the selected region')
    if doc.get('generation') != ctx.upstream['package']['generation']:
        raise receipts.ReceiptError('release.json generation does not match the package receipt')
    return receipts.Plan([receipts.Input(release, 'release'), receipts.Input(ctx.args.basemap, 'basemap')],
                         {'camera': camera(ctx), 'node_major': node_major(node_executable(ctx))})


def capture(command, **kwargs):
    """The one place a browser is launched; tests replace it."""
    return subprocess.run(command, check=True, **kwargs)


def build(ctx, out):
    release = release_path(ctx)
    out.rmdir()  # qa_shots.mjs requires a nonexistent destination; this is the receipt's empty temp dir.
    capture([node_executable(ctx), str(repo_root() / SCRIPT), str(release), str(ctx.args.basemap), str(out),
             *map(str, camera(ctx))],
            cwd=repo_root())
    if not (out / 'shots.json').is_file():
        raise receipts.ReceiptError('capture did not produce shots.json')
