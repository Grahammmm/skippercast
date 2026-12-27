"""regions/<id>/coast.json names the bathymetry sources scripts/relief/region_readiness.py requires to be approved."""
import json

import pytest

from skippercast import validate
from tests._support import ROOT

STATUS = {row['id']: row['review_status'] for row in json.loads((ROOT / 'catalog/sources.json').read_text())['sources']}
REGIONS = {path.parent.name for path in ROOT.glob('regions/*/region.json')}


def load(region, name):
    return json.loads((ROOT / 'regions' / region / name).read_text())


def test_every_region_but_the_umbrella_has_a_coast_json():
    assert {path.parent.name for path in ROOT.glob('regions/*/coast.json')} == REGIONS - {'southern-california'}


@pytest.mark.parametrize('region', sorted(REGIONS - {'southern-california'}))
def test_coast_json_agrees_with_the_region_and_the_catalog(region):
    coast = load(region, 'coast.json')
    assert validate.errors('coast-recipe-v1', coast) == []
    assert coast['slug'] == region
    assert coast['sources'] == load(region, 'region.json')['source_bindings']['bathymetry']
    assert coast['source_review_status'] == {source: STATUS[source] for source in coast['sources']}
