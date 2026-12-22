"""AGE-7023: CoNED water resampled from a coarse grid gives way to a finer survey, and only that."""
from pathlib import Path

import pytest

np = pytest.importorskip('numpy')
rasterio = pytest.importorskip('rasterio')
pytest.importorskip('scipy')

from rasterio.transform import from_origin  # noqa: E402
from scipy import ndimage  # noqa: E402

from skippercast.relief import coarse_fill, receipts  # noqa: E402

SIDE, NODATA = 640, -32767.0
RNG = np.random.default_rng(828)


def write(path, values, res=1.0, west=500000.0, north=3770000.0):
    with rasterio.open(path, 'w', driver='GTiff', width=values.shape[1], height=values.shape[0], count=1,
                       dtype='float32', crs='EPSG:26911', transform=from_origin(west, north, res, res),
                       nodata=NODATA) as out:
        out.write(values.astype('float32'), 1)
    return path


def read(path):
    with rasterio.open(path) as grid:
        return grid.read(1)


def measured():
    """A 1 m bottom that bends at every cell."""
    return -60 + RNG.normal(0, 0.05, (SIDE, SIDE))


def resampled(spacing):
    """A linear resample of points ``spacing`` metres apart, as the stripes are."""
    coarse = RNG.uniform(-80, -40, (SIDE // spacing + 2,) * 2)
    at = np.arange(SIDE) / spacing
    rows, cols = np.meshgrid(at, at, indexing='ij')
    return ndimage.map_coordinates(coarse, [rows, cols], order=1)


def coned(tmp_path):
    """West half resampled from 30 m, east half measured."""
    values = measured()
    values[:, :SIDE // 2] = resampled(30)[:, :SIDE // 2]
    return write(tmp_path / 'coned.tif', values)


def cover(tmp_path, width_m=SIDE):
    return write(tmp_path / 'blue.tif', np.full((SIDE // 4, width_m // 4), -55.0), res=4.0)


def test_drops_the_covered_resample_and_keeps_the_measured_bottom(tmp_path):
    source, target = coned(tmp_path), tmp_path / 'out.tif'
    before = source.read_bytes()

    count = coarse_fill.drop_fill(source, [cover(tmp_path)], target)

    after, original = read(target), read(source)
    gone = after == NODATA
    assert count == gone.sum() == SIDE * SIDE // 2
    assert gone[:, :SIDE // 2].all() and not gone[:, SIDE // 2:].any()
    assert (after[~gone] == original[~gone]).all()
    assert source.read_bytes() == before


def test_keeps_the_resample_where_nothing_else_has_data(tmp_path):
    source, target = coned(tmp_path), tmp_path / 'out.tif'

    count = coarse_fill.drop_fill(source, [cover(tmp_path, width_m=160)], target)

    gone = read(target) == NODATA
    assert count == SIDE * 160 and gone[:, :160].all() and not gone[:, 160:].any()
    assert coarse_fill.drop_fill(source, [], tmp_path / 'none.tif') == 0
    assert not (tmp_path / 'none.tif').exists()


@pytest.mark.parametrize('spacing', [2, 5, 10])
def test_a_finer_resample_is_left_alone(tmp_path, spacing):
    source = write(tmp_path / 'coned.tif', resampled(spacing))

    assert coarse_fill.drop_fill(source, [cover(tmp_path)], tmp_path / 'out.tif') == 0
    assert not (tmp_path / 'out.tif').exists()


def row(path, source_id, resolution, support=None):
    return {'id': f'{source_id}-{Path(path).stem}', 'source_id': source_id, 'path': str(path),
            'sha256': receipts.sha256_file(path), 'resolution_m': resolution, 'support_path': support}


def test_only_the_coned_row_is_repointed_and_it_remembers_its_original(tmp_path):
    fill, blue = coned(tmp_path), cover(tmp_path)
    selected = [row(fill, 'usgs-coned-ca-8658', 1.0), row(blue, 'noaa-bluetopo', 4.0)]
    original, other = selected[0]['sha256'], dict(selected[1])

    dropped = coarse_fill.replace(selected, tmp_path / 'building', tmp_path / 'select')

    first = selected[0]
    assert dropped == {first['id']: SIDE * SIDE // 2} and selected[1] == other
    built = tmp_path / 'building' / 'coarse-fill' / f"{first['id']}.tif"
    assert first['path'] == str(tmp_path / 'select' / 'coarse-fill' / built.name)
    assert first['sha256'] == receipts.sha256_file(built) and first['original_sha256'] == original


def test_a_coarse_neighbour_does_not_replace_it(tmp_path):
    selected = [row(coned(tmp_path), 'usgs-coned-ca-8658', 1.0), row(cover(tmp_path), 'noaa-bluetopo', 32.0)]
    before = [dict(entry) for entry in selected]

    assert coarse_fill.replace(selected, tmp_path / 'building', tmp_path / 'select') == {}
    assert selected == before
