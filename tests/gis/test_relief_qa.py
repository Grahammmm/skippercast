"""R7 accepts only the hash-pinned bytes that pass its independent checks."""
from pathlib import Path

import numpy as np
import pytest
import rasterio
from rasterio.transform import array_bounds, from_origin
from rasterio.warp import Resampling, reproject, transform_bounds
from shapely.geometry import box, mapping

from scripts import build_bathy_tiles as tiles
from scripts.relief import region as cli
from skippercast.relief import envelope, package, qa, receipts, shots
from tests._support import ROOT

REGION = 'morro-bay'
# Packaged layer paths of the current chain: each producer owns its own leaf under layers/public.
ARCHIVE = package.ARCHIVE
DETAIL = 'layers/public/zone/detail.geojson'
# Faults that need a second, unrelated current public producer of evidence rasters.
DECOYS = {'decoy_elevation', 'decoy_contributor', 'decoy_proof', 'decoy_contours'}


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(receipts.canonical(value))


def raster(path, grid, values, nodata):
    with rasterio.open(path, 'w', driver='GTiff', crs='EPSG:3857', transform=grid, width=256, height=256,
                       count=len(values), dtype=values.dtype, nodata=nodata) as ds:
        ds.write(values)


def shot_png(width, height, seed, *, canvas=True, notice=True, chrome=None):
    """A stand-in for a Chart capture: noisy chart pixels plus a dark panel with light lettering."""
    img = np.zeros((height, width, 4), dtype='uint8')
    img[:, :, 3] = 255
    if canvas:
        img[:, :, :3] = np.random.default_rng(seed).integers(0, 256, (height, width, 3))
    box = [16, height - 48, 240, 28]
    x, y, w, h = box
    img[y:y + h, x:x + w, :3] = 20
    if notice:
        img[y + 8:y + 20:2, x + 8:x + w - 8, :3] = 235
    if chrome is not None:
        x, y, w, h = chrome
        img[y:y + h, x:x + w, :3] = np.random.default_rng(seed).integers(0, 256, (h, w, 3))
    return tiles.encode_png(img), box


@pytest.mark.parametrize(('chrome_boxes', 'canvas', 'error'), [
    ([[16, 16, 160, 80]], False, 'no rendered Chart content'),
    ([[16, 16, 160, 80]], True, None),
    ([[0, 0, 1200, 640]], True, 'chrome covers the Chart'),
    (None, True, 'no usable chrome_boxes'),
    ([[1190, 0, 20, 5]], True, 'no usable chrome_boxes'),
])
def test_chart_oracle_masks_chrome(chrome_boxes, canvas, error):
    # Textured controls alone passed the old chart-pixel threshold on a blank canvas.
    png, notice = shot_png(1200, 800, 102, canvas=canvas, chrome=[16, 16, 160, 80])
    row = dict(device='desktop', notice_box=notice)
    if chrome_boxes is not None:
        row['chrome_boxes'] = chrome_boxes
    if error:
        with pytest.raises(ValueError, match=error):
            qa._check_rendering(png, row)
    else:
        qa._check_rendering(png, row)


def test_chart_oracle_rejects_localized_canvas_ink():
    # The existing DOM mask cannot see an in-canvas no-survey label. This
    # contrast patch is dense and has many colours, but covers no Chart span.
    png, notice = shot_png(1200, 800, 102, canvas=False, chrome=[540, 380, 120, 40])
    with pytest.raises(ValueError, match='no rendered Chart content'):
        qa._check_rendering(png, dict(device='desktop', notice_box=notice, chrome_boxes=[]))


def fake_capture(fault):
    """Replace the browser run with the same pack format qa_shots.mjs writes."""
    def capture(command, **kwargs):
        release, out = Path(command[2]), Path(command[4])
        digest = receipts.sha256_file(release)
        doc = package.decode_document(release.read_bytes())
        z = doc['maxzoom']
        out.mkdir()
        (out / 'shots').mkdir()
        rows = []
        for device, (width, height) in (('desktop', (1200, 800)), ('phone', (390, 844))):
            for theme in ('dark', 'light'):
                seed = 1 if fault == 'duplicate_shots' else len(rows)
                png, box = shot_png(width, height, seed, canvas=fault != 'blank_canvas', notice=fault != 'no_notice')
                path = f'shots/{theme}-{device}-z{z}.png'
                (out / path).write_bytes(png)
                rows.append(dict(path=path, zoom=z, theme=theme, device=device, viewport=[width, height],
                                 sha256=receipts.sha256_bytes(png), navigation_visible=True, notice_box=box,
                                 chrome_boxes=[]))
        w, s, e, n = doc['bounds']
        write_json(out / 'shots.json', {'renderer': 'mb08-chart', 'release_sha256': digest, 'cameras': [z],
                                        'shots': rows, 'center': [(w + e) / 2, (s + n) / 2]})
    return capture


def setup_case(tmp, monkeypatch, fault, *, contour_mode=None):
    region = receipts.Region(tmp, 'san-diego' if contour_mode else REGION)
    z, x, y = 17, 21522, 51712
    grid = qa._tile_grid(z, x, y)
    w, s, e, n = array_bounds(256, 256, grid)
    bounds = [round(v, 7) for v in transform_bounds('EPSG:3857', 'EPSG:4326', w, s, e, n)]
    rights = {'public_display': 'allowed', 'license': 'public-domain'}
    contract = tmp / 'config'
    write_json(contract / 'regions' / region.id / 'region.json', {'bounds': [bounds[0] - .001, bounds[1] - .001,
                                                                         bounds[2] + .001, bounds[3] + .001]})
    if contour_mode:
        write_json(contract / 'catalog/stage-regions.json', {'schema': 'sc-stage-regions/1',
            'regions': {region.id: {'group': 'central', 'contours': contour_mode}}})
    write_json(contract / 'catalog/sources.json', {'sources': [{'id': 'synthetic', 'review_status': 'approved', 'rights': rights}]})
    write_json(contract / 'catalog/relief/pointer.schema.json', package.decode_document(
        (ROOT / 'catalog/relief/pointer.schema.json').read_bytes()))
    for module in (package, qa, envelope):
        monkeypatch.setattr(module, 'repo_root', lambda: contract)

    def evidence(out):
        depth = np.full((1, 256, 256), -8, dtype='float32')
        depth[0, 24, 24] = 4
        proved = depth.copy()
        if fault == 'land_evidence_missing':
            depth[0, 10, 10] = -9999  # nodata under painted pixels: no land-mask proof
        raster(out / 'elevation.tif', grid, depth, -9999)
        raster(out / 'contributor.tif', grid, np.ones(depth.shape, dtype='uint16'), 0)
        support = np.full(depth.shape, 3, dtype='uint8')
        if fault == 'measured_label_uncertified_cells':
            support[0, 42, 42] = 1
        raster(out / 'support_class.tif', grid, support, 0)
        proof = np.concatenate((np.full_like(depth, 3), proved, np.full_like(depth, .5)))
        if fault == 'z16plus_uncertified_pixels':
            proof[0, 42, 42] = 2
        elif fault == 'z16plus_depth':
            proof[1, 42, 42] = -20.01
        elif fault == 'z16plus_spacing':
            proof[2, 42, 42] = 1.01
        raster(out / 'z17.tif', grid, proof, -9999)

    assert receipts.run_stage(receipts.StageRun(region, 'evidence', evidence, 'a' * 64,
                                                scope='public')).state == 'ok'
    evidence_dir = region.dir / 'evidence/public'
    decoy_dir = region.dir / 'mosaic/public'
    if fault in DECOYS:
        # A second current public producer of valid-looking rasters that never fed the packaged tiles.
        def decoy(out):
            depth = np.full((1, 256, 256), -9, dtype='float32')
            raster(out / 'elevation.tif', grid, depth, -9999)
            raster(out / 'contributor.tif', grid, np.full(depth.shape, 2, dtype='uint16'), 0)
            raster(out / 'z17.tif', grid, np.concatenate((np.full_like(depth, 3), depth, np.full_like(depth, .5))), -9999)
        assert receipts.run_stage(receipts.StageRun(region, 'mosaic', decoy, 'd' * 64, scope='public')).state == 'ok'

    def archive(out):
        rgba = np.full((256, 256, 4), 128, dtype='uint8')
        rgba[:, :, 3] = 255
        rgba[24, 24, 3] = 1 if fault == 'land_leak_pct' else 0
        desc = 'Synthetic NOT FOR NAVIGATION.' if fault != 'not_for_navigation' else 'Synthetic relief.'
        tiles.write_pmtiles(out / 'relief.pmtiles', {(z, x, y): tiles.encode_png(rgba)},
                            metadata={'description': desc}, bounds=bounds, minzoom=z, maxzoom=z,
                            center=(z, (bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2))

    def zone(out):
        px, py = grid @ (42, 42)
        geometry = mapping(box(*transform_bounds('EPSG:3857', 'EPSG:4326', px, py + grid.e, px + grid.a, py)))
        write_json(out / 'detail.geojson', {'type': 'FeatureCollection', 'region': region.id,
            'features': [{'type': 'Feature', 'geometry': geometry, 'properties': {'tier': '1m-measured'}}]})

    def contours(out):
        line = {'type': 'LineString', 'coordinates': [[bounds[0], bounds[1]], [bounds[2], bounds[3]]]}
        # Producer-format native replacement and an ancillary survey edge:
        # one counts in the 60-ft tier, the other is not a contour.
        edge = {'type': 'Feature', 'properties': {'kind': 'survey-edge', 'minzoom': 8}, 'geometry': line}
        contour = {'type': 'Feature', 'properties': {'kind': 'contour', 'minzoom': 8 if contour_mode else 14,
                                                     'depth_ft': 60}, 'geometry': line}
        doc = {'type': 'FeatureCollection', 'provenance': {'region_id': region.id, 'set': 'ft-v2', 'units': 'ft'}}
        write_json(out / 'contours.geojson', dict(doc, features=[] if fault == 'empty_contours' else [contour, edge]))
        if contour_mode:
            write_json(out / 'contours-overview.geojson', dict(doc, features=[edge] if fault == 'edge_only' else
                       [] if fault == 'empty_contours' else [contour, edge]))

    # The tile producer pins its elevation input and builds from the evidence stage, like the real chain.
    # Each producer owns a disjoint leaf: tiles/ and zone/ under layers/public, contours under layers/.
    assert receipts.run_stage(receipts.StageRun(
        region, 'tiles', archive, 'b' * 64, scope='public', target='layers/public/tiles',
        upstream=[receipts.Ref('evidence', 'public')],
        plan=receipts.Plan([receipts.Input(evidence_dir / 'elevation.tif', 'elevation')]))).state == 'ok'
    assert receipts.run_stage(receipts.StageRun(
        region, 'zone', zone, 'e' * 64, scope='public', target='layers/public/zone',
        upstream=[receipts.Ref('evidence', 'public')])).state == 'ok'
    # The contour stage is unscoped and is not part of release.json. A decoy-mosaic trace is the fault.
    traced = receipts.Ref('mosaic', 'public') if fault == 'decoy_contours' else receipts.Ref('evidence', 'public')
    assert receipts.run_stage(receipts.StageRun(
        region, 'contours', contours, 'f' * 64, target='layers/contours', upstream=[traced])).state == 'ok'
    sources = [{'id': 'synthetic', 'attribution': 'Synthetic survey', 'rights_class': 'public', 'label': 'measured',
                'vertical_datum': 'NAVD88', 'survey_dates': ['2020'], 'rights': rights}]
    assembly = tmp / 'assembly.json'
    write_json(assembly, {'region': region.id, 'bounds': bounds, 'minzoom': z, 'maxzoom': z, 'sources': sources,
        'detail_summary': {'mask': 'transparent-nodata', 'depth_bands': [
            {'source_id': 'synthetic', 'min_depth_m': 0, 'max_depth_m': 20, 'resolution_m': .5, 'support_class': 3}]},
        'native_support_by_zoom': {'17': {'tiles': 1, 'limit_m': 20, 'support_class': 3,
                                           'sources': [{'id': 'synthetic', 'tiles': 1, 'resolution_m': .5}]}},
        'layer_paths': [DETAIL, ARCHIVE]})

    def run(stage, *argv):
        return cli.main([stage, '--out', str(tmp), '--region', region.id, *map(str, argv)])

    assert run('digests') == 0
    digest_receipt = receipts.read_receipt(region.receipt_path('digests'))
    assert digest_receipt is not None
    doc = package.decode_document(assembly.read_bytes())
    doc['layer_paths'].extend(r['path'] for r in digest_receipt['outputs'])
    write_json(assembly, doc)
    if fault == 'sources_all_public':
        # Package itself already refuses this. Simulate a different writer that
        # emitted a hash-current package anyway to verify QA's separate gate.
        def bad_package(out):
            pending = receipts.read_receipt(region.receipt_path('package'))
            assert pending is not None
            write_json(out / 'release.json', dict(doc,
                private=True, sources=[dict(sources[0], rights_class='private')], schema=package.RELEASE_SCHEMA,
                generation=pending['generation'], digest_root_sha256=receipts.sha256_file(region.dir / package.DIGEST_ROOT),
                layers=[package.layer_record(region.dir, p) for p in sorted(doc['layer_paths'])]))
        assert receipts.run_stage(receipts.StageRun(
            region, 'package', bad_package, 'c' * 64, target='release/{generation}',
            upstream=[receipts.Ref('tiles', 'public'), receipts.Ref('digests'), receipts.Ref('zone', 'public')])).state == 'ok'
    else:
        assert run('package', '--manifest', assembly, '--upstream', 'tiles:public', '--upstream', 'digests',
                   '--upstream', 'zone:public') == 0
    gen = receipts.read_receipt(region.receipt_path('package'))['generation']
    release = region.dir / 'release' / gen / 'release.json'
    digest = receipts.sha256_file(release)
    basemap = tmp / 'basemap.pmtiles'
    basemap.write_bytes(b'synthetic basemap')
    if fault == 'shots_outside_stage':
        # A complete, well-formed pack that no capture-stage receipt vouches for.
        shot_manifest = tmp / 'capture' / 'shots.json'
        fake_capture(fault)(['node', 'qa_shots.mjs', release, basemap, shot_manifest.parent])
    else:
        monkeypatch.setattr(shots, 'capture', fake_capture(fault))
        assert run('shots', '--basemap', basemap) == 0
        shot_receipt = receipts.read_receipt(region.receipt_path('shots'))
        assert shot_receipt is not None
        shot_manifest = region.dir / 'shots' / shot_receipt['generation'] / 'shots.json'
        if fault == 'shots':
            (shot_manifest.parent / 'shots/dark-desktop-z17.png').write_bytes(b'changed')
    expected = '0' * 64 if fault == 'release_sha256' else digest
    upstream = ['--upstream', 'evidence:public'] + (['--upstream', 'mosaic:public'] if fault in DECOYS else [])
    pick = {role: (decoy_dir if fault == f'decoy_{role}' else evidence_dir) / name
            for role, name in (('elevation', 'elevation.tif'), ('contributor', 'contributor.tif'), ('proof', 'z17.tif'))}
    args = ['--generation', gen, '--release-sha256', expected, *upstream,
            '--elevation', pick['elevation'], '--contributor', pick['contributor'],
            '--support', evidence_dir / 'support_class.tif', '--shots', shot_manifest]
    if fault != 'missing_fine_proof':
        args += ['--fine-proof', z, pick['proof']]
    return region, gen, digest, run, args


# Contract: QA certifies a release only from evidence that is the packaged tiles' own input, a capture
# pack its stage produced from this release, and painted pixels that all have land-mask proof.
# Each row is a believable bug that would let a wrong release pass if the gate were loosened.
@pytest.mark.parametrize(('fault', 'metric'), [
    ('land_leak_pct', 'land_leak_pct'), ('sources_all_public', 'sources_all_public'),
    ('z16plus_uncertified_pixels', 'z16plus_uncertified_pixels'), ('z16plus_depth', 'z16plus_uncertified_pixels'),
    ('z16plus_spacing', 'z16plus_uncertified_pixels'), ('missing_fine_proof', 'z16plus_uncertified_pixels'),
    ('measured_label_uncertified_cells', 'measured_label_uncertified_cells'),
    ('release_sha256', 'release_sha256'), ('not_for_navigation', 'not_for_navigation'), ('shots', 'shots'),
    # Evidence from another current public stage must not certify these tiles.
    ('decoy_elevation', "elevation: not the packaged tile producer's elevation input"),
    ('decoy_contributor', 'contributor: not an output of the packaged tile producer'),
    ('decoy_proof', 'proof_z17: not an output of the packaged tile producer'),
    # Contours are not release layers; only the current contour stage, traced from this mosaic, may supply them.
    ('decoy_contours', "contours were not traced from the packaged tiles' mosaic"),
    # Capture pack provenance and pixels, not the pack's own inventory claims.
    ('shots_outside_stage', 'shots: pack is not from the current capture stage'),
    ('no_notice', 'no navigation notice text'), ('blank_canvas', 'no rendered Chart content'),
    ('duplicate_shots', 'not a distinct output of the capture stage'),
    # Nodata under painted pixels is missing proof, not "not land".
    ('land_evidence_missing', 'painted_without_land_evidence'),
])
def test_bad_release_fails_by_metric(tmp_path, monkeypatch, fault, metric):
    region, gen, _, run, args = setup_case(tmp_path, monkeypatch, fault)
    assert run('qa', *args) == 1
    status = receipts.check(region, 'qa')
    assert status.state == 'failed' and metric in status.reason
    assert not (region.dir / 'qa' / gen / 'qa.json').exists()
    assert run('envelope', '--generation', gen) == 3


@pytest.mark.parametrize(('mode', 'fault', 'missing'), [
    ('fit-whole-line', 'empty_contours', 'contours.geojson'),
    ('fit-whole-line', 'edge_only', 'contours-overview.geojson'),
    ('fit-whole-line', None, None),
    ('none', 'empty_contours', None),
])
def test_central_contour_requirement(tmp_path, monkeypatch, mode, fault, missing):
    # A valid, pinned empty contour pair (or only survey edges) is not depth-contour evidence.
    region, gen, _, run, args = setup_case(tmp_path, monkeypatch, fault, contour_mode=mode)
    assert run('qa', *args) == (1 if missing else 0)
    assert run('envelope', '--generation', gen) == (3 if missing else 0)
    status = receipts.check(region, 'qa')
    if missing:
        assert f'{missing}: no depth contours' in status.reason
    else:
        assert status.done


def test_good_release_is_idempotent_and_envelope_binds_exact_qa(tmp_path, monkeypatch):
    region, gen, digest, run, args = setup_case(tmp_path, monkeypatch, None)
    assert run('qa', *args) == 0
    pack = region.dir / 'qa' / gen
    summary = package.decode_document((pack / 'qa.json').read_bytes())
    assert summary['status'] == 'PASS' and summary['release_sha256'] == digest
    assert summary['metrics']['z16plus_uncertified_pixels'] == 0
    assert summary['metrics']['measured_label_uncertified_cells'] == 0
    assert summary['metrics']['transparent_share'] == 1 / 256 ** 2
    assert summary['metrics']['contour_count_by_interval_ft'] == {'60': 1}
    assert summary['metrics']['tile_bytes_by_zoom']['17']['count'] == 1
    assert len(summary['shots']['entries']) == 4
    row_id, board, title, prompt = (pack / 'localfeed.tsv').read_text().splitlines()[0].split('\t')
    assert board == 'skippercast' and row_id.endswith(digest) and 'review required' in title and 'non-blocking' in prompt
    assert run('qa', *args) == 0
    assert receipts.check(region, 'qa').receipt['attempt'] == 1
    assert run('envelope', '--generation', gen) == 0
    review = package.decode_document((region.dir / 'review' / gen / 'envelope.json').read_bytes())
    assert review['qa']['sha256'] == receipts.sha256_file(pack / 'qa.json')
    assert review['release']['sha256'] == digest
    (pack / summary['shots']['entries'][0]['path']).write_bytes(b'tampered')
    assert not receipts.check(region, 'envelope').done


def test_capture_script_binds_the_packaged_layer_paths():
    # Contract: qa_shots.mjs looks up the archive and detail at the paths release.json lists. Bug: the
    # old unnested paths are absent from a real package, so capture dies before producing any shot.
    script = (ROOT / 'scripts/relief/qa_shots.mjs').read_text(encoding='utf-8')
    assert f"const archive = '{package.ARCHIVE}'" in script
    assert f"const detailKey = '{qa.DETAIL}'" in script


def test_land_evidence_uses_exact_tile_lattice(tmp_path):
    # QA must agree with the producer's exact nearest +3 m mask. An approximate
    # warp can select an adjacent land or nodata cell in this projected checkerboard.
    z, x, y = 11, 333, 807
    grid = qa._tile_grid(z, x, y)
    extent = array_bounds(256, 256, grid)
    bounds = transform_bounds('EPSG:3857', 'EPSG:4326', *extent)
    west, south, east, north = transform_bounds('EPSG:3857', 'EPSG:3310', *extent)
    cell, nodata = 10.0, -999999.0
    w, h = int((east - west) / cell) + 40, int((north - south) / cell) + 40
    profile = dict(driver='GTiff', crs='EPSG:3310', width=w, height=h, count=1,
                   transform=from_origin(west - 200, north + 200, cell, cell))
    rows, cols = np.ogrid[:h, :w]
    alternate = (rows + cols) % 2 != 0
    values = np.where(alternate, np.where(cols < w // 3, nodata, 10), -5).astype('float32')
    elevation, contributor = tmp_path / 'elev.tif', tmp_path / 'contributor.tif'
    with rasterio.open(elevation, 'w', **profile, dtype='float32', nodata=nodata) as ds:
        ds.write(values, 1)
    with rasterio.open(contributor, 'w', **profile, dtype='uint16', nodata=0) as ds:
        ds.write(np.ones((h, w), dtype='uint16'), 1)

    archive = tmp_path / 'relief.pmtiles'
    release = dict(bounds=bounds, minzoom=z, maxzoom=z)

    def measure(mask):
        rgba = np.zeros((256, 256, 4), dtype='uint8')
        rgba[mask] = (40, 90, 160, 255)
        tiles.write_pmtiles(archive, {(z, x, y): tiles.encode_png(rgba)}, metadata={}, **release,
                            center=(z, bounds[0], bounds[1]))
        return qa._raster_metrics(archive, release, bounds, depth, owner, {})

    exact = np.full((256, 256), np.nan, dtype='float32')
    with rasterio.open(elevation) as depth, rasterio.open(contributor) as owner:
        reproject(rasterio.band(depth, 1), exact, dst_transform=grid, dst_crs='EPSG:3857',
                  dst_nodata=float('nan'), resampling=Resampling.nearest, tolerance=0)
        paint = np.isfinite(exact) & (exact <= 3)
        metrics, failures = measure(paint)
        counts = (metrics['painted_land_pixels'], metrics['painted_without_land_evidence'])
        assert counts == (0, 0)
        assert failures == []

        shifted = np.zeros_like(paint)
        shifted[:, 1:] = paint[:, :-1]
        metrics, failures = measure(shifted)
        assert metrics['painted_land_pixels'] > 0
        assert 'land_leak_pct' in failures


def test_source_edge_across_tile_boundary_uses_actual_paint(tmp_path):
    z, x, y = 13, 1345, 3232
    grid = qa._tile_grid(z, x, y)
    extent = array_bounds(256, 512, grid)
    bounds = transform_bounds('EPSG:3857', 'EPSG:4326', *extent)
    archive = tmp_path / 'relief.pmtiles'
    rgb = np.full((256, 256, 4), 255, dtype='uint8')
    rgb[:, :, :3] = 100
    a = tiles.encode_png(rgb)
    rgb[:, :, :3] = 160
    b = tiles.encode_png(rgb)
    tiles.write_pmtiles(archive, {(z, x, y): a, (z, x + 1, y): b}, metadata={}, bounds=bounds,
                        minzoom=z, maxzoom=z, center=(z, bounds[0], bounds[1]))
    elevation = tmp_path / 'elev.tif'
    contributor = tmp_path / 'contributor.tif'
    with rasterio.open(elevation, 'w', driver='GTiff', crs='EPSG:3857', transform=grid, width=512, height=256,
                       count=1, dtype='float32') as ds:
        ds.write(np.full((256, 512), -8, dtype='float32'), 1)
    with rasterio.open(contributor, 'w', driver='GTiff', crs='EPSG:3857', transform=grid, width=512, height=256,
                       count=1, dtype='uint16') as ds:
        ds.write(np.tile(np.repeat([1, 2], 256), (256, 1)).astype('uint16'), 1)
    with rasterio.open(elevation) as depth, rasterio.open(contributor) as owner:
        metrics, failures = qa._raster_metrics(archive, dict(bounds=bounds, minzoom=z, maxzoom=z), bounds, depth, owner, {})
    assert failures == ['seam_excess']
    assert metrics['seam_delta_lstar']['edge_pairs'] == 256
    assert metrics['seam_delta_lstar']['max'] > 20


def test_paint_on_a_tile_the_evidence_does_not_cover_fails(tmp_path):
    # Contract: paint with no elevation evidence is a failure of its own. Bug: NaN > 3 is False, so an
    # entirely uncovered tile reported zero land leakage and passed.
    z, x, y = 13, 1345, 3232
    grid = qa._tile_grid(z, x, y)
    bounds = transform_bounds('EPSG:3857', 'EPSG:4326', *array_bounds(256, 256, grid))
    archive = tmp_path / 'relief.pmtiles'
    rgba = np.full((256, 256, 4), 128, dtype='uint8')
    tiles.write_pmtiles(archive, {(z, x, y): tiles.encode_png(rgba)}, metadata={}, bounds=bounds,
                        minzoom=z, maxzoom=z, center=(z, bounds[0], bounds[1]))
    far = qa._tile_grid(z, x + 40, y)  # same lattice, a different place
    elevation, contributor = tmp_path / 'elev.tif', tmp_path / 'contributor.tif'
    raster(elevation, far, np.full((1, 256, 256), 9, dtype='float32'), -9999)
    raster(contributor, far, np.ones((1, 256, 256), dtype='uint16'), 0)
    with rasterio.open(elevation) as depth, rasterio.open(contributor) as owner:
        metrics, failures = qa._raster_metrics(archive, dict(bounds=bounds, minzoom=z, maxzoom=z), bounds, depth, owner, {})
    assert 'painted_without_land_evidence' in failures
    assert metrics['painted_without_land_evidence'] == 256 ** 2 and metrics['land_pixels'] == 0


def test_noaa_ocean_the_tiles_clipped_to_is_not_land(tmp_path):
    # AGE-2225 run 73: the shore fill stopped on 10 m mosaic land cells (> +3 m) inside the NOAA ocean
    # polygon, leaving stepped holes. With the tile producer's pinned water, a pixel that polygon touches
    # is water to MB-01 and has land/water evidence; elsewhere the +3 m mask is unchanged.
    import shapely

    z, x, y = 13, 1345, 3232
    grid = qa._tile_grid(z, x, y)
    bounds = transform_bounds('EPSG:3857', 'EPSG:4326', *array_bounds(256, 256, grid))
    release = dict(bounds=bounds, minzoom=z, maxzoom=z)
    archive = tmp_path / 'relief.pmtiles'
    tiles.write_pmtiles(archive, {(z, x, y): tiles.encode_png(np.full((256, 256, 4), 200, dtype='uint8'))},
                        metadata={}, **release, center=(z, bounds[0], bounds[1]))
    # NOAA ocean: the west half of the tile (128 columns), nothing else.
    water = shapely.box(grid.c - 1e4, grid.f + 256 * grid.e - 1e4, grid.c + 128 * grid.a, grid.f + 1e4)
    shapely.prepare(water)
    half = 128 * 256
    for name, place, counts in (('mosaic land', grid, (2 * half, half, 0)),
                                ('no mosaic', qa._tile_grid(z, x + 40, y), (0, 0, half))):
        elevation, contributor = tmp_path / f'{name}-elev.tif', tmp_path / f'{name}-owner.tif'
        raster(elevation, place, np.full((1, 256, 256), 9, dtype='float32'), -9999)
        raster(contributor, place, np.ones((1, 256, 256), dtype='uint16'), 0)
        with rasterio.open(elevation) as depth, rasterio.open(contributor) as owner:
            plain, _ = qa._raster_metrics(archive, release, bounds, depth, owner, {})
            shore, failures = qa._raster_metrics(archive, release, bounds, depth, owner, {}, water=water)
        assert 'shore_water' not in plain
        assert (plain['painted_land_pixels'], shore['painted_land_pixels'],
                shore['painted_without_land_evidence']) == counts, name
        assert shore['shore_water']['noaa_water_over_mosaic_land_pixels'] == (half if place is grid else 0)
        assert ('land_leak_pct' in failures) == (place is grid)


def test_noaa_exemption_holds_only_within_the_ocean_share_alpha(tmp_path):
    # #4221 RETURN 1: a pixel the NOAA ocean only partly covers is exempt from MB-01 land only while
    # its alpha is at most the producer's round(255 x ocean share); more paint (or an opaque RGB tile)
    # covers the pixel's land part and fails land_leak_pct, while the correctly clipped edge passes.
    import shapely
    from skippercast.relief import tiles as relief_tiles

    z, x, y = 13, 1345, 3232
    # QA's lattice is the tile producer's lattice, so QA's ocean share is the producer's share.
    for t in ((z, x, y), (15, 5380, 12932), (17, 21500, 51700)):
        assert tuple(qa._Lattice.tile_grid(*t)[0]) == tuple(tiles.tile_grid(*t, pad=0)[0])
    grid = qa._tile_grid(z, x, y)
    bounds = transform_bounds('EPSG:3857', 'EPSG:4326', *array_bounds(256, 256, grid))
    release = dict(bounds=bounds, minzoom=z, maxzoom=z)
    # NOAA ocean: columns 0..127 and the west half of column 128 (2 of its 4 sample columns).
    water = shapely.box(grid.c - 1e4, grid.f + 256 * grid.e - 1e4, grid.c + 128.5 * grid.a, grid.f + 1e4)
    shapely.prepare(water)
    share = relief_tiles.water_fraction(water, z, x, y, qa._Lattice)
    assert (share[:, 127] == 1).all() and (share[:, 128] == 0.5).all() and not share[:, 129:].any()
    clipped = np.full((256, 256, 4), 90, dtype='uint8')
    clipped[..., 3] = np.rint(255 * share)  # 255 | 128 | 0, as tiles.shore_edge writes it
    excess = clipped.copy()
    excess[:, 128, 3] = 255
    opaque = np.full((256, 256, 4), 90, dtype='uint8')
    opaque[..., 3] = 255
    assert tiles.encode_png(opaque)[25] == 2  # written as an RGB tile (no alpha channel)
    elevation, contributor = tmp_path / 'elev.tif', tmp_path / 'owner.tif'
    raster(elevation, grid, np.full((1, 256, 256), 9, dtype='float32'), -9999)  # mosaic land everywhere
    raster(contributor, grid, np.ones((1, 256, 256), dtype='uint16'), 0)
    for name, rgba, land_paint, over in (('clipped edge', clipped, 0, 0), ('excess alpha', excess, 256, 256),
                                         ('opaque RGB', opaque, 128 * 256, 256)):
        archive = tmp_path / f'{name}.pmtiles'
        tiles.write_pmtiles(archive, {(z, x, y): tiles.encode_png(rgba)}, metadata={}, **release,
                            center=(z, bounds[0], bounds[1]))
        with rasterio.open(elevation) as depth, rasterio.open(contributor) as owner:
            metrics, failures = qa._raster_metrics(archive, release, bounds, depth, owner, {}, water=water)
        assert metrics['painted_land_pixels'] == land_paint, name
        assert metrics['painted_without_land_evidence'] == 0, name
        assert metrics['shore_water']['alpha_over_ocean_share_pixels'] == over, name
        assert ('land_leak_pct' in failures) == bool(land_paint), name


def test_qa_takes_water_only_from_the_tile_producer_pin(tmp_path):
    import json
    from types import SimpleNamespace

    path = tmp_path / 'water' / 'water.geojson'
    path.parent.mkdir()
    ring = [[-120.9, 35.3], [-120.8, 35.3], [-120.8, 35.4], [-120.9, 35.4], [-120.9, 35.3]]
    path.write_text(json.dumps({'type': 'FeatureCollection', 'features': [
        {'type': 'Feature', 'properties': {}, 'geometry': {'type': 'Polygon', 'coordinates': [ring]}}]}))
    region = SimpleNamespace(resolve=lambda recorded: tmp_path / recorded)
    tile = {'inputs': [{'role': 'elevation', 'path': 'mosaic/public/elevation.tif', 'sha256': '0' * 64}]}
    assert qa._shore_water(region, tile) is None
    sha = receipts.sha256_file(path)
    tile['inputs'].append({'role': 'water', 'path': 'water/water.geojson', 'sha256': sha})
    polygon, pinned = qa._shore_water(region, tile)
    assert polygon.geom_type == 'Polygon' and pinned == sha
    tile['inputs'][-1]['sha256'] = '0' * 64
    with pytest.raises(ValueError, match='water input'):
        qa._shore_water(region, tile)


@pytest.fixture
def measure_seam(tmp_path):
    def measure(*, texture=False):
        z, x, y = 13, 1345, 3232
        grid = qa._tile_grid(z, x, y)
        bounds = transform_bounds('EPSG:3857', 'EPSG:4326', *array_bounds(256, 256, grid))
        release = dict(bounds=bounds, minzoom=z, maxzoom=z)
        depth = np.full((1, 256, 256), -12, dtype='float32')
        codes = np.ones_like(depth, dtype='uint16')
        codes[:, :, 128:] = 2
        rgba = np.full((256, 256, 4), 255, dtype='uint8')
        rgba[:, :, :3] = 100
        # Both surveys have the same alternating 0.5 m slope/colour profile.
        depth[:, 128:224, :] = -8
        depth[:, 128:224, ::2] = -7.5
        rgba[128:224, ::2, :3] = 140
        # A shoreline crosses the source boundary in the last rows.
        depth[:, 224:, :128], depth[:, 224:, 128:] = -1, 1
        rgba[224:, 128:, :3] = 200
        if texture:
            rgba[:128, 128::2, :3] = 160  # only source 2, in flat water
        archive = tmp_path / 'relief.pmtiles'
        tiles.write_pmtiles(archive, {(z, x, y): tiles.encode_png(rgba)}, metadata={}, **release,
                            center=(z, bounds[0], bounds[1]))
        elevation, contributor = tmp_path / 'elev.tif', tmp_path / 'contributor.tif'
        raster(elevation, grid, depth, -9999)
        raster(contributor, grid, codes, 0)
        with rasterio.open(elevation) as elev, rasterio.open(contributor) as owner:
            return qa._raster_metrics(archive, release, bounds, elev, owner, {})
    return measure


def test_seam_excess_ignores_terrain_steps(measure_seam):
    # The old all-pairs max rejected a terrain signal also present off seam.
    metrics, failures = measure_seam()
    assert failures == []
    assert metrics['seam_delta_lstar_max'] > 3
    seam = metrics['seam_excess']
    assert seam['actual'] == seam['expected'] == 96
    assert seam['ungated']['straddles_zero']['count'] == 32
    assert seam['ungated']['steep_step']['count'] == 32
    assert len(seam['top_ungated']) == 32  # straddle and steep overlap, no duplicate pair
    assert seam['top_ungated'][0]['endpoints'] == [[13, 1345, 3232, 224, 127],
                                                  [13, 1345, 3232, 224, 128]]


def test_seam_excess_detects_texture_step(measure_seam):
    # Even with some same-source texture in the baseline, a concentrated flat-water seam fails.
    metrics, failures = measure_seam(texture=True)
    assert failures == ['seam_excess']
    flat = next(b for b in metrics['seam_excess']['bins'] if b['seam_pairs'] == 128)
    assert flat['actual'] == 128 and 0 < flat['expected'] < 64


def test_seam_bin_edges():
    # Exact cut points enter the higher bin; zero depth, 2 m steps and missing depth are not gated.
    low = np.array([-92, -91.44, -30, -10, -3, -3, -2, -.5, np.nan])
    high = np.array([-92, -91.44, -29.75, -9.5, -2, -1, 0, .5, np.nan])
    counts = qa._seam_bin_counts(low, high, np.array([3, 4, 4, 4, 4, 4, 4, 4, 4]))
    assert np.flatnonzero(counts[:, 0]).tolist() == [0, 4, 9, 14, 19]
    assert counts[[0, 4, 9, 14, 19]].tolist() == [[1, 0], [1, 1], [1, 1], [1, 1], [1, 1]]


@pytest.mark.parametrize(('pairs', 'actual', 'same_over', 'other_expected', 'failed', 'failed_bin'), [
    (100, 25, 0, 0, False, False),     # no baseline; exactly the floor
    (100, 26, 0, 0, True, False),
    (100, 50, 20, 0, False, False),    # E=20; exactly the aggregate limit
    (100, 51, 20, 0, True, False),
    (999, 176, 10, 100, False, False),  # diluted aggregate; small bin is not gated
    (1000, 175, 10, 100, False, False),  # E=100; exactly the local limit
    (1000, 176, 10, 100, True, True),
])
def test_seam_excess_thresholds(pairs, actual, same_over, other_expected, failed, failed_bin):
    # A global-only guard would miss a concentrated excess; strict > preserves equality at each limit.
    seam, same = np.zeros((20, 2), dtype=int), np.zeros((20, 2), dtype=int)
    seam[0], seam[1] = (pairs, actual), (other_expected, 0)
    same[0], same[1] = (100 if same_over else 0, same_over), (100, 100)
    report, excess = qa._seam_excess(seam, same)
    assert report['actual'] == actual
    assert report['expected'] == pytest.approx(pairs * same_over / 100 + other_expected)
    assert report['bins'][0]['failed'] is failed_bin
    assert excess is failed
