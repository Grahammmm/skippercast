"""The regional model loader checks units and binds sampled cells to requested points."""
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlsplit

import pytest

from skippercast.pipeline import collect, intelligence
from skippercast.pipeline.collect import expected_units, model_loader
from skippercast.util.time import stamp

POINTS = [("A", 35.3, -120.9), ("B", 35.4, -121.0)]
TIMES = [1790000000, 1790003600]


def requested(model):
    url, _ = model_loader(model, POINTS)
    return parse_qs(urlsplit(url).query)["hourly"][0].split(",")


def point(model, **override):
    variables = requested(model)
    units = {"time": "unixtime", **expected_units(model in ("ecmwf_wam", "ncep_gfswave016"))}
    for var, unit in override.items():
        if unit is None:
            units.pop(var)
        else:
            units[var] = unit
    hourly = {"time": TIMES, **{v: [1.0, 2.0] for v in variables}}
    return {"latitude": 35.3, "longitude": -120.9, "utc_offset_seconds": 0, "hourly_units": units, "hourly": hourly}


def mock_sample(monkeypatch, points, issued=TIMES[0]):
    monkeypatch.setattr(collect.forecast_local, "meta", lambda m, c: {"last_run_initialisation_time": issued})
    monkeypatch.setattr(collect.forecast_local, "sample", lambda m, params, c, *, expected_cycle: points)


def run(monkeypatch, model, points, requested_points=POINTS):
    mock_sample(monkeypatch, points)
    _, load = model_loader(model, requested_points)
    return load(None)


@pytest.mark.parametrize("model", ["ecmwf_wam", "ncep_gfswave016", "gfs_global", "ecmwf_ifs025"])
def test_all_units_right_returns_record(monkeypatch, model):
    record = run(monkeypatch, model, [point(model), point(model)])
    assert record["model"] == model
    assert record["sample_at"] == "2026-09-21T14:13:20Z"
    assert len(record["points"]) == 2 and record["meta"]["last_run_initialisation_time"] == 1790000000
    assert [p["name"] for p in record["requested_points"]] == ["A", "B"]
    assert record["points"] == [point(model), point(model)]  # both nearby requests may share a cell


@pytest.mark.parametrize("staged_cycle,tile_cycle,error", [
    (TIMES[0], TIMES[0], None),
    (TIMES[1], TIMES[1], "changed during collection"),
    (TIMES[0], TIMES[0] - 3600, "does not match model cycle"),
    (TIMES[0], None, "does not match model cycle"),
])
def test_model_loader_reads_served_generation(monkeypatch, staged_cycle, tile_cycle, error):
    model = "gfs_global"
    base = f"https://skippercast.com/feeds/forecasts/{model}"
    metadata = {
        "cycle": TIMES[0], "cycle_iso": "2026-09-21T14:13:20Z", "provider": "NOAA",
        "meta": {"last_run_initialisation_time": TIMES[0]}, "tiles": ["35_-121"],
    }
    replies = iter([
        (f"{base}/manifest.json", metadata),
        ("https://skippercast.com/feeds/forecasts/index.json", {"models": {}}),
        (f"{base}/manifest.json", {**metadata, "cycle": staged_cycle}),
        (f"{base}/tiles/35_-121.json", {"cycle": tile_cycle} if tile_cycle is not None else {}),
    ])

    class Client:
        def get(self, url, as_json):
            expected_url, document = next(replies)
            assert url == expected_url and as_json
            return document

    def sample_staged(root, kind, query):
        assert error is None
        assert (root / model / "tiles" / "35_-121.json").is_file()
        return [point(model), point(model)]

    monkeypatch.delenv("SKIPPERCAST_FORECAST_ROOT", raising=False)
    monkeypatch.setattr(collect.forecast_local, "run_sampler", sample_staged)
    _, load = model_loader(model, POINTS)
    if error:
        with pytest.raises(ValueError, match=error):
            load(Client())
    else:
        assert load(Client())["sample_at"] == metadata["cycle_iso"]


@pytest.mark.parametrize("model,var,unit", [
    ("ecmwf_wam", "swell_wave_height", "m"),
    ("ncep_gfswave016", "swell_wave_height", "m"),
    ("ecmwf_wam", "secondary_swell_wave_direction", "deg"),
    ("ecmwf_wam", "wind_wave_period", "min"),
    ("ecmwf_wam", "secondary_swell_wave_period", None),
    ("gfs_global", "temperature_2m", "°C"),
    ("gfs_global", "visibility", "ft"),
    ("gfs_global", "weather_code", None),
    ("ecmwf_ifs025", "precipitation", "inch"),
    ("ecmwf_ifs025", "cloud_cover", ""),
    ("ecmwf_ifs025", "wind_direction_10m", "deg"),
])
def test_changed_unit_fails_naming_variable(monkeypatch, model, var, unit):
    with pytest.raises(ValueError) as err:
        run(monkeypatch, model, [point(model, **{var: unit}), point(model)])
    assert str(err.value) == f"Forecast units changed: {var} {unit!r}"


@pytest.mark.parametrize("model,var,unit", [("ecmwf_wam", "wind_wave_direction", "rad"),
                                            ("gfs_global", "temperature_2m", "°C")])
def test_mismatch_on_second_point_only_still_fails(monkeypatch, model, var, unit):
    with pytest.raises(ValueError, match=f"^Forecast units changed: {var} "):
        run(monkeypatch, model, [point(model), point(model, **{var: unit})])


def test_wave_height_case_and_whitespace_are_not_accepted(monkeypatch):
    for bad in ("FT", " ft", "feet"):
        with pytest.raises(ValueError, match="^Forecast units changed: wave_height "):
            run(monkeypatch, "ecmwf_wam", [point("ecmwf_wam", wave_height=bad), point("ecmwf_wam")])


@pytest.mark.parametrize("model,wave", [("ecmwf_wam", True), ("ncep_gfswave016", True),
                                        ("gfs_global", False), ("ecmwf_ifs025", False)])
def test_every_requested_variable_has_one_expected_unit(model, wave):
    variables = requested(model)
    assert len(variables) == len(set(variables))
    assert set(expected_units(wave)) == set(variables)


@pytest.fixture(params=["gfs_global", "ecmwf_wam"])
def wind_or_wave(request):
    return request.param


FAR = [POINTS[0], ("B", 38.0, -124.0)]


def test_same_count_swapped_cells_are_rejected(monkeypatch, wind_or_wave):
    a = point(wind_or_wave)
    b = {**a, "latitude": FAR[1][1], "longitude": FAR[1][2]}
    assert run(monkeypatch, wind_or_wave, [a, b], FAR)["points"] == [a, b]
    with pytest.raises(ValueError, match=r"Forecast point 1 latitude"):
        run(monkeypatch, wind_or_wave, [b, a], FAR)


@pytest.mark.parametrize("latitude,longitude,axis", [
    (35.35, -121.35, None),   # exact product boundary on both axes
    (34.65, -120.65, None),
    (35.3501, -121.0, "latitude"),
    (35.0, -121.3501, "longitude"),
    (35.0, -122.0, "longitude"),
    (-72.0, 35.0, "latitude"),  # axes transposed, both numbers in geographic ranges
])
def test_single_response_axis_boundaries(monkeypatch, wind_or_wave, latitude, longitude, axis):
    lat, lon = (35.0, -72.0) if latitude == -72.0 else (35.0, -121.0)
    query = [("A", lat, lon)]
    row = {**point(wind_or_wave), "latitude": latitude, "longitude": longitude}
    if axis is None:
        assert run(monkeypatch, wind_or_wave, row, query)["points"] == [row]
    else:
        with pytest.raises(ValueError, match=rf"Forecast point 1 {axis}"):
            run(monkeypatch, wind_or_wave, row, query)


@pytest.mark.parametrize("axis,value", [
    ("latitude", None), ("longitude", None),
    ("latitude", "35.3"), ("longitude", True),
    ("latitude", float("nan")), ("longitude", float("inf")),
    ("latitude", 91), ("longitude", -181),
])
def test_bad_coordinates_on_second_row_fail_the_model(monkeypatch, wind_or_wave, axis, value):
    good = point(wind_or_wave)
    bad = dict(good)
    if value is None:
        del bad[axis]
    else:
        bad[axis] = value
    with pytest.raises(ValueError, match=rf"Forecast point 2 {axis}"):
        run(monkeypatch, wind_or_wave, [good, bad])


@pytest.mark.parametrize("prior_age", [None, 6, 38])
def test_bad_new_cell_does_not_replace_or_refresh_prior(monkeypatch, wind_or_wave, prior_age):
    a = point(wind_or_wave)
    b = {**a, "latitude": FAR[1][1], "longitude": FAR[1][2]}
    region = {"forecast_points": [dict(name=n, latitude=lat, longitude=lon) for n, lat, lon in FAR],
              "intelligence": {"verification_stations": []}}
    now = datetime.fromtimestamp(TIMES[0], timezone.utc)
    clock = now
    monkeypatch.setattr(collect, "stamp", lambda value=None: stamp(clock if value is None else value))
    prior = None
    if prior_age is not None:
        issue = now - timedelta(hours=prior_age)
        clock = issue + timedelta(hours=1)
        mock_sample(monkeypatch, [a, b], int(issue.timestamp()))
        prior = intelligence.model_source(wind_or_wave, region, clock, None)
        assert prior["status"] == "ok"
    clock = now
    mock_sample(monkeypatch, [b, a])
    result = intelligence.model_source(wind_or_wave, region, now, prior)
    assert result["checked_at"] == stamp(now)
    assert result["issue"].startswith("ValueError: Forecast point 1 latitude")
    health = intelligence.collection_health({result["id"]: result})
    assert health["status"] == "degraded" and health["issues"] == [result["id"]]
    assert intelligence.model_verification_records(wind_or_wave, result, 2, []) == []
    if prior is None:
        assert result["status"] == "failed" and result["data"] is None
        assert "last_success_at" not in result and "data_retrieved_at" not in result
    else:
        assert result["status"] == "retained"
        assert result["data"] == prior["data"]
        assert collect.age_hours(result["data"]["sample_at"], now) == prior_age
        assert result["last_success_at"] == prior["last_success_at"]
        assert result["data_retrieved_at"] == prior["data_retrieved_at"]
