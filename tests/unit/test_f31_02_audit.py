"""F31-02: reconcile requested USGS work before filtering on prerequisite evidence."""

import hashlib
import zipfile

import pytest


def no_transport(*args, **kwargs):
    pytest.fail('This receipt must be produced without a transport call')


@pytest.fixture
def raster_zip(tmp_path):
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin

    tif = tmp_path / 'synthetic.tif'
    with rasterio.open(tif, 'w', driver='GTiff', width=2, height=2, count=1,
                       dtype='uint8', crs='EPSG:4326', transform=from_origin(0, 1, 0.5, 0.5)) as raster:
        raster.write(np.full((2, 2), 3, dtype='uint8'), 1)
    archive = tmp_path / 'synthetic.zip'
    with zipfile.ZipFile(archive, 'w') as bundle:
        bundle.write(tif, tif.name)
    return archive.read_bytes()


@pytest.mark.gis
@pytest.mark.parametrize(('selection', 'status', 'count', 'inspected'), [
    ('mixed', 'degraded', 2, 1), ('matched', 'ok', 2, 2), ('non-grid-only', 'empty', 0, 0),
])
def test_native_inspections_reconcile_catalog_products(tmp_path, raster_zip, selection, status, count, inspected):
    # Metadata availability decides whether work can run, not whether a grid
    # was requested. Non-grid products do not become missing prerequisites.
    from research.scripts import inspect_usgs_native_grids as native

    ident = 'SYNTHETIC'
    prefix = f'https://pubs.usgs.gov/ds/781/{ident}'

    kinds = ['cmecs'] if selection == 'non-grid-only' else ['bathymetry', 'seafloor_character', 'cmecs']
    products, records = [], []
    for kind in kinds:
        archive_url = f'{prefix}/data/{kind}.zip'
        metadata_url = f'{prefix}/metadata/{kind}.xml'
        products.append({'kind': kind, 'archive_url': archive_url, 'metadata_url': metadata_url,
                         'description': kind, 'filename': f'{kind}.zip'})
        if kind == 'cmecs':
            records.append({'status': 'ok', 'block_id': ident, 'kind': kind, 'metadata_url': metadata_url})
            continue
        if kind == 'seafloor_character' and selection == 'mixed':
            records.append({'status': 'failed', 'block_id': ident, 'kind': kind, 'metadata_url': metadata_url})
            continue
        records.append({'status': 'ok', 'block_id': ident, 'kind': kind, 'metadata_url': metadata_url,
                        'xml_sha256': '0' * 64,
                        'bounds': {'westbc': 0, 'eastbc': 1, 'southbc': 0, 'northbc': 1}})
        key = hashlib.sha256(archive_url.encode()).hexdigest()[:16]
        (tmp_path / f'{ident}-{kind}-{key}.zip').write_bytes(raster_zip)
    inventory = {'scope': 'usgs-state-waters-map-block-links', 'blocks': [{
        'id': ident, 'products': {product['kind']: [product] for product in products},
    }]}
    report = native.inspect(inventory, {'scope': 'usgs-state-waters-native-metadata',
                                        'records': records}, tmp_path, fetcher=no_transport)
    assert (report['health']['status'], report['product_count'], report['inspected_count']) == (
        status, count, inspected)
    assert [row['kind'] for row in report['products'] if row['valid_pixels'] == 4] == kinds[:inspected]
    if selection == 'mixed':
        omission, = report['omissions']
        assert (omission['block_id'], omission['kind'], omission['archive_url'], omission['metadata_url']) == (
            ident, 'seafloor_character', products[1]['archive_url'], products[1]['metadata_url'])
        assert 'metadata audit' in omission['issue']
        assert report['health']['issues'] == [omission['archive_url']]
    else:
        assert report.get('omissions', []) == report['health']['issues'] == []
