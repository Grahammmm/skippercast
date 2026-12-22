"""Validate the static publication, its reviewed data copies, and local assets.

Claims recorded in audit receipts (no longer published with the app) are
checked by the claims pin test_receipt_claims.py under the research tests.
"""
from pathlib import Path
from html.parser import HTMLParser
from collections import Counter
import base64
import hashlib
import json
import re
from urllib.parse import urlsplit, unquote
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "dist"
ATLAS = ROOT / "atlas/avila-point-estero-2026-09-20"


class AssetParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.refs = []
        self.tags = []

    def handle_starttag(self, tag, attrs):
        self.refs.extend(value for key, value in attrs if key in {"src", "href"} and value)
        self.tags.append((tag, dict(attrs)))

    handle_startendtag = handle_starttag


def check_page_references(path):
    """Resolve static resources; only registered navigation/RSS routes are dynamic."""
    parser = AssetParser()
    parser.feed(path.read_text())
    public_pages = {"/report", "/feed.xml", "/methodology", "/about", "/report/weekly"}
    # tests/test_worker_routes.mjs checks dispatch; here only the linked files must exist.
    linked_shells = {
        "/privacy": "privacy.html",
        "/map": "app.html",
        "/sources": "sources.html",
        "/status": "status.html",
        "/coverage": "coverage.html",
        "/skill": "skill.html",
    }
    for tag, attrs in parser.tags:
        for attribute in ("src", "href"):
            ref = attrs.get(attribute)
            if not ref:
                continue
            url = urlsplit(ref)
            if url.scheme or url.netloc or not url.path:
                continue
            navigation = tag == "a" and attribute == "href"
            rss = (tag == "link" and attribute == "href" and
                   attrs.get("rel") == "alternate" and
                   attrs.get("type") == "application/rss+xml" and ref == "/feed.xml")
            if (navigation and url.path in public_pages) or rss:
                weekly = url.path == "/report/weekly"
                router = (ROOT / ("server/weekly-report.ts" if weekly else "server/routes/coast-pages.ts")).read_text()
                app = (ROOT / "server/app.ts").read_text()
                assert f"'{url.path}'" in router and f"app.route('/', {'weeklyReport' if weekly else 'coastPages'});" in app, (path, ref)
                continue
            if navigation and url.path in linked_shells:
                assert (WEB / linked_shells[url.path]).exists(), (path, ref)
                continue
            target = ((WEB / unquote(url.path).lstrip("/")) if url.path.startswith("/")
                      else (path.parent / unquote(url.path))).resolve()
            assert (target.is_relative_to(WEB) or target.is_relative_to(ROOT / "web")) and target.exists(), (path, ref)


def sri_digest(integrity, data):
    """True when an SRI token of the strongest algorithm present matches data.

    Like a browser, only tokens of the strongest supported algorithm
    (sha512 > sha384 > sha256) are compared; a weaker match never rescues a
    stronger mismatch, and any one of several equal-strength tokens suffices.
    """
    strength = ("sha256", "sha384", "sha512")
    candidates = []
    for token in integrity.split():
        algorithm, _, value = token.partition("-")
        if algorithm in strength and value:
            candidates.append((algorithm, value))
    if not candidates:
        return False
    strongest = max((algorithm for algorithm, _ in candidates), key=strength.index)
    expected = base64.b64encode(hashlib.new(strongest, data).digest()).decode()
    return any(algorithm == strongest and value == expected for algorithm, value in candidates)


def check_vendor_integrity(pinned):
    """Every page that loads a vendored script or stylesheet pins it with SRI.

    The integrity value must match both the file and scripts/web-vendor-sha256.json,
    so a vendor update has to change all three together. Pages carry no meta CSP:
    the policy is sent as a header from server/security-headers.ts.
    """
    for path in WEB.glob("*.html"):
        text = path.read_text()
        assert 'http-equiv="Content-Security-Policy"' not in text, (path, "CSP belongs in server/security-headers.ts")
        parser = AssetParser()
        parser.feed(text)
        for tag, attrs in parser.tags:
            ref = attrs.get("src") if tag == "script" else attrs.get("href") if tag == "link" else None
            if not ref or not urlsplit(ref).path.startswith("vendor/"):
                continue
            if tag == "link" and attrs.get("rel") != "stylesheet":
                continue
            name = "dist/" + urlsplit(ref).path
            integrity = attrs.get("integrity") or ""
            assert integrity, (path, ref, "vendor asset needs an integrity attribute")
            assert name in pinned, (path, ref, "vendor asset missing from scripts/web-vendor-sha256.json")
            data = (ROOT / name).read_bytes()
            # The pinned sha256 was checked against the file above, so a match here
            # ties the tag, the file and the pin together.
            assert sri_digest(integrity, data), (path, ref, "integrity does not match the file")


def check_native_depth_review(name, scope):
    """Keep an incomplete native-source pass off the public coastal guide."""
    data = json.loads((WEB / 'data' / name).read_text())
    sectors = json.loads((WEB / 'data/coastal-sectors.json').read_text())['sectors']
    sector_ids = {row['id'] for row in sectors}
    assert data['scope'] == scope and data['status'] == 'ok' and not data['failed_survey_ids'], name
    assert data['survey_file_count'] == len(data['files']) and data['survey_file_count'] > 0, name
    assert {row['sector_id'] for row in data['sectors']} == sector_ids, name
    assert len(data['sectors']) == len(sector_ids), name
    assert len({row['bag_url'] for row in data['files']}) == len(data['files']), name
    expected = {sector_id: {'source_files_with_eligible_cells': 0,
                            'measured_native_cells': 0,
                            'depth_uncertainty_eligible_cells': 0}
                for sector_id in sector_ids}
    for source in data['files']:
        assert source['status'] == 'ok' and source['bag_sha256'], name
        assert set(source['sectors']) <= sector_ids, name
        counts = source['counts']
        assert 0 <= counts['depth_uncertainty_eligible_cells'] <= counts['measured_native_cells'], name
        for sector_id, values in source['sectors'].items():
            assert 0 <= values['depth_uncertainty_eligible_cells'] <= values['measured_native_cells'], name
            rollup = expected[sector_id]
            rollup['source_files_with_eligible_cells'] += values['depth_uncertainty_eligible_cells'] > 0
            for field in ('measured_native_cells', 'depth_uncertainty_eligible_cells'):
                rollup[field] += values[field]
    for row in data['sectors']:
        for key, value in expected[row['sector_id']].items():
            assert row[key] == value, (name, row['sector_id'], key)


def check_central_sediment_context():
    manifest = json.loads((ROOT / 'catalog/usgs-central-sediment-source.json').read_text())
    data = json.loads((WEB / 'data/usgs-central-thin-sediment-context.geojson').read_text())
    assert data['type'] == 'FeatureCollection'
    assert data['scope'] == 'usgs-central-interpreted-sediment-context'
    assert data['source']['raster_sha256'] == manifest['raster_sha256']
    assert data['source']['metadata_sha256'] == manifest['metadata_sha256']
    assert data['screen']['negative_source_cells_excluded'] > 0
    assert len(data['features']) >= 20
    for feature in data['features']:
        props = feature['properties']
        assert feature['geometry']['type'] in {'Polygon', 'MultiPolygon'}
        assert props['source_id'] == manifest['id']
        assert props['kind'] == 'estimated-thin-sediment'
        assert props['estimated_sediment_thickness_m'] == [0, manifest['screening_threshold_m']]
        assert all(props[key] is False for key in
                   ('fishing_target', 'exportable', 'depth_qualified', 'fish_confirmed'))


VERSIONED_NAME = re.compile(r"-v\d")


def check_no_versioned_client_names():
    """AGENTS.md: the build fingerprints assets, so never ship -vN copies."""
    versioned = sorted(path.name for path in WEB.iterdir() if VERSIONED_NAME.search(path.name))
    assert not versioned, f"versioned file names in dist/ (use the canonical name): {versioned}"


MARKUP_HOST = "web/app/CoastMarkup.tsx"
MARKUP_ROOTS = ("web", "packages/coast/src")
# Grandfather only existing Coast occurrences, not the containing files. Each
# SHA-256 covers the stripped, comment-free source line containing the match;
# repeated digests allow exactly that many matches. Line numbers may move.
# These entries record legacy behavior, not a claim that templates are safe.
COAST_MARKUP_ALLOWLIST = {
    "packages/coast/src/coast3d/report.ts": (
        "8a4f7f01e236440a815536ca5e7cafa9eaac5e79fe8d9c03e887476ccb6adcab",  # root capability check
        "1fd0b699569d742878dc4cc193d34368ed876fa91f5b6b4ea11af7375ac154bc",  # refresh failure
        "a787267ae194c31a5d8607aa32a8715ce47075ed1ce2ec802e0a7a5289c4a004",  # no-area bar
        "13d9af5c2cde5124d56650e948d4161552fb527ad1639f4cd83bfbede4e2f28b",  # staging div
        "13d9af5c2cde5124d56650e948d4161552fb527ad1639f4cd83bfbede4e2f28b",  # report bar on same line
        "dafbe4d500f14244e9d2fe1ebcf230682c52fdcc28c8be15aa01a5f4fdf547f1",  # loading panel
        "b6491e4064d09d89a54350b74e1ea76ca8d6aba73bd2bffc19d8e97148cbd600",  # standalone panel
        "f18e079cb2c67903ce9e8c58f554d2161a7eaffc2d5cf8fc4982fbc98d602f2c",  # history reference
        "15add1cc81d7c674a6a134dc5998ba314c976028a4ad7bf3741383953b662ce0",  # managed unavailable panel
        "25fb9e106ad1a964ad4db7724bdfb1908be22180646c6adfee748fbcd7399fa9",  # managed panel
    ),
    "packages/coast/src/coast3d/viewer.ts": (
        "27b30da9fee4c5bc16f2e3141ff215876d7b01764469124e52c5920f08557b85",  # loading failure
        "52682c34e28ed31da426058790f763272f6fcc3bc5be6cc57b06faf1bc48752d",  # shore pin
        "8b8c8d2dbf8e3ee175e6013b1689ebdedc3e587f7cb7e1e16c08b42b78c20a38",  # species pin
    ),
    "packages/coast/src/embed.ts": (
        "7bf42f4811b45cdb6ddc75d1c947e1710affb69fbbcd38b617351da5de0f837f",  # managed embed template parser
    ),
}
SOURCE_SUFFIXES = {".ts", ".tsx", ".js", ".jsx", ".mjs"}
# Literal markup sinks: innerHTML or outerHTML set
# by property (`.x =`, `+=`, never `==`), by unquoted object key
# (Object.assign(el, {innerHTML: s}); this also flags a type member of that
# name) or named in any quoted string (`el['innerHTML'] =`, Reflect.set,
# Object.defineProperty, a template-literal key), insertAdjacentHTML, Preact's
# dangerouslySetInnerHTML, document.write/writeln, setHTMLUnsafe,
# Range.createContextualFragment and DOMParser.parseFromString.
MARKUP_SINK = re.compile(
    r"\.\s*(?:inner|outer)HTML\s*\+?=(?!=)"
    r"|\b(?:inner|outer)HTML\s*:"
    r"|['\"`](?:inner|outer)HTML['\"`]"
    r"|\b(?:insertAdjacentHTML|dangerouslySetInnerHTML|setHTMLUnsafe|createContextualFragment|parseFromString)\b"
    r"|\bdocument\s*\.\s*write(?:ln)?\b")
# A `/` after one of these (or a keyword below, or at the start) begins a regex literal, not division.
REGEX_AFTER = set("(,=:[!&|?{};+-*%~^")
REGEX_KEYWORDS = {"return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"}


def _regex_end(source, i):
    """Index just past the regex literal starting at source[i] == '/', or None if the line ends first."""
    j, klass, n = i + 1, False, len(source)
    while j < n and source[j] != "\n":
        c = source[j]
        if c == "\\":
            j += 2
            continue
        if c == "[":
            klass = True
        elif c == "]":
            klass = False
        elif c == "/" and not klass:
            j += 1
            while j < n and (source[j].isalnum() or source[j] == "_"):
                j += 1
            return j
        j += 1
    return None


def strip_comments(source):
    """Blank out // and /* */ comments, keeping strings, template literals, regex literals and line numbers."""
    out, i, n, quote = [], 0, len(source), None
    last = ""   # the last significant character emitted outside strings and comments
    while i < n:
        c = source[i]
        if quote:
            out.append(c)
            if c == "\\" and i + 1 < n:
                out.append(source[i + 1])
                i += 2
                continue
            if c == quote or (c == "\n" and quote != "`"):
                quote = None
                last = c
            i += 1
        elif c in "'\"`":
            quote = c
            out.append(c)
            i += 1
        elif source.startswith("//", i):
            end = source.find("\n", i)
            i = n if end < 0 else end
        elif source.startswith("/*", i):
            end = source.find("*/", i + 2)
            end = n if end < 0 else end + 2
            out.append("".join("\n" if ch == "\n" else " " for ch in source[i:end]))
            i = end
        elif c == "/":
            word = re.search(r"([A-Za-z_$]+)\s*$", "".join(out[-20:]))
            regex = not last or last in REGEX_AFTER or bool(word and word.group(1) in REGEX_KEYWORDS)
            end = _regex_end(source, i) if regex else None
            out.append(source[i:end or i + 1])
            i = end or i + 1
            last = "/"
        else:
            out.append(c)
            if not c.isspace():
                last = c
            i += 1
    return "".join(out)


def markup_sinks(root=ROOT):
    """Report markup sinks outside the web host and the existing Coast exceptions.

    This is static text matching, not analysis: a property name built at run
    time (`el['inner' + 'HTML']`, a variable holding the name) is not caught.
    Review owns that case. Comments are ignored.
    """
    found = []
    for tree in MARKUP_ROOTS:
        for path in sorted((root / tree).rglob("*")):
            relative = path.relative_to(root).as_posix()
            if path.suffix not in SOURCE_SUFFIXES or not path.is_file() or relative == MARKUP_HOST:
                continue
            code = strip_comments(path.read_text())
            allowed = Counter(COAST_MARKUP_ALLOWLIST.get(relative, ()))
            for match in MARKUP_SINK.finditer(code):
                if allowed:
                    start = code.rfind("\n", 0, match.start()) + 1
                    end = code.find("\n", match.end())
                    context = code[start:end if end != -1 else len(code)].strip()
                    digest = hashlib.sha256(context.encode("utf-8")).hexdigest()
                    if allowed[digest] > 0:
                        allowed[digest] -= 1
                        continue
                found.append(f"{relative}:{code.count(chr(10), 0, match.start()) + 1}")
    return found


LEGAL_PAGES = ("terms.html", "privacy.html", "licenses.html")


def check_no_v1_sheets():
    """FE-61 Accept 2: no page loads the retired v1 tokens.css or styles.css, and neither file returns."""
    for page in sorted(WEB.glob("*.html")):
        text = page.read_text()
        assert not re.search(r'href="(?:\./)?(?:tokens|styles)\.css"', text), page.name
    assert not (WEB / "tokens.css").exists() and not (WEB / "styles.css").exists(), "v1 sheets are retired"


def check_legal_pages():
    """Terms, privacy and licences exist, say they are drafts, and are reachable.

    FE-61: the v1 shell that linked them is gone; the landing's nav links the
    sources page, and the sources page links all three.
    """
    for name in LEGAL_PAGES:
        text = (WEB / name).read_text()
        assert "Draft — pending review by counsel" in text, name
        # FE-61 part 2: the v2 tokens and the readable pages' sheet, as sources.html; no v1 sheet.
        assert 'href="../web/tokens.css"' in text and 'href="coast-readable.css"' in text, name
        assert 'href="styles.css"' not in text and 'href="tokens.css"' not in text, name
    assert "href: '/sources'" in (ROOT / "web/landing/Landing.tsx").read_text(), "the landing links the sources page"
    parser = AssetParser()
    parser.feed((WEB / "sources.html").read_text())
    missing = {"/privacy" if name == "privacy.html" else name for name in LEGAL_PAGES} - set(parser.refs)
    assert not missing, ("sources.html", sorted(missing))


BUNDLED_LIBRARIES = {
    "maplibre-gl": "MapLibre GL JS",
    "pmtiles": "PMTiles",
    "three": "Three.js",
    "preact": "Preact",
    "@preact/signals": "@preact/signals",
    "suncalc": "SunCalc",
}


def check_bundled_licence_versions():
    """The licences page and NOTICE name the bundled library versions package.json pins.

    A dependency bump left both on MapLibre 6.11.2 after 6.12.0 shipped (#422, SC-FE422-body-14-02).
    """
    pins = json.loads((ROOT / "package.json").read_text())["dependencies"]
    for package, name in BUNDLED_LIBRARIES.items():
        assert re.fullmatch(r"\d+\.\d+\.\d+", pins.get(package, "")), f"package.json must pin {package} to an exact version for the licences page, found {pins.get(package)!r}"
        for path in (WEB / "licenses.html", ROOT / "NOTICE.md"):
            found = re.findall(rf"{re.escape(name)} (\d+\.\d+\.\d+)", path.read_text())
            assert found and set(found) == {pins[package]}, f"{path.relative_to(ROOT)} must name {name} {pins[package]}, found {found}"


def main():
    assert (WEB / "landing.html").is_file() and (WEB / "app.html").is_file()
    check_no_versioned_client_names()
    check_legal_pages()
    check_no_v1_sheets()
    check_bundled_licence_versions()
    sinks = markup_sinks()
    assert not sinks, f"unlisted markup sinks (mount Coast markup in web through {MARKUP_HOST}): {sinks}"
    readiness = json.loads((WEB / 'data/california-atlas-readiness.json').read_text())
    usgs_leads = json.loads((WEB / 'data/usgs-ds781-source-leads.json').read_text())
    assert (WEB / 'data/usgs-ds781-source-leads.json').read_bytes() == (ROOT / 'catalog/usgs-ds781-source-leads.json').read_bytes()
    assert (WEB / 'data/usgs-ds781-metadata-review.json').read_bytes() == (ROOT / 'catalog/usgs-ds781-metadata-review.json').read_bytes()
    usgs_metadata = json.loads((WEB / 'data/usgs-ds781-metadata-review.json').read_text())
    assert usgs_metadata['record_count'] == len(usgs_metadata['records']) == 75
    assert len(usgs_leads['map_areas']) == 39
    assert all(area['priority_product_status'] != 'linked' or area['products']
               for area in usgs_leads['map_areas'])
    sectors = json.loads((WEB / 'data/coastal-sectors.json').read_text())['sectors']
    assert len(readiness['sectors']) == len(sectors) == 19
    assert {row['sector_id'] for row in readiness['sectors']} == {row['id'] for row in sectors}
    assert all(row['status'] in {'source-review-only', 'partial-local-targets'}
               and row['remaining_promotion_gates'] for row in readiness['sectors'])
    deep_by_sector = {row['sector_id']: row['native_depth_excluded_survey_ids']
                      for row in readiness['sectors']}
    assert deep_by_sector['morro-conception'] == ['H13089', 'H13151']
    assert deep_by_sector['cambria-morro'] == ['H13089', 'H13151']
    assert deep_by_sector['sur-san-simeon'] == ['H13151']
    assert all('usgs_ds781_map_area_leads' in row for row in readiness['sectors'])
    assert all('fgdc_metadata_reviewed' in lead for row in readiness['sectors']
               for lead in row['usgs_ds781_map_area_leads'])
    character = json.loads((WEB / 'data/usgs-ds781-native-character-review.json').read_text())
    assert character['scope'] == 'usgs-ds781-statewide-original-character-raster-audit'
    assert (character['product_count'], character['inspected_count'], character['held_count'], character['failed_count']) == (35, 17, 18, 0)
    assert sum(row.get('class_table_status') == 'verified' for row in character['products']) == 10
    assert character['fishing_target'] is False and character['exportable'] is False
    assert all('usgs_ds781_opened_native_character_rasters' in row for row in readiness['sectors'])
    cape_queue = json.loads((WEB / 'data/cape-mendocino-original-habitat-site-review-queue.json').read_text())
    cape_closures = json.loads((WEB / 'data/cape-mendocino-shortlist-closure-review.json').read_text())
    cape_context = json.loads((WEB / 'data/cape-mendocino-native-hard-context.geojson').read_text())
    assert cape_queue['research_shortlist_count'] == cape_closures['shortlist_count'] == 32
    assert cape_closures['held_count'] == 0 and cape_closures['buffer_m'] == 100
    assert cape_closures['fishing_target'] is False and cape_closures['exportable'] is False
    assert {row['context_id'] for row in cape_queue['research_shortlist']} == {
        row['context_id'] for row in cape_closures['outlines']}
    assert {row['context_id'] for row in cape_closures['outlines']} <= {
        feature['properties']['id'] for feature in cape_context['features']}
    assert cape_closures['input_sha256']['queue'] == hashlib.sha256(
        (WEB / 'data/cape-mendocino-original-habitat-site-review-queue.json').read_bytes()).hexdigest()
    assert cape_closures['input_sha256']['context'] == hashlib.sha256(
        (WEB / 'data/cape-mendocino-native-hard-context.geojson').read_bytes()).hexdigest()
    assert all(row['within_closure_review_buffer'] is False for row in cape_closures['outlines'])
    conception_queue = json.loads((WEB / 'data/point-conception-regular-site-review-queue.json').read_text())
    conception_closures = json.loads((WEB / 'data/point-conception-shortlist-closure-review.json').read_text())
    conception_context = json.loads((WEB / 'data/point-conception-native-hard-context.geojson').read_text())
    assert conception_queue['research_shortlist_count'] == conception_closures['shortlist_count'] == 4
    assert conception_closures['held_count'] == 0 and conception_closures['buffer_m'] == 100
    assert conception_closures['fishing_target'] is False and conception_closures['exportable'] is False
    assert {row['context_id'] for row in conception_queue['research_shortlist']} == {
        row['context_id'] for row in conception_closures['outlines']}
    assert {row['context_id'] for row in conception_closures['outlines']} <= {
        feature['properties']['id'] for feature in conception_context['features']}
    assert conception_closures['input_sha256']['queue'] == hashlib.sha256(
        (WEB / 'data/point-conception-regular-site-review-queue.json').read_bytes()).hexdigest()
    assert conception_closures['input_sha256']['context'] == hashlib.sha256(
        (WEB / 'data/point-conception-native-hard-context.geojson').read_bytes()).hexdigest()
    central_deep = json.loads((WEB / 'data/noaa-central-deepwater-native-depth-screen.json').read_text())
    assert central_deep['scope'] == 'noaa-original-central-coast-vr-depth-band-screen'
    assert {row['survey_id'] for row in central_deep['sources']} == {'H13089', 'H13151'}
    assert central_deep['fishing_target'] is False and central_deep['exportable'] is False
    assert all(row['raw_cells_in_25_to_200_ft_mllw_band'] == 0 and
               row['nearshore_depth_lead'] is False for row in central_deep['sources'])
    assert (WEB / "data/atlas.json").read_bytes() == (ATLAS / "data/atlas.json").read_bytes()
    assert (WEB / "downloads/spot-notes.html").read_bytes() == (ATLAS / "exports/spot-notes.html").read_bytes()
    assert (WEB / "downloads/LICENSE.txt").read_bytes() == (ROOT / "LICENSE").read_bytes()
    for directory in [WEB / "downloads", WEB / "client"]:
        assert not any(p.is_file() and p.suffix.lower() == ".gpx" for p in directory.rglob("*")), directory
    if (WEB / "client").is_dir():
        for name in ["LICENSE.txt", "spot-notes.html"]:
            assert (WEB / "client/downloads" / name).read_bytes() == (WEB / "downloads" / name).read_bytes(), name
    pinned = json.loads((ROOT / "scripts/web-vendor-sha256.json").read_text())
    for name, digest in pinned.items():
        assert hashlib.sha256((ROOT / name).read_bytes()).hexdigest() == digest, name
    check_vendor_integrity(pinned)
    for path in WEB.rglob("*.html"):
        if path.relative_to(WEB).parts[0] in {"client","server"}:continue
        check_page_references(path)
    for path in WEB.rglob("*.css"):
        if path.relative_to(WEB).parts[0] in {"client","server"}:continue
        for ref in re.findall(r"url\(['\"]?([^)'\"]+)", path.read_text()):
            url = urlsplit(ref)
            if not url.scheme and url.path:
                assert (path.parent / unquote(url.path)).is_file(), (path, ref)
    ns = {"g": "http://www.topografix.com/GPX/1/1"}
    full = ET.parse(ATLAS / "exports/complete.gpx").getroot()
    assert len(full.findall("g:wpt", ns)) == 132
    for name in ["complete.gpx", "waypoints.gpx", "reef-outlines.gpx", "drift-lines.gpx"]:
        assert ET.parse(ATLAS / "exports" / name).getroot().tag == "{http://www.topografix.com/GPX/1/1}gpx", name
    check_native_depth_review('noaa-vr-native-depth-review.json',
                              'california-original-vr-native-depth-review')
    check_native_depth_review('noaa-regular-native-depth-review.json',
                              'california-original-regular-native-depth-review')
    check_central_sediment_context()
    print("Website entrypoints, asset references, vendor hashes and SRI, GPX, and canonical data copies passed.")


if __name__ == "__main__":
    main()
