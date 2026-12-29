"""What the guest app shows, in the hourly freshness check (AGE-5157). On 2026-12-21 a failed tide read left 17 of 21 regions
of the app without tides for over half an hour. Every feed was fresh, so nothing raised an alert."""
from datetime import datetime, timedelta, timezone
import json

import pytest

from scripts import check_feed_freshness as freshness
from scripts import feed_stale_alert as alert

NOW = datetime(2026, 12, 21, 21, 40, tzinfo=timezone.utc)
CLOCK, HOUR = int(NOW.timestamp()), 3600
START = CLOCK // HOUR * HOUR
BASE, SCOPE, COMMIT = "https://site.example", "/rebuild-a/abc/", "f" * 40
SPEC = freshness.FORECASTS["app"]
INDEX = json.loads((freshness.ROOT / "dist/regions/index.json").read_text())
REGIONS = [row["id"] for row in INDEX["regions"] if row["id"] != "southern-california"]


def series(key, name, age, hours=range(178)):
    return {"key": key, "name": name, "issued": CLOCK - age * HOUR, "values": [[START + h * HOUR, 5.0] for h in hours]}


def pack(region, age=9, **point):
    """A pack as the app gets it: [time, wind, gust, direction, seas, period, swell, swell period, visibility]."""
    hours = [[START + h * HOUR, 7.2, 13.4, 10, 11.2, 12.7, 11.1, 12.7, 24140] for h in range(-9, 169)]
    issued = CLOCK - age * HOUR
    return {"id": region, "saved": CLOCK - 60, "zones": [], "buoys": [],
            "points": {"point": {"windAt": issued, "seaAt": issued, "hours": hours, **point}},
            "tides": {"checked": CLOCK - 5 * HOUR, "station": "9412110",
                      "turns": [[START + h * HOUR, "HL"[h // 6 % 2], 3.1] for h in range(-12, 180, 6)]}}


def site(changed=None, edition=None):
    """Every region's pack is complete unless `changed` names a pack, an exception or a list of replies, one per request."""
    changed = {region: reply if isinstance(reply, list) else [reply] for region, reply in (changed or {}).items()}

    def fetch(url):
        if url == f"{BASE}/deploy.json":
            return {"commit": COMMIT}
        if url == f"{freshness.RAW}{COMMIT}/{SPEC['edition']}":
            if isinstance(edition, Exception):
                raise edition
            return {"scope": SCOPE} if edition is None else edition
        region = url.removeprefix(f"{BASE}{SCOPE}data/").removesuffix(".json")
        replies = changed.get(region) or [pack(region)]
        reply = replies.pop(0) if len(replies) > 1 else replies[0]
        if isinstance(reply, Exception):
            raise reply
        return reply
    return fetch


def check(changed=None, edition=None):
    events = []
    bits, message = freshness.check_app(BASE, NOW, site(changed, edition), events=events)
    return bits, message, events


def gap(changed_pack, region="morro-bay"):
    """The gap line of one region whose pack was changed, or "" when it is complete."""
    bits, message, events = check({region: changed_pack})
    lines = message.splitlines()[1:]
    assert (bits, len(events), len(lines)) in ((0, 0, 0), (freshness.PARTIAL, 1, 1))
    return lines[0].removeprefix(f"- {region}: ") if lines else ""


def test_every_region_of_the_app_is_read_and_a_complete_app_raises_nothing():
    bits, message, events = check()
    assert (bits, events) == (0, [])
    assert message == ("The app is complete: 21 of 21 regions have wind and seas for the next 72 h and tides, "
                       f"oldest run 9.0 h old ({SCOPE}).")


def test_the_checked_regions_are_those_of_the_committed_edition():
    """An added region, a region that leaves, or a moved edition file must change the settings of this check too."""
    edition = json.loads((freshness.ROOT / SPEC["edition"]).read_text())
    charts = {path.rsplit("/", 1)[1].removesuffix(".webp") for path in edition["files"] if "/maps/" in path and path.endswith(".webp")}
    assert charts == set(REGIONS) and edition["scope"].startswith("/") and edition["scope"].endswith("/")


def test_regions_without_tides_raise_one_alert_that_names_them():
    dry = {region: {**pack(region), "tides": None} for region in REGIONS[:17]}
    bits, message, [event] = check(dry)
    assert bits == freshness.PARTIAL and not bits & freshness.FAILING
    assert "The app is incomplete: 4 of 21 regions" in message
    assert message.splitlines()[1:] == [f"- {region}: no tides" for region in REGIONS[:17]]
    assert event["says"] == message and event["known"] is True


def test_no_complete_region_fails_the_run():
    bits, message, [_] = check({region: pack(region, age=19) for region in REGIONS})
    assert bits == freshness.STALE and "0 of 21 regions" in message and "no current run" in message


def test_a_run_past_the_limit_of_the_app_is_not_a_forecast():
    assert gap(pack("morro-bay", age=17)) == ""
    assert gap(pack("morro-bay", age=19)) == "no current forecast at point, the app has nothing"
    assert gap(pack("morro-bay", windAt=None, seaAt=None, hours=[], previous={"hours": []})) == \
        "no current forecast at point, the app has an older saved forecast"
    assert gap({**pack("morro-bay", age=19), "coastal": {"zone": "PZZ645"}}) == "no current forecast at point, the app has the coastal text"


def test_the_european_run_alone_is_a_forecast_until_its_own_limit():
    def europe(age, **more):
        return pack("morro-bay", windAt=None, seaAt=None, hours=[],
                    backup=[series("wind", "ECMWF IFS", age), {**series("seas", "ECMWF WAM", age), **more}])
    assert gap(europe(23)) == "" and gap(europe(25)).startswith("no current forecast at point")
    assert gap(europe(23, values=[])).startswith("no current forecast at point")  # wind without seas is not a forecast
    assert "oldest run 23.0 h old" in check({"morro-bay": europe(23)})[1]


def test_hours_that_only_one_of_the_two_has_are_counted_as_missing():
    seas = [h for h in range(178) if not 10 <= h < 14]
    assert gap(pack("morro-bay", backup=[series("wind", "NOAA GFS", 9), series("seas", "NOAA GFS-Wave", 9, seas)])) == \
        "4 of the next 72 h have no forecast at point"
    short = pack("morro-bay")
    for row in short["points"]["point"]["hours"]:
        row[4] = None if row[0] >= START + 60 * HOUR else row[4]
    assert gap(short) == "12 of the next 72 h have no forecast at point"


@pytest.mark.parametrize("backup", [False, True])
def test_trip_seas_hidden_from_old_tabs_are_still_current(backup):
    t = START + 19 * HOUR
    # Long NOAA period and shorter ECMWF period, with both original pairs
    # and the displayed extremes in the current reader's exact-hour record.
    seas = [11.12, 15.28, 12.28, 12.95, 12.28, 12.95]
    forecast = pack("morro-bay", second={"seaAt": CLOCK - 15 * HOUR, "seas": {str(t): seas}})
    point = forecast["points"]["point"]
    next(row for row in point["hours"] if row[0] == t)[4:6] = [None, None]
    if backup:
        point["backup"] = [series("wind", "NOAA GFS", 9),
                           series("seas", "NOAA GFS-Wave", 9, (h for h in range(178) if h != 19))]
    assert gap(forecast) == ""
    assert "oldest run 15.0 h old" in check({"morro-bay": forecast})[1]

    missing = "1 of the next 72 h have no forecast at point"
    malformed = {
        "no display values": seas[:4],
        "missing period": [*seas[:5], None],
        "missing NOAA height": [None, *seas[1:]],
        "height above model limit": [200, *seas[1:4], 200, seas[5]],
        "period above model limit": [seas[0], 61, *seas[2:]],
        "boolean height": [True, *seas[1:]],
        "string height": ["11.12", *seas[1:]],
        "height differs from model maximum": [*seas[:4], 12.29, seas[5]],
        "period differs from model minimum": [*seas[:5], 12.94],
    }
    for problem, raw in malformed.items():
        point["second"]["seas"] = {str(t): raw}
        assert gap(forecast) == missing, problem
    point["second"]["seas"] = {str(t + HOUR): seas}
    assert gap(forecast) == missing
    point["second"]["seas"] = {str(t): seas}
    for issued in (CLOCK - 25 * HOUR, float(CLOCK - 15 * HOUR), 0, CLOCK + 1):
        point["second"]["seaAt"] = issued
        assert gap(forecast) == missing, issued
    point["second"]["seaAt"] = CLOCK - 24 * HOUR
    assert gap(forecast) == ""
    point["second"]["seaAt"] = CLOCK - 15 * HOUR
    if backup:
        # All other hours still have backup coverage, so these expose a
        # failure to check the NOAA date on the restored hour itself.
        for issued in (float(CLOCK - 9 * HOUR), 0, CLOCK + 1):
            point["seaAt"] = issued
            assert gap(forecast) == missing, issued
        point["seaAt"] = CLOCK - 18 * HOUR
        assert gap(forecast) == ""
    point["seaAt"] = CLOCK - 19 * HOUR
    assert gap(forecast) == (missing if backup else "no current forecast at point, the app has nothing")


def test_one_empty_point_of_two_is_reported_beside_a_good_one():
    two = pack("san-diego")
    two["points"]["la-jolla"] = {"windAt": None, "seaAt": None, "hours": []}
    assert gap(two, "san-diego") == "no current forecast at la-jolla, the app has nothing"


@pytest.mark.parametrize("change", [{"checked": CLOCK - 37 * HOUR}, {"turns": []}, {"turns": [[START + 5 * HOUR, "H", 4.0]]},
                                    {"turns": [[START - 5 * HOUR, "H", 4.0], [START + 30 * HOUR, "L", 0.1]]}])
def test_old_empty_or_past_tides_are_no_tides(change):
    good = pack("morro-bay")
    assert gap({**good, "tides": {**good["tides"], **change}}) == "no tides"


def test_a_lost_request_is_asked_again_and_a_lasting_one_is_named():
    assert gap([OSError("503"), pack("morro-bay")]) == ""
    assert gap(OSError("503")) == "could not be fetched: 503"


@pytest.mark.parametrize("reply", [[[]], {}, {"id": "morro-bay", "points": {}}, pack("san-diego"), {**pack("morro-bay"), "points": {"point": {}}},
                                   {**pack("morro-bay"), "tides": {"turns": []}}])
def test_a_pack_of_another_shape_or_region_is_never_complete(reply):
    assert gap(reply).startswith("unreadable: ")


@pytest.mark.parametrize("edition", [OSError("404"), {}, []])
def test_an_unknown_edition_is_unknown_and_not_an_empty_app(edition):
    bits, message, [event] = check(edition=edition)
    assert bits == freshness.PARTIAL and "could not be checked: the served edition is unknown" in message
    assert event["says"] == message and event["known"] is False


class GitHub:
    """Keeps issues as GitHub does, so that each hour reads what the hours before it wrote, and only the fields it asks for."""

    def __init__(self):
        self.issues, self.done = [], []

    def __call__(self, *args):
        if args[1] == "list":
            fields = args[args.index("--json") + 1].split(",")
            return json.dumps([{field: issue[field] for field in fields} for issue in self.issues])
        text = args[-1]
        self.done.append((args[1], text))
        if args[1] == "create":
            self.issues.append({"number": 7, "title": args[args.index("--title") + 1], "body": text, "createdAt": NOW.isoformat(), "comments": []})
        elif args[1] == "comment":
            self.issues[0]["comments"].append({"body": text})
        else:
            self.issues.clear()
        return ""


@pytest.fixture
def hour(tmp_path, monkeypatch):
    """One hourly run: the real check and the real alert script. Returns what the alert did on GitHub."""
    for other in ("run_all", "check_forecasts", "check_intelligence"):
        monkeypatch.setattr(freshness, other, lambda *_args, **_kwargs: (0, "fresh"))
    github = GitHub()

    def run(changed=None, edition=None, later=0):
        report = tmp_path / "report.json"
        with pytest.raises(SystemExit) as exited:
            freshness.main(["--public-base", BASE, "--report", str(report)], site(changed, edition), NOW)
        assert exited.value.code == 0
        github.done.clear()
        alert.main(["--report", str(report), "--stale", "false"], runner=github, now=NOW + timedelta(hours=later))
        return list(github.done)
    run.github = github
    return run


def dry(*regions):
    return {region: {**pack(region), "tides": None} for region in regions}


def test_the_real_report_opens_one_issue_says_what_is_missing_and_closes_on_recovery(hour):
    [(action, body)] = hour(dry("morro-bay"))
    assert action == "create" and "- morro-bay: no tides" in body
    assert hour.github.issues[0]["title"] == "Published feed is stale: app forecast and tides"
    assert hour(dry("morro-bay")) == []  # not repeated every hour
    [(action, _)] = hour()
    assert action == "close"


def test_an_unknown_app_that_becomes_known_names_its_regions_before_it_recovers(hour):
    [(action, body)] = hour(edition=OSError("404"))
    assert action == "create" and "the served edition is unknown" in body
    assert hour.github.issues[0]["title"] == "Feed freshness unknown: app forecast and tides"
    assert hour(edition=OSError("404"), later=1) == []
    [(action, text)] = hour(dry("morro-bay"), later=2)
    assert action == "comment" and text.startswith("changed: The app is incomplete") and "- morro-bay: no tides" in text
    assert hour(dry("morro-bay"), later=3) == []
    [(action, text)] = hour(edition=OSError("404"), later=4)  # not a recovery: the issue stays open and says so
    assert action == "comment" and "the served edition is unknown" in text
    assert [action for action, _ in hour(later=5)] == ["close"]


def test_a_change_of_regions_or_of_what_they_lack_is_told_once(hour):
    hour(dry("morro-bay"))
    for later, changed, line in ((1, dry("morro-bay", "san-diego"), "- san-diego: no tides"), (2, dry("san-diego"), "- san-diego: no tides"),
                                 (3, {"san-diego": pack("san-diego", age=19)}, "- san-diego: no current forecast at point, the app has nothing")):
        [(action, text)] = hour(changed, later=later)
        assert action == "comment" and text.startswith("changed: ") and line in text
        assert ("- morro-bay" in text) == (later == 1)
        assert hour(changed, later=later) == []
    [(_, text)] = hour({"san-diego": pack("san-diego", age=19)}, later=6)  # the reminder carries the state too
    assert text.startswith("still: 6 h - The app is incomplete") and "- san-diego" in text
    assert hour({"san-diego": pack("san-diego", age=19)}, later=7) == []


def test_numbers_that_move_every_hour_are_not_a_change(hour):
    def missing(last):
        seas = [h for h in range(178) if h < 72 - last]
        return {"morro-bay": pack("morro-bay", backup=[series("wind", "NOAA GFS", 9), series("seas", "NOAA GFS-Wave", 9, seas)])}
    [(_, body)] = hour(missing(12))
    assert "- morro-bay: 12 of the next 72 h have no forecast at point" in body
    assert hour(missing(13), later=1) == []
    hour.github.issues[0]["comments"].append({"body": "Looking into it.\n- san-diego: my own note"})  # a person's comment is not a state
    assert hour(missing(14), later=2) == []
