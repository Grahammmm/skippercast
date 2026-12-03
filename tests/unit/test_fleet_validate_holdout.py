"""Synthetic re-pull and report binding checks for the trip-level holdout."""
from dataclasses import replace

from skippercast.fleet.ais import validate
from skippercast.fleet.ais.events import iso_utc
from skippercast.fleet.ais.process import HOUR, VesselRef, derive
from skippercast.fleet.ais.segment import ActivityThresholds
from tests.unit.test_fleet_process import MMSI, REGION, T0, VESSEL, track


def test_repull_preserves_trip_ids_and_holdout_assignment():
    # API row order and later processing time are not part of the trip key.
    positions = track()

    def assignments(rows, computed_at):
        result = derive(rows, MMSI, VesselRef(VESSEL, "inspected-party", "port-a"), REGION,
                        source="aisstream", window_from=T0, window_to=T0 + 6 * HOUR,
                        now_ms=T0 + 6 * HOUR, computed_at=iso_utc(computed_at))
        return {t["id"]: validate.held_out(t["id"]) for t in result.trips}

    first = assignments(iter(positions), T0 + 6 * HOUR)
    repull = assignments(reversed(positions), T0 + 7 * HOUR)
    assert len(first) == 1
    assert repull == first


def test_report_versions_effective_segmentation_inputs(tmp_path):
    # A classifier-only version or a hash of raw defaults misses effective overrides.
    defaults = ActivityThresholds.from_region(REGION)
    base = validate.report(REGION, tmp_path, now_ms=T0)
    version = base["segmentation_version"]
    assert validate.report(REGION, tmp_path, now_ms=T0 + HOUR)["segmentation_version"] == version

    changed = replace(defaults, gap_split_hours=defaults.gap_split_hours + 1)
    overridden = validate.report(REGION, tmp_path, thresholds=changed, now_ms=T0)
    assert overridden["segmentation_version"] != version
    no_geofence = validate.report(replace(REGION, ports=()), tmp_path, now_ms=T0)
    assert no_geofence["segmentation_version"] != version

    score_only = replace(defaults, drift_max_sog_kn=defaults.drift_max_sog_kn + 1)
    assert validate.report(REGION, tmp_path, thresholds=score_only, now_ms=T0)["segmentation_version"] == version
    assert f"Segmentation `{version}`; trip ID basis: (mmsi, departed_at, source)." in validate.markdown(base)
