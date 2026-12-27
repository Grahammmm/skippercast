"""Find the latest complete model cycle and download only the GRIB messages needed.

Both providers publish a per-file index: NOAA a text `.idx` (offset per message),
ECMWF a JSON-lines `.index` (offset and length). Each field is one HTTP range
request, so a run downloads megabytes per hour of forecast, not whole files.
"""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
import random
import re

from ..http import ContractError, HTTPStatusError, default_session
from ..log import get_logger
from .models import ECMWF_GOOGLE, ECMWF_PORTAL, GEFS_AWS, GEFS_GOOGLE, GFS_AWS, GFS_GOOGLE

RETRIES = 7
# Any error status except "not there" (403/404 from S3 and ECMWF) is retried.
RETRY_STATUSES = frozenset(range(400, 600)) - {403, 404}
MAX_BYTES = 512 * 1024 * 1024  # one GRIB message or index; far above any real field
INVALID_RANGE = 'Invalid forecast byte-range response'
# Both hosts of a family carry the provider's own files, byte for byte, so an index read from one gives the byte
# ranges of the other. NOAA's second copy is Google's, not NOMADS: a build makes about 2,500 small requests.
# ECMWF's AWS copy is left out: at times it answers even single requests with 503, and builds from it took up to 22 minutes.
HOSTS = {'gfs': (GFS_AWS, GFS_GOOGLE), 'gefs': (GEFS_AWS, GEFS_GOOGLE), 'ecmwf': (ECMWF_GOOGLE, ECMWF_PORTAL)}
_FAILED = set()  # hosts that failed in this process; asked last from then on, so a hang is paid for once


def backoff(retry):
    """Seconds before retry `retry` (1-based): 2, 4, 8, 16, then 30, each plus up to as much jitter.

    S3 answers bursts with 503 Slow Down; this is the schedule the tile builder has always used.
    """
    delay = min(2 * 2 ** (retry - 1), 30)
    return delay + random.uniform(0, delay)


def http(url, byte_range=None, method='GET', timeout=60, retries=RETRIES, session=None):
    """GET (or HEAD) with retries. Returns bytes, or None for 403/404.

    Transport through skippercast.http.Session: connection errors, timeouts and cut
    transfers (IncompleteRead) are retried like error statuses, with the same backoff.
    """
    headers = {}
    if byte_range:
        start, end = byte_range
        headers['Range'] = f'bytes={start}-' + ('' if end is None else str(end))
    try:
        response = (session or default_session()).request(
            method, url, headers=headers, timeout=timeout, attempts=retries, retry_statuses=RETRY_STATUSES,
            max_bytes=MAX_BYTES, backoff=backoff, use_cache=False)
    except HTTPStatusError as error:
        if error.status in (403, 404):
            return None
        raise
    if method == 'HEAD':
        return b''
    if byte_range:
        _check_range(response, byte_range)
    return response.body


_CONTENT_RANGE = re.compile(r'\s*bytes ([0-9]+)-([0-9]+)/([0-9]+|\*)\s*')


def _check_range(response, byte_range):
    """Refuse a ranged GET answer that is not exactly the requested slice.

    A server that ignores Range sends 200 and the whole file; a wrong slice would
    otherwise reach the GRIB decoder under the selected field's name.
    """
    start, end = byte_range
    body = response.body
    match = _CONTENT_RANGE.fullmatch(response.headers.get('Content-Range') or '')
    if response.status != 206 or not isinstance(body, bytes) or not body or match is None:
        raise ContractError(INVALID_RANGE)
    first, last = int(match.group(1)), int(match.group(2))
    total = None if match.group(3) == '*' else int(match.group(3))
    if first != start or last < first or len(body) != last - first + 1:
        raise ContractError(INVALID_RANGE)
    if end is not None and last != end:
        raise ContractError(INVALID_RANGE)
    if total is not None and (total <= last or (end is None and last != total - 1)):
        raise ContractError(INVALID_RANGE)


def exists(url):
    return http(url, method='HEAD', timeout=30, retries=3) is not None


# ---- index parsing -------------------------------------------------------------

class MissingIndexField(ValueError, KeyError):
    """A forecast index row lacks a required field.

    Still a KeyError so callers (and tests) that caught the old bare KeyError keep working.
    """

    __str__ = Exception.__str__


def parse_gfs_idx(text):
    """[(var, level, forecast, start, end_or_None)] from a NOAA .idx file.

    Short lines, non-integer or negative offsets and offsets that do not strictly increase
    are refused (a disordered index would otherwise yield an inverted byte range).
    """
    lines = [line for line in text.splitlines() if line.strip()]
    parsed = []
    previous = -1
    for number, line in enumerate(lines, 1):
        parts = line.split(':')
        if len(parts) < 6:
            raise ValueError(f'Invalid forecast index line {number}: expected at least 6 fields')
        try:
            start = int(parts[1])
        except ValueError:
            raise ValueError(f'Invalid forecast index line {number}: start offset is not an integer') from None
        if start < 0:
            raise ValueError(f'Invalid forecast index line {number}: negative start offset')
        if start <= previous:
            raise ValueError(f'Invalid forecast index line {number}: start offsets do not increase')
        previous = start
        parsed.append((parts[3], parts[4], parts[5], start))
    return [(var, level, forecast, start, parsed[i + 1][3] - 1 if i + 1 < len(parsed) else None)
            for i, (var, level, forecast, start) in enumerate(parsed)]


def select_gfs(rows, var, level):
    """Instantaneous message for VAR at LEVEL (not averages, accumulations or extremes)."""
    for name, lev, forecast, start, end in rows:
        if name == var and lev == level and not any(word in forecast for word in ('ave', 'acc', 'max', 'min')):
            return start, end
    return None


def parse_ecmwf_index(text):
    """{param: (start, end)} from an ECMWF JSON-lines .index file (surface/wave fields)."""
    out = {}
    for line in text.splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        if not isinstance(row, dict):
            raise ValueError('Invalid forecast index row: not an object')
        if row.get('levtype', 'sfc') != 'sfc':
            continue
        for key in ('param', '_offset', '_length'):
            if key not in row:
                raise MissingIndexField(f'Invalid forecast index row: missing {key}')
        offset, length = row['_offset'], row['_length']
        if any(type(n) is not int for n in (offset, length)) or offset < 0 or length < 1:
            raise ValueError('Invalid ECMWF index byte range')
        out.setdefault(row['param'], (offset, offset + length - 1))
    return out


# ---- file locations ------------------------------------------------------------

def gfs_url(model, cycle, step, source='path', base=GFS_AWS):
    path = model.extra[source].format(date=cycle.strftime('%Y%m%d'), hh=cycle.strftime('%H'), step=step)
    return f'{base}/{path}'


def ecmwf_url(model, cycle, step, base=ECMWF_GOOGLE):
    stream = model.extra['stream']
    stamp = cycle.strftime('%Y%m%d%H0000')
    return f"{base}/{cycle:%Y%m%d}/{cycle:%H}z/ifs/0p25/{stream}/{stamp}-{step}h-{stream}-fc.grib2"


def index_url(model, cycle, step, base=None, source='path'):
    base = base or HOSTS[model.family][0]
    if model.family == 'gfs':
        return gfs_url(model, cycle, step, source, base) + '.idx'
    return ecmwf_url(model, cycle, step, base)[:-len('.grib2')] + '.index'


def hosts(family):
    """The family's hosts in order, any that failed in this process last."""
    return sorted(HOSTS[family], key=_FAILED.__contains__)


def _failed(host, error):
    if host not in _FAILED:
        _FAILED.add(host)
        get_logger('forecast.fetch').warning(f'{host} failed ({error}); asking the other host first from now on')


def _published(model, cycle):
    """Whether any host has the final-step index. If none could answer, the last error is raised: an unreachable
    provider says nothing about the cycle, and must not send the build back to an older one."""
    answered, failure = False, None
    for host in hosts(model.family):
        try:
            if exists(index_url(model, cycle, model.steps[-1], host)):
                return True
            answered = True
        except Exception as error:
            _failed(host, error)
            failure = error
    if not answered:
        raise failure
    return False


def latest_cycle(model, now=None, lookback_hours=48):
    """Newest initialization whose final forecast step is published."""
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is not None:  # equivalent aware clocks select the same UTC cycle
        now = now.astimezone(timezone.utc)
    start = now.replace(minute=0, second=0, microsecond=0)
    for back in range(0, lookback_hours + 1):
        cycle = start - timedelta(hours=back)
        if cycle.hour not in model.cycles or cycle > now - timedelta(hours=model.cycle_delay_hours - 1):
            continue
        if _published(model, cycle):
            return cycle
    return None


# ---- downloads -----------------------------------------------------------------

def read_index(model, cycle, step, source='path'):
    """(host, index text) of one step, from the first host that has it."""
    failure = None
    for host in hosts(model.family):
        try:
            text = http(index_url(model, cycle, step, host, source), retries=4)
        except Exception as error:
            _failed(host, error)
            failure = error
            continue
        if text is not None:
            return host, text.decode()
    raise FileNotFoundError(f'{model.id} {cycle:%Y%m%d%H} f{step:03d} {source} index missing') from failure


def plan_step(model, cycle, step, want):
    """[(field_name, url, (start, end))] for one forecast step; missing fields omitted."""
    if model.family == 'gfs':
        plan = []
        for source in sorted({'native' if len(sel) > 2 and sel[2] == 'native' else 'path' for _, sel in want}):
            host, text = read_index(model, cycle, step, source)
            url = gfs_url(model, cycle, step, source, host)
            rows = parse_gfs_idx(text)
            for name, selector in want:
                if ('native' if len(selector) > 2 and selector[2] == 'native' else 'path') != source:
                    continue
                found = select_gfs(rows, *selector[:2])
                if found:
                    plan.append((name, url, found))
        return plan
    host, text = read_index(model, cycle, step)
    index = parse_ecmwf_index(text)
    url = ecmwf_url(model, cycle, step, host)
    plan = []
    for name, selector in want:  # ECMWF selectors list alternative parameter names
        found = next((index[param] for param in selector if param in index), None)
        if found:
            plan.append((name, url, found))
    return plan


def host_of(url):
    return next((host for pair in HOSTS.values() for host in pair if url.startswith(host + '/')), None)


def mirror(url):
    """The same file on the provider's other host, or None for any other URL."""
    here = host_of(url)
    for pair in HOSTS.values():
        if here in pair:
            return pair[1 - pair.index(here)] + url[len(here):]
    return None


def http_either(url, byte_range=None, method='GET', timeout=60):
    """`http` for a file that both hosts of a family carry. None when a host answered and none has the file; when no
    host answered, the last error."""
    answered, failure = False, None
    copies = sorted((url, mirror(url)), key=lambda copy: host_of(copy) in _FAILED)
    for copy, retries in zip(copies, (4, RETRIES)):
        try:
            data = http(copy, byte_range, method, timeout, retries)
        except Exception as error:
            _failed(host_of(copy), error)
            failure = error
            continue
        if data is not None:
            return data
        answered = True
    if not answered:
        raise failure
    return None


def exists_either(url):
    return http_either(url, method='HEAD', timeout=30) is not None


def download_all(jobs, workers=16):
    """Fetch [(key, url, range)] in parallel -> {key: bytes}."""
    def one(job):
        key, url, byte_range = job
        first, second = sorted((url, mirror(url)), key=lambda copy: host_of(copy) in _FAILED)
        try:
            data = http(first, byte_range, retries=4)
        except Exception as error:
            _failed(host_of(first), error)
            data = None
        if data is None:
            data = http(second, byte_range)
            if data is None:
                raise FileNotFoundError(url)
        return key, data
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return dict(pool.map(one, jobs))
