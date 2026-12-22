"""Pro Grounds water routes (scripts/build_grounds_water.py): the shortest way round land, on a small synthetic coast.

Contracts protected: open water adds nothing to the straight line, whatever the direction; land in the way adds the way
round and is never jumped, not even at a corner; water that is cut off gives no route; a port without open water near
it is reported, not guessed.
"""
import math

from affine import Affine
import numpy as np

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


def test_a_port_without_open_water_near_it_is_reported():
    # The pond at the port is water, but not the way out.
    around = [(-10, -10, -1, 10), (1, -10, 10, 10), (-1, 1, 1, 10), (-1, -10, 1, -1)]
    assert distances(around, [block("sea", 35.5, -120.0)]) is None
