"""Build the live feeds on one of our own computers, taking turns with a second one.

    PYTHONPATH=src python -m skippercast.feed_host             # the service: runs until it is stopped
    PYTHONPATH=src python -m skippercast.feed_host --cycle     # one build now, as the service starts it

The same program runs on both computers. Every five minutes it reports to the site and asks whether it holds the
lease (server/feed-lease.ts). Only the holder builds: at once with a new lease, then at :07 and :37. A build runs
in a process of its own, so a long one doesn't stop the reports. Nothing here decides who builds, and a release of
a computer without the lease is refused by the site, however far its upload got.

Settings come from the environment (one file, deployments/feed-host/feed-host.env.example):

    FEED_HOST_NAME, FEED_HOST_KEY           this computer's name and its own key
    CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID   the feed bucket (scripts/publish_r2.py)
    FEEDS_PUBLIC_BASE                       the site, also for the check after each publication
"""
import argparse
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import signal
import subprocess
import sys
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

SLOTS = (7, 37)  # minutes past the hour, as in server/feed-lease.ts; the same in every time zone
REPORT_SECONDS = 300
RETRY_SECONDS = 60
CALL_SECONDS = 90
BUILD_SECONDS = 2 * 3600  # a build that hangs is stopped, or this computer could never build again
INTELLIGENCE_MINUTES = 55  # models, currents, verification: about half an hour of work, so not in every build
REFUSED = 3  # exit status of a build whose release was refused: what it holds is not what is live
MARKER = Path('var/live/intelligence-health.json')
TRIPS_LEASE = Path('var/trips-first.lease')  # the last lease under which this computer published the forecast for trips first


# ---- signed calls ------------------------------------------------------------------------------------------------

def signature(key, method, path, body, at, number):
    """HMAC-SHA256 over the call, the text of server/feed-host-auth.ts."""
    text = '\n'.join([method, path, str(at), number, hashlib.sha256(body).hexdigest()])
    return hmac.new(key.encode(), text.encode(), hashlib.sha256).hexdigest()


def settings(environ=None):
    """(name, key, site) of this computer, or None when it has no key: then it neither builds nor publishes."""
    environ = os.environ if environ is None else environ
    name, key = environ.get('FEED_HOST_NAME', '').strip(), environ.get('FEED_HOST_KEY', '').strip()
    if not name or not key:
        return None
    if not re.fullmatch('[a-z][a-z0-9]{0,30}', name):
        raise ValueError('FEED_HOST_NAME must be small letters and digits')
    site = environ.get('FEEDS_PUBLIC_BASE', '').strip() or 'https://skippercast.com'
    return name, key, site.rstrip('/')


def ask(path, body, environ=None, *, opener=urlopen, clock=time.time):
    """One signed call. Returns (status, answer); raises OSError or ValueError when there is no usable answer."""
    name, key, site = settings(environ)
    data = json.dumps(body, separators=(',', ':')).encode()
    at, number = int(clock()), secrets.token_hex(16)
    request = Request(site + path, data=data, method='POST', headers={
        'Content-Type': 'application/json', 'User-Agent': 'SkipperCast-feed-host/1.0', 'X-Feed-Host': name, 'X-Feed-Time': str(at),
        'X-Feed-Number': number, 'X-Feed-Signature': signature(key, 'POST', path, data, at, number)})
    try:
        with opener(request, timeout=CALL_SECONDS) as response:
            return response.status, json.load(response)
    except HTTPError as error:
        with error:
            if error.code == 409:
                return 409, json.load(error)
            raise OSError(f'{path} answered {error.code}') from error


# ---- the service -------------------------------------------------------------------------------------------------

def next_slot(now):
    """Next :07 or :37 strictly after now."""
    base = now.replace(second=0, microsecond=0)
    for minute in SLOTS:
        candidate = base.replace(minute=minute)
        if candidate > now:
            return candidate
    return (base + timedelta(hours=1)).replace(minute=SLOTS[0])


class FeedHost:
    """What this computer does next. `report(state)` returns the site's answer or raises; `start(lease)` starts a build
    and returns its process; `clock()` is the UTC time. Call `turn()` every few seconds."""

    def __init__(self, report, start, clock, log=print):
        self.report, self.start, self.clock, self.log = report, start, clock, log
        self.lease = self.built = self.build = self.started = None
        self.next_report = self.next_build = datetime.min.replace(tzinfo=timezone.utc)
        self.again = False

    def turn(self):
        now = self.clock()
        if self.build is not None:
            self.finish(now)
        if now >= self.next_report:
            try:
                answer = self.report('waiting' if self.build is None else 'building')
                lease = answer['lease'] if answer['holder'] else None
                if lease != self.lease:
                    self.log(f'Lease {lease}: this computer builds' if lease else 'The other computer builds')
                self.lease, self.next_report = lease, now + timedelta(seconds=REPORT_SECONDS)
            except (OSError, ValueError, KeyError, TypeError) as error:
                # What it was told last stays: the site checks the lease again before anything goes live.
                self.log(f'::warning title=Report::not answered: {type(error).__name__}: {str(error)[:200]}')
                self.next_report = now + timedelta(seconds=RETRY_SECONDS)
        if self.build is None and self.lease is not None and (self.lease != self.built or now >= self.next_build):
            self.built, self.started, self.next_build = self.lease, now, next_slot(now)
            self.build = self.start(self.lease)

    def finish(self, now):
        """Note a build that ended, or stop one that hangs."""
        code = self.build.poll()
        if code is None:
            if now - self.started < timedelta(seconds=BUILD_SECONDS):
                return
            self.log('::error title=Build::stopped after two hours')
            self.build.stop()
            code = 1
        self.build = None
        self.log(f'Build ended with {code} after {(now - self.started).total_seconds() / 60:.0f} min')
        # Refused: the next build starts from what is live. At once, but only one time in a row.
        self.again = code == REFUSED and not self.again
        if self.again:
            self.next_build = now


class Build:
    """One build in a process group of its own."""

    def __init__(self, lease):
        now = datetime.now(timezone.utc)
        environ = {**os.environ, 'FEED_LEASE': str(lease), 'FEED_RUN_ID': f'{now:%Y%m%dT%H%M%SZ}-{lease}'}
        self.process = subprocess.Popen([sys.executable, '-m', 'skippercast.feed_host', '--cycle'], env=environ, start_new_session=True)

    def poll(self):
        return self.process.poll()

    def stop(self):
        for sign in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(self.process.pid, sign)
                self.process.wait(timeout=30)
                return
            except ProcessLookupError:
                return
            except subprocess.TimeoutExpired:
                continue


def intelligence_due(path, now, minutes=INTELLIGENCE_MINUTES):
    """True when the last intelligence output is missing or older than `minutes`."""
    if not path.is_file():
        return True
    return now.timestamp() - path.stat().st_mtime >= minutes * 60


def cycle(run=subprocess.run, now=None):
    """One build and its summary, with a new lease the forecast for trips before it; 0 when it was published, REFUSED when its release was refused."""
    code, lease = 0, os.environ.get('FEED_LEASE')
    if lease and not (TRIPS_LEASE.is_file() and TRIPS_LEASE.read_text().strip() == lease):
        code = run(['bash', 'scripts/trips_first.sh']).returncode
    if not code:
        due = intelligence_due(MARKER, now or datetime.now(timezone.utc))
        code = run(['bash', 'scripts/live_cycle.sh', *(['--intelligence'] if due else [])]).returncode
    summary = run([sys.executable, 'scripts/report_conditions.py', '--outcome', 'failure' if code else 'success']).returncode
    return code or summary


def serve(turn, sleep=time.sleep):
    stopping = []
    for sign in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sign, lambda *_: stopping.append(True))
    while not stopping:
        turn()
        sleep(5)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--cycle', action='store_true', help='run one build now and stop')
    args = parser.parse_args(argv)
    if args.cycle:
        return cycle()
    if settings() is None:
        print('FEED_HOST_NAME and FEED_HOST_KEY are not set; nothing to do.')
        return 1

    def report(state):
        return ask('/api/feed-hosts/report', {'state': state})[1]
    host = FeedHost(report, Build, lambda: datetime.now(timezone.utc), log=lambda line: print(line, flush=True))
    try:
        serve(host.turn)
    finally:
        if host.build is not None:
            host.build.stop()
    return 0


if __name__ == '__main__':
    sys.exit(main())
