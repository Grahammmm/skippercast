"""Pro Grounds depth limits: which side of the legal depth line was open to a trip (spec 007, FR-005).

Contracts protected: a trip on a day when one side of the line was open is evidence for that side only; a day the
reviewed rules do not cover is left out, never read as "no limit"; a catch that was closed there, or a label that does not
say, is never evidence for limited water, but still for open water north of it; trips under different limits never add up to
the 3-boat, 3-owner floor (HOLDS H8); a block whose only open half is protected is not shown for that limit; a line with
a missing piece, or one drawn with the ports on its sea side, stops the build. Synthetic, in memory, offline, apart
from the committed rules files.
"""
from collections import Counter
from datetime import date
import json
import unittest

from skippercast.fleet.grounds import __main__ as cli
from skippercast.fleet.grounds import depth, zones
from skippercast.paths import repo_root

PORT = (35.0, -120.0)
SUMMER = date(2026, 7, 10)


def rules_doc(**changes):
    """A coast line and one island; before July no limit, then the shore side, then the sea side."""
    return {"species_group": "rcgl", "not_in_group": ["Sanddab", "Ocean  whitefish"], "reviewed": {"from": "2026-04-01", "to": "2026-12-31"},
            "line": {"source": "line-test", "fathoms": 50, "south_of": 35.5, "ends": [36.0, 34.5],
                     "names": ["coast", "island"]},
            "limits": [{"from": "2026-10-01", "to": "2026-12-31", "open_side": "seaward", "open_species": ["Lingcod", "vermilion rockfish"]},
                       {"from": "2026-07-01", "to": "2026-09-30", "open_side": "shoreward", "open_species": "all"}], **changes}


def piece(name, *points, fathoms=50):
    return {"attributes": {"area_name": name, "START_Fath": fathoms}, "geometry": {"paths": [[list(p) for p in points]]}}


# The coast in two pieces, the second drawn the other way round; the island in two pieces that close, as the real layer
# has one; and a line of another depth that must not be used.
COAST = [piece("coast", (-120.10, 36.0), (-120.10, 35.2)), piece("coast", (-120.10, 34.5), (-120.10, 35.2))]
ISLAND = [piece("island", (-120.40, 35.0), (-120.40, 35.1), (-120.30, 35.1), (-120.30, 35.0)),
          piece("island", (-120.30, 35.0), (-120.40, 35.0))]
OTHER = [piece("coast", (-120.01, 36.0), (-120.01, 34.5), fathoms=30)]
LAYER = COAST + ISLAND + OTHER


def line(features=LAYER, lowest=34.6, **changes):
    return depth.parse_line(features, depth.parse_rules(rules_doc(**changes), "rcgl"), lowest)


def block(west, south, size=0.02, **values):
    ring = ((west, south), (west + size, south), (west + size, south + size), (west, south + size), (west, south))
    return zones.Block("1-1", "1", (south + size / 2, west + size / 2), ring, 2.0, "2021-2024", 10, **values)


def closed(west, south, east, north):
    return zones.Area("Reserve", (((west, south), (west, north), (east, north), (east, south), (west, south)),))


class RulesTest(unittest.TestCase):
    def test_the_open_side_follows_the_day_and_the_water_in_reach(self):
        rules = depth.parse_rules(rules_doc(), "rcgl")
        self.assertEqual([rules.open_side(date.fromisoformat(d), PORT, 8.0, ["Lingcod"]) for d in
                          ("2026-06-30", "2026-07-01", "2026-09-30", "2026-10-01", "2026-12-31")],
                         [None, "shoreward", "shoreward", "seaward", "seaward"])
        # A port north of the limits' water: only a trip long enough to reach that water is limited.
        self.assertEqual([rules.open_side(SUMMER, (36.0, -121.0), nm, ["Rockfish"]) for nm in (8.0, 28.9, 29.1, 50.0)],
                         [None, None, "shoreward", "shoreward"])
        self.assertEqual([rules.covers(date.fromisoformat(d)) for d in ("2026-03-31", "2026-04-01", "2026-12-31", "2027-01-01")],
                         [False, True, True, False])

    def test_only_a_catch_that_was_open_there_points_to_the_limited_water(self):
        rules = depth.parse_rules(rules_doc(), "rcgl")
        for labels, winter in ((["Lingcod"], "seaward"), (["LINGCOD ", "Vermilion  Rockfish"], "seaward"), (["Cabezon"], depth.OUTSIDE),
                               (["Rockfish"], depth.OUTSIDE), (["Lingcod", "Rockfish"], depth.OUTSIDE), (["Lingcod", "Cabezon"], depth.OUTSIDE),
                               (["Lingcod", "sanddab", "Ocean Whitefish"], "seaward"), (["Sanddab", "Lingcod", "Copper"], depth.OUTSIDE),
                               (["Copper", "Lingcod"], depth.OUTSIDE), (["Lingcod", ""], depth.OUTSIDE)):
            with self.subTest(labels=labels):
                self.assertEqual([rules.open_side(day, PORT, 8.0, labels) for day in (date(2026, 6, 1), SUMMER, date(2026, 12, 1))],
                                 [None, "shoreward", winter])

    def test_rules_that_cannot_be_trusted_are_refused(self):
        july, october = rules_doc()["limits"][1], rules_doc()["limits"][0]
        good = rules_doc()["line"]
        for changes in ({"species_group": "salmon"}, {"limits": [july, {**october, "from": "2026-09-30"}]},
                        {"limits": [{**july, "from": "2026-03-31"}]}, {"limits": [{**october, "to": "2027-01-01"}]},
                        {"limits": [{**july, "to": "2026-06-30"}]}, {"limits": [{**july, "open_side": "inshore"}]},
                        {"limits": [{"from": "2026-07-01", "to": "2026-09-30", "open_species": "all"}]}, {"limits": None},
                        {"limits": [{k: v for k, v in october.items() if k != "open_species"}]},
                        *({"limits": [{**october, "open_species": x}]} for x in ([], "Lingcod", None, ["Lingcod", " "], [7])),
                        {"reviewed": {"from": "2026-04-01"}}, {"line": {**good, "names": []}},
                        {"line": {**good, "south_of": float("nan")}}, {"line": {**good, "fathoms": None}},
                        {"line": {**good, "ends": [35.4, 34.5]}}, {"line": {**good, "ends": [36.0, 35.5]}},
                        {"line": {**good, "ends": [36.0]}}, *({"not_in_group": x} for x in (None, [], "Sanddab", ["Sanddab", ""]))):
            with self.subTest(changes=changes), self.assertRaisesRegex(ValueError, "unreadable depth rules"):
                depth.parse_rules(rules_doc(**changes), "rcgl")

    def test_committed_rules_are_readable_and_name_a_catalog_line(self):
        files = sorted((repo_root() / "regions").glob("*/grounds-depth.json"))
        self.assertTrue(files)
        for path in files:
            doc = json.loads(path.read_text(encoding="utf-8"))
            rules = depth.parse_rules(doc, doc["species_group"])
            self.assertIn(doc["species_group"], zones.GROUPS)
            self.assertTrue(cli._catalog_access_url(rules.source).startswith("https://"))
            self.assertFalse({x for x in rules.others if zones.GROUPS[doc["species_group"]].search(x)})
            # Labels the real count pages print, and short names, that are closed in limited water or do not say which fish it is.
            for limit in (x for x in rules.limits if x.species is not None):
                self.assertFalse(limit.species & rules.others)
                self.assertFalse((limit.species | rules.others) & {"red snapper", "salmon grouper", "ocean perch", "perch", "black bass", "blue bass", "copper",
                                                  "gopher", "olive", "brown", "china", "grass", "kelp", "calico", "blue", "black", "rockfish", "rockcod", "red rockfish", "red rockcod", "bolina", "treefish", "cabezon", "greenling",
                                                  *(f"{n} rockfish" for n in ("black", "black and yellow", "blue", "brown", "calico", "china",
                                                                              "copper", "gopher", "grass", "kelp", "olive"))})


class LineTest(unittest.TestCase):
    def test_shoreward_is_the_land_side_or_inside_an_island_line(self):
        found = line()
        for lon, lat, expected in ((-120.05, 35.0, True), (-120.15, 35.0, False), (-120.35, 35.05, True),
                                   (-120.35, 34.95, False), (-120.05, 34.45, True)):
            with self.subTest(lon=lon, lat=lat):
                self.assertIs(found.shoreward(lon, lat), expected)
        # A surveyed block can lie further south than the line's end, as at banks far out: still split by the line.
        low = line(lowest=33.9)
        self.assertEqual([low.shoreward(lon, 33.95) for lon in (-120.05, -120.15)], [True, False])
        found.check_ports({"harbor-a": PORT, "north": (35.8, -120.2)})
        with self.assertRaisesRegex(ValueError, "harbor-b"):
            found.check_ports({"harbor-a": PORT, "harbor-b": (35.0, -120.2)})

    def test_an_incomplete_line_stops_the_build(self):
        nan = piece("island", (-120.40, 35.0), (float("nan"), 35.1), (-120.40, 35.0))
        for name, features in (("no island", COAST), ("half an island", COAST + ISLAND[:1]),
                               ("a gap in the coast", [COAST[0], piece("coast", (-120.1, 35.1), (-120.1, 34.5)), *ISLAND]),
                               ("no south end", COAST[:1] + ISLAND), ("no north end", COAST[1:] + ISLAND),
                               ("no coast", ISLAND), ("nothing", []), ("not a number", [*COAST, nan]),
                               ("no geometry", [*LAYER, {"attributes": {"area_name": "island", "START_Fath": 50}}])):
            with self.subTest(name), self.assertRaisesRegex(ValueError, "depth line"):
                line(features)


class SidesTest(unittest.TestCase):
    def shares(self, block_, *areas):
        return {k: round(v, 2) for k, v in zones.side_shares(block_, areas, line()) if k != depth.OUTSIDE}

    def test_a_block_is_shared_out_between_the_two_sides(self):
        self.assertEqual(self.shares(block(-120.08, 35.0)), {"shoreward": 1.0, "seaward": 0.0})
        self.assertEqual(self.shares(block(-120.20, 35.0)), {"shoreward": 0.0, "seaward": 1.0})
        self.assertEqual(self.shares(block(-120.11, 35.0)), {"shoreward": 0.5, "seaward": 0.5})
        # Half the block lies north of the limits' water, where both sides are open.
        self.assertEqual(self.shares(block(-120.20, 35.49)), {"shoreward": 0.5, "seaward": 1.0})
        self.assertEqual(self.shares(block(-120.08, 35.49)), {"shoreward": 1.0, "seaward": 0.5})

    def test_a_protected_half_is_not_open_on_its_side(self):
        # The shore half is protected: under the shore-side limit nothing in this block was open.
        self.assertEqual(self.shares(block(-120.11, 35.0), closed(-120.10, 34.9, -120.0, 35.1)), {"shoreward": 0.0, "seaward": 0.5})
        self.assertEqual(self.shares(block(-120.08, 35.0), closed(-120.07, 34.9, -120.0, 35.1)), {"shoreward": 0.5, "seaward": 0.0})

    def test_water_north_of_the_limits_is_measured_apart(self):
        found = [dict(zones.side_shares(b, areas, line()))[depth.OUTSIDE] for b, areas in (
            (block(-120.20, 35.0), ()), (block(-120.20, 35.49), ()), (block(-120.20, 35.6), ()),
            (block(-120.20, 35.49), (closed(-120.3, 35.5, -120.0, 35.7),)))]
        self.assertEqual([round(x, 2) for x in found], [0.0, 0.5, 1.0, 0.0])

    def test_a_side_nobody_measured_is_never_read_as_open(self):
        with self.assertRaises(KeyError):
            block(-120.08, 35.0).open_share("shoreward")


class TripsUnderLimitsTest(unittest.TestCase):
    def trips(self, *days, rules=True, catch=("Lingcod",), trip_type="1/2 Day Trip"):
        rows = [{"date": day, "boat": f"B{i}", "landing_slug": "l", "trip_type": trip_type, "anglers": 10, "city": "Town A",
                 "catches": [{"species": s, "count": 40} for s in catch] + [{"species": "Cabezon", "count": 0}, {"species": "Sanddab", "count": 9}],
                 "match": {"matched": True, "vessel_id": f"v{i}", "operator_id": f"o{i}"}} for i, day in enumerate(days)]
        return zones.load_trips(rows, port_of=lambda c: "harbor-a", area_ports={"harbor-a": PORT},
                                seasons={"summer": (6, 7, 8), "winter": (12, 1, 2)}, group=zones.GROUPS["rcgl"],
                                rules=depth.parse_rules(rules_doc(), "rcgl") if rules else None)

    def test_a_day_without_a_reviewed_rule_is_left_out(self):
        trips, skipped = self.trips("2026-06-30", "2026-07-01", "2026-12-01", "2027-01-02")
        self.assertEqual(([t.side for t in trips], dict(skipped)), ([None, "shoreward", "seaward"], {"no-depth-rule": 1}))

    def test_trips_under_different_limits_never_add_up_to_the_floor(self):
        trips, _ = self.trips("2026-06-30", "2026-07-01", "2026-07-02")
        kept, lost = zones.fleet_bands(trips)
        self.assertEqual((kept, Counter(b.side for b in lost)), ([], Counter([None, "shoreward"])))
        # The same three boats on days under one limit pass.
        kept, lost = zones.fleet_bands(self.trips("2026-07-01", "2026-07-02", "2026-07-03")[0])
        self.assertEqual(([(b.side, b.boats) for b in kept], lost), ([("shoreward", 3)], []))

    def test_a_block_rests_only_on_trips_that_could_fish_it(self):
        shore, edge, sea = (("1-1", block(-120.08, 35.0)), ("1-2", block(-120.11, 35.0)), ("1-3", block(-120.14, 35.0)))
        blocks = [zones.replace(b, block=name, sides=zones.side_shares(b, (), line())) for name, b in (shore, edge, sea)]

        def shown(*days):
            bands, _ = zones.fleet_bands(self.trips(*days)[0])
            rows, counts = zones.build_zones(blocks, bands, {"harbor-a": PORT}, season="summer", group="rcgl")
            return {z["zone"]: (z["fleet"]["trips"], z["open_when_fished"]) for z in rows}, counts["closed-by-depth-limit"]
        july, june = ("2026-07-01", "2026-07-02", "2026-07-03"), ("2026-06-01", "2026-06-02", "2026-06-03", "2026-06-04")
        self.assertEqual(shown(*july), ({"1-1": (3, {"shoreward": 1.0}), "1-2": (3, {"shoreward": 0.5})}, 1))
        self.assertEqual(shown(*june, *july),
                         ({"1-1": (7, {"all depths": 1.0, "shoreward": 1.0}), "1-2": (7, {"all depths": 1.0, "shoreward": 0.5}),
                           "1-3": (4, {"all depths": 1.0})}, 0))

    def test_a_closed_or_unnamed_catch_supports_only_the_open_northern_water(self):
        north, sea, shore = block(-120.20, 35.55), block(-120.20, 35.0), block(-120.08, 35.0)
        blocks = [zones.replace(b, block=name, sides=zones.side_shares(b, (), line()))
                  for name, b in (("1-1", north), ("1-2", sea), ("1-3", shore))]

        def shown(month, *catch):
            trips, _ = self.trips(*(f"2026-{month}-0{i}" for i in (1, 2, 3)), catch=catch, trip_type="Overnight")
            bands, _ = zones.fleet_bands(trips)
            rows, counts = zones.build_zones(blocks, bands, {"harbor-a": PORT}, season="winter", group="rcgl")
            return {z["zone"]: z["open_when_fished"] for z in rows}, counts["closed-by-depth-limit"]
        for catch in (["Cabezon"], ["Rockfish"], ["Lingcod", "Copper Rockfish"], ["Lingcod", "Rockfish"], ["Lingcod", "Copper"],
                      ["Gopher", "Lingcod"], ["Red Snapper", "Lingcod", "Vermilion Rockfish"]):
            with self.subTest(catch=catch):
                self.assertEqual(shown("12", *catch), ({"1-1": {depth.OUTSIDE: 1.0}}, 2))
        self.assertEqual(shown("12", "Lingcod", "Vermilion Rockfish"), ({"1-1": {"seaward": 1.0}, "1-2": {"seaward": 1.0}}, 1))
        # Under a limit that names no species, the same closed-in-winter catch counts on the open side.
        self.assertEqual(shown("07", "Cabezon"), ({"1-1": {"shoreward": 1.0}, "1-3": {"shoreward": 1.0}}, 1))

    def test_a_half_closed_block_expects_half_the_effort(self):
        whole = zones.replace(block(-120.08, 35.0), block="1-1", sides=(("shoreward", 1.0), ("seaward", 0.0)))
        half = zones.replace(whole, block="1-2", sides=(("shoreward", 0.5), ("seaward", 0.5)))
        bands, _ = zones.fleet_bands(self.trips("2026-07-01", "2026-07-02", "2026-07-03")[0])
        rows, _ = zones.build_zones([whole, half], bands, {"harbor-a": PORT}, season="summer", group="rcgl")
        self.assertEqual([round(z["score"]["expected_share"], 3) for z in rows], [0.667, 0.333])


if __name__ == "__main__":
    unittest.main()
