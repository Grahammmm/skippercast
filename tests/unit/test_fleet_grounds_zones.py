"""Pro Grounds zone map: fleet bands, suppression, differencing and the expected-effort score (spec 007, check 2).

Contracts protected: no shown zone rests on fewer than 3 boats or 3 known owners (HOLDS H8; an unknown
owner never counts as a distinct one, and stored matches are redone against one registry, so an older
registry or match rule never adds a boat or an owner; one boat page is never two boats, and one owner
under two spellings is never two owners); every zone says its boats are only "likely"
identified; two shown zones can never be differenced down to one or two boats; no block wholly inside protected areas is
shown, and protected areas that cannot be read stop the build; blocks are ordered by the tested survey value only,
among the blocks really shown; a reach table that cannot be read or lacks a trip type, and inputs that leave no usable
trip, stop the build and leave the earlier map as it was; a block behind land counts for a trip only when the way
round is within its reach, and distances made for another survey layer or another port stop the build; a CRFS -9999 is unavailable, never a zero catch; a changed
CRFS schema raises instead of mapping nothing; outputs are 0600 and standard output carries no boat ids.
Synthetic, in memory, offline.
"""
import argparse
from dataclasses import replace
import json
import os
from pathlib import Path
import stat
import tempfile
import types
import unittest
from unittest import mock
from urllib.parse import parse_qs, urlsplit

from skippercast import http
from skippercast.fleet.grounds import __main__ as cli
from skippercast.fleet.grounds import depth, zones
from skippercast.paths import repo_root

PORT = (35.0, -120.0)


def trip(key, vessel, owner, reach, season="summer", anglers=10, fish=50, port="harbor-a"):
    return zones.Trip(key, vessel, owner, port, season, reach, anglers, fish)


def feature(box, lat, lon, recent=2.0, whole=3.0, samples=10, size=1 / 60):
    ring = [[lon, lat], [lon + size, lat], [lon + size, lat + size], [lon, lat + size], [lon, lat]]
    return {"attributes": {"BlockBox": box, "All_21_24": recent, "CPUA_All": whole, "Samples": samples,
                           "Catch": "RCGL", "Trip": "Bottomfish"}, "geometry": {"rings": [ring]}}


def square(west, south, east, north):
    """A clockwise (outer) ring, as the layer draws it."""
    return [[west, south], [west, north], [east, north], [east, south], [west, south]]


def area(name, *rings):
    return {"attributes": {"NAME": name, "Type": "SMR"}, "geometry": {"rings": list(rings)}}


FAR_AREA = area("Far Reserve", square(-130.0, 40.0, -129.0, 41.0))
CRFS_URL, AREAS_URL, LINE_URL = (f"https://example.test/{name}/0" for name in ("crfs", "areas", "line"))
SHORE_LIMIT = {"from": "2026-07-01", "to": "2026-09-30", "open_side": "shoreward", "open_species": "all"}


def depth_rules(folder, *limits):
    path = Path(folder) / "depth.json"
    path.write_text(json.dumps({"species_group": "rcgl", "not_in_group": ["Sanddab"], "reviewed": {"from": "2026-01-01", "to": "2026-12-31"}, "limits": limits,
                                "line": {"source": "line-test", "fathoms": 50, "south_of": 36.0, "ends": [36.0, 34.0], "names": ["coast"]}}))
    return str(path)


def water_doc(**changes):
    return {"source": "crfs-test", "layer_last_edit": 7, "radius_nm": 60.0, "points": {"harbor-a": PORT},
            "ports": {"harbor-a": {}, "harbor-b": {}}, **changes}


def water_file(folder, **changes):
    path = Path(folder) / "water.json"
    path.write_text(json.dumps(water_doc(**changes)))
    return str(path)


def depth_line(lon):
    return {"attributes": {"area_name": "coast", "START_Fath": 50}, "geometry": {"paths": [[[lon, 36.0], [lon, 34.0]]]}}


def layers(blocks, areas=(FAR_AREA,), lines=None):
    """A ``get`` for the layers of a zone build; the depth line may be asked for only when a test gives one."""
    def get(url):
        if url.startswith(LINE_URL) and lines is None:
            raise AssertionError("the depth line was asked for although no trip was under a limit")
        fields, features = ((zones.AREA_FIELDS, areas) if url.startswith(AREAS_URL) else
                            (depth.LINE_FIELDS, lines) if url.startswith(LINE_URL) else (zones.CRFS_FIELDS, blocks))
        doc = ({"fields": [{"name": n} for n in fields], "name": "layer", "editingInfo": {"dataLastEditDate": 7}} if url.endswith("?f=json")
               else {"features": list(features)})
        return types.SimpleNamespace(body=json.dumps(doc).encode())
    return get


class TripsTest(unittest.TestCase):
    def test_group_species_and_trip_reach(self):
        g = zones.GROUPS["rcgl"]
        self.assertEqual(zones.group_fish([{"species": "Rockcod", "count": 5}, {"species": "Lingcod", "count": 2},
                                           {"species": "Bocaccio", "count": 1}, {"species": "Sculpin", "count": 9},
                                           {"species": "Pacific Bluefin Tuna", "count": 3}], g), 8)
        self.assertEqual(zones.trip_range("1/2 Day Trip"), 8.0)
        self.assertEqual(zones.trip_range("Full Day Trip"), 25.0)
        self.assertEqual(zones.trip_range("1.5 Day Trip"), 50.0)
        self.assertEqual([zones.trip_range(f"{h} Hour") for h in (6, 8, 12, 24)], [8.0, 15.0, 25.0, 50.0])
        self.assertIsNone(zones.trip_range("Whale Watch"))

    def test_a_reach_table_replaces_the_assumed_reach_or_is_refused(self):
        table = zones.parse_ranges([["half", 12], ["full", 30.5]])
        self.assertEqual([zones.trip_range(t, table) for t in ("Half Day", "Full Day", "1/2 Day")], [12.0, 30.5, None])
        for bad in ([], None, {}, 7, [["half"]], [["", 5]], [["(", 5]], [["half", 0]], [["half", -1]], [["half", 1000]],
                    [["half", None]], [["half", float("nan")]], [["half", 12], ["full", "far"]]):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, "reach table"):
                zones.parse_ranges(bad)

    def test_only_matched_group_trips_from_area_ports_once(self):
        base = {"date": "2026-07-04", "boat": "A", "landing_slug": "l", "trip_type": "1/2 Day Trip", "anglers": 10,
                "city": "Town A", "catches": [{"species": "Rockfish", "count": 40}],
                "match": {"matched": True, "vessel_id": "v1", "operator_id": "o1"}}
        rows = [base, dict(base), {**base, "boat": "B", "match": {"matched": False}},
                {**base, "boat": "C", "city": "Elsewhere"}, {**base, "boat": "D", "catches": [{"species": "Bonito",
                                                                                              "count": 4}]},
                {**base, "boat": "E", "trip_type": "Whale Watch"}]
        trips, skipped = zones.load_trips(rows, port_of=lambda c: "harbor-a" if c == "Town A" else None,
                                          area_ports={"harbor-a": PORT}, seasons={"summer": (6, 7, 8)},
                                          group=zones.GROUPS["rcgl"])
        self.assertEqual([(t.vessel, t.reach_nm, t.season, t.fish) for t in trips], [("v1", 8.0, "summer", 40)])
        self.assertEqual(dict(skipped), {"duplicate": 1, "unmatched": 1, "other-area": 1, "no-group-catch": 1,
                                         "unknown-trip-type": 1})

    def test_boats_with_unknown_owners_never_count_as_distinct_owners(self):
        # Three matched boats whose owner is unknown could all be one owner: they never reach the 3-owner floor.
        rows = [{"date": "2026-07-04", "boat": f"B{i}", "landing_slug": "l", "trip_type": "1/2 Day Trip",
                 "anglers": 10, "city": "Town A", "catches": [{"species": "Rockfish", "count": 40}],
                 "match": {"matched": True, "vessel_id": f"v{i}", "operator_id": None}} for i in range(3)]
        trips, skipped = zones.load_trips(rows, port_of=lambda c: "harbor-a", area_ports={"harbor-a": PORT},
                                          seasons={"summer": (6, 7, 8)}, group=zones.GROUPS["rcgl"])
        self.assertEqual((trips, dict(skipped)), ([], {"unknown-owner": 3}))
        known = [{**r, "match": {**r["match"], "operator_id": f"o{i}"}} for i, r in enumerate(rows[:2])]
        trips, _ = zones.load_trips(known + rows[2:], port_of=lambda c: "harbor-a", area_ports={"harbor-a": PORT},
                                    seasons={"summer": (6, 7, 8)}, group=zones.GROUPS["rcgl"])
        kept, lost = zones.fleet_bands(trips)
        self.assertEqual((kept, [len(b.trips) for b in lost]), ([], [2]))


class BandsTest(unittest.TestCase):
    def test_small_band_merges_into_the_shorter_neighbour_keeping_its_reach(self):
        short = [trip(i, f"v{i}", f"o{i}", 8.0) for i in range(3)]
        long_ = [trip(10, "v9", "o9", 25.0)]                      # one boat: may not stand alone
        kept, lost = zones.fleet_bands(short + long_)
        self.assertEqual([(b.reach_nm, len(b.trips)) for b in kept], [(8.0, 4)])
        self.assertEqual(lost, [])

    def test_a_band_never_borrows_boats_from_another_port(self):
        trips = [trip(i, f"v{i}", f"o{i}", 8.0) for i in range(3)] + [trip(9, "v9", "o9", 8.0, port="harbor-b")]
        kept, lost = zones.fleet_bands(trips)
        self.assertEqual([(b.port, b.boats) for b in kept], [("harbor-a", 3)])
        self.assertEqual([(b.port, b.boats) for b in lost], [("harbor-b", 1)])

    def test_lone_failing_band_is_dropped(self):
        kept, lost = zones.fleet_bands([trip(i, f"v{i}", "same-owner", 8.0) for i in range(5)])
        self.assertEqual(kept, [])
        self.assertEqual(len(lost[0].trips), 5)


class BlocksTest(unittest.TestCase):
    def test_missing_value_is_unavailable_not_zero(self):
        blocks, skipped = zones.parse_blocks([feature("561-59", 35.0, -120.0, recent=-9999, whole=4.0),
                                              feature("561-60", 35.0, -120.0, recent=-9999, whole=-9999),
                                              feature("607-100", 35.0, -120.0), {"attributes": {}}])
        self.assertEqual([(b.block, b.ten_minute, b.cpua, b.cpua_period) for b in blocks],
                         [("561-59", "561", 4.0, "2004-2024"), ("607-100", "607", 2.0, "2021-2024")])
        self.assertEqual(dict(skipped), {"no-catch-value": 1, "unreadable": 1})

    def test_changed_schema_raises_and_pages_are_followed(self):
        meta = {"fields": [{"name": n} for n in zones.CRFS_FIELDS], "editingInfo": {"dataLastEditDate": 1}}
        pages = [{"features": [feature("1-1", 35, -120)], "exceededTransferLimit": True},
                 {"features": [feature("1-2", 35, -120)]}]
        seen = []

        def get(url):
            seen.append(url)
            return types.SimpleNamespace(body=json.dumps(meta if url.endswith("?f=json") else pages.pop(0)).encode())
        features, layer = zones.fetch_blocks(get, "https://example.test/FeatureServer/0", (-121, 34, -119, 36))
        self.assertEqual(len(features), 2)
        self.assertIn("resultOffset=1", seen[-1])
        self.assertEqual(layer["data_last_edit"], 1)
        bad = {"fields": [{"name": "BlockBox"}]}
        with self.assertRaises(ValueError):
            zones.fetch_blocks(lambda url: types.SimpleNamespace(body=json.dumps(bad).encode()), "u", (0, 0, 1, 1))


class ProtectedTest(unittest.TestCase):
    def setUp(self):
        (self.block,), _ = zones.parse_blocks([feature("1-1", 35.0, -120.0, size=0.02)])

    def share(self, *rings):
        return zones.protected_share(self.block, zones.parse_areas([area("Reserve", *rings)]))

    def test_share_of_a_block_inside_an_area(self):
        self.assertEqual(self.share(square(-120.1, 34.9, -119.9, 35.1)), (1.0, ("Reserve",)))
        self.assertEqual(self.share(square(-120.0, 34.9, -119.99, 35.1)), (0.5, ("Reserve",)))
        self.assertEqual(self.share(square(-120.03, 34.9, -120.01, 35.1)), (0.0, ()))

    def test_a_hole_is_open_and_an_outer_ring_inside_another_is_not_a_hole(self):
        outer, inner = square(-120.1, 34.9, -119.9, 35.1), square(-120.05, 34.95, -119.95, 35.05)
        self.assertEqual(self.share(outer, inner[::-1])[0], 0.0)
        self.assertEqual(self.share(outer, inner)[0], 1.0)

    def test_two_areas_that_cover_a_block_together_close_it(self):
        west, east = area("West", square(-120.1, 34.9, -119.99, 35.1)), area("East", square(-119.99, 34.9, -119.9, 35.1))
        self.assertEqual(zones.screen_blocks([self.block], zones.parse_areas([west, east])), ([], 1))
        (kept,), closed = zones.screen_blocks([self.block], zones.parse_areas([west]))
        self.assertEqual((kept.protected, kept.protected_areas, closed), (0.5, ("West",), 0))

    def test_areas_that_cannot_be_read_stop_the_build(self):
        good = area("Reserve", square(-120.1, 34.9, -119.9, 35.1))
        for bad in ([], [good, {"attributes": {"NAME": "No boundary"}}], [good, area("", square(0, 0, 1, 1))],
                    [good, area("Line", [[0, 0], [1, 1], [0, 0]])]):
            with self.assertRaises(ValueError):
                zones.parse_areas(bad)

    def test_a_boundary_that_draws_no_closed_water_stops_the_build(self):
        # Each of these used to be accepted beside a valid area, and its water then read as open.
        good, box = area("Reserve", square(-120.1, 34.9, -119.9, 35.1)), square(-120.1, 34.9, -119.9, 35.1)
        hole, island = square(-120.08, 34.92, -119.92, 35.08), square(-120.05, 34.95, -119.95, 35.05)
        bad = {
            "four times the same point": [[[-120.0, 35.0]] * 4],
            "a speck without surface": [square(-120.0, 35.0, -119.9999999, 35.0000001)],
            "a line there and back": [[[-120.1, 34.9], [-120.0, 35.0], [-119.9, 35.1], [-120.1, 34.9]]],
            "not a number": [[[-120.1, 34.9], [-120.1, float("nan")], [-119.9, 35.1], [-120.1, 34.9]]],
            "infinite": [[[-120.1, 34.9], [-120.1, float("inf")], [-119.9, 35.1], [-120.1, 34.9]]],
            "no number at all": [[[-120.1, 34.9], [-120.1, None], [-119.9, 35.1], [-120.1, 34.9]]],
            "not degrees": [square(-13370000.0, 4100000.0, -13350000.0, 4120000.0)],
            "not closed": [box[:-1]],
            "only a hole": [box[::-1]],
            "a hole beside its outer ring": [box, square(-119.8, 34.9, -119.7, 35.1)[::-1]],
            "a hole that sticks out of its outer ring": [box, square(-120.05, 34.95, -119.85, 35.05)[::-1]],
            "a hole in a hole": [box, hole[::-1], island[::-1]],
        }
        for label, rings in bad.items():
            with self.subTest(label), self.assertRaises(ValueError):
                zones.parse_areas([good, area("Broken", *rings)])
        # An island in a hole, and a hole that touches its outer ring, are ordinary shapes.
        self.assertEqual(self.share(box, hole[::-1], island), (1.0, ("Reserve",)))
        self.assertEqual(self.share(box, square(-120.05, 34.95, -119.9, 35.05)[::-1]), (0.0, ()))

    def test_an_incomplete_answer_stops_the_build(self):
        # The layer says there is more, but the next page is empty or the same page again.
        first = [FAR_AREA]
        for second in ([], first):
            pages = [{"features": first, "exceededTransferLimit": True},
                     {"features": second, "exceededTransferLimit": True}]

            def get(url, pages=pages):
                meta = {"fields": [{"name": n} for n in zones.AREA_FIELDS]}
                return types.SimpleNamespace(body=json.dumps(meta if url.endswith("?f=json") else pages.pop(0)).encode())
            with self.subTest(second=len(second)), self.assertRaisesRegex(ValueError, "incomplete"):
                zones.fetch_areas(get, AREAS_URL, (-121.0, 34.0, -119.0, 36.0))

    def test_areas_are_asked_for_beyond_the_block_box(self):
        # A block at the edge sticks out of the box, so an area touching only that part must be in the answer.
        seen = []

        def get(url):
            seen.append(url)
            return layers([])(url)
        zones.fetch_areas(get, AREAS_URL, (-121.0, 34.0, -119.0, 36.0))
        box = parse_qs(urlsplit(seen[-1]).query)["geometry"][0]
        self.assertEqual(box, "-121.0333,33.9667,-118.9667,36.0333")

    def test_half_protected_block_gets_half_the_expected_effort(self):
        blocks, _ = zones.parse_blocks([feature("1-1", 35.0, -120.02), feature("1-2", 35.0, -120.02)])
        bands, _ = zones.fleet_bands([trip(i, f"v{i}", f"o{i}", 8.0) for i in range(3)])
        half = [blocks[0], replace(blocks[1], protected=0.5, protected_areas=("Reserve",))]
        rows, _ = zones.build_zones(half, bands, {"harbor-a": PORT}, season="summer", group="rcgl")
        self.assertEqual([round(z["score"]["expected_share"], 3) for z in rows], [0.667, 0.333])
        self.assertEqual([z["protected"] for z in rows],
                         [{"share": 0.0, "areas": []}, {"share": 0.5, "areas": ["Reserve"]}])


class ZonesTest(unittest.TestCase):
    def setUp(self):
        # Near block at ~1 nm, far block at ~20 nm; 3 half-day boats, 3 full-day boats (distinct owners).
        self.blocks, _ = zones.parse_blocks([feature("1-1", 35.0, -120.02, samples=30, recent=4.0),
                                             feature("1-2", 35.33, -120.0, samples=10, recent=1.0)])
        self.trips = ([trip(i, f"h{i}", f"oh{i}", 8.0) for i in range(3)]
                      + [trip(10 + i, f"f{i}", f"of{i}", 25.0) for i in range(3)])

    def test_reach_scores_and_privacy_floor(self):
        bands, _ = zones.fleet_bands(self.trips)
        rows, counts = zones.build_zones(self.blocks, bands, {"harbor-a": PORT}, season="summer", group="rcgl")
        by = {z["zone"]: z for z in rows}
        self.assertEqual(by["1-1"]["fleet"]["trips"], 6)          # both bands reach the near block
        self.assertEqual(by["1-2"]["fleet"]["trips"], 3)          # only full-day trips reach the far block
        self.assertTrue(all(z["fleet"]["boats"] >= 3 and z["fleet"]["owners"] >= 3 for z in rows))
        self.assertEqual(by["1-1"]["track_data"], "none")
        self.assertEqual({z["survey"]["anglers"] for z in rows}, {"private and rental boats"})
        shares = [z["score"]["observed_share"] for z in rows]
        self.assertAlmostEqual(sum(shares), 1.0, places=4)
        self.assertAlmostEqual(sum(z["score"]["expected_share"] for z in rows), 1.0, places=4)
        self.assertGreater(by["1-1"]["score"]["catch_ratio"], 1.0)
        self.assertLessEqual(max(z["score"]["effort_ratio"] for z in rows), len(rows) + 1)
        self.assertEqual(zones.differencing_violations(rows, {t.key: t for t in self.trips}), [])
        self.assertEqual(counts["shown"], 2)

    def test_a_zone_counts_only_boats_whose_own_port_is_in_reach(self):
        # Harbor B lies 20 nm north. Its boats and harbor A's half-day boats share no water, so the block off
        # harbor B rests on harbor B's boats alone, and is not shown when those are too few.
        ports = {"harbor-a": PORT, "harbor-b": (35.33, -120.0)}
        half_day = [t for t in self.trips if t.reach_nm == 8.0]
        for n, expected in ((2, {"1-1": 3}), (3, {"1-1": 3, "1-2": 3})):
            north = [trip(20 + i, f"n{i}", f"on{i}", 8.0, port="harbor-b") for i in range(n)]
            bands, _ = zones.fleet_bands(half_day + north)
            rows, _ = zones.build_zones(self.blocks, bands, ports, season="summer", group="rcgl")
            self.assertEqual({z["zone"]: z["fleet"]["boats"] for z in rows}, expected)
        by = {z["zone"]: z for z in rows}
        self.assertEqual((by["1-2"]["fleet"]["ports"], by["1-2"]["score"]["distance_nm"]), (["harbor-b"], 0.6))
        # Harbor A's full-day boats do reach that block: both ports then count, and the nearer one gives the distance.
        bands, _ = zones.fleet_bands(self.trips + north)
        rows, _ = zones.build_zones(self.blocks, bands, ports, season="summer", group="rcgl")
        far = next(z for z in rows if z["zone"] == "1-2")
        self.assertEqual((far["fleet"]["boats"], far["fleet"]["ports"], far["score"]["distance_nm"]),
                         (6, ["harbor-a", "harbor-b"], 0.6))

    def test_a_block_behind_land_counts_only_for_trips_that_can_go_round(self):
        # In a straight line the near block is 1 nm off, inside every reach.
        bands, _ = zones.fleet_bands(self.trips)
        for nm, boats, distance in ((7.9, 6, 7.9), (8.1, 3, 8.1), (25.1, None, None), (None, None, None)):
            with self.subTest(water=nm):
                water = zones.parse_water(water_doc(ports={"harbor-a": {"1-1": nm}}), {"harbor-a": PORT}, source="crfs-test", layer_edit=7,
                                          reach_nm=25.0)
                rows, counts = zones.build_zones(self.blocks, bands, {"harbor-a": PORT}, season="summer", group="rcgl", water=water)
                by = {z["zone"]: z for z in rows}
                self.assertEqual(by["1-2"]["score"]["distance_nm"], 20.3)      # not in the file: the straight line stands
                self.assertEqual(("1-1" in by, counts["too-far-over-water"]), (boats is not None, int(boats is None)))
                if boats:
                    self.assertEqual((by["1-1"]["fleet"]["boats"], by["1-1"]["score"]["distance_nm"]), (boats, distance))

    def test_water_distances_that_do_not_fit_the_build_are_refused(self):
        def read(doc, port="harbor-a", edit=7, reach=60.0):
            return zones.parse_water(doc, {port: PORT}, source="crfs-test", layer_edit=edit, reach_nm=reach)
        self.assertEqual(read(water_doc(ports={"harbor-a": {"1-1": 9}})), {"harbor-a": {"1-1": 9.0}})
        for wrong, call in (("another version", lambda: read(water_doc(), edit=8)),
                            ("another version", lambda: read(water_doc(layer_last_edit=None), edit=None)),
                            ("another version", lambda: read(water_doc(source="other"))),
                            ("measured to 60.0 nm", lambda: read(water_doc(), reach=60.1)),
                            ("no water distances for port", lambda: read(water_doc(), port="harbor-c")),
                            ("no water distances for port", lambda: read(water_doc(ports={"harbor-a": None}))),
                            ("'harbor-a' has moved", lambda: read(water_doc(points={"harbor-a": [PORT[0], PORT[1] - 0.01]}))),
                            ("unreadable", lambda: read(water_doc(points={}))),
                            ("not above zero", lambda: read(water_doc(ports={"harbor-a": {"1-1": 0}}))),
                            ("not above zero", lambda: read(water_doc(ports={"harbor-a": {"1-1": float("nan")}}))),
                            ("unreadable", lambda: read(water_doc(ports={"harbor-a": [1]}))),
                            ("unreadable", lambda: read({}))):
            with self.subTest(wrong=wrong), self.assertRaisesRegex(ValueError, wrong):
                call()

    def test_blocks_are_ordered_by_survey_samples_times_catch_per_angler(self):
        # Most samples and best catch per angler each point to another block; neither decides alone, and ties share.
        blocks, _ = zones.parse_blocks([feature("1-1", 35.0, -120.02, samples=30, recent=1.0),
                                        feature("1-2", 35.0, -120.05, samples=8, recent=5.0),
                                        feature("1-3", 35.0, -120.08, samples=20, recent=2.0),
                                        feature("1-4", 35.0, -120.10, samples=1, recent=9.0)])
        bands, _ = zones.fleet_bands(self.trips)
        rows, _ = zones.build_zones(blocks, bands, {"harbor-a": PORT}, season="summer", group="rcgl")
        self.assertEqual({z["zone"]: z["score"]["survey_rank"] for z in rows},
                         {"1-1": 0.375, "1-2": 0.75, "1-3": 0.75, "1-4": 0.125})

    def test_differencing_check_flags_a_one_boat_difference(self):
        t = {x.key: x for x in self.trips + [trip(99, "lone", "lone-owner", 25.0)]}
        rows = [{"zone": "a", "_trip_keys": [0, 1, 2]}, {"zone": "b", "_trip_keys": [0, 1, 2, 99]},
                {"zone": "c", "_trip_keys": [0, 1, 2, 10, 11, 12]}]
        self.assertEqual(zones.differencing_violations(rows, t), [("a", "b")])

    def test_shown_counts_never_step_by_one_or_two_boats_or_owners(self):
        # Harbor B lies 20 nm north. The south block is in reach of harbor A only, the north one of harbor B only, the
        # middle one of both. Counts are (boats, owners) as shown, and whether the block shows less than reaches it.
        ports = {"harbor-a": PORT, "harbor-b": (35.33, -120.0)}
        blocks, _ = zones.parse_blocks([feature("1-1", 35.0, -120.02), feature("1-2", 35.165, -120.0),
                                        feature("1-3", 35.33, -120.02)])
        cases = {
            # Three owners, then four: the fourth is one owner of harbor B. The middle block shows one harbor only.
            "one new owner": ("ABC", "ABD", "abc", "def", [(3, 3, False), (3, 3, True), (3, 3, False)]),
            "two new owners": ("ABC", "ADE", "abc", "def", [(3, 3, False), (3, 3, True), (3, 3, False)]),
            # Every step is three or more, but 4 + 4 - 7 gives away the one owner that both harbors share.
            "one shared owner": ("ABCX", "DEFX", "abcd", "efgh", [(4, 4, False), (4, 4, True), (4, 4, False)]),
            "same owners": ("ABC", "ABC", "abc", "def", [(3, 3, False), (6, 3, False), (3, 3, False)]),
            "no shared owner": ("ABC", "DEF", "abc", "def", [(3, 3, False), (6, 6, False), (3, 3, False)]),
        }
        for name, (south, north, south_boats, north_boats, expected) in cases.items():
            t = ([trip(i, v, o, 12.0) for i, (v, o) in enumerate(zip(south_boats, south, strict=True))]
                 + [trip(10 + i, v, o, 12.0, port="harbor-b") for i, (v, o) in enumerate(zip(north_boats, north, strict=True))])
            bands, _ = zones.fleet_bands(t)
            for order in (blocks, blocks[::-1]):
                with self.subTest(name, first=order[0].block):
                    rows, counts = zones.build_zones(order, bands, ports, season="summer", group="rcgl")
                    by = {z["zone"]: z["fleet"] for z in rows}
                    self.assertEqual([(by[b.block]["boats"], by[b.block]["owners"], by[b.block]["evidence_partial"])
                                      for b in blocks], expected)
                    self.assertEqual(counts["evidence-partial"], sum(p for *_, p in expected))
                    # A block that shows one harbor says nothing of the other one, in no other field either.
                    self.assertEqual((len(by["1-2"]["ports"]), by["1-2"]["trips"]),
                                     (1, len(south)) if expected[1][2] else (2, len(south) + len(north)))
                    self.assertAlmostEqual(sum(z["score"]["expected_share"] for z in rows), 1.0, places=4)
                    self.assertEqual(zones.differencing_violations(rows, {x.key: x for x in t}), [])

    def test_boats_that_run_two_trip_types_never_leave_one_boat_over(self):
        # Three boats run full days and also half days, where `more` boats join them: 3 boats far out, 3 + more near port.
        full = [trip(i, f"v{i}", f"o{i}", 25.0) for i in range(3)]
        for more, near in ((0, (6, 3, False)), (1, (3, 3, True)), (2, (3, 3, True)), (3, (9, 6, False))):
            with self.subTest(more=more):
                bands, _ = zones.fleet_bands(full + [trip(10 + i, f"v{i}", f"o{i}", 8.0) for i in range(3 + more)])
                rows, _ = zones.build_zones(self.blocks, bands, {"harbor-a": PORT}, season="summer", group="rcgl")
                self.assertEqual({z["zone"]: (z["fleet"]["trips"], z["fleet"]["boats"], z["fleet"]["evidence_partial"]) for z in rows},
                                 {"1-1": near, "1-2": (3, 3, False)})

    def test_the_output_check_flags_counts_that_give_a_boat_or_owner_away(self):
        def check(sets):
            t = {i: trip(i, v, o, 8.0) for i, (v, o) in enumerate(m for members in sets.values() for m in members)}
            at = iter(t)
            keys = {zone: [next(at) for _ in members] for zone, members in sets.items()}
            keys["joint"] = [k for ks in keys.values() for k in ks]
            return zones.differencing_violations([{"zone": z, "_trip_keys": k} for z, k in keys.items()], t)
        abc = [("a", "A"), ("b", "B"), ("c", "C")]
        self.assertEqual(check({"x": abc}), [])
        self.assertEqual(check({"x": abc, "y": [("d", "D"), ("e", "E"), ("f", "F")]}), [])
        self.assertIn(("x", "joint"), check({"x": abc, "y": [("d", "A"), ("e", "B"), ("f", "D")]}))
        self.assertIn(("x", "joint"), check({"x": abc, "y": [("a", "A"), ("b", "B"), ("d", "C")]}))
        shared = check({"x": [*abc, ("s", "S")], "y": [("d", "D"), ("e", "E"), ("f", "F"), ("t", "S")]})
        self.assertEqual({larger for _, larger in shared}, {"joint"})


class ZonesCommandTest(unittest.TestCase):
    def test_private_outputs_and_counts_only_summary(self):
        port = types.SimpleNamespace(id="harbor-a", point=PORT, region="area-1")
        region = types.SimpleNamespace(ports=(port,), seasons={"summer": (6, 7, 8), "winter": (12, 1, 2)})
        # The stored matches come from an older registry: four boats, four owners. The registry given to the
        # build decides instead.
        rows = [{"date": "2026-07-0%d" % (i + 1), "boat": f"Boat {i}", "boat_name": f"Boat {i}", "boat_slug": f"boat-{i}",
                 "landing_slug": "l", "anglers": 10, "region": "Area", "state": "XX",
                 "trip_type": "1/2 Day Trip", "city": "Town A", "catches": [{"species": "Rockfish", "count": 30}],
                 "match": {"matched": True, "vessel_id": f"old-vessel-{i}", "operator_id": f"old-owner-{i}"}}
                for i in range(4)]

        def registry(owners):
            return {"vessels": [{"id": f"vessel-{i}", "name": f"Boat {i}", "landing_id": "l", "port_id": "harbor-a",
                                 "length_ft": 50, "operator_id": owner} for i, owner in enumerate(owners)]}
        reserve = area("Reserve", square(-120.075, 34.9, -119.99, 35.1))
        get = layers([feature("1-1", 35.0, -120.02), feature("1-2", 35.0, -120.05), feature("1-3", 35.0, -120.08)],
                     [FAR_AREA, reserve])
        with tempfile.TemporaryDirectory() as tmp:
            counts_file = Path(tmp) / "counts-x.jsonl"
            counts_file.write_text("".join(json.dumps(r) + "\n" for r in rows))
            (Path(tmp) / "counts").mkdir()
            (Path(tmp) / "counts" / "boat-pages.json").write_text(json.dumps(
                {f"boat-{i}": {"checked": "2026-07-01", "length_ft": 51.0} for i in range(4)}))
            registry_file = Path(tmp) / "registry.json"
            registry_file.write_text(json.dumps(registry(["owner-0", "owner-1", "owner-2", "owner-2"])))
            args = argparse.Namespace(region="XX", registry=str(registry_file), area="area-1", group="rcgl", crfs_source="crfs-test",
                                      protected_source="areas-test", counts=[str(counts_file)], out=tmp, reach_table=None, depth_rules=depth_rules(tmp), water_distances=water_file(tmp), min_boats=3, min_owners=3, decay_nm=10.0)
            summary = cli.run_zones(args, get, region=region, region_port=lambda c: "harbor-a",
                                    layer_url=CRFS_URL, areas_url=AREAS_URL)
            # Three blocks: two wholly inside the reserve, one partly.
            self.assertEqual(summary["zones"]["shown"], 1)
            self.assertEqual({k: summary["protected"][k] for k in ("areas", "blocks_wholly_inside", "blocks_partly_inside")},
                             {"areas": 2, "blocks_wholly_inside": 2, "blocks_partly_inside": 1})
            self.assertEqual(summary["seasons_shown"], ["summer"])
            self.assertNotIn("vessel-", json.dumps(summary))
            for name in ("zones-area-1-rcgl.json", "zones-area-1-rcgl.geojson", "crfs-crfs-test.json"):
                path = Path(tmp) / "zones" / name
                self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600, name)
            doc = json.loads((Path(tmp) / "zones" / "zones-area-1-rcgl.json").read_text())
            self.assertNotIn("_trip_keys", doc["zones"][0])
            self.assertEqual((doc["zones"][0]["zone"], doc["zones"][0]["protected"]["areas"]), ("1-3", ["Reserve"]))
            self.assertNotIn("vessel-", json.dumps(doc))
            self.assertEqual((doc["zones"][0]["fleet"]["boats"], doc["zones"][0]["fleet"]["owners"],
                              doc["zones"][0]["fleet"]["boat_identity"]), (4, 3, "likely"))
            self.assertEqual((doc["method"]["trip_range_source"], doc["zones"][0]["score"]["survey_rank"]), ("assumed", 0.5))
            mapped = json.loads((Path(tmp) / "zones" / "zones-area-1-rcgl.geojson").read_text())["features"]
            self.assertEqual([f["properties"]["survey_rank"] for f in mapped], [0.5])
            # A private reach table decides which blocks a trip reaches: the open block is about 4 nm out.
            table = Path(tmp) / "reach.json"
            for nm, count in ((3.0, 0), (5.0, 1)):
                table.write_text(json.dumps([["1/2", nm]]))
                reached = argparse.Namespace(**{**vars(args), "reach_table": str(table)})
                summary = cli.run_zones(reached, get, region=region, region_port=lambda c: "harbor-a",
                                        layer_url=CRFS_URL, areas_url=AREAS_URL)
                method = json.loads((Path(tmp) / "zones" / "zones-area-1-rcgl.json").read_text())["method"]
                self.assertEqual((summary["zones"]["shown"], method["trip_range_nm"], method["trip_range_source"]),
                                 (count, [["1/2", nm]], "private table"))
            # A day under a shore-side limit: the block west of the line loses its trips, the one east of it does not.
            args.depth_rules = depth_rules(tmp, SHORE_LIMIT)
            for lon, count in ((-120.04, 0), (-120.20, 1)):
                lined = layers([feature("1-3", 35.0, -120.08)], lines=[depth_line(lon)])
                summary = cli.run_zones(args, lined, region=region, region_port=lambda c: "harbor-a",
                                        layer_url=CRFS_URL, areas_url=AREAS_URL, line_url=LINE_URL)
                self.assertEqual((summary["zones"]["shown"], summary["trips_under_depth_limit"]), (count, {"shoreward": 4}))
            args.depth_rules = depth_rules(tmp)
            # Over water the open block is further than the trips go. Then distances that do not fit: the map stays.
            args.water_distances = water_file(tmp, ports={"harbor-a": {"1-3": 8.1}})
            summary = cli.run_zones(args, get, region=region, region_port=lambda c: "harbor-a",
                                    layer_url=CRFS_URL, areas_url=AREAS_URL)
            self.assertEqual((summary["zones"]["shown"], summary["zones"]["summer:too-far-over-water"]), (0, 1))
            args.water_distances = water_file(tmp)
            cli.run_zones(args, get, region=region, region_port=lambda c: "harbor-a", layer_url=CRFS_URL, areas_url=AREAS_URL)
            built = {p.name: p.read_bytes() for p in (Path(tmp) / "zones").iterdir()}
            for changes, wrong in (({"layer_last_edit": 6}, "another version"), ({"ports": {"harbor-b": {}}}, "no water distances"),
                                   ({"radius_nm": 7.9}, "trips reach 8.0")):
                args.water_distances = water_file(tmp, **changes)
                with self.assertRaisesRegex(ValueError, wrong):
                    cli.run_zones(args, get, region=region, region_port=lambda c: "harbor-a",
                                  layer_url=CRFS_URL, areas_url=AREAS_URL)
            args.water_distances = water_file(tmp)
            self.assertEqual({p.name: p.read_bytes() for p in (Path(tmp) / "zones").iterdir()}, built)
            args.depth_rules = depth_rules(tmp, SHORE_LIMIT)
            built = {p.name: p.read_bytes() for p in (Path(tmp) / "zones").iterdir()}
            for lines, wrong in (([], "incomplete"), ([depth_line(-119.90)], "sea side")):
                with self.assertRaisesRegex(ValueError, wrong):
                    cli.run_zones(args, layers([feature("1-3", 35.0, -120.08)], lines=lines), region=region,
                                  region_port=lambda c: "harbor-a", layer_url=CRFS_URL, areas_url=AREAS_URL, line_url=LINE_URL)
            self.assertEqual({p.name: p.read_bytes() for p in (Path(tmp) / "zones").iterdir()}, built)
            args.depth_rules = depth_rules(tmp)
            # A protected area that cannot be read, before or after a good one, or a cut-off answer: no new map, and
            # the earlier one stays as it was.
            built = {p.name: p.read_bytes() for p in (Path(tmp) / "zones").iterdir()}
            broken = area("Broken", [[-120.05, 35.0]] * 4)
            for areas, more in (([broken, reserve], False), ([reserve, broken], False), ([reserve], True)):
                def cut(url, whole=layers([feature("1-1", 35.0, -120.02)], areas), more=more):
                    doc = json.loads(whole(url).body)
                    if more and url.startswith(AREAS_URL) and "features" in doc:
                        doc = {"features": [] if "resultOffset=1&" in url else doc["features"], "exceededTransferLimit": True}
                    return types.SimpleNamespace(body=json.dumps(doc).encode())
                with self.assertRaisesRegex(ValueError, "incomplete" if more else "readable boundary"):
                    cli.run_zones(args, cut, region=region, region_port=lambda c: "harbor-a",
                                  layer_url=CRFS_URL, areas_url=AREAS_URL)
            # No stored boat-day, or no boat length to match by: every trip would drop out, which must not read as a
            # map without zones. The build stops before it asks for a layer, and the earlier map stays.
            pages, stored = Path(tmp) / "counts" / "boat-pages.json", counts_file.read_text()
            lengths = pages.read_text()

            def no_fetch(url):
                raise AssertionError("a layer was asked for")
            for path, text, wrong in ((counts_file, "", " 0 stored boat-days, 4 boat-page lengths"), (pages, "{}", " 0 boat-page lengths"),
                                      (pages, json.dumps({"boat-0": {"length_ft": None}}), " 0 boat-page lengths"),
                                      (pages, None, " 0 boat-page lengths")):
                with self.subTest(path=path.name, text=text):
                    path.unlink() if text is None else path.write_text(text)
                    with self.assertRaisesRegex(ValueError, wrong):
                        cli.run_zones(args, no_fetch, region=region, region_port=lambda c: "harbor-a",
                                      layer_url=CRFS_URL, areas_url=AREAS_URL)
                    counts_file.write_text(stored)
                    pages.write_text(lengths)
            # Every input is there and readable, but they do not fit together. The second table fits all rows but one.
            strangers = {"vessels": [{**v, "name": f"Other {v['id']}"} for v in registry(["o", "p", "q", "r"])["vessels"]]}
            full_day = stored + json.dumps({**rows[0], "date": "2026-07-09", "trip_type": "Full Day Trip"}) + "\n"
            args.reach_table = str(table)
            for path, text, wrong in ((pages, json.dumps({"other-boat": {"length_ft": 51.0}}), "no usable trip.*'unmatched': 4"),
                                      (registry_file, json.dumps({"vessels": []}), "no usable trip.*'unmatched': 4"),
                                      (registry_file, json.dumps(strangers), "no usable trip.*'unmatched': 4"),
                                      (counts_file, stored.replace("Rockfish", "Bonito"), "no usable trip.*'no-group-catch': 4"),
                                      (Path(args.depth_rules), Path(args.depth_rules).read_text().replace("2026", "2025"),
                                       "no usable trip.*'no-depth-rule': 4"),
                                      (table, json.dumps([["halfday", 5.0]]), "no reach for these trip types.*1/2 Day Trip"),
                                      (counts_file, full_day, "no reach for these trip types: .'Full Day Trip'.")):
                with self.subTest(path=path.name, wrong=wrong):
                    before = path.read_text()
                    path.write_text(text)
                    with self.assertRaisesRegex(ValueError, wrong):
                        cli.run_zones(args, no_fetch, region=region, region_port=lambda c: "harbor-a",
                                      layer_url=CRFS_URL, areas_url=AREAS_URL)
                    path.write_text(before)
            args.reach_table = None
            self.assertEqual({p.name: p.read_bytes() for p in (Path(tmp) / "zones").iterdir()}, built)
            # The same rows, but this registry knows only two owners: nothing may be shown.
            registry_file.write_text(json.dumps(registry(["owner-0", "owner-1", "owner-1", "owner-1"])))
            summary = cli.run_zones(args, get, region=region, region_port=lambda c: "harbor-a",
                                    layer_url=CRFS_URL, areas_url=AREAS_URL)
            self.assertEqual((summary["zones"]["shown"], summary["trips_dropped_small_bands"]["summer"]), (0, 4))

    def shown(self, windows, vessels, operators=(), mapped="area-1", regions=("area-1", "area-1"),
              points=(PORT, PORT), blocks=(("1-1", 35.0, -120.02),)):
        """Zones shown, and the unmatched trips, for stored count windows and one registry with two ports.
        The written map stays in ``self.written``."""
        towns = {"Town A": "harbor-a", "Town B": "harbor-b"}
        region = types.SimpleNamespace(ports=tuple(types.SimpleNamespace(id=p, point=at, region=r)
                                                   for p, r, at in zip(towns.values(), regions, points, strict=True)),
                                       seasons={"summer": (6, 7, 8)})
        get = layers([feature(*block) for block in blocks])
        with tempfile.TemporaryDirectory() as tmp:
            store = Path(tmp) / "counts"
            store.mkdir()
            for i, window in enumerate(windows):
                (store / f"counts-{i}.jsonl").write_text("".join(json.dumps(
                    {"date": day, "boat": boat, "boat_name": boat, "boat_slug": slug, "landing_slug": None,
                     "city": town, "anglers": 10, "trip_type": "1/2 Day Trip",
                     "catches": [{"species": "Rockfish", "count": 30}]}) + "\n" for day, boat, slug, town in window))
            slugs = {slug for window in windows for _, _, slug, _ in window}
            (store / "boat-pages.json").write_text(json.dumps({s: {"length_ft": 50.0} for s in slugs}))
            registry = Path(tmp) / "registry.json"
            registry.write_text(json.dumps({"operators": list(operators), "vessels": [
                {"id": f"v{i}", "name": name, "port_id": port, "length_ft": 50, "operator_id": owner}
                for i, (name, port, owner) in enumerate(vessels)]}))
            args = argparse.Namespace(region="XX", registry=str(registry), area=mapped, group="rcgl", counts=None,
                                      crfs_source="crfs-test", protected_source="areas-test", out=tmp, reach_table=None, depth_rules=depth_rules(tmp),
                                      water_distances=water_file(tmp, points=dict(zip(towns.values(), points, strict=True))),
                                      min_boats=3, min_owners=3, decay_nm=10.0)
            summary = cli.run_zones(args, get, region=region, region_port=towns.get, layer_url=CRFS_URL,
                                    areas_url=AREAS_URL)
            self.written = json.loads((Path(tmp) / "zones" / f"zones-{mapped}-rcgl.geojson").read_text())
            self.document = json.loads((Path(tmp) / "zones" / f"zones-{mapped}-rcgl.json").read_text())
            return summary["zones"]["shown"], summary["trips_skipped"].get("unmatched", 0)

    def test_the_written_map_never_gives_one_owner_away(self):
        # Two ports 10 nm apart share two owners; a block between them is in reach of both, one beyond each of one only.
        rows = [("2026-07-01", f"Boat {c}", f"boat-{c}", "Town A" if c in "abc" else "Town B") for c in "abcdef"]
        for owners, middle in (("ABCABD", (3, 3, 3, True)), ("ABCABC", (6, 6, 3, False))):
            vessels = [(f"Boat {c}", "harbor-a" if c in "abc" else "harbor-b", o) for c, o in zip("abcdef", owners, strict=True)]
            for order in (1, -1):
                with self.subTest(owners=owners, order=order):
                    blocks = (("1-1", 34.95, -120.0), ("1-2", 35.083, -120.0), ("1-3", 35.217, -120.0))[::order]
                    self.assertEqual(self.shown([rows], vessels, points=(PORT, (35.167, -120.0)), blocks=blocks), (3, 0))
                    seen = {f["properties"]["zone"]: tuple(f["properties"][k] for k in ("trips", "boats", "owners", "evidence_partial"))
                            for f in self.written["features"]}
                    self.assertEqual(seen, {"1-1": (3, 3, 3, False), "1-2": middle, "1-3": (3, 3, 3, False)})

    def test_a_block_left_out_by_the_last_check_leaves_the_order_and_the_shares(self):
        # With the step rule switched off, the two middle blocks of the map above give one owner away: the last check drops
        # both. They hold the most samples, so a rank or a share that still counts them is wrong for the two others.
        rows = [("2026-07-01", f"Boat {c}", f"boat-{c}", "Town A" if c in "abc" else "Town B") for c in "abcdef"]
        vessels = [(f"Boat {c}", "harbor-a" if c in "abc" else "harbor-b", o) for c, o in zip("abcdef", "ABCABD", strict=True)]
        blocks = (("1-1", 34.95, -120.0, 2.0, 3.0, 10), ("1-2", 35.083, -120.0, 2.0, 3.0, 40),
                  ("1-4", 35.1, -120.0, 2.0, 3.0, 50), ("1-3", 35.217, -120.0, 2.0, 3.0, 30))
        with mock.patch.object(zones, "_hold_back_small_steps", return_value=set()):
            self.assertEqual(self.shown([rows], vessels, points=(PORT, (35.167, -120.0)), blocks=blocks), (2, 0))
        self.assertEqual(self.document["summary"]["zones"]["differencing_suppressed"], 2)
        self.assertEqual({f["properties"]["zone"]: f["properties"]["survey_rank"] for f in self.written["features"]},
                         {"1-1": 0.25, "1-3": 0.75})
        scores = {z["zone"]: z["score"] for z in self.document["zones"]}
        self.assertEqual({zone: (s["survey_rank"], s["observed_share"]) for zone, s in scores.items()},
                         {"1-1": (0.25, 0.25), "1-3": (0.75, 0.75)})
        self.assertAlmostEqual(sum(s["expected_share"] for s in scores.values()), 1.0, places=4)

    def test_one_boat_page_in_two_windows_never_counts_as_two_boats(self):
        # One page printed at two ports, where the registry has a same-length namesake with another owner in each.
        # Which vessel the page is cannot be known, so it is refused and the two other boats stay below the floor.
        vessels = [("Sea Star", "harbor-a", "o1"), ("Sea Star", "harbor-b", "o2"), ("Other Boat", "harbor-a", "o3"),
                   ("Third Boat", "harbor-a", "o4")]
        other = ("2026-07-02", "Other Boat", "other-boat", "Town A")
        first = [("2026-07-01", "Sea Star", "sea-star", "Town A"), other, ("2026-07-02", "Third Boat", "third-boat", "Town A")]
        second = [other, ("2026-07-03", "Sea Star", "sea-star", "Town B")]
        self.assertEqual(self.shown([first, second], vessels), (0, 2))
        # Two pages, one per port, are two boats: harbor A then has three.
        second = [other, ("2026-07-03", "Sea Star", "sea-star-b", "Town B")]
        self.assertEqual(self.shown([first, second], vessels), (1, 0))

    def test_a_port_in_no_area_is_mapped_by_its_own_id(self):
        rows = [("2026-07-01", f"Boat {c}", f"boat-{c}", "Town A") for c in "abc"]
        vessels = [(f"Boat {c}", "harbor-a", f"o{i}") for i, c in enumerate("abc")]
        self.assertEqual(self.shown([rows], vessels, mapped="harbor-a", regions=(None, "area-1")), (1, 0))
        # An area name wins over a port of the same name, so the area's other ports are never lost.
        self.assertEqual(self.shown([rows], vessels, mapped="harbor-b", regions=("harbor-b", "harbor-b")), (1, 0))

    def test_a_port_inside_an_area_gets_no_map_of_its_own(self):
        # Nothing compares two files, so the port's map beside its area's map could give one owner away.
        region = types.SimpleNamespace(ports=(types.SimpleNamespace(id="harbor-a", point=PORT, region="area-1"),), seasons={})

        def no_read(*_):
            raise AssertionError("the build went on")
        summary = cli.run_zones(argparse.Namespace(region="XX", area="harbor-a", registry="/nonexistent"), no_read, region=region,
                                region_port=no_read)
        self.assertEqual(summary["status"], "failed")

    def test_one_owner_under_two_spellings_never_counts_as_two_owners(self):
        rows = [("2026-07-01", f"Boat {c}", f"boat-{c}", "Town A") for c in "abc"]
        vessels = [(f"Boat {c}", "harbor-a", f"o{i}") for i, c in enumerate("abc")]

        def operators(*names):
            return [{"id": f"o{i}", "name": name} for i, name in enumerate(names)]
        self.assertEqual(self.shown([rows], vessels, operators("Blue Sea", "Red Sea", "Example Sportfishing")), (1, 0))
        self.assertEqual(self.shown([rows], vessels, operators("Blue Sea", "Example Sportfishing, Inc.",
                                                               "Example Sportfishing")), (0, 0))

    def test_privacy_floor_cannot_be_lowered(self):
        with self.assertRaises(SystemExit):
            cli.main(["zones", "--region", "XX", "--area", "a", "--crfs-source", "s", "--registry", "r.json",
                      "--protected-source", "p", "--depth-rules", "d.json", "--min-boats", "2"])

    def test_catalog_sources_give_the_layer_address(self):
        listed = json.loads((repo_root() / "catalog" / "sources.json").read_text())["sources"]
        source = next(s for s in listed if s["needs"] == ["protected-areas"] and s.get("service_url"))
        self.assertEqual(cli._catalog_access_url(source["id"]), source["service_url"])
        with self.assertRaises(SystemExit):
            cli._catalog_access_url("no-such-source")


if __name__ == "__main__":
    unittest.main()
