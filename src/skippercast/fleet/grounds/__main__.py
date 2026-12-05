"""``python -m skippercast.fleet.grounds counts``: collect daily per-boat counts and match them to the registry.

Writes, under ``<FLEET_VAR>/<region>/grounds/counts/`` (or ``--out``), mode 0600 in a 0700 directory:

- ``counts-<start>_<end>.jsonl``: one boat-day per line with its match (vessel id, owner id, basis or reason);
- ``summary-<start>_<end>.json``: the per-day fetch status and the counts-only match summary.

Standard output is the counts-only summary: no boat names, vessel ids or per-boat dates. Exit status is
1 when every day failed or robots.txt refuses the page, else 0 (failed days are listed in the summary).
"""
from __future__ import annotations

import argparse
from dataclasses import asdict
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


def robots_allows(get: Callable[[str], http.Response], url: str) -> bool:
    parser = RobotFileParser()
    try:
        response = get(f"https://{counts.HOST}/robots.txt")
    except http.HTTPStatusError as error:
        return 400 <= error.status < 500 and error.status not in (401, 403, 429)  # no robots.txt: allowed
    parser.parse((response.body or b"").decode("utf-8", "replace").splitlines())
    return parser.can_fetch("SkipperCast", url)


def boat_lengths(rows_and_matches, get: Callable[[str], http.Response]) -> dict[str, float]:
    """Boat-page lengths for boats whose name agreed on neither landing nor port (one fetch per boat)."""
    from ..adapters.teck_reports import parse_boat_page

    lengths: dict[str, float] = {}
    wanted = sorted({row.boat_slug for row, found in rows_and_matches
                     if found.reason == "port-and-landing-disagree" and row.boat_slug})
    for slug in wanted:
        url = BOAT_PAGE.format(slug)
        try:
            page = parse_boat_page((get(url).body or b"").decode("utf-8", "replace"), url)
        except (http.SourceError, ValueError):
            continue
        if page.length_ft is not None:
            lengths[slug] = page.length_ft
    return lengths


def region_port_lookup(region_id: str) -> Callable[[str | None], str | None]:
    """The region config's port resolver ("Town B" -> the port named "Harbor A · Town B")."""
    from ..adapters.teck_reports import match_port
    from ..config import load_region

    region = load_region(region_id)
    return lambda city: match_port(region, city)


def run_counts(args: argparse.Namespace, get: Callable[[str], http.Response],
               region_port: Callable[[str | None], str | None] | None = None) -> dict[str, Any]:
    dates = counts.days(args.start, args.end)
    if not robots_allows(get, counts.day_url(dates[0])):
        return {"status": "refused", "reason": "robots.txt disallows the count pages"}
    registry = match.load_registry(json.loads(Path(args.registry).read_text(encoding="utf-8")))
    region_port = region_port or region_port_lookup(args.region)
    results = counts.collect(dates, get)
    # The registry is one state's fleet; the page also lists out-of-state ports.
    rows = [row for result in results for row in result.rows if row.state in (None, args.region)]
    out_of_region = sum(len(result.rows) for result in results) - len(rows)
    pairs = [(row, match.match(row, registry, region_port=region_port)) for row in rows]
    lengths = boat_lengths(pairs, get) if args.boat_pages else {}
    if lengths:
        pairs = [(row, match.match(row, registry, lengths.get(row.boat_slug or ""), region_port)) for row in rows]
    pairs = match.refuse_shared(pairs)
    out = _private_dir(Path(args.out) if args.out else fleet_var() / args.region / "grounds" / "counts")
    stem = f"{dates[0]}_{dates[-1]}"
    write_private(out / f"counts-{stem}.jsonl", "".join(
        json.dumps({**row.to_json(), "match": {**asdict(found), "matched": found.matched}}, sort_keys=True) + "\n"
        for row, found in pairs))
    days = [{"date": r.date, "status": r.status, "rows": len(r.rows), "from_cache": r.from_cache, "error": r.error}
            for r in results]
    summary = {"status": "ok" if any(r.status != "failed" for r in results) else "failed",
               "window": {"start": dates[0], "end": dates[-1], "days": len(dates)},
               "days": {s: sum(d["status"] == s for d in days) for s in ("ok", "not-published", "failed")},
               "registry_vessels": len(registry), "boat_pages_used": len(lengths),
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
    c.add_argument("--boat-pages", action="store_true",
                   help="read boat pages for length checks of names that agree on neither landing nor port")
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
