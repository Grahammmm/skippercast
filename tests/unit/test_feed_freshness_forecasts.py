"""The served forecast runs in the hourly freshness check (AGE-5157). The daily feed samples the tiles once a day, so a
stalled model kept serving an old run unseen: four gaps over 30 h between 2026-11-17 and 12-21 raised no alert."""
from datetime import datetime, timedelta, timezone
import json

import pytest

from scripts import check_feed_freshness as freshness
from scripts import feed_stale_alert as alert

NOW = datetime(2026, 12, 21, 21, 0, tzinfo=timezone.utc)
BASE = "https://site.example"
MODELS = freshness.FORECASTS["models"]
LAYERS = freshness.FORECASTS["intelligence"]


def manifest(hours):
    """A manifest rebuilt a minute ago from a run `hours` old: the build clock must never stand in for the run."""
    return {"cycle_iso": (NOW - timedelta(hours=hours)).isoformat().replace("+00:00", "Z"), "built_at": "2026-12-21T20:59:00Z"}


def check(**replies):
    """Every model's run is 9 h old unless given an age, a whole manifest or an exception."""
    def fetch(url):
        model = url.removeprefix(f"{BASE}/feeds/forecasts/").removesuffix("/manifest.json")
        reply = replies.get(model, 9)
        if isinstance(reply, Exception):
            raise reply
        return manifest(reply) if isinstance(reply, (int, float)) else reply
    events = []
    bits, message = freshness.check_forecasts(BASE, NOW, fetch, events=events)
    return bits, message, {event["feed"]: event for event in events}


def test_runs_inside_their_limits_are_fresh_including_a_normal_22_hour_ecmwf_run():
    bits, message, events = check(gfs_global=14, ncep_gfswave016=12, ecmwf_ifs025=22, ecmwf_wam=24)
    assert (bits, events) == (0, {})
    assert message.count("is fresh: run ") == len(MODELS) == 4


@pytest.mark.parametrize("model", MODELS)
def test_one_stalled_model_alerts_by_name_without_failing_the_run(model):
    bits, message, events = check(**{model: 30})
    limit = MODELS[model]["max_run_age_hours"]
    assert bits == freshness.PARTIAL and not bits & freshness.FAILING
    assert list(events) == [f"forecast:{model}"]
    event = events[f"forecast:{model}"]
    assert (event["last_published"], event["age_hours"], event["limit_hours"], event["late_hours"]) == \
        ("2026-12-20T15:00:00Z", 30.0, limit, 30.0 - limit)
    assert f"Forecast {model} ({MODELS[model]['label']}) is stale: run 2026-12-20T15:00:00Z, 30.0 h old" in message


def test_a_noaa_run_is_reported_hours_before_the_app_drops_it():
    # 2026-11-19 to 12-21: most cycles could not publish a new run. NOAA runs were served up to 18.7 h old, and nothing fired.
    bits, message, events = check(gfs_global=16, ncep_gfswave016=16)
    assert bits == freshness.PARTIAL and set(events) == {"forecast:gfs_global", "forecast:ncep_gfswave016"}
    assert "16.0 h old (limit 14 h)" in message


def test_no_usable_model_of_a_kind_fails_the_run():
    bits, message, events = check(gfs_global=30, ecmwf_ifs025=30)
    assert bits == freshness.STALE and "every wind model is late or unreadable" in message and len(events) == 2
    assert check(gfs_global=30, ecmwf_wam=30)[0] == freshness.PARTIAL  # one wind and one wave model are still good


@pytest.mark.parametrize("reply", [OSError("503"), {}, [], {"cycle_iso": None}, {"cycle_iso": "2026-12-21T12:00:00"}, manifest(-1)])
def test_an_unreadable_missing_or_future_run_is_never_fresh(reply):
    bits, message, events = check(gfs_global=reply)
    assert bits == freshness.PARTIAL and "gfs_global (NOAA GFS wind) is unreadable" in message
    assert events["forecast:gfs_global"]["last_published"] is None and events["forecast:gfs_global"]["reason"]


def built(hours):
    return {"completed_at": (NOW - timedelta(hours=hours)).isoformat()}


def layers(reply):
    def fetch(url):
        assert url == f"{BASE}/feeds/{LAYERS['path']}"
        if isinstance(reply, Exception):
            raise reply
        return reply
    events = []
    return (*freshness.check_intelligence(BASE, NOW, fetch, events=events), events)


def test_intelligence_layers_past_six_hours_alert_without_failing_the_run():
    bits, message, events = layers(built(5))
    assert (bits, events) == (0, []) and "Morro Bay intelligence layers is fresh" in message
    bits, message, [event] = layers(built(7))
    assert bits == freshness.PARTIAL and not bits & freshness.FAILING
    assert (event["feed"], event["age_hours"], event["limit_hours"], event["late_hours"]) == ("intelligence", 7.0, 6, 1.0)


@pytest.mark.parametrize("reply", [OSError("503"), {}, [], {"completed_at": None}, {"published_at": "2026-12-21T20:59:00Z"}, built(-1)])
def test_unreadable_intelligence_layers_are_never_fresh(reply):
    bits, message, [event] = layers(reply)
    assert bits == freshness.PARTIAL and ("is unreadable" in message or "could not be fetched: 503" in message)
    assert event["feed"] == "intelligence"


def test_a_stalled_model_opens_one_issue_through_the_real_report_and_closes_on_recovery(tmp_path, monkeypatch):
    monkeypatch.setattr(freshness, "run_all", lambda *_args, **_kwargs: (0, "feeds"))
    monkeypatch.setattr(freshness, "check_app", lambda *_args, **_kwargs: (0, "app"))  # test_feed_freshness_app.py
    calls, issues = [], []

    def github(*args):
        calls.append(args)
        return json.dumps(issues) if args[1] == "list" else ""

    def hour(age):
        report = tmp_path / "report.json"
        with pytest.raises(SystemExit) as exited:
            freshness.main(["--public-base", BASE, "--report", str(report)],
                           lambda url: {**manifest(age if "gfs_global" in url else 9), **built(1)}, NOW)
        assert exited.value.code == 0
        calls.clear()
        alert.main(["--report", str(report), "--stale", "false"], runner=github, now=NOW)
        return [call for call in calls if call[1] != "list"]

    [created] = hour(30)
    assert created[:2] == ("issue", "create") and "Published feed is stale: forecast:gfs_global" in created
    issues.append({"number": 7, "title": "Published feed is stale: forecast:gfs_global", "createdAt": NOW.isoformat(), "comments": []})
    assert hour(30) == []  # not repeated every hour
    [closed] = hour(9)
    assert closed[:3] == ("issue", "close", "7")
