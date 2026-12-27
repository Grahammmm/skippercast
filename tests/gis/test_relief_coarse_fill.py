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


def resampled(spacing, side=SIDE):
    """A linear resample of points ``spacing`` cells apart, as the stripes are."""
    coarse = RNG.uniform(-80, -40, (side // spacing + 2,) * 2)
    at = np.arange(side) / spacing
    rows, cols = np.meshgrid(at, at, indexing='ij')
    return ndimage.map_coordinates(coarse, [rows, cols], order=1)


def coned(tmp_path):
    """West half resampled from 30 m, east half measured."""
    values = measured()
    values[:, :SIDE // 2] = resampled(30)[:, :SIDE // 2]
    return write(tmp_path / 'coned.tif', values)


def cover(tmp_path, width_m=SIDE, res=4):
    """A survey of ``res`` metres over the western ``width_m`` metres."""
    values = -55 + RNG.normal(0, 0.05, (SIDE // res, width_m // res))
    return (write(tmp_path / f'blue{res}.tif', values, res=res), float(res))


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


@pytest.mark.parametrize(('spacing', 'survey_res', 'goes'), [
    (2, 4, False), (3, 4, False),            # finer than the survey: kept
    (5, 4, True), (5, 8, False),             # 5 m fill gives way only to the 4 m survey
    (10, 4, True), (10, 8, True), (10, 16, False),  # only a survey finer than the fill
    (30, 16, True), (30, 32, False),
])
def test_only_a_coarser_resample_gives_way_and_only_to_a_finer_survey(tmp_path, spacing, survey_res, goes):
    source = write(tmp_path / 'coned.tif', resampled(spacing))

    count = coarse_fill.drop_fill(source, [cover(tmp_path, res=survey_res)], tmp_path / 'out.tif')

    assert (count == SIDE * SIDE) if goes else (count == 0 and not (tmp_path / 'out.tif').exists())


def test_a_cover_stands_in_only_where_it_is_not_itself_interpolated(tmp_path):
    source = write(tmp_path / 'coned.tif', resampled(30))
    # A 4 m survey, measured over its western 256 m and drawn from 40 m points east of that.
    values = resampled(10, SIDE // 4)
    values[:, :64] = -55 + RNG.normal(0, 0.05, (SIDE // 4, 64))
    blue = (write(tmp_path / 'blue.tif', values, res=4), 4.0)

    count = coarse_fill.drop_fill(source, [blue], tmp_path / 'out.tif')

    gone = read(tmp_path / 'out.tif') == NODATA
    assert count == SIDE * 256 and gone[:, :256].all() and not gone[:, 256:].any()


@pytest.mark.parametrize(('spacing', 'goes'), [(5, False), (30, True)])
def test_partly_resolving_4m_survey_keeps_its_coarser_cover_role(tmp_path, spacing, goes):
    source = write(tmp_path / 'coned.tif', resampled(spacing))
    blue = (write(tmp_path / 'blue.tif', resampled(6, SIDE // 4), res=4), 4.0)
    target = tmp_path / 'out.tif'

    count = coarse_fill.drop_fill(source, [blue], target)

    assert count == (SIDE * SIDE if goes else 0)
    assert target.exists() == goes


def test_a_survey_wider_than_the_tile_lands_in_place(tmp_path):
    source = write(tmp_path / 'coned.tif', resampled(30))
    values = -55 + RNG.normal(0, 0.05, (400, 400))
    values[:, 264:] = NODATA  # starts 800 m west and north of the tile; data ends 256 m into it
    blue = (write(tmp_path / 'blue.tif', values, res=4, west=499200.0, north=3770800.0), 4.0)
    away = (write(tmp_path / 'away.tif', values, res=4, west=600000.0), 4.0)

    assert coarse_fill.drop_fill(source, [away], tmp_path / 'none.tif') == 0
    count = coarse_fill.drop_fill(source, [away, blue], tmp_path / 'out.tif')

    gone = read(tmp_path / 'out.tif') == NODATA
    assert count == SIDE * 256 and gone[:, :256].all() and not gone[:, 256:].any()


@pytest.mark.parametrize('end', [10, 1])
def test_a_tile_that_ends_inside_a_survey_block_judges_the_whole_block(tmp_path, end):
    """The tile's right and bottom edges fall ``end`` cells into a block of an interpolated survey."""
    source = write(tmp_path / 'coned.tif', resampled(30))
    west_north = (500000.0 - end * 4, 3770000.0 + end * 4)
    blue = (write(tmp_path / 'blue.tif', resampled(10, 256), res=4, west=west_north[0], north=west_north[1]), 4.0)

    assert coarse_fill.drop_fill(source, [blue], tmp_path / 'out.tif') == 0


def test_a_survey_with_too_few_cells_to_judge_replaces_nothing(tmp_path):
    values = -55 + RNG.normal(0, 0.05, (SIDE // 4, SIDE // 4))
    values[1::2] = NODATA  # every other line: no cell has both neighbours
    blue = (write(tmp_path / 'blue.tif', values, res=4), 4.0)

    assert coarse_fill.drop_fill(coned(tmp_path), [blue], tmp_path / 'out.tif') == 0


def row(path, source_id, resolution, support=None):
    return {'id': f'{source_id}-{Path(path).stem}', 'source_id': source_id, 'path': str(path),
            'sha256': receipts.sha256_file(path), 'resolution_m': resolution, 'support_path': support}


def test_only_the_coned_row_is_repointed_and_it_remembers_its_original(tmp_path):
    fill, blue = coned(tmp_path), cover(tmp_path)[0]
    selected = [row(fill, 'usgs-coned-ca-8658', 1.0), row(blue, 'noaa-bluetopo', 4.0)]
    original, other = selected[0]['sha256'], dict(selected[1])

    dropped = coarse_fill.replace(selected, tmp_path / 'building', tmp_path / 'select')

    first = selected[0]
    assert dropped == {first['id']: SIDE * SIDE // 2} and selected[1] == other
    built = tmp_path / 'building' / 'coarse-fill' / f"{first['id']}.tif"
    assert first['path'] == str(tmp_path / 'select' / 'coarse-fill' / built.name)
    assert first['sha256'] == receipts.sha256_file(built) and first['original_sha256'] == original


def masked(path, values, mask):
    """``write`` with an internal mask; the hidden cells keep their stored values."""
    with rasterio.Env(GDAL_TIFF_INTERNAL_MASK=True):
        write(path, values)
        with rasterio.open(path, 'r+') as out:
            out.write_mask(mask)
    return path


def test_the_copy_keeps_the_cells_the_original_masks(tmp_path):
    values = measured()
    values[:, :SIDE // 2] = resampled(30)[:, :SIDE // 2]
    mask = np.full(values.shape, 255, dtype='uint8')
    mask[-64:, -64:] = 0  # measured side: nothing covers or drops it, and it does not hold NODATA
    source, target = masked(tmp_path / 'coned.tif', values, mask), tmp_path / 'out.tif'

    count = coarse_fill.drop_fill(source, [cover(tmp_path, width_m=SIDE // 2)], target)

    with rasterio.open(target) as grid:
        valid = grid.read_masks(1) != 0
    assert count == SIDE * SIDE // 2
    assert not valid[:, :SIDE // 2].any() and not valid[-64:, -64:].any()
    assert valid[:, SIDE // 2:].sum() == SIDE * SIDE // 2 - 64 * 64


def test_a_cover_with_its_own_mask_replaces_nothing(tmp_path):
    # The warp ignores a mask band beside a nodata value, so it cannot say where such a survey has data.
    values = np.full((SIDE // 4, SIDE // 4), -55.0)
    mask = np.zeros(values.shape, dtype='uint8')
    with rasterio.Env(GDAL_TIFF_INTERNAL_MASK=True):
        with rasterio.open(tmp_path / 'blue.tif', 'w', driver='GTiff', width=SIDE // 4, height=SIDE // 4, count=1,
                           dtype='float32', crs='EPSG:26911', transform=from_origin(500000.0, 3770000.0, 4, 4),
                           nodata=NODATA) as out:
            out.write(values.astype('float32'), 1)
            out.write_mask(mask)

    assert coarse_fill.drop_fill(coned(tmp_path), [(tmp_path / 'blue.tif', 4.0)], tmp_path / 'out.tif') == 0
    assert not (tmp_path / 'out.tif').exists()


def test_only_the_southern_tiles_thin_and_cudem_covers_nothing(tmp_path):
    fill, blue = coned(tmp_path), cover(tmp_path)[0]
    for source_id, other in (('usgs-coned-ca-9181', 'noaa-bluetopo'), ('usgs-coned-ca-8658', 'noaa-cudem-ca-ninth-8483')):
        selected = [row(fill, source_id, 1.0), row(blue, other, 4.0)]
        before = [dict(entry) for entry in selected]

        assert coarse_fill.replace(selected, tmp_path / 'building', tmp_path / 'select') == {}
        assert selected == before


def test_another_coned_tile_is_no_cover(tmp_path):
    other = write(tmp_path / 'next.tif', measured())
    selected = [row(coned(tmp_path), 'usgs-coned-ca-8658', 1.0), row(other, 'usgs-coned-ca-8657', 1.0)]
    before = [dict(entry) for entry in selected]

    assert coarse_fill.replace(selected, tmp_path / 'building', tmp_path / 'select') == {}
    assert selected == before
