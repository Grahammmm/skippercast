"""The official register of inspected passenger vessels, by name (USCG PSIX, national; private cache).

A boat carrying more than six passengers for hire must be a Coast Guard inspected passenger vessel, and
every inspected vessel is in the Coast Guard's MISLE records that PSIX publishes. So for a reported trip
with more than ``MAX_UNINSPECTED_PASSENGERS`` anglers, the vessels PSIX lists under the printed name with
service "Passenger (Inspected)" include the reported boat (``match`` uses this to tie a call sign to it).

Per name: one ``getVesselSummaryXMLString`` lookup (name + service, the whole country), then one
``getVesselDimensionsXMLString`` lookup per listed vessel for its documented lengths. Results are kept in
the private store for ``MAX_AGE_DAYS``; every vessel PSIX returns for the exact name is kept, whatever its
status, so an out-of-service namesake is still a possible other boat.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date
import json
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping
from xml.sax.saxutils import escape
import xml.etree.ElementTree as ET

from ... import http
from ..normalize import name_norm

__all__ = ["HOST", "MAX_AGE_DAYS", "MAX_UNINSPECTED_PASSENGERS", "SERVICE", "URL", "Official", "lengths_body",
           "lookup", "parse_lengths", "parse_summaries", "summary_body"]

HOST = "cgmix.uscg.mil"
URL = f"https://{HOST}/xml/PSIXData.asmx"
SERVICE = "Passenger (Inspected)"
MAX_UNINSPECTED_PASSENGERS = 6  # more passengers for hire need a Coast Guard inspected vessel
MAX_AGE_DAYS = 180
_SOAP = "http://schemas.xmlsoap.org/soap/envelope/"
_NS = "https://cgmix.uscg.mil"


class RegisterFormatError(ValueError):
    """A PSIX answer that is not the documented SOAP envelope and dataset."""


@dataclass(frozen=True)
class Official:
    """One inspected passenger vessel PSIX lists under a name."""
    id: str
    call_sign: str | None          # as listed; "N/A" or blank is None
    lengths: tuple[float, ...]     # documented lengths in feet (may be empty)


def _envelope(op: str, fields: Mapping[str, str]) -> bytes:
    body = "".join(f"<{k}>{escape(v)}</{k}>" for k, v in fields.items())
    return (f'<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="{_SOAP}"><soap:Body>'
            f'<{op} xmlns="{_NS}">{body}</{op}></soap:Body></soap:Envelope>').encode()


def summary_body(name: str) -> bytes:
    return _envelope("getVesselSummaryXMLString", {"VesselID": "", "VesselName": name, "CallSign": "", "VIN": "",
                                                   "HIN": "", "Flag": "", "Service": SERVICE, "BuildYear": ""})


def lengths_body(vessel_id: str) -> bytes:
    return _envelope("getVesselDimensionsXMLString", {"VesselID": vessel_id})


def _dataset(markup: bytes, op: str) -> ET.Element:
    try:
        result = ET.fromstring(markup).find(f".//{{{_NS}}}{op}Result")
        if result is None:
            raise RegisterFormatError(f"PSIX {op}: no result element")
        return ET.fromstring(result.text or "<NewDataSet />")
    except ET.ParseError as error:
        raise RegisterFormatError(f"PSIX {op}: {error}") from error


def parse_summaries(markup: bytes, name: str) -> list[tuple[str, str | None]]:
    """``(vessel id, call sign)`` of every listed vessel whose name is exactly ``name`` (normalised) and whose
    service is inspected passenger; PSIX also answers partial names."""
    out = []
    for row in _dataset(markup, "getVesselSummaryXMLString").iter("VesselSummary"):
        vid, listed = (row.findtext("VesselId") or "").strip(), row.findtext("VesselName") or ""
        if not vid or name_norm(listed) != name_norm(name) or (row.findtext("ServiceType") or "").strip() != SERVICE:
            continue
        sign = "".join(ch for ch in (row.findtext("VesselCallSign") or "").upper() if ch.isalnum())
        out.append((vid, None if sign in ("", "NA") else sign))
    return out


def parse_lengths(markup: bytes) -> tuple[float, ...]:
    found = set()
    for row in _dataset(markup, "getVesselDimensionsXMLString").iter("VesselDimensions"):
        try:
            value = float(row.findtext("LengthInFeet") or "")
        except ValueError:
            continue
        if 0 < value < 1000:
            found.add(value)
    return tuple(sorted(found))


def _post(post: Callable[..., http.Response], op: str, body: bytes) -> bytes:
    headers = {"Content-Type": "text/xml; charset=utf-8", "SOAPAction": f'"{_NS}/{op}"'}
    return post(URL, body, headers=headers).body or b""


def lookup(names: Iterable[str], post: Callable[..., http.Response], can_fetch: Callable[[str], bool],
           store: Path, today: date, write: Callable[[Path, str], None]
           ) -> tuple[dict[str, tuple[Official, ...]], dict[str, int]]:
    """The register for ``names`` (normalised name -> listed vessels; a name looked up with no vessel maps to
    ``()``; a name not looked up is absent). Stored names younger than ``MAX_AGE_DAYS`` are reused."""
    known: dict[str, Any] = json.loads(store.read_text(encoding="utf-8")) if store.is_file() else {}
    stats = {"wanted": 0, "stored": 0, "looked_up": 0, "robots_refused": 0, "failed": 0, "requests": 0}
    for name in sorted(set(names)):
        key = name_norm(name)
        if not key:
            continue
        stats["wanted"] += 1
        entry = known.get(key)
        if entry and (today - date.fromisoformat(entry["checked"])).days <= MAX_AGE_DAYS:
            stats["stored"] += 1
            continue
        if not can_fetch(URL):
            stats["robots_refused"] += 1
            continue
        try:
            stats["requests"] += 1
            listed = parse_summaries(_post(post, "getVesselSummaryXMLString", summary_body(name)), name)
            vessels = []
            for vid, sign in listed:
                stats["requests"] += 1
                vessels.append({"id": vid, "call_sign": sign, "lengths": list(
                    parse_lengths(_post(post, "getVesselDimensionsXMLString", lengths_body(vid))))})
        except (http.SourceError, RegisterFormatError):
            stats["failed"] += 1
            continue
        stats["looked_up"] += 1
        known[key] = {"checked": today.isoformat(), "vessels": vessels}
        write(store, json.dumps(known, indent=1, sort_keys=True) + "\n")  # each name kept as it comes in
    register = {key: tuple(Official(v["id"], v["call_sign"], tuple(v["lengths"])) for v in entry["vessels"])
                for key, entry in known.items()}
    return register, stats
