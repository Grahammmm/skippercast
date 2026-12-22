"""Small, strict parsers for published facts. Missing is never calm or zero."""

import csv
from datetime import date, datetime, timedelta, timezone
import hashlib
import html
from html.parser import HTMLParser
import math
import re
from urllib.parse import urljoin

from skippercast.util.units import KT_PER_MS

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
                "water_u": "m s-1", "water_v": "m s-1", "sla": "m", "sea_surface_temperature": "degree_C",
                "potential_habitat_probability": "1", "chlor_a_diff": "mg m^-3"}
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
        if "quality_level" in variables and row["quality_level"] != 5:  # GHRSST quality: only 5 (best) is kept
            for v in variables:
                if v != "quality_level":
                    row[v] = None
        if kind in ("sst", "mur-sst") and (row.get("mask") is None or int(row["mask"]) & 1 == 0 or int(row["mask"]) & 2):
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


# NWS Coastal Waters Forecast (registry D0086): the per-zone text product on tgftp.nws.noaa.gov.
CWF_TZ = {"PST": -8, "PDT": -7}
CWF_WEEKDAYS = {name: i for i, names in enumerate((("MON", "MONDAY"), ("TUE", "TUESDAY"), ("WED", "WEDNESDAY"),
                ("THU", "THURSDAY"), ("FRI", "FRIDAY"), ("SAT", "SATURDAY"), ("SUN", "SUNDAY"))) for name in names}
CWF_MONTHS = {m: i + 1 for i, m in enumerate("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split())}


def _ugc(header):
    """A UGC line ("PZZ670-673-091130-", "PZZ650>655-...") as its zone codes and its DDHHMM expiry."""
    tokens = [t for t in header.split("-") if t]
    if len(tokens) < 2 or not re.fullmatch(r"\d{6}", tokens[-1]):
        raise ValueError("NWS UGC line not recognized")
    zones, prefix = set(), None
    for token in tokens[:-1]:
        m = re.fullmatch(r"([A-Z]{2}Z)?(\d{3})(?:>(\d{3}))?", token)
        if not m or not (m[1] or prefix):
            raise ValueError("NWS UGC line not recognized")
        prefix = m[1] or prefix
        zones.update(f"{prefix}{n:03d}" for n in range(int(m[2]), int(m[3] or m[2]) + 1))
    return zones, tokens[-1]


def _cwf_range(text, unit):
    """The lowest and highest number given in `unit` ("10 to 20 kt", "1 foot"); None when none is given.

    A one-sided amount keeps its open side None: "less than 10 kt", "3 ft or less" and "up to 5 ft" give no minimum,
    "8 ft or more" / "or greater" no maximum; across several amounts in one period an open side anywhere stays open.
    """
    found = re.findall(rf"(less than |up to )?(\d+)(?: to (\d+))? {unit}( or (?:less|more|greater))?", text)
    if not found:
        return None, None
    lows = [int(a) for below, a, b, after in found if not below and after != " or less"]
    highs = [int(b or a) for below, a, b, after in found if after not in (" or more", " or greater")]
    return (min(lows) if len(lows) == len(found) else None), (max(highs) if len(highs) == len(found) else None)


def coastal_forecast(text, zone, tz):
    """One zone's segment of an NWS Coastal Waters Forecast (registry D0086), times in UTC.

    issued_at is the segment's issuance line (checked against the WMO header), expires_at its UGC expiry. Each period
    (".TONIGHT...", ".WED NIGHT...") is dated in the region's zone `tz`: a day period runs to 18:00 local, a night period
    from 18:00 to 06:00, one after another from the issuance; a weekday name that does not match its date fails. Wind,
    gust and seas numbers are read from the text; a number the text does not give stays None, never 0.
    """
    lines = [line.rstrip() for line in text.replace("\r", "").split("\n")]
    # An updated (AAA), corrected (CCA) or late (RRA) bulletin carries a suffix after its time. Offices update when
    # conditions change, so refusing the suffix dropped the newest text just when a warning was issued.
    header = r"FZUS\d\d (K[A-Z]{3}) (\d{2})(\d{2})(\d{2})(?: (?:AA|CC|RR)[A-Z])?"
    wmo = next((m for m in (re.fullmatch(header, l) for l in lines[:5]) if m), None)
    if not wmo or not any(l.startswith("CWF") for l in lines[:6]):
        raise ValueError("NWS coastal waters forecast not recognized")
    start, expiry = None, ""
    for i, line in enumerate(lines):
        if re.match(r"[A-Z]{2}Z\d{3}[->]", line):
            header, j = line, i
            while not re.search(r"\d{6}-$", header) and j + 1 < len(lines):
                j += 1
                header += lines[j]
            zones, expiry = _ugc(header)
            if zone in zones:
                start = j + 1
                break
    if start is None:
        raise ValueError(f"NWS coastal waters forecast has no {zone} segment")
    end = next((k for k in range(start, len(lines)) if lines[k].strip() == "$$"), len(lines))
    body = lines[start:end]
    issued_at, name_lines, k = None, [], 0
    for k, line in enumerate(body):
        m = re.fullmatch(r"(\d{1,2})(\d{2}) (AM|PM) ([A-Z]{3}) [A-Z][a-z]{2} ([A-Z][a-z]{2}) (\d{1,2}) (\d{4})", line.strip())
        if m:
            if m[4] not in CWF_TZ or m[5] not in CWF_MONTHS or not 1 <= int(m[1]) <= 12:
                raise ValueError("NWS issuance time not recognized")
            local = datetime(int(m[7]), CWF_MONTHS[m[5]], int(m[6]), int(m[1]) % 12 + (12 if m[3] == "PM" else 0), int(m[2]),
                             tzinfo=timezone(timedelta(hours=CWF_TZ[m[4]])))
            issued_at = local.astimezone(timezone.utc)
            break
        if line.strip():
            name_lines.append(line.strip())
    if issued_at is None:
        raise ValueError("NWS coastal waters forecast has no issuance time")
    # The header names only a day of the month. Near 00Z it can be the day before or after the issuance line's, in another
    # month at a month's end: 3:59 PM PST Dec 31 under a header of 010001.
    near = (issued_at + timedelta(days=d) for d in (-1, 0, 1))
    sent = next((day.replace(hour=int(wmo[3]), minute=int(wmo[4])) for day in near if day.day == int(wmo[2])), None)
    if sent is None or abs((sent - issued_at).total_seconds()) > 2 * 3600:
        raise ValueError("NWS issuance time does not match the WMO header")
    expires_at = None
    for month_step in (0, 1):
        y, mo = divmod(issued_at.month - 1 + month_step, 12)
        try:
            candidate = datetime(issued_at.year + y, mo + 1, int(expiry[:2]), int(expiry[2:4]), int(expiry[4:]), tzinfo=timezone.utc)
        except ValueError:
            continue
        if issued_at <= candidate <= issued_at + timedelta(days=7):
            expires_at = candidate
            break
    if expires_at is None:
        raise ValueError("NWS UGC expiry not recognized")
    rest = body[k + 1:]
    first = next((n for n, line in enumerate(rest) if re.match(r"\.[A-Z][A-Z ]*\.\.\.", line)), len(rest))
    headlines = [" ".join(h.split()) for h in re.findall(r"\.\.\.(.+?)\.\.\.", " ".join(rest[:first]))]
    periods, cursor = [], issued_at.astimezone(tz)
    for line in rest[first:]:
        m = re.match(r"\.([A-Z][A-Z ]*)\.\.\.(.*)", line)
        if m:
            periods.append([m[1].strip(), m[2].strip()])
        elif periods and line.strip():
            periods[-1][1] += " " + line.strip()
    if not periods:
        raise ValueError("NWS coastal waters forecast has no periods")
    z = lambda t: t.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    at = lambda d, hour: datetime(d.year, d.month, d.day, hour, tzinfo=tz)
    out = []
    for name, words in periods:
        if "NIGHT" in name or "EVENING" in name:
            begin = at(cursor, 18) if 6 <= cursor.hour < 18 else cursor
            finish = at(begin.date() + timedelta(days=1 if begin.hour >= 6 else 0), 6)
        else:
            begin = at(cursor, 6) if cursor.hour < 6 else at(cursor.date() + timedelta(days=1), 6) if cursor.hour >= 18 else cursor
            finish = at(begin, 18)
        day = name.split()[0]
        if day in CWF_WEEKDAYS and begin.weekday() != CWF_WEEKDAYS[day]:
            raise ValueError(f"NWS period {name} does not fall on its day")
        words = " ".join(words.split())
        wind_lo, wind_hi = _cwf_range(re.sub(r"[Gg]usts?(?: up)? to \d+ kt", "", words), "kt")
        gusts = [int(g) for g in re.findall(r"[Gg]usts?(?: up)? to (\d+) kt", words)]
        seas = re.search(r"\bSeas\b(.*?)(?<!\.)\.(?:\s|$)", words)
        seas_lo, seas_hi = _cwf_range(seas[1], "(?:ft|foot|feet)") if seas else (None, None)
        out.append({"name": name, "start": z(begin), "end": z(finish), "text": words, "wind_kt_min": wind_lo, "wind_kt_max": wind_hi,
                    "gust_kt": max(gusts) if gusts else None, "seas_ft_min": seas_lo, "seas_ft_max": seas_hi})
        cursor = finish
    return {"zone": zone, "zone_name": " ".join(" ".join(name_lines).split()).rstrip("-").strip() or None, "office": wmo[1],
            "issued_at": z(issued_at), "sample_at": z(issued_at), "expires_at": z(expires_at), "coverage_end": out[-1]["end"],
            "headlines": headlines, "periods": out,
            "units": {"wind_kt": "kt", "gust_kt": "kt", "seas_ft": "ft"},
            "license": "NWS public data (US Government work, no copyright in the US); attribute NOAA National Weather Service",
            "note": "Official NWS zone forecast text, read once a day; NWS issues a new one about every 6 hours."}


# CDIP real-time wave buoys (registry D0075), read from CDIP's network file of the last three days (30-minute records).
CDIP_WINDOW = 12  # the newest 12 records, 6 h
CDIP_WAVE = {"waveHs": "meter", "waveTp": "second", "waveDp": "degreeT", "waveTa": "second"}
CDIP_FLAGS = "good not_evaluated questionable bad missing"
CDIP_FLAG_VALUES = (1, 2, 3, 4, 9)  # paired with CDIP_FLAGS: 1 is good


def dap_dims(dds):
    """Dimension sizes from a DAP2 `.dds` reply, e.g. {"waveTime": 144, "stationCount": 99}."""
    dims = {}
    for name, size in re.findall(r"\[(\w+) = (\d+)\]", dds):
        if dims.setdefault(name, int(size)) != int(size):
            raise ValueError(f"DAP dimension {name} has two sizes")
    return dims


def cdip_query(dds, window=CDIP_WINDOW):
    """The ASCII constraint for the newest `window` wave records of every station in the network file."""
    dims = dap_dims(dds)
    times, stations = dims.get("waveTime"), dims.get("stationCount")
    if not times or not stations:
        raise ValueError("CDIP network file dimensions missing")
    t = f"[{max(0, times - window)}:1:{times - 1}]"
    grid = t + f"[0:1:{stations - 1}]"
    return ",".join(["metaSiteLabel", "metaStationName", "metaWMOid", "waveTime" + t, "waveTimeOffset" + grid,
                     "waveFlagPrimary" + grid] + [v + grid for v in CDIP_WAVE])


def dap_ascii(text):
    """A DAP2 ASCII reply -> {name: rows}; a 1-D array is one row, a 2-D array one row per first index. Quoted values
    keep their commas. A row out of order or a length that differs from the declared shape raises."""
    parts = re.split(r"\n-{10,}\s*\n", text)
    if len(parts) != 2 or not parts[1].strip():
        raise ValueError("Invalid DAP ASCII response")
    out = {}
    for group in re.split(r"\n\s*\n", parts[1].strip()):
        lines = group.splitlines()
        head = re.fullmatch(r"(\w+)((?:\[\d+\])+)", lines[0].strip())
        if not head or head[1] in out:
            raise ValueError("Unexpected or duplicate DAP variable")
        shape = [int(n) for n in re.findall(r"\d+", head[2])]
        if len(shape) > 2:
            raise ValueError(f"DAP variable {head[1]} has more than two dimensions")
        rows = []
        for i, line in enumerate(lines[1:]):
            cells = [c.strip() for c in next(csv.reader([line], skipinitialspace=True))]
            if len(shape) == 2:
                if not cells or cells[0] != f"[{i}]":
                    raise ValueError(f"Misaligned DAP row in {head[1]}")
                cells = cells[1:]
            rows.append(cells)
        if len(rows) != (shape[0] if len(shape) == 2 else 1) or any(len(r) != shape[-1] for r in rows):
            raise ValueError(f"Incomplete DAP array: {head[1]}")
        out[head[1]] = rows
    return out


def _das_attr(das, variable, attr):
    block = re.search(r"\n\s+" + variable + r" \{([\s\S]*?)\n\s+\}", das)
    value = re.search(r'\bString ' + attr + r' "([^"]*)";', block[1]) if block else None
    return value[1] if value else None


def _das_flag_values(das, variable):
    """One integral `flag_values` vector of a DAS variable; a missing, repeated or malformed declaration is None."""
    block = re.search(r"\n\s+" + variable + r" \{([\s\S]*?)\n\s+\}", das)
    found = re.findall(r"[^;\n]*\bflag_values\b[^;]*;?", block[1]) if block else []
    match = len(found) == 1 and re.fullmatch(r"\s*(?:Byte|Int16|Int32)\s+flag_values\s+"
                                             r"([+-]?\d+(?:\s*,\s*[+-]?\d+)*)\s*;\s*", found[0])
    return tuple(int(n) for n in match[1].split(",")) if match else None


def cdip_buoys(das, text, sites):
    """The newest good wave records of the named CDIP stations (site labels such as "076p1") over the last 6 h.

    Only records whose primary QC flag is 1 (good) are kept; a fill or out-of-range value in a good record stays None,
    never 0, and a record without a wave height is left out. A station absent from the network file, or with no good
    record in the window, is listed in `missing_sites`. Units, the time origin and the flag values and meanings are
    checked against the file's metadata, so a contract change fails instead of being misread.
    """
    for name, unit in CDIP_WAVE.items():
        if _das_attr(das, name, "units") != unit:
            raise ValueError(f"CDIP units changed: {name}")
    if _das_attr(das, "waveDp", "standard_name") != "sea_surface_wave_from_direction":
        raise ValueError("CDIP direction convention changed")
    if _das_attr(das, "waveTime", "units") != "seconds since 1970-01-01 00:00:00 UTC":
        raise ValueError("CDIP time origin changed")
    if (_das_attr(das, "waveFlagPrimary", "flag_meanings") != CDIP_FLAGS
            or _das_flag_values(das, "waveFlagPrimary") != CDIP_FLAG_VALUES):
        raise ValueError("CDIP quality flag contract changed")
    d = dap_ascii(text)
    labels = d.get("metaSiteLabel", [[]])[0]
    times = [numeric(t) for t in d.get("waveTime", [[]])[0]]
    if not labels or not times or any(t is None for t in times):
        raise ValueError("CDIP network file has no stations or times")
    for key in ("metaStationName", "metaWMOid", "waveTimeOffset", "waveFlagPrimary", *CDIP_WAVE):
        rows = d.get(key)
        if not rows or len(rows[-1]) != len(labels) or (key not in ("metaStationName", "metaWMOid") and len(rows) != len(times)):
            raise ValueError(f"CDIP array missing or misshaped: {key}")
    limits = {"waveHs": (0, 20), "waveTp": (0, 40), "waveDp": (0, 360), "waveTa": (0, 40)}
    stations, missing = [], []
    for site in sites:
        if site not in labels:
            missing.append(site)
            continue
        j = labels.index(site)
        rows = []
        for i, base in enumerate(times):
            offset, flag = numeric(d["waveTimeOffset"][i][j]), numeric(d["waveFlagPrimary"][i][j])
            if flag != 1 or offset is None or offset == -99999:
                continue
            values = {}
            for name, (low, high) in limits.items():
                v = numeric(d[name][i][j])
                values[name] = round(v, 2) if v is not None and low <= v <= high else None
            if values["waveHs"] is None:
                continue
            at = datetime.fromtimestamp(base + offset, timezone.utc)
            rows.append({"time": at.isoformat().replace("+00:00", "Z"), **values})
        if not rows:
            missing.append(site)
            continue
        name = re.sub(r"\s+BUOY\b.*$", "", d["metaStationName"][0][j].rstrip("_ ")).strip()
        stations.append({"site": site, "wmo": d["metaWMOid"][0][j] or None, "name": name, "observations": rows})
    if not stations:
        raise ValueError("No named CDIP station has a good wave record in the last 6 h")
    return {"sample_at": max(o["time"] for s in stations for o in s["observations"]), "stations": stations,
            "missing_sites": missing, "units": dict(CDIP_WAVE), "flag": "primary QC flag 1 (good) only",
            "license": "These data may be redistributed and used without restriction (CDIP); data from CDIP, Scripps Institution of Oceanography",
            "note": "Measured waves at CDIP Waverider buoys in the region (Hs significant height, Tp peak period, Dp peak "
                    "direction from, Ta average period). Not a surf, bar-crossing or safety call."}


# USGS NWIS instantaneous values read by the river-gauge job: parameter code -> (field, unit the reply must state).
USGS_PARAMETERS = {"00060": ("discharge_cfs", "ft3/s"), "00065": ("gage_height_ft", "ft")}


def river_gauges(data, sites):
    """USGS instantaneous discharge and gage height (registry D0099) at the named gauges over the reply's window.

    Per gauge and parameter: the newest reading and the window's first, lowest and highest readings (an outflow pulse
    shows as a rise). A reading equal to the series' noDataValue (USGS sends one while a rating is developed, for ice or
    broken equipment) is left out, never 0; a real 0 ft3/s (a dry river) is kept. A parameter with no reading is None;
    a gauge with neither is listed in `missing_sites`. A gauge with two series for one parameter (two sensors or
    methods) keeps that parameter None and says so in `issues`, rather than guessing. Units, the statistic and the
    gauges are checked against the request, so a contract change fails instead of being misread.
    """
    series = ((data or {}).get("value") or {}).get("timeSeries") if isinstance(data, dict) else None
    if not isinstance(series, list):
        raise ValueError("USGS instantaneous values reply has no time series")
    found, names, issues = {}, {}, []
    for ts in series:
        info, variable = ts.get("sourceInfo") or {}, ts.get("variable") or {}
        site = str(((info.get("siteCode") or [{}])[0]).get("value"))
        code = str(((variable.get("variableCode") or [{}])[0]).get("value"))
        if site not in sites:
            raise ValueError(f"USGS returned a gauge not requested: {site}")
        if code not in USGS_PARAMETERS:
            continue
        field, unit = USGS_PARAMETERS[code]
        if (variable.get("unit") or {}).get("unitCode") != unit:
            raise ValueError(f"USGS units changed: {site} {code}")
        options = ((variable.get("options") or {}).get("option") or [])
        if [o.get("optionCode") for o in options if o.get("name") == "Statistic"] != ["00000"]:
            raise ValueError(f"USGS series is not instantaneous: {site} {code}")
        nodata = numeric(variable.get("noDataValue"))
        names[site] = plain(str(info.get("siteName") or "")) or None
        blocks = [b for b in ts.get("values") or [] if isinstance(b, dict)]
        readings = []
        for block in blocks:
            for p in block.get("value") or []:
                v = numeric(p.get("value"))
                if v is None or v == nodata:
                    continue
                readings.append({"time": iso_time(p["dateTime"]), "value": v, "qualifiers": list(p.get("qualifiers") or [])})
        if (site, field) in found or sum(1 for b in blocks if b.get("value")) > 1:
            found[(site, field)] = None
            issues.append(f"{site} {field}: more than one series; withheld")
            continue
        found[(site, field)] = sorted(readings, key=lambda r: r["time"])
    stations, missing = [], []
    for site in sites:
        entry = {"site": site, "name": names.get(site)}
        for field, _unit in USGS_PARAMETERS.values():
            r = found.get((site, field))
            entry[field] = None if not r else {
                "time": r[-1]["time"], "value": r[-1]["value"], "provisional": "P" in r[-1]["qualifiers"],
                "first_time": r[0]["time"], "first_value": r[0]["value"], "min": min(x["value"] for x in r),
                "max": max(x["value"] for x in r), "readings": len(r)}
        if entry["discharge_cfs"] is None and entry["gage_height_ft"] is None:
            missing.append(site)
        else:
            stations.append(entry)
    if not stations:
        raise ValueError("No named USGS gauge has a discharge or gage-height reading")
    return {"sample_at": max(s[f]["time"] for s in stations for f in ("discharge_cfs", "gage_height_ft") if s[f]),
            "stations": stations, "missing_sites": missing, "issues": issues,
            "units": {f: u for f, u in USGS_PARAMETERS.values()},
            "license": "USGS public domain (US Government work); attribute U.S. Geological Survey",
            "note": "Provisional USGS river gauge readings (discharge and stage) near the coast; an outflow pulse is a "
                    "rise over the window. Not a flood, bar-crossing or water-quality call."}


PDO_MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()
PDO_MISSING = 99.99


def pdo_index(text):
    """NOAA NCEI ERSST PDO index (registry D0113): the newest monthly value and the 12 months before it.

    The file is plain text: an "ERSST PDO Index:" title, a "Year Jan ... Dec" header, then one row per year with 12
    values, 99.99 for a month not yet computed. The years must run on without a gap and the missing months may only
    trail the newest value; any other shape (a missing month inside the series, a short row, a value outside +-10)
    fails, so a changed file is never misread. `sample_at` is the end of the newest month (the instant its mean is
    complete); `month` names it.
    """
    lines = [line.split() for line in (text or "").splitlines() if line.strip()]
    if len(lines) < 3 or lines[0] != ["ERSST", "PDO", "Index:"] or lines[1] != ["Year", *PDO_MONTHS]:
        raise ValueError("NCEI PDO file not recognized")
    series, year = [], None
    for row in lines[2:]:
        if len(row) != 13 or not re.fullmatch(r"\d{4}", row[0]):
            raise ValueError("NCEI PDO row not recognized")
        if year is not None and int(row[0]) != year + 1:
            raise ValueError("NCEI PDO years are not consecutive")
        year = int(row[0])
        for month, cell in enumerate(row[1:], 1):
            value = numeric(cell)
            if value is None or (value != PDO_MISSING and abs(value) > 10):
                raise ValueError(f"NCEI PDO value not recognized: {year}-{month:02d}")
            series.append(((year, month), None if value == PDO_MISSING else value))
    known = [i for i, (_m, v) in enumerate(series) if v is not None]
    if not known or len(known) != known[-1] + 1:
        raise ValueError("NCEI PDO has a missing month inside the series")
    (y, m), value = series[known[-1]]
    end = datetime(y + (m == 12), m % 12 + 1, 1, tzinfo=timezone.utc)
    label = lambda ym: f"{ym[0]}-{ym[1]:02d}"
    recent = [{"month": label(ym), "value": v} for ym, v in series[max(0, known[-1] - 12):known[-1] + 1]]
    return {"index": "PDO", "product": "NOAA NCEI ERSST v6 PDO index", "month": label((y, m)), "value": value,
            "sample_at": end.isoformat().replace("+00:00", "Z"), "recent": recent, "units": {"pdo": "index"},
            "license": "NOAA NCEI public data (US Government work, no copyright in the US); attribute NOAA NCEI",
            "note": "Monthly Pacific Decadal Oscillation index (statewide climate background, not a local reading). "
                    "Negative = cool phase off California. Not a bite signal by itself."}


# CalHABMAP SCCOOS ERDDAP columns read by the hab-sampling job: column -> the unit its second CSV row must state.
HAB_COLUMNS = {
    "time": "UTC", "depth": "m", "Temp": "degree_C",
    "Avg_Chloro": "mg/m3", "pDA": "ng/mL", "tDA": "ng/mL", "dDA": "ng/mL", "Pseudo_nitzschia_delicatissima_group": "cells/L",
    "Pseudo_nitzschia_seriata_group": "cells/L", "Alexandrium_spp": "cells/L", "Dinophysis_spp": "cells/L",
}
HAB_QUERY = ",".join(HAB_COLUMNS) + "&orderByMax(%22time%22)"
# Readable ranges; a value outside its range is left out (None), never clipped or read as 0.
HAB_LIMITS = {"depth": (0, 100), "Temp": (-2, 40), "Avg_Chloro": (0, 1000), "pDA": (0, 100_000), "tDA": (0, 100_000),
              "dDA": (0, 100_000), "Pseudo_nitzschia_delicatissima_group": (0, 1e10),
              "Pseudo_nitzschia_seriata_group": (0, 1e10), "Alexandrium_spp": (0, 1e10), "Dinophysis_spp": (0, 1e10)}


def hab_sites(texts, now=None):
    """CalHABMAP pier and bay HAB sampling (registry D0063): each site's newest sample.

    `texts` maps a site (SCCOOS dataset HABs-<site>) to the CSV of its newest sample (`HAB_QUERY`), or to the error its
    read raised. The header and units rows must be exactly the requested columns and units, else the job fails (a
    changed contract is never misread). NaN (not measured) and an out-of-range value are None, never 0; a measured 0
    (no cells counted, no toxin detected) is kept. A site whose read failed, or which returns no row or more than one
    row for its newest time (two depths), is listed in `missing_sites` with the reason in `issues`.
    `sample_at` (the source's freshness) is the newest site sample not after `now`: a site dated in the future stays in
    `sites` for the intake to withhold, and never makes the whole source stale while another site is fresh.
    """
    names, units = list(HAB_COLUMNS), list(HAB_COLUMNS.values())
    sites, missing, issues = [], [], []
    for site, text in texts.items():
        if isinstance(text, BaseException):
            missing.append(site)
            issues.append(f"{site}: read failed ({type(text).__name__})")
            continue
        lines = list(csv.reader((text or "").splitlines()))
        if len(lines) < 2 or lines[0] != names or lines[1] != units:
            raise ValueError(f"CalHABMAP columns or units changed: {site}")
        data = [row for row in lines[2:] if row]
        if len(data) != 1 or len(data[0]) != len(names):
            missing.append(site)
            issues.append(f"{site}: {len(data)} rows for its newest sample; withheld")
            continue
        row = dict(zip(names, data[0]))
        values = {}
        for name, (low, high) in HAB_LIMITS.items():
            v = numeric(row[name])
            values[name] = v if v is not None and low <= v <= high else None
        sites.append({"site": site, "time": iso_time(row["time"]), **values})
    if not sites:
        raise ValueError("No CalHABMAP site returned a sample")
    def at(s):
        return datetime.fromisoformat(s["time"].replace("Z", "+00:00"))
    past = [s for s in sites if now is None or at(s) <= now]
    return {"sample_at": max(past or sites, key=at)["time"], "sites": sites, "missing_sites": missing, "issues": issues,
            "units": {k: u for k, u in HAB_COLUMNS.items() if k in HAB_LIMITS},
            "license": "SCCOOS / CalHABMAP: may be used and redistributed for free, not intended for legal use; "
                       "attribute CalHABMAP and SCCOOS",
            "note": "Weekly CalHABMAP pier and bay samples: temperature, chlorophyll, domoic acid (pDA particulate, tDA "
                    "total, dDA dissolved) and harmful-algae cell counts. Not a shellfish-safety or health advisory."}


# CeNCOOS ERDDAP moorings (registry D0026 Del Mar, D0147 Bodega Marine Laboratory intake): short name -> (ERDDAP
# variable, the unit its CSV units row must state, output field, readable range). A value outside its range is left out
# (None), never clipped or read as 0.
MOORING_VARIABLES = {
    "temperature": ("sea_water_temperature", "degree_Celsius", "temperature_c", (-2, 40)),
    "salinity": ("sea_water_practical_salinity", "1e-3", "salinity_psu", (0, 42)),
    "chlorophyll": ("mass_concentration_of_chlorophyll_in_sea_water", "microg.L-1", "chlorophyll_ug_l", (0, 500)),
}
# IOOS QARTOD aggregate flags kept: 1 pass, 2 not evaluated (Del Mar's profiles are not evaluated). 3 suspect, 4 fail and
# 9 missing are left out.
MOORING_QC_KEPT = {1: "pass", 2: "not evaluated"}
CENCOOS_LICENSE = ("CeNCOOS: may be used and redistributed for free, not intended for legal use; reference CeNCOOS and "
                   "NOAA")


def mooring_columns(variables):
    """The tabledap columns and their units rows for a mooring read: time, z, then each variable and its QC flag."""
    names, units = ["time", "z"], ["UTC", "m"]
    for name in variables:
        column, unit = MOORING_VARIABLES[name][:2]
        names += [column, column + "_qc_agg"]
        units += [unit, ""]
    return names, units


def mooring_url(dataset_url, variables, now, window_hours):
    """One tabledap CSV read of the mooring's last `window_hours`, the start floored to the hour (the same URL for every
    region read in that hour, so the polite session's per-run memo answers repeats)."""
    start = now.astimezone(timezone.utc).replace(minute=0, second=0, microsecond=0) - timedelta(hours=window_hours)
    return (f"{dataset_url}.csv?{','.join(mooring_columns(variables)[0])}"
            f"&time%3E={start.strftime('%Y-%m-%dT%H:%M:%SZ')}")


def mooring(text, dataset, variables, now):
    """A CeNCOOS ERDDAP mooring (registry D0026, D0147): per depth, each variable's newest kept reading in the window.

    The header and units rows must be exactly the requested columns and units, else the job fails (a changed contract
    is never misread). A reading is kept when its value is a number inside its range and its QARTOD aggregate flag is
    in `MOORING_QC_KEPT` (the flag is kept with it); NaN, flagged and out-of-range readings are None, never 0. A row
    dated after `now` is left out (counted). Depth is metres below the surface (the source's z is up). `sample_at` is the
    newest kept reading; no kept reading in the window fails the read.
    """
    names, units = mooring_columns(variables)
    lines = list(csv.reader((text or "").splitlines()))
    if len(lines) < 2 or lines[0] != names or lines[1] != units:
        raise ValueError(f"CeNCOOS mooring columns or units changed: {dataset}")
    newest, future = {}, 0
    for row in lines[2:]:
        if not row:
            continue
        if len(row) != len(names):
            raise ValueError(f"CeNCOOS mooring row has {len(row)} columns, expected {len(names)}: {dataset}")
        cells = dict(zip(names, row))
        at = datetime.fromisoformat(iso_time(cells["time"]).replace("Z", "+00:00"))
        z = numeric(cells["z"])
        if z is None:
            continue
        if at > now:
            future += 1
            continue
        depth = round(-z, 2) + 0.0  # z is up; +0.0 turns -0.0 into 0.0
        for name in variables:
            column, _, field, (low, high) = MOORING_VARIABLES[name]
            value, flag = numeric(cells[column]), numeric(cells[column + "_qc_agg"])
            if value is None or not low <= value <= high or flag is None or int(flag) not in MOORING_QC_KEPT:
                continue
            key = (depth, field)
            if key not in newest or at > newest[key][0]:
                newest[key] = (at, value, MOORING_QC_KEPT[int(flag)])
    if not newest:
        raise ValueError(f"No CeNCOOS mooring reading passed its checks in the window: {dataset}")
    fields = [MOORING_VARIABLES[name][2] for name in variables]
    depths = []
    for depth in sorted({d for d, _ in newest}):
        entry = {"depth_m": depth}
        for field in fields:
            at, value, qc = newest.get((depth, field), (None, None, None))
            entry.update({field: value, f"{field}_time": stamp_utc(at) if at else None, f"{field}_qc": qc})
        depths.append(entry)
    return {"dataset": dataset, "sample_at": stamp_utc(max(at for at, _, _ in newest.values())), "depths": depths,
            "future_rows_left_out": future,
            "units": {MOORING_VARIABLES[name][2]: MOORING_VARIABLES[name][1] for name in variables},
            "license": CENCOOS_LICENSE,
            "note": "CeNCOOS ERDDAP mooring: each variable's newest reading per depth (QARTOD pass or not evaluated); "
                    "depth in metres below the surface. A point reading, not a forecast."}


def stamp_utc(at):
    """An aware datetime as an ISO UTC stamp ending in Z."""
    return at.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


# California IFCB network dashboard (ifcb.caloos.org): how far back the ifcb-imaging job reads each site's bins.
IFCB_WINDOW_DAYS = 14
# Source credit published with every ifcb-imaging read (owner approved public use with source credit, 2026-12-09).
IFCB_CREDIT = "Data: California IFCB network (WHOI IFCB dashboard, ifcb.caloos.org) and SCCOOS"
# The dashboard's concentration series: imaged particles (regions of interest) per mL of sea water, one value per bin.
IFCB_AXIS = "ROIs / ml"
IFCB_MAX = 1_000_000


def ifcb_time(value):
    """A dashboard timestamp as an aware UTC datetime; anything else fails (a changed contract is never misread)."""
    if not isinstance(value, str):
        raise ValueError("IFCB timestamp is not text")
    return datetime.fromisoformat(iso_time(value).replace("Z", "+00:00"))


def ifcb_in_window(latest, now):
    """Whether a site's newest bin (`api/most_recent_bin`) is inside the read window, so its series is worth one GET."""
    if not isinstance(latest, dict) or not isinstance(latest.get("pid"), str):
        raise ValueError("IFCB most_recent_bin answer changed")
    return now - ifcb_time(latest.get("timestamp")) <= timedelta(days=IFCB_WINDOW_DAYS)


def ifcb_sites(reads, now):
    """California IFCB network (registry D0065): each site's imaged particle concentration from its newest bins.

    `reads` maps a dashboard dataset to `(latest, series)` - its `api/most_recent_bin` answer and its
    `api/time-series/concentration?resolution=bin` answer for the last `IFCB_WINDOW_DAYS` (None when the newest bin is
    older than that, so the series was not read) - or to the error a read raised. The series must say `ROIs / ml` at bin
    resolution with one value per time, else the job fails. The dashboard writes 0 for a bin with no value (and for a
    negative one), so 0, a negative or an unreadable value is None, never a zero concentration. Bins after `now` are
    counted and left out. Per site: the newest bin with a value, the mean of the 24 h of bins ending there, and the
    mean per UTC day for the newest 7 days. A site with no bin in the window keeps only its newest bin time (values None)
    for the intake to withhold; a failed read is listed in `missing_sites`. `sample_at` is the newest site bin with a
    value; no such bin at any site fails the job.
    """
    sites, missing, issues = [], [], []
    for site, read in reads.items():
        if isinstance(read, BaseException):
            missing.append(site)
            issues.append(f"{site}: read failed ({type(read).__name__})")
            continue
        latest, series = read
        newest = ifcb_time((latest or {}).get("timestamp"))
        row = {"site": site, "time": None, "newest_bin_at": newest.isoformat().replace("+00:00", "Z"),
               "concentration": None, "mean_24h": None, "bins_24h": 0, "daily": [], "future_bins": 0}
        if series is not None:
            if not isinstance(series, dict) or series.get("y-axis") != IFCB_AXIS or series.get("resolution") != "bin" \
                    or not isinstance(series.get("x"), list) or not isinstance(series.get("y"), list) \
                    or len(series["x"]) != len(series["y"]):
                raise ValueError(f"IFCB concentration series changed: {site}")
            bins = []
            for x, y in zip(series["x"], series["y"]):
                at = ifcb_time(x)
                if at > now:
                    row["future_bins"] += 1
                    continue
                v = numeric(y) if not isinstance(y, bool) else None
                bins.append((at, v if v is not None and 0 < v <= IFCB_MAX else None))
            valued = sorted((b for b in bins if b[1] is not None), key=lambda b: b[0])
            if valued:
                last = valued[-1][0]
                day = [v for at, v in valued if last - at <= timedelta(hours=24)]
                by_date = {}
                for at, v in valued:
                    by_date.setdefault(at.date().isoformat(), []).append(v)
                row.update(time=last.isoformat().replace("+00:00", "Z"), concentration=round(valued[-1][1], 2),
                           mean_24h=round(sum(day) / len(day), 2), bins_24h=len(day),
                           daily=[{"date": d, "mean": round(sum(vs) / len(vs), 2), "bins": len(vs)}
                                  for d, vs in sorted(by_date.items())[-7:]])
            if len(valued) < len(bins):
                issues.append(f"{site}: {len(bins) - len(valued)} bins without a value (left out)")
        if row["future_bins"]:
            issues.append(f"{site}: {row['future_bins']} bins dated after the read (left out)")
        sites.append(row)
    dated = [s["time"] for s in sites if s["time"]]
    if not dated:
        raise ValueError(f"No IFCB site has a bin with a value in the last {IFCB_WINDOW_DAYS} days")
    return {"sample_at": max(dated, key=lambda t: datetime.fromisoformat(t.replace("Z", "+00:00"))), "sites": sites,
            "missing_sites": missing, "issues": issues, "window_days": IFCB_WINDOW_DAYS,
            "units": {"concentration": "ROIs/mL", "mean_24h": "ROIs/mL"},
            "license": "California IFCB network (SCCOOS, CeNCOOS): the dashboard states no licence; its SCCOOS ERDDAP copy "
                       "(ca_ifcb_data) says free to use and redistribute, not for legal use; attribute the California "
                       "IFCB network and SCCOOS",
            "credit": IFCB_CREDIT,
            "note": "Imaging FlowCytobot: imaged particles (mostly phytoplankton) per mL of sea water at a pier or "
                    "mooring. Total concentration, not species counts and not a shellfish-safety or health advisory."}


# NOAA HRRR fields the hrrr-wind job reads (NOMADS filter_hrrr_2d subset): GRIB2 shortName -> (typeOfLevel, level).
HRRR_FIELDS = {"10u": ("heightAboveGround", 10), "10v": ("heightAboveGround", 10), "gust": ("surface", 0)}
HRRR_NEAREST_KM = 3.0  # HRRR cells are 3 km: a point farther than this from the nearest cell is outside the grid read
HRRR_MASK = ("lsm", "surface", 0)  # HRRR land cover (LAND, 0-1): a cell at 0.5 or more is land
HRRR_WATER_KM = 10.0  # a point whose nearest cell is land takes the nearest sea cell within this distance


def _lambert_cone(latin1, latin2):
    """Cone constant n of a Lambert conformal grid (sin of the latitude when tangent)."""
    p1, p2 = math.radians(latin1), math.radians(latin2)
    if abs(p1 - p2) < 1e-9:
        return math.sin(p1)
    return math.log(math.cos(p1) / math.cos(p2)) / math.log(math.tan(math.pi / 4 + p2 / 2) / math.tan(math.pi / 4 + p1 / 2))


def hrrr_wind(files, cycle, points):
    """NOAA HRRR 3 km 10 m wind and surface gust (registry D0090) at the region's forecast points.

    `files` maps a forecast step (hours) to the GRIB2 bytes NOMADS returned for it; `cycle` is the model run (UTC) and
    `points` the region's (name, latitude, longitude). Every message must be one of `HRRR_FIELDS` (in m/s) or the land
    cover `HRRR_MASK` at that cycle and step, on one Lambert grid, each exactly once per step, else the job fails (an
    error page or changed product is never misread). Each point takes the nearest cell (over 3 km away: the point is
    outside the grid read, the job fails);
    when that cell is land (the step's HRRR land cover, `HRRR_MASK`), the nearest sea cell within `HRRR_WATER_KM`, so
    an island or shore point reads marine wind. `cell` says which ("land" only when no sea cell is that close).
    HRRR u and v are relative to the grid; they are turned to true north (the cell's longitude minus the grid's
    orientation longitude, times the cone constant) before the direction the wind comes from is taken. A missing value
    stays None, never calm. `sample_at` is the cycle; `valid_through` its last step.
    """
    import eccodes
    import numpy as np
    from ..forecast.ensemble import split_messages

    if not files:
        raise ValueError("No HRRR forecast step read")
    out = [{"name": n, "latitude": la, "longitude": lo, "hours": []} for n, la, lo in points]
    grid, picks, angles = None, None, []
    for step in sorted(files):
        fields = {}
        for message in split_messages(files[step]):
            handle = eccodes.codes_new_from_message(message)
            try:
                def get(key):
                    return eccodes.codes_get(handle, key)
                name = get("shortName")
                level = (get("typeOfLevel"), get("level"))
                mask = (name, *level) == HRRR_MASK
                if (not mask and HRRR_FIELDS.get(name) != level) or name in fields:
                    raise ValueError(f"HRRR step {step}: unexpected or repeated field {name}")
                if get("gridType") != "lambert" or get("units") != ("(0 - 1)" if mask else "m s**-1") \
                        or get("stepType") != "instant":
                    raise ValueError(f"HRRR step {step}: {name} is not an instant Lambert field in "
                                     f"{'0-1' if mask else 'm/s'}")
                if (get("dataDate"), get("dataTime"), get("endStep")) != (int(f"{cycle:%Y%m%d}"), cycle.hour * 100, step):
                    raise ValueError(f"HRRR step {step}: {name} is not from the requested cycle and step")
                key = tuple(get(k) for k in ("Ni", "Nj", "LoVInDegrees", "Latin1InDegrees", "Latin2InDegrees",
                                             "latitudeOfFirstGridPointInDegrees", "longitudeOfFirstGridPointInDegrees"))
                if grid is None:
                    grid = key
                    lats = np.asarray(eccodes.codes_get_array(handle, "latitudes"), dtype=float)
                    lons = (np.asarray(eccodes.codes_get_array(handle, "longitudes"), dtype=float) + 180) % 360 - 180
                elif key != grid:
                    raise ValueError(f"HRRR step {step}: the grid changed")
                values = np.asarray(eccodes.codes_get_values(handle), dtype=float)
                if get("bitmapPresent"):
                    values[values == get("missingValue")] = np.nan
                fields[name] = (values, get("uvRelativeToGrid"))
            finally:
                eccodes.codes_release(handle)
        if set(fields) != {*HRRR_FIELDS, HRRR_MASK[0]}:
            lacking = {*HRRR_FIELDS, HRRR_MASK[0]} - set(fields)
            raise ValueError(f"HRRR step {step} lacks {', '.join(sorted(lacking))}")
        if picks is None:
            land = fields.pop(HRRR_MASK[0])[0]
            picks, cells = [], []
            for p in out:
                km = np.hypot((lats - p["latitude"]) * 111.2,
                              (lons - p["longitude"]) * 111.2 * math.cos(math.radians(p["latitude"])))
                i = int(np.argmin(km))
                if km[i] > HRRR_NEAREST_KM:
                    raise ValueError(f"{p['name']} lies outside the HRRR grid read")
                sea = np.where(land < 0.5, km, np.inf)  # a missing land value (NaN) is never taken as sea
                if not land[i] < 0.5 and sea.min() <= HRRR_WATER_KM:
                    i = int(np.argmin(sea))
                picks.append(i)
                p.update(grid_latitude=round(float(lats[i]), 4), grid_longitude=round(float(lons[i]), 4),
                         distance_km=round(float(km[i]), 2), cell="sea" if land[i] < 0.5 else "land")
                cells.append(float(lons[i]))
            cone, lov = _lambert_cone(grid[3], grid[4]), grid[2]
            angles = [math.radians(cone * ((lon - lov + 180) % 360 - 180)) for lon in cells]
        fields = {k: ([None if not math.isfinite(v) else float(v) for v in values[picks]], rel)
                  for k, (values, rel) in fields.items() if k in HRRR_FIELDS}
        if fields["10u"][1] != fields["10v"][1]:
            raise ValueError(f"HRRR step {step}: u and v differ in their reference")
        valid = (cycle + timedelta(hours=step)).isoformat().replace("+00:00", "Z")
        for i, p in enumerate(out):
            u, v, gust = fields["10u"][0][i], fields["10v"][0][i], fields["gust"][0][i]
            row = {"time": valid, "wind_kn": None, "wind_from_deg": None,
                   "gust_kn": None if gust is None else round(gust * KT_PER_MS, 1)}
            if u is not None and v is not None:
                if fields["10u"][1]:
                    c, s = math.cos(angles[i]), math.sin(angles[i])
                    u, v = c * u + s * v, -s * u + c * v
                row.update(wind_kn=round(math.hypot(u, v) * KT_PER_MS, 1),
                           wind_from_deg=round(math.degrees(math.atan2(-u, -v))) % 360)
            p["hours"].append(row)
    iso = lambda t: t.isoformat().replace("+00:00", "Z")
    return {"model": "hrrr", "product": "NOAA HRRR CONUS 3 km (wrfsfc): 10 m wind and surface gust", "cycle": iso(cycle),
            "sample_at": iso(cycle), "valid_through": iso(cycle + timedelta(hours=max(files))), "steps": sorted(files),
            "units": {"wind_kn": "kn", "gust_kn": "kn", "wind_from_deg": "degrees from, true"}, "points": out,
            "license": "NOAA public data (US Government work, no copyright in the US); attribute NOAA NCEP",
            "note": "HRRR model forecast at the nearest 3 km cell to each forecast point, or the nearest sea cell when that "
                    "one is land (hourly steps to 18 h, then 3-hourly); wind turned "
                    "from the model grid to true north. A forecast, not an observation."}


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


# IOOS Glider DAC (registry D0018, gliders.ioos.us ERDDAP, read under the owner's 2026-12-10 yes): which deployments
# to read and each glider's newest profile inside a region. Deployments disagree on unit spellings, so each variable
# accepts the spellings seen on the DAC (checked 2026-12-10); any other unit fails that glider's read.
GLIDER_TABLEDAP = "https://gliders.ioos.us/erddap/tabledap/"
GLIDER_INDEX_BOX = {"latitude": [30.0, 43.0], "longitude": [-127.0, -116.0]}  # the California coast, every region
GLIDER_COLUMNS = ["profile_id", "time", "latitude", "longitude", "depth", "temperature", "salinity",
                  "qartod_temperature_primary_flag", "qartod_salinity_primary_flag"]
GLIDER_VARIABLES = {  # ERDDAP variable -> (accepted units, output field, readable range, QARTOD flag column)
    "temperature": ({"degree_C", "degrees_C", "Celsius", "degree_Celsius"}, "temperature_c", (-2, 40),
                    "qartod_temperature_primary_flag"),
    "salinity": ({"1", "1e-3", "PSU", "psu"}, "salinity_psu", (0, 42), "qartod_salinity_primary_flag"),
}
GLIDER_QC_KEPT = {1: "pass", 2: "not evaluated"}  # 3 suspect, 4 fail, 9 missing and a missing flag are left out
GLIDER_DEPTHS = (10, 25, 50, 100, 200)  # metres; the nearest kept reading within GLIDER_DEPTH_TOLERANCE
GLIDER_DEPTH_TOLERANCE = 5.0
GLIDER_SURFACE_MAX = 10.0  # the shallowest kept reading counts as the surface reading only above this depth
GLIDER_MIN_READINGS = 3  # a profile with fewer kept temperature readings (a cut-off dive) is passed over
GLIDER_MAX_PER_REGION = 8  # each deployment URL is read once per run, shared by every region
GLIDER_WINDOW_HOURS = 12  # each deployment's rows read back from its newest profile


def _utc_stamp(at):
    return at.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _floor_hour(now):
    return now.astimezone(timezone.utc).replace(minute=0, second=0, microsecond=0)


def _inside(lat, lon, bounds):
    (south, north), (west, east) = bounds["latitude"], bounds["longitude"]
    return south <= lat <= north and west <= lon <= east


def glider_index_url(now, max_age_hours):
    """The DAC's dataset index, deployments off California with a profile in the last `max_age_hours` (the time
    floored to the hour, so every region of a run asks the same URL and the polite session's memo answers repeats)."""
    since = _floor_hour(now) - timedelta(hours=max_age_hours)
    (south, north), (west, east) = GLIDER_INDEX_BOX["latitude"], GLIDER_INDEX_BOX["longitude"]
    return (f"{GLIDER_TABLEDAP}allDatasets.csv?datasetID,minLatitude,maxLatitude,minLongitude,maxLongitude,maxTime"
            f"&maxTime%3E={since.strftime('%Y-%m-%dT%H:%M:%SZ')}&maxLatitude%3E={south}&minLatitude%3C={north}"
            f"&maxLongitude%3E={west}&minLongitude%3C={east}")


def glider_deployments(text, bounds, now, max_age_hours):
    """Deployments whose track box overlaps `bounds` and whose newest profile is inside `max_age_hours` (not in the
    future), newest first, at most GLIDER_MAX_PER_REGION: [(dataset id, newest profile time)]."""
    names = ["datasetID", "minLatitude", "maxLatitude", "minLongitude", "maxLongitude", "maxTime"]
    lines = list(csv.reader((text or "").splitlines()))
    if len(lines) < 2 or lines[0] != names:
        raise ValueError("IOOS glider DAC dataset index columns changed")
    (south, north), (west, east) = bounds["latitude"], bounds["longitude"]
    found = []
    for row in lines[2:]:
        if len(row) != len(names) or row[0] == "allDatasets":
            continue
        box = [numeric(value) for value in row[1:5]]
        if None in box or not row[5]:
            continue
        lat0, lat1, lon0, lon1 = box
        newest = datetime.fromisoformat(iso_time(row[5]).replace("Z", "+00:00"))
        age = (now - newest).total_seconds() / 3600
        if lat1 >= south and lat0 <= north and lon1 >= west and lon0 <= east and -1 <= age <= max_age_hours:
            found.append((row[0], newest))
    found.sort(key=lambda item: item[1], reverse=True)
    return found[:GLIDER_MAX_PER_REGION]


def glider_rows_url(dataset, newest):
    """One deployment's rows from GLIDER_WINDOW_HOURS before its newest profile (the same URL for every region)."""
    since = newest.astimezone(timezone.utc) - timedelta(hours=GLIDER_WINDOW_HOURS)
    return (f"{GLIDER_TABLEDAP}{dataset}.csv?{','.join(GLIDER_COLUMNS)}"
            f"&time%3E={since.strftime('%Y-%m-%dT%H:%M:%SZ')}")


def glider_profile(text, dataset, bounds, now):
    """A glider's newest profile inside `bounds` (registry D0018), or None when it had none there in the rows.

    The header must be exactly GLIDER_COLUMNS and the units row must name metres and an accepted unit per variable,
    else the read fails. A reading is kept when its value is a number inside its range and its QARTOD primary flag is
    in GLIDER_QC_KEPT; flagged, NaN and out-of-range readings are left out (never 0). Profiles dated after `now` are
    left out. The newest profile with at least GLIDER_MIN_READINGS kept temperatures is used: its surface reading
    (shallowest kept, above GLIDER_SURFACE_MAX m) and the nearest kept reading to each of GLIDER_DEPTHS.
    """
    lines = list(csv.reader((text or "").splitlines()))
    if len(lines) < 2 or lines[0] != GLIDER_COLUMNS:
        raise ValueError(f"IOOS glider columns changed: {dataset}")
    units = dict(zip(GLIDER_COLUMNS, lines[1]))
    if units["depth"] != "m" or any(units[name] not in spec[0] for name, spec in GLIDER_VARIABLES.items()):
        raise ValueError(f"IOOS glider units changed: {dataset}")
    profiles = {}
    for row in lines[2:]:
        if len(row) != len(GLIDER_COLUMNS):
            continue
        cells = dict(zip(GLIDER_COLUMNS, row))
        lat, lon, depth = numeric(cells["latitude"]), numeric(cells["longitude"]), numeric(cells["depth"])
        if None in (lat, lon, depth) or not cells["time"] or not _inside(lat, lon, bounds):
            continue
        at = datetime.fromisoformat(iso_time(cells["time"]).replace("Z", "+00:00"))
        if at > now:
            continue
        profile = profiles.setdefault((at, cells["profile_id"]), {"lat": lat, "lon": lon, "readings": []})
        kept = {}
        for name, (_, field, (low, high), flag_column) in GLIDER_VARIABLES.items():
            value, flag = numeric(cells[name]), numeric(cells[flag_column])
            if value is not None and low <= value <= high and flag is not None and int(flag) in GLIDER_QC_KEPT:
                kept[field] = (value, GLIDER_QC_KEPT[int(flag)])
        if kept:
            profile["readings"].append((depth, kept))
    for (at, profile_id), profile in sorted(profiles.items(), key=lambda item: item[0][0], reverse=True):
        # by depth only (stable: tied depths keep file order); readings dicts are never compared
        temps = sorted(((d, k) for d, k in profile["readings"] if "temperature_c" in k), key=lambda item: item[0])
        if len(temps) < GLIDER_MIN_READINGS:
            continue
        levels = []
        for target in GLIDER_DEPTHS:
            level = {"depth_m": target}
            for _, field, _, _ in GLIDER_VARIABLES.values():
                near = [(abs(d - target), d, k[field]) for d, k in profile["readings"] if field in k
                        and abs(d - target) <= GLIDER_DEPTH_TOLERANCE]
                _, measured, (value, qc) = (min(near, key=lambda item: item[:2]) if near
                                            else (None, None, (None, None)))
                level.update({field: value, f"{field}_qc": qc, f"{field}_depth_m": measured})
            levels.append(level)
        surface = temps[0] if temps[0][0] <= GLIDER_SURFACE_MAX else None
        return {"dataset": dataset, "profile_id": profile_id, "profile_time": _utc_stamp(at),
                "latitude": round(profile["lat"], 4), "longitude": round(profile["lon"], 4),
                "surface_temperature_c": surface[1]["temperature_c"][0] if surface else None,
                "surface_depth_m": round(surface[0], 2) if surface else None,
                "max_depth_m": round(max(d for d, _ in profile["readings"]), 1),
                "kept_temperature_readings": len(temps), "levels": levels}
    return None


def gliders(profiles, skipped):
    """The region's glider read: newest first; sample_at is the newest profile; no profile leaves it out (the job
    marks the read missing)."""
    profiles = sorted(profiles, key=lambda p: p["profile_time"], reverse=True)
    return {"gliders": profiles, "skipped": skipped, "sample_at": profiles[0]["profile_time"] if profiles else None,
            "units": {"temperature_c": "degree_C", "salinity_psu": "practical salinity (PSU)", "depth_m": "m"},
            "license": "IOOS Glider DAC: per deployment licence (NOAA public domain or CC BY 4.0); credit the operator "
                       "and the IOOS Glider DAC",
            "note": "IOOS Glider DAC: each active glider's newest profile inside the region (QARTOD pass or not "
                    "evaluated); depth in metres below the surface. A point profile, not a forecast."}
