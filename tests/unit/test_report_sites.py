"""Fishing-report sites are not read by machine until counsel clears them (data-rights register, Blocker B7)."""
import importlib.util
import json
import re

import pytest

from skippercast import http
from skippercast.fleet import ingest
from skippercast.fleet.adapters import RunContext
from skippercast.fleet.config import load_region
from skippercast.fleet.net import FleetSession
from skippercast.platform import source_audit
from skippercast.platform.contracts import load_catalogs
from tests._support import ROOT

SITES = http.REPORT_SITES


def no_network(*_args, **_kwargs):
    raise AssertionError('a request left the process')


def session(**options):
    return http.Session(resolver=no_network, connection_factory=no_network, **options)


def load_script(path):
    spec = importlib.util.spec_from_file_location(path.stem + '_report_sites', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize('site', SITES)
def test_no_allowlist_opens_a_report_site(site):
    for host in (site, 'www.' + site, 'WWW.' + site.upper() + '.'):
        for options in ({'allowed_hosts': ['*']}, {'allowed_hosts': [host]}, {'extra_hosts': [host]}):
            with pytest.raises(http.PausedHost) as refused:
                session(**options).get(f'https://{host}/dock_totals/boats.php')
            assert refused.value.receipt.attempts == 0
    assert session(allowed_hosts=['*']).check_url(f'https://not{site}/')[0] == 'not' + site  # another owner's site


def test_a_redirect_to_a_report_site_is_refused(monkeypatch):
    asked = []

    def hop(self, method, url, *_args, **_kwargs):
        asked.append(url)
        return http._Hop(302, http.Headers([('Location', 'https://www.socalfishreports.com/')]), b'', url, None, 0, None, None)
    monkeypatch.setattr(http.Session, '_hop', hop)
    with pytest.raises(http.PausedHost):
        session(allowed_hosts=['*']).get('https://reports.example.org/')
    assert asked == ['https://reports.example.org/']


def test_every_report_site_the_repository_names_as_a_source_is_paused():
    """To read one again, first record counsel's yes in docs/legal/data-rights-register.md, Blocker B7."""
    urls = [f"https://{host}/" for host in load_catalogs()[1]['landing-reports']['allowed_hosts']]
    for path in sorted(ROOT.glob('regions/*/fleet.json')):
        urls += [b['params']['base'] for b in json.loads(path.read_text())['sources'] if b['adapter'] == 'teck-reports']
    assert len(urls) >= 6
    for url in urls:
        with pytest.raises(http.PausedHost):
            session(allowed_hosts=['*']).check_url(url)


@pytest.mark.parametrize('ident', ['CA', 'OR'])
def test_a_registry_run_lists_the_sites_as_unavailable_and_never_as_complete(ident, tmp_path, monkeypatch):
    region = load_region(ident)
    teck = tuple(b for b in region.enabled_sources() if b.adapter == 'teck-reports')
    assert teck
    monkeypatch.setattr(type(region), 'enabled_sources', lambda self: teck)
    monkeypatch.setattr(http, '_default', session(allowed_hosts=['*']))
    net = FleetSession.for_region(region, resolver=no_network, connection_factory=no_network, sleep=no_network)
    counts = ingest.discover(RunContext(region=region, net=net, run_dir=tmp_path, clock=lambda: '2026-12-28T09:47:00Z'), None)
    found = json.loads((tmp_path / 'discover.json').read_text())
    assert (counts['candidates'], counts['failed'], found['complete']) == (0, 0, False)  # so refresh counts no boat as gone
    for binding in teck:
        reason = 'unsupported-role' if binding.params.get('role') == 'dedupe-index' else 'paused'
        assert found['bindings'][binding.id] == {'status': 'unavailable', 'candidates': 0, 'skips': {reason: 1}}


def test_the_daily_source_check_does_not_open_the_publisher():
    row = source_audit.probe(load_catalogs()[1]['landing-reports'], session(allowed_hosts=['*']))
    assert row['status'] == 'unavailable' and row['error'].startswith('PausedHost: www.socalfishreports.com')
    assert 'http_status' not in row


def test_the_research_script_reads_only_days_already_saved(tmp_path, monkeypatch):
    script = load_script(ROOT / 'research/scripts/collect_charter_reports.py')
    monkeypatch.setattr(http, '_default', session())
    day = script.collect('2026-09-20', tmp_path)
    assert day['status'] == 'failed' and 'not read until counsel clears it' in day['error']
    assert list(tmp_path.iterdir()) == []
    page = ROOT / 'tests/fixtures/charter-reports/dock-totals-2026-09-20.html'
    (tmp_path / 'counts-2026-09-20.html').write_bytes(page.read_bytes())
    (tmp_path / 'counts-2026-09-20.meta.json').write_text('{}')
    assert script.collect('2026-09-20', tmp_path)['status'] == 'ok'


def test_the_osint_agent_may_not_fetch_them(tmp_path):
    runner = load_script(ROOT / 'scripts/fleet/run_osint.py')
    argv = runner.command('claude', tmp_path, tmp_path, tmp_path / 'agents.json', runner.off_limits_hosts(), 1)
    denied = argv[argv.index('--disallowedTools') + 1].split(',')
    text = (ROOT / '.claude/agents/charter-osint.md').read_text(encoding='utf-8')
    fetchable, pending = (re.search(rf'^## {name}\n(.*?)(?=^## )', text, re.S | re.M)[1]
                          for name in ('Sources you may fetch', 'Not yet cleared'))
    for site in SITES:
        assert {f'WebFetch(domain:{site})', f'WebFetch(domain:*.{site})'} <= set(denied)
        assert f'`{site}`' in pending
        assert site.split('.')[0].replace('-', '') not in re.sub(r'[\s-]', '', fetchable.lower())
