"""F33-10 fixture: audit one synthetic NBS tile with real hashing, RAT parsing and raster decoding."""

from hashlib import sha256
import xml.etree.ElementTree as ET

import pytest

pytestmark = pytest.mark.gis


def test_one_tile_counts_contributors_and_source_hashes(tmp_path, monkeypatch):
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin

    from research.scripts import audit_nbs_modeling_tile as audit

    tile, rat, scheme = (tmp_path / name for name in ("synthetic.tiff", "synthetic.tiff.aux.xml", "scheme.gpkg"))
    # Qualified, qualified, too uncertain, qualified.
    with rasterio.open(tile, "w", driver="GTiff", crs="EPSG:3857+5866", transform=from_origin(0, 4, 4, 4),
                       width=4, height=1, count=3, dtype="float32") as raster:
        raster.descriptions = ("Elevation", "Uncertainty", "Contributor")
        raster.write(np.array([[[-40] * 4], [[0.5, 0.5, 2, 0.5]], [[1, 1, 2, 2]]], dtype="float32"))
    table = ET.Element("GDALRasterAttributeTable")
    for name in ("value", "coverage", "bathy_coverage", "source_survey_id", "survey_date_end"):
        ET.SubElement(ET.SubElement(table, "FieldDefn"), "Name").text = name
    for value in (1, 2):
        row = ET.SubElement(table, "Row")
        for field in (str(value), "1", "1", f"synthetic-{value}", "2020-01-01"):
            ET.SubElement(row, "F").text = field
    ET.ElementTree(table).write(rat)
    scheme.write_bytes(b"synthetic scheme identity")

    def digest(path):
        return sha256(path.read_bytes()).hexdigest()

    monkeypatch.setattr(audit, "scheme_row", lambda *_: {
        "tile": "synthetic", "GeoTIFF_Link": "https://example.invalid/tile", "RAT_Link": "https://example.invalid/rat",
        "Delivered_Date": "2020-01-01", "GeoTIFF_SHA256_Checksum": digest(tile), "RAT_SHA256_Checksum": digest(rat)})
    report = audit.audit(scheme, "synthetic", tmp_path)
    assert report["counts"] == {"depth_25_to_200_ft_pixels": 4, "measured_depth_pixels": 4,
                                "recent_measured_depth_pixels": 4, "qualified_screen_pixels": 3}
    assert [row["pixels"] for row in report["qualified_contributors"]] == [2, 1]
    assert [report[key] for key in ("raster_sha256", "rat_sha256", "scheme_sha256")] == [digest(tile), digest(rat), digest(scheme)]
