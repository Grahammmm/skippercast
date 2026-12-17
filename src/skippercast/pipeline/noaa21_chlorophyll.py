"""NOAA-21 CoastWatch West Coast 750 m chlorophyll from the public NODD bucket."""

from datetime import datetime, timedelta, timezone
import re
from urllib.parse import urlencode
from xml.etree import ElementTree

HOST = "noaa-nesdis-n21-pds.s3.amazonaws.com"
BASE = f"https://{HOST}"
PREFIX = "VR2UCW_WC05_chlora_nc/"
TITLE = "NOAA-21 VIIRS West Coast 750 m chlorophyll-a"
MAX_AGE_HOURS = 96
MAX_GRANULES = 24  # less than two typical days of granules even when the region is clouded out
MAX_FILE_BYTES = 25_000_000
KEY = re.compile(rf"{PREFIX}\d{{4}}/\d{{2}}/\d{{2}}/OC-WC05-VU750-CHLORA-GRN_"
                 r"v\d+r\d+_n21_s(\d{14})\d_e\d{15}_c\d{15}\.nc")
NS = "{http://s3.amazonaws.com/doc/2006-03-01/}"
EPOCH_UNITS = "seconds since 1970-01-01 00:00:00Z"
# NetCDF fill/missing-value masks apply before explicit L2 failure/land/cloud flags.
BAD_FLAGS = {"ATMFAIL": 1, "LAND": 2, "HIGLINT": 8, "HISATZEN": 32, "STRAYLIGHT": 256,
             "CLOUD": 512, "HISOLZEN": 4096, "CHLFAIL": 32768, "SEAICE": 16777216,
             "NAVFAIL": 33554432, "PRODFAIL": 1073741824}


def _when(key):
    match = KEY.fullmatch(key)
    if match:
        try:
            sampled = datetime.strptime(match[1], "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc)
        except ValueError:
            return None
        if key.startswith(f"{PREFIX}{sampled:%Y/%m/%d}/"):
            return sampled
    return None


def _recent(client):
    cutoff = client.now - timedelta(hours=MAX_AGE_HOURS)
    query = urlencode({"list-type": "2", "prefix": PREFIX, "start-after": f"{PREFIX}{cutoff:%Y/%m/%d}/"})
    url = f"{BASE}/?{query}"
    listing = ElementTree.fromstring(client.get(url))
    if (listing.tag != NS + "ListBucketResult" or listing.findtext(NS + "Prefix") != PREFIX
            or listing.findtext(NS + "IsTruncated") != "false"):
        raise ValueError("Incomplete NOAA-21 chlorophyll bucket listing")
    keys = {(time, key) for node in listing.findall(f"{NS}Contents/{NS}Key") if (key := node.text)
            and (time := _when(key)) and cutoff <= time <= client.now}
    if not keys:
        raise ValueError("NOAA-21 VIIRS chlorophyll data are stale or unavailable")
    return url, sorted(keys, reverse=True)[:MAX_GRANULES]


def _read(body, bounds, key, start, now, stride, *, keep_empty):
    import numpy as np
    from netCDF4 import Dataset

    west, south, east, north = bounds
    with Dataset("noaa21.nc", memory=body) as nc:
        axes = ("rows", "cols")
        dimensions = {"latitude": axes, "longitude": axes, "time": ("time",),
                      **dict.fromkeys(("chlor_a", "l2_flags"), ("time", "altitude", *axes))}
        if (getattr(nc, "platform", None) != "NOAA-21" or getattr(nc, "instrument", None) != "VIIRS"
                or any(k not in nc.variables or nc[k].dimensions != d for k, d in dimensions.items())
                or nc["time"].shape != (1,) or nc["chlor_a"].shape[:2] != (1, 1)
                or not all(2 <= len(nc.dimensions[k]) <= 5000 for k in axes)):
            raise ValueError("NOAA-21 chlorophyll platform or grid dimensions changed")
        time, chl, flag = (nc[k] for k in ("time", "chlor_a", "l2_flags"))
        lat, lon = nc["latitude"], nc["longitude"]
        masks = dict(zip(getattr(flag, "flag_meanings", "").split(), getattr(flag, "flag_masks", []), strict=True))
        if (getattr(time, "units", None) != EPOCH_UNITS or getattr(chl, "units", None) != "mg m^-3"
                or getattr(lat, "units", None) != "degrees_north" or getattr(lon, "units", None) != "degrees_east"
                or flag.dtype.kind not in "iu" or chl.dtype.kind != "f"
                or any(masks.get(k) != v for k, v in BAD_FLAGS.items())):
            raise ValueError("NOAA-21 chlorophyll units or quality flag definitions changed")
        clock = time[:]
        if np.ma.getmaskarray(clock).any() or not np.isfinite(clock[0]):
            raise ValueError("NOAA-21 chlorophyll is missing its observation time")
        sample = datetime.fromtimestamp(float(clock[0]), timezone.utc)
        if not start <= sample <= min(now, start + timedelta(minutes=2)):
            raise ValueError("NOAA-21 chlorophyll data time disagrees with the listed granule")
        yy, xx = lat[:, 0].filled(np.nan), lon[0, :].filled(np.nan)
        dy, dx = -np.diff(yy), np.diff(xx)
        if (not (np.isfinite(yy).all() and np.isfinite(xx).all()) or not (-90 <= yy[-1] < yy[0] <= 90)
                or not (-180 <= xx[0] < xx[-1] <= 180) or not np.all((.004 < dy) & (dy < .009))
                or not np.all((.004 < dx) & (dx < .009))):
            raise ValueError("NOAA-21 chlorophyll geolocation axes changed")
        yi, xi = np.flatnonzero((south <= yy) & (yy <= north)), np.flatnonzero((west <= xx) & (xx <= east))
        if not (len(yi) and len(xi)):
            raise ValueError("NOAA-21 chlorophyll granule has no cells inside the region")
        if len(yi) * len(xi) > 250_000:
            raise ValueError("Region exceeds the NOAA-21 chlorophyll grid budget")
        rows, cols = (slice(int(idx[0]), int(idx[-1])+1, stride) for idx in (yi, xi))
        yy, xx = yy[rows], xx[cols]
        if (not np.array_equal(lat[rows, cols].filled(np.nan), np.broadcast_to(yy[:, None], (yy.size, xx.size)))
                or not np.array_equal(lon[rows, cols].filled(np.nan), np.broadcast_to(xx[None, :], (yy.size, xx.size)))):
            raise ValueError("NOAA-21 chlorophyll crop is not a rectilinear grid")
        values, flags = (v[0, 0, rows, cols] for v in (chl, flag))
        mask = np.ma.getmaskarray(flags) | ((flags.data & sum(BAD_FLAGS.values())) != 0)
        values = values.filled(np.nan)
        valid = ~mask & np.isfinite(values) & (values >= .001) & (values <= 100)
        if not keep_empty and not valid.any():
            return None
        stamp = sample.isoformat(timespec="seconds").replace("+00:00", "Z")
        samples = [{"time": stamp, "latitude": round(float(y), 6), "longitude": round(float(x), 6),
                    "chlorophyll": round(float(values[i, j]), 5) if valid[i, j] else None}
                   for i, y in enumerate(yy) for j, x in enumerate(xx)]
        return {"kind": "chlorophyll", "sample_at": stamp, "samples": samples, "valid_cells": int(valid.sum()),
                "total_cells": len(samples), "title": TITLE, "dataset": key, "stride": stride,
                "units": {"chlorophyll": "mg m-3"}, "license": "NOAA public data; attribute NOAA CoastWatch",
                "native_resolution_degrees": [round(float(dy.max()), 6), round(float(dx.max()), 6)]}


def fetch(client, bounds, *, stride=1):
    """Try the newest first; a cloud/footprint gap may use an older in-window granule, still dated."""
    from .noaa_chlorophyll import _bounds

    box = _bounds(bounds)
    catalog, granules = _recent(client)
    newest = None
    for start, key in granules:
        url = f"{BASE}/{key}"
        data = _read(client.get(url, as_binary=True), box, key, start, client.now, stride, keep_empty=newest is None)
        if data is None:
            continue
        data.update(query_url=url, catalog_url=catalog, requested_bounds=bounds)
        if data["valid_cells"]:
            return data
        newest = data
    assert newest is not None  # first granule also supplies an explicitly empty result
    return newest
