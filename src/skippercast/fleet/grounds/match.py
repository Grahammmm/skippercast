"""Match daily-count boat-days to known registry vessels (private).

Spec 007 FR-002 matches on name + length + call sign. A boat-day matches a registry vessel only when:

- name: the printed boat name (or the name without the site's disambiguator, e.g. "Sea Example (SH)" ->
  "Sea Example") equals the normalised name or an alias of exactly one registry vessel;
- the name is not reused: a name carried by more than one registry vessel, printed by more than one
  boat page in this run or in any earlier collected window (``reused_names``), or heard with more than
  one call sign (``call_sign_evidence``) stays unmatched (``reused-name``) rather than being split by
  landing or port;
- length: the boat page's length agrees with the registry length within ``LENGTH_TOLERANCE_FT``. A
  missing length on either side is never read as agreement (``no-registry-length`` / ``no-boat-length``)
  and a disagreeing length refuses the match;
- call sign: count and boat pages print no call sign, so the reported boat's call sign comes from the
  official register of inspected passenger vessels (``register``: USCG PSIX, the whole country). A trip
  with more than ``MAX_UNINSPECTED_PASSENGERS`` anglers can only be made by an inspected vessel, so the
  reported boat is one of the vessels the register lists under the printed name. When exactly one of
  them is the reported boat's size (``same_size``), the reported boat is that vessel and its listed call
  sign is the reported boat's own; it must equal the registry vessel's call sign. Everything else stays
  unmatched: six or fewer (or unknown) anglers (``six-or-fewer-anglers``: an uninspected boat may be
  missing from the register), a name not looked up (``no-register-lookup``), no listed vessel of that
  size (``not-in-register``), two or more (``reused-name``), a listed vessel without a call sign
  (``no-official-call-sign``), a registry vessel without one (``no-registry-call-sign``) and a different
  call sign (``call-sign-disagrees``). AIS static messages (``call_sign_evidence``: name and call sign a
  transmitter broadcasts together) only refuse: a name heard with two call signs is reused, and one
  heard with another call sign disagrees. Hearing the registry call sign never connects it to the
  reported boat.

Landing or port agreement is recorded as ``basis`` (landing | port | elsewhere: boats move between
harbours by season) but never replaces these checks. Two different printed boats that land on one
vessel on the same day are both refused (``refuse_shared``).
"""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
import re
from typing import Any, Callable, Iterable, Mapping

from ..normalize import name_norm, slugify
from .counts import BoatDay
from .register import MAX_UNINSPECTED_PASSENGERS, Official

__all__ = ["LENGTH_TOLERANCE_FT", "Match", "Vessel", "call_sign", "call_sign_evidence", "candidates",
           "load_registry", "match", "name_keys", "port_id", "refuse_shared", "reused_names", "same_size",
           "summarize"]

LENGTH_TOLERANCE_FT = 3.0
# A documented (registered) length is measured differently from the overall length a boat page prints and
# is shorter; a listed vessel is the boat page's size when a documented length lies in this share of it
# (up to LENGTH_TOLERANCE_FT longer). Wide on purpose: it decides which listed namesakes could be the boat.
REGISTERED_SHARE_MIN = 0.75


@dataclass(frozen=True)
class Vessel:
    id: str
    name_norm: str
    aliases: frozenset[str]
    port_id: str | None
    landing_id: str | None
    operator_id: str | None
    length_ft: float | None
    call_sign: str | None      # normalised (upper case, letters and digits only)
    mmsi: bool


@dataclass(frozen=True)
class Match:
    vessel_id: str | None
    operator_id: str | None
    basis: str | None          # landing | port | elsewhere (where the boat reported from; length always agrees)
    reason: str | None         # why unmatched: no-registry-name | reused-name | no-registry-length |
    #                            no-boat-length | length-disagrees | no-registry-call-sign |
    #                            six-or-fewer-anglers | no-register-lookup | not-in-register |
    #                            no-official-call-sign | call-sign-disagrees | shared-vessel
    length_agrees: bool | None  # None: no boat-page length or no registry length to compare
    call_sign_agrees: bool | None = None  # None: not compared (no call sign on one side)

    @property
    def matched(self) -> bool:
        return self.vessel_id is not None


def call_sign(value: Any) -> str | None:
    """A call sign normalised for comparison ("wxy 1234" -> "WXY1234"); blank is None."""
    text = "".join(ch for ch in str(value or "").upper() if ch.isalnum())
    return text or None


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
                              call_sign=call_sign(row.get("call_sign")), mmsi=bool(row.get("mmsi"))))
    return vessels


def call_sign_evidence(records: Iterable[tuple[str | None, str | None]]) -> dict[str, frozenset[str]]:
    """Normalised name -> every call sign heard with that name, from ``(name, call sign)`` records such as
    AIS static messages. Records missing either field say nothing and are skipped."""
    found: dict[str, set[str]] = {}
    for name, sign in records:
        key, sign = name_norm(name or ""), call_sign(sign)
        if key and sign:
            found.setdefault(key, set()).add(sign)
    return {key: frozenset(signs) for key, signs in found.items()}


def same_size(official: Official, boat_length_ft: float) -> bool:
    """Whether a listed vessel could be a boat whose page prints ``boat_length_ft``: a documented length in
    ``[REGISTERED_SHARE_MIN x page length, page length + LENGTH_TOLERANCE_FT]``, or no documented length at
    all (it cannot be ruled out)."""
    low, high = REGISTERED_SHARE_MIN * boat_length_ft, boat_length_ft + LENGTH_TOLERANCE_FT
    return not official.lengths or any(low <= length <= high for length in official.lengths)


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


def reused_names(rows: Iterable[Any]) -> frozenset[str]:
    """Names printed by more than one boat page (any state, any collected day): the publisher itself
    tells those boats apart. ``rows`` are boat-days or their JSON lines from earlier windows."""
    pages: dict[str, set[str]] = {}
    for row in rows:
        get = row.get if isinstance(row, Mapping) else lambda key: getattr(row, key)
        pages.setdefault(name_norm(get("boat_name") or ""), set()).add(str(get("boat_slug") or get("boat") or ""))
    return frozenset(name for name, slugs in pages.items() if name and len(slugs) > 1)


def candidates(row: BoatDay, registry: Iterable[Vessel]) -> list[Vessel]:
    keys = name_keys(row)
    return [v for v in registry if v.name_norm in keys or keys & v.aliases]


def match(row: BoatDay, registry: Iterable[Vessel], boat_length_ft: float | None = None,
          region_port: Callable[[str | None], str | None] | None = None,
          reused: frozenset[str] = frozenset(), evidence: Mapping[str, frozenset[str]] | None = None,
          register: Mapping[str, tuple[Official, ...]] | None = None) -> Match:
    found = candidates(row, registry)
    if not found:
        return Match(None, None, None, "no-registry-name", None)
    keys = name_keys(row)
    heard = frozenset().union(*((evidence or {}).get(key, frozenset()) for key in keys))
    if len(found) > 1 or name_norm(row.boat_name) in reused or len(heard) > 1:
        return Match(None, None, None, "reused-name", None)
    vessel = found[0]
    agrees = _length_agrees(vessel, boat_length_ft)
    if agrees is None or boat_length_ft is None:
        reason = "no-registry-length" if vessel.length_ft is None else "no-boat-length"
        return Match(None, None, None, reason, None)
    if not agrees:
        return Match(None, None, None, "length-disagrees", False)
    if vessel.call_sign is None:
        return Match(None, None, None, "no-registry-call-sign", True)
    if heard and heard != {vessel.call_sign}:
        return Match(None, None, None, "call-sign-disagrees", True, False)
    # Only an inspected vessel may carry more than six passengers, and every inspected vessel is in the register.
    if row.anglers is None or row.anglers <= MAX_UNINSPECTED_PASSENGERS:
        return Match(None, None, None, "six-or-fewer-anglers", True)
    if not any(key in (register or {}) for key in keys):
        return Match(None, None, None, "no-register-lookup", True)
    listed = {o.id: o for key in keys for o in (register or {}).get(key, ())}
    sized = [o for o in listed.values() if same_size(o, boat_length_ft)]
    if not sized:
        return Match(None, None, None, "not-in-register", True)
    if len(sized) > 1:
        return Match(None, None, None, "reused-name", True)
    official = sized[0].call_sign
    if official is None:
        return Match(None, None, None, "no-official-call-sign", True)
    if official != vessel.call_sign:
        return Match(None, None, None, "call-sign-disagrees", True, False)
    landing, port = _landing(row.landing_slug), port_id(row.city, region_port)
    basis = ("landing" if landing and _landing(vessel.landing_id) == landing
             else "port" if port and vessel.port_id == port else "elsewhere")
    return Match(vessel.id, vessel.operator_id, basis, None, True, True)


def refuse_shared(pairs: list[tuple[BoatDay, Match]]) -> list[tuple[BoatDay, Match]]:
    """Two different printed boats matched to one vessel on the same day cannot both be it (e.g. a
    registry "former name" that is in fact a second boat): every such boat-day becomes unmatched
    with ``shared-vessel``. One boat's two trips on a day (same boat page) are not a conflict."""
    boats: dict[tuple[str, str], set[str]] = {}
    for row, found in pairs:
        if found.vessel_id:
            boats.setdefault((row.date, found.vessel_id), set()).add(row.boat_slug or row.boat)
    return [(row, Match(None, None, None, "shared-vessel", found.length_agrees, found.call_sign_agrees)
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
                g["call_sign"] += found.call_sign_agrees is True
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
                    "matched_call_sign_confirmed": g["call_sign"], "matched_length_confirmed": g["length_checked"],
                    "distinct_boats": len(g["_boats"]), "distinct_vessels": len(g["_vessels"]),
                    "distinct_owners": len(g["_owners"])}
    return out
