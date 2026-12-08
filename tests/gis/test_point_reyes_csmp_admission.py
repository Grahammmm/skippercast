"""Original CSMP archive bindings must not imply measured support."""
import json

import pytest

from tests._support import ROOT
from skippercast.relief import select


@pytest.mark.parametrize(('ledger_id', 'source_id', 'acquisition_id', 'digest'), [
    ('DrakesBay', 'usgs-drakes-bay-bathymetry', 'csmp-data-Bathymetry_DrakesBay', 'd11b72900b29377e6494c0a57d24cca9ab095649819b26311a56fab1926c36d7'),
    ('OffshoreBolinas', 'usgs-offshore-bolinas-bathymetry', 'csmp-data-Bathymetry_OffshoreBolinas', '74d7ef6af15c855b4737ef66f79927b0d411312cf74c596f2b754b7ee2dfb425'),
    ('OffshoreHalfMoonBay', 'usgs-offshore-half-moon-bay-bathymetry', 'csmp-data-Bathymetry_OffshoreHalfMoonBay', 'a795d1dc482a0c81d5a12d8680554b9f37acb64241864d4772906912bfa53d27'),
    ('F7513W80', 'usgs-offshore-pigeon-point-bathymetry', 'csmp-data-Bathymetry_OffshorePigeonPoint', '388559cdf14f66a5e1ab9dd0244dd8ca6d641f0fd529b3d6e34f8a0172bbac8c'),
])
def test_original_binding_and_unknown_datum(ledger_id, source_id, acquisition_id, digest):
    sources = json.loads((ROOT / 'catalog/sources.json').read_text())['sources']
    ledger = json.loads((ROOT / 'research/receipts/usgs-depth-datum-ledger.json').read_text())['sources']
    original, = (row for row in ledger if row['id'] == ledger_id)
    row, = (source for source in sources if source['id'] == source_id)
    assert original['archive_sha256'] == digest
    assert original['native_resolution_m'] == [2.0, 2.0]
    assert original['declared_vertical_datum'] is None
    assert row['native_resolution_m_by_original_sha256'] == {digest: 2}
    assert row['vertical_datum'] is None
    assert select.public_rights(row)[0] == 'public'
    receipt = {'id': acquisition_id, 'url': original['archive_url'], 'family': 'csmp'}
    assert select.registry_row(receipt, select.rights_index(sources))['id'] == source_id
