"""Metre evidence is pinned as metre evidence, never reported as feet."""
from copy import deepcopy

import pytest

from skippercast import style
from skippercast.relief import package, qa


def metre_doc():
    view = style.load().view('contours')
    return {'type': 'FeatureCollection',
            'provenance': {'set': 'm-v1', 'region_id': 'example', 'units': 'm',
                           'shelf_limit_m': 90, 'contours': view.digest('contours')},
            'features': [{'type': 'Feature', 'properties': {
                'kind': 'contour', 'depth_m': depth, 'index': depth % 5 == 0,
                'tier': 'metre', 'minzoom': 13, 'native_cell_m': 1, 'estimated': True}}
                         for depth in (1, 5, 90)]}


def test_metre_counts_and_rejections():
    doc = metre_doc()
    assert qa.contour_counts(doc, 'example', required_path='full') == {'1': 1, '5': 1, '90': 1}
    for key, value in [('depth_m', 11), ('index', False), ('native_cell_m', 17),
                       ('minzoom', 25), ('maxzoom', 20)]:
        bad = deepcopy(doc)
        bad['features'][1]['properties'][key] = value
        with pytest.raises(ValueError):
            qa.contour_counts(bad, 'example')
    for location in ('collection', 'provenance', 'feature', 'properties'):
        held = deepcopy(doc)
        target = {'collection': held, 'provenance': held['provenance'],
                  'feature': held['features'][0], 'properties': held['features'][0]['properties']}[location]
        target['publication_held'] = False
        with pytest.raises(ValueError, match='held'):
            qa.contour_counts(held, 'example')
    bad = deepcopy(doc)
    bad['provenance']['units'] = 'ft'
    with pytest.raises(ValueError):
        qa.contour_counts(bad, 'example')


def test_package_pins_metre_contour_style():
    digest = style.load().view('contours').digest('contours')
    docs = {'tiles.public': {'params': {'engine': 'nearshore', 'baked': 'a' * 64},
                             'metrics': {'style': {'built_with': 'nearshore-v1.0.0'}}},
            'contours': {'params': {'set': 'm-v1', 'contours': digest}}}
    assert package.style_from_receipts(docs)['contours'] == digest
    docs['contours']['params']['contours'] = 'invalid'
    with pytest.raises(package.ReleaseError, match='m-v1'):
        package.style_from_receipts(docs)
