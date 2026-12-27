"""The do-not-collect list on the collectors' side (design.md section 5, Retention).

A boat its owner had erased is recognised by hashes of its numbers and names, and every collector asks here
before it stores or sends anything. The Worker holds the list (``server/fleet/do-not-collect.ts``, the same
rule; ``tests/fixtures/fleet/do-not-collect/cases.json`` keeps the two equal). ``sync`` copies it to
``<FLEET_VAR>/<region>/do-not-collect.json`` (0600), or to ``$SKIPPERCAST_DO_NOT_COLLECT`` when set, and sends
back what the Worker lacks, so the box's copy also survives a restore of the database.

**No list, no collecting.** ``load`` raises when the file is missing or unreadable: a collector that cannot
tell stores nothing. The half-hourly ``fleet-ais`` job (``ais process``) fetches it.

The rule: a listed vessel id, document number, state registration, hull id, MMSI or call sign refuses a row. A
listed name refuses it too, unless the row carries a document number or hull id and the listed boat has one on
the list as well: then it is another boat with the same name.

An erase goes by the same list but may delete nothing on a guess (``whose``). An entry is ``[kind, subject, confirmed]``: ``confirmed`` says that a
person knows this radio number, call sign, registration or name to be only this boat's. Without it, as in an old copy of the list, it deletes
nothing. Only the Worker's list can say so; whether a row is refused does not depend on it. It is said of that boat only: a fourth value holds the
other erased boats with the same number or name, each with the answer of its own erase, and all of them must say so (``_agreed``). An entry of the
kind "shared" refuses nothing: a boat that is not erased had the number too, and the entry only keeps the open answer of the erased one.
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
from typing import Any, Callable, Iterable, Iterator, Mapping
from urllib.parse import unquote, urlsplit

from .normalize import name_norm, roman_to_int

__all__ = ["DoNotCollect", "DoNotCollectError", "KINDS", "add", "current", "guard", "key", "list_path", "load", "load_any", "screen",
           "screen_body", "sync"]

ENV = "SKIPPERCAST_DO_NOT_COLLECT"
BY_HAND = "erase-by-hand.json"   # in the region's folder: what only a person can decide
KINDS = ("vessel", "doc", "reg", "hin", "mmsi", "cs", "name", "operator", "shared")
DOCUMENTED, PERMANENT = ("doc", "reg", "hin"), ("doc", "hin")
OWN, PASSING = ("vessel", *PERMANENT), ("mmsi", "cs", "reg")   # what stays with a boat for good, and what can pass to another one
STRONG = (*DOCUMENTED, "vessel", "mmsi", "cs")
SCHEMA_VERSION = 1
MAX_NAME = 120   # characters of a boat's name in the registry (server/fleet/registry.ts vessel.upsert)
_HEX32, _SLUG = re.compile(r"[0-9a-f]{32}"), re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)+")
_CODE, _URL = re.compile(r"[A-Za-z0-9 .-]{3,24}"), re.compile(r"https?://\S+")
_LINK, _PART = re.compile(r"https?://(?:(?!https?://)[^\s<>\"'|])+"), re.compile(r"[^/?&=#]+")
_WORD = re.compile(r"[^\W_]+(?:['’][^\W_]+)*")
# What a boat sells, not what one is called: "Full day", "1/2 Day AM", "Overnight trip".
_TRIP = re.compile(r"(?:(?:full|half|three[ -]quarter|multi|3/4|1/2|\d+(?:\.\d+)?)[ -]?(?:day|hour|hr)s?|overnight|twilight trip)(?: (?:am|pm|trip|charter))*", re.I)
_NUMERAL = re.compile(r"(?:[ivx]+|\d+|jr)", re.I)
# A row's fields that say which boat it is, by kind (registry ops, candidates' keys, snapshots, statics).
_FIELDS = {"doc": ("uscg_doc", "official_number", "official_no"), "reg": ("state_reg",), "hin": ("hull_id", "hin"), "mmsi": ("mmsi",), "cs": ("call_sign", "ais_call_sign", "callsign"),
           "vessel": ("vessel_id",)}
_NAMES = ("name", "name_norm", "boat", "boat_name", "vessel_name", "ais_name", "alias", "alias_norm", "substitute_vessel")
# Words beside a name that are not part of it ("aboard the Sea Example"), words that say a boat follows, and words that make it a firm's name.
_BESIDE = frozenset("a aboard also and are as at beside board by for from has i in is it nor of off on or our out party ran the then to today trip was were when while with yesterday".split())
_BOAT = frozenset("aboard boat captain capt fv mv v vessel".split())
_FIRM = frozenset("adventures charter charters fishing inc landing llc sportfishers sportfishing".split())


NAMES = frozenset(_NAMES)


def is_trip(name: Any) -> bool:
    """True for the name of a kind of trip ("Full day"), which no boat is called."""
    return isinstance(name, str) and bool(_TRIP.fullmatch(name.strip()))


NUMBERS = frozenset(f for fields in _FIELDS.values() for f in fields)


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


def sign(kind: str, value: Any) -> tuple[str, str]:
    """A number or a name as ``whose`` looks for it among those another boat has too."""
    return kind, _normal(kind, str(value))


def _unslug(part: str) -> str:
    """A part of an address as words: "sea-example.php" is "sea example"."""
    return re.sub(r"[-_+]", " ", re.sub(r"\.\w{2,5}$", "", unquote(part)))


def _said(text: str) -> list[str]:
    """The names that a whole value can be: the parts of an address, a site's name for a boat as words, or the text itself."""
    if _URL.fullmatch(text):
        parts = urlsplit(text)
        return [_unslug(p) for p in re.split(r"[/?&=#]", f"{parts.path}?{parts.query}") if p]
    return [text.replace("-", " ") if _SLUG.fullmatch(text) else text]


_norm = lru_cache(maxsize=200_000)(name_norm)   # the words of a page come again and again


def _phrases(words: list[str], i: int) -> list[str]:
    """The comparison form of words i, i to i+1, and so on, as far as one name may reach."""
    out, before, length, first = [], "", -1, int(words[i].lower() == "the")   # a leading "the" is not part of the name
    for n, word in enumerate(words[i:i + MAX_NAME]):
        length += len(word) + 1
        if length > MAX_NAME:
            break
        plain = _norm(word[:-2] if word.endswith(("'s", "’s")) else word)
        number = roman_to_int(plain) if n > first else None   # a numeral at the end: "Sea Example II" is SEAEXAMPLE2
        out.append(before + (plain if number is None else str(number)))
        before += _norm(word) if n >= first else ""
    return out


def chunks(page: str) -> set[str]:
    """The texts and links of a page."""
    parts = {c.strip(" #*-\t") for c in re.split(r"[<>\"\n\r|]+|(?<=[\s=])'|'(?=[\s/>])", page)}
    return {"https://x" + c if c.startswith("/") else c for c in parts if c}


def _opened(value: Any) -> Any:
    """What a text holds as JSON (a column of a table), else the value."""
    try:
        return json.loads(value) if isinstance(value, str) and value.lstrip()[:1] in ("[", "{") else value
    except ValueError:
        return value


def _fact(row: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    """What a fact row says, as fields: its value under its field, and beside it the numbers of a radio's fact ({mmsi, value}) or of a licence."""
    if not isinstance(row.get("field"), str):
        return []
    value, field = _opened(row.get("value", row.get("value_json"))), re.sub(r"^(?:boat\.)?(?:ais\.)?", "", row["field"])
    if not isinstance(value, Mapping):
        return [{field: value.strip('"') if isinstance(value, str) else value}]
    return [{k: value.get(k) for k in ("mmsi", "call_sign")}, {field: value.get("value")}]


def _firsts(who: Mapping[str, list[str]]) -> dict[str, str | None]:
    return {kind: next(iter(values), None) for kind, values in who.items()}


Entry = tuple[Any, ...]   # kind, subject, confirmed, and {subject: 1 or 0} of other erased boats that have it too


def _entry(value: Iterable[Any]) -> Entry:
    """An entry of the list. An old one has no third value: nobody has confirmed it."""
    kind, subject, *said = value
    return kind, subject, said[:1] == [True], *(said[1:2] if said[1:2] != [{}] else [])


def _boats(entry: Entry) -> dict[str, bool]:
    """Every erased boat that has a listed number or name, and whether it was confirmed in that boat's erase."""
    return {entry[1]: entry[2], **{s: yes == 1 for s, yes in (entry[3] if len(entry) > 3 else {}).items()}}


def _agreed(entry: Entry) -> bool:
    return all(_boats(entry).values())


def _joined(mine: Entry | None, theirs: Entry | None) -> Entry:
    """Two copies of an entry as one: every boat of both, on the list when either is. Only ``theirs`` says what is confirmed, so a boat that it lacks is not."""
    kind, subject, *_ = theirs or mine
    kind = mine[0] if mine and kind == "shared" else kind
    boats = {**dict.fromkeys(_boats(mine) if mine else (), False), **(_boats(theirs) if theirs else {})}
    own = boats.pop(subject)
    return (kind, subject, own, *([{s: int(yes) for s, yes in boats.items()}] if boats else []))


class DoNotCollect:
    def __init__(self, keys: Mapping[str, Iterable[str]] = {}):
        self.keys = {k: _entry(v) for k, v in keys.items()}
        self.learned: dict[str, Entry] = {}   # never confirmed
        self._kinds: dict[str, set[str]] = {}
        self.watched: frozenset[int] = frozenset()   # for an erase: radio numbers matched to another boat in the registry
        self.shared: set[tuple[str, str]] = set()   # for an erase: numbers and names (``sign``) that a record in the files looked at gives to another boat
        self.radios: set[str] = set()   # for an erase: every radio number in those files
        self.gives: set[str] = set()   # for an erase: radio numbers in records that say the boat
        self.clean: set[tuple[Path, int, int]] = set()   # for an erase: texts of this run in which nothing was found
        self.blind = False   # for an erase: a file could not be read, so nobody knows what it gives to another boat
        self.unread: set[Path] = set()   # for an erase: those files
        self.by_hand: dict[Path, int] = {}   # for an erase: files with places a person has to decide, and how many
        self.changed: dict[Path, tuple[int, list[int]]] = {}   # for an erase: files that lost only the name, for a person to see: places and lines
        self.noting: Callable[[Path], None] | None = None   # for an erase: puts such a file on the person's list before it changes
        for entry in self.keys.values():
            for subject in _boats(entry):
                self._kinds.setdefault(subject, set()).add(entry[0])

    def __bool__(self) -> bool:
        return bool(self.keys)

    def _subject(self, kind: str, value: Any) -> str | None:
        if value is None or value == "" or not self.keys or not _normal(kind, str(value)):
            return None
        found = self.keys.get(key(kind, str(value))) or self.learned.get(key(kind, str(value)))
        return found[1] if found and found[0] == kind else None

    def _namesake(self, name: Any, who: Callable[[str], Any]) -> bool:
        """Whether a record with this listed name is another boat's: it has a document or hull number, and so has every listed boat of that name."""
        entry = self.keys.get(key("name", str(name))) or self.learned[key("name", str(name))]
        return any(who(k) and all(k in self._kinds.get(s, ()) for s in _boats(entry)) for k in PERMANENT)

    def _name(self, plain: str) -> Entry | None:
        """The entry of a name that is in its comparison form already."""
        digest = hashlib.sha256(f"do-not-collect|name|{plain}".encode()).hexdigest() if plain and self.keys else ""
        found = self.keys.get(digest) or self.learned.get(digest)
        return found if found and found[0] == "name" else None

    def confirmed(self, kind: str, value: Any) -> bool:
        """Whether a person said of every erased boat with this listed number or name that it is only that boat's."""
        return bool(self._subject(kind, value)) and _agreed(self.keys.get(key(kind, str(value)), ("", "", False)))

    def _sure(self, signs: Iterable[tuple[str, Any]]) -> bool:
        """Whether a person confirmed one of these listed numbers or names, and every file can be read and gives none of them to another boat."""
        signs = list(signs)
        return not self.blind and any(self.confirmed(*s) for s in signs) and not any(sign(*s) in self.shared for s in signs)

    def refuses(self, *, names: Iterable[str | None] = (), **who: Any) -> bool:
        """True when a row about this boat may not be kept. ``who`` holds values by kind (``doc``, ``mmsi``, ...)."""
        subject = next((s for k in PERMANENT if (s := self._subject(k, who.get(k)))), None)
        if subject:   # a new number or name beside a listed document or hull number is that boat's too; beside a registration it can be another's
            for kind, value in [*((k, who.get(k)) for k in STRONG), *(("name", n) for n in names)]:
                if value and _normal(kind, str(value)) and key(kind, str(value)) not in self.keys:
                    self.learned[key(kind, str(value))] = (kind, subject, False)
            return True
        if any(self._subject(k, who.get(k)) for k in STRONG):
            return True
        return any(self._subject("name", n) and not self._namesake(n, who.get) for n in names)

    def _another(self, who: Mapping[str, list[str]], names: Iterable[str | None]) -> bool:
        """Whether a row says another boat beside a listed number that can pass: an id, document, hull number or registration that the list lacks,
        a radio the registry has matched to another boat, or another name."""
        return any(not self._subject(k, v) for k in (*OWN, "reg") for v in who[k]) or any(map(self.is_watched, who["mmsi"])) or any(
            n and not is_trip(n) and not self._subject("name", n) for n in names)

    def _proved(self, who: Mapping[str, list[str]]) -> bool | None:
        """Whether a number that stays with a boat for good says the listed one: None when none does, False when a second one of that kind says another."""
        sure = [k for k in OWN if any(self._subject(k, v) for v in who[k])]
        return all(self._subject(k, v) for k in sure for v in who[k]) if sure else None

    def is_watched(self, radio: Any) -> bool:
        """True for a radio number that the registry has matched to another boat."""
        return str(radio or "").isdigit() and int(radio) in self.watched and not self._subject("mmsi", radio)

    def refuses_row(self, row: Mapping[str, Any]) -> bool:
        """``refuses`` for a dict with the usual field names; a candidate's ``keys`` and ``facts`` count too."""
        if not self.keys:
            return False
        who, names = self._identity(row)
        return self.refuses(names=names, **_firsts(who))

    @staticmethod
    def _identity(row: Mapping[str, Any], fields: tuple[str, ...] = _NAMES) -> tuple[dict[str, list[str]], list[str]]:
        """Everything a row says about which boat it is, in its own fields, its ``keys`` and every one of its ``facts``: all values of each kind, and all names."""
        keys, more = _opened(row.get("keys")), _opened(row.get("facts"))
        facts = [row, *(f for f in (more if isinstance(more, list) else ()) if isinstance(f, Mapping))]   # a fact row says one field of a vessel
        held = [*([keys] if isinstance(keys, Mapping) else []), row, *(said for f in reversed(facts) for said in _fact(f))]

        def said(known: Iterable[str]) -> list[Any]:
            return [v for f in known for h in held for v in (h.get(f) if isinstance(h.get(f), list) else [h.get(f)]) if v not in (None, "") and not isinstance(v, (Mapping, list))]
        who = {kind: list(dict.fromkeys(map(str, said(known)))) for kind, known in _FIELDS.items()}
        if not who["vessel"] and row.get("id") and (row.get("op") == "vessel.upsert" or _HEX32.fullmatch(str(row["id"]))):
            who["vessel"] = [str(row["id"])]
        return who, list(dict.fromkeys(n for n in said(fields) if isinstance(n, str) and n.strip()))

    def whose(self, row: Mapping[str, Any]) -> str | None:
        """THE ONE PLACE that says what proves a record on our computer to be a listed boat's own. Everything in an erase that deletes asks here
        (do-not-collect.ts ``whose`` is the same for the database). "listed", so it may go, is only a record with

        1. the boat's vessel id, document or hull number, when no second one of that kind stands beside it: these stay with a boat for good
           (or the id of an operator who had no other boat);
        2. its radio number, call sign or state registration, or its name and no number at all, that a person confirmed to be only this boat's
           (``confirmed``), when nothing says another boat beside it: not the record (``_another``), and none of the files looked at (``shared``,
           what a record gives to another boat or another name).

        Everything else that says the boat stays as it is, and a person looks at it. "mixed": another boat's id, number or name stands beside the
        listed number. "ask": nobody has confirmed it, or any other doubt. "other": it is another boat's, or a namesake's. None: it says no boat.
        Texts, fields nobody knows and the names of files are not searched for another boat: that is what his word is for."""
        who, names = self._identity(row, _NAMES[:-1])   # a substitute boat is only mentioned
        if row.get("subject_id") and not row.get("vessel_id"):   # a review says its boat that way
            who["vessel"] = [str(row["subject_id"])]
        if (proved := self._proved(who)) is not None:
            if proved:
                self.refuses(names=names, **_firsts(who))   # what stands beside a listed document or hull number is learned
            return "listed" if proved else "mixed"
        if hits := [(k, v) for k in PASSING for v in who[k] if self._subject(k, v)]:
            return "mixed" if self._another(who, names) else "listed" if self._sure(hits) else "ask"
        subjects, numbers = [s for n in names if (s := self._subject("name", n))], any(who.values())
        if not numbers and self._subject("operator", row.get("id")):
            return "listed"
        if not numbers and self._subject("operator", row.get("operator_id")):
            return "ask" if len(subjects) < len(names) else "listed"
        if not subjects:
            return "other" if numbers or names else None
        if any(map(self.is_watched, who["mmsi"])) or all(self._namesake(n, who.get) for n in names if self._subject("name", n)):
            return "other"
        names = [n for n in names if not is_trip(n)]
        return "listed" if not numbers and len(subjects) == len(names) and self._sure(("name", n) for n in names) else "ask"

    def note(self, row: Mapping[str, Any]) -> None:
        """Before an erase judges anything: what this record says about numbers and names that can pass to another boat."""
        who, names = self._identity(row, _NAMES[:-1])
        if row.get("subject_id") and not who["vessel"]:
            who["vessel"] = [str(row["subject_id"])]
        self.radios.update(who["mmsi"])
        if proved := self._proved(who):
            self.refuses(names=names, **_firsts(who))
        elif self._another(who, names):
            self.shared |= {sign(k, v) for k in PASSING for v in who[k]}
            if any(who[k] for k in (*OWN, "reg")) or any(map(self.is_watched, who["mmsi"])):   # a namesake
                self.shared |= {sign("name", n) for n in names if self._subject("name", n)}
            return
        if proved or any(self._subject(k, v) for k in PASSING for v in who[k]):
            self.gives |= set(who["mmsi"])

    def radio(self, mmsi: Any) -> str:
        """Whose a radio number is, with nothing beside it. One the list lacks, in a record that says the boat, is for a person to decide."""
        if self._subject("mmsi", mmsi) or str(mmsi) in self.gives:
            return "listed" if self._sure([("mmsi", mmsi)]) and not self.is_watched(mmsi) else "ask"
        return "other"

    def proves_nothing(self, value: Any) -> bool:
        """True for a listed number or name (``whole``) by which nothing may go: nobody has confirmed it, or a file says, or can say, that another boat
        has the number too."""
        text = str(value).strip()
        if any(self._subject(k, text) for k in (*OWN, "operator")):
            return False
        hits = [(k, text) for k in PASSING if self._subject(k, text)]
        return not self._sure(hits or [("name", n) for n in _said(text)])

    def names_of(self, row: Mapping[str, Any]) -> frozenset[str]:
        return frozenset(_normal("name", n) for n in self._identity(row, _NAMES[:-1])[1])

    def whole(self, value: Any) -> str | None:
        """"number" or "name" when the whole value is a listed one, or is the address of a listed boat's page ("page")."""
        text = str(value).strip()
        if not self.keys or value is None or isinstance(value, (bool, float)) or not text:
            return None
        if isinstance(value, int):
            return "number" if re.fullmatch(r"\d{9}", text) and self._subject("mmsi", text) else None
        if _URL.fullmatch(text):
            return "page" if any(self._subject("name", n) for n in _said(text)) else None
        if _HEX32.fullmatch(text):
            return "number" if self._subject("vessel", text) else None
        if len(text) > 120:
            return None
        if self._subject("operator", text) or _CODE.fullmatch(text) and any(c.isdigit() for c in text) and any(self._subject(k, text) for k in STRONG[:3] + STRONG[4:]):
            return "number"
        return "name" if any(self._subject("name", n) for n in _said(text)) else None

    def found(self, text: str, proof: bool = False) -> list[tuple[int, int, bool]]:
        """Every place where whole words of a text of any length are a listed name, number or page: start, end, and whether that is certain.

        Not certain: the words can be part of a longer name ("New Sea Example", "Sea Example Too"), or are one word, which can be a common
        one. "Sea Example II" and "Sea Example Sportfishing" are another boat and a firm, and are not found. ``proof``: for an erase, one that
        proves nothing is not certain either."""
        if not self.keys:
            return []
        # In an address only the part that is the name: the rest can say another boat.
        out = [(m.start() + p.start(), m.start() + p.end(), not proof or self._sure([("name", _unslug(p.group()))])) for m in _LINK.finditer(text) for p in list(_PART.finditer(m.group().rstrip(").,;")))[2:]
               if self._subject("name", _unslug(p.group()))]
        pages = list(out)
        words = [(m.group(), m.start(), m.end()) for m in _WORD.finditer(text) if not any(a <= m.start() < b for a, b, _ in pages)]
        cased, spoken = any(c.islower() for c in text) and any(c.isupper() for c in text), [w for w, _, _ in words]

        def gap(i: int) -> str:
            """What stands before word i, when that can hold one name together: blanks, or one hyphen ("sea-example-ii"); else ''."""
            between = text[words[i - 1][2]:words[i][1]] if 0 < i < len(words) else ""
            return between if re.fullmatch(r"[ \t]+|[-_]", between) else ""

        def joins(word: str, between: str) -> bool:
            if not between or word[0].isdigit():
                return False
            return between in "-_" or word.lower() not in _BESIDE | _BOAT and (word[0].isupper() or not cased)
        i = 0
        while i < len(words):
            step, names = 1, _phrases(spoken, i) if words[i][0].lower() != "the" else []   # "the" is not part of a name
            for n in range(len(names), 0, -1):
                named = self._name(names[n - 1])
                if n > 3 and not named:
                    continue
                start, end = words[i][1], words[i + n - 1][2]
                phrase = re.sub(r"['’]s$", "", " ".join(w for w, _, _ in words[i:i + n]))   # "the Sea Example's crew"
                plain = _plain(phrase)
                if n <= 3 and len(plain) >= 6 and any(c.isdigit() for c in plain) and any(
                        self._subject(k, phrase) for k in ("doc", "reg", "hin", "cs", *(("mmsi", "vessel") if n == 1 else ()))):
                    out.append((start, end, not (proof and self.proves_nothing(phrase))))
                elif named:
                    ahead, behind = gap(i), gap(i + n)
                    before, after = words[i - 1][0] if ahead else "", words[i + n][0] if behind else ""
                    last = not gap(i + n + 1)
                    numeral = bool(_NUMERAL.fullmatch(after)) and not (after.isdigit() and len(after) > 1)
                    if numeral and (last or len(after) > 1) or after.lower() in _FIRM and (behind in "-_" or after[0].isupper() or not cased):
                        step = n + 1
                        break
                    said = words[i - 2][0] if before.lower() == "the" and gap(i - 1) else before   # "aboard the Halibut"
                    alone = n == 1 and said.lower() not in _BOAT and text.strip() != phrase
                    if alone and cased and phrase[0].islower():
                        break   # a common word
                    out.append((start, end, not (numeral or alone or joins(before, ahead) or joins(after, behind) or proof and not self._sure([("name", phrase)]))))
                else:
                    continue
                step = n
                break
            i += step
        return sorted(out)

    def mentions(self, value: Any) -> bool:
        """True when a value holds a listed id, number or name, a listed boat's page address, or prose that names it."""
        if isinstance(value, Mapping):
            return any(self.mentions(k) or self.mentions(v) for k, v in value.items())
        if isinstance(value, (list, tuple)):
            return any(map(self.mentions, value))
        return bool(self.whole(value)) or isinstance(value, str) and not _URL.fullmatch(value.strip()) and (self._prose(value) or any(sure for _, _, sure in self.found(value)))

    def _prose(self, text: str) -> bool:
        """A name inside a sentence. A short label is not prose: "Example II" and "Example Sportfishing" are not "Example"."""
        words = [m.group() for m in _WORD.finditer(text)]
        if len(words) < 6:
            return False
        for i in range(len(words)):
            for n, name in enumerate(_phrases(words, i), 1):
                if self._name(name) and not (n == 1 and len(words[i]) < 8) and not _NUMERAL.fullmatch("".join(words[i + n:i + n + 1])):
                    return True
        return any(self._subject(k, w) for w in words if len(w) >= 7 and any(c.isdigit() for c in w) for k in ("mmsi", "doc", "reg", "hin", "cs", "vessel"))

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
        return any(map(self.mentions, chunks(body.decode("utf-8", "replace"))))


# ---------------------------------------------------------------- the file

def list_path(region: str, var: Path | None = None) -> Path:
    from .runs import fleet_var
    override = os.environ.get(ENV, "").strip()
    return Path(override).expanduser() if override else Path(var if var is not None else fleet_var()) / region / "do-not-collect.json"


def _parse(doc: Any) -> dict[str, Entry]:
    keys = doc.get("keys") if isinstance(doc, dict) and doc.get("schema_version") == SCHEMA_VERSION else None
    if not isinstance(keys, dict) or not all(re.fullmatch(r"[0-9a-f]{64}", k) and isinstance(v, (list, tuple)) and len(v) in (2, 3, 4) and v[0] in KINDS
                                             and isinstance(v[1], str) and v[1] and all(isinstance(x, bool) for x in v[2:3])
                                             and all(isinstance(x, dict) and set(x.values()) <= {0, 1} for x in v[3:]) for k, v in keys.items()):
        raise DoNotCollectError("the do-not-collect list is unreadable: nothing is collected until it is fetched again")
    return {k: _entry(v) for k, v in keys.items()}


def load(region: str, var: Path | None = None) -> DoNotCollect:
    """The box's copy of the list; raises when there is none (module docstring)."""
    path = list_path(region, var)
    try:
        return DoNotCollect(_parse(json.loads(path.read_text(encoding="utf-8"))))
    except DoNotCollectError:
        raise
    except (OSError, ValueError):
        raise DoNotCollectError(f"no do-not-collect list at {path}: nothing is collected without it; "
                                "the next fleet-ais job fetches it") from None


def load_any() -> DoNotCollect:
    """The list for a collector that has no fleet region (the daily feed). There is one list for all regions; the copies are joined."""
    from .runs import fleet_var
    if os.environ.get(ENV, "").strip():
        return load("")
    regions = sorted(p.parent.name for p in fleet_var().glob("[A-Z][A-Z]/do-not-collect.json"))
    out: dict[str, Entry] = {}
    for region in regions:
        out.update({k: _joined(out.get(k), v) for k, v in load(region).keys.items()})
    return DoNotCollect(out) if regions else load("XX")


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


def add(region: str, keys: Mapping[str, Iterable[Any]], var: Path | None = None, whole: bool = False) -> dict[str, Entry]:
    """Join keys with the box's copy (0600), which only ever grows, in keys and in the boats of each; the whole copy. Whether a key is confirmed
    is what was said last. ``whole``: this is the Worker's whole list, so what it lacks nobody has confirmed."""
    from .ingest import _atomic_output
    path = list_path(region, var)
    with _locked(path):
        mine = _parse(json.loads(path.read_text(encoding="utf-8"))) if path.is_file() else {}
        said = {k: _entry(v) for k, v in keys.items()}
        merged = {k: _joined(mine.get(k), said.get(k)) if whole or k in said else mine[k] for k in {**mine, **said}}
        if merged != mine or not path.is_file():
            with _atomic_output(path, lambda fd: os.fdopen(fd, "w", encoding="utf-8")) as handle:
                json.dump({"schema_version": SCHEMA_VERSION, "keys": {k: list(v) for k, v in sorted(merged.items())}}, handle)
            os.chmod(path, 0o600)
    return merged


def by_hand(path: Path, *, files: list[dict] | None = None, radios: Iterable[int] = (), matched: Iterable[int] = ()) -> frozenset[int]:
    """The person's list (0600): ``files`` takes the place of the files on it, ``radios`` are added. The radio numbers on it.

    A number is one that sends a listed name and is matched to no boat: this boat, or another one with the same name. It goes off the
    list when the registry has ``matched`` it to a boat. A list that cannot be read stops the caller; it is never written over."""
    from .ingest import _atomic_output
    radios = set(radios)
    if files is None and not radios:
        return _by_hand_radios(path)[1]
    with _locked(path):
        doc, known = _by_hand_radios(path)
        new = {"schema_version": 1, "files": doc.get("files", []) if files is None else files, "radios": sorted((known | radios) - set(matched))}
        if not new["files"] and not new["radios"]:
            path.unlink(missing_ok=True)
        elif new != doc:
            with _atomic_output(path, lambda fd: os.fdopen(fd, "w", encoding="utf-8")) as handle:
                json.dump(new, handle, indent=1, ensure_ascii=False)
            os.chmod(path, 0o600)
    return frozenset(new["radios"])


def files_by_hand(path: Path) -> list[dict]:
    """The files on the person's list. A list that cannot be read stops the caller."""
    files = _by_hand_radios(path)[0].get("files", [])
    if not isinstance(files, list) or not all(isinstance(f, dict) and isinstance(f.get("path"), str) for f in files):
        raise DoNotCollectError(f"the list for a person is unreadable: {path}")
    return files


def _by_hand_radios(path: Path) -> tuple[dict, frozenset[int]]:
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        return doc, frozenset(int(m) for m in doc.get("radios", []))
    except FileNotFoundError:
        return {}, frozenset()
    except (AttributeError, TypeError, ValueError):
        raise DoNotCollectError(f"the list for a person is unreadable: {path}") from None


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

    Keys, and the boats of a key, are only ever added: after a restore the database has fewer than the box, and the box's are the right ones. Which
    are confirmed only the Worker's list says, so what it lacks is not, and it is sent back without a word on that."""
    reply = worker.get("do-not-collect")
    theirs = _parse(reply)
    keys, missing = add(region, theirs, var, whole=True), {}
    for k, entry in keys.items():
        if lacks := [s for s in _boats(entry) if k not in theirs or s not in _boats(theirs[k]) or entry[0] != theirs[k][0]]:
            missing[k] = [entry[0], lacks[0], *([False, dict.fromkeys(lacks[1:], 0)] if lacks[1:] else [])]
    if missing:
        worker.post("do-not-collect", {"keys": missing})
    return DoNotCollect(keys), list(reply.get("open") or [])
