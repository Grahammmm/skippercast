"""The Pacifica candidate must not turn unknown support into measured depth."""
import json
from pathlib import Path

from skippercast.relief import select

ROOT = Path(__file__).resolve().parents[2]
ORIGINAL = '000dc349bf6c0a165abbfc828c89c9521bc4cb26fd6970ade9e2167b379bb8f8'
SOURCE = 'usgs-offshore-pacifica-bathymetry'


def test_pacifica_review_binds_only_the_original_and_keeps_datum_unverified():
    registry = json.loads((ROOT / 'catalog/sources.json').read_text())
    row, = (s for s in registry['sources'] if s['id'] == SOURCE)
    ledger = json.loads((ROOT / 'research/receipts/usgs-depth-datum-ledger.json').read_text())
    original, = (s for s in ledger['sources'] if s['id'] == 'OffshorePacifica')
    assert row['native_resolution_m_by_original_sha256'] == {ORIGINAL: 2}
    assert original['archive_sha256'] == ORIGINAL
    assert original['native_resolution_m'] == [2.0, 2.0]
    assert original['declared_vertical_datum'] is None
    assert row['vertical_datum'] is None
    assert select.public_rights(row)[0] == 'public'
    assert 'USGS' in row['provider'] or 'Geological Survey' in row['provider']
    assert 'CSUMB' in row['provider']
    assert select.native_zoom(2, 0) == 15
