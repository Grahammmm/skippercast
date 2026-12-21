#!/usr/bin/env python3
"""Generate the data-sources register on dist/sources.html (the map's "Sources" link target).

The page section ``id="data-sources"`` is built from the reviewed source register, never typed by hand:

* the catalogue and its display contract come from ``catalog/sources.json`` through
  ``skippercast.platform.contracts.load_catalogs`` (so an invalid ``public_display`` fails here too);
* what is live comes from the non-draft ``regions/*/region.json`` bindings, the runtime service scan in
  ``tests/contract/test_commercial_sources.py`` (``published_regions``, ``asset_sources``, ``usages``), reviewed
  ``catalog/relief/*.json`` pointers, and ``catalog/depth-contours/*.geojson`` provenance; the collected layers and
  usage scan must agree or generation fails;
* credits are ``rights.attribution`` verbatim, plus the canonical ``CSUMB_CREDIT`` once, only while a listed source is CSUMB's.

Held rows. A row whose catalogue ``needs`` include an id in ``HELD_NEEDS`` (kelp, until KELP-3) is never listed, live or
not, and its credit is never printed; that holds even when its ``public_display`` is ``allowed``. The page does not mention it.

Listing rule. A row is listed when ``rights.public_display`` is ``allowed`` (live or not), or when a live layer already
uses a row that predates the display decision (no ``public_display`` key, no ``publication_allowed: false``). ``private``
and ``excluded`` rows are never listed, whatever their use. A listed row that no live layer uses sits under "Eligible, not
yet used". Links go to a documentation or terms page only: never an archive, a raw data file or a data-service endpoint.

    python scripts/build_sources_register.py            # rewrite the section in dist/sources.html
    python scripts/build_sources_register.py --check    # exit 1 when the committed page differs from a fresh build
"""
from __future__ import annotations

import argparse
import contextlib
import difflib
import html
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
for entry in (ROOT / 'src', ROOT):  # this script sets its own path; no PYTHONPATH needed
    if str(entry) not in sys.path:
        sys.path.insert(0, str(entry))

from skippercast.platform.contour_reference import previous_source  # noqa: E402
from skippercast.platform.contracts import load_catalogs, public_url  # noqa: E402
from skippercast.platform.depth_contours import UNSTATED_SURVEY_DATE, selected_survey_date  # noqa: E402
from skippercast.platform.sources_register_markers import BEGIN, END  # noqa: E402
from skippercast.relief import package as relief_package  # noqa: E402
from skippercast.seafloor.rights import CSUMB_CREDIT  # noqa: E402
from tests.contract import test_commercial_sources as contract  # noqa: E402

PAGE = Path('dist/sources.html')
# First run only: the section goes in front of this heading; later runs replace the marked block.
INSERT_BEFORE = '<h2>Current official checks</h2>'
INDENT = '      '
DEPTH_SHADING = 'Depth shading'
DEPTH_CONTOURS = 'Depth contours'

# Services the app calls that have no catalogue row (tests/contract/test_commercial_sources.py RUNTIME_SERVICES).
# Name, agency, a public page and the credit printed for it. The OpenStreetMap credit points at the page's own "Map and
# software" section, which does credit OpenStreetMap; that section does not mention NOAA, so the NOAA service names its
# own credit here (the agency, as the catalogue rows do) instead of pointing at text that is not there.
RUNTIME_SERVICE_INFO = {
    'osm-tiles': {'name': 'OpenStreetMap standard tiles', 'provider': 'OpenStreetMap contributors',
                  'provides': 'Base map tiles', 'url': 'https://www.openstreetmap.org/copyright',
                  'credit': '© OpenStreetMap contributors (ODbL); see Map and software above'},
    'noaa-enc-display': {'name': 'NOAA ENC Display service', 'provider': 'NOAA Office of Coast Survey',
                         'provides': 'Nautical chart display', 'url': 'https://nauticalcharts.noaa.gov/',
                         'credit': 'NOAA Office of Coast Survey, Electronic Navigational Charts (ENC)'},
}

# Catalogue ``needs`` ids whose rows are held off the page until the named task lands. The task, not this script, owns
# the credit wording, so a held row prints nothing: no credit, no usage line, no "eligible" line. Releasing a hold is
# deleting its entry here and regenerating; the register text itself is never edited.
HELD_NEEDS = {'kelp': 'KELP-3'}

# Layer names for region asset kinds. Presentation only: an unknown kind falls back to its own words.
LAYER_NAMES = {'ais_evidence': 'AIS evidence', 'commercial_ais': 'Commercial AIS', 'bottom_index': 'Bottom views',
               'survey_habitat': 'Survey habitat', 'search_plans': 'Search plans', 'protected_areas': 'Protected areas',
               'daily_evidence': 'Daily evidence', 'target_qualification': 'Target qualification',
               'regional_context': 'Regional context'}

# A link is never a raw-data or data-service address (a barred source's files must not be reachable from here).
RAW_SUFFIXES = ('.zip', '.gz', '.tgz', '.tar', '.7z', '.tif', '.tiff', '.nc', '.csv', '.json', '.geojson', '.gpkg',
                '.shp', '.kml', '.kmz', '.xyz', '.laz', '.las', '.bag', '.grd', '.grib', '.grib2', '.parquet',
                '.mbtiles', '.pmtiles', '.sqlite', '.xls', '.xlsx')
RAW_PATH_PARTS = ('/rest/services', '/mapserver', '/featureserver', '/imageserver', '/wms', '/wfs', '/wcs', '/thredds/')


class RegisterError(Exception):
    """The register cannot be built honestly; nothing is written."""


def _esc(value):
    return html.escape(str(value), quote=True)


def _words(kind):
    return LAYER_NAMES.get(kind) or kind.replace('_', ' ').replace('-', ' ').capitalize()


@contextlib.contextmanager
def _contract_root(root):
    """The contract helpers read a module-level ROOT; point it at the tree being built, then restore it."""
    saved = contract.ROOT
    contract.ROOT = Path(root)
    try:
        yield
    finally:
        contract.ROOT = saved


def safe_link(row):
    """A documentation or terms page for the source, or None. Never ``archive_url`` and never a data endpoint."""
    for url in (row.get('documentation_url'), (row.get('rights') or {}).get('terms_url')):
        if not isinstance(url, str):
            continue
        try:
            public_url(url)
        except ValueError:
            continue
        parts = urlsplit(url)
        path = parts.path.lower()
        if path.endswith(RAW_SUFFIXES) or any(part in path + '/' for part in RAW_PATH_PARTS):
            continue
        if any(token in parts.query.lower() for token in ('service=', 'request=getmap', 'request=getfeature', 'f=json')):
            continue
        return url
    return None


def is_csumb(row):
    """CSUMB's own survey rows: producer named in the register's provider field, or a ``csumb-`` source id."""
    return 'CSUMB' in str(row.get('provider', '')) or 'CSU Monterey Bay' in str(row.get('provider', '')) or str(row.get('id', '')).startswith('csumb-')


def held(row):
    """The release task a row is waiting on, or None. Keyed on the row's own catalogue ``needs``, never on a source id or a credit."""
    for need in row.get('needs') or ():
        if need in HELD_NEEDS:
            return HELD_NEEDS[need]
    return None


def listed(row, live):
    """Display rule (see module docstring). ``private``/``excluded`` never pass, whatever the use.

    A held row (see HELD_NEEDS) never passes either, live or not: nothing about it is printed, no credit and no usage.
    A row without a display decision predates it: it is listed only because a live layer already shows its data to the
    public, so the credit has to be somewhere; an explicit ``publication_allowed: false`` still keeps it off the page.
    """
    if held(row):
        return False
    display = (row.get('rights') or {}).get('public_display')
    if display == 'allowed':
        return True
    if display is None:
        return bool(live) and row.get('publication_allowed') is not False
    return False


def _dates(row, extra=()):
    parts = []
    survey = row.get('survey_date') or row.get('survey_year')
    if survey:
        parts.append(f'survey {survey}')
    if row.get('publication_date'):
        parts.append(f"published {row['publication_date']}")
    parts.extend(extra)
    return '; '.join(parts)


def _depth_detail(pointer):
    estimated = {source['id'] for source in pointer['sources'] if source.get('estimated') is True}
    grids = set()
    certified_one_metre = False
    for zoom, support in pointer['native_support_by_zoom'].items():
        for native in support['sources']:
            if native['id'] in estimated:
                continue
            grid = native['resolution_m']
            grids.add(grid)
            # The release validator requires certified support at z16–17. Spacing alone is not certification.
            if grid == 1 and int(zoom) >= 16 and support.get('support_class') == 3:
                certified_one_metre = True
    labels = ['1 m measured' if grid == 1 and certified_one_metre else f"{str(grid).removesuffix('.0')} m"
              for grid in sorted(grids)]
    if estimated:
        labels.append('estimated')
    # Lack of evidence is not evidence of unsurveyed water.
    return ', '.join(labels) or 'not stated'


def _survey_extras(sources, region_id, layer, rows):
    """{source id: extra date text} for one depth layer, from the survey dates its own artifact records.

    Same rule as the stage overlay (scripts/relief/morro_sources_overlay.py), so the committed page production
    serves says what the reviewed preview said: a catalogue date renders from the catalogue and must agree with
    the artifact; an artifact that records only "unstated" says "survey date not stated"; one checked date is
    named; several name none. Rows are (source id, recorded dates or None). Unlike the overlay, which binds one
    release and refuses, an unparseable date here adds no claim and is never printed.
    """
    dates = {}
    for ident, values in rows:
        found = dates.setdefault(ident, set())
        if not isinstance(values, list):
            continue  # the artifact records no date field: no claim beyond the catalogue's
        for value in values:
            if value == UNSTATED_SURVEY_DATE:
                found.add(value)
                continue
            try:
                found.add(selected_survey_date({'survey_date': value}))
            except (TypeError, ValueError):
                continue  # free text is never printed: the page renders catalogue text and checked dates only
    extras = {}
    for ident, values in dates.items():
        catalog_date = sources.get(ident, {}).get('survey_date') or sources.get(ident, {}).get('survey_year')
        if not values:
            extras[ident] = ''
        elif catalog_date:
            if values != {str(catalog_date)}:
                raise RegisterError(f'{region_id}: {layer.lower()} source {ident!r} records survey dates '
                                    f'{sorted(values)} but the catalogue says {catalog_date}')
            extras[ident] = ''  # _dates renders it from the catalogue
        elif values == {UNSTATED_SURVEY_DATE}:
            extras[ident] = 'survey date not stated'
        elif len(values) == 1:
            extras[ident] = 'survey ' + next(iter(values))
        else:
            extras[ident] = ''  # no single date is supported by this layer
    return extras


def _relief_pointers(root):
    directory = root / 'catalog/relief'
    schema_path = directory / 'pointer.schema.json'
    for path in sorted(directory.glob('*.json')):
        if path == schema_path:
            continue
        try:
            pointer = relief_package.decode_document(path.read_bytes())
        except (OSError, ValueError) as error:
            raise RegisterError(f'{path.name}: invalid relief pointer: {error}') from error
        try:
            schema = relief_package.decode_document(schema_path.read_bytes())
            relief_package.validate_schema(pointer, schema)
        except (OSError, ValueError) as error:
            region_id = pointer.get('region') or path.name
            entries = pointer.get('sources')
            ids = ', '.join(
                repr(entry['id']) for entry in (entries if isinstance(entries, list) else ())
                if isinstance(entry, dict) and 'id' in entry
            )
            raise RegisterError(f'{region_id}: invalid relief pointer {path.name} (source IDs: {ids or "unavailable"}): {error}') from error
        yield pointer['region'], [(entry['id'], entry.get('survey_dates')) for entry in pointer['sources']], _depth_detail(pointer)


def _contour_sources(root):
    for path in sorted((root / 'catalog/depth-contours').glob('*.geojson')):
        try:
            collection = relief_package.decode_document(path.read_bytes())
            provenance = collection['provenance']
            region_id = provenance['region_id']
            entries = list(provenance['sources'])
            reference = previous_source(root, path.stem)
            if reference is not None:
                prior = relief_package.decode_document(reference.read_bytes())
                old = prior['provenance']
                if (old['region_id'] != path.stem or old['set'] != 'ft-v3' or provenance['set'] != 'm-v1'
                        or 'publication_held' in prior or 'publication_held' in old):
                    raise RegisterError(f'{path.name}: wrong or held previous chart')
                entries.extend(old['sources'])
            ids = [entry['source_id'] for entry in entries]
        except (OSError, ValueError, KeyError, TypeError) as error:
            raise RegisterError(f'{path.name}: invalid contour provenance: {error}') from error
        if region_id != path.stem or not ids or any(not isinstance(ident, str) or not ident for ident in ids):
            raise RegisterError(f'{path.name}: invalid contour region or source IDs')
        if 'publication_held' in collection or 'publication_held' in provenance:
            raise RegisterError(f'{path.name}: depth contours are held')
        yield region_id, [(entry['source_id'], [entry['survey_date']] if 'survey_date' in entry else None)
                          for entry in entries], None


def collect(root=ROOT):
    """Everything the page shows, as plain data. Raises RegisterError when the live views disagree."""
    root = Path(root)
    needs, sources = load_catalogs(root)
    with _contract_root(root):
        regions = list(contract.published_regions())
        found, unmapped, cache = contract.usages()
        if unmapped:
            raise RegisterError('unmapped region assets: ' + ', '.join(sorted(unmapped)))
        live_regions, region_ids = {}, set()
        for region in regions:
            layers = {}  # layer name -> {source id: extra date text}

            def add(layer, ident, extra=''):
                layers.setdefault(layer, {}).setdefault(ident, extra)
            for kind, path in sorted(region['assets'].items()):
                if path is None:
                    continue
                ids = contract.asset_sources(kind, path, cache)
                if ids is None:
                    raise RegisterError(f"{region['id']}: asset {kind}={path} has no source mapping")
                for ident in ids:
                    add(_words(kind), ident)
            if (root / 'dist' / f"regions/{region['id']}/shoreline.geojson").is_file():
                add('Shoreline', 'noaa-cusp-shoreline')
            for role, ident in (region.get('intelligence') or {}).get('providers', {}).items():
                add(f'Forecast intelligence: {_words(role).lower()}', ident)
            for role, ident in region.get('pipeline_sources', {}).items():
                add(f'Conditions: {_words(role).lower()}', ident)
            for layer, binding in region.get('basemap', {}).items():
                if layer != 'default':
                    acquired = binding.get('acquired') or {}
                    extra = f"imagery acquired {acquired['first']} to {acquired['last']}" if acquired.get('first') and acquired.get('last') else ''
                    add(f'Basemap: {layer}', binding['source'], extra)
            for need in ('wind-forecast', 'wave-forecast'):
                for ident in region['source_bindings'].get(need, []):
                    if sources[ident]['adapter'] == 'open-meteo' and sources[ident]['review_status'] == 'approved':
                        add(f'Forecast: {need.split("-")[0]}', ident)
            region_ids |= {ident for members in layers.values() for ident in members}
            live_regions[region['id']] = {'id': region['id'], 'name': region.get('name') or region['id'],
                                          'status': region['status'], 'layers': layers}
        # #315: the contract scan now also reads the relief pointers (compared below against the depth-shading view by
        # source) and same-origin feed paths (the basemap extract, not a page layer here); neither joins the
        # region-asset comparison, so the page does not change.
        feeds = set(contract.RUNTIME_FEEDS.values())
        relief_found = {ident for label, ident in found if label.startswith('catalog/relief/')}
        found = {(label, ident) for label, ident in found if not label.startswith('catalog/relief/') and ident not in feeds}
        runtime = {ident for label, ident in found if label.startswith('runtime:')}

    depth_inputs = ((DEPTH_SHADING, _relief_pointers(root)), (DEPTH_CONTOURS, _contour_sources(root)))
    depth_usage = set()
    for layer, inputs in depth_inputs:
        for region_id, rows, depth_detail in inputs:
            members = list(dict.fromkeys(ident for ident, _ in rows))
            if region_id not in live_regions:
                config = root / 'regions' / region_id / 'region.json'
                if not config.is_file():
                    ids = ', '.join(map(repr, members))
                    raise RegisterError(f'{region_id}: no region config for {layer.lower()} sources {ids}')
                # These files credit only their own layers, not any other draft assets.
                region = json.loads(config.read_text(encoding='utf-8'))
                live_regions[region_id] = {'id': region_id, 'name': region.get('name') or region_id,
                                           'status': region['status'], 'layers': {}}
            for ident in members:
                if ident not in sources:
                    raise RegisterError(f'{region_id}: {layer.lower()} has unknown source {ident!r}')
                if not listed(sources[ident], live=True):
                    raise RegisterError(f'{region_id}: {layer.lower()} has unlistable source {ident!r}')
                depth_usage.add((region_id, layer, ident))
            live_regions[region_id]['layers'].setdefault(layer, {}).update(_survey_extras(sources, region_id, layer, rows))
            if depth_detail is not None:
                live_regions[region_id]['depth_detail'] = depth_detail

    expected = {ident for _, ident in found}
    depth_layers = {(region_id, layer, ident) for region_id, region in live_regions.items()
                    for layer, _ in depth_inputs for ident in region['layers'].get(layer, {})}
    # Depth usage is separate: an imported layer must not hide a mismatch on an ordinary asset.
    drift = ((region_ids | runtime) ^ expected) | {ident for _, _, ident in depth_layers ^ depth_usage}
    drift |= relief_found ^ {ident for _, layer, ident in depth_usage if layer == DEPTH_SHADING}
    if drift:
        raise RegisterError('live usage disagrees with tests/contract/test_commercial_sources.py usages(): '
                            + ', '.join(sorted(drift)))
    unknown = sorted(ident for ident in expected if ident not in sources and ident not in contract.RUNTIME_SERVICES)
    if unknown:
        raise RegisterError('live usage names unknown sources: ' + ', '.join(unknown))
    missing = sorted(set(contract.RUNTIME_SERVICES) - set(RUNTIME_SERVICE_INFO))
    if missing:
        raise RegisterError('add these runtime services to RUNTIME_SERVICE_INFO: ' + ', '.join(missing))
    return {'needs': needs, 'sources': sources, 'regions': [live_regions[ident] for ident in sorted(live_regions)],
            'runtime': sorted(runtime)}


def _name(ident, sources):
    return (sources.get(ident) or RUNTIME_SERVICE_INFO.get(ident, {})).get('name', ident)


def _entry(ident, sources, needs, extra=''):
    """One list item. A service without a catalogue row uses its RUNTIME_SERVICE_INFO entry."""
    row = sources.get(ident)
    if row is None:
        info = RUNTIME_SERVICE_INFO[ident]
        head, facts, credit = f"{info['name']}", [f"Provides: {info['provides']}"], info['credit']
        agency, link = info['provider'], info['url']
    else:
        head, agency, link = row['name'], row['provider'], safe_link(row)
        facts = []
        if row['needs']:
            facts.append('Provides: ' + ', '.join(needs.get(need, {}).get('name', need) for need in row['needs']))
        dates = _dates(row, [extra] if extra else [])
        if dates:
            facts.append('Date: ' + dates)
        credit = row['rights'].get('attribution') or ''
    lines = [f'<strong>{_esc(head)}</strong> · {_esc(agency)}']
    if facts:
        lines.append(_esc(' · '.join(facts)))
    # The link is a direct child of the item (the readable sheet's touch height rule targets `li > a`); its name carries the source.
    anchor = f'<a href="{_esc(link)}" rel="noopener" aria-label="{_esc(head)}: source page">Source page</a>' if link else ''
    tail = [part for part in (f'Credit: {_esc(credit)}' if credit else '', anchor) if part]
    if tail:
        lines.append(' · '.join(tail))
    return f'{INDENT}    <li>' + f'<br />\n{INDENT}      '.join(lines) + '</li>'


def _list(items):
    return f'{INDENT}  <ul>\n' + '\n'.join(items) + f'\n{INDENT}  </ul>'


def _by_name(ids, sources):
    return sorted(ids, key=lambda ident: (_name(ident, sources), ident))


def render(data):
    """The marked block as deterministic text and a summary."""
    sources, needs = data['sources'], data['needs']
    live_ids = {ident for region in data['regions'] for members in region['layers'].values() for ident in members} | set(data['runtime'])

    def show(ident):  # a service without a catalogue row is always shown
        return ident not in sources or listed(sources[ident], True)

    shown = sorted(ident for ident in live_ids if show(ident))
    eligible = [ident for ident, row in sources.items() if ident not in live_ids and listed(row, False)]
    withheld = len(live_ids) - len(shown)
    h = INDENT + '  '
    out = [BEGIN, f'{INDENT}<section id="data-sources" aria-labelledby="data-sources-heading">',
           f'{h}<h2 id="data-sources-heading">Data sources register</h2>',
           f'{h}<p>This list is generated from the reviewed source register, with each credit as the register records it. '
           'The map itself shows no source names; its measured, estimated and unsurveyed labels describe data quality and stay as they are. '
           'Eligibility for public display is a rights decision that does not release a layer.</p>',
           f'{h}<p>{len(shown)} sources are in use on live layers; {len(eligible)} more are eligible for public display but no layer uses them yet.</p>']
    # Match the map labels in survey-detail.ts and the English legend's no-survey chip.
    out += [f'{h}<section id="depth-confidence">',
            f'{h}  <h3>Depth confidence</h3>',
            f'{h}  <ul>',
            f'{h}    <li><strong>1 m measured</strong> applies only where a survey is certified for 1 m detail. '
            'Other measured areas show the grid size, such as <strong>2 m</strong> or <strong>5 m</strong>.</li>',
            f'{h}    <li><strong>estimated (8 m grid)</strong> means the depths come from a compiled grid. '
            'The number is the grid size in that area.</li>',
            f'{h}    <li><strong>no survey</strong> means no survey data is available in this map area.</li>',
            f'{h}  </ul>',
            f'{h}</section>']
    if any(is_csumb(sources[ident]) for ident in shown + eligible if ident in sources):
        out += [f'{h}<h3 id="data-sources-credits">Required credit</h3>',
                f'{h}<p class="data-source-credit">{_esc(CSUMB_CREDIT)}</p>']
    out.append(f'{h}<h3 id="data-sources-live">In use on live layers</h3>')
    for region in data['regions']:
        layers = {}
        for layer, members in sorted(region['layers'].items()):
            ids = [i for i in members if show(i)]
            if ids:
                layers[layer] = ids if layer in (DEPTH_SHADING, DEPTH_CONTOURS) else _by_name(ids, sources)
        label = region['name'] + (f" ({region['status']} region)" if region['status'] != 'active' else '')
        out.append(f"{h}<h4 id=\"region-{_esc(region['id'])}\">{_esc(label)}</h4>")
        if not layers:
            # Regions collected only through depth inputs always have listable credits.
            out.append(f'{h}<p>No sources are listed for this region.</p>')
            continue
        if 'depth_detail' in region:
            out.append(f"{h}<p>Depth detail: {_esc(region['depth_detail'])}</p>")
        for layer, ids in layers.items():
            out.append(f'{h}<h5>{_esc(layer)}</h5>')
            out.append(_list(_entry(i, sources, needs, region['layers'][layer][i]) for i in ids))
    services = _by_name([i for i in data['runtime'] if show(i)], sources)
    if services:
        out.append(f'{h}<h4 id="data-sources-services">Services the app calls directly</h4>')
        out.append(_list(_entry(i, sources, needs) for i in services))
    out.append(f'{h}<h3 id="data-sources-eligible">Eligible for public display, not yet used</h3>')
    if eligible:
        out.append(f'{h}<p>These sources may be shown publicly, but no live layer uses them yet. Listing here is a rights status and no release.</p>')
        groups = {}
        for ident in eligible:
            groups.setdefault((sources[ident]['needs'] or ['other'])[0], []).append(ident)
        for need, ids in sorted(groups.items(), key=lambda kv: (needs.get(kv[0], {}).get('name', kv[0]), kv[0])):
            out.append(f"{h}<h4 id=\"data-sources-eligible-{_esc(need)}\">{_esc(needs.get(need, {}).get('name', need.capitalize()))}</h4>")
            out.append(_list(_entry(i, sources, needs) for i in _by_name(ids, sources)))
    else:
        out.append(f'{h}<p>No source is waiting; every eligible source is in use.</p>')
    out += [f'{INDENT}</section>', f'{INDENT}{END}']
    return '\n'.join(out), {'listed_live': len(shown), 'eligible_unused': len(eligible), 'withheld_live': withheld}


def splice(page, block):
    """Replace the marked block, or (first run) insert it before INSERT_BEFORE. ``block`` starts at its BEGIN marker."""
    if BEGIN in page:
        head, rest = page.split(BEGIN, 1)
        if END not in rest:
            raise RegisterError('dist/sources.html has a BEGIN marker without its END marker')
        return head + block + rest.split(END, 1)[1]
    if page.count(INSERT_BEFORE) != 1:
        raise RegisterError(f'expected exactly one {INSERT_BEFORE} to anchor the first insert')
    head, tail = page.split(INSERT_BEFORE)
    return head + block + '\n' + INDENT + INSERT_BEFORE + tail


def build(root=ROOT):
    """(current text, fresh text, summary) for the page under ``root``."""
    root = Path(root)
    block, summary = render(collect(root))
    current = (root / PAGE).read_text(encoding='utf-8')
    return current, splice(current, block), summary


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('--check', action='store_true', help='fail when the committed page differs from a fresh build')
    parser.add_argument('--root', default=str(ROOT), help='repository root (tests use a fixture tree)')
    args = parser.parse_args(argv)
    root = Path(args.root)
    try:
        current, fresh, summary = build(root)
    except RegisterError as error:
        print(f'build_sources_register: {error}', file=sys.stderr)
        return 2
    note = (f"{summary['listed_live']} live, {summary['eligible_unused']} eligible and unused, "
            f"{summary['withheld_live']} live rows withheld by the display rule")
    if args.check:
        if current != fresh:
            diff = difflib.unified_diff(current.splitlines(), fresh.splitlines(), 'dist/sources.html', 'fresh build', lineterm='', n=1)
            print('\n'.join(list(diff)[:40]), file=sys.stderr)
            print('build_sources_register: dist/sources.html is stale; run python scripts/build_sources_register.py and commit the result.', file=sys.stderr)
            return 1
        print(f'build_sources_register: up to date ({note})')
        return 0
    if current != fresh:
        (root / PAGE).write_text(fresh, encoding='utf-8')
    print(f"build_sources_register: {'updated' if current != fresh else 'unchanged'} ({note})")
    return 0


if __name__ == '__main__':
    sys.exit(main())
