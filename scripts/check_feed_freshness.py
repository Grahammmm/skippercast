#!/usr/bin/env python3
"""Fail when a published feed is old or a whole critical kind of its sources has been degraded too long.

The live job publishes every 30 minutes to R2 (what the site serves) and to the
`conditions` branch; the daily job publishes the `data` branch once a day. If
either stops (failing tests, a broken source, an expired or revoked token), the
app keeps serving the last generation and nothing looks wrong. This check turns
that silence into a visible failure and a GitHub issue.

A feed can also look fresh while its sources are not: even a status-ok source
can repeatedly return frozen observations. Compare the newest data timestamp
with the source's own age limit, not its retrieval time. Every degraded source
is reported by name with the age of its data when the feed was built.
A critical kind (buoys including their spectra, alerts,
tides, forecast models; see catalog/feed-health.json) fails the check only when
every source of that kind in one feed is degraded past the feed's limit: one
buoy out while another reports is a partial outage, reported but not failed.
Other kinds only warn. A feed also lists the critical kinds it must carry (`required_kinds` in
catalog/feed-health.json): a required kind with no source at all is missing, not healthy, and
fails the check like a wholly degraded kind; a critical kind the feed does not list is not
applicable to it and stays quiet when absent.

Besides the top-level live feed (the default region's alias) and the daily
feed, each published region's live feed (`conditions/regions/<id>/latest.json`,
ids from dist/regions/index.json) is checked the same way, per region. A stale
or unreadable feed, or a wholly degraded critical kind, for a region that is not the
default or `active` is a partial outage too.

The forecast tiles are checked by the age of the model run they hold
(`forecasts/<model>/manifest.json`), not by when they were built: the daily feed
samples them once a day, so a stalled model could otherwise serve an old run for
hours unseen. Each model past its limit is one stale_event; the run fails only
when every model of a kind (wind or waves) is past its limit. The intelligence
layers have their own limit in the same file (catalog/forecast-health.json).

Last, the app itself: the packs it serves must hold a forecast and tides for every region (check_app).

The public route (`<FEEDS_PUBLIC_BASE>/feeds/<branch>/latest.json`) is what
users get, so it decides the result. The GitHub branch copy is fetched second
and its age reported as a secondary signal: a fresh branch next to a stale
public route points at R2 publication.

Exit status is a bit mask: 1 when a feed is stale or unreadable, 2 when every
source of a critical kind in a feed is degraded past its limit (3 when both).
A partial outage exits 0; `--report FILE` writes {"stale", "degraded",
"partial"} as JSON so the workflow can keep its issue current.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
from urllib.request import Request, urlopen

# Used when FEEDS_PUBLIC_BASE is not set. The workers.dev host serves the feeds but not the app's files.
DEFAULT_PUBLIC_BASE = "https://skippercast.com"
RAW = "https://raw.githubusercontent.com/Grahammmm/skippercast/"
FEED_PATH = "/feeds/conditions/latest.json"
FEED = RAW + "conditions/latest.json"
ROOT = Path(__file__).resolve().parent.parent
HEALTH_FILE = ROOT / "catalog" / "feed-health.json"
FORECASTS_FILE = ROOT / "catalog" / "forecast-health.json"

# PARTIAL never reaches the exit status: it marks a reported outage that does not fail the run.
STALE, DEGRADED, PARTIAL = 1, 2, 4
FAILING = STALE | DEGRADED
# A stamp further ahead of now than this is a clock or stamp error, not a fresh feed.
FUTURE_TOLERANCE = timedelta(minutes=10)


def load_health(path=HEALTH_FILE):
    return json.loads(Path(path).read_text())


HEALTH = load_health()
FORECASTS = load_health(FORECASTS_FILE)


def public_url(base=None, path=FEED_PATH):
    base = (base or os.environ.get("FEEDS_PUBLIC_BASE") or DEFAULT_PUBLIC_BASE).rstrip("/")
    return base + path


def parse_time(stamp):
    """An aware datetime from an ISO stamp, or None when absent, unparsable or naive."""
    if not isinstance(stamp, str):
        return None
    try:
        value = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    except ValueError:
        return None
    return value if value.tzinfo else None


def feed_time(feed):
    """The feed's publication stamp: published_at, else completed_at/generated_at."""
    return feed.get("published_at") or feed.get("completed_at") or feed.get("generated_at")


def feed_age(feed, now):
    """Return the age of a published feed, or raise ValueError if it is unreadable."""
    stamp = feed_time(feed)
    if not isinstance(stamp, str):
        raise ValueError("feed has no completion time")
    completed = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    if completed.tzinfo is None:
        raise ValueError("feed completion time has no timezone")
    return now - completed


def verdict(feed, now, max_age, label="Live conditions feed"):
    """Return (ok, message)."""
    try:
        age = feed_age(feed, now)
    except (ValueError, TypeError, AttributeError) as error:
        return False, f"{label} is unreadable: {error}"
    hours = age.total_seconds() / 3600
    if age < -FUTURE_TOLERANCE:
        return False, f"{label} is unreadable: published {feed_time(feed)}, {-hours:.1f} h in the future (clock or stamp error)."
    hours = max(0.0, hours)
    run = f", run {feed['run_id']}" if feed.get("run_id") else ""
    if age > max_age:
        return False, (f"{label} is stale: last published {feed_time(feed)} "
                       f"({hours:.1f} h ago{run}; limit {max_age.total_seconds() / 3600:.0f} h).")
    return True, f"{label} is fresh: published {hours:.1f} h ago{run}."


def data_time(source):
    data = source.get("data")
    if not isinstance(data, dict):
        return None
    # Choose the clock before parsing, as in collect.source(): an unreadable sample
    # is not an absent sample and must not be made current by a recent issue time.
    return parse_time(data.get("sample_at") or data.get("issued_at"))


def data_age_hours(source, feed, *, require_data_time=False):
    """How old a source's data was when the feed was built, in hours; None when it has no data time.

    The data's own clock (sample_at, issued_at) comes first, then when it was last
    retrieved; the feed's build clock is the source's checked_at, else the feed's.
    """
    built = parse_time(source.get("checked_at")) or parse_time(feed.get("generated_at")) or parse_time(feed_time(feed))
    sampled = data_time(source)
    if sampled is None and not require_data_time:
        sampled = parse_time(source.get("data_retrieved_at")) or parse_time(source.get("last_success_at"))
    if sampled and built and sampled - built <= FUTURE_TOLERANCE:
        return max(0.0, (built - sampled).total_seconds() / 3600)
    return None


def feed_sources(feed):
    """(key, source) pairs of a feed's source objects."""
    sources = feed.get("sources") if isinstance(feed, dict) else None
    if not isinstance(sources, dict):
        return []
    return [(key, source) for key, source in sources.items() if isinstance(source, dict)]


GLIDER_ELSEWHERE = "no profile with readings inside the region"  # pipeline/collect.py glider_loader: the read worked


def no_glider_here(source):
    """Whether every glider was read and none is in the region: not an outage. Feeds published before glider_loader
    raised for it say `missing` for a failed read too, with the error as the reason."""
    data = source.get("data")
    skipped = data.get("skipped") if isinstance(data, dict) else None
    return isinstance(skipped, list) and all(isinstance(s, dict) and s.get("reason") == GLIDER_ELSEWHERE for s in skipped)


def degraded_sources(feed, critical_kinds=None):
    """Report producer outages and timestamp failures, critical first."""
    critical_kinds = set(HEALTH["critical_kinds"] if critical_kinds is None else critical_kinds)
    rows = []
    for key, source in feed_sources(feed):
        status = source.get("status") or "unknown"
        kind = source.get("kind") or "unknown"
        max_age = source.get("max_age_hours")
        if not isinstance(max_age, (int, float)) or isinstance(max_age, bool) or not 0 < max_age <= 8760:
            max_age = None
        data = source.get("data")
        clocked = kind in {"grid", "observation", "forecast", "analysis"} or (
            isinstance(data, dict) and ("sample_at" in data or "issued_at" in data))
        age = data_age_hours(source, feed, require_data_time=max_age is not None and clocked)
        if status == "ok" and max_age is not None and clocked:
            if age is None:
                status = "unknown"
            elif age > max_age:
                status = "stale"
        if status == "ok" and not source.get("fallback_for"):
            continue
        if status == "missing" and kind == "glider" and no_glider_here(source):
            continue
        rows.append({"id": source.get("id") or key, "status": status, "kind": kind,
                     "critical": kind in critical_kinds, "age_hours": age,
                     **({"station": source.get("station"), "fallback_for": source["fallback_for"]}
                        if source.get("fallback_for") else {})})
    return sorted(rows, key=lambda row: (not row["critical"], row["id"]))


def past_limit(row, limit_hours):
    """A critical source degraded past the limit (a status-ok backup counts), or with no data time."""
    degraded = row["status"] != "ok" or bool(row.get("fallback_for"))
    return degraded and row["critical"] and (row["age_hours"] is None or row["age_hours"] > limit_hours)


def required_kinds_of(config, critical_kinds=None):
    """The critical kinds a feed must carry at least one source of (its `required_kinds`), sorted.

    A critical kind that is not listed is not applicable to that feed: absent, it stays quiet. A feed
    that lists none (or a test config without the key) expects nothing. A malformed or non-critical
    entry raises ValueError, so a typo cannot silently turn the check off.
    """
    declared = config.get("required_kinds", []) if isinstance(config, dict) else []
    critical = set(HEALTH["critical_kinds"] if critical_kinds is None else critical_kinds)
    if not isinstance(declared, list) or not all(isinstance(kind, str) and kind in critical for kind in declared):
        raise ValueError("required_kinds must be a list of critical kinds")
    return sorted(set(declared))


def missing_kinds(feed, required_kinds):
    """Required kinds with no source at all in this feed: the group was never assembled.

    An unreadable feed (not an object) reports nothing here; its age check already fails it.
    """
    if not isinstance(feed, dict):
        return []
    present = {source.get("kind") for _, source in feed_sources(feed)}
    return sorted(kind for kind in required_kinds if kind not in present)


def failing_kinds(feed, limit_hours, critical_kinds=None, required_kinds=()):
    """Critical kinds that fail in this feed, sorted: every source degraded past limit_hours, or a
    required kind with no source in the feed at all (see missing_kinds).

    Spectral buoy sources (`buoy-<id>-spectrum`) are kind observation, so one buoy's
    spectrum reporting keeps the observation kind alive.
    """
    over, totals = {}, {}
    for row in degraded_sources(feed, critical_kinds):
        if past_limit(row, limit_hours):
            over[row["kind"]] = over.get(row["kind"], 0) + 1
    for _, source in feed_sources(feed):
        totals[source.get("kind")] = totals.get(source.get("kind"), 0) + 1
    degraded = {kind for kind, count in over.items() if count == totals.get(kind)}
    return sorted(degraded | set(missing_kinds(feed, required_kinds)))


def source_verdict(feed, limit_hours, label, critical_kinds=None, required_kinds=()):
    """Return (status bits, lines) for a feed's sources.

    DEGRADED when every source of a critical kind is degraded past limit_hours (or has no
    data time), or when a kind this feed requires has no source at all (missing, not merely
    degraded; healthy sibling kinds are named as still reporting); PARTIAL when some critical
    sources are past the limit while others of their kind are not; 0 otherwise. Every degraded
    source is listed either way. A critical kind the feed does not require is quiet when absent.
    """
    rows = degraded_sources(feed, critical_kinds)
    missing = missing_kinds(feed, required_kinds)
    if not rows and not missing:
        return 0, []
    failing = set(failing_kinds(feed, limit_hours, critical_kinds, required_kinds))
    lines, partial = [], 0
    dated = {}
    for row in rows:
        over = past_limit(row, limit_hours)
        partial += over and row["kind"] not in failing
        age = row["age_hours"]
        age_text = "no data time" if age is None else f"data {age:.1f} h old"
        role = f"critical, limit {limit_hours:g} h" if row["critical"] else "advisory"
        mark = "FAIL" if row["kind"] in failing else "over" if over else "warn"
        backup = f", backup {row['station']} for {row['fallback_for']} (degraded service)" if row.get("fallback_for") else ""
        source_id, kind, status = row["id"], row["kind"], row["status"]
        if (mark == "warn" and not row["critical"] and age is None and not row.get("fallback_for")
                and isinstance(source_id, str) and isinstance(status, str)):
            match = re.fullmatch(r"(.+)-([0-9]{4}-[0-9]{2}-[0-9]{2})", source_id)
            if match:
                prefix, date = match.groups()
                dated.setdefault((prefix, kind, status), []).append((len(lines), date))
        lines.append(f"- {mark} {source_id} ({kind}): {status}{backup}, {age_text} ({role})")
    # Use the original line positions so interleaved warnings and backups stay in order.
    for (prefix, kind, status), members in dated.items():
        if len(members) < 3:
            continue
        dates = sorted(date for _, date in members)
        lines[members[0][0]] = (f"- warn {prefix}-* ({kind}): {status}, no data time (advisory): "
                                f"{len(dates)} dated files, {dates[0]} to {dates[-1]}: {', '.join(dates)}")
        for index, _ in members[1:]:
            lines[index] = ""
    lines = [line for line in lines if line]
    if failing:
        out = sorted(failing - set(missing))
        parts = []
        if out:
            parts.append(f"every {', '.join(out)} source degraded past {limit_hours:g} h")
        if missing:
            alive = sorted(set(required_kinds) - failing)
            parts.append(f"required {', '.join(missing)} source group missing from the feed"
                         + (f" (partial coverage: {', '.join(alive)} still reporting)" if alive else ""))
        head = f"{label}: {'; '.join(parts)}."
        lines = [f"- FAIL ({kind}): MISSING, no {kind} source in the feed (required for this feed)" for kind in missing] + lines
    elif partial:
        head = (f"{label}: {partial} critical source(s) degraded past {limit_hours:g} h while others of "
                "the same kind are not (partial outage; reported, does not fail).")
    else:
        head = f"{label}: {len(rows)} degraded source(s), none critical past {limit_hours:g} h."
    return (DEGRADED if failing else PARTIAL if partial else 0), [head, *lines]


def fetch_json(url):
    request = Request(url, headers={"User-Agent": "SkipperCast-freshness-check/1.0", "Cache-Control": "no-cache"})
    with urlopen(request, timeout=30) as response:
        return json.load(response)


def fetched(url, fetch):
    try:
        return fetch(url), None
    except Exception as error:  # network, HTTP or JSON failure all mean "not confirmed fresh"
        return None, error


def check(url, now, max_age, label, fetch=fetch_json):
    feed, error = fetched(url, fetch)
    if error is not None:
        return False, f"{label} could not be fetched: {error}"
    return verdict(feed, now, max_age, label)


def run(public, github, now, max_age, fetch=fetch_json, branch="conditions"):
    """Check the public route (decisive) and the GitHub copy (reported). Return (ok, message)."""
    ok, public_message = check(public, now, max_age, f"Public {branch} feed ({public})", fetch)
    github_ok, github_message = check(github, now, max_age, f"GitHub {branch} branch", fetch)
    if not github_ok:
        github_message += " (secondary signal)"
    return ok, public_message + "\n" + github_message


def age_limit_hours(feed, config, override=None):
    """The feed's age limit: an explicit override, else its schedule.max_delay_hours, else the catalog default.

    A declared schedule is used only when it is a number above 0 and at most 8760 hours (a year, the same bound as
    the --max-age-hours flags). Anything else (zero, negative, nan, infinity, a typo like 1e9, a bool or a string)
    falls back to the catalog default, so a bad declaration can neither hide a stalled feed nor overflow timedelta.
    """
    if override is not None:
        return override
    schedule = feed.get("schedule") if isinstance(feed, dict) else None
    declared = schedule.get("max_delay_hours") if isinstance(schedule, dict) else None
    # Compared as-is, never float()ed: a huge int would overflow the conversion; nan fails both comparisons.
    if isinstance(declared, (int, float)) and not isinstance(declared, bool) and 0 < declared <= 8760:
        return declared
    return config["max_age_hours"]


def stale_event(feed_id, feed, error, now, limit_hours):
    """One staleness event for the alert: which feed, when it last published, how far past its limit it is.

    last_published is None when the feed is unreadable or unfetchable (nothing to quote); late_hours is then None too.
    """
    stamp = feed_time(feed) if isinstance(feed, dict) else None
    try:
        age = feed_age(feed, now).total_seconds() / 3600 if isinstance(feed, dict) else None
    except (ValueError, TypeError, AttributeError):
        age = None
    return {"feed": feed_id, "last_published": stamp if age is not None else None,
            "age_hours": None if age is None else round(max(0.0, age), 2), "limit_hours": limit_hours,
            "late_hours": None if age is None else round(max(0.0, age - limit_hours), 2),
            "reason": str(error) if error is not None else None}


def check_feed(name, public, github, now, fetch=fetch_json, max_age_hours=None, health=None, events=None):
    """One feed's age (public route decides) and source health. Return (status bits, message).

    When `events` is a list, a stale or unreadable feed appends one stale_event (per feed, never per record).
    """
    health = health or HEALTH
    config = health["feeds"][name]
    public_feed, public_error = fetched(public, fetch)
    github_feed, github_error = fetched(github, fetch)
    # Source health and the declared schedule are read from what users get; the branch copy
    # stands in only when the public route is unreadable.
    feed = public_feed if isinstance(public_feed, dict) else github_feed if isinstance(github_feed, dict) else None
    max_age = timedelta(hours=age_limit_hours(feed, config, max_age_hours))
    public_label, github_label = f"Public {name} feed ({public})", f"GitHub {name} branch"
    ok, public_line = (False, f"{public_label} could not be fetched: {public_error}") if public_error is not None \
        else verdict(public_feed, now, max_age, public_label)
    github_ok, github_line = (False, f"{github_label} could not be fetched: {github_error}") if github_error is not None \
        else verdict(github_feed, now, max_age, github_label)
    lines = [public_line, github_line + ("" if github_ok else " (secondary signal)")]
    if not ok and events is not None:
        events.append(stale_event(name, public_feed, public_error, now, max_age.total_seconds() / 3600))
    source_bits = 0
    if feed is not None:
        label = config["label"] + ("" if feed is public_feed else " (GitHub copy)")
        source_bits, source_lines = source_verdict(feed, config["critical_degraded_hours"], label, health["critical_kinds"],
                                                   required_kinds_of(config, health["critical_kinds"]))
        lines += source_lines
        reasons = (feed.get("health") or {}).get("degraded_reasons") if isinstance(feed.get("health"), dict) else None
        if isinstance(reasons, list) and reasons:
            # A section the feed itself marks not available: reported, never a stale or failing result.
            lines.append(f"{config['label']} is degraded by design: " + "; ".join(str(r) for r in reasons) + ".")
    return (0 if ok else STALE) | source_bits, "\n".join(lines)


def published_regions(health=None, root=ROOT):
    """[(region id, critical)] for each region's live feed, from the published region index.

    The default region is left out: the top-level conditions feed is its alias and is checked
    as such. A region is critical (its stale feed fails the run) when its status is active.
    """
    index = json.loads((Path(root) / (health or HEALTH)["regions"]["index"]).read_text())
    default = index.get("default_region")
    return [(row["id"], row.get("status") == "active") for row in index.get("regions", [])
            if isinstance(row, dict) and row.get("id") and row["id"] != default]


def check_region(region, critical, base, now, fetch=fetch_json, health=None, events=None):
    """One region's live feed: its age (public route decides) and its sources (GitHub copy when the route fails).

    A critical (active) region's stale feed appends one stale_event; a preview region's is only a partial outage.
    """
    health = health or HEALTH
    config = health["regions"]
    path = config["path"].format(region=region)
    label = f"{config['label']} {region}"
    feed, error = fetched(public_url(base, "/feeds/" + path), fetch)
    if error is None:
        ok, line = verdict(feed, now, timedelta(hours=age_limit_hours(feed, config)), f"Public {label}")
    else:
        ok, line = False, f"Public {label} could not be fetched: {error}"
        feed, _ = fetched(RAW + path, fetch)
        label += " (GitHub copy)"
    if not ok and critical and events is not None:
        events.append(stale_event("region:" + region, feed if error is None else None, error, now,
                                  age_limit_hours(feed, config) if isinstance(feed, dict) else config["max_age_hours"]))
    if not ok and not critical:
        line += " (not an active region; reported, does not fail)"
    bits, lines = 0 if ok else STALE if critical else PARTIAL, [line]
    if isinstance(feed, dict):
        source_bits, source_lines = source_verdict(feed, config["critical_degraded_hours"], label, health["critical_kinds"],
                                                   required_kinds_of(config, health["critical_kinds"]))
        # A preview region's whole-kind outage is reported like its stale feed: a partial outage.
        bits |= source_bits if critical else (PARTIAL if source_bits else 0)
        lines += source_lines
    return bits, "\n".join(lines)


def run_all(base, now, fetch=fetch_json, live_max_age_hours=None, data_max_age_hours=None, live_github=FEED,
            health=None, regions=None, events=None):
    """Check the live and daily feeds, then each region's live feed. Return (status bits, message)."""
    health = health or HEALTH
    status, messages = 0, []
    for name, max_age, github in (("conditions", live_max_age_hours, live_github), ("data", data_max_age_hours, None)):
        path = health["feeds"][name]["path"]
        bits, message = check_feed(name, public_url(base, "/feeds/" + path), github or RAW + path, now, fetch, max_age, health, events)
        status |= bits
        messages.append(message)
    region_lines = []
    rows = published_regions(health) if regions is None else regions
    with ThreadPoolExecutor(max_workers=8) as pool:  # about 15 regions; keep the run well inside its timeout
        for bits, message in pool.map(lambda row: check_region(row[0], row[1], base, now, fetch, health, events), rows):
            status |= bits
            region_lines.append(message)
    if region_lines:
        messages.append("\n".join(region_lines))
    return status, "\n\n".join(messages)


def check_forecasts(base, now, fetch=fetch_json, events=None):
    """The age of each served forecast run. Return (status bits, message).

    STALE when every model of a kind is past its limit or unreadable, PARTIAL when some are. Each one appends its own
    stale_event, whose last_published is the model run time.
    """
    lines, kinds = [], {}
    for model, spec in FORECASTS["models"].items():
        manifest, error = fetched(public_url(base, "/feeds/" + FORECASTS["path"].format(model=model)), fetch)
        run, limit = parse_time(manifest.get("cycle_iso")) if isinstance(manifest, dict) else None, spec["max_run_age_hours"]
        label = f"Forecast {model} ({spec['label']})"
        if error is None and run is None:
            error = "manifest has no run time"
        elif error is None and run - now > FUTURE_TOLERANCE:
            error = f"run {manifest['cycle_iso']} is in the future"
        age = None if error is not None else max(0.0, (now - run).total_seconds() / 3600)
        ok = age is not None and age <= limit
        kinds.setdefault(spec["kind"], []).append(ok)
        if age is None:
            lines.append(f"{label} is unreadable: {error}")
        else:
            lines.append(f"{label} is {'fresh' if ok else 'stale'}: run {manifest['cycle_iso']}, {age:.1f} h old (limit {limit:g} h).")
        if not ok and events is not None:
            events.append(stale_event("forecast:" + model, None if age is None else {"published_at": manifest["cycle_iso"]},
                                      error, now, limit))
    out = [kind for kind, results in kinds.items() if not any(results)]
    if out:
        lines.append(f"Forecast tiles: every {' and '.join(out)} model is late or unreadable.")
    bits = STALE if out else PARTIAL if not all(ok for results in kinds.values() for ok in results) else 0
    return bits, "\n".join(lines)


def check_intelligence(base, now, fetch=fetch_json, events=None):
    """The age of the intelligence layers. Return (status bits, message): PARTIAL when past the limit or unreadable.

    The live cycle publishes its readings first, so a failing intelligence step no longer shows as a late feed. The
    clock is the product's completed_at: the step rewrites its summary file even when it fails.
    """
    spec = FORECASTS["intelligence"]
    feed, error = fetched(public_url(base, "/feeds/" + spec["path"]), fetch)
    feed = {"completed_at": feed.get("completed_at")} if isinstance(feed, dict) else {}
    ok, message = verdict(feed, now, timedelta(hours=spec["max_age_hours"]), spec["label"])
    if error is not None:
        message = f"{spec['label']} could not be fetched: {error}"
    if not ok and events is not None:
        events.append(stale_event("intelligence", feed, error, now, spec["max_age_hours"]))
    return 0 if ok else PARTIAL, message


APP_FEED = "app forecast and tides"  # the one alert for every region; its issue is found by this name


def app_split_seas(point, wanted, clock):
    """Exact-hour seas that Trip restores while keeping the separate long-wave warning."""
    second = point.get("second") or {}
    seas = second.get("seas")
    if not isinstance(seas, dict):
        return set(), []
    ages = []
    for model, issued in (("NOAA", point.get("seaAt")), ("ECMWF", second.get("seaAt"))):
        if type(issued) is not int or not 0 < issued <= clock:
            return set(), []
        age = (clock - issued) / 3600
        if age > FORECASTS["app"]["max_run_age_hours"][model]:
            return set(), []
        ages.append(age)
    restored = set()
    for row in point.get("hours", []):
        t = row[0]
        if t not in wanted or row[4:6] != [None, None]:
            continue
        values = seas.get(str(t))
        if not isinstance(values, list) or len(values) != 6:
            continue
        if all(type(v) in (int, float) and lo <= v <= hi
               for v, (lo, hi) in zip(values, [(0, 125), (0, 60)] * 3)):
            noaa_height, noaa_period, ecmwf_height, ecmwf_period, height, period = values
            if height == max(noaa_height, ecmwf_height) and 0 < period == min(noaa_period, ecmwf_period):
                restored.add(t)
    return restored, ages if restored else []


def app_forecast(point, wanted, clock):
    """(hours among `wanted` that pair wind with seas at one forecast point, ages in hours of the runs behind them).

    The named backup runs or the main rows supply the regular readings. Trip can also read the seas deliberately
    hidden from older tabs. A run past the app's limit counts for nothing.
    """
    series = point.get("backup") or [
        {"key": key, "name": "NOAA", "issued": point.get(run), "values": [[row[0], row[column]] for row in point["hours"]]}
        for key, run, column in (("wind", "windAt", 1), ("seas", "seaAt", 4))]
    hours, ages = {"wind": set(), "seas": set()}, []
    for row in series:
        if row["issued"] is None:  # the app has no run of this model
            continue
        age = (clock - row["issued"]) / 3600
        used = {time for time, value in row["values"] if value is not None} & wanted
        if used and 0 <= age <= FORECASTS["app"]["max_run_age_hours"][row["name"].split()[0]]:
            hours[row["key"]] |= used
            ages.append(age)
    seas, split_ages = app_split_seas(point, (wanted & hours["wind"]) - hours["seas"], clock)
    hours["seas"] |= seas
    ages.extend(split_ages)
    return hours["wind"] & hours["seas"], ages


def app_gaps(region, pack, clock):
    """(what the app cannot show for this region, ages of the runs it shows). Raises when the pack is not a readable one."""
    spec, start = FORECASTS["app"], int(clock // 3600 * 3600)
    wanted = set(range(start, start + spec["hours_ahead"] * 3600, 3600))
    if pack["id"] != region or not pack["points"]:
        raise ValueError("no forecast point of this region")
    gaps, ages = [], []
    for name, point in pack["points"].items():
        hours, runs = app_forecast(point, wanted, clock)
        ages += runs if hours else []
        if not hours:
            instead = ("the coastal text" if pack.get("coastal") else
                       "an older saved forecast" if point.get("previous") or point.get("lastBackup") else "nothing")
            gaps.append(f"no current forecast at {name}, the app has {instead}")
        elif hours != wanted:
            gaps.append(f"{len(wanted - hours)} of the next {len(wanted)} h have no forecast at {name}")
    tides = pack.get("tides")
    current = tides and clock - tides["checked"] <= spec["max_tide_age_hours"] * 3600
    if not current or {kind for time, kind, _ in tides["turns"] if clock <= time <= clock + 86400} != {"H", "L"}:
        gaps.append("no tides")
    return gaps, ages


def check_app(base, now, fetch=fetch_json, events=None):
    """Whether the app has a forecast for the next days and tides in every region. Return (status bits, message).

    Fresh feeds do not prove it: on 2026-12-21 a failed tide read left 17 of 21 regions without tides, and no feed was
    late. This reads the packs the served edition gives its visitors. STALE when no region is complete, PARTIAL when some
    are not or the edition is unknown. All regions share one event, because one lost provider can hit every one of them.
    """
    spec, clock = FORECASTS["app"], now.timestamp()
    index = json.loads((ROOT / HEALTH["regions"]["index"]).read_text())
    regions = [row["id"] for row in index["regions"] if row["id"] not in spec["not_in_app"]]

    def read(region):
        url = public_url(base, f"{scope}data/{region}.json")
        pack, error = fetched(url, fetch)
        if error is not None:
            pack, error = fetched(url, fetch)  # once more: one lost request is not an outage
        if error is not None:
            return [f"could not be fetched: {error}"], []
        try:
            return app_gaps(region, pack, clock)
        except (AttributeError, IndexError, KeyError, TypeError, ValueError) as error:
            return [f"unreadable: {type(error).__name__} {error}"], []

    try:
        scope = fetch(f"{RAW}{fetch(public_url(base, '/deploy.json'))['commit']}/{spec['edition']}")["scope"]
    except Exception as error:  # network, HTTP, JSON or shape
        message = f"{spec['label']} could not be checked: the served edition is unknown ({error!r})."
        if events is not None:
            events.append({**stale_event(APP_FEED, None, None, now, None), "says": message, "known": False})
        return PARTIAL, message
    with ThreadPoolExecutor(max_workers=8) as pool:
        found = dict(zip(regions, pool.map(read, regions)))
    lines = [f"- {region}: {'; '.join(gaps)}" for region, (gaps, _) in found.items() if gaps]
    oldest = max((age for _, ages in found.values() for age in ages), default=None)
    message = "\n".join([f"{spec['label']} is {'incomplete' if lines else 'complete'}: {len(regions) - len(lines)} of {len(regions)} "
                         f"regions have wind and seas for the next {spec['hours_ahead']} h and tides, "
                         f"{'no current run' if oldest is None else f'oldest run {oldest:.1f} h old'} ({scope}).", *lines])
    if lines and events is not None:
        events.append({**stale_event(APP_FEED, None, None, now, None), "says": message, "known": True})
    return STALE if len(lines) == len(regions) else PARTIAL if lines else 0, message


def write_report(path, status, events=()):
    """The workflow's view of one run: what failed (stale, degraded), what was only reported (partial), and
    one stale_event per stale feed (read by scripts/feed_stale_alert.py)."""
    Path(path).write_text(json.dumps({"stale": bool(status & STALE), "degraded": bool(status & DEGRADED),
                                      "partial": bool(status & PARTIAL), "stale_feeds": list(events)}) + "\n")


def _hours(text):
    """An age-limit flag: a finite number of hours above 0 and at most a year (nan, inf, 0 or a typo like 1e9 is bad usage)."""
    hours = float(text)
    if not 0 < hours <= 8760:  # False for nan and -inf; inf is above 8760
        raise argparse.ArgumentTypeError("must be a number of hours above 0 and at most 8760")
    return hours


def main(argv=None, fetch=fetch_json, now=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--public-base", help=f"site serving /feeds/ (default: $FEEDS_PUBLIC_BASE or {DEFAULT_PUBLIC_BASE})")
    parser.add_argument("--url", "--github-url", dest="github_url", default=FEED, help="GitHub conditions branch copy (secondary)")
    parser.add_argument("--max-age-hours", type=_hours, help="live feed age limit (default: catalog/feed-health.json)")
    parser.add_argument("--data-max-age-hours", type=_hours,
                        help="daily data feed age limit (default: its schedule.max_delay_hours, else catalog/feed-health.json)")
    parser.add_argument("--live-only", action="store_true", help="check only the live feed's age (exit 1 when stale)")
    parser.add_argument("--report", type=Path, help="write {stale, degraded, partial} as JSON to this file")
    args = parser.parse_args(argv)
    now = now or datetime.now(timezone.utc)
    if args.live_only:
        hours = HEALTH["feeds"]["conditions"]["max_age_hours"] if args.max_age_hours is None else args.max_age_hours
        ok, message = run(public_url(args.public_base), args.github_url, now, timedelta(hours=hours), fetch)
        print(message)
        raise SystemExit(0 if ok else STALE)
    events = []
    status, message = run_all(args.public_base, now, fetch, live_max_age_hours=args.max_age_hours,
                              data_max_age_hours=args.data_max_age_hours, live_github=args.github_url, events=events)
    for extra in (check_forecasts, check_intelligence, check_app):
        extra_status, extra_message = extra(args.public_base, now, fetch, events=events)
        status |= extra_status
        message += "\n\n" + extra_message
    print(message)
    if args.report:
        write_report(args.report, status, sorted(events, key=lambda e: e["feed"]))
    raise SystemExit(status & FAILING)


if __name__ == "__main__":
    main()
