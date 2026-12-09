"""Small, strict parsers for published facts. Missing is never calm or zero."""

from datetime import date, datetime, timedelta, timezone
import hashlib
import html
from html.parser import HTMLParser
import math
import re
from urllib.parse import urljoin

SPECIES = ("lingcod", "rockfish", "halibut", "salmon", "albacore", "bluefin", "dungeness")
GROUND_IDS = {"pecho rock": "CHARTER-PECHO", "diablo": "CHARTER-DIABLO", "morro bay": "CHARTER-MORRO"}


def plain(value):
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", value))).strip()


def numeric(value):
    try:
        n = float(value)
        return n if math.isfinite(n) else None
    except (TypeError, ValueError):
        return None


def iso_time(value):
    stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        raise ValueError("Source timestamp lacks timezone")
    return stamp.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def species_id(label):
    patterns = [("lingcod", r"lingcod"), ("rockfish", r"rockfish|rockcod|bocaccio|bolina"),
                ("halibut", r"halibut"), ("salmon", r"salmon|chinook"),
                ("bluefin", r"bluefin"), ("albacore", r"albacore"), ("dungeness", r"dungeness")]
    return next((key for key, pattern in patterns if re.search(pattern, label, re.I)), None)


def charter_reports(body, day, url, *, ports):
    """Parse the publisher's sometimes unclosed <tr>s, not arbitrary page prose.

    `ports` maps the publisher's landing label (e.g. "Town, CA") to the port name
    recorded on each trip; rows from other landings are skipped. It comes from the
    landing-reports source binding (catalog/sources.json `report_ports`), in order:
    a row naming several configured landings takes the first.
    """
    if not ports:
        raise ValueError("Landing report parser needs configured ports")
    d = date.fromisoformat(day)
    if f"{d:%B} {d.day}, {d.year}" not in body or "Fish Counts" not in body:
        raise ValueError("Report page/date not recognized; cannot infer zero trips")
    reports, identities, duplicates = [], {}, set()
    for tr in re.split(r"<tr\b[^>]*>", body, flags=re.I):
        cells = re.findall(r"<td\b[^>]*>(.*?)</td>", tr.split("</tr>")[0], flags=re.S | re.I)
        port = next((name for label, name in ports.items() if label in cells[0]), None) if len(cells) >= 3 else None
        if port is None:
            continue
        boat = re.search(r"<b>(.*?)</b>", cells[0], re.S | re.I)
        link = re.search(r'href=["\']([^"\']+)["\']', cells[0])
        if not boat or not link:
            raise ValueError("Local trip missing boat identity")
        details, catch = plain(cells[1]), plain(cells[2])
        ground_match = re.search(r"<i>(.*?)</i>", cells[1], re.S | re.I)
        ground = plain(ground_match[1]) if ground_match else None
        anglers_match = re.search(r"\b(\d+) Anglers?\b", details, re.I)
        trip_type = plain(re.sub(r"<i>.*?</i>", "", cells[1], flags=re.S | re.I))
        trip_type = re.sub(r"^\d+ Anglers?\s*", "", trip_type, flags=re.I)
        catches = []
        for part in re.split(r",\s+(?=\d)", catch):
            count_match = re.match(r"([\d,]+)\s+(.+)", part)
            if not count_match:
                continue
            raw_label = count_match[2]
            released_annotation = re.search(r"\(\s*Released?\s*\)", raw_label, re.I)
            label = re.sub(r"\([^)]*\)", "", raw_label).strip()
            label, released_suffix = re.subn(r"\s+Released?$", "", label, flags=re.I)
            key = species_id(label)
            if not key:
                continue
            disposition = "released" if released_annotation or released_suffix else "reported"
            catches.append({"species": key, "label": label, "count": int(count_match[1].replace(",", "")),
                            "disposition": disposition})
        # A blank or changed count cell must not silently become a zero catch.
        if not re.search(r"\d|no fish|no catch", catch, re.I):
            raise ValueError("Unrecognized local catch cell")
        name = plain(boat[1])
        identity = f"{day}|{name}|{trip_type}|{ground}"
        duplicate = identity + "|" + catch
        if duplicate in duplicates:
            continue
        duplicates.add(duplicate)
        identities[identity] = identities.get(identity, 0) + 1
        ident = hashlib.sha256(f"{identity}|{identities[identity]}".encode()).hexdigest()[:16]
        reports.append({"id": ident, "date": day, "boat": name,
                        "port": port,
                        "trip_type": trip_type, "anglers": int(anglers_match[1]) if anglers_match else None,
                        "ground": ground, "ground_id": GROUND_IDS.get((ground or "").lower()),
                        "catches": catches, "species": sorted({c["species"] for c in catches if c["count"] > 0}),
                        "source_url": url, "boat_source_url": urljoin(url, link[1]),
                        "fishing_hours": None, "coordinates": None, "depth_ft": None})
    return {"date": day, "reports": reports, "sample_date": day,
            "sample_time_precision": "calendar date only; trip times not published"}


def ndbc(body, station, spectral=False):
    lines = body.strip().splitlines()
    if len(lines) < 3 or not lines[0].startswith("#YY"):
        raise ValueError("NDBC table header missing")
    keys, units = lines[0].lstrip("#").split(), lines[1].lstrip("#").split()
    if keys[:5] != ["YY", "MM", "DD", "hh", "mm"] or units[:5] != ["yr", "mo", "dy", "hr", "mn"]:
        raise ValueError("NDBC timestamp fields or units changed")
    if len(keys) != len(set(keys)):  # a repeated column would silently overwrite its earlier observation
        raise ValueError("Duplicate NDBC column names")
    required = {"WVHT", "SwH", "SwP", "WWH", "WWP"} if spectral else {"WVHT", "DPD", "WTMP", "WSPD"}
    if not required.issubset(keys):
        raise ValueError("NDBC columns changed")
    unit_map = dict(zip(keys, units))
    expected = {"WVHT": "m", "SwH": "m", "SwP": "sec", "WWH": "m", "WWP": "sec"} if spectral else {
        "WVHT": "m", "WSPD": "m/s", "DPD": "sec", "WTMP": "degC", "ATMP": "degC", "APD": "sec", "GST": "m/s"}
    for key in keys:  # header order, so the first offending column is named
        if key in expected and unit_map.get(key) != expected[key]:
            raise ValueError(f"Unexpected NDBC units: {key} {unit_map.get(key)!r}")
    rows = []
    missing = {"MM", "999", "999.0", "9999", "9999.0"}
    for line in lines[2:]:
        values = line.split()
        if len(values) != len(keys):
            raise ValueError("Malformed NDBC row")
        t = datetime(*map(int, values[:5]), tzinfo=timezone.utc).isoformat().replace("+00:00", "Z")
        row = {"time": t}
        for k, v in zip(keys[5:], values[5:]):
            row[k] = None if v in missing else v if k in ("SwD", "WWD", "STEEPNESS") else numeric(v)
            if k in ("WVHT", "DPD", "APD", "SwH", "SwP", "WWH", "WWP", "WTMP", "ATMP", "DEWP", "WSPD", "GST") and row[k] == 99:
                row[k] = None
        rows.append(row)
        if len(rows) == 144:
            break
    if not rows:
        raise ValueError("NDBC returned no observations")
    return {"station": station, "sample_at": max(r["time"] for r in rows), "units": unit_map, "observations": rows}


def tides(data, station, note):
    if not isinstance(station, str) or not station.isdigit() or len(station) != 7:
        raise ValueError("NOAA tide station identity missing")
    if not isinstance(note, str) or not note.strip():
        raise ValueError("Regional tide limitation note missing")
    if data.get("error") or not isinstance(data.get("predictions"), list) or not data["predictions"]:
        raise ValueError("NOAA tide predictions unavailable")
    rows = [{"time": iso_time(p["t"].replace(" ", "T") + "Z"), "height_ft": numeric(p["v"]),
             "type": p.get("type")} for p in data["predictions"]]
    if any(r["height_ft"] is None for r in rows):
        raise ValueError("Invalid tide height")
    instants = [datetime.fromisoformat(r["time"].replace("Z", "+00:00")) for r in rows]
    if any(later <= earlier for earlier, later in zip(instants, instants[1:])):
        raise ValueError("NOAA tide predictions must be strictly increasing")
    return {"station": station, "datum": "MLLW", "units": "ft", "timezone": "UTC",
            "coverage_start": rows[0]["time"], "coverage_end": rows[-1]["time"], "predictions": rows,
            "note": note}


def water_level(data, station):
    """NOAA CO-OPS observed water level (preliminary 6-minute), kept hourly. A blank reading stays out, never 0."""
    if not isinstance(station, str) or not station.isdigit() or len(station) != 7:
        raise ValueError("NOAA water-level station identity missing")
    if data.get("error") or not isinstance(data.get("data"), list) or not data["data"]:
        raise ValueError("NOAA observed water level unavailable")
    if str((data.get("metadata") or {}).get("id")) != station:
        raise ValueError("NOAA water-level station mismatch")
    rows, blank = [], 0
    for p in data["data"]:
        height = numeric(p.get("v"))
        if height is None:
            blank += 1
            continue
        rows.append({"time": iso_time(p["t"].replace(" ", "T") + "Z"), "height_ft": height, "quality": p.get("q")})
    if not rows:
        raise ValueError("NOAA observed water level has no readings")
    hourly = [r for r in rows if r["time"][14:16] == "00"]
    if rows[-1] not in hourly:
        hourly.append(rows[-1])
    return {"station": station, "datum": "MLLW", "units": "ft", "timezone": "UTC", "sample_at": rows[-1]["time"],
            "latest_ft": rows[-1]["height_ft"], "blank_readings": blank, "observations": hourly,
            "note": "Observed water level at the region's tide station (preliminary). Not a current or bar-condition reading."}


def alerts(data):
    if data.get("type") != "FeatureCollection" or not isinstance(data.get("features"), list):
        raise ValueError("NWS alert response not recognized")
    rows = []
    for f in data["features"]:
        p = f["properties"]
        rows.append({k: p.get(k) for k in ("id", "event", "headline", "severity", "sent", "effective", "onset", "expires", "ends")})
    return {"issued_at": data.get("updated"), "alerts": rows,
            "note": "Daily audit only. The app checks active advisories again with live weather."}


def erddap_metadata(data):
    rows = data["table"]["rows"]
    attrs, dimensions, variables = {}, {}, {}
    for kind, variable, attribute, dtype, value in rows:
        if kind == "attribute":
            attrs.setdefault(variable, {})[attribute] = value
        elif kind == "dimension":
            dimensions[variable] = value
        elif kind == "variable":
            variables[variable] = [d.strip() for d in value.split(",")]
    if not {"time", "latitude", "longitude"}.issubset(dimensions):
        raise ValueError("ERDDAP dimensions changed")
    return {"attrs": attrs, "dimensions": dimensions, "variables": variables}


def erddap_query(meta, variables, bounds, stride):
    """Coordinate requests follow the source axis orientation, including descending latitude."""
    g = meta["attrs"]["NC_GLOBAL"]
    when = iso_time(g["time_coverage_end"])
    parts = []
    for variable in variables:
        dims = meta["variables"][variable]
        slices = []
        for dim in dims:
            if dim == "time":
                slices.append(f"[({when})]")
            elif dim in ("latitude", "longitude"):
                lo, hi = bounds[dim]
                if "averageSpacing=-" in meta["dimensions"][dim]:
                    lo, hi = hi, lo
                slices.append(f"[({lo}):{stride}:({hi})]")
            elif dim == "altitude":
                slices.append("[0]")
            else:
                raise ValueError("Unsupported ERDDAP dimension")
        parts.append(variable + "".join(slices))
    return ",".join(parts)


def erddap_grid(data, meta, variables, kind):
    table = data["table"]
    keys, units = table["columnNames"], table["columnUnits"]
    if len(set(keys)) != len(keys):
        raise ValueError("Duplicate ERDDAP column names")
    unit_map = dict(zip(keys, units))
    required = {"time", "latitude", "longitude", *variables}
    if not required.issubset(keys) or unit_map.get("time") != "UTC":
        raise ValueError("ERDDAP grid columns/time units changed")
    expected = {"analysed_sst": "degree_C", "analysis_error": "degree_C", "chlorophyll": "mg m-3",
                "water_u": "m s-1", "water_v": "m s-1"}
    for v in variables:
        if v in expected and unit_map[v] != expected[v]:
            raise ValueError(f"Unexpected {v} units")
    samples, valid = [], 0
    for raw in table["rows"]:
        row = dict(zip(keys, raw))
        for v in variables:
            value = numeric(row[v])
            attrs = meta["attrs"].get(v, {})
            fill = numeric(attrs.get("_FillValue"))
            low, high = numeric(attrs.get("valid_min")), numeric(attrs.get("valid_max"))
            if value is not None and (value == fill or (low is not None and value < low) or (high is not None and value > high)):
                value = None
            row[v] = round(value, 5) if value is not None else None
        if kind == "sst" and (row.get("mask") is None or int(row["mask"]) & 1 == 0 or int(row["mask"]) & 2):
            row["analysed_sst"] = None
        if kind == "currents" and (row.get("number_of_sites") is None or row["number_of_sites"] < 2):
            row["water_u"] = row["water_v"] = None
        row["time"] = iso_time(row["time"])
        row["latitude"], row["longitude"] = round(float(row["latitude"]), 5), round(float(row["longitude"]), 5)
        primary = ["water_u", "water_v"] if kind == "currents" else [variables[0]]
        valid += all(row[v] is not None for v in primary)
        samples.append(row)
    if not samples:
        raise ValueError("Empty ERDDAP grid")
    times = {s["time"] for s in samples}
    if len(times) != 1:
        raise ValueError("Expected one dated grid; no composite invented")
    g = meta["attrs"]["NC_GLOBAL"]
    return {"sample_at": times.pop(), "metadata_created_at": g.get("date_created"),
            "units": unit_map, "valid_cells": valid, "total_cells": len(samples), "samples": samples,
            "title": g.get("title"), "license": g.get("license"), "kind": kind,
            "native_resolution_degrees": [g.get("geospatial_lat_resolution"), g.get("geospatial_lon_resolution")]}


def local_day_bounds(day, zone):
    """The UTC instants of a local day's midnight and the next local midnight in `zone` (23 h or 25 h on DST days)."""
    start = datetime(day.year, day.month, day.day, tzinfo=zone)
    nxt = day + timedelta(days=1)
    return start.astimezone(timezone.utc), datetime(nxt.year, nxt.month, nxt.day, tzinfo=zone).astimezone(timezone.utc)


def astronomy(replies, day, zone):
    """USNO one-day sun and moon data (registry D0107) for one local day in `zone`, event times in UTC.

    `replies` maps each UTC date the local day touches to USNO's reply for it read in UTC (tz=0). The events kept are
    those between the day's local midnight and the next local midnight in the zone, so a DST day's 23 or 25 hours are
    exact; coverage_start/coverage_end say which instants the events cover. An event the day lacks (no moonset, say) is
    simply absent. Phase and illumination are USNO's for the UTC date holding local noon. A missing or unreadable
    illumination stays None, never 0.
    """
    start, end = local_day_bounds(day, zone)
    need = sorted({start.date(), (end - timedelta(microseconds=1)).date()})
    if sorted(replies) != need:
        raise ValueError("USNO replies do not cover the local day")
    z = lambda t: t.isoformat().replace("+00:00", "Z")
    moon, sun, props_by_day = [], [], {}
    for utc_day in need:
        props = ((replies[utc_day] or {}).get("properties") or {}).get("data")
        if not isinstance(props, dict):
            raise ValueError("USNO one-day response not recognized")
        if (props.get("year"), props.get("month"), props.get("day")) != (utc_day.year, utc_day.month, utc_day.day):
            raise ValueError("USNO date mismatch")
        if numeric(props.get("tz")) != 0:
            raise ValueError("USNO time zone mismatch")
        props_by_day[utc_day] = props
        midnight = datetime(utc_day.year, utc_day.month, utc_day.day, tzinfo=timezone.utc)
        for key, out in (("moondata", moon), ("sundata", sun)):
            rows = props.get(key)
            for row in rows if isinstance(rows, list) else []:
                match = re.fullmatch(r"(\d{2}):(\d{2})", str(row.get("time", "")).strip()) if isinstance(row, dict) else None
                if match and isinstance(row.get("phen"), str):
                    at = midnight + timedelta(hours=int(match[1]), minutes=int(match[2]))
                    if start <= at < end:
                        out.append((at, row["phen"]))
    moon, sun = ([{"event": e, "time": z(t)} for t, e in sorted(x)] for x in (moon, sun))
    if not moon and not sun:
        raise ValueError("USNO one-day response has no sun or moon events")
    noon_day = datetime(day.year, day.month, day.day, 12, tzinfo=zone).astimezone(timezone.utc).date()
    props = props_by_day.get(noon_day, props_by_day[need[0]])
    illum = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*%\s*", str(props.get("fracillum", "")))
    closest = props.get("closestphase")
    closest = closest if isinstance(closest, dict) else {}
    closest_at = None
    try:
        hour, minute = (int(x) for x in str(closest.get("time")).split(":"))
        closest_at = z(datetime(int(closest["year"]), int(closest["month"]), int(closest["day"]), hour, minute, tzinfo=timezone.utc))
    except (KeyError, TypeError, ValueError):
        pass
    return {"date": day.isoformat(), "timezone": str(zone), "sample_at": z(start), "coverage_start": z(start), "coverage_end": z(end),
            "phase": props.get("curphase") if isinstance(props.get("curphase"), str) else None,
            "illumination_pct": float(illum[1]) if illum else None, "units": {"illumination_pct": "%"},
            "closest_phase": {"phase": closest.get("phase"), "time": closest_at} if closest_at and isinstance(closest.get("phase"), str) else None,
            "moon": moon, "sun": sun, "license": "USNO public data (US Government work, no copyright in the US); attribute USNO",
            "note": "Sun and moon times at the region's harbor. Moon and light are untested fishing factors, not a bite signal."}


def page_watch(body, keywords):
    """Detect a reviewed page changing, without pretending to interpret law."""
    text = watch_content_v4(body)
    if not all(re.search(word, text, re.I) for word in keywords):
        raise ValueError("Expected source content absent; possible error/challenge page")
    return {"content_sha256": hashlib.sha256(text.encode()).hexdigest(), "interpretation": "manual review required",
            "normalization": "text-and-links-v4", "permission_to_fish": None}


def watch_content_v4(body):
    """The page's own content and the documents it links to, without the site's furniture.

    v3 hashed every href on the page and all visible text. On 2026-11-12 that made 18 of 28
    California sources read "changed" for a stylesheet version number, a renamed footer link
    and a calendar widget. v4 keeps what a reviewer reads: when the page has exactly one
    <main>, only its text and the links inside it; and only <a> links, never <link> tags.
    A page with no <main>, or more than one, is watched whole, so nothing is skipped by guesswork.
    """
    body = re.sub(r"<!--.*?(?:-->|$)", "", body, flags=re.S)
    cleaned = re.sub(r"<(script|style)\b[^>]*>.*?</\1>", "", body, flags=re.S | re.I)
    mains = re.findall(r"<main\b[^>]*>(.*?)</main>", cleaned, flags=re.S | re.I)
    scope = mains[0] if len(mains) == 1 else cleaned
    collector = _AnchorHrefs()
    collector.feed(scope)
    links = sorted({value for value in collector.hrefs
                    if value and not value.startswith(('#', 'javascript:', 'mailto:', 'tel:'))})
    return plain(scope) + '\nDOCUMENT LINKS\n' + '\n'.join(links)


class _AnchorHrefs(HTMLParser):
    """Collect the real href attribute of each <a> start tag (never data-href or attribute text)."""

    def __init__(self):
        super().__init__()
        self.hrefs = []

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            self.hrefs.extend(value for name, value in attrs if name == "href" and value is not None)


def watch_content(body):
    """text-and-links-v3, kept to verify review records made before v4.

    Track document links too: a replacement PDF can keep the same link label."""
    body = re.sub(r"<!--.*?(?:-->|$)", "", body, flags=re.S)
    cleaned = re.sub(r"<(script|style)\b[^>]*>.*?</\1>", "", body, flags=re.S | re.I)
    links = sorted({html.unescape(value) for _, value in re.findall(r'''\bhref\s*=\s*(["'])(.*?)\1''', cleaned, re.I | re.S)
                    if value and not value.startswith(('#', 'javascript:', 'mailto:', 'tel:'))})
    return plain(cleaned) + '\nDOCUMENT LINKS\n' + '\n'.join(links)
