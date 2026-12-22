from datetime import datetime, timedelta, timezone
import unittest
from unittest.mock import patch

from shapely.geometry import shape

from research.scripts import build_usgs_statewide_context as context
from research.scripts import split_usgs_context as splitter


class UsgsContextTests(unittest.TestCase):
    def test_legacy_and_modern_class_three_require_rock_evidence(self):
        legacy={'substrate_definitions':[{'definition':'Class 3, Rock and boulder, rugose'}], 'categorical_classes':[]}
        modern={'substrate_definitions':[],'categorical_classes':[{'code':'3','label':'hard and rugose boulder, bedrock seafloor'}]}
        soft={'substrate_definitions':[],'categorical_classes':[{'code':'3','label':'soft sediment'}]}
        self.assertTrue(context.hard_class_review(legacy))
        self.assertTrue(context.hard_class_review(modern))
        self.assertFalse(context.hard_class_review(soft))

    def test_mpa_snapshot_must_be_complete_and_recent(self):
        with self.assertRaises(ValueError):
            context.mpa_union({'sources':{'mpas':{'status':'ok','data_retrieved_at':datetime.now(timezone.utc).isoformat(),
                                                  'data':{'geojson':{'type':'FeatureCollection','features':[]}}}}})
        area={'type':'Polygon','coordinates':[[[-123,38],[-122,38],[-122,39],[-123,39],[-123,38]]]}
        checked=datetime(2026,9,25,12,tzinfo=timezone.utc)
        def snapshot(hours):
            return {'sources':{'mpas':{'status':'ok','data_retrieved_at':(checked-timedelta(hours=hours)).isoformat(),
                                       'data':{'geojson':{'type':'FeatureCollection','features':[{'type':'Feature','geometry':area}]*100}}}}}
        with patch.object(context,'datetime',wraps=datetime) as clock:
            clock.now.return_value=checked
            self.assertTrue(context.mpa_union(snapshot(0)).equals(shape(area)))
            with self.assertRaisesRegex(ValueError,'stale'):
                context.mpa_union(snapshot(37))

    def test_shards_by_california_coast_without_dropping_features(self):
        feature={'type':'Feature','properties':{'id':'x'},'geometry':{'type':'Polygon','coordinates':[[[-123,40.5],[-122,40.5],[-122,40.6],[-123,40.6],[-123,40.5]]]}}
        result=splitter.split({'scope':'generalized-statewide-usgs-hard-bottom-context','features':[feature]},
                              {'regions':[{'id':'northern','latitude':[40,42]},{'id':'central','latitude':[34,40]}]})
        self.assertEqual(len(result['northern']['features']),1)
        self.assertEqual(result['central']['features'],[])


if __name__=='__main__':unittest.main()
