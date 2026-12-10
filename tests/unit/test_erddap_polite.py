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
import unittest

from skippercast import http
from skippercast.fleet.net import Skipped
from skippercast.pipeline import collect, erddap_polite
from skippercast.pipeline.erddap_polite import INTERVAL, PoliteSession, robots_exempt

ROBOTS = b"User-agent: *\nDisallow: /\n"


class _Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        host = self.headers.get("Host", "").split(":")[0]
        self.server.hits.append((host, self.path, self.headers.get("User-Agent")))
        if self.path == "/robots.txt":
            status, body = 200, ROBOTS
        elif self.path.startswith("/erddap/moved"):  # as coastwatch.pfeg.noaa.gov sends some datasets on
            self.send_response(302)
            self.send_header("Location", "https://coastwatch.noaa.gov/erddap/busy" + self.path[len("/erddap/moved"):])
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        elif self.path.startswith("/erddap/busy"):
            status, body = 503, b"busy"
        else:
            status, body = 200, b'{"ok": "' + self.path.encode() + b'"}'
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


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
        self.now = [100.0]
        self.slept = []

        def factory(host, port, addresses, context=None, timeout=None):
            return HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=timeout)

        def resolver(host, port, type=None):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]

        def sleep(seconds):
            self.slept.append(round(seconds, 3))
            self.now[0] += seconds

        self.net = PoliteSession({"data.example.org"}, sleep=sleep, clock=lambda: self.now[0], wall_clock=lambda: 0.0,
                                 connection_factory=factory, resolver=resolver, cache=None, attempts=2,
                                 backoff_base=1.0, rand=lambda: 1.0)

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

    def test_interval_holds_across_threads(self):
        # The clock stands still while threads wait, so each thread's reserved slot shows as its wait.
        self.net.sleep = self.net.session.sleep = self.slept.append
        threads = [threading.Thread(target=self.net.get, args=(f"https://coastwatch.noaa.gov/erddap/t{i}.json",))
                   for i in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(sorted(self.slept), [INTERVAL, 2 * INTERVAL, 3 * INTERVAL])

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
