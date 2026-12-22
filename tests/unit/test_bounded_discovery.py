"""The bounded discovery script of skippercast-discover-coastal-sources, offline: plan to manifest, and its stops."""
import importlib.util
import io
import json
import urllib.error

import pytest

from tests._support import ROOT

SPEC = importlib.util.spec_from_file_location(
    'bounded_discover', ROOT / 'skills/skippercast-discover-coastal-sources/scripts/discover.py')
discover = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(discover)

HOST = 'data.ngdc.noaa.gov'
URL = f'https://{HOST}/footprints.json'
BODY = json.dumps(dict(spatialReference=dict(wkid=4326), features=[dict(
    attributes=dict(NCEI_ID='H11952', crs='EPSG:4326', DOWNLOAD_URL=f'https://{HOST}/H11952.bag'),
    geometry=dict(xmin=-120.6, ymin=34.45, xmax=-120.5, ymax=34.55))])).encode()


def run(path, answer, cap=10_000):
    """Start a run with one planned query and make that request; `answer` stands in for the network."""
    plan = dict(catalogs=[dict(id='ncei', publisher='NOAA NCEI', authority_url=URL, allowed_hosts=[HOST],
                               queries=[dict(url=URL, purpose='footprint', max_bytes=cap)])])
    discover.init(path, 'synthetic', [-120.65, 34.44, -120.46, 34.56], plan, 'source-1', 'policy-1')
    opener = type('Opener', (), {'open': staticmethod(lambda request, timeout: answer(request))})
    return discover.request(path, 'ncei', URL, runner=lambda *a: discover.fetch(*a, opener=opener))


def reply(_request):
    response = io.BytesIO(BODY)
    response.status, response.headers = 200, {'Content-Length': str(len(BODY))}
    return response


def denied(request):
    raise urllib.error.HTTPError(request.full_url, 403, 'Forbidden', {}, None)


def test_a_footprint_becomes_a_lead_and_never_an_accepted_map(tmp_path):
    path = tmp_path / 'run.json'
    assert run(path, reply)['status'] == 'OK'
    discover.ingest(path, 1, 'arcgis')
    manifest = discover.finalize(path, 'done')  # validates source-manifest-v1.schema.json
    assert manifest['usable_source_ids'] == ['ncei:H11952'] and manifest['discovery_complete'] is True
    assert manifest['mapping_accepted'] is False and manifest['selected_slice_ids'] == []
    assert manifest['budget_charged_bytes'] == manifest['observed_body_bytes'] == len(BODY)


@pytest.mark.parametrize(('answer', 'cap', 'status', 'refusal'), [
    (denied, 10_000, 'ACCESS_STOP', 'catalog access stopped'),
    (reply, 10, 'OVERSIZED', 'unchanged retries forbidden')])
def test_a_stop_costs_nothing_and_is_not_retried(tmp_path, answer, cap, status, refusal):
    path = tmp_path / 'run.json'
    row = run(path, answer, cap)
    assert (row['status'], row['observed_body_bytes']) == (status, 0)
    assert discover.read(path)['budget_charged_bytes'] == 0
    with pytest.raises(ValueError, match=refusal):
        discover.request(path, 'ncei', URL, runner=lambda *a: pytest.fail('a refused request was started'))
