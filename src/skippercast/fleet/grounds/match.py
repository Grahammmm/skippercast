"""Match daily-count boat-days to known registry vessels (private).

A boat-day matches a registry vessel when the printed boat name (or the name without the site's
disambiguator, e.g. "Sea Example (SH)" -> "Sea Example") equals the vessel's normalised name or one of its
aliases, and exactly one such vessel also agrees on the report's landing, else on its port. A name
that agrees on neither (boats move between harbours by season, and names repeat across ports) only
matches when the boat page's length agrees with the registry length; without that it is listed as
unmatched with its reason, never guessed. A known length that disagrees always refuses the match, and
two different printed boats that land on one vessel on the same day are both refused (``refuse_shared``).

Call sign and MMSI are not printed on count pages; ``call_sign`` on a match says whether the
matched vessel carries an official call sign in the registry (FCC/USCG records), so reports can
state how much of the matched catch is backed by an official identity as well as by name.
"""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
import re
from typing import Any, Callable, Iterable, Mapping

from ..normalize import name_norm, slugify
from .counts import BoatDay

__all__ = ["LENGTH_TOLERANCE_FT", "Match", "Vessel", "load_registry", "match", "port_id", "refuse_shared",
           "summarize"]

LENGTH_TOLERANCE_FT = 3.0


@dataclass(frozen=True)
class Vessel:
    id: str
    name_norm: str
    aliases: frozenset[str]
    port_id: str | None
    landing_id: str | None
    operator_id: str | None
    length_ft: float | None
    call_sign: bool
    mmsi: bool


@dataclass(frozen=True)
class Match:
    vessel_id: str | None
    operator_id: str | None
    basis: str | None          # landing | port | length (how the name was confirmed)
    reason: str | None         # why unmatched: no-registry-name | ambiguous | port-and-landing-disagree |
    #                            length-disagrees | shared-vessel
    length_agrees: bool | None  # None: no boat-page length or no registry length to compare
    call_sign: bool = False

    @property
    def matched(self) -> bool:
        return self.vessel_id is not None


def load_registry(doc: Mapping[str, Any]) -> list[Vessel]:
    """Vessels from a registry ingest snapshot (``{"snapshot": {"vessels": [...]}}``) or ``{"vessels": [...]}``."""
    body = doc.get("snapshot", doc)
    rows = body.get("vessels") if isinstance(body, Mapping) else None
    if not isinstance(rows, list):
        raise ValueError("registry document has no vessels list")
    vessels = []
    for row in rows:
        if row.get("status", "active") != "active" or row.get("removal_requested"):
            continue
        aliases = frozenset(filter(None, (a.get("alias_norm") or name_norm(a.get("alias") or "")
                                          for a in row.get("aliases") or [])))
        length = row.get("length_ft")
        vessels.append(Vessel(id=row["id"], name_norm=row.get("name_norm") or name_norm(row.get("name") or ""),
                              aliases=aliases, port_id=row.get("port_id"), landing_id=row.get("landing_id"),
                              operator_id=row.get("operator_id"),
                              length_ft=float(length) if isinstance(length, (int, float)) else None,
                              call_sign=bool(row.get("call_sign")), mmsi=bool(row.get("mmsi"))))
    return vessels


def port_id(city: str | None, region_port: Callable[[str | None], str | None] | None = None) -> str | None:
    """The registry port id of a publisher city: the region's port whose name has that place
    (``region_port``, from the region config), else the city's slug."""
    if not city:
        return None
    return (region_port(city) if region_port else None) or slugify(city)


def _length_agrees(vessel: Vessel, length: float | None) -> bool | None:
    if length is None or vessel.length_ft is None:
        return None
    return abs(vessel.length_ft - length) <= LENGTH_TOLERANCE_FT


def _landing(slug: str | None) -> str | None:
    """Landing slug without a company suffix ("example-sportfishing-llc" = "example-sportfishing")."""
    return re.sub(r"-(llc|inc|corp)$", "", slug) if slug else None


def match(row: BoatDay, registry: Iterable[Vessel], boat_length_ft: float | None = None,
          region_port: Callable[[str | None], str | None] | None = None) -> Match:
    keys = {name_norm(row.boat), name_norm(row.boat_name)} - {""}
    candidates = [v for v in registry if v.name_norm in keys or keys & v.aliases]
    if not candidates:
        return Match(None, None, None, "no-registry-name", None)
    port, landing = port_id(row.city, region_port), _landing(row.landing_slug)
    pools = (("landing", [v for v in candidates if landing and _landing(v.landing_id) == landing]),
             ("port", [v for v in candidates if port and v.port_id == port]))
    for basis, pool in pools:
        if len(pool) > 1:
            return Match(None, None, None, "ambiguous", None)
        if len(pool) == 1:
            return _confirm(pool[0], basis, boat_length_ft)
    if len(candidates) > 1:
        return Match(None, None, None, "ambiguous", None)
    vessel = candidates[0]
    if _length_agrees(vessel, boat_length_ft):
        return _confirm(vessel, "length", boat_length_ft)
    return Match(None, None, None, "port-and-landing-disagree", _length_agrees(vessel, boat_length_ft))


def _confirm(vessel: Vessel, basis: str, length: float | None) -> Match:
    agrees = _length_agrees(vessel, length)
    if agrees is False:
        return Match(None, None, None, "length-disagrees", False)
    return Match(vessel.id, vessel.operator_id, basis, None, agrees, vessel.call_sign)


def refuse_shared(pairs: list[tuple[BoatDay, Match]]) -> list[tuple[BoatDay, Match]]:
    """Two different printed boats matched to one vessel on the same day cannot both be it (e.g. a
    registry "former name" that is in fact a second boat): every such boat-day becomes unmatched
    with ``shared-vessel``. One boat's two trips on a day (same boat page) are not a conflict."""
    boats: dict[tuple[str, str], set[str]] = {}
    for row, found in pairs:
        if found.vessel_id:
            boats.setdefault((row.date, found.vessel_id), set()).add(row.boat_slug or row.boat)
    return [(row, Match(None, None, None, "shared-vessel", found.length_agrees)
             if found.vessel_id and len(boats[(row.date, found.vessel_id)]) > 1 else found)
            for row, found in pairs]


def summarize(pairs: Iterable[tuple[BoatDay, Match]]) -> dict[str, Any]:
    """Counts only (no names or ids): boat-days, matched share, bases, reasons, distinct boats and owners."""
    groups: dict[str, dict[str, Any]] = {}
    for row, found in pairs:
        for key in ("all", row.region):
            g = groups.setdefault(key, {"boat_days": 0, "matched": 0, "basis": Counter(), "unmatched": Counter(),
                                        "call_sign": 0, "length_checked": 0, "_boats": set(), "_vessels": set(),
                                        "_owners": set()})
            g["boat_days"] += 1
            g["_boats"].add((row.boat, row.landing_slug))
            if found.matched:
                g["matched"] += 1
                g["basis"][found.basis] += 1
                g["call_sign"] += found.call_sign
                g["length_checked"] += found.length_agrees is True
                g["_vessels"].add(found.vessel_id)
                if found.operator_id:
                    g["_owners"].add(found.operator_id)
            else:
                g["unmatched"][found.reason] += 1
    out = {}
    for key, g in groups.items():
        out[key] = {"boat_days": g["boat_days"], "matched": g["matched"],
                    "matched_share": round(g["matched"] / g["boat_days"], 4) if g["boat_days"] else None,
                    "basis": dict(sorted(g["basis"].items())), "unmatched": dict(sorted(g["unmatched"].items())),
                    "matched_with_call_sign": g["call_sign"], "matched_length_confirmed": g["length_checked"],
                    "distinct_boats": len(g["_boats"]), "distinct_vessels": len(g["_vessels"]),
                    "distinct_owners": len(g["_owners"])}
    return out
