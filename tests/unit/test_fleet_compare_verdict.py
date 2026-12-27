"""compare-sources --go-no-go (AGE-5531): the cutover verdict on recorded samples. Synthetic MMSIs and geofences."""
import contextlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

from skippercast.fleet.ais.__main__ import main
from skippercast.fleet.ais.compare_sources import HOUR_MS, SETTLE_MS, assess, compare
from skippercast.fleet.ais.listener import Geofence
from skippercast.fleet.ais.sources.base import AisPosition
from skippercast.fleet.ais.sources.open_waters import OpenWatersPosition
from skippercast.fleet.ais.store import AisStore, OpenWatersStore
from tests._support import ROOT

START = 1_798_000_000_000 // HOUR_MS * HOUR_MS
STOPPED = START - 10 * HOUR_MS        # the feed-stop test, before the window
SEEN = STOPPED + 3 * HOUR_MS
PORTS = [(name, Geofence(((lon, 35.0), (lon + 0.1, 35.0), (lon + 0.1, 35.1), (lon, 35.1), (lon, 35.0))))
         for name, lon in (('north-harbor', -121.0), ('south-harbor', -120.0))]
FEED_STOP_MISSING = 'the two-hour feed-stop alert test is not recorded'


def rows(cls, vessels, hours, source, lon=-120.95, **extra):
    """One report per vessel every half hour of each hour."""
    return [cls(mmsi=999000000 + v, ts=ts, lat=35.05, lon=lon, sog=1.0, cog=1.0, heading=1, nav_status=0,
                msg_type='PositionReport', source=source, received_at=ts, **extra)
            for v in vessels for h in hours for ts in (START + h * HOUR_MS + v * 1000, START + h * HOUR_MS + HOUR_MS // 2 + v * 1000)]


class VerdictCase(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.var = Path(temporary.name)
        self.store = AisStore.for_region('CA', self.var)
        self.old(range(3), [-11])     # heard in the hour before the feed-stop test

    def old(self, vessels, hours, *, table='positions', lon=-120.95):
        self.store.write(**{table: rows(AisPosition, vessels, hours, 'aisstream', lon)})

    def new(self, vessels, hours, *, table='positions', lon=-120.95, source='station:example'):
        OpenWatersStore(self.store).write(**{table: rows(OpenWatersPosition, vessels, hours, source, lon, station='s', attribution='a')})

    def assess(self, hours=24, **options):
        end = START + hours * HOUR_MS
        return assess(self.store, START, end, PORTS, **{
            'now_ms': end + SETTLE_MS, 'alert_stopped_ms': STOPPED, 'alert_seen_ms': SEEN, **options})

    def check(self, verdict, *reasons, hours=24, **options):
        result = self.assess(hours, **options)
        self.assertEqual((result['verdict'], result['reasons']), (verdict, list(reasons)))
        return result


class ShareTest(VerdictCase):
    def test_go_at_exactly_ninety_percent(self):
        self.old(range(20), range(24))
        self.new(range(18), range(24))
        result = self.check('GO')
        self.assertEqual(result['vessels'], {'aisstream': 20, 'open_waters': 18, 'both': 18})
        self.assertEqual(result['fleet'], {'aisstream': 20, 'also_open_waters': 18})
        self.assertEqual(result['ports'], {'north-harbor': {'aisstream': 20, 'also_open_waters': 18,
                                                            'fleet_aisstream': 20, 'fleet_also_open_waters': 18}})
        self.assertNotIn('9990000', json.dumps(result))

    def test_no_go_just_below_ninety_percent(self):
        for heard in (17, 16):
            with self.subTest(heard=heard):
                self.setUp()
                self.old(range(20), range(24))
                self.new(range(heard), range(24))
                self.check('NO-GO', f"Open Waters heard {heard} of aisstream's 20 fleet boats; 90% is needed",
                           f"Open Waters heard {heard} of aisstream's 20 vessels; 90% is needed")

    def test_harbour_traffic_cannot_hide_missing_fleet_boats(self):
        self.old(range(10), range(24))
        self.old(range(100, 200), range(24), table='discovery')
        self.new(range(100, 200), range(24), table='discovery')
        result = self.check('NO-GO', "Open Waters heard 0 of aisstream's 10 fleet boats; 90% is needed",
                            'north-harbor: Open Waters heard 0 of 10 fleet boats; 50% is needed')
        self.assertEqual(result['vessels'], {'aisstream': 110, 'open_waters': 100, 'both': 100})

    def test_harbour_traffic_alone_cannot_decide(self):
        self.old(range(100, 200), range(24), table='discovery')
        self.old(range(9), range(24))
        self.new(range(100, 200), range(24), table='discovery')
        self.new(range(9), range(24))
        self.check('INSUFFICIENT', 'aisstream heard 9 fleet boats; at least 10 are needed')

    def test_positions_relayed_from_aisstream_do_not_count(self):
        self.old(range(20), range(24))
        for source in ('aisstream', 'aisstream:example-hub', ' aisstream ', 'AISStream :example-hub'):
            self.new(range(20), range(24), source=source)
        self.assertEqual(compare(self.store, START, START + 24 * HOUR_MS), {
            'aisstream': {'positions': 20 * 24 * 2, 'vessels': 20},
            'open-waters': {'positions': 0, 'vessels': 0},
        })
        result = self.assess()
        self.assertEqual((result['verdict'], result['vessels']['open_waters']), ('NO-GO', 0))
        self.assertIn('Open Waters was heard in 0 of 24 hours', result['reasons'])

    def test_positions_from_aishub_do_not_count_because_it_ends_too(self):
        # Every boat is heard through AISHub, and two through a volunteer receiver as well: only those two stay after January 1.
        self.old(range(20), range(24))
        for source in ('aishub', 'aishub:example-hub', 'AISHub', ' AISHub :example-hub'):
            self.new(range(20), range(24), source=source)
        self.new([0], range(24), source='station:aisstream')
        self.new([1], range(24), source='aisstream2:example')
        self.assertEqual(compare(self.store, START, START + 24 * HOUR_MS)['open-waters'],
                         {'positions': 2 * 24 * 2, 'vessels': 2})
        result = self.assess()
        self.assertEqual((result['verdict'], result['vessels']['open_waters']), ('NO-GO', 2))
        self.assertIn("Open Waters heard 2 of aisstream's 20 fleet boats; 90% is needed", result['reasons'])

    def test_one_dark_port_is_a_no_go_even_when_the_coast_looks_fine(self):
        self.old(range(40), range(24))
        self.new(range(40), range(24))
        self.old(range(40, 43), range(24), lon=-119.95)
        self.new([40], range(24), lon=-119.95)
        self.check('NO-GO', 'south-harbor: Open Waters heard 1 of 3 fleet boats; 50% is needed',
                   'south-harbor: Open Waters heard 1 of 3 vessels; 50% is needed')

    def test_a_port_with_too_few_vessels_is_shown_but_does_not_decide(self):
        self.old(range(20), range(24))
        self.new(range(20), range(24))
        self.old(range(20, 22), range(24), lon=-119.95)
        result = self.check('GO')
        self.assertEqual(result['ports']['south-harbor'], {'aisstream': 2, 'also_open_waters': 0,
                                                           'fleet_aisstream': 2, 'fleet_also_open_waters': 0})


class DeadFeedTest(VerdictCase):
    def test_a_feed_that_died_near_the_end_never_passes(self):
        for hours, dead in ((24, 1), (24, 2), (48, 4), (240, 24)):
            for feed, name, verdict in (('new', 'Open Waters', 'NO-GO'), ('old', 'aisstream', 'INSUFFICIENT')):
                with self.subTest(hours=hours, dead=dead, feed=feed):
                    self.setUp()
                    self.old(range(20), range(hours - dead if feed == 'old' else hours))
                    self.new(range(20), range(hours - dead if feed == 'new' else hours))
                    result = self.assess(hours)
                    self.assertEqual(result['verdict'], verdict)
                    self.assertIn(f'{name} was silent or nearly silent in the last hour', result['reasons'])

    def test_a_silent_stretch_over_two_hours_fails_wherever_it_falls(self):
        reason = 'Open Waters was silent or nearly silent for more than 2 hours in a row'
        for first, gap, reasons in ((0, 3, [reason]), (20, 3, [reason]), (20, 1, [])):
            with self.subTest(first=first, gap=gap):
                self.setUp()
                self.old(range(20), range(48))
                self.new(range(20), [h for h in range(48) if not first <= h < first + gap])
                self.check('NO-GO' if reasons else 'GO', *reasons, hours=48)

    def test_a_silent_stretch_is_timed_not_only_counted_in_whole_hours(self):
        self.old(range(20), range(48))
        self.new(range(20), [h for h in range(48) if h not in (20, 21, 22)])
        extra = rows(OpenWatersPosition, range(20), [20, 22], 'station:example', station='s', attribution='a')
        cut = START + 20 * HOUR_MS + HOUR_MS // 2, START + 22 * HOUR_MS + HOUR_MS // 2
        OpenWatersStore(self.store).write(positions=[p for p in extra if p.ts < cut[0] or p.ts >= cut[1]])
        self.check('NO-GO', 'Open Waters was silent or nearly silent for more than 2 hours in a row', hours=48)

    def test_one_vessel_does_not_keep_a_feed_heard(self):
        for feed, name, verdict in (('new', 'Open Waters', 'NO-GO'), ('old', 'aisstream', 'INSUFFICIENT')):
            with self.subTest(feed=feed):
                self.setUp()
                for each in ('old', 'new'):
                    getattr(self, each)(range(20), range(1 if feed == each else 24))
                getattr(self, feed)([0], range(24))
                self.check(verdict, f'{name} was heard in 1 of 24 hours',
                           f'{name} was silent or nearly silent for more than 2 hours in a row',
                           f'{name} was silent or nearly silent in the last hour')

    def test_both_feeds_down_to_one_vessel_cannot_decide(self):
        for feed in (self.old, self.new):
            feed(range(20), range(1))
            feed([0], range(24))
        self.assertEqual(self.assess()['verdict'], 'INSUFFICIENT')

    def test_a_dead_feed_is_named_even_before_the_alert_test(self):
        self.old(range(20), range(24))
        result = self.assess(alert_stopped_ms=None, alert_seen_ms=None)
        self.assertEqual((result['verdict'], result['reasons'][-1]), ('NO-GO', FEED_STOP_MISSING))

    def test_a_sample_that_cannot_decide_says_so(self):
        self.old(range(5), range(10))
        self.new(range(5), range(23))
        self.check('INSUFFICIENT', 'the window is under 24 hours', 'aisstream heard 5 vessels; at least 20 are needed',
                   'aisstream heard 5 fleet boats; at least 10 are needed', 'aisstream was heard in 10 of 23 hours',
                   'aisstream was silent or nearly silent for more than 2 hours in a row',
                   'aisstream was silent or nearly silent in the last hour', hours=23)

    def test_the_window_must_be_closed_and_recent(self):
        self.old(range(20), range(24))
        self.new(range(20), range(24))
        end = START + 24 * HOUR_MS
        self.check('GO', now_ms=end + 2 * HOUR_MS)
        self.check('INSUFFICIENT', 'the window must end at least 10 minutes ago, so late positions are stored', now_ms=end + SETTLE_MS - 1)
        self.check('INSUFFICIENT', 'the window ended more than 2 hours ago', now_ms=end + 2 * HOUR_MS + 1)


class AlertTest(VerdictCase):
    def setUp(self):
        super().setUp()
        self.old(range(20), range(24))
        self.new(range(20), range(24))

    def test_no_go_ahead_without_the_feed_stop_test(self):
        for missing in ({'alert_stopped_ms': None}, {'alert_seen_ms': None}):
            self.check('INSUFFICIENT', FEED_STOP_MISSING, **missing)

    def test_the_alert_must_follow_the_stop_by_two_to_four_hours(self):
        reason = 'feed-stop test: the alert must open 2 to 4 hours after the stop'
        for after, reasons in ((2 * HOUR_MS - 1, [reason]), (2 * HOUR_MS, []), (4 * HOUR_MS, []), (4 * HOUR_MS + 1, [reason])):
            with self.subTest(after=after):
                self.check('INSUFFICIENT' if reasons else 'GO', *reasons, alert_seen_ms=STOPPED + after)
        future = START + 25 * HOUR_MS
        self.check('INSUFFICIENT', reason, alert_stopped_ms=future - 2 * HOUR_MS, alert_seen_ms=future)

    def test_the_stores_must_show_the_stop(self):
        self.new([0], [-9])
        self.check('INSUFFICIENT', 'feed-stop test: positions kept arriving after the stop')

    def test_a_listener_that_was_already_silent_is_not_a_stop(self):
        self.check('INSUFFICIENT', 'feed-stop test: nothing was heard in the hour before the stop',
                   alert_stopped_ms=STOPPED + 2 * HOUR_MS, alert_seen_ms=SEEN + 2 * HOUR_MS)


class CommandTest(VerdictCase):
    def run_command(self, *extra, var=None, hours=24):
        out, err = io.StringIO(), io.StringIO()
        end = START + hours * HOUR_MS
        argv = ['compare-sources', '--region', 'CA', '--start-ms', str(START), '--end-ms', str(end), '--go-no-go',
                *(['--var', str(var)] if var else []), *extra]
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), \
                mock.patch('time.time', return_value=(end + SETTLE_MS) / 1000):
            try:
                status = main(argv)
            except SystemExit as stop:
                status = stop.code
        return status, out.getvalue(), err.getvalue()

    def test_the_command_reads_the_store_it_is_given(self):
        self.old(range(20), range(24))
        self.new(range(20), range(24))
        tested = ['--alert-stopped-ms', str(STOPPED), '--alert-seen-ms', str(SEEN)]
        for extra, expected, verdict in ((tested, 0, 'GO'), ([], 4, 'INSUFFICIENT')):
            status, out, _ = self.run_command(*extra, var=self.var)
            self.assertEqual((status, json.loads(out)['verdict']), (expected, verdict))
        self.new(range(20), range(24, 48))
        self.old(range(30), range(24, 48))
        self.assertEqual(self.run_command(*tested, var=self.var, hours=48)[0], 3)

    def test_a_root_without_a_store_is_an_error_not_a_verdict(self):
        empty = self.var / 'elsewhere'
        with mock.patch.dict(os.environ, {'SKIPPERCAST_FLEET_VAR': str(empty)}):
            for var in (None, empty):
                status, out, err = self.run_command(var=var)
                self.assertEqual((status, out), (2, ''))
                self.assertIn('--var', err)
        self.assertFalse(empty.exists())

    def test_the_overall_share_is_not_an_option(self):
        self.assertEqual(self.run_command('--min-share', '0.8', var=self.var)[0], 2)

    def test_the_runbook_uses_the_deployed_code_and_the_listeners_store(self):
        runbook = (ROOT / 'docs/operations/runbooks/fleet-ais-cutover.md').read_text(encoding='utf-8')
        command = next(block for block in re.findall(r'```bash\n(.*?)```', runbook, re.S) if '--go-no-go' in block)
        unit = (ROOT / 'scripts/fleet/skippercast-fleet-ais@.service').read_text(encoding='utf-8')
        installer = (ROOT / 'scripts/fleet/install_listener.sh').read_text(encoding='utf-8')
        app, store = '.local/share/skippercast/app/current', '.local/share/skippercast/fleet'
        self.assertIn(f'{app}/.venv/bin/python -m skippercast.fleet.ais', unit)
        self.assertIn(f'$HOME/{store}', installer)
        for needed in (f'APP="$HOME/{app}"', f'VAR="$HOME/{store}"', 'PYTHONPATH="$APP/src" "$APP/.venv/bin/python" -m', '--var "$VAR"',
                       '--alert-stopped-ms', '--alert-seen-ms'):
            self.assertIn(needed, command)
        self.assertNotIn('fleet-ais.env', command)

        self.assertNotRegex(runbook, r'sudo -|sudo systemctl')


@unittest.skipUnless(shutil.which('bash'), 'bash not installed')
class ListenerCommandTest(unittest.TestCase):
    """The runbook's stop and start blocks as written, against a stand-in for one user's systemd manager."""

    def run_block(self, verb, *, active, fails=()):
        text = (ROOT / 'docs/operations/runbooks/fleet-ais-cutover.md').read_text(encoding='utf-8')
        block = next(b for b in re.findall(r'```bash\n(.*?)```', text, re.S) if f'--user {verb} "$UNIT"' in b)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            state, log = root / 'active', root / 'log'
            if active:
                state.touch()
            stub = root / 'systemctl'
            stub.write_text('#!/bin/sh\necho "$XDG_RUNTIME_DIR $*" >> "$LOG"\n[ "$1" = --user ] || exit 9\n'
                            'case " $FAILS " in *" $2 "*) exit 1;; esac\n'
                            'case "$2" in is-active) [ -e "$STATE" ];; stop) rm -f "$STATE";; start) : > "$STATE";; esac\n', encoding='utf-8')
            stub.chmod(0o755)
            done = subprocess.run(['bash', '-c', block], capture_output=True, text=True, timeout=20, check=False,
                                  env={'PATH': f'{root}:{os.environ["PATH"]}', 'LOG': str(log), 'STATE': str(state), 'FAILS': ' '.join(fails)})
            return done, state.exists(), log.read_text(encoding='utf-8')

    def test_the_stop_time_is_printed_only_after_a_real_stop(self):
        done, active, log = self.run_block('stop', active=True)
        self.assertEqual((done.returncode, active), (0, False))
        self.assertRegex(done.stdout, r'^ALERT_STOPPED=\d{10}000\n$')
        self.assertIn(f'/run/user/{os.getuid()} --user stop skippercast-fleet-ais@CA', log)
        # Another user's manager does not have the unit, and a stop can fail: no time, a failing status.
        for options in ({'active': False}, {'active': True, 'fails': ('stop',)}):
            done, _, log = self.run_block('stop', **options)
            self.assertEqual((done.returncode, done.stdout, done.stderr), (1, '', 'NOT STOPPED\n'), options)
        self.assertNotIn('stop skippercast', self.run_block('stop', active=False)[2], 'the wrong user never tries')

    def test_a_failed_start_is_not_reported_as_started(self):
        done, active, _ = self.run_block('start', active=False)
        self.assertEqual((done.returncode, done.stdout, active), (0, 'STARTED\n', True))
        done, _, _ = self.run_block('start', active=False, fails=('start',))
        self.assertEqual((done.returncode, done.stdout, done.stderr), (1, '', 'NOT STARTED\n'))


if __name__ == '__main__':
    unittest.main()
