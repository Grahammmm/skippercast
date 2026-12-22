"""compare-sources --go-no-go (AGE-5531): the cutover verdict on recorded samples. Synthetic MMSIs and geofences."""
import contextlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from skippercast.fleet.ais import compare_sources
from skippercast.fleet.ais.compare_sources import HOUR_MS, assess
from skippercast.fleet.ais.listener import Geofence
from skippercast.fleet.ais.sources.base import AisPosition
from skippercast.fleet.ais.sources.open_waters import OpenWatersPosition
from skippercast.fleet.ais.store import AisStore, OpenWatersStore

START = 1_798_000_000_000 // HOUR_MS * HOUR_MS
PORTS = [(name, Geofence(((lon, 35.0), (lon + 0.1, 35.0), (lon + 0.1, 35.1), (lon, 35.1), (lon, 35.0))))
         for name, lon in (('north-harbor', -121.0), ('south-harbor', -120.0))]


def rows(cls, vessels, hours, source, lon=-120.95, **extra):
    return [cls(mmsi=999000000 + v, ts=START + h * HOUR_MS + v * 1000, lat=35.05, lon=lon, sog=1.0, cog=1.0, heading=1, nav_status=0,
                msg_type='PositionReport', source=source, received_at=START + h * HOUR_MS + v * 1000, **extra) for v in vessels for h in hours]


class VerdictTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.store = AisStore(Path(temporary.name))

    def record(self, old=range(20), new=range(20), *, old_hours=range(24), new_hours=range(24), source='aishub', lon=-120.95):
        self.store.write(positions=rows(AisPosition, old, old_hours, 'aisstream', lon))
        OpenWatersStore(self.store).write(positions=rows(OpenWatersPosition, new, new_hours, source, lon, station='s', attribution='a'))

    def assess(self, hours=24, **options):
        return assess(self.store, START, START + hours * HOUR_MS, PORTS, **options)

    def test_go_when_most_vessels_are_heard_everywhere(self):
        self.record(new=range(16))
        result = self.assess()
        self.assertEqual((result['verdict'], result['reasons']), ('GO', []))
        self.assertEqual(result['vessels'], {'aisstream': 20, 'open_waters': 16, 'both': 16})
        self.assertEqual(result['ports'], {'north-harbor': {'aisstream': 20, 'also_open_waters': 16}})
        self.assertNotIn('9990000', json.dumps(result))

    def test_no_go_below_the_overall_share(self):
        self.record(new=range(15))
        self.assertEqual(self.assess()['reasons'], ["Open Waters heard 15 of aisstream's 20 vessels; 80% is needed"])
        self.assertEqual(self.assess(min_share=0.75)['verdict'], 'GO')

    def test_positions_relayed_from_aisstream_do_not_count(self):
        self.record(source='aisstream')
        self.record(old=[], source='aisstream:example-hub')
        result = self.assess()
        self.assertEqual((result['verdict'], result['vessels']['open_waters']), ('NO-GO', 0))
        self.assertIn('Open Waters was heard in 0 of 24 hours', result['reasons'])

    def test_one_dark_port_is_a_no_go_even_when_the_coast_looks_fine(self):
        self.record()
        self.record(old=range(20, 23), new=range(20, 21), lon=-119.95)
        result = self.assess()
        self.assertEqual((result['verdict'], result['reasons']), ('NO-GO', ['south-harbor: Open Waters heard 1 of 3 vessels; 50% is needed']))

    def test_a_port_with_too_few_vessels_is_shown_but_does_not_decide(self):
        self.record()
        self.record(old=range(20, 22), new=[], lon=-119.95)
        result = self.assess()
        self.assertEqual((result['verdict'], result['ports']['south-harbor']), ('GO', {'aisstream': 2, 'also_open_waters': 0}))

    def test_a_sample_that_cannot_decide_says_so(self):
        self.record(old=range(5), new=range(5), old_hours=range(10))
        result = self.assess(hours=23)
        self.assertEqual(result['verdict'], 'INSUFFICIENT')
        self.assertEqual(result['reasons'], ['the window is under 24 hours', 'aisstream heard 5 vessels; at least 20 are needed',
                                             'aisstream was heard in 10 of 23 hours'])
        self.assertEqual(assess(self.store, START - 48 * HOUR_MS, START - 24 * HOUR_MS)['verdict'], 'INSUFFICIENT', 'nothing recorded')

    def test_gaps_in_open_waters_are_a_no_go(self):
        self.record(new_hours=range(20))
        self.assertEqual(self.assess()['reasons'], ['Open Waters was heard in 20 of 24 hours'])

    def test_the_command_prints_the_verdict_and_sets_the_exit_status(self):
        self.record(new=range(10))
        region = mock.Mock(ports=[])
        for extra, status, verdict in (([], 3, 'NO-GO'), (['--min-share', '0.5'], 0, 'GO')):
            out = io.StringIO()
            with mock.patch('skippercast.fleet.config.load_region', return_value=region), contextlib.redirect_stdout(out), \
                    mock.patch.object(AisStore, 'for_region', return_value=self.store):
                self.assertEqual(compare_sources.main(['--region', 'CA', '--start-ms', str(START), '--end-ms', str(START + 24 * HOUR_MS),
                                                       '--go-no-go', *extra]), status)
            self.assertEqual(json.loads(out.getvalue())['verdict'], verdict)
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            compare_sources.main(['--region', 'CA', '--start-ms', '1', '--end-ms', '2', '--min-share', '0'])


if __name__ == '__main__':
    unittest.main()
