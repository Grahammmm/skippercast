"""``python -m skippercast.fleet.grounds counts``: collect daily per-boat counts and match them to the registry.

Writes, under ``<FLEET_VAR>/<region>/grounds/counts/`` (or ``--out``), mode 0600 in a 0700 directory:

- ``counts-<start>_<end>.jsonl``: one boat-day per line with its match (vessel id, owner id, basis or reason);
- ``summary-<start>_<end>.json``: the per-day fetch status and the counts-only match summary;
- ``boat-pages.json``: boat-page lengths by boat page, reused for ``BOAT_PAGE_MAX_AGE_DAYS`` so a boat
  page is read about twice a year (every match needs a length check, see ``match``; boat pages are always
  read, ``--boat-pages`` is accepted for the documented command);
- ``register.json``: the official inspected passenger vessels listed under each looked-up name (USCG PSIX,
  ``register``), reused for ``register.MAX_AGE_DAYS``.

Every match also needs the reported boat's own call sign (``match``): for a trip with more than six
anglers, the one inspected passenger vessel of the boat's size that the official register lists under the
printed name supplies it, and it must equal the registry vessel's call sign. Names are looked up only for
boat-days that pass every other check. Call signs heard with each name in the region's AIS static messages
(``--ais-root``, default ``<FLEET_VAR>/<region>/ais``) can only refuse a match, and a name printed by
another boat page in any earlier window in the output directory counts as reused.
Every page fetched (count pages, boat pages and register lookups) is checked against its host's robots.txt
first.
Standard output is the counts-only summary: no boat names, vessel ids or per-boat dates. Exit status is
1 when every day failed or robots.txt refuses the page, else 0 (failed days are listed in the summary).
"""
from __future__ import annotations

import argparse
from collections import Counter
from dataclasses import asdict
from datetime import date
import json
import os
from pathlib import Path
import sys
from typing import Any, Callable
from urllib.robotparser import RobotFileParser

from ... import http
from ..runs import fleet_var
from . import counts, match, register, zones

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


def robots_policy(get: Callable[..., http.Response], host: str = counts.HOST) -> Callable[[str], bool]:
    """``host``'s robots.txt as a ``can_fetch(url)`` check, read once and applied to every page. A 4xx (other
    than 401/403/429) or a redirect away from robots.txt means the host has none (as ``fleet.net``)."""
    parser = RobotFileParser()
    response = get(f"https://{host}/robots.txt", follow_redirects="return", raise_for_status=False)
    if 300 <= response.status < 500:  # a redirect away or a 4xx: no robots.txt, unless the host refuses us
        allowed = response.status not in (401, 403, 429)
        return lambda url: allowed
    if response.status >= 500:
        return lambda url: False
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


def ais_call_signs(root: Path) -> tuple[dict[str, frozenset[str]], dict[str, int]]:
    """Call signs heard with each name in every AIS static message kept under ``root``
    (``<FLEET_VAR>/<region>/ais``); used only to refuse a match. A missing store is no evidence."""
    from ..ais.store import AisStore

    store = AisStore(root)
    stored = store.days() if store.raw_dir.is_dir() else []
    statics = list(store.read_statics(0, 2 ** 62)) if stored else []
    evidence = match.call_sign_evidence((s.name, s.call_sign) for s in statics)
    return evidence, {"ais_days": len(stored), "ais_statics": len(statics), "names": len(evidence),
                      "names_with_several_call_signs": sum(len(v) > 1 for v in evidence.values())}


def official_register(names: list[str], get: Callable[..., http.Response], post: Callable[..., http.Response] | None,
                      store: Path, today: date) -> tuple[dict[str, tuple[register.Official, ...]], dict[str, int]]:
    """The official register for ``names`` (``register.lookup``), robots-permitted; no ``post``: stored only."""
    can_fetch: Callable[[str], bool] = lambda url: False
    if names and post is not None:
        try:
            can_fetch = robots_policy(get, register.HOST)
        except http.SourceError:
            pass
    return register.lookup(names if post is not None else [], post or get, can_fetch, store, today, write_private)


def earlier_rows(out: Path, stem: str) -> tuple[list[dict[str, Any]], int]:
    """Boat-days of every earlier collected window in ``out`` (not the window being rewritten), so a name
    printed by another boat page on another day still counts as reused."""
    files = [p for p in sorted(out.glob("counts-*.jsonl")) if p.name != f"counts-{stem}.jsonl"]
    return [json.loads(line) for p in files for line in p.read_text(encoding="utf-8").splitlines() if line], len(files)


def run_counts(args: argparse.Namespace, get: Callable[..., http.Response],
               region_port: Callable[[str | None], str | None] | None = None,
               today: date | None = None, post: Callable[..., http.Response] | None = None) -> dict[str, Any]:
    dates = counts.days(args.start, args.end)
    can_fetch = robots_policy(get)
    if not can_fetch(counts.day_url(dates[0])):
        return {"status": "refused", "reason": "robots.txt disallows the count pages"}
    registry = match.load_registry(json.loads(Path(args.registry).read_text(encoding="utf-8")))
    region_port = region_port or region_port_lookup(args.region)
    ais_root = Path(args.ais_root) if args.ais_root else fleet_var() / args.region / "ais"
    evidence, evidence_stats = ais_call_signs(ais_root)
    results = counts.collect(dates, get, can_fetch)
    stem = f"{dates[0]}_{dates[-1]}"
    out = _private_dir(Path(args.out) if args.out else fleet_var() / args.region / "grounds" / "counts")
    history, history_files = earlier_rows(out, stem)
    # Reused names are judged over every printed boat of every collected window; the registry is one state's fleet.
    reused = match.reused_names([row for result in results for row in result.rows] + history)
    rows = [row for result in results for row in result.rows if row.state in (None, args.region)]
    out_of_region = sum(len(result.rows) for result in results) - len(rows)
    pairs = [(row, match.match(row, registry, region_port=region_port, reused=reused)) for row in rows]
    wanted = sorted({row.boat_slug for row, found in pairs if found.reason == "no-boat-length" and row.boat_slug})
    lengths, pages = boat_lengths(wanted, get, can_fetch, out / "boat-pages.json", today or date.today())

    def match_all(official: dict[str, tuple[register.Official, ...]]) -> list[tuple[counts.BoatDay, match.Match]]:
        return [(row, match.match(row, registry, lengths.get(row.boat_slug or ""), region_port, reused, evidence,
                                  official)) for row in rows]

    pairs = match_all({})
    # The official register is asked only about names that pass every other check.
    names = sorted({row.boat_name for row, found in pairs if found.reason == "no-register-lookup"})
    official, register_stats = official_register(names, get, post, out / "register.json", today or date.today())
    pairs = match.refuse_shared(match_all(official))
    write_private(out / f"counts-{stem}.jsonl", "".join(
        json.dumps({**row.to_json(), "match": {**asdict(found), "matched": found.matched}}, sort_keys=True) + "\n"
        for row, found in pairs))
    days = [{"date": r.date, "status": r.status, "rows": len(r.rows), "from_cache": r.from_cache, "error": r.error}
            for r in results]
    summary = {"status": "ok" if any(r.status != "failed" for r in results) else "failed",
               "window": {"start": dates[0], "end": dates[-1], "days": len(dates)},
               "days": {s: sum(d["status"] == s for d in days) for s in ("ok", "not-published", "failed")},
               "registry_vessels": len(registry), "boat_pages": pages, "reused_names": len(reused),
               "earlier_windows": history_files, "call_sign_evidence": evidence_stats,
               "official_register": register_stats,
               "out_of_region_boat_days": out_of_region,
               "match": match.summarize(pairs)}
    write_private(out / f"summary-{stem}.json", json.dumps({**summary, "day_detail": days}, indent=2,
                                                          sort_keys=True) + "\n")
    return summary


def _catalog_access_url(source_id: str) -> str:
    from ...paths import repo_root

    for folder in ("candidates", "sources"):
        path = repo_root() / "catalog" / folder / f"{source_id}.json"
        if path.is_file():
            return json.loads(path.read_text(encoding="utf-8"))["access_url"]
    raise SystemExit(f"catalog source {source_id!r} not found")


def run_zones(args: argparse.Namespace, get: Callable[[str], http.Response], region=None,
              region_port: Callable[[str | None], str | None] | None = None,
              layer_url: str | None = None) -> dict[str, Any]:
    """Private zone map for one area and species group (spec 007 check 2); returns the counts-only summary."""
    import math

    from ..config import load_region

    region = region or load_region(args.region)
    ports = {p.id: p.point for p in region.ports if p.region == args.area}
    if not ports:
        return {"status": "failed", "reason": "no region port has that area"}
    region_port = region_port or region_port_lookup(args.region)
    base = Path(args.out) if args.out else fleet_var() / args.region / "grounds"
    files = sorted(Path(p) for p in args.counts) if args.counts else sorted((base / "counts").glob("counts-*.jsonl"))
    rows = [json.loads(line) for path in files for line in path.read_text(encoding="utf-8").splitlines() if line]
    group = zones.GROUPS[args.group]
    trips, skipped = zones.load_trips(rows, port_of=lambda city: match.port_id(city, region_port),
                                      area_ports=ports, seasons=region.seasons, group=group)
    reach = max((r for _, r in zones.TRIP_RANGE_NM), default=0.0) + 2.0
    lats, lons = [p[0] for p in ports.values()], [p[1] for p in ports.values()]
    dlat, dlon = reach / 60.0, reach / (60.0 * math.cos(math.radians(sum(lats) / len(lats))))
    bbox = (min(lons) - dlon, min(lats) - dlat, max(lons) + dlon, max(lats) + dlat)
    features, layer = zones.fetch_blocks(get, layer_url or _catalog_access_url(args.crfs_source), bbox)
    blocks, block_skips = zones.parse_blocks(features)
    rows_out, counts, dropped = [], Counter(), Counter()
    for season in region.seasons:
        season_trips = [t for t in trips if t.season == season]
        bands, lost = zones.fleet_bands(season_trips, args.min_boats, args.min_owners)
        dropped[season] = sum(len(b.trips) for b in lost)
        found, c = zones.build_zones(blocks, bands, ports, season=season, group=args.group,
                                     min_boats=args.min_boats, min_owners=args.min_owners, decay_nm=args.decay_nm)
        rows_out += found
        counts.update({f"{season}:{k}": v for k, v in c.items()})
    by_key = {t.key: t for t in trips}
    violations = zones.differencing_violations(rows_out, by_key, args.min_boats, args.min_owners)
    leaky = {frozenset(z["_trip_keys"]) for z in rows_out if z["zone"] in {b for _, b in violations}}
    shown = [z for z in rows_out if frozenset(z["_trip_keys"]) not in leaky]
    for z in shown:
        z.pop("_trip_keys")
    out = _private_dir(base / "zones")
    stem = f"{args.area}-{args.group}"
    summary = {"status": "ok", "area": args.area, "species_group": args.group, "count_files": len(files),
               "trips_used": len(trips), "trips_skipped": dict(sorted(skipped.items())),
               "trips_dropped_small_bands": dict(dropped),
               "crfs": {"features": len(features), "blocks": len(blocks), "skipped": dict(block_skips),
                        "data_last_edit": layer.get("data_last_edit")},
               "zones": {"shown": len(shown), "differencing_suppressed": len(rows_out) - len(shown),
                         "by_season": dict(Counter(z["season"] for z in shown)), **dict(sorted(counts.items()))},
               "seasons_shown": sorted({z["season"] for z in shown}),
               "boats_min": min((z["fleet"]["boats"] for z in shown), default=0),
               "owners_min": min((z["fleet"]["owners"] for z in shown), default=0)}
    method = {"min_boats": args.min_boats, "min_owners": args.min_owners, "decay_nm": args.decay_nm,
              "trip_range_nm": [list(r) for r in zones.TRIP_RANGE_NM], "track_data": "none",
              "crfs_source": args.crfs_source, "crfs_layer": layer.get("name")}
    write_private(out / f"zones-{stem}.json", json.dumps({"summary": summary, "method": method, "zones": shown},
                                                         indent=1, sort_keys=True) + "\n")
    rings = {b.block: b.ring for b in blocks}
    write_private(out / f"zones-{stem}.geojson", json.dumps({"type": "FeatureCollection", "features": [
        {"type": "Feature", "geometry": {"type": "Polygon", "coordinates": [[list(p) for p in rings[z["zone"]]]]},
         "properties": {"zone": z["zone"], "season": z["season"], "trips": z["fleet"]["trips"],
                        "boats": z["fleet"]["boats"], "owners": z["fleet"]["owners"],
                        "effort_ratio": z["score"]["effort_ratio"], "catch_ratio": z["score"]["catch_ratio"],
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
    c.add_argument("--interval", type=float, default=10.0,
                   help="seconds between requests to the publisher and to the official register")
    c.add_argument("--boat-pages", action="store_true",
                   help="read boat pages for lengths (always on: every match needs a length; kept so the "
                        "documented command still runs)")
    c.add_argument("--ais-root", help="AIS store with the static messages that can refuse a call sign "
                                      "(default <FLEET_VAR>/<region>/ais)")
    z = sub.add_parser("zones", help="private zone map for one area and species group (no-track ports)")
    z.add_argument("--region", required=True, help="fleet region id (regions/<id>/fleet.json)")
    z.add_argument("--area", required=True, help="the region config's port 'region' (the ports to map from)")
    z.add_argument("--group", default="rcgl", choices=sorted(zones.GROUPS), help="species group")
    z.add_argument("--crfs-source", required=True, help="catalog source id of the CRFS catch-per-angler grid")
    z.add_argument("--counts", nargs="*", help="counts JSONL files (default <out>/counts/counts-*.jsonl)")
    z.add_argument("--out", help="private grounds directory (default <FLEET_VAR>/<region>/grounds)")
    z.add_argument("--min-boats", type=int, default=3)
    z.add_argument("--min-owners", type=int, default=3)
    z.add_argument("--decay-nm", type=float, default=10.0, help="distance decay of the expected-effort baseline")
    args = parser.parse_args(argv)
    if args.command == "zones":
        if args.min_boats < 3 or args.min_owners < 3:
            parser.error("--min-boats and --min-owners are at least 3 (HOLDS H8)")
        base = Path(args.out) if args.out else fleet_var() / args.region / "grounds"
        session = http.Session(cache=_private_dir(base / "http-cache"))
        summary = run_zones(args, session.get)
        print(json.dumps(summary, indent=2, sort_keys=True))
        return 0 if summary.get("status") == "ok" else 1
    base = Path(args.out).parent if args.out else fleet_var() / args.region / "grounds"
    cache = _private_dir(base / "http-cache")
    session = http.Session(extra_hosts=[counts.HOST, register.HOST],
                           min_interval={counts.HOST: max(args.interval, 2.0), register.HOST: max(args.interval, 2.0)},
                           cache=cache)
    summary = run_counts(args, session.get, post=session.post)
    print(json.dumps(summary, indent=2, sort_keys=True))
    return 0 if summary.get("status") == "ok" else 1


if __name__ == "__main__":
    sys.exit(main())
