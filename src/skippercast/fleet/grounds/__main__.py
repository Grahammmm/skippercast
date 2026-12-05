"""``python -m skippercast.fleet.grounds counts``: collect daily per-boat counts and match them to the registry.

Writes, under ``<FLEET_VAR>/<region>/grounds/counts/`` (or ``--out``), mode 0600 in a 0700 directory:

- ``counts-<start>_<end>.jsonl``: one boat-day per line with its match (vessel id, owner id, basis or reason);
- ``summary-<start>_<end>.json``: the per-day fetch status and the counts-only match summary;
- ``boat-pages.json``: boat-page lengths by boat page, reused for ``BOAT_PAGE_MAX_AGE_DAYS`` so a boat
  page is read about twice a year (every match needs a length check, see ``match``).

Every page fetched (count pages and boat pages) is checked against the publisher's robots.txt first.
Standard output is the counts-only summary: no boat names, vessel ids or per-boat dates. Exit status is
1 when every day failed or robots.txt refuses the page, else 0 (failed days are listed in the summary).
"""
from __future__ import annotations

import argparse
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
from . import counts, match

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


def run_counts(args: argparse.Namespace, get: Callable[[str], http.Response],
               region_port: Callable[[str | None], str | None] | None = None,
               today: date | None = None) -> dict[str, Any]:
    dates = counts.days(args.start, args.end)
    can_fetch = robots_policy(get)
    if not can_fetch(counts.day_url(dates[0])):
        return {"status": "refused", "reason": "robots.txt disallows the count pages"}
    registry = match.load_registry(json.loads(Path(args.registry).read_text(encoding="utf-8")))
    region_port = region_port or region_port_lookup(args.region)
    results = counts.collect(dates, get, can_fetch)
    # Reused names are judged over every printed boat; the registry is one state's fleet.
    reused = match.reused_names(row for result in results for row in result.rows)
    rows = [row for result in results for row in result.rows if row.state in (None, args.region)]
    out_of_region = sum(len(result.rows) for result in results) - len(rows)
    out = _private_dir(Path(args.out) if args.out else fleet_var() / args.region / "grounds" / "counts")
    pairs = [(row, match.match(row, registry, region_port=region_port, reused=reused)) for row in rows]
    wanted = sorted({row.boat_slug for row, found in pairs if found.reason == "no-boat-length" and row.boat_slug})
    lengths, pages = boat_lengths(wanted, get, can_fetch, out / "boat-pages.json", today or date.today())
    pairs = match.refuse_shared([(row, match.match(row, registry, lengths.get(row.boat_slug or ""), region_port,
                                                   reused)) for row in rows])
    stem = f"{dates[0]}_{dates[-1]}"
    write_private(out / f"counts-{stem}.jsonl", "".join(
        json.dumps({**row.to_json(), "match": {**asdict(found), "matched": found.matched}}, sort_keys=True) + "\n"
        for row, found in pairs))
    days = [{"date": r.date, "status": r.status, "rows": len(r.rows), "from_cache": r.from_cache, "error": r.error}
            for r in results]
    summary = {"status": "ok" if any(r.status != "failed" for r in results) else "failed",
               "window": {"start": dates[0], "end": dates[-1], "days": len(dates)},
               "days": {s: sum(d["status"] == s for d in days) for s in ("ok", "not-published", "failed")},
               "registry_vessels": len(registry), "boat_pages": pages, "reused_names": len(reused),
               "out_of_region_boat_days": out_of_region,
               "match": match.summarize(pairs)}
    write_private(out / f"summary-{stem}.json", json.dumps({**summary, "day_detail": days}, indent=2,
                                                          sort_keys=True) + "\n")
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
    args = parser.parse_args(argv)
    base = Path(args.out).parent if args.out else fleet_var() / args.region / "grounds"
    cache = _private_dir(base / "http-cache")
    session = http.Session(extra_hosts=[counts.HOST], min_interval={counts.HOST: max(args.interval, 2.0)},
                           cache=cache)
    summary = run_counts(args, session.get)
    print(json.dumps(summary, indent=2, sort_keys=True))
    return 0 if summary.get("status") == "ok" else 1


if __name__ == "__main__":
    sys.exit(main())
