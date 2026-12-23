"""The do-not-collect list on the collectors' side (design.md section 5, Retention).

A boat its owner had erased is recognised by hashes of its numbers and names, and every collector asks here
before it stores or sends anything. The Worker holds the list (``server/fleet/do-not-collect.ts``, the same
rule; ``tests/fixtures/fleet/do-not-collect/cases.json`` keeps the two equal). ``sync`` copies it to
``<FLEET_VAR>/<region>/do-not-collect.json`` (0600), or to ``$SKIPPERCAST_DO_NOT_COLLECT`` when set, and sends
back what the Worker lacks, so the box's copy also survives a restore of the database.

**No list, no collecting.** ``load`` raises when the file is missing or unreadable: a collector that cannot
tell stores nothing. ``python -m skippercast.fleet erase --region CA`` fetches it.

The rule: a listed vessel id, document number, state registration, hull id, MMSI or call sign refuses a row. A
listed name refuses it too, unless the row carries a document number or hull id and the listed boat has one on
the list as well: then it is another boat with the same name.
"""
from __future__ import annotations

from contextlib import contextmanager
import fcntl
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import re
from typing import Any, Iterable, Iterator, Mapping
from urllib.parse import unquote, urlsplit

from .normalize import name_norm

__all__ = ["DoNotCollect", "DoNotCollectError", "KINDS", "add", "current", "guard", "key", "list_path", "load", "load_any", "screen",
           "screen_body", "sync"]

ENV = "SKIPPERCAST_DO_NOT_COLLECT"
KINDS = ("vessel", "doc", "reg", "hin", "mmsi", "cs", "name", "operator")
DOCUMENTED, PERMANENT = ("doc", "reg", "hin"), ("doc", "hin")
STRONG = (*DOCUMENTED, "vessel", "mmsi", "cs")
SCHEMA_VERSION = 1
_HEX32, _SLUG = re.compile(r"[0-9a-f]{32}"), re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)+")
_CODE, _URL = re.compile(r"[A-Za-z0-9 .-]{3,24}"), re.compile(r"https?://\S+")
_WORD = re.compile(r"[^\W_]+(?:['’][^\W_]+)*")
_NUMERAL = re.compile(r"(?:[ivx]+|\d+|jr)", re.I)
# A row's fields that say which boat it is, by kind (registry ops, candidates' keys, snapshots, statics).
_FIELDS = {"doc": ("uscg_doc", "official_number"), "reg": ("state_reg",), "hin": ("hull_id",), "mmsi": ("mmsi",), "cs": ("call_sign", "ais_call_sign"),
           "vessel": ("vessel_id",)}
_NAMES = ("name", "name_norm", "boat", "boat_name", "vessel_name", "ais_name", "substitute_vessel")


class DoNotCollectError(ValueError):
    """The list is missing or unreadable, so nothing may be collected."""


def _plain(value: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", value.upper())


def _normal(kind: str, value: str) -> str:
    if kind == "name":
        return name_norm(re.sub(r"\s*\([^()]*\)\s*$", "", value))   # "Sea Example (SH)": a report site's suffix
    if kind in ("vessel", "operator"):
        return value
    return value.lstrip("0") if kind == "mmsi" else _plain(value)


@lru_cache(maxsize=200_000)
def key(kind: str, value: str) -> str:
    return hashlib.sha256(f"do-not-collect|{kind}|{_normal(kind, value)}".encode()).hexdigest()


class DoNotCollect:
    def __init__(self, keys: Mapping[str, Iterable[str]] = {}):
        self.keys = {k: tuple(v) for k, v in keys.items()}
        self.learned: dict[str, tuple[str, str]] = {}
        self._kinds: dict[str, set[str]] = {}
        for kind, subject in self.keys.values():
            self._kinds.setdefault(subject, set()).add(kind)

    def __bool__(self) -> bool:
        return bool(self.keys)

    def _subject(self, kind: str, value: Any) -> str | None:
        if value is None or value == "" or not self.keys or not _normal(kind, str(value)):
            return None
        found = self.keys.get(key(kind, str(value))) or self.learned.get(key(kind, str(value)))
        return found[1] if found and found[0] == kind else None

    def refuses(self, *, names: Iterable[str | None] = (), **who: Any) -> bool:
        """True when a row about this boat may not be kept. ``who`` holds values by kind (``doc``, ``mmsi``, ...)."""
        subject = next((s for k in DOCUMENTED if (s := self._subject(k, who.get(k)))), None)
        if subject:   # a new number or name beside a listed document number is that boat's too
            for kind, value in [*((k, who.get(k)) for k in STRONG), *(("name", n) for n in names)]:
                if value and _normal(kind, str(value)) and key(kind, str(value)) not in self.keys:
                    self.learned[key(kind, str(value))] = (kind, subject)
            return True
        if any(self._subject(k, who.get(k)) for k in STRONG):
            return True
        return any((s := self._subject("name", n)) and not any(who.get(k) and k in self._kinds.get(s, ()) for k in PERMANENT)
                   for n in names)

    def refuses_row(self, row: Mapping[str, Any]) -> bool:
        """``refuses`` for a dict with the usual field names; a candidate's ``keys`` and ``facts`` count too."""
        if not self.keys:
            return False
        facts = [row, *(f for f in row.get("facts") or () if isinstance(f, Mapping))]   # a fact row says one field of a vessel
        flat = {**{f["field"]: f.get("value") for f in facts if isinstance(f.get("field"), str)}, **row, **dict(row.get("keys") or {})}
        who = {kind: next((str(flat[f]) for f in fields if flat.get(f) not in (None, "")), None) for kind, fields in _FIELDS.items()}
        if row.get("op") == "vessel.upsert" or _HEX32.fullmatch(str(row.get("id") or "")):
            who["vessel"] = who["vessel"] or row.get("id")
        return self.refuses(names=[flat[f] for f in _NAMES if isinstance(flat.get(f), str)], **who)

    def mentions(self, value: Any) -> bool:
        """True when a value holds a listed id, number or name, a listed boat's page address, or prose that names it."""
        if not self.keys or value is None or isinstance(value, (bool, float)):
            return False
        if isinstance(value, Mapping):
            return any(self.mentions(k) or self.mentions(v) for k, v in value.items())
        if isinstance(value, (list, tuple)):
            return any(map(self.mentions, value))
        text = str(value).strip()
        if isinstance(value, int):
            return bool(re.fullmatch(r"\d{9}", text) and self._subject("mmsi", text))
        if _URL.fullmatch(text):
            parts = urlsplit(text)
            return any(self._subject("name", re.sub(r"[-_+]", " ", re.sub(r"\.\w{2,5}$", "", unquote(p))))
                       for p in re.split(r"[/?&=#]", f"{parts.path}?{parts.query}") if p)
        if _HEX32.fullmatch(text):
            return bool(self._subject("vessel", text))
        if len(text) <= 120:
            if _CODE.fullmatch(text) and any(c.isdigit() for c in text) and any(self._subject(k, text) for k in STRONG[:3] + STRONG[4:]):
                return True
            if self._subject("name", text.replace("-", " ") if _SLUG.fullmatch(text) else text) or self._subject("operator", text):
                return True
        return self._prose(text)

    def _prose(self, text: str) -> bool:
        """A name inside a sentence. A short label is not prose: "Example II" and "Example Sportfishing" are not "Example"."""
        words = [(m.group(), m.end()) for m in _WORD.finditer(text)]
        if len(words) < 6:
            return False
        for i in range(len(words)):
            for n in range(1, 6):
                phrase = " ".join(w for w, _ in words[i:i + n])
                if i + n > len(words) or (n == 1 and len(phrase) < 8):
                    continue
                following = words[i + n][0] if i + n < len(words) else ""
                if not _NUMERAL.fullmatch(following) and self._subject("name", phrase):
                    return True
        return any(self._subject(k, w) for w, _ in words if len(w) >= 7 and any(c.isdigit() for c in w) for k in ("mmsi", "doc", "reg", "hin", "cs", "vessel"))

    def keep(self, rows: Iterable[Any]) -> list[Any]:
        """The rows that may be stored, as given. What one row teaches (``learned``) holds for the rows before it too."""
        kept = [r for r in rows if not self.refuses_row(r)]
        return [r for r in kept if not self.refuses_row(r)] if self.learned else kept

    def keep_ops(self, ops: Iterable[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
        """Registry operations without those about a listed boat (do-not-collect.ts ``screenOps``)."""
        ops = list(ops)
        if not self.keys:
            return ops
        gone = {op.get("id") for op in ops if op.get("op") == "vessel.upsert" and self.refuses_row(op)}

        def about(op: Mapping[str, Any]) -> bool:
            kind = op.get("op")
            vessel = op.get("id" if kind == "vessel.upsert" else "subject_id" if kind == "review.open" else "vessel_id")
            if vessel and (vessel in gone or self._subject("vessel", vessel)):
                return True
            if kind == "operator.upsert":
                return bool(self._subject("operator", op.get("id")))
            return kind in ("fact.upsert", "alias.upsert", "review.open", "change.record") and self.mentions(
                [op.get(f) for f in ("value_json", "source_url", "alias", "alias_norm", "candidate_json", "proposal_json", "before_json", "after_json")])
        def cleaned(op: Mapping[str, Any]) -> Mapping[str, Any]:
            if op.get("op") == "vessel.upsert" and self._subject("operator", op.get("operator_id")):
                return {**op, "operator_id": None}
            return {**op, "counts_json": None, "error": None} if op.get("op") == "run.record" and self.mentions([op.get("counts_json"), op.get("error")]) else op
        return [cleaned(op) for op in ops if not about(op)]

    def in_page(self, body: bytes) -> bool:
        """True when a fetched page or a text file names a listed boat, in its text or in a link."""
        if not self.keys or b"\0" in body[:1000]:
            return False
        chunks = {c.strip(" #*-\t") for c in re.split(r"[<>\"\n\r|]+|(?<=[\s=])'|'(?=[\s/>])", body.decode("utf-8", "replace"))}
        return any(self.mentions("https://x" + c if c.startswith("/") else c) for c in chunks if c)


# ---------------------------------------------------------------- the file

def list_path(region: str, var: Path | None = None) -> Path:
    from .runs import fleet_var
    override = os.environ.get(ENV, "").strip()
    return Path(override).expanduser() if override else Path(var if var is not None else fleet_var()) / region / "do-not-collect.json"


def _parse(doc: Any) -> dict[str, tuple[str, str]]:
    keys = doc.get("keys") if isinstance(doc, dict) and doc.get("schema_version") == SCHEMA_VERSION else None
    if not isinstance(keys, dict) or not all(re.fullmatch(r"[0-9a-f]{64}", k) and isinstance(v, (list, tuple)) and len(v) == 2 and v[0] in KINDS
                                             and isinstance(v[1], str) and v[1] for k, v in keys.items()):
        raise DoNotCollectError("the do-not-collect list is unreadable: nothing is collected until it is fetched again")
    return {k: (v[0], v[1]) for k, v in keys.items()}


def load(region: str, var: Path | None = None) -> DoNotCollect:
    """The box's copy of the list; raises when there is none (module docstring)."""
    path = list_path(region, var)
    try:
        return DoNotCollect(_parse(json.loads(path.read_text(encoding="utf-8"))))
    except DoNotCollectError:
        raise
    except (OSError, ValueError):
        raise DoNotCollectError(f"no do-not-collect list at {path}: nothing is collected without it; run "
                                f"`python -m skippercast.fleet erase --region {region}`") from None


def load_any() -> DoNotCollect:
    """The list for a collector that has no fleet region (the daily feed). There is one list for all regions; the copies are joined."""
    from .runs import fleet_var
    if os.environ.get(ENV, "").strip():
        return load("")
    regions = sorted(p.parent.name for p in fleet_var().glob("[A-Z][A-Z]/do-not-collect.json"))
    return DoNotCollect({k: v for region in regions for k, v in load(region).keys.items()}) if regions else load("XX")


_CURRENT: dict[Path, tuple[tuple, DoNotCollect]] = {}


def current(region: str, var: Path | None = None) -> DoNotCollect:
    """``load``, read again only when the file changed: for a writer that asks many times a minute."""
    path = list_path(region, var)
    try:
        info = path.stat()
    except OSError:
        return load(region, var)   # raises
    stamp = (info.st_mtime_ns, info.st_size, info.st_ino)
    held = _CURRENT.get(path)
    if held is None or held[0] != stamp:
        held = _CURRENT[path] = (stamp, load(region, var))
    return held[1]


@contextmanager
def _locked(path: Path) -> Iterator[None]:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path.with_suffix(".lock"), "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def add(region: str, keys: Mapping[str, Iterable[str]], var: Path | None = None) -> dict[str, tuple[str, str]]:
    """Add keys to the box's copy (0600), which only ever grows; the whole copy."""
    from .ingest import _atomic_output
    path = list_path(region, var)
    with _locked(path):
        mine = _parse(json.loads(path.read_text(encoding="utf-8"))) if path.is_file() else {}
        merged = {**mine, **{k: tuple(v) for k, v in keys.items()}}
        if merged != mine or not path.is_file():
            with _atomic_output(path, lambda fd: os.fdopen(fd, "w", encoding="utf-8")) as handle:
                json.dump({"schema_version": SCHEMA_VERSION, "keys": {k: list(v) for k, v in sorted(merged.items())}}, handle)
            os.chmod(path, 0o600)
    return merged


def screen(region: str, rows: Iterable[Any], *, ops: bool = False) -> list[Any]:
    """The rows (or registry operations) a collector may store or send. Call it right before the write.

    A new number seen beside a listed document number goes on the box's copy; the next ``sync`` gives it to the Worker."""
    listed = load(region)
    kept = listed.keep_ops(rows) if ops else listed.keep(rows)
    if listed.learned:
        add(region, listed.learned)
    return kept


def screen_body(path: str, body: Mapping[str, Any]) -> Mapping[str, Any]:
    """A job request without a listed boat: the watch rows and operations, or the windows, trips, segments and events."""
    region = str(body.get("region") or "")
    if path == "watch":
        listed = load(region)
        rows = [r for r in body.get("rows") or () if not listed.refuses(
            vessel=r.get("vessel_id"), mmsi=r.get("mmsi"), cs=r.get("ais_call_sign"),
            names=() if r.get("vessel_id") and r.get("status") == "watched" else (r.get("ais_name"),))]
        return {**body, **({"rows": rows} if "rows" in body else {}), **({"ops": screen(region, body["ops"], ops=True)} if "ops" in body else {})}
    if path == "activity" and ("trips" in body or "replace" in body):
        listed = load(region)
        trips = [t for t in body.get("trips") or () if not listed.refuses(mmsi=t.get("mmsi"), vessel=t.get("vessel_id"))]
        gone = {t["id"] for t in body.get("trips") or ()} - {t["id"] for t in trips}
        return {**body, "trips": trips, "replace": [w for w in body.get("replace") or () if not listed.refuses(mmsi=w.get("mmsi"))],
                **{k: [r for r in body.get(k) or () if r.get("trip_id") not in gone] for k in ("segments", "events")}} if listed else body
    return body


def guard(cache: Any, region: str) -> Any:
    """Make a page cache (``http.HTTPCache``, or None) keep no page that names a listed boat."""
    if cache is not None:
        cache.refuse = lambda body: current(region).in_page(body)
    return cache


def sync(region: str, worker: Any, var: Path | None = None) -> tuple[DoNotCollect, list[dict]]:
    """Join the Worker's list and the box's copy, both ways; the list and the open erase jobs.

    Keys are only ever added: after a restore the database has fewer than the box, and the box's are the right ones."""
    reply = worker.get("do-not-collect")
    theirs = _parse(reply)
    keys = add(region, theirs, var)
    if missing := {k: list(v) for k, v in keys.items() if k not in theirs}:
        worker.post("do-not-collect", {"keys": missing})
    return DoNotCollect(keys), list(reply.get("open") or [])
