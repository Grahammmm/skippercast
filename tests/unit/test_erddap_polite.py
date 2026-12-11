"""Polite ERDDAP session (spec fb-feed-intake-erddap-1210, AGE-2685): the owner's 2026-12-10 yes covers only the ERDDAP
paths of the named public US-government / IOOS hosts; at most 1 request per 5 s per host; every other host keeps
robots.txt; 429/503 backs off; repeated reads come from the process memo.

Offline: a local plain-HTTP server stands in for every host (as in test_fleet_net). Its robots.txt disallows
everything, as coastwatch.noaa.gov's disallows /erddap/.
"""
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import socket
import threading
import time
import unittest

from skippercast import http
from skippercast.fleet.net import Skipped
from skippercast.pipeline import collect, erddap_polite
from skippercast.pipeline.erddap_polite import INTERVAL, PoliteSession, robots_exempt

ROBOTS = b"User-agent: *\nDisallow: /\n"
REAL_INTERVAL = 0.2  # the threaded tests run on the real clock with a short interval


class _Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        host = self.headers.get("Host", "").split(":")[0]
        started = time.monotonic()
        self.server.hits.append((host, self.path, self.headers.get("User-Agent")))
        if self.path == "/robots.txt" and host in self.server.robots_moved:  # as a host moving its robots.txt
            self._redirect(self.server.robots_moved[host])
            return
        if self.path == "/robots.txt" and host in self.server.robots_status:
            status, body = self.server.robots_status[host], b"busy"
        elif self.path == "/robots.txt":
            if self.server.robots_gate is not None:  # hold a robots.txt read open while another thread runs
                self.server.robots_started.set()
                self.server.robots_gate.wait(5)
            status, body = 200, ROBOTS
        elif self.path.startswith("/erddap/moved"):  # as coastwatch.pfeg.noaa.gov sends some datasets on
            self._redirect("https://coastwatch.noaa.gov/erddap/busy" + self.path[len("/erddap/moved"):])
            return
        elif self.path.startswith("/erddap/elsewhere"):  # a redirect off the exemption, to a robots-disallowed path
            self._redirect("https://data.example.org/erddap/griddap/x.json")
            return
        elif self.path.startswith("/erddap/held-busy"):  # 503 once the test lets the in-flight read finish
            self.server.busy_started.set()
            self.server.busy_gate.wait(5)
            status, body = 503, b"busy"
        elif self.path.startswith("/erddap/busy"):
            status, body = 503, b"busy"
        elif self.path.startswith("/erddap/missing"):  # as an unknown datasetID, answered at once
            status, body = 404, b"missing"
        elif self.path.startswith("/erddap/stalled-missing"):  # the same 404, after 20 s on the test's fake clock
            self.server.advance(20.0)
            status, body = 404, b"missing"
        elif self.path.startswith("/erddap/stalled-moved"):  # 20 s (fake clock), then on to a dataset that 404s at once
            self.server.advance(20.0)
            self._redirect("https://coastwatch.noaa.gov/erddap/missing" + self.path[len("/erddap/stalled-moved"):])
            return
        elif self.path.startswith("/erddap/slow-moved"):  # a slow answer (real clock), then on to coastwatch.noaa.gov
            self.server.hang_started.set()
            time.sleep(0.3)
            self._redirect("https://coastwatch.noaa.gov/erddap/griddap" + self.path[len("/erddap/slow-moved"):])
            return
        elif self.path.startswith("/erddap/hang"):  # no answer within the client's timeout
            self.server.hang_started.set()
            time.sleep(0.5)
            status, body = 200, b"{}"
        elif self.path.startswith("/erddap/held-open"):  # a reply held open mid-body until the test lets it finish
            self._held_open_reply(started)
            return
        else:
            if self.path.startswith("/erddap/slow"):
                time.sleep(0.03)
            status, body = 200, b'{"ok": "' + self.path.encode() + b'"}'
        # Record the span before the client can see the reply: otherwise a loaded machine can let the test read
        # spans before this thread appends (5 != 6) or start the next request before this end time is taken.
        self.server.spans.append((self.path, started, time.monotonic()))
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _held_open_reply(self, started):
        body = b'{"ok": "held-open"}'
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body[:5])
        self.server.open_started.set()
        self.server.open_gate.wait(5)
        # Stamped before the last bytes go out, so the client cannot have finished its read before this time.
        self.server.open_released = time.monotonic()
        self.server.spans.append((self.path, started, self.server.open_released))
        self.wfile.write(body[5:])

    def _redirect(self, location):
        self.send_response(302)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *args):
        pass


class _NamedConnection(HTTPConnection):
    """A connection to the local server that sends the asked host's name, so the handler can tell hosts apart."""

    def __init__(self, name, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.name = name

    def putrequest(self, method, url, skip_host=False, skip_accept_encoding=False):
        super().putrequest(method, url, skip_host=True, skip_accept_encoding=skip_accept_encoding)
        self.putheader("Host", self.name)


class PoliteSessionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        cls.server.hits = []
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        self.server.hits.clear()
        self.server.spans = []
        self.server.robots_gate = None
        self.server.robots_started = threading.Event()
        self.server.busy_gate = threading.Event()
        self.server.busy_started = threading.Event()
        self.server.open_gate = threading.Event()
        self.server.open_started = threading.Event()
        self.server.open_released = None
        self.server.hang_started = threading.Event()
        self.server.robots_status = {}
        self.server.robots_moved = {}
        self.now = [100.0]
        self.slept = []
        self.server.advance = lambda seconds: self.now.__setitem__(0, self.now[0] + seconds)

        def factory(host, port, addresses, context=None, timeout=None):
            return _NamedConnection(host, "127.0.0.1", self.server.server_address[1], timeout=timeout)

        def resolver(host, port, type=None):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]

        def sleep(seconds):
            self.slept.append(round(seconds, 3))
            self.now[0] += seconds

        self.connection = dict(connection_factory=factory, resolver=resolver, cache=None, wall_clock=lambda: 0.0)
        self.net = PoliteSession({"data.example.org"}, sleep=sleep, clock=lambda: self.now[0], attempts=2,
                                 backoff_base=1.0, rand=lambda: 1.0, **self.connection)

    def real_clock_session(self, sleep=time.sleep, **options):
        options = {"attempts": 2, "backoff_base": 0.01, "rand": lambda: 1.0, **options}
        return PoliteSession({"data.example.org"}, interval=REAL_INTERVAL, sleep=sleep, clock=time.monotonic,
                             **options, **self.connection)

    @staticmethod
    def run_threads(targets):
        results = [None] * len(targets)

        def run(i, call):
            try:
                results[i] = call()
            except Exception as error:  # noqa: BLE001 - the test inspects what each thread got
                results[i] = error

        threads = [threading.Thread(target=run, args=(i, call)) for i, call in enumerate(targets)]
        for t in threads:
            t.start()
        return threads, results

    def test_only_erddap_paths_of_named_hosts_are_exempt(self):
        self.assertTrue(robots_exempt("https://coastwatch.noaa.gov/erddap/griddap/noaacwBLENDEDsshDaily.json?sla"))
        self.assertTrue(robots_exempt("https://erddap.cencoos.org/erddap/tabledap/x.csv"))
        self.assertTrue(robots_exempt("https://gliders.ioos.us/erddap/tabledap/x.csv"))
        self.assertFalse(robots_exempt("https://coastwatch.noaa.gov/thredds/x.nc"))
        self.assertFalse(robots_exempt("https://oceanview.pfeg.noaa.gov/erddap/tabledap/x.csv"))  # not in the yes
        self.assertFalse(robots_exempt("https://erddap.bco-dmo.org/erddap/tabledap/x.csv"))

    def test_named_erddap_host_read_despite_robots_at_most_once_per_5_s(self):
        for i in range(3):
            self.net.get(f"https://coastwatch.noaa.gov/erddap/griddap/d{i}.json")
        paths = [p for h, p, _ in self.server.hits]
        self.assertEqual(paths, ["/erddap/griddap/d0.json", "/erddap/griddap/d1.json", "/erddap/griddap/d2.json"])  # no robots read
        self.assertEqual(self.slept, [INTERVAL, INTERVAL])
        self.assertEqual(INTERVAL, 5.0)
        self.assertTrue(all("skippercast.com/about" in ua and "1 request per 5 s" in ua for _h, _p, ua in self.server.hits))

    def test_interval_is_per_host(self):
        self.net.get("https://coastwatch.noaa.gov/erddap/a.json")
        self.net.get("https://erddap.cencoos.org/erddap/a.json")
        self.assertEqual(self.slept, [])
        self.net.get("https://erddap.cencoos.org/erddap/b.json")
        self.assertEqual(self.slept, [INTERVAL])

    def test_interval_holds_across_threads_even_when_sleeps_wake_early_or_late(self):
        # Real clock: every connection to the host starts at least the interval after the previous one ended, with
        # no overlap, although sleeps here wake early (half the asked time) or late (up to 0.15 s extra).
        calls = iter(range(10_000))

        def erratic_sleep(seconds):
            n = next(calls)
            time.sleep(seconds / 2 if n % 2 else seconds + 0.05 * (n % 4))

        net = self.real_clock_session(sleep=erratic_sleep)
        threads, results = self.run_threads(
            [lambda i=i: net.get(f"https://coastwatch.noaa.gov/erddap/slow{i}.json") for i in range(6)])
        for t in threads:
            t.join(30)
        self.assertTrue(all(isinstance(r, http.Response) for r in results), results)
        spans = sorted((start, end) for path, start, end in self.server.spans if path.startswith("/erddap/slow"))
        self.assertEqual(len(spans), 6)
        for (start, end), (next_start, _end) in zip(spans, spans[1:]):
            self.assertGreater(next_start, end)  # one connection at a time
            self.assertGreaterEqual(next_start - start, REAL_INTERVAL)

    def test_next_request_waits_until_the_previous_response_has_been_read(self):
        # The first reply is held open mid-body. A second request to the host must not connect while it is open, and
        # must start at least the interval after the last bytes were released (the span tests above stop at the reply).
        net = self.real_clock_session()
        first, first_result = self.run_threads([lambda: net.get("https://coastwatch.noaa.gov/erddap/held-open.json")])
        try:
            self.assertTrue(self.server.open_started.wait(5))
            second, second_result = self.run_threads([lambda: net.get("https://coastwatch.noaa.gov/erddap/after.json")])
            time.sleep(5 * REAL_INTERVAL)  # an overlapping client would have connected long before this
            self.assertEqual([p for _h, p, _ua in self.server.hits], ["/erddap/held-open.json"])
        finally:
            self.server.open_gate.set()
        for t in first + second:
            t.join(30)
        self.assertEqual(first_result[0].body, b'{"ok": "held-open"}')
        self.assertIsInstance(second_result[0], http.Response)
        after_start = next(start for path, start, _end in self.server.spans if path == "/erddap/after.json")
        self.assertGreaterEqual(after_start - self.server.open_released, REAL_INTERVAL)

    def test_other_host_still_honours_robots(self):
        with self.assertRaises(Skipped) as caught:
            self.net.get("https://data.example.org/erddap/griddap/x.json")
        self.assertEqual(caught.exception.reason, "robots")
        self.assertEqual([p for _h, p, _ua in self.server.hits], ["/robots.txt"])

    def test_non_erddap_path_on_named_host_still_honours_robots(self):
        with self.assertRaises(Skipped) as caught:
            self.net.get("https://coastwatch.noaa.gov/thredds/x.nc")
        self.assertEqual(caught.exception.reason, "robots")
        self.assertEqual([p for _h, p, _ua in self.server.hits], ["/robots.txt"])

    def test_unlisted_host_refused_without_a_connection(self):
        with self.assertRaises(Skipped) as caught:
            self.net.get("https://oceanview.pfeg.noaa.gov/erddap/tabledap/x.csv")
        self.assertEqual(caught.exception.reason, "not-allowlisted")
        self.assertEqual(self.server.hits, [])

    def test_503_retried_once_then_host_left_alone_for_the_run(self):
        with self.assertRaises(http.HTTPStatusError):
            self.net.get("https://coastwatch.noaa.gov/erddap/busy.json")
        self.assertEqual(len(self.server.hits), 2)  # one retry, spaced by at least the interval (backoff + wait)
        self.assertGreaterEqual(sum(self.slept), INTERVAL)
        with self.assertRaises(Skipped) as caught:
            self.net.get("https://coastwatch.noaa.gov/erddap/griddap/other.json")
        self.assertEqual(caught.exception.reason, "backoff")
        self.assertEqual(len(self.server.hits), 2)
        self.net.get("https://erddap.cencoos.org/erddap/a.json")  # other hosts unaffected

    def test_fast_failure_leaves_the_host_open(self):
        with self.assertRaises(http.HTTPStatusError):
            self.net.get("https://coastwatch.noaa.gov/erddap/missing/a.json")
        self.assertEqual(self.net.cooled, set())
        self.net.get("https://coastwatch.noaa.gov/erddap/griddap/other.json")
        self.assertEqual(len(self.server.hits), 2)

    def test_slow_failure_leaves_the_host_alone_for_the_run(self):
        with self.assertRaises(http.HTTPStatusError):
            self.net.get("https://coastwatch.noaa.gov/erddap/stalled-missing/a.json")
        self.assertEqual(self.net.cooled, {"coastwatch.noaa.gov"})
        with self.assertRaises(Skipped) as caught:  # the next region's read costs nothing
            self.net.get("https://coastwatch.noaa.gov/erddap/griddap/other.json")
        self.assertEqual(caught.exception.reason, "backoff")
        self.assertEqual(len(self.server.hits), 1)
        self.net.get("https://coastwatch.pfeg.noaa.gov/erddap/a.json")  # other hosts unaffected

    def test_timeout_leaves_the_host_alone_for_the_run(self):
        net = self.real_clock_session(slow_failure=0.05)
        with self.assertRaises(http.TransportError):
            net.get("https://coastwatch.noaa.gov/erddap/hang/a.json", timeout=0.1)
        self.assertEqual(net.cooled, {"coastwatch.noaa.gov"})
        hits = len(self.server.hits)
        with self.assertRaises(Skipped) as caught:
            net.get("https://coastwatch.noaa.gov/erddap/griddap/other.json")
        self.assertEqual(caught.exception.reason, "backoff")
        self.assertEqual(len(self.server.hits), hits)

    def test_threads_waiting_on_a_host_are_refused_once_its_slow_read_fails(self):
        # A's read times out (a slow connection) while B and C queue for the host. A's retry is the only further
        # connection (the host is held for A's request), A fails -> cooled; B and C never connect.
        net = self.real_clock_session(slow_failure=0.05)
        first, a = self.run_threads([lambda: net.get("https://coastwatch.noaa.gov/erddap/hang/a.json", timeout=0.3)])
        self.assertTrue(self.server.hang_started.wait(5))
        queued, rest = self.run_threads(
            [lambda i=i: net.get(f"https://coastwatch.noaa.gov/erddap/griddap/q{i}.json") for i in range(2)])
        for t in first + queued:
            t.join(30)
        self.assertIsInstance(a[0], http.TransportError)
        self.assertEqual([type(r) for r in rest], [Skipped, Skipped])
        self.assertEqual({r.reason for r in rest}, {"backoff"})
        self.assertEqual([p for _h, p, _ua in self.server.hits], ["/erddap/hang/a.json", "/erddap/hang/a.json"])

    def test_slow_hop_then_fast_failure_on_a_redirect_target_cools_the_slow_host(self):
        with self.assertRaises(http.HTTPStatusError):
            self.net.get("https://coastwatch.pfeg.noaa.gov/erddap/stalled-moved/a.json")
        self.assertEqual(self.net.cooled, {"coastwatch.pfeg.noaa.gov"})
        self.assertEqual(self.host_paths(), [("coastwatch.pfeg.noaa.gov", "/erddap/stalled-moved/a.json"),
                                             ("coastwatch.noaa.gov", "/erddap/missing/a.json")])
        self.net.get("https://coastwatch.noaa.gov/erddap/griddap/other.json")  # the fast target stays open
        with self.assertRaises(Skipped) as caught:
            self.net.get("https://coastwatch.pfeg.noaa.gov/erddap/griddap/x.json")
        self.assertEqual(caught.exception.reason, "backoff")
        self.assertEqual(len(self.server.hits), 3)

    def test_a_request_holding_a_host_is_refused_rather_than_wait_for_another_hold(self):
        # Two requests each holding one host and asking for the other's would wait on each other for ever.
        net = self.fake_clock_session()
        net._held["coastwatch.noaa.gov"] = -1  # another request's hold

        def holding_read():
            with net._cond:
                net._held["coastwatch.pfeg.noaa.gov"] = threading.get_ident()
            return net.get("https://coastwatch.noaa.gov/erddap/griddap/x.json")

        threads, result = self.run_threads([holding_read])
        threads[0].join(5)
        self.assertFalse(threads[0].is_alive())
        self.assertEqual((type(result[0]), result[0].reason), (Skipped, "backoff"))
        self.assertEqual(self.server.hits, [])

    def test_slow_redirect_refused_onto_a_held_host_still_cools_the_slow_host(self):
        # A's pfeg hop is slow, then redirects to coastwatch.noaa.gov, which another request holds after a 503: the
        # hop is refused (Skipped backoff-redirect, not a SourceError). pfeg must still be cooled, and B, queued on
        # pfeg during A's slow hop, is refused without connecting.
        net = self.real_clock_session(slow_failure=0.05)
        net._held["coastwatch.noaa.gov"] = -1  # another request's 503 hold
        first, a = self.run_threads([lambda: net.get("https://coastwatch.pfeg.noaa.gov/erddap/slow-moved/x.json")])
        self.assertTrue(self.server.hang_started.wait(5))
        queued, b = self.run_threads([lambda: net.get("https://coastwatch.pfeg.noaa.gov/erddap/griddap/q.json")])
        for t in first + queued:
            t.join(30)
        self.assertEqual((type(a[0]), a[0].reason), (Skipped, "backoff-redirect"))
        self.assertEqual(net.cooled, {"coastwatch.pfeg.noaa.gov"})
        self.assertEqual((type(b[0]), b[0].reason), (Skipped, "backoff"))
        self.assertEqual(self.host_paths(), [("coastwatch.pfeg.noaa.gov", "/erddap/slow-moved/x.json")])
        self.assertNotIn("coastwatch.pfeg.noaa.gov", net._held)

    def test_503_after_a_redirect_cools_the_host_that_answered(self):
        with self.assertRaises(http.HTTPStatusError):
            self.net.get("https://coastwatch.pfeg.noaa.gov/erddap/moved/a.json")
        self.assertEqual(self.net.cooled, {"coastwatch.noaa.gov"})
        self.net.get("https://coastwatch.pfeg.noaa.gov/erddap/griddap/x.json")  # the asking host keeps working
        hits = len(self.server.hits)
        with self.assertRaises(Skipped) as caught:  # a redirect onto the cooled host is refused before connecting
            self.net.get("https://coastwatch.pfeg.noaa.gov/erddap/moved/b.json")
        self.assertEqual(caught.exception.reason, "backoff-redirect")
        self.assertEqual(len(self.server.hits), hits + 1)

    def test_threads_waiting_on_a_host_are_refused_once_it_answers_503(self):
        # A's read is in flight on the host; B and C queue for it. A gets 503, retries (B and C may not connect in
        # between: the host is held for A's request), gets 503 again -> cooled; B and C never connect.
        net = self.real_clock_session()
        first, a = self.run_threads([lambda: net.get("https://coastwatch.noaa.gov/erddap/held-busy.json")])
        self.assertTrue(self.server.busy_started.wait(5))
        queued, rest = self.run_threads(
            [lambda i=i: net.get(f"https://coastwatch.noaa.gov/erddap/griddap/q{i}.json") for i in range(2)])
        time.sleep(0.1)  # B and C are now waiting for the host
        self.server.busy_gate.set()
        for t in first + queued:
            t.join(30)
        self.assertIsInstance(a[0], http.HTTPStatusError)
        self.assertEqual([type(r) for r in rest], [Skipped, Skipped])
        self.assertEqual({r.reason for r in rest}, {"backoff"})
        self.assertEqual([p for _h, p, _ua in self.server.hits], ["/erddap/held-busy.json", "/erddap/held-busy.json"])

    def test_cooling_while_a_thread_sleeps_in_the_gate_refuses_its_connection(self):
        self.net.get("https://coastwatch.noaa.gov/erddap/a.json")

        def sleep(seconds):  # another thread's read ends in 503 while this one waits out the interval
            self.now[0] += seconds
            self.net.cooled.add("coastwatch.noaa.gov")

        self.net.sleep = sleep
        with self.assertRaises(Skipped) as caught:
            self.net.get("https://coastwatch.noaa.gov/erddap/b.json")
        self.assertEqual(caught.exception.reason, "backoff")
        self.assertEqual([p for _h, p, _ua in self.server.hits], ["/erddap/a.json"])

    def test_another_threads_robots_lookup_never_lets_a_redirect_skip_robots(self):
        # Thread 1 is mid robots.txt lookup for data.example.org (FleetSession's _internal_robots on); thread 2's
        # exempt read redirects onto a robots-disallowed data.example.org path. It must be refused, not fetched.
        net = self.real_clock_session()
        self.server.robots_gate = threading.Event()
        lookup, one = self.run_threads([lambda: net.get("https://data.example.org/erddap/griddap/y.json")])
        self.assertTrue(self.server.robots_started.wait(5))
        redirect, two = self.run_threads([lambda: net.get("https://coastwatch.noaa.gov/erddap/elsewhere.json")])
        time.sleep(0.1)
        self.server.robots_gate.set()
        for t in lookup + redirect:
            t.join(30)
        self.assertEqual((type(one[0]), one[0].reason), (Skipped, "robots"))
        self.assertEqual((type(two[0]), two[0].reason), (Skipped, "robots-redirect"))
        # data.example.org was asked only for its robots.txt, once.
        self.assertEqual([p for _h, p, _ua in self.server.hits], ["/robots.txt", "/erddap/elsewhere.json"])

    def fake_clock_session(self):
        def sleep(seconds):
            self.now[0] += seconds

        return PoliteSession({"data.example.org"}, sleep=sleep, clock=lambda: self.now[0], attempts=2,
                             backoff_base=1.0, rand=lambda: 1.0, **self.connection)

    def host_paths(self):
        return [(h, p) for h, p, _ua in self.server.hits]

    def test_final_robots_429_or_503_cools_the_host_for_exempt_reads_too(self):
        for status in (503, 429):
            with self.subTest(status=status):
                self.server.hits.clear()
                self.server.robots_status = {"coastwatch.noaa.gov": status}
                net = self.fake_clock_session()
                with self.assertRaises(Skipped) as caught:  # robots.txt answers 429/503, retried once, still 429/503
                    net.get("https://coastwatch.noaa.gov/thredds/x.nc")
                self.assertEqual(caught.exception.reason, "backoff")
                self.assertEqual(net.cooled, {"coastwatch.noaa.gov"})
                self.assertEqual(self.host_paths(), [("coastwatch.noaa.gov", "/robots.txt")] * 2)
                with self.assertRaises(Skipped) as caught:  # the exempt ERDDAP path no longer contacts the host
                    net.get("https://coastwatch.noaa.gov/erddap/griddap/x.json")
                self.assertEqual(caught.exception.reason, "backoff")
                self.assertEqual(len(self.server.hits), 2)
                net.get("https://erddap.cencoos.org/erddap/a.json")  # other hosts unaffected

    def test_robots_503_after_a_redirect_cools_the_host_that_answered(self):
        self.server.robots_moved = {"coastwatch.pfeg.noaa.gov": "https://coastwatch.noaa.gov/robots.txt"}
        self.server.robots_status = {"coastwatch.noaa.gov": 503}
        with self.assertRaises(Skipped):
            self.net.get("https://coastwatch.pfeg.noaa.gov/thredds/x.nc")
        self.assertEqual(self.net.cooled, {"coastwatch.noaa.gov"})
        hits = len(self.server.hits)
        with self.assertRaises(Skipped) as caught:
            self.net.get("https://coastwatch.noaa.gov/erddap/griddap/x.json")
        self.assertEqual(caught.exception.reason, "backoff")
        self.assertEqual(len(self.server.hits), hits)
        self.net.get("https://coastwatch.pfeg.noaa.gov/erddap/griddap/x.json")  # the asking host keeps working

    def test_robots_redirect_onto_a_cooled_host_is_not_followed_or_cached(self):
        self.net.cooled.add("coastwatch.noaa.gov")
        self.server.robots_moved = {"coastwatch.pfeg.noaa.gov": "https://coastwatch.noaa.gov/robots.txt"}
        with self.assertRaises(Skipped) as caught:
            self.net.get("https://coastwatch.pfeg.noaa.gov/thredds/x.nc")
        self.assertEqual(caught.exception.reason, "backoff")
        self.assertEqual(self.host_paths(), [("coastwatch.pfeg.noaa.gov", "/robots.txt")])
        self.assertNotIn("coastwatch.pfeg.noaa.gov", self.net._robots)  # fail closed now, asked again next time

    def test_robots_lookup_during_another_threads_503_hold_does_not_connect(self):
        # A's exempt read is in flight and gets 503; B's non-exempt read on the same host needs robots.txt. Between
        # A's 503 and its retry (and after, once the host is cooled) B's lookup must not connect: it fails closed.
        net = self.real_clock_session()
        first, a = self.run_threads([lambda: net.get("https://coastwatch.noaa.gov/erddap/held-busy.json")])
        self.assertTrue(self.server.busy_started.wait(5))
        second, b = self.run_threads([lambda: net.get("https://coastwatch.noaa.gov/thredds/x.nc")])
        time.sleep(0.1)  # B's robots lookup now waits for the host
        self.server.busy_gate.set()
        for t in first + second:
            t.join(30)
        self.assertIsInstance(a[0], http.HTTPStatusError)
        self.assertEqual((type(b[0]), b[0].reason), (Skipped, "backoff"))
        self.assertEqual([p for _h, p, _ua in self.server.hits], ["/erddap/held-busy.json", "/erddap/held-busy.json"])
        self.assertNotIn("coastwatch.noaa.gov", net._robots)

    def test_robots_request_state_is_per_thread(self):
        self.net._checked, self.net._internal_robots = "https://data.example.org/x", True
        seen = []
        t = threading.Thread(target=lambda: seen.append((self.net._checked, self.net._internal_robots)))
        t.start()
        t.join()
        self.assertEqual(seen, [(None, False)])

    def test_repeat_read_comes_from_the_process_memo(self):
        first = self.net.get("https://coastwatch.noaa.gov/erddap/info/d/index.json")
        again = self.net.get("https://coastwatch.noaa.gov/erddap/info/d/index.json")
        self.assertEqual(first.body, again.body)
        self.assertEqual(len(self.server.hits), 1)
        self.assertEqual(self.slept, [])

    def test_collector_client_reads_through_the_polite_session(self):
        client = collect.client_factory(self.net)(None)
        self.assertEqual(client.get("https://coastwatch.noaa.gov/erddap/info/x/index.json", True),
                         {"ok": "/erddap/info/x/index.json"})
        self.assertEqual(client.requests[-1]["http_status"], 200)


def test_default_session_is_shared_and_scoped():
    session = erddap_polite.default_session()
    assert session is erddap_polite.default_session()
    assert session.interval == 5.0
    assert session.hosts == set(erddap_polite.HOSTS)
