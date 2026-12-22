"""Daily per-boat fish counts from the publisher's "Party Boat Scores" page (private, internal use only).

One page per calendar day (``/dock_totals/boats.php?date=YYYY-MM-DD``) lists, per region panel
("<Region> Fish Counts"), one row per reported trip: the boat
(linked to its boat page), the landing (linked to its landing page), the landing's city, anglers,
trip type and the fish count ("8 Sculpin, 3 Yellowtail, 70 Spiny Lobster Released").

Collection is polite and bounded (G 2026-12-05, HOLDS S12): no login, no form, robots-permitted
pages only, at least ``interval`` seconds between requests, and the shared conditional-GET cache so
an unchanged day is not downloaded twice. Rows stay private: never republished, committed or shown.

A page whose structure changed raises ``LayoutError``, so the day is recorded as failed and never as
a successful empty or partial day: a dated page without any region panel, a panel without trip rows,
a panel heading that is not ``<Region> Fish Counts`` or a trip row outside every such panel (one renamed
panel among intact ones), and any row that is neither the panel's header row nor a complete trip row all
raise. A boat link printed
without a name keeps its trip with an empty boat name, which never matches a registry vessel. A day the
publisher has no counts for (its page then shows another date) is recorded as ``not-published``,
never as zero trips. A day that fails is recorded with its error and the run continues with the
other days.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass, field, replace
from datetime import date, timedelta
import re
from typing import Any, Callable, Iterable
from urllib.parse import urlsplit

from ... import http
from ..adapters._html import LayoutError, Node, parse

__all__ = ["BoatDay", "Catch", "DayResult", "HOST", "LayoutError", "collect", "day_url", "days", "parse_catch",
           "parse_scores"]

HOST = "www.sportfishingreport.com"
URL = f"https://{HOST}/dock_totals/boats.php?date="
_HEADING = re.compile(r"Party Boat Scores\s*-\s*([A-Z][a-z]+)\s+(\d{1,2}),\s*(\d{4})")
_MONTHS = {m: i for i, m in enumerate(("January", "February", "March", "April", "May", "June", "July", "August",
                                       "September", "October", "November", "December"), 1)}
_ITEM = re.compile(r"^([\d,]+)\s+(.+)$")
_RELEASED = re.compile(r"\s*\bReleased?\b\s*$", re.I)
_PAREN = re.compile(r"\s*\([^()]*\)")
_SUFFIX = re.compile(r"\s*\([^()]*\)\s*$")  # "Sea Example (SH)": the site's disambiguator, not the vessel name
_HEADER = frozenset({"Landing", "Anglers", "Trip Type", "Audio", "Fish Count"})  # a panel's column labels


@dataclass(frozen=True)
class Catch:
    species: str      # the publisher's label without size notes ("Pacific Bluefin Tuna")
    count: int
    released: bool


@dataclass(frozen=True)
class BoatDay:
    date: str                  # the report day (the page's date)
    region: str                # the publisher's panel, e.g. "Central Coast"
    boat: str                  # as printed, e.g. "Sea Example (SH)"
    boat_name: str             # without the site's parenthesised disambiguator
    boat_slug: str | None      # boat page file name, e.g. "sea-example-sh"
    landing: str | None
    landing_slug: str | None   # landing page file name, e.g. "example-landing"
    city: str | None           # "Example Harbor"
    state: str | None          # two-letter state code
    anglers: int | None
    trip_type: str | None
    catches: tuple[Catch, ...] = field(default_factory=tuple)
    catch_status: str = "ok"   # ok | empty (blank count cell) | unreadable

    def to_json(self) -> dict[str, Any]:
        doc = asdict(self)
        doc["catches"] = [asdict(c) for c in self.catches]
        return doc


@dataclass(frozen=True)
class DayResult:
    date: str
    url: str
    status: str                # ok | not-published | failed
    rows: tuple[BoatDay, ...] = ()
    error: str | None = None
    from_cache: bool | None = None
    http_date: str | None = None   # the response's Date header (the publisher's as-of for this read)


def day_url(day: str) -> str:
    return URL + date.fromisoformat(day).isoformat()


def days(start: str, end: str) -> list[str]:
    """Inclusive ISO dates from ``start`` to ``end`` (at most 62, so a run stays bounded)."""
    first, last = date.fromisoformat(start), date.fromisoformat(end)
    if last < first:
        raise ValueError("end is before start")
    count = (last - first).days + 1
    if count > 62:
        raise ValueError("at most 62 days per run")
    return [(first + timedelta(days=i)).isoformat() for i in range(count)]


def parse_catch(text: str) -> tuple[tuple[Catch, ...], str]:
    """``"8 Sculpin, 70 Spiny Lobster Released"`` -> catches and a status (ok, empty or unreadable).

    A blank cell is ``empty`` and a cell with no readable ``<count> <species>`` item is ``unreadable``;
    neither is ever turned into a zero catch.
    """
    text = " ".join((text or "").split())
    if not text:
        return (), "empty"
    items = []
    for part in re.split(r",\s+(?=\d)", text):  # items are ", "-separated; "1,204" is one count
        match = _ITEM.match(part.strip())
        if not match:
            continue
        label = match[2]
        released = bool(_RELEASED.search(label))
        label = _PAREN.sub("", _RELEASED.sub("", label)).strip()
        if label:
            items.append(Catch(species=label, count=int(match[1].replace(",", "")), released=released))
    return tuple(items), "ok" if items else "unreadable"


def _slug(href: str | None, folder: str) -> str | None:
    path = urlsplit(href or "").path
    if f"/{folder}/" not in path or not path.endswith(".php"):
        return None
    return path.rsplit("/", 1)[-1][:-4] or None


def _page_date(root: Node) -> str | None:
    for node in root.find_all("h1"):
        match = _HEADING.search(node.text())
        if match and match[1] in _MONTHS:
            return date(int(match[3]), _MONTHS[match[1]], int(match[2])).isoformat()
    return None


def _number(text: str, url: str) -> int | None:
    """``"28 Anglers"`` -> 28; a blank cell or a negative count (a publisher typo such as ``"-8 Anglers"``)
    is None, and anything else is a changed layout."""
    text = " ".join(text.split())
    if not text:
        return None
    match = re.fullmatch(r"(-?)(\d+)\s+Anglers?", text, re.I)
    if not match:
        raise LayoutError(url, "trip row whose anglers cell is not '<n> Anglers'")
    return None if match[1] else int(match[2])


def _trip_shaped(row: Node) -> bool:
    """A row laid out like a trip: at least five columns, the first linking a boat page."""
    cols = [c for c in row.element_children() if c.tag == "div"]
    return len(cols) >= 5 and cols[0].find("a", where=lambda n: "/charter_boats/" in n.attrs.get("href", "")) is not None


def _inside(node: Node | None, panels: set[int]) -> bool:
    while node is not None:
        if id(node) in panels:
            return True
        node = node.parent
    return False


def _is_header(cols: list[Node]) -> bool:
    labels = {c.text() for c in cols} - {""}
    return "Landing" in labels and labels <= _HEADER and not any(c.find("a") for c in cols)


def _row(cols: list[Node], day: str, region: str, url: str) -> BoatDay:
    first = cols[0]
    boat_link = first.find("a", where=lambda n: "/charter_boats/" in n.attrs.get("href", ""))
    if boat_link is None:
        raise LayoutError(url, "trip row without a linked boat name")
    landing_link = first.find("a", where=lambda n: "/landings/" in n.attrs.get("href", ""))
    boat = boat_link.text()  # "" when the publisher printed the boat link without a name: kept, never matched
    landing = landing_link.text() if landing_link is not None else None
    rest = first.text()
    for part in (boat, landing or ""):
        rest = rest.replace(part, " ", 1) if part else rest
    rest = " ".join(rest.split())
    city, state = None, None
    if rest:
        match = re.fullmatch(r"(.+?),\s*([A-Z]{2})", rest)
        city, state = (match[1], match[2]) if match else (rest, None)
    catches, status = parse_catch(cols[4].text())
    trip = cols[2].text() or None
    return BoatDay(date=day, region=region, boat=boat, boat_name=_SUFFIX.sub("", boat).strip() or boat,
                   boat_slug=_slug(boat_link.attrs.get("href"), "charter_boats"), landing=landing,
                   landing_slug=_slug(landing_link.attrs.get("href") if landing_link is not None else None, "landings"),
                   city=city, state=state, anglers=_number(cols[1].text(), url), trip_type=trip, catches=catches,
                   catch_status=status)


def parse_scores(markup: str, day: str, url: str | None = None) -> DayResult:
    """One day's page -> its boat-day rows, or ``not-published`` when the page shows another date."""
    url = url or day_url(day)
    root = parse(markup)
    shown = _page_date(root)
    if shown is None:
        raise LayoutError(url, "no 'Party Boat Scores - <date>' heading")
    if shown != day:
        return DayResult(date=day, url=url, status="not-published")
    rows: list[BoatDay] = []
    panels = [h for h in root.find_all("h2") if h.text().endswith(" Fish Counts")]
    if not panels:  # no empty-day marker is known, so a dated page without panels is a changed layout
        raise LayoutError(url, "dated page without any '<Region> Fish Counts' panel")
    # One renamed or restructured panel among intact ones must fail the day, not drop its trips silently.
    for panel in root.find_all("div", cls="panel"):
        if any(not h.text().endswith(" Fish Counts") for h in panel.find_all("h2")):
            raise LayoutError(url, "panel heading that is not '<Region> Fish Counts'")
    known = {id(h.parent) for h in panels}
    if any(_trip_shaped(row) and not _inside(row, known) for row in root.find_all("div", cls="row")):
        raise LayoutError(url, "trip row outside any '<Region> Fish Counts' panel")
    for heading in panels:
        region = heading.text()[: -len(" Fish Counts")].strip()
        panel = heading.parent
        if panel is None:
            raise LayoutError(url, f"panel heading without a panel: {region}")
        found = 0
        for row in panel.find_all("div", cls="row"):
            cols = [c for c in row.element_children() if c.tag == "div"]
            if cols and _is_header(cols):
                continue
            if len(cols) < 5:
                raise LayoutError(url, f"trip row with {len(cols)} columns in {region}")
            rows.append(_row(cols, day, region, url))  # raises on a row without a linked boat
            found += 1
        if not found:
            raise LayoutError(url, f"region panel without trip rows: {region}")
    return DayResult(date=day, url=url, status="ok", rows=tuple(rows))


def collect(dates: Iterable[str], get: Callable[[str], "http.Response"],
            can_fetch: Callable[[str], bool] = lambda url: True) -> list[DayResult]:
    """Fetch and parse each day with ``get`` (a policy session's ``get``); a failed day is recorded, not fatal.
    A day whose page ``can_fetch`` (the publisher's robots.txt) refuses is recorded as failed, never fetched."""
    results = []
    for day in dates:
        url = day_url(day)
        if not can_fetch(url):
            results.append(DayResult(date=day, url=url, status="failed", error="robots.txt disallows this page"))
            continue
        try:
            response = get(url)
            # The publisher's pages are not always valid UTF-8; a stray byte must not drop the day.
            result = parse_scores((response.body or b"").decode("utf-8", "replace"), day, url)
            results.append(replace(result, from_cache=response.receipt.from_cache,
                                   http_date=response.receipt.http_date))
        except (http.SourceError, LayoutError) as error:
            results.append(DayResult(date=day, url=url, status="failed",
                                     error=f"{type(error).__name__}: {str(error)[:200]}"))
    return results
