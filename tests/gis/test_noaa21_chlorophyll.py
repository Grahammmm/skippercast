"""Recorded public NODD listing excerpt and 8×8 coastal crops (2026-12-15 passes)."""
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlsplit

import pytest

from skippercast import http
from skippercast.pipeline import noaa21_chlorophyll as noaa21
from skippercast.pipeline.collect import Client, grid_loader, source
from skippercast.pipeline.habitat_dynamics import satellite
from skippercast.pipeline.settings import settings
from tests._support import ROOT

FIXTURES = ROOT / "tests/fixtures/noaa-chlorophyll"
NOW = datetime(2026, 12, 17, 1, tzinfo=timezone.utc)
NEWEST = (noaa21.PREFIX + "2026/12/15/OC-WC05-VU750-CHLORA-GRN_v1r61_n21_"
          "s202612152306330_e202612152307576_c202612160846160.nc")
COAST = (noaa21.PREFIX + "2026/12/15/OC-WC05-VU750-CHLORA-GRN_v1r61_n21_"
         "s202612152122429_e202612152124076_c202612160705300.nc")


class RecordedS3:
    def __init__(self):
        self.calls = []
        self.listing = (FIXTURES / "noaa21-listing-excerpt.xml").read_bytes()
        self.objects = {key: (FIXTURES / f"noaa21-{name}-crop.nc").read_bytes()
                        for key, name in ((NEWEST, "newest"), (COAST, "california"))}

    def get(self, url, **options):
        parts = urlsplit(url)
        assert parts.scheme == "https" and parts.netloc == noaa21.HOST
        assert options["allowed_hosts"] == (noaa21.HOST,) and options["follow_redirects"] is False
        key = parts.path[1:]
        self.calls.append(key)
        if key:
            assert options["max_bytes"] == 25_000_000
            body = self.objects[key]
        else:
            assert options["max_bytes"] == 5_000_000
            params = parse_qs(parts.query)
            assert params["list-type"] == ["2"] and params["prefix"] == [noaa21.PREFIX]
            body = self.listing
        return http.Response(url, url, 200, http.Headers(), body, http.Receipt(url=url, status=200))


def bounds(region):
    west, south, east, north = region["bounds"]
    return {"latitude": [south, north], "longitude": [west, east]}


def test_scheduled_readers_keep_selected_granule_time_and_cloud_gaps():
    config = settings("morro-bay")
    region, request = config["region"], config["grids"]["chlorophyll"]
    assert request["max_age_hours"] == noaa21.MAX_AGE_HOURS
    transport = RecordedS3()
    loader = grid_loader("chlorophyll", bounds(region), request)
    row = source("chlorophyll", request["name"], "grid", request["documentation_url"], 96, loader, NOW,
                 client_factory=lambda now: Client(now, session=transport))
    assert row["status"] == "ok", row.get("issue")
    daily = row["data"]
    live = satellite(Client(NOW, session=transport), region, request, "chlorophyll")
    assert transport.calls == ["", NEWEST, COAST]  # newest first, download once across readers
    assert live["dataset"] == daily["dataset"] == COAST
    assert live["sample_at"] == daily["sample_at"]
    assert daily["sample_at"].startswith("2026-12-15T21:23:")  # not the later cloudy pass or S3 modification time
    assert live["native_stride"] == 1 and daily["stride"] == 3
    assert live["total_cells"] == 64 and 0 < live["valid_cells"] < 64
    assert daily["total_cells"] == 9 and 0 < daily["valid_cells"] < 9
    assert all(cell[2] is not None for cell in live["frames"][0]["cells"])
    assert live["source_url"] == f"{noaa21.BASE}/{COAST}"


def test_frozen_or_incomplete_listing_never_reads_objects():
    region = settings("morro-bay")["region"]
    transport = RecordedS3()
    with pytest.raises(ValueError, match="stale or unavailable"):
        noaa21.fetch(Client(NOW + timedelta(days=10), session=transport), bounds(region))
    transport.listing = transport.listing.replace(b"<IsTruncated>false", b"<IsTruncated>true")
    with pytest.raises(ValueError, match="Incomplete"):
        noaa21.fetch(Client(NOW, session=transport), bounds(region))
    assert transport.calls == ["", ""]


def test_mislabeled_payload_does_not_walk_back_or_stamp_as_current():
    region = settings("morro-bay")["region"]
    transport = RecordedS3()
    transport.objects[NEWEST] = transport.objects[COAST]
    with pytest.raises(ValueError, match="data time disagrees"):
        noaa21.fetch(Client(NOW, session=transport), bounds(region))
    assert transport.calls == ["", NEWEST]
