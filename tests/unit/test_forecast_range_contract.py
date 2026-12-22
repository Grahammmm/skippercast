"""Forecast ranged GETs: only an exact 206 slice reaches the GRIB decoder, from either host of the provider."""
from datetime import datetime, timezone
import socket
from types import SimpleNamespace

import pytest

from skippercast.forecast import fetch
from skippercast.forecast.models import ECMWF_GOOGLE, ECMWF_PORTAL, GFS_AWS, GFS_GOOGLE, MODELS
from skippercast.http import ContractError, Headers, HTTPStatusError

INVALID = 'Invalid forecast byte-range response'
SLICE = b'G' * 4  # bytes 100-103
URL = 'https://example.invalid/file.grib2'


class Session:
    """Answers each request from `answers` (a list, or a dict by URL) and records the calls."""

    def __init__(self, answers):
        self.answers = answers
        self.calls = []

    def request(self, method, url, headers=None, **options):
        self.calls.append((method, url, dict(headers or {})))
        answer = self.answers[url] if isinstance(self.answers, dict) else self.answers[len(self.calls) - 1]
        if isinstance(answer, BaseException):
            raise answer
        status, body, header_items = answer
        return SimpleNamespace(status=status, body=body, headers=Headers(header_items.items()))


def ranged(status=206, body=SLICE, content_range='bytes 100-103/1000', name='Content-Range'):
    return (status, body, {name: content_range} if content_range is not None else {})


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def refuse(*args, **kwargs):
        raise AssertionError('network access attempted')
    monkeypatch.setattr(socket, 'getaddrinfo', refuse)
    monkeypatch.setattr(socket, 'create_connection', refuse)
    monkeypatch.setattr(fetch, 'backoff', lambda retry: 0)
    monkeypatch.setattr(fetch, '_FAILED', set())


def get(answer, byte_range=(100, 103)):
    session = Session([answer])
    result = fetch.http(URL, byte_range, session=session)
    start, end = byte_range
    assert session.calls == [('GET', URL, {'Range': f'bytes={start}-' + ('' if end is None else str(end))})]
    return result


def refused(answer, byte_range=(100, 103)):
    with pytest.raises(ContractError) as caught:
        fetch.http(URL, byte_range, session=Session([answer]))
    assert str(caught.value) == INVALID


def test_bounded_range_requires_206_even_for_zero_start():
    assert get(ranged()) == SLICE
    assert get(ranged(body=b'ABCD', content_range='bytes 0-3/1000'), (0, 3)) == b'ABCD'
    refused(ranged(status=200, content_range=None))
    refused(ranged(status=200))  # 200 with a matching Content-Range and exact length
    refused(ranged(status=200, body=b'ABCD', content_range=None), (0, 3))
    refused(ranged(status=200, body=b'ABCD', content_range='bytes 0-3/4'), (0, 3))


@pytest.mark.parametrize('content_range', [
    None, 'bytes 101-104/1000', 'bytes 100-104/1000', 'bytes 100-102/1000', 'bytes 103-100/1000',
    'items 100-103/1000', 'bytes 100-103/103', 'bytes 100-103/50', 'bytes 100-103/abc',
    'bytes 100-103/1000 junk', 'junk bytes 100-103/1000', 'bytes 100-103/1000, 200-203/1000',
    'bytes -100-103/1000', 'bytes +100-103/1000', 'bytes */1000', 'bytes 100-/1000', '',
    'multipart/byteranges; boundary=x',
])
def test_content_range_must_match_requested_slice(content_range):
    refused(ranged(content_range=content_range))


@pytest.mark.parametrize('body', [b'GGG', b'GGGGG', b'', None])
def test_body_length_must_match_content_range(body):
    refused(ranged(body=body))


def test_content_range_header_name_case_and_whitespace():
    assert get(ranged(name='content-range')) == SLICE
    assert get(ranged(name='CONTENT-RANGE', content_range='  bytes 100-103/1000  ')) == SLICE
    assert get(ranged(content_range='bytes 100-103/*')) == SLICE  # bounded, unknown total


def test_open_ended_range_consistency():
    tail = b'T' * 900
    assert get(ranged(body=tail, content_range='bytes 100-999/1000'), (100, None)) == tail
    assert get(ranged(body=b'xyz', content_range='bytes 100-102/*'), (100, None)) == b'xyz'
    refused(ranged(body=tail, content_range='bytes 101-1000/1001'), (100, None))  # wrong start
    refused(ranged(body=b'xyz', content_range='bytes 100-102/1000'), (100, None))  # ends before known EOF
    refused(ranged(body=b'', content_range='bytes 100-99/1000'), (100, None))
    refused(ranged(body=b'', content_range='bytes 100-102/*'), (100, None))
    refused(ranged(status=200, body=tail, content_range=None), (100, None))


def test_nonrange_get_head_and_missing_files_unchanged():
    index = b'{"param": "10u"}'
    session = Session([(200, index, {})])
    assert fetch.http(URL, session=session) == index
    assert session.calls == [('GET', URL, {})]
    session = Session([(200, None, {})])
    assert fetch.http(URL, method='HEAD', session=session) == b''
    assert session.calls == [('HEAD', URL, {})]
    for status in (403, 404):
        assert fetch.http(URL, (0, 3), session=Session([HTTPStatusError('missing', status)])) is None
    with pytest.raises(HTTPStatusError):
        fetch.http(URL, (0, 3), session=Session([HTTPStatusError('server', 500)]))


def patch_session(monkeypatch, answers):
    session = Session(answers)
    monkeypatch.setattr(fetch, 'default_session', lambda: session)
    return session


FILES = {'ecmwf': (ECMWF_GOOGLE, ECMWF_PORTAL, '/20260927/00z/ifs/0p25/oper/x.grib2'),
         'noaa': (GFS_AWS, GFS_GOOGLE, '/gfs.20260927/00/atmos/gfs.t00z.pgrb2.0p25.f000')}


@pytest.fixture(params=FILES)
def copies(request):
    """The same file on the provider's first and second host."""
    first, second, path = FILES[request.param]
    return first + path, second + path


def test_mirror_recovers_from_invalid_first_range(monkeypatch, copies):
    first, second = copies
    session = patch_session(monkeypatch, {first: ranged(status=200, content_range=None), second: ranged()})
    assert fetch.download_all([('u10', first, (100, 103))]) == {'u10': SLICE}
    assert [call[1] for call in session.calls] == [first, second]
    assert {call[2]['Range'] for call in session.calls} == {'bytes=100-103'}


def test_both_hosts_invalid_or_missing_fails(monkeypatch, copies):
    first, second = copies
    session = patch_session(monkeypatch, {first: ranged(status=200), second: ranged(body=b'GG')})
    with pytest.raises(ContractError):
        fetch.download_all([('u10', first, (100, 103))])
    assert [call[1] for call in session.calls] == [first, second]
    patch_session(monkeypatch, {url: HTTPStatusError('missing', 404) for url in copies})
    with pytest.raises(FileNotFoundError):
        fetch.download_all([('u10', first, (100, 103))])


def test_a_host_that_dies_during_a_build_is_not_waited_for_again(monkeypatch, copies):
    first, second = copies
    session = patch_session(monkeypatch, {first: OSError('timed out'), second: ranged()})
    assert fetch.download_all([(name, first, (100, 103)) for name in 'abc'], workers=1) == dict.fromkeys('abc', SLICE)
    assert [call[1] for call in session.calls] == [first, second, second, second]


@pytest.mark.parametrize('down', [True, False])
def test_noaa_step_missing_on_one_host_is_planned_from_the_other(monkeypatch, down):
    def http(url, **kwargs):
        if url.startswith(GFS_AWS):
            if down:
                raise OSError('AWS down')
            return None  # 2026-11-17: AWS lacked one index of an otherwise complete run for eight hours
        field = 'UGRD:10 m above ground' if 'sflux' in url else 'GUST:surface'
        return f'1:0:d=2026092700:{field}:24 hour fcst:\n2:50:d=2026092700:TMP:surface:24 hour fcst:\n'.encode()

    monkeypatch.setattr(fetch, 'http', http)
    model, cycle = MODELS['gfs_global'], datetime(2026, 9, 27, tzinfo=timezone.utc)
    plan = fetch.plan_step(model, cycle, 24, [(name, model.field(name).select) for name in ('u10', 'gust')])
    root = GFS_GOOGLE + '/gfs.20260927/00/atmos/gfs.t00z.'
    assert sorted(plan) == [('gust', root + 'pgrb2.0p25.f024', (0, 49)), ('u10', root + 'sfluxgrbf024.grib2', (0, 49))]
