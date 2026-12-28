"""``python -m skippercast.fleet.grounds counts``: collect daily per-boat counts and match them to the registry.

Writes, under ``<FLEET_VAR>/<region>/grounds/counts/`` (or ``--out``), mode 0600 in a 0700 directory:

- ``counts-<start>_<end>.jsonl``: one boat-day per line with its match (vessel id, owner id, basis or reason);
- ``summary-<start>_<end>.json``: the per-day fetch status and the counts-only match summary;
- ``boat-pages.json``: boat-page lengths by boat page, reused for ``BOAT_PAGE_MAX_AGE_DAYS`` so a boat
  page is read about twice a year (every match needs a length check, see ``match``).

Matches are ``likely``, never confirmed (``match``). A name printed by another boat page at the same port or
landing in any other window in the output directory counts as reused, and a boat page that matches another
vessel in any other window is refused. ``zones`` does not use the stored
matches: it matches every stored boat-day again against the one ``--registry`` it is given, so windows
collected under an older registry or an older rule can never make one boat or owner count twice.
Every page fetched (count pages and boat pages) is checked against the publisher's robots.txt first.
Standard output is the counts-only summary: no boat names, vessel ids or per-boat dates. Exit status is
1 when every day failed or robots.txt refuses the page, else 0 (failed days are listed in the summary).
"""
from __future__ import annotations

import argparse
from collections import Counter
from dataclasses import asdict, fields, replace
from datetime import date
import json
import os
from pathlib import Path
import sys
from typing import Any, Callable
from urllib.robotparser import RobotFileParser

from ... import http
from .. import do_not_collect
from ..runs import fleet_var
from . import counts, depth, match, zones

BOAT_PAGE = f"https://{counts.HOST}/charter_boats/{{}}.php"
BOAT_PAGE_MAX_AGE_DAYS = 180


def _private_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(path, 0o700)
    return path


def write_private(path: Path, text: str) -> None:
    """Write ``text`` to ``path`` as a 0600 file, replacing it only after a complete write."""
    tmp = path.with_name(f".{path.name}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(text)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def robots_policy(get: Callable[[str], http.Response]) -> Callable[[str], bool]:
    """The publisher's robots.txt as a ``can_fetch(url)`` check, read once and applied to every page."""
    parser = RobotFileParser()
    try:
        response = get(f"https://{counts.HOST}/robots.txt")
    except http.HTTPStatusError as error:
        allowed = 400 <= error.status < 500 and error.status not in (401, 403, 429)  # no robots.txt: allowed
        return lambda url: allowed
    parser.parse((response.body or b"").decode("utf-8", "replace").splitlines())
    return lambda url: parser.can_fetch("SkipperCast", url)


def boat_lengths(slugs: list[str], get: Callable[[str], http.Response], can_fetch: Callable[[str], bool],
                 store: Path, today: date) -> tuple[dict[str, float], dict[str, int]]:
    """Boat-page lengths for ``slugs``: from the private store when read within ``BOAT_PAGE_MAX_AGE_DAYS``,
    else fetched (one request per boat, robots-permitted pages only) and stored. Returns lengths and counts."""
    from ..adapters.teck_reports import parse_boat_page

    known = json.loads(store.read_text(encoding="utf-8")) if store.is_file() else {}
    stats = {"wanted": len(slugs), "stored": 0, "fetched": 0, "robots_refused": 0, "failed": 0}
    for slug in slugs:
        entry = known.get(slug)
        if entry and (today - date.fromisoformat(entry["checked"])).days <= BOAT_PAGE_MAX_AGE_DAYS:
            stats["stored"] += 1
            continue
        url = BOAT_PAGE.format(slug)
        if not can_fetch(url):
            stats["robots_refused"] += 1
            continue
        try:
            page = parse_boat_page((get(url).body or b"").decode("utf-8", "replace"), url)
        except (http.SourceError, ValueError):
            stats["failed"] += 1
            continue
        stats["fetched"] += 1
        known[slug] = {"length_ft": page.length_ft, "checked": today.isoformat()}
    if stats["fetched"]:
        write_private(store, json.dumps(known, indent=1, sort_keys=True) + "\n")
    lengths = {s: known[s]["length_ft"] for s in slugs if s in known and known[s]["length_ft"] is not None}
    stats["with_length"] = len(lengths)
    return lengths, stats


def region_port_lookup(region_id: str) -> Callable[[str | None], str | None]:
    """The region config's port resolver ("Town B" -> the port named "Harbor A · Town B")."""
    from ..adapters.teck_reports import match_port
    from ..config import load_region

    region = load_region(region_id)
    return lambda city: match_port(region, city)


def read_rows(files: list[Path]) -> list[dict[str, Any]]:
    return [json.loads(line) for path in files for line in path.read_text(encoding="utf-8").splitlines() if line]


def boat_day(doc: dict[str, Any]) -> counts.BoatDay:
    """A stored row as a boat-day without its catches (all ``match`` needs)."""
    return counts.BoatDay(**{f.name: doc.get(f.name) for f in fields(counts.BoatDay) if f.name != "catches"})


def match_doc(found: match.Match) -> dict[str, Any]:
    return {**asdict(found), "matched": found.matched, "confidence": found.confidence}


def rematch(rows: list[dict[str, Any]], registry: list[match.Vessel], lengths: dict[str, float],
            region_port: Callable[[str | None], str | None]) -> list[dict[str, Any]]:
    """``rows`` with every stored match replaced by a match against this one ``registry``."""
    boat_days = [boat_day(row) for row in rows]
    reused = match.reused_names(boat_days, region_port)
    pairs = match.refuse_shared([(day, match.match(day, registry, lengths.get(day.boat_slug or ""), region_port,
                                                   reused)) for day in boat_days])
    return [{**row, "match": match_doc(found)} for row, (_, found) in zip(rows, pairs, strict=True)]


def run_counts(args: argparse.Namespace, get: Callable[[str], http.Response],
               region_port: Callable[[str | None], str | None] | None = None,
               today: date | None = None) -> dict[str, Any]:
    dates = counts.days(args.start, args.end)
    can_fetch = robots_policy(get)
    if not can_fetch(counts.day_url(dates[0])):
        return {"status": "refused", "reason": "robots.txt disallows the count pages"}
    registry = match.load_registry(json.loads(Path(args.registry).read_text(encoding="utf-8")))
    region_port = region_port or region_port_lookup(args.region)
    listed = do_not_collect.load(args.region)
    results = counts.collect(dates, get, can_fetch)
    stem = f"{dates[0]}_{dates[-1]}"
    out = _private_dir(Path(args.out) if args.out else fleet_var() / args.region / "grounds" / "counts")
    # Reused names and shared pages are judged over every printed boat of every collected window.
    others = [boat_day(d) for d in read_rows([p for p in sorted(out.glob("counts-*.jsonl"))
                                              if p.name != f"counts-{stem}.jsonl"])]
    reused = match.reused_names([row for result in results for row in result.rows] + others, region_port)
    rows = [row for result in results for row in result.rows if row.state in (None, args.region)]
    out_of_region = sum(len(result.rows) for result in results) - len(rows)
    rows = [row for row in rows if not listed.refuses(names=[row.boat_name, row.boat])]
    pairs = [(row, match.match(row, registry, region_port=region_port, reused=reused)) for row in rows]
    wanted = sorted({row.boat_slug for row, found in pairs if found.reason == "no-boat-length" and row.boat_slug})
    lengths, pages = boat_lengths(wanted, get, can_fetch, out / "boat-pages.json", today or date.today())
    pairs = match.refuse_shared([(row, match.match(row, registry, lengths.get(row.boat_slug or ""), region_port,
                                                   reused)) for row in [*rows, *others]])[:len(rows)]
    write_private(out / f"counts-{stem}.jsonl", "".join(
        json.dumps({**row.to_json(), "match": match_doc(found)}, sort_keys=True) + "\n"
        for row, found in pairs))
    days = [{"date": r.date, "status": r.status, "rows": len(r.rows), "from_cache": r.from_cache, "error": r.error}
            for r in results]
    summary = {"status": "ok" if any(r.status != "failed" for r in results) else "failed",
               "window": {"start": dates[0], "end": dates[-1], "days": len(dates)},
               "days": {s: sum(d["status"] == s for d in days) for s in ("ok", "not-published", "failed")},
               "registry_vessels": len(registry), "boat_pages": pages, "reused_names": len(reused),
               "out_of_region_boat_days": out_of_region, "match_confidence": match.CONFIDENCE,
               "match": match.summarize(pairs)}
    write_private(out / f"summary-{stem}.json", json.dumps({**summary, "day_detail": days}, indent=2,
                                                          sort_keys=True) + "\n")
    return summary


def _catalog_access_url(source_id: str) -> str:
    from ...paths import repo_root

    path = repo_root() / "catalog" / "candidates" / f"{source_id}.json"
    if path.is_file():
        return json.loads(path.read_text(encoding="utf-8"))["access_url"]
    listed = json.loads((repo_root() / "catalog" / "sources.json").read_text(encoding="utf-8"))["sources"]
    for source in listed:
        if source["id"] == source_id and source.get("service_url"):
            return source["service_url"]
    raise SystemExit(f"catalog source {source_id!r} not found")


def run_zones(args: argparse.Namespace, get: Callable[[str], http.Response], region=None,
              region_port: Callable[[str | None], str | None] | None = None,
              layer_url: str | None = None, areas_url: str | None = None,
              line_url: str | None = None) -> dict[str, Any]:
    """Private zone map for one area and species group (spec 007 check 2); returns the counts-only summary."""
    import math

    from ..config import load_region

    region = region or load_region(args.region)
    # A port that belongs to no area is mapped by its own id. A port inside an area is not: its map could be compared
    # with the area's map, and no check sees both files.
    ports = ({p.id: p.point for p in region.ports if p.region == args.area}
             or {p.id: p.point for p in region.ports if p.id == args.area and not p.region})
    if not ports:
        return {"status": "failed", "reason": "no area has that name, and no port outside the areas has that id"}
    region_port = region_port or region_port_lookup(args.region)
    base = Path(args.out) if args.out else fleet_var() / args.region / "grounds"
    files = sorted(Path(p) for p in args.counts) if args.counts else sorted((base / "counts").glob("counts-*.jsonl"))
    registry = match.load_registry(json.loads(Path(args.registry).read_text(encoding="utf-8")))
    store = base / "counts" / "boat-pages.json"
    pages = json.loads(store.read_text(encoding="utf-8")) if store.is_file() else {}
    lengths = {slug: page["length_ft"] for slug, page in pages.items() if page.get("length_ft") is not None}
    stored = do_not_collect.screen(args.region, read_rows(files))
    ranges = (zones.parse_ranges(json.loads(Path(args.reach_table).read_text(encoding="utf-8")))
              if args.reach_table else zones.TRIP_RANGE_NM)
    rules = depth.parse_rules(json.loads(Path(args.depth_rules).read_text(encoding="utf-8")), args.group)
    # A table that lacks a trip type would drop those trips and shrink the map.
    lacking = sorted({str(row["trip_type"]) for row in stored if zones.trip_range(row.get("trip_type")) is not None
                      and zones.trip_range(row["trip_type"], ranges) is None})
    if lacking:
        raise ValueError(f"the reach table has no reach for these trip types: {lacking}")
    rows = rematch(stored, registry, lengths, region_port)
    group = zones.GROUPS[args.group]
    trips, skipped = zones.load_trips(rows, port_of=lambda city: match.port_id(city, region_port),
                                      area_ports=ports, seasons=region.seasons, group=group, ranges=ranges, rules=rules)
    # Missing inputs, or inputs of other boats, drop every trip. An empty map would then replace the earlier one.
    if not trips:
        raise ValueError(f"no usable trip for this area, so no map: {len(stored)} stored boat-days, {len(lengths)} boat-page "
                         f"lengths, {len(registry)} registry boats, left out {dict(sorted(skipped.items()))}")
    reach = max(nm for _, nm in ranges) + 2.0
    lats, lons = [p[0] for p in ports.values()], [p[1] for p in ports.values()]
    dlat, dlon = reach / 60.0, reach / (60.0 * math.cos(math.radians(sum(lats) / len(lats))))
    bbox = (min(lons) - dlon, min(lats) - dlat, max(lons) + dlon, max(lats) + dlat)
    features, layer = zones.fetch_blocks(get, layer_url or _catalog_access_url(args.crfs_source), bbox)
    blocks, block_skips = zones.parse_blocks(features)
    water = zones.parse_water(json.loads(Path(args.water_distances).read_text(encoding="utf-8")), {t.port: ports[t.port] for t in trips},
                              source=args.crfs_source, layer_edit=layer.get("data_last_edit"),
                              reach_nm=max(t.reach_nm for t in trips))
    area_features, area_layer = zones.fetch_areas(get, areas_url or _catalog_access_url(args.protected_source), bbox)
    areas = zones.parse_areas(area_features)
    blocks, wholly_protected = zones.screen_blocks(blocks, areas)
    limited = Counter(t.side for t in trips if t.side)
    if limited and blocks:
        pieces, _ = zones.fetch_line(get, line_url or _catalog_access_url(rules.source))
        line = depth.parse_line(pieces, rules, min(y for b in blocks for _, y in b.ring))
        line.check_ports(ports)
        blocks = [replace(b, sides=zones.side_shares(b, areas, line)) for b in blocks]
    shown, counts, dropped = [], Counter(), Counter()
    for season in region.seasons:
        season_trips = [t for t in trips if t.season == season]
        bands, lost = zones.fleet_bands(season_trips, args.min_boats, args.min_owners)
        dropped[season] = sum(len(b.trips) for b in lost)
        found, c = zones.build_zones(blocks, bands, ports, season=season, group=args.group,
                                     min_boats=args.min_boats, min_owners=args.min_owners, decay_nm=args.decay_nm, water=water)
        shown += found
        counts.update({f"{season}:{k}": v for k, v in c.items()})
    for z in shown:
        z.pop("_trip_keys")
    out = _private_dir(base / "zones")
    stem = f"{args.area}-{args.group}"
    summary = {"status": "ok", "area": args.area, "species_group": args.group, "count_files": len(files),
               "trips_used": len(trips), "trips_skipped": dict(sorted(skipped.items())),
               "trips_dropped_small_bands": dict(dropped), "trips_under_depth_limit": dict(sorted(limited.items())),
               "crfs": {"features": len(features), "blocks": len(blocks) + wholly_protected,
                        "skipped": dict(block_skips), "data_last_edit": layer.get("data_last_edit")},
               "protected": {"areas": len(areas), "blocks_wholly_inside": wholly_protected,
                             "blocks_partly_inside": sum(b.protected > 0 for b in blocks),
                             "data_last_edit": area_layer.get("data_last_edit")},
               "zones": {"shown": len(shown),
                         "differencing_suppressed": sum(counts[f"{season}:differencing-suppressed"] for season in region.seasons),
                         "by_season": dict(Counter(z["season"] for z in shown)), **dict(sorted(counts.items()))},
               "seasons_shown": sorted({z["season"] for z in shown}),
               "boats_min": min((z["fleet"]["boats"] for z in shown), default=0),
               "owners_min": min((z["fleet"]["owners"] for z in shown), default=0)}
    method = {"min_boats": args.min_boats, "min_owners": args.min_owners, "decay_nm": args.decay_nm,
              "trip_range_nm": [list(r) for r in ranges],
              "trip_range_source": "private table" if args.reach_table else "assumed", "track_data": "none",
              "order": "survey_rank only: survey samples x catch per angler, tested at ports with tracked boats",
              "boat_identity": match.CONFIDENCE, "crfs_source": args.crfs_source, "crfs_layer": layer.get("name"),
              "distance": "over water: the straight line plus the detour around land",
              "protected_source": args.protected_source, "protected_rule": "every mapped area counts as closed",
              "depth_rule": {"source": rules.source, "fathoms": rules.fathoms, "south_of": rules.south_of,
                             "reviewed": [str(rules.first), str(rules.last)],
                             "limits": [[str(x.first), str(x.last), x.open_side, "all" if x.species is None else sorted(x.species)]
                                        for x in rules.limits]}}
    write_private(out / f"zones-{stem}.json", json.dumps({"summary": summary, "method": method, "zones": shown},
                                                         indent=1, sort_keys=True) + "\n")
    rings = {b.block: b.ring for b in blocks}
    write_private(out / f"zones-{stem}.geojson", json.dumps({"type": "FeatureCollection", "features": [
        {"type": "Feature", "geometry": {"type": "Polygon", "coordinates": [[list(p) for p in rings[z["zone"]]]]},
         "properties": {"zone": z["zone"], "season": z["season"], "trips": z["fleet"]["trips"],
                        "boats": z["fleet"]["boats"], "owners": z["fleet"]["owners"],
                        "survey_rank": z["score"]["survey_rank"],
                        "effort_ratio": z["score"]["effort_ratio"], "catch_ratio": z["score"]["catch_ratio"],
                        "boat_identity": z["fleet"]["boat_identity"], "protected_share": z["protected"]["share"],
                        "open_when_fished": z["open_when_fished"],
                        "evidence_partial": z["fleet"]["evidence_partial"],
                        "strength": z["strength"]}} for z in shown]}) + "\n")
    write_private(out / f"crfs-{args.crfs_source}.json", json.dumps({"layer": layer, "bbox": bbox,
                                                                     "features": features}) + "\n")
    return summary


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m skippercast.fleet.grounds")
    sub = parser.add_subparsers(dest="command", required=True)
    c = sub.add_parser("counts", help="collect daily per-boat counts and match boats to the registry")
    c.add_argument("--start", required=True)
    c.add_argument("--end", required=True)
    c.add_argument("--registry", required=True, help="registry ingest snapshot JSON (private)")
    c.add_argument("--region", required=True, help="fleet region id (regions/<id>/fleet.json)")
    c.add_argument("--out", help="private output directory (default <FLEET_VAR>/<region>/grounds/counts)")
    c.add_argument("--interval", type=float, default=10.0, help="seconds between requests to the publisher")
    z = sub.add_parser("zones", help="private zone map for one area and species group (no-track ports)")
    z.add_argument("--region", required=True, help="fleet region id (regions/<id>/fleet.json)")
    z.add_argument("--area", required=True, help="the region config's port 'region' (the ports to map from), or the id of a port in no area")
    z.add_argument("--group", default="rcgl", choices=sorted(zones.GROUPS), help="species group")
    z.add_argument("--crfs-source", required=True, help="catalog source id of the CRFS catch-per-angler grid")
    z.add_argument("--protected-source", required=True, help="catalog source id of the marine protected area layer")
    z.add_argument("--depth-rules", required=True, help="reviewed depth limits by date (regions/<id>/grounds-depth.json)")
    z.add_argument("--water-distances", required=True, help="private JSON of the distances over water (scripts/build_grounds_water.py)")
    z.add_argument("--registry", required=True, help="registry ingest snapshot JSON (private); every row is matched to it")
    z.add_argument("--counts", nargs="*", help="counts JSONL files (default <out>/counts/counts-*.jsonl)")
    z.add_argument("--out", help="private grounds directory (default <FLEET_VAR>/<region>/grounds)")
    z.add_argument("--reach-table", help="private JSON [[trip-type pattern, one-way nm], ...] (default: assumed reach)")
    z.add_argument("--min-boats", type=int, default=3)
    z.add_argument("--min-owners", type=int, default=3)
    z.add_argument("--decay-nm", type=float, default=10.0, help="distance decay of the expected-effort baseline")
    args = parser.parse_args(argv)
    if args.command == "zones":
        if args.min_boats < 3 or args.min_owners < 3:
            parser.error("--min-boats and --min-owners are at least 3 (HOLDS H8)")
        base = Path(args.out) if args.out else fleet_var() / args.region / "grounds"
        session = http.Session(cache=_private_dir(base / "http-cache"))
        do_not_collect.guard(session.cache, args.region)
        summary = run_zones(args, session.get)
        print(json.dumps(summary, indent=2, sort_keys=True))
        return 0 if summary.get("status") == "ok" else 1
    base = Path(args.out).parent if args.out else fleet_var() / args.region / "grounds"
    cache = _private_dir(base / "http-cache")
    session = http.Session(extra_hosts=[counts.HOST], min_interval={counts.HOST: max(args.interval, 2.0)},
                           cache=cache)
    do_not_collect.guard(session.cache, args.region)
    summary = run_counts(args, session.get)
    print(json.dumps(summary, indent=2, sort_keys=True))
    return 0 if summary.get("status") == "ok" else 1


if __name__ == "__main__":
    sys.exit(main())
