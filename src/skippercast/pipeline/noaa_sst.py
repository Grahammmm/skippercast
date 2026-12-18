"""Bounded official NOAA blended SST via THREDDS NetCDF Subset Service."""

from datetime import datetime, timezone
from io import BytesIO
from math import isfinite
import re
from urllib.parse import urlencode
from xml.etree import ElementTree

from scipy.io import netcdf_file

from .. import http

HOST = "https://coastwatch.noaa.gov"
PATH = "Blended/SST5km/Night/GHRSSTOSPO"
FILE = re.compile(r"(20\d{12})-OSPO-L4_GHRSST-SSTfnd-Geo_Polar_Blended_Night-GLOB-v02\.0-fv01\.0\.nc$")
CATALOG = f"{HOST}/thredds/catalog/{PATH}"


def _bounds(bounds):
    def pair(key, limit):
        # Range is compared before any float conversion: int comparisons are exact
        # (10**400 is simply out of range, no OverflowError) and NaN/inf fail it.
        value = bounds.get(key) if isinstance(bounds, dict) else None
        if not isinstance(value, (list, tuple)) or len(value) != 2 or not all(
                isinstance(v, (int, float)) and not isinstance(v, bool) and -limit <= v <= limit for v in value):
            raise ValueError("Invalid NOAA SST regional bounds")
        return value
    (west, east), (south, north) = pair("longitude", 180), pair("latitude", 80)
    if not (west < east and south < north):
        raise ValueError("Invalid NOAA SST regional bounds")
    return west, south, east, north


def latest_file(client, now):
    found, notes = [], []
    for year in (now.year, now.year - 1):
        url = f"{CATALOG}/{year}/catalog.xml"
        try:
            root = ElementTree.fromstring(client.get(url))
        except (http.SourceError, ElementTree.ParseError, ValueError) as exc:
            notes.append(f"{year}: {type(exc).__name__}")
            continue
        for entry in root.iter():
            path = entry.attrib.get("urlPath", "")
            match = FILE.fullmatch(path.rsplit("/", 1)[-1])
            if match and path == f"{PATH}/{year}/{match.group(0)}":
                try:
                    date = datetime.strptime(match.group(1), "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc)
                except ValueError:
                    continue  # impossible calendar/clock fields: skip this entry, keep its siblings
                if date <= now:
                    found.append((date, path, url))
        if found:
            break
    if not found and notes:
        raise ValueError("No readable NOAA blended SST catalog (" + "; ".join(notes) + ")")
    if not found:
        raise ValueError("No dated NOAA blended SST file in official catalog")
    date, path, url = max(found)
    if (now - date).total_seconds() > 96 * 3600:
        raise ValueError("Latest NOAA blended SST file is stale")
    return path, url


def dated_file(client, date):
    """Return (dataset path, catalog URL) for one exact UTC calendar date."""
    if date > client.now.astimezone(timezone.utc).date():
        raise ValueError(f"NOAA blended SST date {date} is in the future")
    url = f"{CATALOG}/{date.year}/catalog.xml"
    try:
        root = ElementTree.fromstring(client.get(url))
    except http.HTTPStatusError as exc:
        if exc.status != 404:
            raise
        raise ValueError(f"No NOAA blended SST file for {date} in official catalog") from exc

    found = None
    for entry in root.iter():
        path = entry.attrib.get("urlPath", "")
        match = FILE.fullmatch(path.rsplit("/", 1)[-1])
        if not match or path != f"{PATH}/{date.year}/{match.group(0)}":
            continue
        try:
            day = datetime.strptime(match.group(1), "%Y%m%d%H%M%S").date()
        except ValueError:
            continue
        if day == date:
            if found is not None:
                raise ValueError(f"Ambiguous NOAA blended SST file for {date} in official catalog")
            found = path
    if found is None:
        raise ValueError(f"No NOAA blended SST file for {date} in official catalog")
    return found, url


def _packed(temp, error, mask):
    # NCSS may return the original packed shorts or converted float32 Kelvin.
    # Check the complete pair before reading any cells. Mixed units or packing
    # metadata on an unpacked field would change the meaning of every front.
    fields = (temp, error)
    packing = ("scale_factor", "add_offset")
    if (any(getattr(v, "units", None) != b"kelvin" for v in fields)
            or any(v.dimensions != ("time", "lat", "lon") for v in (*fields, mask))
            or any(getattr(v, key, -32768) != -32768 for v in fields for key in ("_FillValue", "missing_value"))
            or mask.typecode() != "b" or getattr(mask, "flag_values", None) is None
            or getattr(mask, "flag_meanings", b"water land ice") != b"water land ice"
            or any(getattr(mask, key, 0) != 0 for key in ("_FillValue", "missing_value"))
            or mask.flag_values.tolist() != [1, 2, 4]
            or any(hasattr(mask, key) for key in packing)):
        raise ValueError("NOAA SST scale, units or mask changed")
    if (all(v.typecode() == "h" and getattr(v, "scale_factor", None) == .01 for v in fields)
            and abs(getattr(temp, "add_offset", 0) - 273.15) <= .001
            and getattr(error, "add_offset", 0) == 0):
        return True
    if (all(v.typecode() == "f" for v in fields)
            and not any(hasattr(v, key) for v in fields for key in packing)):
        return False
    raise ValueError("NOAA SST scale, units or mask changed")


def _centres(axis):
    # The 0.05° grid has centres at odd multiples of 0.025°. NCSS float32
    # rounding can split neighbours across different five-decimal keys.
    # Accept only values within 0.00002° (0.04% of a cell) of a known centre.
    if axis.ndim != 1 or not all(isfinite(v) for v in axis):
        raise ValueError("NOAA SST axes changed")
    values = [float(v) for v in axis]
    centres = [(2 * round((v - .025) * 20) + 1) / 40 for v in values]
    if len(set(centres)) != len(values) or any(abs(c - v) > .00002 for c, v in zip(centres, values)):
        raise ValueError("NOAA SST axes changed")
    return centres


def read_subset(body, bounds, path):
    if not body.startswith(b"CDF\x01"):
        raise ValueError("NOAA subset is not NetCDF classic")
    with netcdf_file(BytesIO(body), mmap=False) as nc:
        required = {"time", "lat", "lon", "analysed_sst", "analysis_error", "mask"}
        if not required <= nc.variables.keys():
            raise ValueError("NOAA SST subset lacks required fields")
        t, lat, lon = (nc.variables[k][:].copy() for k in ("time", "lat", "lon"))
        temp = nc.variables["analysed_sst"]
        err = nc.variables["analysis_error"]
        mask = nc.variables["mask"]
        ys, xs = _centres(lat), _centres(lon)
        if len(t) != 1 or len(lat) < 1 or len(lon) < 1 or temp.shape != (1, len(lat), len(lon)) or err.shape != temp.shape or mask.shape != temp.shape:
            raise ValueError("NOAA SST axes changed")
        packed = _packed(temp, err, mask)
        time_units = getattr(nc.variables["time"], "units", None)
        if not isinstance(time_units, bytes) or time_units != b"seconds since 1981-01-01 00:00:00":
            raise ValueError("NOAA SST time units changed")
        sample = datetime.fromtimestamp(datetime(1981, 1, 1, tzinfo=timezone.utc).timestamp() + int(t[0]), timezone.utc)
        sample_at = sample.isoformat(timespec="seconds").replace("+00:00", "Z")
        west, south, east, north = bounds["longitude"][0], bounds["latitude"][0], bounds["longitude"][1], bounds["latitude"][1]
        rows = []
        raw_t, raw_e, raw_m = (v[:].copy() for v in (temp, err, mask))
        for i, y in enumerate(ys):
            for j, x in enumerate(xs):
                if not (south - .05 <= y <= north + .05 and west - .05 <= x <= east + .05):
                    raise ValueError("NOAA SST cell outside requested bounds")
                a, e, m = float(raw_t[0, i, j]), float(raw_e[0, i, j]), int(raw_m[0, i, j])
                # An error is a difference in Kelvin. Only the absolute
                # temperature needs the offset. Both ranges exclude NaN/fill.
                c = round(a * .01 if packed else a - 273.15, 3)
                error = e * .01 if packed else e
                valid = m == 1 and -2 <= c <= 40
                c = c if valid else None
                error = round(error, 3) if valid and 0 <= error <= 5 else None
                rows.append({"time": sample_at, "latitude": y, "longitude": x, "analysed_sst": c, "analysis_error": error, "mask": m})
        if not rows or not any(r["analysed_sst"] is not None for r in rows):
            raise ValueError("NOAA SST subset has no open-water cells")
        return {"sample_at": sample_at, "metadata_created_at": getattr(nc, "date_created", b"").decode(),
                "units": {"analysed_sst": "degree_C", "analysis_error": "degree_C", "mask": "flag"},
                "valid_cells": sum(r["analysed_sst"] is not None for r in rows), "total_cells": len(rows),
                "samples": rows, "title": getattr(nc, "title", b"NOAA blended SST").decode(),
                "license": "free/open GHRSST; attribute NOAA CoastWatch", "kind": "sst",
                "native_resolution_degrees": [.05, .05], "dataset": path,
                "native_axes": {name: (axis.dtype.name, float(axis.min()), float(axis.max()), len(axis))
                                for name, axis in (("lat", lat), ("lon", lon))}}


def fetch(client, bounds):
    west, south, east, north = _bounds(bounds)
    path, catalog_url = latest_file(client, client.now)
    query = urlencode({"var": ["analysed_sst", "analysis_error", "mask"], "north": north,
                       "south": south, "west": west, "east": east, "accept": "netcdf"}, doseq=True)
    url = f"{HOST}/thredds/ncss/grid/{path}?{query}"
    result = read_subset(client.get(url, as_binary=True), bounds, path)
    result.update(catalog_url=catalog_url, query_url=url, requested_bounds=bounds)
    return result


def fetch_for_date(client, bounds, date):
    """Read the regional subset for exactly this UTC date, without fallback."""
    west, south, east, north = _bounds(bounds)
    path, catalog_url = dated_file(client, date)
    query = urlencode({"var": ["analysed_sst", "analysis_error", "mask"], "north": north,
                       "south": south, "west": west, "east": east, "accept": "netcdf"}, doseq=True)
    url = f"{HOST}/thredds/ncss/grid/{path}?{query}"
    result = read_subset(client.get(url, as_binary=True), bounds, path)
    result.update(catalog_url=catalog_url, query_url=url, requested_bounds=bounds)
    return result
