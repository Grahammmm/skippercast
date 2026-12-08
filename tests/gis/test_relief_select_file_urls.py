"""Multi-file NOAA survey rows bind each exact delivery URL to the survey's rights, never a prefix or name."""

import json

from skippercast.relief import select
from tests._support import ROOT

BASE = 'https://data.ngdc.noaa.gov/platforms/ocean/nos/coast/H10001-H12000'
# AGE-1668 census rows (santa-monica-palos-verdes): the 11 original BAGs listed on the NCEI survey pages.
SURVEYS = {
    'H11882': ['H11882_MB_VR_MLLW.bag'],
    'H11883': ['H11883_MB_1m_MLLW_1of4.bag', 'H11883_MB_2m_MLLW_2of4.bag', 'H11883_MB_2m_MLLW_3of4.bag',
               'H11883_MB_4m_MLLW_4of4.bag'],
    'H11891': ['H11891_MB_1m_MLLW_1of6.bag', 'H11891_MB_2m_MLLW_2of6.bag', 'H11891_MB_4m_MLLW_3of6.bag',
               'H11891_MB_8m_MLLW_4of6.bag', 'H11891_MB_16m_MLLW_5of6.bag', 'H11891_MB_32m_MLLW_6of6.bag'],
}


def census(url, family='ncei_bag'):
    return {'id': f'{family}-{url.rsplit("/", 1)[-1][:-4]}', 'url': url, 'family': family}


def test_file_urls_bind_exact_deliveries_only():
    survey = {'id': 'noaa-hx', 'rights': {'public_display': 'allowed'},
              'file_urls': ['https://host.example/HX/BAG/a.bag', 'https://host.example/HX/BAG/b.bag']}
    index = select.rights_index([survey])
    for url in survey['file_urls']:
        assert select.registry_row(census(url), index) is survey
    for other in ('https://host.example/HX/BAG/c.bag', 'https://host.example/HX/BAG/', 'https://host.example/HX'):
        assert select.registry_row(census(other), index) is None


def test_a_url_claimed_by_two_rows_binds_neither():
    url = 'https://host.example/HX/BAG/a.bag'
    index = select.rights_index([{'id': 'one', 'file_urls': [url]}, {'id': 'two', 'url': url}])
    assert select.public_rights(select.registry_row(census(url), index))[:2] == (
        'unknown', 'no_unambiguous_registry_binding')


def test_catalog_binds_each_named_santa_monica_survey_file_public():
    index = select.rights_index(json.loads((ROOT / 'catalog/sources.json').read_text())['sources'])
    for survey, names in SURVEYS.items():
        for name in names:
            for family in ('ncei_bag', 'NOAA NOS BAG survey'):
                bound = select.registry_row(census(f'{BASE}/{survey}/BAG/{name}', family), index)
                assert bound is not None and bound['id'] == f'noaa-{survey.lower()}', name
                assert bound['rights']['license'] == 'CC0-1.0' and bound['vertical_datum'] == 'MLLW'
                assert select.public_rights(bound)[:2] == ('public', 'registry_public_display_allowed')
    # A survey file the NCEI page does not list stays unbound.
    assert select.registry_row(census(f'{BASE}/H11883/BAG/H11883_MB_8m_MLLW_5of4.bag'), index) is None
