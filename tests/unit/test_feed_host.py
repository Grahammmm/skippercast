"""The service on our own computers (src/skippercast/feed_host.py): signed calls, and when it reports and builds."""
from datetime import datetime, timedelta, timezone
from email.message import Message
import io
import json
import os
from types import SimpleNamespace
from urllib.error import HTTPError

import pytest

from skippercast import feed_host
from skippercast.feed_host import REFUSED, FeedHost, ask, cycle, intelligence_due, next_slot, settings, signature
from tests._support import FIXTURES

KEY = 'made-up-for-tests-made-up-for-tests-0001'
ENV = {'FEED_HOST_NAME': 'alpha', 'FEED_HOST_KEY': KEY, 'FEEDS_PUBLIC_BASE': 'https://site.example/'}


def utc(hour, minute, second=0, day=12):
    return datetime(2027, 1, day, hour, minute, second, tzinfo=timezone.utc)


def test_both_sides_sign_the_same_text():
    call = json.loads((FIXTURES / 'feed-host-call.json').read_text())
    assert signature(call['key'], call['method'], call['path'], call['body'].encode(), int(call['time']), call['number']) == call['signature']


def test_a_call_carries_its_signature_and_a_new_number_each_time():
    sent = []

    class Answer(io.BytesIO):
        status = 200

    def answers(request, timeout):
        sent.append(request)
        return Answer(b'{"holder": true, "lease": 3}')
    for _ in range(2):
        assert ask('/api/feed-hosts/report', {'state': 'waiting'}, ENV, opener=answers, clock=lambda: 1798000000.9) == (200, {'holder': True, 'lease': 3})
    first, second = sent
    assert first.full_url == 'https://site.example/api/feed-hosts/report'
    assert first.get_header('X-feed-number') != second.get_header('X-feed-number')
    assert first.get_header('X-feed-signature') == signature(KEY, 'POST', '/api/feed-hosts/report', first.data, 1798000000, first.get_header('X-feed-number'))
    assert KEY not in str(first.headers)


def test_a_refused_release_is_an_answer_and_everything_else_is_an_error():
    def refuse(code, body=b'{"why": "lease"}'):
        def opener(request, timeout):
            raise HTTPError(request.full_url, code, 'no', Message(), io.BytesIO(body))
        return opener
    assert ask('/x', {}, ENV, opener=refuse(409)) == (409, {'why': 'lease'})
    for code in (401, 404, 500, 503):
        with pytest.raises(OSError, match=str(code)):
            ask('/x', {}, ENV, opener=refuse(code))


def test_without_a_key_there_is_nothing_to_do(capsys, monkeypatch):
    assert settings({}) is None and settings({'FEED_HOST_NAME': 'alpha'}) is None and settings({'FEED_HOST_KEY': KEY}) is None
    assert settings(ENV) == ('alpha', KEY, 'https://site.example')
    with pytest.raises(ValueError):
        settings({**ENV, 'FEED_HOST_NAME': 'Alpha One'})
    for name in ENV:
        monkeypatch.delenv(name, raising=False)
    assert feed_host.main([]) == 1
    assert 'not set' in capsys.readouterr().out


def test_slots_are_7_and_37_past_also_when_the_clocks_change():
    assert next_slot(utc(10, 0)) == utc(10, 7)
    assert next_slot(utc(10, 7)) == utc(10, 37)
    assert next_slot(utc(10, 36, 59)) == utc(10, 37)
    assert next_slot(utc(23, 40)) == utc(0, 7, day=13)
    for start in (datetime(2026, 11, 1, 7, tzinfo=timezone.utc), datetime(2027, 3, 14, 8, tzinfo=timezone.utc)):
        now, slots = start, []
        for _ in range(8):
            now = next_slot(now)
            slots.append(now)
        assert [b - a for a, b in zip(slots, slots[1:])] == [timedelta(minutes=30)] * 7


def test_intelligence_is_due_by_age_or_absence(tmp_path):
    marker, now = tmp_path / 'intelligence-health.json', utc(10, 0)
    assert intelligence_due(marker, now)
    marker.write_text('{}')
    for minutes, due in ((54, False), (56, True)):
        then = (now - timedelta(minutes=minutes)).timestamp()
        os.utime(marker, (then, then))
        assert intelligence_due(marker, now) is due


class World:
    """A made-up site and made-up builds on a set clock."""

    def __init__(self, start=utc(10, 0), minutes=5):
        self.now, self.minutes, self.codes = start, minutes, []
        self.holder, self.lease, self.down = True, 1, False
        self.reports, self.starts, self.stopped, self.log = [], [], 0, []
        self.host = FeedHost(self.report, self.start, lambda: self.now, self.log.append)

    def report(self, state):
        if self.down:
            raise OSError('no line')
        self.reports.append((self.now, state))
        return {'holder': self.holder, 'lease': self.lease if self.holder else None}

    def start(self, lease):
        self.starts.append((f'{self.now:%H:%M}', lease))
        end, code, world = self.now + timedelta(minutes=self.minutes), self.codes.pop(0) if self.codes else 0, self

        class Process:
            def poll(self):
                return code if world.now >= end else None

            def stop(self):
                world.stopped += 1
        return Process()

    def run(self, minutes):
        for _ in range(int(minutes * 12)):
            self.host.turn()
            self.now += timedelta(seconds=5)


def test_it_builds_at_once_with_a_new_lease_and_then_at_each_slot():
    world = World()
    world.run(90)
    assert world.starts == [('10:00', 1), ('10:07', 1), ('10:37', 1), ('11:07', 1)]


def test_only_the_holder_builds_and_a_new_lease_does_not_wait_for_the_slot():
    world = World()
    world.holder = False
    world.run(41)
    assert world.starts == []
    world.holder, world.lease = True, 2
    world.run(6)
    assert world.starts == [('10:45', 2)]
    # It loses the lease and gets it back before the next slot: that is a new lease, so it builds at once again.
    world.holder = False
    world.run(6)
    world.holder, world.lease = True, 4
    world.run(10)
    assert world.starts[1:] == [('10:55', 4)]


def test_it_reports_every_five_minutes_also_during_a_long_build():
    world = World(minutes=33)
    world.run(60)
    gaps = {b - a for (a, _), (b, _) in zip(world.reports, world.reports[1:])}
    assert gaps == {timedelta(minutes=5)}
    assert [state for _, state in world.reports[:8]] == ['waiting'] + ['building'] * 7
    # A build past its slot is followed at once by the next one.
    assert world.starts == [('10:00', 1), ('10:33', 1)]


def test_a_report_without_an_answer_is_tried_again_and_the_builds_go_on():
    world = World()
    world.run(3)
    world.down = True
    world.run(40)
    assert ('10:07', 1) in world.starts and ('10:37', 1) in world.starts
    assert sum('not answered' in line for line in world.log) >= 30, 'every minute'
    world.down = False
    before = len(world.reports)
    world.run(2)
    assert len(world.reports) == before + 1


def test_a_refused_build_is_done_again_at_once_but_never_twice_in_a_row():
    world = World(minutes=2)
    world.codes = [0, REFUSED, REFUSED, 0]
    world.run(45)
    assert [start for start, _ in world.starts] == ['10:00', '10:07', '10:09', '10:37']


def test_a_build_that_hangs_is_stopped_after_two_hours():
    world = World(minutes=9999)
    world.run(121)
    assert world.stopped == 1
    assert [start for start, _ in world.starts] == ['10:00', '12:00']


def test_a_real_build_is_stopped_with_everything_it_started(monkeypatch, tmp_path):
    marker = tmp_path / 'pid'
    script = tmp_path / 'build.sh'
    script.write_text(f'sleep 60 &\necho $! > {marker}\nwait\n')
    real = feed_host.subprocess.Popen
    seen = {}
    monkeypatch.setattr(feed_host.subprocess, 'Popen', lambda command, env, **kwargs: seen.update(env=env) or real(['bash', str(script)], env=env, **kwargs))
    build = feed_host.Build(7)
    assert seen['env']['FEED_LEASE'] == '7' and seen['env']['FEED_RUN_ID'].endswith('-7')
    while not (marker.exists() and marker.read_text().strip()):
        assert build.poll() is None
    build.stop()
    assert build.poll() is not None
    with pytest.raises(ProcessLookupError):
        for _ in range(200):
            os.kill(int(marker.read_text()), 0)
            feed_host.time.sleep(0.02)


@pytest.mark.parametrize(('codes', 'result'), [((0, 0), 0), ((3, 0), 3), ((1, 1), 1), ((0, 1), 1)])
def test_the_build_tells_how_it_ended(codes, result, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    calls, left = [], list(codes)

    def run(command):
        calls.append(command)
        return SimpleNamespace(returncode=left.pop(0))
    assert cycle(run, utc(10, 0)) == result
    assert calls[0] == ['bash', 'scripts/live_cycle.sh', '--intelligence']
    assert calls[1][1:] == ['scripts/report_conditions.py', '--outcome', 'failure' if codes[0] else 'success']


def test_a_new_lease_starts_with_the_trips_until_they_are_out(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv('FEED_LEASE', '12')
    (tmp_path / 'var').mkdir()
    calls, trips = [], {'code': REFUSED, 'out': False}

    def run(command):
        name = command[1].removeprefix('scripts/')
        calls.append(name)
        if name == 'trips_first.sh' and trips['out']:
            feed_host.TRIPS_LEASE.write_text('12\n')
        return SimpleNamespace(returncode=trips['code'] if name == 'trips_first.sh' else 0)

    def build():
        calls.clear()
        return cycle(run, utc(10, 0)), calls[:-1]
    feed_host.TRIPS_LEASE.write_text('1\n')  # an earlier lease of this computer
    assert build() == (REFUSED, ['trips_first.sh']), 'the build stops'
    trips['code'] = 0
    assert build() == (0, ['trips_first.sh', 'live_cycle.sh']), 'no provider answered'
    trips['out'] = True
    assert build() == (0, ['trips_first.sh', 'live_cycle.sh'])
    assert build() == (0, ['live_cycle.sh'])
    monkeypatch.setenv('FEED_LEASE', '13')
    assert build() == (0, ['trips_first.sh', 'live_cycle.sh'])
