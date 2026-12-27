"""Every combination of two boats and one number or name that both can have, on our own computer (``fleet/erase.py``, ``fleet/do_not_collect.py``).

``tests/test_fleet_erase_walk.mjs`` walks the same space for the Worker. Here the Worker's list and this computer's copy are the same, or either is
older, for each boat's answer by itself; and boat B, when it is not erased, has the number in every kind of row, in a JSON file and in a table.
``oracle`` says what must hold, in the words of the product rule and of nothing in the code. Made-up boats in temporary folders only.
"""
from __future__ import annotations

from itertools import product
import json
from pathlib import Path
import sqlite3

import pytest

from skippercast.fleet import do_not_collect as dnc, erase
from skippercast.fleet.ops import id32
from tests._support import FIXTURES

AT = "2026-10-05T09:00:00.000Z"
BOATS = ({"id": id32("boat a"), "name": "Quiet Harbor", "doc": "9900001", "subject": "subject-example-01"}, {"id": id32("boat b"), "name": "Blue Lantern", "doc": "9900002", "subject": "subject-example-02"})
X = {"mmsi": ("mmsi", "366999001"), "cs": ("call_sign", "WZZ9901"), "reg": ("state_reg", "CF1234ZZ"), "name": ("name", "Sea Example")}   # by kind: the field, and the number or name the walk is about
PLACES = ("vessel", "fact", "nested fact", "change", "review", "watch", "trip", "alias")
ANSWERS = (None, 0, 1)   # not on that copy, open, confirmed


def oracle(boats):
    """What must be true, PRODUCT 17.4. Of each boat: is it ``erased``, does it have X (``has``), did the person who erased it say that X is only its (``yes``)."""
    having = [b for b in boats if b["has"]]
    return {"own rows go": [b["erased"] for b in boats],   # 1 and 4
            "loose rows go": bool(having) and all(b["erased"] and b["yes"] for b in having),   # 2
            "refused": any(b["erased"] for b in having),   # 3
            "answers": sorted((n, bool(b["yes"])) for n, b in enumerate(boats) if b["has"] and b["erased"])}   # 6: no yes that nobody gave, no no lost


class Worker:
    """The Worker's list as its own code keeps it (tests/test_fleet_erase_walk.mjs): a job adds keys and boats, never a yes."""

    def __init__(self, keys):
        self.keys, self.stores = keys, list(erase.STORES)

    def get(self, _path):
        return {"schema_version": 1, "keys": json.loads(json.dumps(self.keys)), "open": [{"erasure_id": "e", "store": s, "due_at": AT, "regions": ["CA"]} for s in self.stores]}

    def post(self, path, body):
        if path == "erasures":
            return {"done": 0}
        for key, (kind, subject, *more) in body["keys"].items():
            assert more in ([], [False, more[-1] if more else None]) and not any((more[1:] or [{}])[0].values()), "a job cannot confirm"
            have = self.keys.setdefault(key, [kind, subject, False])
            others = have[3] if len(have) > 3 else {}
            others.update({s: 0 for s in (subject, *(more[1:] or [{}])[0]) if s != have[1] and s not in others})
            self.keys[key] = [*have[:3], *([others] if others else [])]
        return {}


def entries(kind, answers):
    """A copy of the list: X with each boat's answer, and the id and document number of each boat that is on it."""
    known = [(b["subject"], bool(a)) for b, a in zip(BOATS, answers) if a is not None]
    out = {dnc.key(k, b[f]): [k, b["subject"], False] for b, a in zip(BOATS, answers) if a is not None for k, f in (("vessel", "id"), ("doc", "doc"))}
    if known:
        out[dnc.key(kind, X[kind][1])] = ["name" if kind == "name" else kind, *known[0], *([{s: int(yes) for s, yes in known[1:]}] if known[1:] else [])]
    return out


def row_of(boat, kind, place):
    """X in a row of the boat, as the collectors write it: a row for a JSON file, and the table with its columns."""
    (field, value), vessel = X[kind], {"vessel_id": boat["id"]}
    if place == "vessel":
        return {"op": "vessel.upsert", "id": boat["id"], "name": boat["name"], field: value}, ("fleet_vessels", {"id": boat["id"], "slug": "s", "name": boat["name"], field: value})
    if place in ("fact", "nested fact"):
        name, held = (field, value) if place == "fact" else ("boat.state_reg", value) if kind == "reg" else ("ais." + field, {"mmsi": value} if kind == "mmsi" else {"mmsi": "366999012", "value": value})
        return {"op": "fact.upsert", **vessel, "field": name, "value_json": held}, ("fleet_vessel_facts", {**vessel, "field": name, "value_json": json.dumps(held)})
    if place == "change":
        return {"op": "change.record", **vessel, "kind": "x", "before_json": {field: value}, "after_json": {field: None}}, ("fleet_changes", {**vessel, "kind": "x", "before_json": json.dumps({field: value}), "after_json": json.dumps({field: None})})
    if place == "review":
        return {"op": "review.open", "subject_id": boat["id"], "kind": "x", "candidate_json": {field: value}}, ("fleet_reviews", {"subject_id": boat["id"], "kind": "x", "candidate_json": json.dumps({field: value})})
    if place == "watch":
        row = {**vessel, "mmsi": value if kind == "mmsi" else "366999012", "status": "watched", "ais_name": value if kind == "name" else None, "ais_call_sign": value if kind == "cs" else None}
        return (row, ("fleet_ais_watch", row)) if kind != "reg" else None
    if place == "trip":
        return ({**vessel, "mmsi": value, "departed_at": AT}, ("fleet_trips", {**vessel, "mmsi": value, "departed_at": AT})) if kind == "mmsi" else None
    return ({"op": "alias.upsert", **vessel, "alias": value, "alias_norm": "SEAEXAMPLE"}, ("fleet_aliases", {**vessel, "alias": value, "alias_norm": "SEAEXAMPLE"})) if kind == "name" else None


def fill(root: Path, kind, theirs=None, table=False):
    """Rows of each boat, rows that say X and no boat, and ``theirs``, the row that gives X to boat B."""
    folder, (field, value) = root / "CA" / "inputs", X[kind]
    folder.mkdir(parents=True, exist_ok=True)
    own = [[{"vessel_id": b["id"], "length_ft": 40}, {"uscg_doc": b["doc"], "count": 2}] for b in BOATS]
    for name, rows in (("a.json", own[0]), ("b.json", own[1]), ("loose.json", [{"boat" if kind == "name" else field: value, "count": 1}])):
        (folder / name).write_text(json.dumps(rows), encoding="utf-8")
    (folder / "loose.txt").write_text(f"They went aboard {value}\n", encoding="utf-8")
    if theirs and not table:
        (folder / "theirs.json").write_text(json.dumps([theirs[0]]), encoding="utf-8")
    if theirs and table:
        name, row = theirs[1]
        db = sqlite3.connect(folder / "theirs.sqlite")
        db.execute(f"CREATE TABLE {name}({', '.join(f'{c} TEXT' for c in row)})")
        db.execute(f"INSERT INTO {name} VALUES({', '.join('?' * len(row))})", tuple(row.values()))
        db.commit()
        db.close()
    return theirs


def left(root: Path, theirs, table):
    folder = root / "CA" / "inputs"
    rows = lambda name: json.loads((folder / name).read_text()) if (folder / name).exists() else []
    if theirs and table:
        with sqlite3.connect(folder / "theirs.sqlite") as db:
            kept = db.execute(f"SELECT * FROM {theirs[1][0]}").fetchall() == [tuple(theirs[1][1].values())]
        db.close()
    else:
        kept = not theirs or rows("theirs.json") == [theirs[0]]
    return {"own": [len(rows("a.json")), len(rows("b.json"))], "loose": [len(rows("loose.json")), int(erase.GONE not in (folder / "loose.txt").read_text())], "theirs": kept}


def walk(root: Path, monkeypatch, kind, worker, box, theirs, table, label) -> list[str]:
    """One combination, first with the erase's jobs open and then, with nobody's erase, on files that a backup brought back."""
    monkeypatch.setenv("SKIPPERCAST_FLEET_VAR", str(root))
    monkeypatch.delenv(dnc.ENV, raising=False)
    monkeypatch.delenv("SKIPPERCAST_FLEET_ARCHIVE", raising=False)
    boats = [{"erased": w is not None or b is not None, "has": w is not None or b is not None, "yes": w == 1} for w, b in zip(worker, box)]
    if theirs:
        boats[1]["has"] = True
    want, server, wrong, k = oracle(boats), Worker(entries(kind, worker)), [], dnc.key(kind, X[kind][1])
    dnc.add("CA", {})
    (root / "CA" / "do-not-collect.json").write_text(json.dumps({"schema_version": 1, "keys": entries(kind, box)}), encoding="utf-8")
    for when in ("erase", "restored"):
        fill(root, kind, theirs, table) if not (theirs and table and when == "restored") else fill(root, kind)
        erase.run("CA", server, settle=0, everything=when == "restored")
        server.stores = []
        got, listed = left(root, theirs, table), dnc.load("CA")
        said = [sorted((n, bool(yes)) for _, s, first, *more in [keys[k]] for n, b in enumerate(BOATS) for t, yes in {s: first, **(more or [{}])[0]}.items() if t == b["subject"]) if k in keys else [] for keys in (listed.keys, server.keys)]
        # A new document number makes a row a namesake's only when every listed boat of that name has one: both have.
        for sentence, is_, should in ((1, got["own"], [0 if gone else 2 for gone in want["own rows go"]]), (2, got["loose"], [0, 0] if want["loose rows go"] else [1, 1]), (4, got["theirs"], True),
                                      (3, listed.refuses(names=[X[kind][1]]) if kind == "name" else listed.refuses(**{kind: X[kind][1]}), want["refused"]), (6, said, [want["answers"]] * 2)):
            if is_ != should:
                wrong.append(f"{sentence} | {kind} | {label} | {when}: {is_}, not {should}")
    return wrong


@pytest.mark.parametrize("kind", X)
def test_two_copies_of_the_list_that_differ_in_any_boats_answer(kind, tmp_path, monkeypatch):
    """The Worker's list and this computer's copy: the same, older or newer, for each boat by itself."""
    wrong, walked = [], 0
    for n, (worker, box) in enumerate(product(product(ANSWERS, repeat=2), repeat=2)):
        wrong += walk(tmp_path / str(n), monkeypatch, kind, worker, box, None, False, f"Worker {worker}, here {box}")
        walked += 2
    assert walked == 162 and not wrong, f"{len(wrong)} wrong in {walked}:\n" + "\n".join(wrong)


@pytest.mark.parametrize("kind", X)
def test_boat_b_is_not_erased_and_has_it_in_any_row(kind, tmp_path, monkeypatch):
    wrong, walked = [], 0
    for place, table, answer in product(PLACES, (False, True), (0, 1)):
        if theirs := row_of(BOATS[1], kind, place):
            wrong += walk(tmp_path / str(walked), monkeypatch, kind, (answer, None), (answer, None), theirs, table, f"{place} | {'table' if table else 'file'} | A {'yes' if answer else 'no'}")
            walked += 2
    assert walked == {"mmsi": 56, "name": 56, "cs": 48, "reg": 40}[kind] and not wrong, f"{len(wrong)} wrong in {walked}:\n" + "\n".join(wrong)


def test_a_name_of_two_erased_boats_is_a_namesakes_only_when_both_have_a_document_number():
    """Boat B was erased without one. A number that was found since does not make its row another boat's."""
    a, b, name = BOATS[0], BOATS[1], X["name"][1]
    for documented in (True, False):
        keys = {dnc.key("name", name): ["name", a["subject"], True, {b["subject"]: 1}], dnc.key("doc", a["doc"]): ["doc", a["subject"], False], **({dnc.key("doc", b["doc"]): ["doc", b["subject"], False]} if documented else {})}
        listed = dnc.DoNotCollect(keys)
        assert listed.refuses(names=[name], doc="9900444") is not documented and listed.whose({"name": name, "uscg_doc": "9900444"}) == ("other" if documented else "ask")


# ---- the Worker's own words, before and after its database came back ------------------------------------------------------------------------------

TOLD = json.loads((FIXTURES / "fleet/do-not-collect/histories.json").read_text(encoding="utf-8"))


def reply_of(number):
    """What the Worker sent, as the other walk wrote it down: its list, and the jobs of its erases."""
    keys, jobs = TOLD["replies"][number]
    return {"schema_version": 1, "keys": dict(TOLD["entries"][n] for n in keys), "open": [TOLD["jobs"][n] for n in jobs]}


class Told(Worker):
    """The Worker at one moment of a history."""

    def __init__(self, reply):
        self.reply, self.keys, self.sent_back = reply, json.loads(json.dumps(reply["keys"])), {}

    def get(self, _path):
        return self.reply

    def post(self, path, body):
        self.sent_back.update(body.get("keys", {}))
        return super().post(path, body)


def courses(kind):
    """Each course of events once, however many histories lead to it: every step until the backup, those since, the restored Worker, the other erase, the late answers."""
    return {json.dumps(course): label for label, course in TOLD["courses"].items() if label.startswith(kind + " ")}


@pytest.mark.parametrize("missed", (False, True))
@pytest.mark.parametrize("kind", ("mmsi", "name"))
def test_the_worker_was_restored_from_every_moment_of_a_history(kind, missed, tmp_path, monkeypatch):
    """This computer ran after every step, or it ``missed`` those since the backup. Its own files are never restored. A call sign and a registration are
    read as a radio number is, once they stand on the list; the walk above has them."""
    monkeypatch.setenv("SKIPPERCAST_FLEET_VAR", str(tmp_path))
    monkeypatch.delenv(dnc.ENV, raising=False)
    monkeypatch.delenv("SKIPPERCAST_FLEET_ARCHIVE", raising=False)
    wrong, walked, k = [], 0, dnc.key(kind, X[kind][1])
    for n, (course, label) in enumerate(courses(kind).items()):
        root, loose = tmp_path / str(n), [1, 1]
        monkeypatch.setenv("SKIPPERCAST_FLEET_VAR", str(root))
        fill(root, kind)
        dnc.add("CA", {})
        folder, steps = root / "CA" / "inputs", json.loads(course)
        rows = [2, 2 if dnc.key("doc", BOATS[1]["doc"]) in reply_of(steps[-1][1])["keys"] else 1]   # in every other history nobody knew boat B's document number
        (folder / "b.json").write_text(json.dumps(json.loads((folder / "b.json").read_text())[:rows[1]]), encoding="utf-8")
        for at, reply, state, refused in steps:
            if missed and at == "since":
                continue
            boats = [dict(zip(("erased", "has", "yes"), (c == "1" for c in one))) for one in state.split()]
            for boat, b, name in zip(BOATS, boats, ("a.json", "b.json")):   # what a boat that is not erased has now
                if not b["erased"]:
                    (folder / f"x-{name}").write_text(json.dumps([row_of(boat, kind, "vessel")[0]] if b["has"] else []), encoding="utf-8")
            want, server = oracle(boats), Told(reply_of(reply))
            erase.run("CA", server, settle=0)
            walked += 1
            if want["loose rows go"]:
                loose = [0, 0]
            got, listed = left(root, None, False), dnc.load("CA")
            theirs = [len(json.loads(p.read_text())) if (p := folder / f"x-{name}").exists() else 0 for name in ("a.json", "b.json")]
            said = [sorted((i, yes) for i, b in enumerate(BOATS) for s, yes in (dnc._boats(dnc._entry(keys[k])) if k in keys else {}).items() if s == b["subject"]) for keys in (listed.keys, server.keys)]
            for sentence, is_, should in ((1, got["own"], [0 if gone else n for gone, n in zip(want["own rows go"], rows)]), (2, got["loose"], loose), (4, theirs, [int(b["has"] and not b["erased"]) for b in boats]),
                                          (3, listed.refuses(names=[X[kind][1]]) if kind == "name" else listed.refuses(**{kind: X[kind][1]}), refused), (6, said, [want["answers"]] * 2), (6, server.sent_back, {})):
                if is_ != should:
                    wrong.append(f"{sentence} | {label} | {at}: {is_}, not {should}")
    assert not wrong, f"{len(wrong)} wrong in {walked}:\n" + "\n".join(wrong)
    assert walked > 100
