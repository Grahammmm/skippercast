"""Bounded daily collection. No credentials, private logs, or delivery adapters."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from functools import lru_cache
import hashlib
import json
import os
import re
import threading
import time
from urllib.parse import quote, urlencode, urlsplit
from zoneinfo import ZoneInfo

from .. import http

from . import noaa21_chlorophyll, parsers
from ..forecast import local as forecast_local
from .regulations import regulatory_snapshot, watch_jobs
from .settings import settings, previous_for_region
from ..platform.contracts import public_url
from ..util.time import stamp

UA = http.USER_AGENT
# 5xx and 429 are retried (with backoff and Retry-After); other 4xx fail at once.
RETRY_STATUSES = frozenset(range(500, 600)) | {429}
ERDDAP = "https://coastwatch.pfeg.noaa.gov/erddap"
# USNO one-day sun and moon data (registry D0107); US Government work, no key, robots.txt absent (checked 2026-12-08).
USNO_ONEDAY = "https://aa.usno.navy.mil/api/rstt/oneday"
# CDIP real-time wave buoys (registry D0075): one network file of every station's last three days on CDIP THREDDS
# (no robots.txt, checked 2026-12-08; licence "redistributed and used without restriction"). The stations inside each
# region's bounds (primary "p1" deployments, from the file's metadata 2026-12-08); regions with none get no job.
CDIP_NETWORK = "https://thredds.cdip.ucsd.edu/thredds/dodsC/cdip/realtime/latest_3day.nc"
CDIP_SITES = {
    "morro-bay": ("076p1", "285p1"), "point-arguello-conception": ("071p1",), "humboldt-bay-cape-mendocino": ("168p1",),
    "point-reyes-pigeon": ("142p1",), "santa-cruz-monterey-bay": ("156p1",),
    "southern-california": ("028p1", "045p1", "067p1", "092p1", "100p1", "103p1", "153p1", "191p1", "201p1", "203p1",
                            "213p1", "215p1", "220p1", "262p1", "264p1", "271p1", "284p1"),
}
# USGS river gauges (registry D0099): instantaneous discharge and gage height from NWIS Water Services, one request per
# region for its gauges' last 24 h (US Government work, no key; waterservices.usgs.gov has no robots.txt, checked
# 2026-12-09 - the newer api.waterdata.usgs.gov disallows its OGC items path, so it is not used). Per region, the
# lowest active gauge on each stream reaching the sea in or just beside its bounds (USGS site service, 2026-12-09);
# a region with none gets no job. 11142010 (Avila Beach) serves stage only while its rating is developed. Draft
# regions (no daily feed yet: Santa Barbara Channel, San Pedro-Orange County, San Diego) are covered by southern-california.
USGS_IV = "https://waterservices.usgs.gov/nwis/iv/"
RIVER_SITES = {
    "morro-bay": ("11142010",), "big-sur-coast": ("11143000",), "monterey-point-sur": ("11143250",),
    "santa-cruz-monterey-bay": ("11152500", "11159500", "11160000", "11161000"),
    "point-reyes-pigeon": ("11162500", "11162570", "11162630", "11460151"), "bodega-point-reyes": ("11460600", "11460750"),
    "point-arena-bodega": ("11467000", "11467510"), "fort-bragg-point-arena": ("11468000", "11468500"),
    "humboldt-bay-cape-mendocino": ("11469000", "11477000", "11481000"), "trinidad-klamath": ("11481200", "11482500", "11530500"),
    "crescent-city": ("11532500",), "point-arguello-conception": ("11120600", "11134000"),
    "southern-california": ("11118500", "11119500", "11119770", "11120520", "11078000", "11046530", "11042000", "11046000",
                            "11023000"),
}
# Monthly climate indices (Fish Brain intake): job id -> URL. D0113 NOAA NCEI ERSST v6 PDO, the file the NCEI PDO page
# names as its source (13 KB plain text, US Government work, no key; www.ncei.noaa.gov/robots.txt disallows /data* and
# /orders*, not /pub/, checked 2026-12-09). Statewide, so every region reads the same file once a day.
CLIMATE_INDICES = {"climate-pdo": "https://www.ncei.noaa.gov/pub/data/cmb/ersst/v5/v6/index/ersst.v6.pdo.dat"}
# CalHABMAP pier and bay sampling (registry D0063): weekly phytoplankton, chlorophyll and domoic acid, one SCCOOS ERDDAP
# dataset per site (erddap.sccoos.org has no robots.txt, checked 2026-12-09; the CeNCOOS mirror disallows ERDDAP queries).
# Per region, the CalHABMAP sites inside its bounds (SCCOOS search, 2026-12-09). A site paused for a while stays listed
# beside an active one and the intake withholds its old sample; regions whose only sites stopped in spring 2026
# (bodega-point-reyes: Bodega and Tomales Bay; humboldt-bay-cape-mendocino; trinidad-klamath) get no job, since a
# source stale every day would mark their whole daily feed degraded (as for prediction-only tide stations). One small
# request per site per day (its newest sample only).
HAB_ERDDAP = "https://erddap.sccoos.org/erddap/tabledap/HABs-"
HAB_SITES = {
    "morro-bay": ("CalPolyPier", "MorroBayFrontBay", "MorroBayBackBay"),
    "santa-cruz-monterey-bay": ("SantaCruzWharf", "MontereyWharf"), "monterey-point-sur": ("MontereyWharf",),
    "southern-california": ("StearnsWharf", "SantaMonicaPier", "NewportBeachPier", "ScrippsPier"),
}
# California IFCB network (registry D0065): Imaging FlowCytobot particle concentration at piers and moorings, from the
# WHOI IFCB dashboard's public API (ifcb.caloos.org, no key, robots.txt 404 checked 2026-12-09). Per region, the
# dashboard datasets whose bins lie inside its bounds (bin positions read 2026-12-09). Sites upload in bursts (gaps of up
# to 10 days in Oct-Dec 2026), so the job reads 14 days; a site paused longer stays listed beside an active one and the
# intake withholds it. Left out: trinidad-pier-ifcb-162 (12 days of data in 60; alone in trinidad-klamath its source
# would be stale most days and mark that daily feed degraded), cal-poly-humboldt-hioc and san-francisco-pier-17 (stopped
# 2024 and 2021), cruise datasets. Per site one small newest-bin GET, plus one series GET only when that bin is in the
# window. Morro Bay has no IFCB site. The reads are published in the public daily data branch with their source credit
# (owner approved 2026-12-09; data-rights register row ifcb-caloos).
IFCB_API = "https://ifcb.caloos.org/api/"
IFCB_SITES = {
    "santa-cruz-monterey-bay": ("santa-cruz-municipal-wharf", "mbari-power-buoy"),
    "bodega-point-reyes": ("bodega-marine-lab",),
    "southern-california": ("newport-beach-pier", "stearns-wharf", "scripps-pier-ifcb-158", "scripps-pier-ifcb-183",
                            "del-mar-mooring"),
}
# TECK.net daily dock totals; the fleet teck-reports adapter reads the same sites' boat pages.
TECK_DOCK_TOTALS = "https://www.socalfishreports.com/dock_totals/boats.php?date="
# Region tide stations where NOAA CO-OPS serves observed water level (checked 2026-12-08; the others are prediction-only).
WATER_LEVEL_STATIONS = frozenset({"9410170", "9410660", "9411340", "9412110", "9413450", "9418767", "9419750"})
# NWS Coastal Waters Forecast text per marine zone (registry D0086; tgftp has no robots.txt, checked 2026-12-09). The
# region marine zones with a CWF zone file (all 23 served on 2026-12-09); a zone not listed gets no job.
CWF_URL = "https://tgftp.nws.noaa.gov/data/forecasts/marine/coastal/pz/{}.txt"
CWF_ZONES = frozenset(f"PZZ{n}" for n in (356, 376, 450, 455, 470, 475, 535, 540, 545, 560, 565, 570, 571, 575, 576, 645,
                                          650, 655, 670, 673, 676, 740, 745))
# NOAA HRRR 3 km winds (registry D0090): 10 m wind and surface gust from the NOMADS grib filter (filter_hrrr_2d; no key,
# nomads.ncep.noaa.gov has no robots.txt, checked 2026-12-09; NOMADS OPeNDAP is retired, SCN 25-81). One statewide subset
# per step covers every region's forecast points; it is read once per process and shared by every region, so a daily
# run makes 29 sequential requests of ~0.5 MB. The cycle is the newest 00/06/12/18 UTC run whose 48 h step is posted
# (NOMADS answers "Request for Future Data" until then), read hourly to 18 h (the fishing day: wind shifts and the
# afternoon sea breeze fall between 3-hourly steps), then 3-hourly to 48 h so one daily read covers the day after it.
HRRR_FILTER = "https://nomads.ncep.noaa.gov/cgi-bin/filter_hrrr_2d.pl"
HRRR_PAGE = "https://nomads.ncep.noaa.gov/gribfilter.php?ds=hrrr_2d"
HRRR_BOX = {"leftlon": -125, "rightlon": -117, "toplat": 42.2, "bottomlat": 32.3}  # every region forecast point inside
HRRR_STEPS = tuple(range(0, 18)) + tuple(range(18, 49, 3))
_HRRR_READS = {}  # newest synoptic cycle tried -> (cycle, files, receipts) or the error, for this process
_HRRR_LOCK = threading.Lock()
# NOAA CoastWatch blended sea level anomaly (registry D0307): daily, 0.25 degree, ~2 days behind. coastwatch.noaa.gov's
# robots.txt disallows /erddap/; read under the owner's 2026-12-10 yes for public US-government ERDDAP data through
# erddap_polite (at most 1 request per 5 s per host, contact user agent, 429/503 back-off, metadata read once per run).
# Per region the cells around its box (two small requests). Own kind: no brief reads it.
SSH_ANOMALY = {"dataset": "noaacwBLENDEDsshDaily", "variables": ["sla"], "stride": 1,
               "base_url": "https://coastwatch.noaa.gov/erddap"}
# The rest of the CoastWatch ERDDAP batch (registry D0001, D0005, D0006, D0009, D0177, D0044), read the same way under
# the same yes: per region the newest grid around its box, strided to about 0.04-0.05 degree (one small request per
# region; the metadata once per run). ACSPO and GOES cells keep SST and fronts only at quality_level 5 (best); MUR SST
# only on open sea. Own kinds: no brief reads them. Job id -> (name, max age in hours, grid config).
ERDDAP_BATCH = {
    "mur-sst": ("NASA JPL MUR SST, daily 0.01 degree (CoastWatch ERDDAP)", 72,
                {"dataset": "jplMURSST41", "variables": ["analysed_sst", "analysis_error", "mask"], "stride": 4,
                 "base_url": ERDDAP}),  # also the map's backup temperature (habitat_dynamics.py), which needs the error
    "acspo-sst": ("NOAA ACSPO L3S-LEO SST and thermal fronts, daily 0.02 degree (CoastWatch ERDDAP)", 72,
                  {"dataset": "noaacwLEOACSPOSSTL3SnrtCDaily",
                   "variables": ["sea_surface_temperature", "sst_front_position", "quality_level"], "stride": 2,
                   "base_url": SSH_ANOMALY["base_url"]}),  # coastwatch.pfeg redirects its grid reads there
    "goes-sst": ("NOAA GOES-West hourly SST and thermal fronts, 0.02 degree (CoastWatch ERDDAP)", 12,
                 {"dataset": "goes_west", "variables": ["sea_surface_temperature", "sst_front_position", "quality_level"],
                  "stride": 2, "base_url": ERDDAP}),
    "mur-fronts": ("MUR SST frontal edges and gradient, US West Coast daily (CoastWatch ERDDAP)", 120,
                   {"dataset": "erdMurFront41USWest", "variables": ["magnitude_gradient", "edges"], "stride": 4,
                    "base_url": ERDDAP}),
    "sardine-habitat": ("NOAA Pacific sardine potential habitat, daily (CoastWatch ERDDAP)", 96,
                        {"dataset": "sardine_habitat_modis_v2", "variables": ["potential_habitat_probability"],
                         "stride": 2, "base_url": ERDDAP}),
    # D0044: the freshest free no-key chlorophyll. The near-real-time copy runs about 3 days behind (the science-quality
    # copy about 10, with its newest days all cloud over the pilot boxes on 2026-12-10), so a 120 h window. The anomaly
    # is signed (below the 61-day composite is negative, kept); fill, out-of-range and cloud cells are null, and an
    # all-cloud day is "missing", never 0.
    "chl-anomaly": ("NOAA-20 VIIRS chlorophyll-a anomaly (daily minus 61-day composite), near real time, 2 km "
                    "(CoastWatch ERDDAP)", 120,
                    {"dataset": "noaacwN20VIIRSchlanomdifDaily", "variables": ["chlor_a_diff"], "stride": 2,
                     "base_url": SSH_ANOMALY["base_url"]}),
}
# CeNCOOS ERDDAP moorings (registry D0026 Del Mar, D0147 Bodega Marine Laboratory seawater intake), read under the same
# yes (erddap.cencoos.org's robots.txt disallows ERDDAP queries) through erddap_polite: one small tabledap CSV of the
# mooring's last window per region that holds it. Job id -> (dataset, name, variables, window hours, max age hours).
# Del Mar posts a daily profile about 2-3 days late (newest 2026-12-08 00Z on 12-10); BML posts every 10 minutes.
# Left out: D0019 MBARI M1 (org_mbari_m1): CeNCOOS answers 500 "Currently unknown datasetID" from its upstream
# (erddap.sensors.axds.co) and its newest sample is 2026-12-02, checked 2026-12-10; its historic dataset ended 2024-06.
CENCOOS_TABLEDAP = "https://erddap.cencoos.org/erddap/tabledap/"
MOORINGS = {
    "mooring-del-mar": ("del-mar-mooring-1", "Del Mar mooring temperature and salinity profile (CeNCOOS ERDDAP)",
                        ("temperature", "salinity"), 7 * 24, 120),
    "mooring-bml": ("bodega-bay-bml_wts", "Bodega Marine Laboratory seawater intake water quality (CeNCOOS ERDDAP)",
                    ("temperature", "salinity", "chlorophyll"), 24, 12),
}
# The published daily regions whose bounds hold each mooring (checked 2026-12-10).
MOORING_REGIONS = {"southern-california": ("mooring-del-mar",), "san-diego": ("mooring-del-mar",),
                   "bodega-point-reyes": ("mooring-bml",)}
# IOOS Glider DAC (registry D0018): gliders.ioos.us's robots.txt disallows ERDDAP queries; read under the same yes
# through erddap_polite. Per
# region: the DAC's dataset index (one URL for the whole coast, read once per run), then for at most eight deployments
# whose track overlaps the region and that surfaced in the last GLIDER_MAX_AGE hours, their last 12 h of rows (one URL
# per deployment, read once per run), keeping each glider's newest profile inside the region. About 10 gliders were
# active off California on 2026-12-10 (Spray, Slocum), most regions north of Point Arena had none. Own kind.
GLIDER_MAX_AGE = 24  # hours; 0 turns the job off


def glider_loader(bounds, now):
    def load(client):
        found = parsers.glider_deployments(client.get(parsers.glider_index_url(now, GLIDER_MAX_AGE)), bounds, now,
                                           GLIDER_MAX_AGE)
        profiles, skipped, failed = [], [], []
        for dataset, newest in found:
            try:
                profile = parsers.glider_profile(client.get(parsers.glider_rows_url(dataset, newest)), dataset,
                                                 bounds, now)
            except Exception as error:  # one glider's failed read leaves the others
                reason = f"{type(error).__name__}: {str(error)[:160]}"
                skipped.append({"dataset": dataset, "reason": reason})
                failed.append(f"{dataset} ({reason})")
                continue
            if profile:
                profiles.append(profile)
            else:
                skipped.append({"dataset": dataset, "reason": "no profile with readings inside the region"})
        if failed and not profiles:  # one of these may be the glider in the region: a failed read, not an empty sea
            raise ValueError("Gliders that could not be read: " + "; ".join(failed))
        return parsers.gliders(profiles, skipped)
    return load


BOUNDS = {"latitude": [34.95, 35.7], "longitude": [-121.95, -120.7]}
DATASETS = {
    "sst": ("jplMURSST41", ["analysed_sst", "analysis_error", "mask"], 5, 72),
    "chlorophyll": ("erdMH1chla1day_R2022NRT", ["chlorophyll"], 1, 96),
    "currents": ("ucsdHfrW6", ["water_u", "water_v", "number_of_sites", "hdop"], 1, 12),
}
# SkipperCast's own NOAA/ECMWF forecast tiles (skippercast.forecast) replace the
# Open-Meteo API; responses keep Open-Meteo's shape so every consumer is unchanged.
MODEL_META = {model: forecast_local.meta_url(model)
              for model in ("gfs_global", "ecmwf_ifs025", "ncep_gfswave016", "ecmwf_wam")}
POINTS = [("Point Estero", 35.45, -121.02), ("Estero Bay", 35.36, -120.94),
          ("Point Buchon", 35.24, -120.94), ("Off Avila", 35.1, -120.82),
          ("Offshore central", 35.3, -121.5)]


def age_hours(value, now):
    try:
        return (now - datetime.fromisoformat(value.replace("Z", "+00:00"))).total_seconds() / 3600
    except (AttributeError, ValueError, TypeError):
        return None


def run_id(environ=None):
    """The run that produced a feed: a build of our own computers (skippercast.feed_host), a GitHub Actions run, or "local"."""
    environ = os.environ if environ is None else environ
    return (environ.get("FEED_RUN_ID") or environ.get("GITHUB_RUN_ID") or "").strip() or "local"


def publication(environ=None):
    """Fields every published latest.json carries so the public copy can be traced
    to the run that wrote it (scripts/verify_published_feed.py checks them)."""
    return {"published_at": stamp(), "run_id": run_id(environ)}


@lru_cache(maxsize=noaa21_chlorophyll.MAX_GRANULES + 1)
def _noaa21_response(session, now, url, limit):
    # The regional publisher shares one run clock. Reuse the bounded bytes and
    # original HTTP receipt across regions, never across cycles or for other hosts.
    return session.get(url, timeout=25, max_bytes=limit, attempts=2, retry_statuses=RETRY_STATUSES,
                       allowed_hosts=(noaa21_chlorophyll.HOST,), follow_redirects=False)


@lru_cache(maxsize=4)
def _statewide_response(session, now, url):
    # A slow file that is the same for every region: read once per run, its receipt repeated in each region's row.
    # A failed read is not kept, so the next region asks again (inside the failure budget below).
    return session.get(url, timeout=25, max_bytes=5_000_000, attempts=2, retry_statuses=RETRY_STATUSES)


class Client:
    """Bounded source reads for one collected source; `requests` holds one receipt per attempt.

    Transport, redirects, address checks, retries and size limits come from the
    shared `skippercast.http.Session`; this class keeps the collector's contract
    (what is retried, byte limits, content checks) and its receipt shape.
    """

    def __init__(self, now, session=None, cache=...):
        self.now = now
        self.requests = []
        self.session = session if session is not None else http.default_session()
        self.cache = cache  # ... keeps the session's own conditional-GET cache
        self.optional = False  # set by `source`; only the daily run's time limits read it
        self.out_of_time = None  # the refusal of an optional read past the run's time limit; `source` reads it

    def _record(self, url, receipt, error=None):
        """Append one receipt row per attempt; returns the last row."""
        rows = []
        for entry in receipt.history:
            row = {"url": url, "attempt": entry["attempt"], "retrieved_at": entry["started_at"]}
            if entry.get("status") is not None:
                row["http_status"] = entry["status"]
            if entry.get("elapsed_ms") is not None:
                row["elapsed_ms"] = entry["elapsed_ms"]
            if entry.get("error_class"):
                row["error_class"] = entry["error_class"]
                detail = entry.get("error") or (f"HTTP {entry['status']}" if entry.get("status") else "")
                row["error"] = f"{entry['error_class']}: {detail[:220]}"
            rows.append(row)
        if not rows:  # refused before any attempt
            rows.append({"url": url, "attempt": 1, "retrieved_at": stamp()})
        last = rows[-1]
        if error is not None:
            last.update(error=f"{type(error).__name__}: {str(error)[:220]}",
                        error_class=getattr(error, "error_class", type(error).__name__))
        else:
            last.update(http_status=receipt.status, http_date=receipt.http_date, final_url=receipt.final_url,
                        content_type=receipt.content_type, last_modified=receipt.last_modified,
                        bytes=receipt.bytes, sha256=receipt.sha256, elapsed_ms=receipt.elapsed_ms)
            last.pop("error_class", None)
            last.pop("error", None)
            if receipt.compressed_bytes is not None:
                last["compressed_bytes"] = receipt.compressed_bytes
            if receipt.from_cache:
                last["from_cache"] = True
        self.requests.extend(rows)
        return last

    def get(self, url, as_json=False, as_pdf=False, as_binary=False, max_bytes=None):
        public_url(url)
        endpoint = urlsplit(url)
        coastwatch = endpoint.hostname == 'coastwatch.pfeg.noaa.gov'
        limit = max_bytes or (35_000_000 if as_pdf else 5_000_000)
        # Server errors and throttling are retried; CoastWatch also answers bursts with 403.
        retry = RETRY_STATUSES | ({403} if coastwatch else set())
        options = {"timeout": 25, "attempts": 3 if coastwatch else 2} | ({} if self.cache is ... else {"cache": self.cache})
        run = _RUNS.get(self.now)
        if run:
            try:
                options |= run.terms(endpoint.hostname, self.optional)
            except RuntimeError as error:
                if self.optional:
                    self.out_of_time = error
                raise
        began = _clock()
        try:
            if endpoint.netloc == noaa21_chlorophyll.HOST and self.cache is ...:
                if as_binary and noaa21_chlorophyll.KEY.fullmatch(endpoint.path.removeprefix('/')):
                    limit = noaa21_chlorophyll.MAX_FILE_BYTES
                response = _noaa21_response(self.session, self.now, url, limit)
            elif url in CLIMATE_INDICES.values() and self.cache is ...:
                response = _statewide_response(self.session, self.now, url)
            else:
                response = self.session.get(
                    url, headers={"Accept": "application/json" if as_json else "*/*", "Accept-Encoding": "gzip"},
                    max_bytes=limit, retry_statuses=retry, **options)
        except http.SourceError as error:
            if run and not self.optional:
                run.lost(endpoint.hostname, _clock() - began)
            self._record(url, error.receipt or http.Receipt(url=url), error)
            raise
        if run and not self.optional:
            run.answered(endpoint.hostname)
        record = self._record(url, response.receipt)
        try:
            body = response.body
            if not body.strip():
                raise ValueError("Empty response")
            if as_binary:
                result = body
            elif as_pdf:
                if not body.startswith(b"%PDF-"):
                    raise ValueError("Expected an official PDF; received another content type")
                result = {"content_sha256": hashlib.sha256(body).hexdigest(),
                          "normalization": "pdf-bytes-v1",
                          "interpretation": "manual review required", "permission_to_fish": None}
            else:
                text = body.decode("utf-8")
                result = json.loads(text) if as_json else text
            if isinstance(result, dict) and result.get("error"):
                raise ValueError("Provider returned an error response")
        except Exception as error:
            record["error"] = f"{type(error).__name__}: {str(error)[:220]}"
            raise
        return result


def http_cache():
    """The conditional-GET cache the collector reads through: the process-wide session's
    (``SKIPPERCAST_HTTP_CACHE``; None when caching is off).

    TECK.net pages are fetched by the daily dock-totals jobs below and by the fleet
    ``teck-reports`` adapter; both go through this one cache, so there is one TECK.net
    cache directory (design section 6, "Relationship to the existing reports pipeline").
    """
    return http.default_session().cache


def client_factory(session=None, cache=...):
    """Build ``Client``s the way ``source`` does, optionally over another session.

    ``session`` is anything with ``skippercast.http.Session.get``'s signature (the fleet
    passes its ``FleetSession``, which adds the allowlist, robots.txt and off-limits
    rules on top of a ``Session``); ``cache`` replaces that session's cache for each
    request (pass ``http_cache()`` to share the collector's). With no arguments this
    is ``Client`` over the default session.
    """
    return lambda now: Client(now, session=session, cache=cache)


def source(ident, name, kind, url, max_age, loader, now, previous=None, client_factory=Client):
    client = client_factory(now)
    client.optional = kind in OPTIONAL_KINDS
    result = {"id": ident, "name": name, "kind": kind, "url": url, "checked_at": stamp(now),
              "max_age_hours": max_age, "status": "failed", "data": None}
    try:
        data = loader(client)
        # A loader that lists what it could not read (gliders, HAB and IFCB sites) returns what it had when time ran out.
        out_of_time = getattr(client, "out_of_time", None)
        if out_of_time is not None:
            raise out_of_time
        # Loader output stays provisional until every post-load check has passed.
        fresh = dict(data=data, status="ok", last_success_at=stamp(), data_retrieved_at=stamp())
        sample = data.get("sample_at") or data.get("issued_at")
        if sample:
            age = age_hours(sample, now)
            if age is None or age < -1 or age > max_age:
                fresh.update(status="stale", issue="Source time is outside this product's freshness window")
        if data.get("total_cells") and data.get("valid_cells") == 0:
            fresh.update(status="missing", issue="No usable cells in this regional grid; no gap filling applied")
        if kind == "glider" and not data.get("gliders"):
            fresh.update(status="missing", issue="No recent glider profile inside this region")
        if kind in ("page-watch", "pdf-watch"):
            new_hash = data["content_sha256"]
            old_hash = (previous or {}).get("data", {}).get("content_sha256") if (previous or {}).get("data") else None
            fresh["changed_since_previous"] = old_hash != new_hash if old_hash else None
        result.update(fresh)
    except Exception as error:
        for key in ("last_success_at", "data_retrieved_at", "changed_since_previous"):
            result.pop(key, None)
        result.update(status="failed", data=None)
        result["issue"] = f"{type(error).__name__}: {str(error)[:220]}"
        prior = previous or {}
        old = prior.get("data")
        if kind == "grid" and ident == "chlorophyll":
            # The daily chlorophyll fallback keeps the prior sample only while its observation
            # time is inside this product's window (not its retrieval time). An expired, missing
            # or unreadable sample stays failed with no data; the historical success is kept.
            if prior.get("last_success_at"):
                result["last_success_at"] = prior["last_success_at"]
            age = age_hours(old.get("sample_at") or old.get("issued_at"), now) if isinstance(old, dict) else None
            if age is None or age < -1 or age > max_age:
                old = None
        if old:
            result.update(status="retained", data=old, last_success_at=prior.get("last_success_at"),
                          data_retrieved_at=prior.get("data_retrieved_at"))
    result["requests"] = client.requests
    return result


# One daily run collects every region in turn inside a 25-minute job, and publishes only at the end. An optional layer
# whose host is slow or erroring is asked again by each region: on 2026-12-17 (the PDO index) and 2026-12-21 (CoastWatch
# ERDDAP) that used up the job, so no forecast, tide or advisory was published either. So once an optional source's
# failed reads have taken this many seconds in one run, the remaining regions keep its last good copy without asking.
# Successful reads never count, and the forecast, buoy, tide, advisory, rule and boundary sources are always asked.
# 60 s: one timed-out read (two 25 s tries) is forgiven, a second or one long hang is not.
OPTIONAL_FAILURE_SECONDS = 60.0
OPTIONAL_KINDS = frozenset({"grid", "astronomy", "wave-buoy", "river-gauge", "climate-index", "hab-sampling",
                            "ifcb-imaging", "ssh-anomaly", "mooring", "glider", *ERDDAP_BATCH})
_FAILED_SECONDS = {}  # (run clock, source id) -> seconds its failed reads have taken; regions of a run share the clock
_FAILED_LOCK = threading.Lock()
_clock = time.monotonic
# Two more limits for that run; only `begin_run` turns them on. On 2026-12-22 the PDO index answered every region, but so
# slowly that the job had 2 minutes left. So 12 minutes into collection the optional sources of the remaining regions keep
# their last copy. A normal collection takes 9 to 11 minutes, and publishing needs up to 6 more after it.
OPTIONAL_RUN_SECONDS = 12 * 60.0
# The other sources are asked in every region, so one host that hangs could take the run with it (the fishing rules site
# alone: 282 reads). Once a host's failed reads have taken HOST_FAILURE_SECONDS it gets one short try per
# HOST_RETRY_SECONDS, and its sources keep their last copy in between, as after a failed read. One answer ends that.
HOST_FAILURE_SECONDS, HOST_RETRY_SECONDS, HOST_RETRY_TIMEOUT = 60.0, 120.0, 10


class _Run:
    """The time one daily run has used, and the hosts it is waiting for."""

    def __init__(self):
        self.began, self.lock, self.hosts = _clock(), threading.Lock(), {}  # host -> [seconds lost, when to try again]

    def terms(self, host, optional):
        """Request options for one read now, or RuntimeError when it is not to be asked."""
        if optional:
            if _clock() - self.began >= OPTIONAL_RUN_SECONDS:
                raise RuntimeError(f"Not asked: optional sources stop {OPTIONAL_RUN_SECONDS / 60:.0f} minutes into a run")
            return {}
        with self.lock:
            lost, again = self.hosts.get(host, (0.0, 0.0))
            if lost < HOST_FAILURE_SECONDS:
                return {}
            if _clock() < again:
                raise RuntimeError(f"Not asked: failed reads of {host} already took {lost:.0f} s in this run")
            self.hosts[host] = [lost, _clock() + HOST_RETRY_SECONDS]  # this read is the try; the others wait for it
            return {"timeout": HOST_RETRY_TIMEOUT, "attempts": 1}

    def lost(self, host, seconds):
        with self.lock:
            self.hosts[host] = [self.hosts.get(host, (0.0, 0.0))[0] + seconds, _clock() + HOST_RETRY_SECONDS]

    def answered(self, host):
        with self.lock:
            if self.hosts.get(host, (0.0, 0.0))[0] >= HOST_FAILURE_SECONDS:
                del self.hosts[host]


_RUNS = {}  # run clock -> _Run


def begin_run(now):
    """Start the time limits for a run over all regions, which share the clock `now`."""
    _RUNS[now] = _Run()


def budgeted(read, ident, kind, now):
    """``read(skip)`` for one source; an optional source past its failure budget in this run is read with a ``skip``
    loader, which raises before any request, so ``source`` keeps the last good copy and says why."""
    if kind not in OPTIONAL_KINDS:
        return read(None)
    key = (now, ident)
    with _FAILED_LOCK:
        spent = _FAILED_SECONDS.get(key, 0.0)
    if spent >= OPTIONAL_FAILURE_SECONDS:
        def skip(_client):
            raise RuntimeError(f"Not asked: failed reads of this source already took {spent:.0f} s in this run")
        return read(skip)
    started = _clock()
    result = read(None)
    if result["status"] in ("failed", "retained"):  # source() sets these only when the read or its checks raised
        with _FAILED_LOCK:
            _FAILED_SECONDS[key] = _FAILED_SECONDS.get(key, 0.0) + _clock() - started
    return result


def second_look(row, read, now):
    """The row of a watched page, read once more when the site answered (HTTP 200) with something else than that page.

    On 2026-12-26 wildlife.ca.gov gave one identical stand-in page for all 12 rule pages of a region within a second,
    and that region's rules read "unavailable" until the next run. A read that fails is not repeated here (the client
    already tried twice), nor is any page late in a run. Both reads stay in ``requests``; only a page that passes every
    check replaces the row, so a second stand-in leaves the last good copy and the warning."""
    asked, limits = row.get("requests") or [], _RUNS.get(now)
    if (row["kind"] != "page-watch" or row["status"] not in ("failed", "retained")
            or not asked or asked[-1].get("http_status") != 200
            or limits and _clock() - limits.began >= OPTIONAL_RUN_SECONDS):
        return row
    again = read()
    return {**(again if again["status"] == "ok" else row), "requests": asked + again["requests"]}


def legacy_chlorophyll_access_hold(_client):
    # CoastWatch excludes /thredds/ in robots.txt. Keep the scheduled feed
    # visibly degraded until a documented, permitted source is qualified.
    raise ValueError("Legacy NOAA chlorophyll access on hold pending a permitted source")


def grid_loader(kind, bounds=None, config=None):
    bounds = BOUNDS if bounds is None else bounds
    if config and config.get("adapter") == "noaa-ncss-sst":
        if kind != "sst": raise ValueError("NOAA NCSS adapter only supports SST")
        from .noaa_sst import fetch
        return lambda client: fetch(client, bounds)
    if config and config.get("adapter") == "noaa-ncss-chlorophyll":
        if kind != "chlorophyll": raise ValueError("NOAA NCSS chlorophyll adapter only supports chlorophyll")
        return legacy_chlorophyll_access_hold
    if config and config.get("adapter") == "noaa-s3-chlorophyll":
        if kind != "chlorophyll" or config.get("base_url") != noaa21_chlorophyll.BASE:
            raise ValueError("NOAA-21 S3 chlorophyll binding changed")
        # Keep the daily history envelope small; the live habitat tiles use native resolution.
        return lambda client: noaa21_chlorophyll.fetch(client, bounds, stride=3)
    if config and config.get("adapter") == "noaa-ncss-hfr":
        if kind != "currents": raise ValueError("NOAA NCSS HFR adapter only supports currents")
        from .noaa_hfr import fetch
        return lambda client: fetch(client, bounds)
    if config:
        dataset, variables, stride, base_url = config["dataset"], config["variables"], config["stride"], config["base_url"]
    else:
        dataset, variables, stride, _ = DATASETS[kind]
        base_url = ERDDAP
    def load(client):
        metadata_url = f"{base_url}/info/{dataset}/index.json"
        meta = parsers.erddap_metadata(client.get(metadata_url, True))
        query = parsers.erddap_query(meta, variables, bounds, stride)
        url = f"{base_url}/griddap/{dataset}.json?" + quote(query, safe=",:()")
        grid = parsers.erddap_grid(client.get(url, True), meta, variables, kind)
        grid.update(dataset=dataset, metadata_url=metadata_url, query_url=url, requested_bounds=bounds, stride=stride)
        return grid
    return load


def expected_units(wave):
    """One unit per requested hourly variable, as the sampler reports it for model_loader's params."""
    if wave:
        return {f"{p}_{q}": u for p in ("wave", "wind_wave", "swell_wave", "secondary_swell_wave")
                for q, u in (("height", "ft"), ("period", "s"), ("direction", "°"))}
    return {"wind_speed_10m": "kn", "wind_gusts_10m": "kn", "wind_direction_10m": "°", "visibility": "m",
            "precipitation": "mm", "temperature_2m": "°F", "cloud_cover": "%", "weather_code": "wmo code"}


def model_loader(model, points=None):
    points = POINTS if points is None else points
    wave = model in ("ecmwf_wam", "ncep_gfswave016")
    variables = ([f"{p}_{q}" for p in ("wave", "wind_wave", "swell_wave", "secondary_swell_wave")
                  for q in ("height", "period", "direction")] if wave else
                 ["wind_speed_10m", "wind_gusts_10m", "wind_direction_10m", "visibility", "precipitation", "temperature_2m", "cloud_cover", "weather_code"])
    params = {"latitude": ",".join(str(p[1]) for p in points), "longitude": ",".join(str(p[2]) for p in points),
              "hourly": ",".join(variables), "models": model, "forecast_days": 8, "timezone": "UTC",
              "timeformat": "unixtime", "cell_selection": "sea"}
    if wave:
        params["length_unit"] = "imperial"
    else:
        params.update(wind_speed_unit="kn", temperature_unit="fahrenheit")
    url = forecast_local.public_url(model, params)
    def load(client):
        meta = forecast_local.meta(model, client)
        initialized = meta.get("last_run_initialisation_time")
        if not isinstance(initialized, (float, int)):
            raise ValueError("Model initialization timestamp absent")
        data = forecast_local.sample(model, params, client, expected_cycle=initialized)
        data = data if isinstance(data, list) else [data]
        if len(data) != len(points):
            raise ValueError("Forecast point count changed")
        # Match the guest feed's 0.35° per-axis bound: the sea sampler may report a
        # nearby grid cell, and two requests can legitimately resolve to the same cell.
        for index, (p, (_, lat, lon)) in enumerate(zip(data, points), start=1):
            if not isinstance(p, dict):
                raise ValueError(f"Forecast point {index} is not an object")
            for axis, requested, limit in (("latitude", lat, 90), ("longitude", lon, 180)):
                actual = p.get(axis)
                if not isinstance(actual, (int, float)) or isinstance(actual, bool) or not -limit <= actual <= limit:
                    raise ValueError(f"Forecast point {index} {axis} missing or invalid")
                if not requested - 0.35 <= actual <= requested + 0.35:
                    raise ValueError(f"Forecast point {index} {axis} too far from request")
            units, hourly = p.get("hourly_units", {}), p.get("hourly", {})
            times = hourly.get("time", [])
            if units.get("time") != "unixtime" or p.get("utc_offset_seconds") != 0 or not times or len(set(times)) != len(times):
                raise ValueError("Forecast time axis invalid")
            if any(len(hourly.get(v, [])) != len(times) for v in variables):
                raise ValueError("Forecast variable coverage mismatch")
            for var, unit in expected_units(wave).items():
                if units.get(var) != unit:
                    raise ValueError(f"Forecast units changed: {var} {units.get(var)!r}")
        return {"model": model, "sample_at": stamp(datetime.fromtimestamp(initialized, timezone.utc)),
                "meta": meta, "requested_points": [{"name": p[0], "latitude": p[1], "longitude": p[2]} for p in points],
                "points": data, "note": "SkipperCast forecast tiles built from NOAA and ECMWF open data; the app samples the same tiles."}
    return url, load


def hrrr_url(cycle, step):
    """The NOMADS grib-filter URL of one HRRR step: 10 m u/v, surface gust and land cover over `HRRR_BOX`."""
    return HRRR_FILTER + "?" + urlencode({
        "dir": f"/hrrr.{cycle:%Y%m%d}/conus", "file": f"hrrr.t{cycle:%H}z.wrfsfcf{step:02d}.grib2", "var_UGRD": "on",
        "var_VGRD": "on", "var_GUST": "on", "var_LAND": "on", "lev_10_m_above_ground": "on", "lev_surface": "on",
        "subregion": "", **HRRR_BOX})


def _hrrr_read(client, newest):
    for cycle in (newest, newest - timedelta(hours=6), newest - timedelta(hours=12)):
        try:  # the last step first: until it is posted NOMADS refuses it, and the older cycle is read instead
            last = client.get(hrrr_url(cycle, HRRR_STEPS[-1]), as_binary=True)
        except http.SourceError:
            continue
        files = {HRRR_STEPS[-1]: last}
        for step in HRRR_STEPS[:-1]:
            files[step] = client.get(hrrr_url(cycle, step), as_binary=True)
        receipts = [{"step": s, "url": hrrr_url(cycle, s), "bytes": len(b), "sha256": hashlib.sha256(b).hexdigest()}
                    for s, b in sorted(files.items())]
        return cycle, files, receipts
    raise ValueError(f"No HRRR cycle from {newest - timedelta(hours=12):%Y-%m-%dT%HZ} on has its {HRRR_STEPS[-1]} h step posted")


def hrrr_files(client, now):
    """(cycle, {step: GRIB2 bytes}, receipts) of the newest synoptic HRRR run with every step posted.

    Read once per process for every region (the subset is statewide); a failed read is kept too, so the other regions
    fail with its reason and NOMADS is not asked again.
    """
    newest = now.astimezone(timezone.utc).replace(minute=0, second=0, microsecond=0)
    newest -= timedelta(hours=newest.hour % 6)
    with _HRRR_LOCK:
        if newest not in _HRRR_READS:
            try:
                _HRRR_READS[newest] = _hrrr_read(client, newest)
            except Exception as error:
                _HRRR_READS[newest] = error
        result = _HRRR_READS[newest]
    if isinstance(result, Exception):
        raise ValueError(f"HRRR read failed: {type(result).__name__}: {str(result)[:160]}")
    return result


def hrrr_loader(points, now):
    def load(client):
        cycle, files, receipts = hrrr_files(client, now)
        data = parsers.hrrr_wind(files, cycle, points)
        data["files"] = receipts
        return data
    return load


def tide_source_name(tide_name):
    """Label the daily tide job once: one NOAA, one 'tide predictions', station qualifiers kept."""
    base, dot, qualifier = (tide_name or "").partition(" \u00b7 ")
    base = re.sub(r"\s+", " ", re.sub(r"\bNOAA\b", " ", base)).strip()
    base = re.sub(r"(?:\s+tide)?\s+predictions$", "", base, flags=re.I).strip() or base
    if dot and re.search(r"\breference\b", qualifier, re.I):
        return f"NOAA {base} tide predictions \u00b7 {qualifier.strip()}"
    return f"NOAA {base} reference tide predictions" + (f" \u00b7 {qualifier.strip()}" if dot else "")


def collect(now, previous=None, days=30, region_id="morro-bay"):
    config = settings(region_id)
    region = config["region"]
    previous = previous_for_region(previous, region_id)
    stations = region["stations"]
    west, south, east, north = region["bounds"]
    bounds = {"latitude": [south, north], "longitude": [west, east]}
    points = [(p["name"], p["latitude"], p["longitude"]) for p in region["forecast_points"]]
    old_sources = previous.get("sources", {})
    sources = {}
    local_day = now.astimezone(ZoneInfo(region["timezone"])).date()
    jobs = []
    for kind, request in config["grids"].items():
        jobs.append((kind, request["name"], "grid", request["documentation_url"],
                     request["max_age_hours"], grid_loader(kind, bounds, request)))
    for ident, station, spectral in [("buoy-"+stations["nearshore_buoy"], stations["nearshore_buoy"], False), ("buoy-"+stations["nearshore_buoy"]+"-swell", stations["nearshore_buoy"], True), ("buoy-"+stations["offshore_buoy"], stations["offshore_buoy"], False)]:
        url = f"https://www.ndbc.noaa.gov/data/realtime2/{station}.{'spec' if spectral else 'txt'}"
        jobs.append((ident, f"NOAA NDBC {station}" + (" swell components" if spectral else " observations"), "observation", url, 6,
                     lambda c, u=url, s=station, sp=spectral: parsers.ndbc(c.get(u), s, sp)))
    tide_params = {"product": "predictions", "application": "SkipperCast", "station": stations["tide"], "datum": "MLLW",
                   "begin_date": now.strftime("%Y%m%d"), "end_date": (now + timedelta(days=8)).strftime("%Y%m%d"),
                   "time_zone": "gmt", "units": "english", "interval": "hilo", "format": "json"}
    url = "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?" + urlencode(tide_params)
    jobs.append(("tides", tide_source_name(stations["tide_name"]), "prediction", url, 36, lambda c, u=url, s=stations["tide"], n=stations["tide_note"]: parsers.tides(c.get(u, True), s, n)))
    # Observed water level (registry D0094) at the same station, last 24 h, only where CO-OPS serves it (a
    # prediction-only station would fail daily and mark the feed degraded); its own kind keeps it out of buoy readers.
    if stations["tide"] in WATER_LEVEL_STATIONS:
        level_url = "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?" + urlencode({
            "product": "water_level", "application": "SkipperCast", "station": stations["tide"], "datum": "MLLW",
            "range": 24, "time_zone": "gmt", "units": "english", "format": "json"})
        jobs.append(("water-level", f"NOAA {stations['tide']} observed water level", "water-level", level_url, 6,
                     lambda c, u=level_url, s=stations["tide"]: parsers.water_level(c.get(u, True), s)))
    for zone in dict.fromkeys(region["marine_zones"].values()):
        url = f"https://api.weather.gov/alerts/active/zone/{zone}"
        jobs.append(("alerts-" + zone, "NWS " + zone + " advisories", "advisory", url, 36, lambda c, u=url: parsers.alerts(c.get(u, True))))
        # The zone's official forecast text (Fish Brain intake, D0086), periods dated in the region's zone; own kind.
        if zone in CWF_ZONES:
            cwf = CWF_URL.format(zone.lower())
            jobs.append(("coastal-forecast-" + zone, "NWS " + zone + " coastal waters forecast", "marine-forecast", cwf, 36,
                         lambda c, u=cwf, z=zone, tz=ZoneInfo(region["timezone"]): parsers.coastal_forecast(c.get(u), z, tz)))
    mpa_url = "https://services2.arcgis.com/Uq9r85Potqm3MfRV/arcgis/rest/services/biosds582_fpu/FeatureServer/0/query?" + urlencode({
        "where":"1=1", "geometry":",".join(str(v) for v in region["mpa"]["bounds"]),
        "geometryType":"esriGeometryEnvelope", "inSR":"4326", "spatialRel":"esriSpatialRelIntersects",
        "outFields":"NAME,FULLNAME,Type,CCR", "returnGeometry":"true", "outSR":"4326", "f":"geojson"})
    def mpa_read(client):
        data = client.get(mpa_url, True)
        if data.get("type") != "FeatureCollection" or data.get("exceededTransferLimit") or len(data.get("features", [])) < region["mpa"]["minimum_features"]:
            raise ValueError("Incomplete protected-area boundary response")
        if any(f.get("geometry", {}).get("type") not in ("Polygon", "MultiPolygon") or not isinstance(f.get("properties", {}).get("NAME"), str) for f in data["features"]):
            raise ValueError("Malformed protected-area geometry")
        return {"geojson": data, "checked_at": stamp(), "boundary_issue_time": None}
    jobs.append(("mpa-boundaries", "CDFW DS582 protected-area geometry", "boundaries", mpa_url, 36, mpa_read))
    if region.get('closure_check'):
        from hashlib import sha256
        closure_url=region['closure_check']['url']
        def closure_check(client):
            text=client.get(closure_url)
            if 'id_point' not in text or 'lat_dd' not in text: raise ValueError('Unexpected closure coordinate format')
            return {'sha256':sha256(text.encode('utf-8')).hexdigest(),'issue_time':None}
        jobs.append(('additional-closures','Reviewed NOAA closure coordinate file','boundaries',closure_url,36,closure_check))
    jobs.extend(watch_jobs(config['watches']))
    for model in config["model_ids"]:
        url, loader = model_loader(model, points)
        jobs.append(("model-" + model, model + " (SkipperCast NOAA/ECMWF tiles)", "forecast", url, 36, loader))
    # Sun and moon for the local day at the harbor (Fish Brain intake, D0107). USNO takes only a fixed offset, so each
    # UTC day the local day touches is read in UTC (tz=0) and the parser keeps the events between this day's local
    # midnights in the region's zone (exact on 23 h and 25 h DST days). Its own kind keeps it out of the brief readers.
    harbor = region.get("harbor") or {}
    lat, lon = harbor.get("latitude"), harbor.get("longitude")
    if all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in (lat, lon)):
        zone = ZoneInfo(region["timezone"])
        start, end = parsers.local_day_bounds(local_day, zone)
        urls = {d: USNO_ONEDAY + "?" + urlencode({"date": d.isoformat(), "coords": f"{lat:.4f},{lon:.4f}", "tz": "0"})
                for d in sorted({start.date(), (end - timedelta(microseconds=1)).date()})}
        jobs.append(("astronomy", f"USNO sun and moon at {harbor.get('name') or 'the harbor'}", "astronomy", next(iter(urls.values())), 25,
                     lambda c, u=urls, d=local_day, z=zone: parsers.astronomy({k: c.get(v, True) for k, v in u.items()}, d, z)))
    # CDIP wave buoys in the region (Fish Brain intake, D0075): the file's shape (.dds) sets the newest-6-h slice, its
    # metadata (.das) is checked for units and flags, then one ASCII read of that slice. Own kind: no brief reads it.
    if region_id in CDIP_SITES:
        def cdip(c, sites=CDIP_SITES[region_id]):
            query = parsers.cdip_query(c.get(CDIP_NETWORK + ".dds"))
            return parsers.cdip_buoys(c.get(CDIP_NETWORK + ".das"), c.get(CDIP_NETWORK + ".ascii?" + query), sites)
        jobs.append(("wave-buoys", "CDIP real-time wave buoys (Scripps)", "wave-buoy", CDIP_NETWORK + ".html", 6, cdip))
    # USGS river gauges in the region (Fish Brain intake, D0099): one request, last 24 h, discharge and stage. Own kind.
    if region_id in RIVER_SITES:
        sites = RIVER_SITES[region_id]
        river_url = USGS_IV + "?" + urlencode({"format": "json", "sites": ",".join(sites), "parameterCd": "00060,00065",
                                              "period": "P1D", "siteStatus": "all"})
        jobs.append(("river-gauges", "USGS river gauges (discharge and stage)", "river-gauge", river_url, 6,
                     lambda c, u=river_url, s=sites: parsers.river_gauges(c.get(u, True), s)))
    # Monthly PDO index (Fish Brain intake, D0113): the newest month's value is complete at month end and NCEI posts it a
    # few days later, so 45 days from month end covers a late posting. Own kind: no brief reads it.
    if "climate-pdo" in CLIMATE_INDICES:
        pdo_url = CLIMATE_INDICES["climate-pdo"]
        jobs.append(("climate-pdo", "NOAA NCEI PDO index (monthly)", "climate-index", pdo_url, 45 * 24,
                     lambda c, u=pdo_url: parsers.pdo_index(c.get(u))))
    # CalHABMAP sites in the region (Fish Brain intake, D0063): each site's newest sample. Weekly sampling plus the lab's
    # turnaround, so 21 days from the newest site's sample. A site whose read fails is listed, not fatal. Own kind.
    if region_id in HAB_SITES:
        def habs(c, sites=HAB_SITES[region_id]):
            texts = {}
            for site in sites:
                try:
                    texts[site] = c.get(HAB_ERDDAP + site + ".csv?" + parsers.HAB_QUERY)
                except Exception as error:
                    texts[site] = error
            return parsers.hab_sites(texts, now)
        jobs.append(("hab-sampling", "CalHABMAP pier and bay HAB sampling (SCCOOS)", "hab-sampling",
                     HAB_ERDDAP + HAB_SITES[region_id][0] + ".html", 21 * 24, habs))
    # California IFCB sites in the region (Fish Brain intake, D0065): each site's newest bin, then its last 14 days of bins
    # when that bin is inside them. A site whose read fails is listed, not fatal. Own kind: no brief reads it.
    if region_id in IFCB_SITES:
        def ifcb(c, sites=IFCB_SITES[region_id]):
            start = (now - timedelta(days=parsers.IFCB_WINDOW_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ")
            reads = {}
            for site in sites:
                # Only a failed read is per site; an answer whose shape changed fails the job (never misread).
                try:
                    latest = c.get(IFCB_API + "most_recent_bin?" + urlencode({"dataset": site}), True)
                except Exception as error:
                    reads[site] = error
                    continue
                series = None
                if parsers.ifcb_in_window(latest, now):
                    try:
                        series = c.get(IFCB_API + "time-series/concentration?" + urlencode(
                            {"dataset": site, "resolution": "bin", "start": start}), True)
                    except Exception as error:
                        reads[site] = error
                        continue
                reads[site] = (latest, series)
            return parsers.ifcb_sites(reads, now)
        jobs.append(("ifcb-imaging", "California IFCB network particle concentration (ifcb.caloos.org, SCCOOS)",
                     "ifcb-imaging",
                     IFCB_API + "most_recent_bin?" + urlencode({"dataset": IFCB_SITES[region_id][0]}),
                     parsers.IFCB_WINDOW_DAYS * 24, ifcb))
    # HRRR 3 km wind and gust at the region's forecast points (Fish Brain intake, D0090): one statewide read shared by
    # every region (hrrr_files). 48 h from the cycle, its last step. Own kind: no brief reads it.
    if HRRR_STEPS and points:
        jobs.append(("hrrr-wind", "NOAA HRRR 3 km wind forecast (NOMADS)", "hrrr-wind", HRRR_PAGE, HRRR_STEPS[-1],
                     hrrr_loader(points, now)))
    # CoastWatch sea level anomaly around the region's box (Fish Brain intake, D0307), through the polite ERDDAP session.
    from . import erddap_polite
    if SSH_ANOMALY:
        jobs.append(("ssh-anomaly", "NOAA CoastWatch sea level anomaly, daily 0.25 degree (ERDDAP)", "ssh-anomaly",
                     f"{SSH_ANOMALY['base_url']}/info/{SSH_ANOMALY['dataset']}/index.html", 96,
                     grid_loader("ssh-anomaly", bounds, SSH_ANOMALY), client_factory(erddap_polite.default_session())))
    for ident, (title, max_age, grid) in ERDDAP_BATCH.items():
        jobs.append((ident, title, ident, f"{grid['base_url']}/info/{grid['dataset']}/index.html", max_age,
                     grid_loader(ident, bounds, grid), client_factory(erddap_polite.default_session())))
    # CeNCOOS moorings in the region (Fish Brain intake, D0026, D0147), through the polite ERDDAP session. Own kind.
    for ident in MOORING_REGIONS.get(region_id, ()):
        dataset, title, variables, window, max_age = MOORINGS[ident]
        mooring_url = parsers.mooring_url(CENCOOS_TABLEDAP + dataset, variables, now, window)
        jobs.append((ident, title, "mooring", CENCOOS_TABLEDAP + dataset + ".html", max_age,
                     lambda c, u=mooring_url, d=dataset, v=variables: parsers.mooring(c.get(u), d, v, now),
                     client_factory(erddap_polite.default_session())))
    # IOOS Glider DAC profiles in the region (Fish Brain intake, D0018), through the polite ERDDAP session.
    if GLIDER_MAX_AGE:
        jobs.append(("gliders", "IOOS Glider DAC newest glider profiles (gliders.ioos.us ERDDAP)", "glider",
                     parsers.GLIDER_TABLEDAP + "allDatasets.html", GLIDER_MAX_AGE, glider_loader(bounds, now),
                     client_factory(erddap_polite.default_session())))
    def read_job(job):
        from .failover import station_chain, ordered_source
        if len(job) > 6:  # a job with its own client factory (the polite ERDDAP session)
            return budgeted(lambda skip: source(*job[:5], skip or job[5], now=now, previous=old_sources.get(job[0]),
                                                client_factory=job[6]), job[0], job[2], now)
        role = "tide" if job[0] == "tides" else next((r for r in ("nearshore_buoy", "offshore_buoy")
                if r in stations.get("roles", {}) and
                job[0] in ("buoy-" + stations[r], "buoy-" + stations[r] + "-swell")), None)
        if role not in stations.get("roles", {}):
            return budgeted(lambda skip: source(*job[:5], skip or job[5], now=now, previous=old_sources.get(job[0])),
                            job[0], job[2], now)
        def read_station(used, old):
            if role == "tide":
                params = {**tide_params, "station": used}
                url = "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?" + urlencode(params)
                def load(client):
                    note = stations["tide_note"] if used == stations["tide"] else (
                        f"NOAA {used} station-specific backup water-level predictions (MLLW). "
                        "Heights and times apply to this station. Not a local current, slack-water, "
                        "bottom-drift or entrance-clearance prediction.")
                    return parsers.tides(client.get(url, True), used, note)
            else:
                spectral = job[0].endswith("-swell")
                url = f"https://www.ndbc.noaa.gov/data/realtime2/{used}.{'spec' if spectral else 'txt'}"
                def load(client):
                    return parsers.ndbc(client.get(url), used, spectral)
            backup_name = (f"NOAA {used} tide predictions" if role == "tide" else
                           f"NOAA NDBC {used}" + (" swell components" if spectral else " observations"))
            return source(job[0], job[1] if used == stations[role] else backup_name,
                          job[2], url, job[4], load, now, old)
        return ordered_source(station_chain(stations, role), read_station, now, old_sources.get(job[0]))
    def run(job):
        row = read_job(job)
        if job[0] == "tides":
            from .failover import keep_good_tides, station_chain
            row = keep_good_tides(row, old_sources.get("tides"), station_chain(stations, "tide"), now)
        return row
    with ThreadPoolExecutor(max_workers=4) as pool:
        for result in pool.map(run, jobs):
            sources[result["id"]] = result
            kept = f" ({result['issue']})" if result["status"] == "ok" and result.get("issue") else ""
            print(f"{result['id']}: {result['status']}{kept}", flush=True)
    # Refetch the latest seven completed local dates for late corrections. Older
    # successful day facts are reused with their original retrieval timestamps.
    report_jobs = []
    for offset in range(1, days + 1) if config["report_ports"] else []:
        day = (local_day - timedelta(days=offset)).isoformat()
        ident = "catches-" + day
        old = old_sources.get(ident)
        if offset > 7 and old and old.get("status") == "ok" and old.get("data"):
            sources[ident] = {**old, "reused": True}
            continue
        url = TECK_DOCK_TOTALS + day
        report_jobs.append((ident, "Landing reports " + day, "charter-reports", url, 36,
                            lambda c, u=url, d=day: parsers.charter_reports(c.get(u), d, u, ports=config["report_ports"])))
    with ThreadPoolExecutor(max_workers=2) as pool:
        for result in pool.map(run, report_jobs):
            sources[result["id"]] = result
    # Last, so that a site's bad moment has passed.
    for job in jobs:
        row = second_look(sources[job[0]], lambda j=job: run(j), now)
        if row is not sources[job[0]]:
            sources[job[0]] = row
            print(f"{job[0]}: {row['status']} (second read)", flush=True)
    _without_listed_boats(sources)
    reports = [r for s in sources.values() if s["kind"] == "charter-reports" and s.get("data")
               for r in s["data"]["reports"]]
    snapshot = {"schema_version": 1, "generated_at": stamp(now), "completed_at": stamp(),
                **publication(),
                "schedule": {"cron": "17 4 * * *", "timezone": "America/Los_Angeles", "max_delay_hours": 36},
                "region_id": region_id, "scope": region["name"], "bounds": region["bounds"],
                "landing_names": region["landing_names"],
                # The publisher ports this feed covers. [] = no landing-report coverage at all,
                # which readers must not show as a covered port with zero trips.
                "report_ports": list(config["report_ports"].values()),
                "report_window": {"start": (local_day - timedelta(days=days)).isoformat(),
                                  "end": (local_day - timedelta(days=1)).isoformat(), "days": days},
                "sources": sources, "reports": sorted(reports, key=lambda r: (r["date"], r["id"]), reverse=True),
                "catch_probability": None, "bite_score": None,
                "regulations": regulatory_snapshot(sources, now, config["regulations"],
                                                   config["legal_source_ids"]),
                "limitations": ["Landing port is not a catch position; named grounds are broad reports, not GPS fixes.",
                                "Reports are a selected sample, with unknown effort and missing unsuccessful trips.",
                                "Satellite temperature and HF radar measure surface context, not bottom conditions.",
                                "Daily observations are not a seven-day bite forecast or live entrance clearance."]}
    last_seven = [sources.get("catches-" + (local_day - timedelta(days=i)).isoformat(), {}) for i in range(1, 8)]
    coverage = sum(s.get("status") == "ok" for s in last_seven)
    charter_stale = bool(config["report_ports"]) and coverage < 5
    critical = any(sources[k]["status"] == "ok" for k in ("buoy-" + stations["nearshore_buoy"], "buoy-" + stations["offshore_buoy"]))
    issues = [s["id"] for s in sources.values() if s["status"] != "ok" or s.get("fallback_for")]
    status = "ok" if not issues else "degraded" if critical else "failed"
    snapshot["health"] = {"status": status,
                          "critical_available": critical, "recent_report_days_ok": coverage,
                          "sources_ok": sum(s["status"] == "ok" for s in sources.values()),
                          "sources_total": len(sources), "issues": issues}
    if charter_stale:
        # Charter reports are one section, not the whole feed: say so plainly, publish no
        # trips (never zero catch, never an inferred zero), and keep every other section.
        seen = sorted(s["id"][len("catches-"):] for s in sources.values()
                      if s["id"].startswith("catches-") and s.get("status") == "ok" and s.get("data"))
        snapshot["reports"] = []
        snapshot["charter_reports"] = {"status": "not_available", "reason": "source_stale",
                                       "last_source_day": seen[-1] if seen else None}
        snapshot["health"]["degraded_reasons"] = ["charter_reports: source_stale"]
        if critical:
            snapshot["health"]["status"] = "degraded"
    validate(snapshot)
    return snapshot


def _without_listed_boats(sources):
    """Take the boats whose owners had them erased out of every report day, new or replayed. Without the list no day is kept."""
    days = [s for s in sources.values() if s["kind"] == "charter-reports" and s.get("data")]
    if not days:
        return
    from ..fleet import do_not_collect
    try:
        listed = do_not_collect.load_any()
    except do_not_collect.DoNotCollectError:
        for source_row in days:
            source_row.update(status="failed", data=None, issue="no do-not-collect list")
        return
    for source_row in days:
        source_row["data"] = {**source_row["data"], "reports": [r for r in source_row["data"]["reports"] if not listed.refuses(names=[r["boat"]])]}


def validate(snapshot):
    if snapshot.get("schema_version") != 1 or not isinstance(snapshot.get("sources"), dict):
        raise ValueError("Invalid feed schema")
    parsers.iso_time(snapshot["generated_at"])
    if "published_at" in snapshot or "run_id" in snapshot:
        if not isinstance(snapshot.get("published_at"), str) or not isinstance(snapshot.get("run_id"), str) \
                or not snapshot["run_id"]:
            raise ValueError("Published feed needs both published_at and run_id")
        parsers.iso_time(snapshot["published_at"])
    if snapshot.get("catch_probability") is not None or snapshot.get("bite_score") is not None:
        raise ValueError("Uncalibrated catch probability must remain absent")
    if "report_ports" in snapshot:   # absent on feeds written before coverage was published
        ports = snapshot["report_ports"]
        if not isinstance(ports, list) or not all(isinstance(p, str) and p for p in ports):
            raise ValueError("report_ports must be a list of port names")
        if not ports and snapshot["reports"]:
            raise ValueError("A feed without landing-report coverage carries no trip records")
    section = snapshot.get("charter_reports")
    if section is not None:
        if section.get("status") != "not_available" or snapshot["reports"]:
            raise ValueError("Unavailable charter section must carry no trip records")
    ids = [r["id"] for r in snapshot["reports"]]
    if len(ids) != len(set(ids)):
        raise ValueError("Duplicate trip records")
    for ident, source_data in snapshot["sources"].items():
        if source_data["id"] != ident or source_data["status"] not in ("ok", "stale", "missing", "failed", "retained"):
            raise ValueError("Invalid source status")
        if source_data["status"] == "ok" and source_data.get("data") is None:
            raise ValueError("Successful source has no parsed data")
    json.dumps(snapshot, allow_nan=False)
