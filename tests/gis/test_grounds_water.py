"""Pro Grounds water routes (scripts/build_grounds_water.py): the shortest way round land, on a small synthetic coast.

Contracts protected: open water adds nothing to the straight line, whatever the direction; land in the way adds the way
round and is never jumped, not even at a corner; a missing depth is never water; water that is cut off gives no route; a port without open water near
it is reported, not guessed; the zone build reads the file as written, and refuses it for a port that moved.
"""
import json
import math
from types import SimpleNamespace

from affine import Affine
import numpy as np
import pytest
import rasterio

from scripts import build_grounds_water as bw
from skippercast.fleet.grounds import zones

PORT = (35.0, -120.0)


def block(name, lat, lon):
    return zones.Block(name, "1", (lat, lon), ((lon, lat),), 1.0, "2021-2024", 10)


def coast(*land):
    """A depth grid 0.1 minute fine, 80 minutes each way from the port, with boxes of land (west, south, east, north) in minutes."""
    z = np.full((1600, 1600), -10.0, dtype="float32")
    for west, south, east, north in land:
        z[round((80 - north) * 10):round((80 - south) * 10), round((west + 80) * 10):round((east + 80) * 10)] = 5.0
    step = 0.1 / 60
    return z, Affine(step, 0, PORT[1] - 80 / 60, 0, -step, PORT[0] + 80 / 60)


def distances(land, blocks):
    return bw.port_distances(bw.Sea(*coast(*land), PORT), blocks)


def test_open_water_adds_nothing_in_any_direction():
    ring = [block(str(a), PORT[0] + 40 / 60 * math.sin(math.radians(a)), PORT[1] + 40 / 60 * math.cos(math.radians(a)))
            for a in range(0, 360, 7)]
    assert distances((), ring) == {}


def test_land_in_the_way_adds_the_way_round():
    # A wall 1 minute wide, from 20 minutes south of the port's latitude up to 10 minutes north of it, 5 minutes west.
    behind, beside, north = block("behind", 35.0, -120 - 10 / 60), block("beside", 35.0, -120 - 3 / 60), block("north", 35.5, -120.0)
    found = distances([(-6, -20, -5, 10)], [behind, beside, north])
    assert set(found) == {"behind"}
    k = math.cos(math.radians(35))
    shortest = math.hypot(5 * k, 10) + 1 * k + math.hypot(4 * k, 10)
    # The best corner of a 1' block and cells of a quarter minute: up to three quarters of a mile either way.
    assert abs(found["behind"] - shortest) < 0.75


def test_water_that_is_cut_off_has_no_route():
    # A closed box of land around the lake, and a block past the radius.
    walls = [(-20, 5, -10, 6), (-20, 14, -10, 15), (-20, 5, -19, 15), (-11, 5, -10, 15)]
    assert distances(walls, [block("lake", 35 + 10 / 60, -120 - 15 / 60), block("far", 36.1, -120.0)]) == {"lake": None}


def test_a_route_never_slips_between_two_corners():
    wet = np.ones((3, 3), bool)
    wet[0, 1] = wet[1, 0] = False
    assert (1, 1) not in bw.routes(wet, (0, 0), (1, 1), 9)
    # A long step needs both cells it passes.
    wet = np.ones((2, 3), bool)
    wet[0, 1] = False
    assert math.isclose(bw.routes(wet, (0, 0), (1, 1), 9)[1, 2], math.sqrt(2) + 1)


def reader(tmp_path, monkeypatch, z, transform, ports, nodata=None):
    """Run the script on a grid file; the result reads one port of its file the way the zone build does."""
    grid, output = tmp_path / "grid.tif", tmp_path / "water.json"
    with rasterio.open(grid, "w", driver="GTiff", height=1600, width=1600, count=1, dtype="float32", crs="EPSG:4326", transform=transform,
                       nodata=nodata) as dst:
        dst.write(z, 1)
    monkeypatch.setattr(bw, "load_region", lambda region: SimpleNamespace(ports=[SimpleNamespace(id=k, point=v) for k, v in ports.items()]))
    monkeypatch.setattr(bw, "_catalog_access_url", lambda source: "https://example.invalid")
    monkeypatch.setattr(zones, "fetch_blocks", lambda *a, **k: ([], {"data_last_edit": 7}))
    monkeypatch.setattr(zones, "parse_blocks", lambda features: ([block("behind", 35.0, -120 - 10 / 60), block("north", 35.5, -120.0)], {}))
    assert bw.main(["--region", "XX", "--crfs-source", "crfs", "--grid", str(grid), "--grid-url", "synthetic", "--output", str(output)]) == 0
    assert output.stat().st_mode & 0o777 == 0o600

    def read(port, point):
        return zones.parse_water(json.loads(output.read_text()), {port: point}, source="crfs", layer_edit=7, reach_nm=60.0)
    return read


def test_the_written_file_is_what_the_zone_build_reads(tmp_path, monkeypatch):
    ports = {"coast": PORT, "inland": (35.0, -119.0)}
    read = reader(tmp_path, monkeypatch, *coast((-6, -20, -5, 10), (30, -80, 80, 80)), ports)
    found = read("coast", PORT)["coast"]
    assert set(found) == {"behind"} and found["behind"] > 15
    with pytest.raises(ValueError, match="has moved"):
        read("coast", (35.001, -120.0))
    with pytest.raises(ValueError, match="no water distances"):
        read("inland", ports["inland"])


def test_a_missing_depth_is_never_a_way_through(tmp_path, monkeypatch):
    # The wall has gaps full of water, each with a line one pixel wide that has no usable depth: the declared value, and
    # values nobody declared, below and above every real one.
    z, transform = coast((-6, -20, -5, 10))
    wall = slice(740, 750)
    for k, value in enumerate((-50.0, -9999.0, -30740.5, -np.inf, np.nan, np.inf, 9999.0, 1e20)):
        z[770 + 10 * k:780 + 10 * k, wall] = -10.0
        z[770 + 10 * k:780 + 10 * k, 745] = value
    assert reader(tmp_path, monkeypatch, z, transform, {"coast": PORT}, nodata=-50.0)("coast", PORT)["coast"]["behind"] > 20
    # The same place with a real depth is a way through, and the straight line stands.
    z[790:800, wall] = -10.0
    assert reader(tmp_path, monkeypatch, z, transform, {"coast": PORT}, nodata=-50.0)("coast", PORT) == {"coast": {}}


def test_a_port_without_open_water_near_it_is_reported():
    # The pond at the port is water, but not the way out.
    around = [(-10, -10, -1, 10), (1, -10, 10, 10), (-1, 1, 1, 10), (-1, -10, 1, -1)]
    assert distances(around, [block("sea", 35.5, -120.0)]) is None


def test_a_route_does_not_start_past_missing_depths():
    z, transform = coast()
    for value, found in ((5.0, {}), (np.nan, None)):
        z[790:810, 790:810] = value
        assert bw.port_distances(bw.Sea(z, transform, PORT), [block("sea", 35.5, -120.0)]) == found
    # All water again, but the grid stops half a mile north of the port, or inside the port's own cell: what lies past its
    # edge is not known either.
    z[790:810, 790:810] = -10.0
    for rows in (795, 800):
        assert bw.port_distances(bw.Sea(z[:rows], transform, PORT), [block("sea", 35.5, -120.0)]) is None
