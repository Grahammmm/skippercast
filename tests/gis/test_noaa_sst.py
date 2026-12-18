"""The replacement SST feed must preserve units, masks and true sample time."""

from io import BytesIO
import unittest

import numpy as np
from scipy.io import netcdf_file

from skippercast.pipeline import habitat_dynamics
from skippercast.pipeline.noaa_sst import fetch, read_subset
from tests.gis.test_noaa_sst_axes import subset
from tests.gis.test_noaa_sst_fetch import GOOD, FakeClient, catalog, name

SUPPORTED_UNITS = "seconds since 1981-01-01 00:00:00"
OMIT_UNITS = object()
BOUNDS = {"latitude": [34.95, 35.05], "longitude": [-121.05, -120.95]}


class NoaaSstTests(unittest.TestCase):
    def fixture(self, time_units=SUPPORTED_UNITS, *, fields="hh", adjust=None, omit_scale=False):
        stream = BytesIO()
        with netcdf_file(stream, mode="w") as nc:
            nc.createDimension("time", 1)
            nc.createDimension("lat", 2)
            nc.createDimension("lon", 2)
            t = nc.createVariable("time", "i", ("time",))
            if time_units is not OMIT_UNITS:
                t.units = time_units
            t[:] = [1443009600]  # 2026-09-23 12:00 UTC
            nc.createVariable("lat", "f", ("lat",))[:] = [35.025, 34.975]
            nc.createVariable("lon", "f", ("lon",))[:] = [-121.025, -120.975]
            temp = nc.createVariable("analysed_sst", fields[0], ("time", "lat", "lon"))
            temp.units = "kelvin"
            if fields[0] == "h":
                if not omit_scale:
                    temp.scale_factor = .01
                temp.add_offset = 273.15
                temp[:] = [[[1800, -32768], [1900, 2000]]]
            else:
                temp._FillValue = -32768
                temp[:] = [[[291.15, np.nan], [292.15, 293.15]]]
            error = nc.createVariable("analysis_error", fields[1], ("time", "lat", "lon"))
            error.units = "kelvin"
            if fields[1] == "h":
                error.scale_factor = .01
                error[:] = [[[20, 20], [30, 50]]]
            else:
                error[:] = [[[.2, np.nan], [.3, .5]]]
            mask = nc.createVariable("mask", "b", ("time", "lat", "lon"))
            mask.flag_values = np.array([1, 2, 4], dtype="i1")
            mask.flag_meanings = "water land ice"
            mask[:] = [[[1, 1], [2, 1]]]
            if adjust:
                adjust(temp, error, mask)
            nc.flush()
            body = stream.getvalue()
        return body

    def test_scaled_sst_excludes_missing_and_land(self):
        data = read_subset(self.fixture(), {"latitude": [34.95, 35.05], "longitude": [-121.05, -120.95]}, "reviewed.nc")
        self.assertEqual(data["sample_at"], "2026-09-23T12:00:00Z")
        self.assertEqual((data["valid_cells"], data["total_cells"]), (2, 4))
        self.assertEqual(data["samples"][0]["analysed_sst"], 18.0)
        self.assertIsNone(data["samples"][1]["analysed_sst"])
        self.assertIsNone(data["samples"][2]["analysed_sst"])
        self.assertEqual(data["samples"][3]["analysis_error"], .5)

    def test_unpacked_kelvin_reaches_the_same_habitat_layer(self):
        def layer(fields):
            client = FakeClient(catalog(2026, "20260101000000"), self.fixture(fields=fields))
            return habitat_dynamics.satellite(client, {"bounds": [-121.05, 34.95, -120.95, 35.05]},
                                              {"adapter": "noaa-ncss-sst"}, "sst")

        unpacked = layer("ff")
        self.assertEqual(unpacked, layer("hh"))
        self.assertEqual(unpacked["valid_cells"], 2)
        self.assertEqual(unpacked["sample_at"], "2026-09-23T12:00:00Z")
        self.assertEqual(sorted(c[2:4] for c in unpacked["frames"][0]["cells"]), [[18., .2], [20., .5]])

    def test_unpacked_nan_error_does_not_erase_good_water_or_promote_bad_water(self):
        def adjust(temp, error, mask):
            error[0, 0, 0] = np.nan
            temp[0, 0, 1] = 17.5  # Celsius is implausible in a Kelvin field.
            mask[0, 1, 0] = 4

        data = read_subset(self.fixture(fields="ff", adjust=adjust), BOUNDS, "reviewed.nc")
        self.assertEqual([r["analysed_sst"] for r in data["samples"]], [18., None, None, 20.])
        self.assertEqual([r["analysis_error"] for r in data["samples"]], [None, None, None, .5])

    def test_reject_ambiguous_packing_or_changed_units(self):
        with self.assertRaisesRegex(ValueError, "scale, units or mask"):
            read_subset(self.fixture(omit_scale=True), BOUNDS, "reviewed.nc")
        for fields, adjust in [
            ("hf", None), ("fh", None), ("dd", None),
            ("ff", lambda t, e, m: setattr(t, "scale_factor", .01)),
            ("ff", lambda t, e, m: setattr(e, "add_offset", .1)),
            ("ff", lambda t, e, m: setattr(e, "units", "degree_C")),
            ("hh", lambda t, e, m: setattr(e, "add_offset", 1.)),
            ("ff", lambda t, e, m: setattr(t, "_FillValue", 291.15)),
            ("ff", lambda t, e, m: setattr(e, "missing_value", .5)),
            ("ff", lambda t, e, m: setattr(m, "flag_meanings", "land water ice")),
            ("ff", lambda t, e, m: setattr(m, "scale_factor", .1)),
        ]:
            with self.subTest(fields=fields, adjust=adjust):
                with self.assertRaisesRegex(ValueError, "scale, units or mask"):
                    read_subset(self.fixture(fields=fields, adjust=adjust), BOUNDS, "reviewed.nc")

    def test_native_float32_axis_noise_cannot_erase_a_thermal_front(self):
        def layer(xs, mask=None):
            body = subset([35.075, 35.025, 34.975], xs, mask=mask)
            client = FakeClient(catalog(2026, "20260101000000"), body)
            return habitat_dynamics.satellite(client, {"bounds": [-121.1, 34.95, -120.95, 35.1]},
                                              {"adapter": "noaa-ncss-sst"}, "sst")

        exact = layer([-121.075, -121.025, -120.975])
        shifted = [-121.075, -121.02501, -120.975]
        self.assertIsNotNone(exact["frames"][0]["cells"][4][4])
        self.assertEqual(exact["frames"][0]["cells"][4][5], 1)
        self.assertEqual(layer(shifted), exact)
        # The same centre without the northern neighbour has no gradient.
        m = np.ones((1, 3, 3), dtype="i1")
        m[0, 0, 1] = 2
        centre = next(r for r in layer(shifted, m)["frames"][0]["cells"] if r[:2] == [35.025, -121.025])
        self.assertEqual(centre[4:], [None, None])
        for wrong in ([-121.075, -121.026, -120.975], [-121.025, -121.02501, -120.975]):
            with self.subTest(axis=wrong), self.assertRaisesRegex(ValueError, "NOAA SST axes changed"):
                layer(wrong)

    def test_regional_extent_error_keeps_raw_netcdf_axis_metadata(self):
        client = FakeClient(catalog(2026, "20260101000000"), self.fixture())
        # The upstream full-cell guard accepts the body; habitat rejects its north edge.
        region = {"bounds": [-121.05, 34.95, -120.95, 34.99]}
        with self.assertRaises(ValueError) as raised:
            habitat_dynamics.satellite(client, region, {"adapter": "noaa-ncss-sst"}, "sst")
        for part in ("lat=35.025", "north=34.99", "tolerance=0.025001",
                     "native lat float32 34.974998..35.025002 n_lat=2",
                     "native lon float32 -121.025002..-120.974998 n_lon=2"):
            self.assertIn(part, str(raised.exception))

    def test_wrong_units_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "NetCDF classic"):
            read_subset(b"not netcdf", {"latitude": [34, 35], "longitude": [-122, -121]}, "bad.nc")

    def test_time_units_require_exact_supported_origin(self):
        for units in ("seconds since 1981-01-01 12:00:00", "seconds since 1981-01-02 00:00:00",
                      "seconds since 1981-01-01 00:00:00.5", "seconds since 1981-01-01 00:00:00 +01:00",
                      "seconds since 1981-01-01 00:00:00 junk", "seconds since 1981-01-01",
                      "days since 1981-01-01 00:00:00"):
            with self.subTest(units=units):
                with self.assertRaisesRegex(ValueError, r"^NOAA SST time units changed$"):
                    read_subset(self.fixture(units), BOUNDS, "reviewed.nc")

    def test_missing_or_nontext_time_units_are_named(self):
        for units in (OMIT_UNITS, 1981):
            with self.subTest(units=units):
                with self.assertRaisesRegex(ValueError, r"^NOAA SST time units changed$"):
                    read_subset(self.fixture(units), BOUNDS, "reviewed.nc")

    def test_supported_time_origin_preserves_sample_and_rows(self):
        data = read_subset(self.fixture(SUPPORTED_UNITS), BOUNDS, "reviewed.nc")
        self.assertEqual(data["sample_at"], "2026-09-23T12:00:00Z")
        self.assertEqual({r["time"] for r in data["samples"]}, {"2026-09-23T12:00:00Z"})
        self.assertEqual((data["valid_cells"], data["total_cells"]), (2, 4))
        self.assertEqual(data["units"], {"analysed_sst": "degree_C", "analysis_error": "degree_C", "mask": "flag"})
        self.assertEqual([r["analysed_sst"] for r in data["samples"]], [18.0, None, None, 20.0])

    def test_fetch_rejects_changed_subset_time_origin(self):
        stamp = "20260101000000"
        client = FakeClient(catalog(2026, stamp), self.fixture("seconds since 1981-01-01 12:00:00"))
        with self.assertRaisesRegex(ValueError, r"^NOAA SST time units changed$"):
            fetch(client, GOOD)
        self.assertEqual(len(client.urls), 2)
        self.assertIn(name(stamp), client.urls[1])
        self.assertEqual(client.bodies, [])
        control = FakeClient(catalog(2026, stamp), self.fixture())
        self.assertEqual(fetch(control, GOOD)["sample_at"], "2026-09-23T12:00:00Z")
        self.assertEqual(len(control.urls), 2)


if __name__ == "__main__":
    unittest.main()
