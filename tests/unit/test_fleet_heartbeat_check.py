"""Offline installer heartbeat contract: pause must not weaken revision checks."""
import json
from pathlib import Path
import tempfile
import unittest

from scripts.fleet.check_listener_heartbeat import check


class HeartbeatCheckTest(unittest.TestCase):
    def test_fresh_pause_or_message_but_not_wrong_revision_or_stale_pause(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'heartbeat.json'
            beat = {'git_sha': 'test-revision', 'started_at': '2026-12-31T00:00:00Z',
                    'written_at': '2026-12-31T00:00:01Z', 'last_message_at': None, 'paused': True}
            since = 1_798_675_200
            def write():
                path.write_text(json.dumps(beat), encoding='utf-8')
            write()
            self.assertTrue(check(path, 'test-revision', since))
            self.assertFalse(check(path, 'wrong-revision', since))
            beat['written_at'] = '2026-12-30T23:59:59Z'
            write()
            self.assertFalse(check(path, 'test-revision', since))
            beat.update(paused=False, written_at='2026-12-31T00:00:01Z')
            write()
            self.assertFalse(check(path, 'test-revision', since))
            beat['last_message_at'] = '2026-12-31T00:00:01Z'
            write()
            self.assertTrue(check(path, 'test-revision', since))
            self.assertFalse(check(path, 'test-revision', since + 20))
