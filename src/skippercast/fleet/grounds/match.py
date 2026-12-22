"""Match daily-count boat-days to registry vessels at one labelled confidence, ``likely`` (private).

Count and boat pages print no call sign or official number, and a boat's advertised name need not be its
documented one, so no free source proves which vessel a printed boat is (spec 007 FR-002). A match here is
therefore ``CONFIDENCE`` ("likely"), never confirmed: it may support a count of different boats and owners
in an aggregate, and must never be shown as a statement about a named boat. A boat-day matches only when:

- name: the printed boat name (or the name without the site's disambiguator, e.g. "Sea Example (SH)" ->
  "Sea Example") equals the normalised name or an alias of a registry vessel;
- home: that vessel's registry landing or port is the one the page prints (``basis``: landing | port).
  A boat reported from anywhere else stays unmatched (``not-at-home-port``), even when it could be a
  visiting registry vessel;
- exactly one: names repeat across ports, so the name must be left with one vessel at that place. Two
  registry vessels there, a namesake whose home the registry does not know, or two boat pages printing the
  name there on any collected day (``reused_names``) leave the boat-day unmatched (``reused-name``);
- length: the boat page's length agrees with the registry length within ``LENGTH_TOLERANCE_FT``. A
  missing length on either side is never read as agreement (``no-registry-length`` / ``no-boat-length``)
  and a disagreeing length refuses the match.

Across every row matched together, one boat page is one boat: a page whose rows match two vessels (one name,
two ports, a namesake in each) is refused in every window, and two pages that land on one vessel on the same
day are both refused (``refuse_shared``). So the matched vessels never outnumber the boat pages behind them.
Registry operators whose names differ only by company or trade words are one owner (``load_registry``).
"""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
import re
from typing import Any, Callable, Iterable, Mapping

from ..normalize import name_norm, slugify
from .counts import BoatDay

__all__ = ["CONFIDENCE", "LENGTH_TOLERANCE_FT", "Match", "Vessel", "candidates", "load_registry", "match",
           "name_keys", "port_id", "refuse_shared", "reused_names", "summarize"]

CONFIDENCE = "likely"      # the only level: nothing here confirms a boat's identity
LENGTH_TOLERANCE_FT = 3.0
# Words that do not tell two owners apart ("Example Sportfishing" and "Example Charters, Inc." count as one).
OWNER_WORDS = frozenset("the and co company corp corporation inc incorporated llc ltd boat boats charter charters "
                        "fishing fleet sport sportfishing".split())


@dataclass(frozen=True)
class Vessel:
    id: str
    name_norm: str
    aliases: frozenset[str]
    port_id: str | None
    landing_id: str | None
    operator_id: str | None
    length_ft: float | None
    mmsi: bool


@dataclass(frozen=True)
class Match:
    vessel_id: str | None
    operator_id: str | None
    basis: str | None          # landing | port (what the page and the registry agree on; length always agrees)
    reason: str | None         # why unmatched: no-registry-name | not-at-home-port | reused-name |
    #                            no-registry-length | no-boat-length | length-disagrees | shared-page | shared-vessel
    length_agrees: bool | None  # None: no boat-page length or no registry length to compare

    @property
    def matched(self) -> bool:
        return self.vessel_id is not None

    @property
    def confidence(self) -> str | None:
        return CONFIDENCE if self.matched else None


def _owner_ids(operators: Iterable[Mapping[str, Any]]) -> dict[str, str]:
    """One id per owner: the registry gives each spelling of an operator's name its own id, which would let one
    owner count twice. Joining two real owners by mistake only hides more, so the comparison is loose."""
    first: dict[str, str] = {}
    owners = {}
    for ident, name in sorted((row["id"], row.get("name") or "") for row in operators):
        words = re.findall(r"[a-z0-9]+", re.sub(r"['.\u2019]", "", name.lower()))
        key = "".join(word for word in words if word not in OWNER_WORDS)
        owners[ident] = first.setdefault(key, ident) if key else ident
    return owners


def load_registry(doc: Mapping[str, Any]) -> list[Vessel]:
    """Vessels from a registry ingest snapshot (``{"snapshot": {"vessels": [...]}}``) or ``{"vessels": [...]}``,
    with one ``operator_id`` per owner when the document lists its ``operators`` (``_owner_ids``)."""
    body = doc.get("snapshot", doc)
    rows = body.get("vessels") if isinstance(body, Mapping) else None
    if not isinstance(rows, list):
        raise ValueError("registry document has no vessels list")
    owners = _owner_ids(body.get("operators") or ())
    vessels = []
    for row in rows:
        if row.get("status", "active") != "active" or row.get("removal_requested"):
            continue
        aliases = frozenset(filter(None, (a.get("alias_norm") or name_norm(a.get("alias") or "")
                                          for a in row.get("aliases") or [])))
        length = row.get("length_ft")
        vessels.append(Vessel(id=row["id"], name_norm=row.get("name_norm") or name_norm(row.get("name") or ""),
                              aliases=aliases, port_id=row.get("port_id"), landing_id=row.get("landing_id"),
                              operator_id=owners.get(row.get("operator_id"), row.get("operator_id")),
                              length_ft=float(length) if isinstance(length, (int, float)) else None,
                              mmsi=bool(row.get("mmsi"))))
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


def name_keys(row: BoatDay) -> frozenset[str]:
    """The normalised names a boat-day is known by: as printed and without the site's disambiguator."""
    return frozenset({name_norm(row.boat), name_norm(row.boat_name)} - {""})


def _name_places(row: BoatDay, region_port: Callable[[str | None], str | None] | None) -> set[tuple[str, str]]:
    """The printed name at its port and at its landing (a row may lack either)."""
    name = name_norm(row.boat_name)
    return {(name, place) for place in (port_id(row.city, region_port), _landing(row.landing_slug)) if name and place}


def reused_names(rows: Iterable[BoatDay], region_port: Callable[[str | None], str | None] | None = None,
                 ) -> frozenset[tuple[str, str]]:
    """``(name, port or landing)`` printed by more than one boat page: two boats of one name at one place."""
    pages: dict[tuple[str, str], set[str]] = {}
    for row in rows:
        for key in _name_places(row, region_port):
            pages.setdefault(key, set()).add(row.boat_slug or row.boat)
    return frozenset(key for key, slugs in pages.items() if len(slugs) > 1)


def candidates(row: BoatDay, registry: Iterable[Vessel]) -> list[Vessel]:
    keys = name_keys(row)
    return [v for v in registry if v.name_norm in keys or keys & v.aliases]


def match(row: BoatDay, registry: Iterable[Vessel], boat_length_ft: float | None = None,
          region_port: Callable[[str | None], str | None] | None = None,
          reused: frozenset[tuple[str, str]] = frozenset()) -> Match:
    found = candidates(row, registry)
    if not found:
        return Match(None, None, None, "no-registry-name", None)
    landing, port = _landing(row.landing_slug), port_id(row.city, region_port)
    bases = {v.id: "landing" if landing and _landing(v.landing_id) == landing
             else "port" if port and v.port_id == port else None for v in found}
    home = [v for v in found if bases[v.id]]
    if not home:
        return Match(None, None, None, "not-at-home-port", None)
    homeless = any(v.port_id is None and v.landing_id is None for v in found)
    if len(home) > 1 or homeless or _name_places(row, region_port) & reused:
        return Match(None, None, None, "reused-name", None)
    vessel = home[0]
    agrees = _length_agrees(vessel, boat_length_ft)
    if agrees is None:
        reason = "no-registry-length" if vessel.length_ft is None else "no-boat-length"
        return Match(None, None, None, reason, None)
    if not agrees:
        return Match(None, None, None, "length-disagrees", False)
    return Match(vessel.id, vessel.operator_id, bases[vessel.id], None, True)


def refuse_shared(pairs: list[tuple[BoatDay, Match]]) -> list[tuple[BoatDay, Match]]:
    """Refuse matches that cannot all be true; pass every row that will be counted together.

    - One boat page matched to two vessels, on any dates (``shared-page``): the page is one boat, and which
      vessel it is cannot be told, so none of its rows match.
    - Two boat pages matched to one vessel on the same day (``shared-vessel``), e.g. a registry "former name"
      that is in fact a second boat. One boat's two trips on a day (same boat page) are not a conflict."""
    boats: dict[tuple[str, str], set[str]] = {}
    vessels: dict[str, set[str]] = {}
    for row, found in pairs:
        if found.vessel_id:
            boats.setdefault((row.date, found.vessel_id), set()).add(row.boat_slug or row.boat)
            vessels.setdefault(row.boat_slug or row.boat, set()).add(found.vessel_id)

    def conflict(row: BoatDay, found: Match) -> str | None:
        if not found.vessel_id:
            return None
        if len(vessels[row.boat_slug or row.boat]) > 1:
            return "shared-page"
        return "shared-vessel" if len(boats[(row.date, found.vessel_id)]) > 1 else None

    reasons = [conflict(row, found) for row, found in pairs]
    return [(row, Match(None, None, None, reason, found.length_agrees) if reason else found)
            for (row, found), reason in zip(pairs, reasons, strict=True)]


def summarize(pairs: Iterable[tuple[BoatDay, Match]]) -> dict[str, Any]:
    """Counts only (no names or ids): boat-days, matched share, bases, reasons, distinct boats and owners."""
    groups: dict[str, dict[str, Any]] = {}
    for row, found in pairs:
        for key in ("all", row.region):
            g = groups.setdefault(key, {"boat_days": 0, "matched": 0, "basis": Counter(), "unmatched": Counter(),
                                        "length_checked": 0, "_boats": set(), "_vessels": set(),
                                        "_owners": set()})
            g["boat_days"] += 1
            g["_boats"].add((row.boat, row.landing_slug))
            if found.matched:
                g["matched"] += 1
                g["basis"][found.basis] += 1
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
                    "matched_length_agrees": g["length_checked"],
                    "distinct_boats": len(g["_boats"]), "distinct_vessels": len(g["_vessels"]),
                    "distinct_owners": len(g["_owners"])}
    return out
