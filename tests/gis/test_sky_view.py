"""A different evaluation order for native sky view must keep the kit's exact results."""
import math

import numpy as np
import pytest

from skippercast import style
from skippercast.relief import nearshore

pytestmark = pytest.mark.gis


def original(z, cell_m, radius, ve, directions, lighting=None):
    """Reference ray calculation before the striped reduction."""
    assert lighting is None
    h, w = z.shape
    zz = z * ve
    padded = np.pad(zz, radius, mode="edge")
    out = np.zeros_like(z)
    for k in range(directions):
        angle = math.tau * k / directions
        horizon = np.full(z.shape, -np.inf)
        for step in range(1, radius + 1):
            y = radius + round(-step * math.sin(angle))
            x = radius + round(step * math.cos(angle))
            delta = padded[y:y + h, x:x + w] - zz
            horizon = np.maximum(horizon, np.arctan(delta / (step * cell_m)))
        out += (1 - np.sin(np.clip(horizon, 0, None))) / directions
    return out


@pytest.mark.parametrize("shape,cell,radius,directions", [
    ((1, 73), 1., 40, 16), ((89, 1), 2., 20, 16), ((63, 71), 1., 40, 16),
    ((64, 51), 2., 20, 16), ((65, 105), 1., 40, 16), ((149, 67), 2., 20, 13),
    ((143, 39), 4., 10, 16), ((67, 9), 10., 4, 16), ((1, 1), 1., 0, 4),
])
def test_exact_horizon_across_stripe_and_grid_edges(shape, cell, radius, directions):
    rng = np.random.default_rng(41)
    z = rng.normal(-13, 7, size=shape)
    # Repeated slopes, identical heights and narrow ridges straddling the working rows.
    z[:, :11] = np.arange(shape[0])[:, None] / 8
    z[61:67, 11:] = -120
    z[64:65] = 3
    keep = z.copy()
    for grid in (z, z[:, ::-1]):
        args = (grid, cell, radius, 2., directions)
        assert nearshore._sky_view(*args).tobytes() == original(*args).tobytes()
    np.testing.assert_array_equal(z, keep)


def test_one_angle_per_direction_and_cell(monkeypatch):
    z = np.random.default_rng(7).normal(size=(129, 57))
    seen = []
    atan = np.arctan

    def track(x):
        seen.append(x.size)
        return atan(x)

    monkeypatch.setattr(np, 'arctan', track)
    nearshore._sky_view(z, 1., 40, 2., 16)
    assert sum(seen) == 16 * z.size
    assert max(seen) <= 64 * z.shape[1]


def test_reduced_precision_uses_original_angle_rounding():
    # A float32 arctan on each sample rounds before the float64 horizon comparison.
    z = np.random.default_rng(8).normal(size=(67, 13)).astype(np.float32)
    args = (z, 1., 40, 2., 16)
    assert nearshore._sky_view(*args).tobytes() == original(*args).tobytes()


def test_marked_boundary_never_uses_the_ordinary_horizon():
    labels = np.ones((97, 12), dtype='uint32')
    labels[:, 6:] = 2
    links = np.array([(1 << 32) | 2, (2 << 32) | 1], dtype='uint64')
    z = np.where(labels == 2, -10., -14.)
    args = (z, 1., 40, 2., 16)
    assert nearshore._sky_view(*args).min() < 1
    np.testing.assert_array_equal(nearshore._sky_view(*args, lighting=(labels, links)), np.ones_like(z))


def test_native_feather_join_and_both_paints_are_unchanged(monkeypatch):
    # Real shading, high-pass and lower-grid join on opposite sides of two stripe edges.
    baked = style.load().view('baked')
    z = np.random.default_rng(11).uniform(-24, -18, size=(137, 61))
    z[:31, :19] = np.nan
    z[60:67, 2:8] = 2
    weight = np.ones_like(z)
    weight[32:131, :23] = np.linspace(0, 1, 23)

    def render():
        args = (1, (0, 0, 61, 137), baked)
        lower = nearshore.Nearshore(np.full_like(z, -25.), *args)
        view = nearshore.Nearshore(z, *args, sky_view_join=(lower, weight))
        return [view.shade(), *(nearshore.to_bytes(view.base(k)) for k in ('overview', 'closeup'))]

    after = render()
    monkeypatch.setattr(nearshore, '_sky_view', original)
    for new, old in zip(after, render(), strict=True):
        assert new.tobytes() == old.tobytes()
