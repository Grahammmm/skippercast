"""MMSI matching and the AIS watch list (design.md section 11, CF-46).

The processor (``process.py``) calls two hooks each scheduled run:

``refresh_watch(ctx)``
    reads the watched MMSIs from ``GET /api/fleet/jobs/watch`` and writes the
    listener's ``watch.json`` (``watch.write_watch``, atomic). ``match`` calls it
    again after pushing its updates, so one run leaves the file current.

``match(ctx)``
    scans what the raw store gained since the last run into the processor state,
    matches MMSIs to registry vessels in three stages, pushes the result with
    ``POST /api/fleet/jobs/watch`` and returns the watched MMSIs as targets.

**Stages** (``decide``, pure):

1. *Registry.* A vessel's own ``mmsi`` (FCC ULS, PSIX, an admin decision) with an
   AIS name (the vessel's name or an alias) or call sign that agrees, heard inside the vessel's own home
   port on at least one day of the last 30 -> ``watched`` at 0.9 (``fcc-uls``); agreeing but never heard
   in that port (or no home port) -> ``candidate`` at 0.5, no review; an admin-set MMSI (``mmsi`` pinned, as a ``set-mmsi``
   decision or an admin edit leaves it) -> ``watched`` at 1.0 (``admin``) whatever AIS says. Statics that
   agree on neither -> ``candidate`` at 0.5 and an ``mmsi`` review. An MMSI never
   heard on AIS gets no row, and one with no statics left keeps its stored row; one held by two vessels is left to the resolver.
2. *Broadcast name.* An MMSI that is no vessel's registry MMSI, broadcasting a
   vessel's name or alias (``ais-static-name``, 0.7) or its call sign (``call-sign``,
   0.8), with a ship type of 30, 37, 60 or 69 (another known type is no match) ->
   ``candidate``. An unknown type or length costs 0.1 and blocks promotion; a
   length more than 20% off the registry's is a contradiction (0.4). A name that
   matches one vessel and a call sign that matches a different one (no vessel in
   both) is the several-vessels case: no vessel, no promotion, until an admin
   pins one or withdraws a hit.
3. *Home port.* A stage-2 candidate seen inside its vessel's own port geofence on
   at least 3 distinct region-local days of the last 30 -> ``watched`` at
   ``thresholds.match.mmsi_auto`` or more (``geofence-presence``); once watched it
   stays watched while the name still matches. Only with a known ship type of
   30/37/60/69 *and* a known length within 20% (design § 11): never when either is
   unknown or the length contradicts, when the vessel already has a registry MMSI
   (the registry is never overridden), when two vessels match, or when the
   vessel has no home port.
4. *Schedule* (``schedule.py``). A stage-2 candidate whose at-sea days coincide
   with landing reports naming its vessel at the vessel's home port on at least
   ``thresholds.match.schedule.min_days`` days spanning ``min_span_days`` (5 over
   14 in CA), seen in that home port at least once, leading every other vessel
   of the port by ``min_lead`` (3) matched days and with at most
   ``max_contradictions`` (1) report days spent in port -> ``watched`` at
   ``mmsi_auto`` or more (``schedule-correlation``); it stays watched while the
   name matches, no rival or contradiction appears and a matched day falls in
   the last ``lapse_days`` (30). The schedule is evidence of its own, so an unknown ship type or
   length does not block it; a contradicting length, a registry MMSI, two vessels
   of one name and a missing home port do. A rival -> an ``mmsi`` review
   (``schedule-rival``); too many report days spent in port -> ``schedule-contradicted``; never watched.

**The watched gate** (design § 11, #468 D18): a ``watched`` row needs a method in
``STRONG_METHODS`` (``fcc-uls``, ``geofence-presence``, ``admin``,
``schedule-correlation``) and confidence of at least 0.85; ``call-sign`` and
``ais-static-name`` are candidate-only. ``decide`` refuses to build a row that
fails it, the Worker refuses to store one (``server/fleet/watch.ts``), and
``python -m skippercast.fleet.ais watch-check`` checks the stored rows.

A candidate that cannot promote (any blocker above) once it has been seen in the
vessel's home port, one seen there that has not promoted after 7 days, one of a
vessel without a home port after 7 days, and every stage-1 disagreement become
an ``mmsi`` review: ``fingerprint`` ``<vessel_id>|<mmsi>``,
subject the vessel, ``candidate_json`` the AIS evidence, ``proposal_json``
``{vessel_id, mmsi}``. A decided ``reject-mmsi`` marks that pair ``rejected`` for
good; ``set-mmsi`` makes it the vessel's admin MMSI (stage 1).

**Never overriding the registry.** Matching writes watch rows, ``ais.*`` facts and
``mmsi`` reviews only: never a vessel column, never a ``mmsi`` or ``call_sign``
fact. Statics that disagree with a matched vessel (a stale call sign, another
name, an odd length) are recorded as ``method=ais`` facts in their own fields
(``ais.call_sign``, ``ais.name``, ``ais.length_ft``; value ``{mmsi, value}``,
source ``ais-static``), which no resolver rule reads and the public profile never
shows. The processor keeps a registry vessel's attribution of its MMSI over
anything ``match`` returns, and the Worker refuses a watched row that would tie
an MMSI to any vessel but the one holding it in the registry.

**State** (in the processor's ``state.sqlite``): the latest non-empty value of
each static field per MMSI, first and last seen times, position counts per MMSI
and day (a report two live feeds both heard counts once), the days each MMSI was inside each port geofence, and the days it sent a
position outside every port geofence (at sea). Each run scans
the store from the last scan to ``now - 10 min``; the first run looks back over
the discovery retention. Statics the state lacks for an MMSI the Worker has a
row for are re-read from the store's whole static retention (never rebuilt from
the row, which has no type or length); with none left, the stored row stands.
"""
from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections import Counter
from dataclasses import dataclass, replace
from datetime import date, datetime, time, timedelta, timezone
import logging
import math
from typing import Any, Iterable, Mapping
from zoneinfo import ZoneInfo

from ..config import WATCHED_MIN_CONFIDENCE
from ..normalize import name_norm
from ..do_not_collect import screen
from ..ops import validate_ops
from ...util import units
from .events import iso_utc
from .process import DAY, HOUR, SETTLE_MS, SOURCE_RIGHTS, STORES, VesselRef, WorkerError
from .schedule import SCHEDULE, correlate, load_report_days, rules as schedule_rules
from .watch import write_watch

__all__ = ["SHIP_TYPES", "PRESENCE_DAYS", "STRONG_METHODS", "Static", "Seen", "Decision", "decide", "gate_problem",
           "match", "refresh_watch", "historical_targets", "read_snapshot", "read_watch_rows", "scan", "MatchState"]

SHIP_TYPES = frozenset({30, 37, 60, 69})   # fishing, pleasure craft, passenger, passenger (no additional information)
LENGTH_TOLERANCE = 0.2
PRESENCE_DAYS = 3
WINDOW_DAYS = 30
REVIEW_AFTER_DAYS = 7
SCAN_SLICE_MS = 6 * HOUR
MAX_REVIEWS_PER_MMSI = 5
ROWS_PER_POST = 500
OPS_PER_POST = 400
FT_PER_M = round(units.FT_PER_M, 5)  # 3.28084: RF0708-1 keeps this precision (1/0.3048 flips a 20 % length verdict)
FACT_SOURCE = "ais-static"
SOURCE_URLS = {"aisstream": "https://aisstream.io/", "marinecadastre": "https://hub.marinecadastre.gov/",
               "datalastic": "https://datalastic.com/", "open-waters": "https://openwaters.io/ais/",
               "local-nmea": "https://github.com/Grahammmm/skippercast/blob/main/src/skippercast/fleet/ais/sources/local_nmea.py"}
CONFIDENCE = {"admin": 1.0, "registry": 0.9, "registry-disagrees": 0.5, "call-sign": 0.8, "ais-static-name": 0.7,
              "unknown": 0.1, "contradicted": 0.4, SCHEDULE: 0.85}
# The only methods that may tie an MMSI to a vessel as `watched` (server/fleet/watch.ts STRONG_METHODS).
STRONG_METHODS = frozenset({"fcc-uls", "geofence-presence", "admin", SCHEDULE})
UNKNOWN_BLOCKERS = frozenset({"length-unknown", "type-unknown"})   # block geofence-presence, not the schedule

log = logging.getLogger("skippercast.fleet.ais.match")


# ---------------------------------------------------------------- records

@dataclass(frozen=True)
class Static:
    """The latest non-empty value of each static field heard from one MMSI."""
    mmsi: int
    ts: int
    source: str
    name: str | None = None
    call_sign: str | None = None
    ship_type: int | None = None
    length_m: float | None = None
    ais_class: str | None = None


@dataclass(frozen=True)
class Seen:
    first_ms: int
    last_ms: int
    last_source: str | None
    positions_30d: int = 0


@dataclass
class Decision:
    rows: list[dict]        # fleet_ais_watch rows (POST /api/fleet/jobs/watch ``rows``)
    facts: list[dict]       # fact.upsert operations (method ais, fields ais.*)
    reviews: list[dict]     # review.open operations (kind mmsi)
    targets: dict[int, VesselRef]


def _call(value) -> str | None:
    text = "".join(ch for ch in str(value or "").upper() if ch.isalnum())
    return text or None


def _clean_name(value) -> str | None:
    text = " ".join(str(value or "").replace("@", " ").split())
    return text or None


def _iso(ms: int) -> str:
    return iso_utc(int(ms))


# ---------------------------------------------------------------- the decision (pure)

def gate_problem(row: Mapping) -> str | None:
    """Why a watch row fails the watched gate (module docstring), or None.

    A watched row's confidence must be a real number (not a bool, no coercion) that is finite and in
    [WATCHED_MIN_CONFIDENCE, 1], as server/fleet/watch.ts requires; NaN, either infinity and values above 1 are
    refused without echoing the value (an int is compared as it is, never converted to float).
    """
    if row.get("status") != "watched":
        return None
    if row.get("match_method") not in STRONG_METHODS:
        return f"method {row.get('match_method')!r} is candidate-only"
    confidence = row.get("confidence")
    if not isinstance(confidence, (int, float)) or isinstance(confidence, bool):
        return f"confidence {confidence!r} is below {WATCHED_MIN_CONFIDENCE}"
    if (isinstance(confidence, float) and not math.isfinite(confidence)) or confidence > 1:
        return f"confidence must be a finite number between {WATCHED_MIN_CONFIDENCE} and 1"
    if confidence < WATCHED_MIN_CONFIDENCE:
        return f"confidence {confidence!r} is below {WATCHED_MIN_CONFIDENCE}"
    return None


class _Vessel:
    def __init__(self, row: Mapping[str, Any]):
        self.id = row["id"]
        self.row = row
        self.port_id = row.get("port_id")
        self.vessel_class = row.get("vessel_class")
        self.mmsi = int(row["mmsi"]) if str(row.get("mmsi") or "").isdigit() and int(row["mmsi"]) > 0 else None
        self.call_sign = _call(row.get("call_sign"))
        length = row.get("length_ft")
        self.length_ft = float(length) if isinstance(length, (int, float)) and length > 0 else None
        self.names = {n for n in [row.get("name_norm") or name_norm(row.get("name") or "")] +
                      [a.get("alias_norm") for a in row.get("aliases") or ()] if n}
        # An admin decision (set-mmsi, or an edit) pins the column; the Worker checks the same before it lets an
        # admin row replace a rejected one.
        self.admin_mmsi = self.mmsi is not None and "mmsi" in (row.get("pinned") or ())

    def names_agree(self, static: Static | None) -> bool:
        return bool(static and static.name and name_norm(static.name) in self.names)

    def call_agrees(self, static: Static | None) -> bool:
        return bool(static and static.call_sign and self.call_sign and _call(static.call_sign) == self.call_sign)

    @property
    def ref(self) -> VesselRef:
        return VesselRef(self.id, self.vessel_class, self.port_id)

    def length_check(self, static: Static) -> str:
        """``agrees``, ``unknown`` or ``contradicts`` (AIS length more than 20% off the registry's)."""
        if self.length_ft is None or static.length_m is None:
            return "unknown"
        ais_ft = static.length_m * FT_PER_M
        return "agrees" if abs(ais_ft - self.length_ft) <= LENGTH_TOLERANCE * self.length_ft else "contradicts"


def _rejected_pairs(reviews: Iterable[Mapping]) -> set[tuple[str, int]]:
    rejected = set()
    for r in reviews:
        decision = r.get("decision") or {}
        if r.get("kind") == "mmsi" and r.get("status") == "decided" and decision.get("action") == "reject-mmsi":
            vessel = decision.get("vessel_id") or r.get("subject_id")
            if vessel and str(decision.get("mmsi") or "").isdigit():
                rejected.add((vessel, int(decision["mmsi"])))
    return rejected


def decide(region, vessels: Iterable[Mapping], reviews: Iterable[Mapping], statics: Mapping[int, Static],
           seen: Mapping[int, Seen], presence: Mapping[int, Mapping[str, int]], prior: Mapping[int, Mapping],
           now_ms: int, *, at_sea: Mapping[int, Iterable[str]] | None = None,
           reports: Mapping[str, Iterable[str]] | None = None,
           in_port: Mapping[int, Iterable[str]] | None = None) -> Decision:
    """Watch rows, ``ais`` facts, ``mmsi`` reviews and targets for one run (module docstring).

    ``presence[mmsi][port_id]`` is the number of distinct region-local days in the
    last 30 the MMSI was inside that port's geofence; ``prior`` the Worker's rows by
    MMSI. Rows go out only for MMSIs heard on AIS. ``at_sea[mmsi]`` (region-local
    days at sea) and ``reports[vessel_id]`` (days a landing report named the vessel
    at its home port) feed stage 4; without both there is no schedule evidence. ``in_port[mmsi]`` are
the days it was inside a port geofence (contradictions, schedule.py).
    """
    auto = float(region.thresholds["match"]["mmsi_auto"])
    rule = schedule_rules(region)
    now = _iso(now_ms)
    lapse_day = _day(now_ms - rule.lapse_days * DAY, ZoneInfo(region.timezone))
    fleet = [_Vessel(v) for v in vessels if v.get("status") != "excluded"]
    by_id = {v.id: v for v in fleet}
    port_of = {v.id: v.port_id for v in fleet}
    owners: dict[int, list[_Vessel]] = {}
    by_name: dict[str, set[str]] = {}
    by_call: dict[str, set[str]] = {}
    for v in fleet:
        if v.mmsi is not None:
            owners.setdefault(v.mmsi, []).append(v)
        for n in v.names:
            by_name.setdefault(n, set()).add(v.id)
        if v.call_sign and v.mmsi is None:
            by_call.setdefault(v.call_sign, set()).add(v.id)
    rejected = _rejected_pairs(reviews)

    out = Decision([], [], [], {})

    def heard(mmsi: int) -> tuple[Static | None, Seen | None]:
        return statics.get(mmsi), seen.get(mmsi)

    def row(mmsi, vessel_id, method, confidence, status, static: Static | None, sight: Seen | None) -> dict:
        first = sight.first_ms if sight else static.ts
        last = sight.last_ms if sight else static.ts
        source = sight.last_source if sight and sight.last_source else (static.source if static else None)
        item = {"mmsi": str(mmsi), "vessel_id": vessel_id, "match_method": method, "confidence": round(confidence, 3),
                "status": status, "ais_name": static.name if static else None,
                "ais_call_sign": static.call_sign if static else None,
                "ais_class": static.ais_class if static else None, "first_seen_at": _iso(first),
                "last_seen_at": _iso(last), "last_seen_source": source,
                "positions_30d": sight.positions_30d if sight else 0}
        if (problem := gate_problem(item)) is not None:   # the watched gate, as the Worker applies it
            raise ValueError(f"match built a watched row that fails the gate: {problem}")
        out.rows.append(item)
        return item

    def facts(v: _Vessel, mmsi: int, static: Static, confidence: float, *, name_ok: bool, call_ok: bool) -> None:
        """Disagreeing statics as ais.* facts on the vessel (never its columns)."""
        observed = []
        if static.call_sign and v.call_sign and not call_ok:
            observed.append(("ais.call_sign", static.call_sign))
        if static.name and not name_ok:
            observed.append(("ais.name", static.name))
        if v.length_check(static) == "contradicts":
            observed.append(("ais.length_ft", round(static.length_m * FT_PER_M, 1)))
        for field_, value in observed:
            out.facts.append({"op": "fact.upsert", "vessel_id": v.id, "field": field_,
                              "value_json": {"mmsi": str(mmsi), "value": value}, "source_id": FACT_SOURCE,
                              "source_url": SOURCE_URLS.get(static.source, SOURCE_URLS["aisstream"]), "method": "ais",
                              "confidence": round(confidence, 3), "rights": SOURCE_RIGHTS.get(static.source, "internal-only"),
                              "retrieved_at": _iso(static.ts)})

    def review(v: _Vessel, mmsi: int, static: Static | None, method: str, confidence: float, reason: str,
               days: int, schedule_days: int | None = None) -> None:
        evidence = {} if schedule_days is None else {"schedule_days": schedule_days}
        out.reviews.append({
            "op": "review.open", "kind": "mmsi", "fingerprint": f"{v.id}|{mmsi}", "subject_id": v.id,
            "candidate_json": {"mmsi": str(mmsi), "ais_name": static.name if static else None,
                               "ais_call_sign": static.call_sign if static else None,
                               "ship_type": static.ship_type if static else None,
                               "length_ft": round(static.length_m * FT_PER_M, 1) if static and static.length_m else None,
                               "home_port": v.port_id, "home_port_days": days, **evidence},
            "proposal_json": {"vessel_id": v.id, "mmsi": str(mmsi), "match_method": method, "reason": reason},
            "score": round(confidence, 3), "opened_at": now})

    # ---- stage 1: the registry's own MMSIs
    for mmsi, held in sorted(owners.items()):
        static, sight = heard(mmsi)
        if len(held) > 1 or (static is None and sight is None):
            continue
        v = held[0]
        if (v.id, mmsi) in rejected and not v.admin_mmsi:
            row(mmsi, v.id, "fcc-uls", 0.0, "rejected", static, sight)
            continue
        name_ok, call_ok = v.names_agree(static), v.call_agrees(static)
        if v.admin_mmsi:
            method, confidence, status = "admin", CONFIDENCE["admin"], "watched"
        elif static is None and mmsi in prior:
            continue   # nothing to judge by (statics expired, or a lost state): the stored row stands
        elif static is None:
            method, confidence, status = "fcc-uls", CONFIDENCE["registry-disagrees"], "candidate"   # positions, no static yet
        elif (name_ok or call_ok) and v.port_id and presence.get(mmsi, {}).get(v.port_id, 0) > 0:
            method, confidence, status = "fcc-uls", CONFIDENCE["registry"], "watched"
        elif name_ok or call_ok:   # statics agree but the MMSI was never heard in the vessel's home port: not watched
            method, confidence, status = "fcc-uls", CONFIDENCE["registry-disagrees"], "candidate"
        else:
            method, confidence, status = "fcc-uls", CONFIDENCE["registry-disagrees"], "candidate"
            review(v, mmsi, static, method, confidence, "registry-statics-disagree", presence.get(mmsi, {}).get(v.port_id, 0))
        row(mmsi, v.id, method, confidence, status, static, sight)
        if static is not None:
            facts(v, mmsi, static, confidence, name_ok=name_ok, call_ok=call_ok)
        if status == "watched":
            out.targets[mmsi] = v.ref

    # ---- stages 2 and 3: broadcast names and calls of MMSIs the registry does not hold
    for mmsi in sorted(statics):
        if mmsi in owners:
            continue
        static, sight = heard(mmsi)
        if static.ship_type is not None and static.ship_type not in SHIP_TYPES:
            continue
        hits: dict[str, str] = {}
        name_ids: set[str] = set()
        call_ids: set[str] = set()
        if static.name and (norm := name_norm(static.name)):
            name_ids = {vid for vid in by_name.get(norm, ()) if (vid, mmsi) not in rejected}
            hits.update({vid: "ais-static-name" for vid in by_name.get(norm, ())})
        if static.call_sign:
            call_ids = {vid for vid in by_call.get(_call(static.call_sign), ()) if (vid, mmsi) not in rejected}
            hits.update({vid: "call-sign" for vid in by_call.get(_call(static.call_sign), ())})
        if not hits:
            continue
        open_hits = {vid: m for vid, m in hits.items() if (vid, mmsi) not in rejected}
        if not open_hits:
            row(mmsi, sorted(hits)[0], hits[sorted(hits)[0]], 0.0, "rejected", static, sight)
            continue
        days = {vid: presence.get(mmsi, {}).get(by_id[vid].port_id, 0) if by_id[vid].port_id else 0 for vid in open_hits}
        if name_ids and call_ids and not name_ids & call_ids:
            chosen = None   # the name names one boat, the call sign another (#576): never promoted
        elif len(open_hits) == 1:
            chosen = next(iter(open_hits))
        else:
            present = [vid for vid in sorted(open_hits) if days[vid] > 0]
            chosen = present[0] if len(present) == 1 else None
        if chosen is None:   # two or more vessels: no promotion; review those seen at home
            row(mmsi, None, open_hits[sorted(open_hits)[0]], CONFIDENCE["contradicted"], "candidate", static, sight)
            for vid in [v for v in sorted(open_hits) if days[v] > 0][:MAX_REVIEWS_PER_MMSI]:
                review(by_id[vid], mmsi, static, open_hits[vid], CONFIDENCE["contradicted"], "several-vessels", days[vid])
            continue
        v, method, home_days = by_id[chosen], open_hits[chosen], days[chosen]
        length = v.length_check(static)
        confidence = CONFIDENCE[method]
        if static.ship_type is None or length == "unknown":
            confidence -= CONFIDENCE["unknown"]
        blockers = []   # design § 11: promotion needs a type of 30/37/60/69 and a length within 20%, both known
        if length == "contradicts":
            confidence = CONFIDENCE["contradicted"]
            blockers.append("length-contradicts")
        elif length == "unknown":
            blockers.append("length-unknown")
        if static.ship_type is None:
            blockers.append("type-unknown")
        if v.mmsi is not None:
            blockers.append("vessel-has-registry-mmsi")
        if not v.port_id:
            blockers.append("no-home-port")
        before = prior.get(mmsi) or {}
        sticky = before.get("status") == "watched" and before.get("vessel_id") == v.id
        by_schedule = before.get("match_method") == SCHEDULE
        if not blockers and (home_days >= PRESENCE_DAYS or (sticky and not by_schedule)):
            confidence = max(auto, confidence)
            row(mmsi, v.id, "geofence-presence", confidence, "watched", static, sight)
            facts(v, mmsi, static, confidence, name_ok=v.names_agree(static), call_ok=v.call_agrees(static))
            out.targets[mmsi] = v.ref
            continue
        # Stage 4: the schedule. Unknown statics do not block it; everything else that blocks stage 3 does.
        sched = None
        if at_sea is not None and reports is not None and v.port_id:
            sched = correlate(v.id, at_sea.get(mmsi, ()), reports, port_of, rule, (in_port or {}).get(mmsi, ()))
        sched_blockers = [b for b in blockers if b not in UNKNOWN_BLOCKERS]
        if sched is not None and home_days == 0:
            sched_blockers.append("never-in-home-port")
        held = sticky and by_schedule
        if held and sched is not None and not any(d >= lapse_day for d in sched.matched):
            held = False   # a watched schedule row with no matched day lately lapses to candidate
        undone = sched is not None and (bool(sched.rivals) or sched.contradicted)   # also undoes a held row
        rival = undone and (sched.qualifies or (sticky and by_schedule))
        if not sched_blockers and not undone and ((sched is not None and sched.qualifies) or held):
            confidence = max(auto, CONFIDENCE[SCHEDULE])
            row(mmsi, v.id, SCHEDULE, confidence, "watched", static, sight)
            facts(v, mmsi, static, confidence, name_ok=v.names_agree(static), call_ok=v.call_agrees(static))
            out.targets[mmsi] = v.ref
            continue
        row(mmsi, v.id, method, confidence, "candidate", static, sight)
        first = sight.first_ms if sight else static.ts
        waited = now_ms - min(first, _ms(before.get("first_seen_at")) or first) >= REVIEW_AFTER_DAYS * DAY
        matched = len(sched.matched) if sched is not None else None
        if rival:
            review(v, mmsi, static, method, confidence, "schedule-rival" if sched.rivals else "schedule-contradicted",
                   home_days, matched)
        elif sched is not None and sched.qualifies and sched_blockers:
            review(v, mmsi, static, method, confidence, sched_blockers[0], home_days, matched)
        elif (blockers and home_days > 0) or (not v.port_id and waited) or (home_days > 0 and waited):
            review(v, mmsi, static, method, confidence, blockers[0] if blockers else "few-home-port-days", home_days,
                   matched)

    # ---- watched rows: demoted when their statics no longer match; left as they are when there are no statics
    derived = {int(r["mmsi"]) for r in out.rows}
    for mmsi, before in sorted(prior.items()):
        if mmsi in derived or before.get("status") != "watched":
            continue
        held = owners.get(mmsi, ())
        if (mmsi not in statics and len(held) == 1 and held[0].id == before.get("vessel_id")
                and (held[0].id, mmsi) not in rejected and gate_problem(before) is None):
            # No statics left (expired, or a rebuilt state) for an MMSI the one current registry owner still holds,
            # and that owner is the vessel the established row names: absence of evidence is not disagreement, so
            # the stored row stands (module docstring) and the MMSI stays a target. No row, fact or review is built.
            out.targets[mmsi] = held[0].ref
        elif mmsi in statics or mmsi in owners:
            out.rows.append({**{k: before.get(k) for k in WATCH_COLUMNS}, "mmsi": str(mmsi), "status": "candidate"})
        elif before.get("vessel_id") in by_id:
            out.targets[mmsi] = by_id[before["vessel_id"]].ref
    return out


WATCH_COLUMNS = ("mmsi", "vessel_id", "match_method", "confidence", "status", "ais_name", "ais_call_sign", "ais_class",
                 "first_seen_at", "last_seen_at", "last_seen_source", "positions_30d")


def _ms(iso: str | None) -> int | None:
    if not iso:
        return None
    try:
        return round(datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        return None


# ---------------------------------------------------------------- state

_DDL = """
CREATE TABLE IF NOT EXISTS match_statics (mmsi INTEGER PRIMARY KEY, ts INTEGER NOT NULL, source TEXT NOT NULL,
  name TEXT, call_sign TEXT, ship_type INTEGER, length_m REAL, ais_class TEXT);
CREATE TABLE IF NOT EXISTS match_seen (mmsi INTEGER PRIMARY KEY, first_ms INTEGER NOT NULL, last_ms INTEGER NOT NULL,
  last_source TEXT);
CREATE TABLE IF NOT EXISTS match_days (mmsi INTEGER NOT NULL, day TEXT NOT NULL, positions INTEGER NOT NULL,
  PRIMARY KEY (mmsi, day));
CREATE TABLE IF NOT EXISTS match_presence (mmsi INTEGER NOT NULL, port_id TEXT NOT NULL, day TEXT NOT NULL,
  PRIMARY KEY (mmsi, port_id, day));
CREATE TABLE IF NOT EXISTS match_away (mmsi INTEGER NOT NULL, day TEXT NOT NULL, PRIMARY KEY (mmsi, day));
"""


class MatchState:
    """The matcher's tables in the processor's ``state.sqlite`` (``process.State``)."""

    def __init__(self, state):
        self.state = state
        self.db = state.db
        self.db.executescript(_DDL)

    def statics(self) -> dict[int, Static]:
        return {r[0]: Static(*r) for r in self.db.execute(
            "SELECT mmsi,ts,source,name,call_sign,ship_type,length_m,ais_class FROM match_statics")}

    def seen(self, since_day: str) -> dict[int, Seen]:
        counts = dict(self.db.execute("SELECT mmsi, SUM(positions) FROM match_days WHERE day>=? GROUP BY mmsi",
                                      (since_day,)).fetchall())
        return {m: Seen(a, b, s, int(counts.get(m, 0))) for m, a, b, s in
                self.db.execute("SELECT mmsi,first_ms,last_ms,last_source FROM match_seen")}

    def presence(self, since_day: str) -> dict[int, dict[str, int]]:
        out: dict[int, dict[str, int]] = {}
        for mmsi, port, n in self.db.execute("SELECT mmsi, port_id, COUNT(*) FROM match_presence WHERE day>=? "
                                             "GROUP BY mmsi, port_id", (since_day,)):
            out.setdefault(mmsi, {})[port] = n
        return out

    def in_port(self, since_day: str) -> dict[int, set[str]]:
        """Region-local days each MMSI was inside any port geofence."""
        out: dict[int, set[str]] = {}
        for mmsi, day in self.db.execute("SELECT mmsi, day FROM match_presence WHERE day>=?", (since_day,)):
            out.setdefault(mmsi, set()).add(day)
        return out

    def away(self, since_day: str) -> dict[int, set[str]]:
        """Region-local days each MMSI sent a position outside every port geofence (at sea)."""
        out: dict[int, set[str]] = {}
        for mmsi, day in self.db.execute("SELECT mmsi, day FROM match_away WHERE day>=?", (since_day,)):
            out.setdefault(mmsi, set()).add(day)
        return out

    def prune(self, before_day: str) -> None:
        with self.db:
            self.db.execute("BEGIN")
            self.db.execute("DELETE FROM match_days WHERE day<?", (before_day,))
            self.db.execute("DELETE FROM match_presence WHERE day<?", (before_day,))
            self.db.execute("DELETE FROM match_away WHERE day<?", (before_day,))

    def add(self, statics: Iterable, positions: Iterable, ports, zone: ZoneInfo, source: str = "aisstream",
            advance: tuple[int | None, int, int] | None = None, twins: Iterable[tuple] = ()) -> bool:
        """Fold one slice of ``source``'s store into the tables.

        ``advance`` (the scan's cursor as read, and where this slice starts and ends) moves the cursor in the same transaction, and
        only if it still stands where it was read: a run that crashed or a second run at the same time can never count
        a slice twice. False, with nothing written, when another run took the slice.

        ``twins`` (``(mmsi, ts, other source, its ts)``) are the reports another source's store holds too. One that the
        other source's scan has already counted is not counted again; which scan counts it is settled in here, so the
        two scans may run in any order or at the same time."""
        statics = list(statics)
        sightings: dict[int, tuple] = {}
        for s in statics:
            _sight(sightings, s.mmsi, s.ts, s.source)
        days: Counter = Counter()
        inside: set[tuple[int, str, str]] = set()
        away: set[tuple[int, str]] = set()
        checked: set[tuple] = set()
        boxes = [(p, min(x for x, _ in p.geofence), max(x for x, _ in p.geofence), min(y for _, y in p.geofence),
                  max(y for _, y in p.geofence)) for p in ports]
        for p in positions:
            day = datetime.fromtimestamp(p.ts / 1000, zone).date().isoformat()
            days[(p.mmsi, day)] += 1
            _sight(sightings, p.mmsi, p.ts, p.source)
            key = (p.mmsi, day, round(p.lat, 4), round(p.lon, 4))
            if key in checked:
                continue
            checked.add(key)
            in_port = False
            for port, w, e, s, n in boxes:
                if w <= p.lon <= e and s <= p.lat <= n and port.contains(p.lat, p.lon):
                    inside.add((p.mmsi, port.id, day))
                    in_port = True
            if not in_port:
                away.add((p.mmsi, day))
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if advance is not None:
                if self.state.get(_cursor(source)) != advance[0]:
                    return False
                self._recover_origin(zone)
                self.state.put(_cursor(source), advance[2])
                if advance[0] is None:
                    self.state.put(_origin(source), advance[1])
            for mmsi, ts, other, at in twins:
                if (self.state.get(_origin(other)) or 0) <= at < (self.state.get(_cursor(other)) or 0):
                    days[(mmsi, _day(ts, zone))] -= 1
            changed = self._merged(statics)
            self.db.executemany("INSERT OR REPLACE INTO match_statics VALUES(?,?,?,?,?,?,?,?)",
                                [(s.mmsi, s.ts, s.source, s.name, s.call_sign, s.ship_type, s.length_m, s.ais_class)
                                 for s in changed.values()])
            self.db.executemany("""INSERT INTO match_seen VALUES(?,?,?,?) ON CONFLICT(mmsi) DO UPDATE SET
              first_ms=MIN(first_ms, excluded.first_ms),
              last_source=CASE WHEN excluded.last_ms>=last_ms THEN excluded.last_source ELSE last_source END,
              last_ms=MAX(last_ms, excluded.last_ms)""", [(m, a, b, src) for m, (a, b, src) in sightings.items()])
            self.db.executemany("""INSERT INTO match_days VALUES(?,?,?) ON CONFLICT(mmsi, day)
              DO UPDATE SET positions=positions+excluded.positions""", [(m, d, n) for (m, d), n in days.items()])
            self.db.executemany("INSERT OR IGNORE INTO match_presence VALUES(?,?,?)", sorted(inside))
            self.db.executemany("INSERT OR IGNORE INTO match_away VALUES(?,?)", sorted(away))
        return True

    def _recover_origin(self, zone: ZoneInfo) -> None:
        """Settle where an earlier processor's scan began, which it did not keep, before this one writes anything.

        Only reports it scanned are in ``match_days``, so it had begun by the end of the first day there. The sightings
        cannot say: a name filled in from long before that scan is one too. A report it counted earlier on that first day
        may count twice, but none is left out. Once another source has been scanned the days no longer tell them apart;
        the earlier scan is then taken to have counted nothing, which errs the same way."""
        cursor = self.state.get(_cursor(INCUMBENT))
        if cursor is None or self.state.get(_origin(INCUMBENT)) is not None:
            return
        shared = any(self.state.get(_cursor(s)) is not None for s in LIVE if s != INCUMBENT)
        first = None if shared else self.db.execute("SELECT MIN(day) FROM match_days").fetchone()[0]
        begun = cursor if first is None else min(cursor, _day_end(first, zone))
        self.state.put(_origin(INCUMBENT), begun)

    def _merged(self, statics: Iterable) -> dict[int, Static]:
        """The stored statics these change: the newest value wins, an older one only fills a gap."""
        known = self.statics()
        changed: dict[int, Static] = {}
        for s in statics:
            base = changed.get(s.mmsi) or known.get(s.mmsi) or Static(s.mmsi, s.ts, s.source)
            fresh = s.ts >= base.ts
            length = (s.dim_bow + s.dim_stern) if s.dim_bow and s.dim_stern else None
            values = {"name": _clean_name(s.name), "call_sign": _call(s.call_sign), "ship_type": s.ship_type or None,
                      "length_m": float(length) if length else None, "ais_class": s.ais_class or None}
            updates = {k: v for k, v in values.items() if v is not None and (fresh or getattr(base, k) is None)}
            if fresh:
                updates.update(ts=s.ts, source=s.source)
            changed[s.mmsi] = replace(base, **updates)
        return changed


def _sight(sightings: dict, mmsi: int, ts: int, source: str) -> None:
    first, last, src = sightings.get(mmsi, (ts, ts, source))
    sightings[mmsi] = (min(first, ts), max(last, ts), source if ts >= last else src)


INCUMBENT = "aisstream"
LIVE = (INCUMBENT, "open-waters")   # feeds that can hear the same report side by side
TWIN_MS = 60_000                    # two services' receive times of one report
TWIN_MARGIN_MS = 5 * TWIN_MS
TWIN_DEG = 2e-5                     # about 2 m: services round coordinates differently


def _cursor(source: str) -> str:
    """The state key of a source's scan cursor; aisstream keeps the key it had when it was the only source."""
    return "match_scanned_ms" if source == INCUMBENT else f"match_scanned_ms:{source}"


def _origin(source: str) -> str:
    """The state key of where a source's first scan began; ``_recover_origin`` settles it for one from before it was kept."""
    return f"match_scanned_from:{source}"


def _twins(mine: Iterable, theirs: Iterable, other: str) -> list[tuple[int, int, str, int]]:
    """The reports of ``mine`` that ``theirs`` holds too: the same MMSI at the same place within ``TWIN_MS``.

    Two services stamp one report with their own receive times, so the times are near, not equal. Pairs are taken
    one to one, nearest in time first, so a boat lying still keeps every report, and either side finds the same pairs."""
    by_mmsi: dict[int, list] = {}
    for q in theirs:
        by_mmsi.setdefault(q.mmsi, []).append(q)
    pairs = []
    for rows in by_mmsi.values():
        rows.sort(key=lambda q: q.ts)
    times = {m: [q.ts for q in rows] for m, rows in by_mmsi.items()}
    for i, p in enumerate(mine):
        rows = by_mmsi.get(p.mmsi)
        if not rows:
            continue
        at = times[p.mmsi]
        for j in range(bisect_left(at, p.ts - TWIN_MS), bisect_right(at, p.ts + TWIN_MS)):
            q = rows[j]
            if abs(p.lat - q.lat) <= TWIN_DEG and abs(p.lon - q.lon) <= TWIN_DEG:
                pairs.append((abs(p.ts - q.ts), min(p.ts, q.ts), max(p.ts, q.ts), i, p.mmsi, j, p.ts, q.ts))
    used_mine, used_theirs, out = set(), set(), []
    for _, _, _, i, mmsi, j, ts, at in sorted(pairs):
        if i not in used_mine and (mmsi, j) not in used_theirs:
            used_mine.add(i)
            used_theirs.add((mmsi, j))
            out.append((mmsi, ts, other, at))
    return out


def scan(ctx, mstate: MatchState) -> dict:
    """Fold the store's rows from this source's last scan to ``now - 10 min`` into the state, a slice at a time.

    Each source keeps its own cursor. The first scan after a switch therefore reads what the new source's store already
    holds (as far back as raw positions are kept): names and harbour sightings gathered beside the old source."""
    end = ctx.now_ms - SETTLE_MS
    keep = ctx.region.thresholds["retention"]
    oldest = end - int(keep["raw_days"]) * DAY
    first = oldest if ctx.source != INCUMBENT and ctx.state.get(_cursor(INCUMBENT)) else end - int(keep["discovery_days"]) * DAY
    zone = ZoneInfo(ctx.region.timezone)
    others = _live_beside(ctx)
    slices, start = 0, None
    while True:
        cursor = ctx.state.get(_cursor(ctx.source))
        a = max(first if cursor is None else cursor, oldest)
        start = a if start is None else start
        if a >= end:
            break
        b = min(end, a + SCAN_SLICE_MS)
        # Read a little wider than the slice, so a report near its edge meets the same twin whichever source is scanned.
        edge = a - TWIN_MARGIN_MS, b + TWIN_MARGIN_MS
        wide = _positions(ctx.store, *edge)
        twins = [t for other, store in others for t in _twins(wide, _positions(store, *edge), other) if a <= t[1] < b]
        positions = [p for p in wide if a <= p.ts < b]
        # False: another run took this slice; carry on from where it left the cursor.
        slices += mstate.add(ctx.store.read_statics(a, b), positions, ctx.region.ports, zone, ctx.source, (cursor, a, b), twins)
    mstate.prune(_day(ctx.now_ms - WINDOW_DAYS * DAY, zone))
    return {"from": _iso(start), "to": _iso(end), "slices": slices}


def _positions(store, start: int, end: int) -> list:
    return [p for table in ("positions", "discovery") for p in store.read_positions(start, end, table=table)]


def _live_beside(ctx) -> list[tuple[str, Any]]:
    """The other live feeds' stores in this region: what they heard too is counted once."""
    return [(source, STORES[source](ctx.root)) for source in LIVE if ctx.source in LIVE and source != ctx.source]


def _day(ms: int, zone: ZoneInfo) -> str:
    return datetime.fromtimestamp(ms / 1000, zone).date().isoformat()


def _day_end(day: str, zone: ZoneInfo) -> int:
    return round(datetime.combine(date.fromisoformat(day) + timedelta(days=1), time.min, zone).timestamp() * 1000)


# ---------------------------------------------------------------- the Worker

def read_snapshot(worker, region_id: str) -> tuple[list[dict], list[dict]]:
    """Every registry vessel and decided review of the region (snapshot pages from the vessels section on)."""
    vessels, reviews, cursor = [], [], "v:"
    while cursor:
        page = worker.get("snapshot", region=region_id, cursor=cursor)
        vessels.extend(page.get("vessels") or [])
        reviews.extend(page.get("reviews") or [])
        cursor = page.get("next")
    return vessels, reviews


def read_watch_rows(worker, region_id: str, status: str | None = None) -> list[dict]:
    """``GET /api/fleet/jobs/watch`` pages: the region's watch rows by MMSI."""
    rows, cursor = [], ""
    while True:
        params = {"region": region_id, "cursor": cursor}
        if status:
            params["status"] = status
        page = worker.get("watch", **params)
        rows.extend(page.get("rows") or [])
        cursor = page.get("next")
        if not cursor:
            return rows


def historical_targets(worker, region_id: str, vessels: Iterable[Mapping]) -> dict[int, VesselRef]:
    """Already approved watch-only bindings, rechecked against the current registry and decisions.

    This is selection, not historical matching or proof of past MMSI ownership.
    Registry-attributed MMSIs are selected by process.registry_refs instead.
    """
    fleet = [_Vessel(v) for v in vessels if v.get("status") != "excluded"]
    ids = Counter(v.id for v in fleet)
    registered = {v.id for v in fleet if v.row.get("mmsi") not in (None, "")}
    by_id = {v.id: v for v in fleet if v.row.get("mmsi") in (None, "") and v.id not in registered and ids[v.id] == 1}
    if not by_id:
        return {}
    owners = {v.mmsi for v in fleet if v.mmsi is not None}
    rows = read_watch_rows(worker, region_id, "watched")
    reviews, cursor = [], "r:"
    while cursor and cursor.startswith("r:"):
        page = worker.get("snapshot", region=region_id, cursor=cursor)
        reviews.extend(page.get("reviews") or [])
        cursor = page.get("next")
    rejected = _rejected_pairs(reviews)
    # A stored watch row has the Worker's MMSI syntax; ambiguous duplicate rows fail closed.
    valid = [(int(text), row) for row in rows if (text := str(row.get("mmsi") or ""))
             and text.isascii() and text.isdigit() and text[0] != "0" and len(text) <= 9]
    counts = Counter(m for m, _ in valid)
    targets = {}
    for mmsi, row in valid:
        vessel = by_id.get(row.get("vessel_id"))
        confidence = row.get("confidence")
        if vessel is None or mmsi in owners or counts[mmsi] != 1 or row.get("status") != "watched":
            continue
        if gate_problem(row) is not None or not math.isfinite(confidence) or confidence > 1:
            continue
        if row.get("match_method") == "admin" or (vessel.id, mmsi) in rejected:
            continue   # admin requires a pinned registry MMSI; a rejected watch pair is never revived here
        targets[mmsi] = vessel.ref
    return targets


def refresh_watch(ctx) -> dict:
    """Write ``watch.json`` from the Worker's watched rows (hook 1)."""
    watched = sorted({int(r["mmsi"]) for r in screen(ctx.region.id, read_watch_rows(ctx.worker, ctx.region.id, "watched"))
                      if str(r.get("mmsi") or "").isdigit()})
    write_watch(ctx.root / "watch.json", ctx.region.id, watched,
                generated_at=datetime.fromtimestamp(ctx.now_ms / 1000, timezone.utc))
    return {"watched": len(watched)}


def push(ctx, decision: Decision) -> dict:
    """POST the rows, then the facts and reviews, in chunks under the Worker's limits."""
    ops = decision.facts + decision.reviews
    _rows, errors = validate_ops(ops, ctx.region.id)
    if errors:
        raise WorkerError(f"match produced invalid operations: {errors[:3]}")
    counts = {"rows": len(decision.rows), "facts": len(decision.facts), "reviews": len(decision.reviews), "requests": 0}
    base = {"region": ctx.region.id, "run_id": ctx.run_id}
    for k in range(0, len(decision.rows), ROWS_PER_POST):
        ctx.worker.post("watch", {**base, "rows": decision.rows[k:k + ROWS_PER_POST]})
        counts["requests"] += 1
    for k in range(0, len(ops), OPS_PER_POST):
        ctx.worker.post("watch", {**base, "ops": ops[k:k + OPS_PER_POST]})
        counts["requests"] += 1
    return counts


def match(ctx) -> dict[int, VesselRef]:
    """Hook 2: scan, decide, push, refresh ``watch.json``; the watched MMSIs and their vessels."""
    mstate = MatchState(ctx.state)
    zone = ZoneInfo(ctx.region.timezone)
    scanned = scan(ctx, mstate)
    vessels, reviews = read_snapshot(ctx.worker, ctx.region.id)
    prior = {int(r["mmsi"]): r for r in read_watch_rows(ctx.worker, ctx.region.id) if str(r.get("mmsi") or "").isdigit()}
    since = _day(ctx.now_ms - WINDOW_DAYS * DAY, zone)
    missing = sorted(set(prior) - set(mstate.statics()))
    if missing:   # a lost or young state: the real statics from the store's whole static retention, never stand-ins
        start = ctx.now_ms - int(ctx.region.thresholds["retention"]["static_days"]) * DAY
        mstate.add(ctx.store.read_statics(start, ctx.now_ms - SETTLE_MS, missing), (), ctx.region.ports, zone)
    statics, seen = mstate.statics(), mstate.seen(since)
    for mmsi, before in prior.items():   # sightings the state lost: the Worker's row stands in
        if mmsi not in seen and before.get("first_seen_at"):
            seen[mmsi] = Seen(_ms(before["first_seen_at"]), _ms(before.get("last_seen_at")) or ctx.now_ms,
                              before.get("last_seen_source"), int(before.get("positions_30d") or 0))
    reports = load_report_days(ctx.region, vessels)   # None when no feed could be read: no schedule evidence
    decision = decide(ctx.region, vessels, reviews, statics, seen, mstate.presence(since), prior, ctx.now_ms,
                      at_sea=mstate.away(since), reports=reports, in_port=mstate.in_port(since))
    pushed = push(ctx, decision)
    refreshed = refresh_watch(ctx)
    log.info("match: scanned %s; %s; watch.json %s", scanned, pushed, refreshed)
    return decision.targets
