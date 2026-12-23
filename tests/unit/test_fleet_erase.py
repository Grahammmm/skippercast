"""A boat its owner had erased leaves every file on the box and no collector keeps it again.

``fleet/erase.py`` and ``fleet/do_not_collect.py`` (design.md section 5, Retention). One made-up boat and a second
boat of the same operator are written into every kind of file the collectors keep, under a temporary FLEET_VAR.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import importlib.util
import json
from pathlib import Path
import sqlite3
from types import SimpleNamespace

import pytest

from skippercast import http
from skippercast.fleet import agent, cli, confirm, do_not_collect as dnc, erase, ingest
from skippercast.fleet.adapters import Candidate, RunContext
from skippercast.fleet.ais import archive, events, process, validate
from skippercast.fleet.ais.process import State, VesselRef
from skippercast.fleet.ais.sources.base import AisPosition, AisStatic
from skippercast.fleet.ais.store import AisStore
from skippercast.fleet.config import load_region
from skippercast.fleet.grounds import __main__ as grounds, counts as day_counts
from skippercast.fleet.ops import id32
from skippercast.fleet.runs import Run
from skippercast.fleet.sinks import SqliteSink, WorkerSink
from skippercast.pipeline import collect
from tests._support import FIXTURES, ROOT

T0 = 1_791_190_800_000   # 2026-10-05T09:00:00Z
AT = "2026-10-05T09:00:00.000Z"
OP = "operator-example-0001"
A = {"id": id32("CA:uscg:9900001"), "slug": "sea-example", "name": "Sea Example", "norm": "SEAEXAMPLE", "doc": "9900001", "mmsi": 366999001, "cs": "WZZ9901"}
B = {"id": id32("CA:uscg:9900002"), "slug": "sea-example-ii", "name": "Sea Example II", "norm": "SEAEXAMPLE2", "doc": "9900002", "mmsi": 366999002, "cs": "WZZ9902"}
NEW_MMSI = 366999555
SUBJECT = "subject-example-01"
# The list after an erase in which a person confirmed every number and name; OPEN_KEYS: he confirmed none, or the copy is an old one.
KEYS = {dnc.key(k, v): (k, SUBJECT, True) for k, v in {"vessel": A["id"], "doc": A["doc"], "mmsi": str(A["mmsi"]), "cs": A["cs"], "name": A["name"]}.items()}
OPEN_KEYS = {k: v[:2] for k, v in KEYS.items()}
WORDS = [A["id"], A["doc"], str(A["mmsi"]), A["cs"], "Sea Example\"", "Sea Example<", "SEA EXAMPLE\"", "sea-example\"", "sea-example.", "sea-example-sh", "Sea Example (", "SEAEXAMPLE\""]


class FakeWorker:
    """The Worker's list, open jobs and receipts; records every call."""

    def __init__(self, keys=KEYS, stores=(), regions=("CA",), subject=None):
        self.regions, self.subject = list(regions), {"subject": subject} if subject else {}
        self.keys, self.stores, self.calls, self.receipts = {k: list(v) for k, v in keys.items()}, list(stores), [], []

    def get(self, path, **params):
        self.calls.append(("GET", path))
        return {"schema_version": 1, "keys": self.keys, "open": [{"erasure_id": "e1", "store": s, "due_at": AT, "regions": self.regions, **self.subject} for s in self.stores]}

    def post(self, path, body):
        self.calls.append(("POST", path))
        if path == "do-not-collect":
            self.keys.update(body["keys"])
            return {"added": len(body["keys"])}
        self.receipts += body["receipts"]
        self.stores = [s for s in self.stores if s not in {r["store"] for r in body["receipts"]}]
        return {"done": len(body["receipts"])}


@pytest.fixture
def box(tmp_path, monkeypatch):
    var = tmp_path / "fleet"
    monkeypatch.delenv(dnc.ENV)
    monkeypatch.setenv("SKIPPERCAST_FLEET_VAR", str(var))
    monkeypatch.setenv("SKIPPERCAST_FLEET_ARCHIVE", str(tmp_path / "archive"))
    (tmp_path / "archive").mkdir()
    dnc.add("CA", {})   # an empty list: collecting is allowed
    return var


def fix(boat, k=0):
    return AisPosition(boat["mmsi"], T0 + k * 60_000, 35.0, -121.0, 5.0, 90.0, None, None, "PositionReport", "aisstream", T0 + k * 60_000)


def static(boat, mmsi=None, name=None, call_sign=None):
    return AisStatic(mmsi or boat["mmsi"], T0, name or boat["name"].upper(), call_sign, None, 30, 5, 5, 2, 2, "B", "aisstream")


def write_json(path, doc):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r) + "\n" for r in doc) if path.suffix == ".jsonl" else json.dumps(doc), encoding="utf-8")


def sheet(boat, at=AT, **extra):
    """A labelling worksheet as ``ais/label.py`` ``export`` writes it: a trip id and minutes, no radio number."""
    return {"trip_id": events.trip_id(boat["mmsi"], T0 if at == AT else 0, "aisstream"), "region": "CA", "source": "aisstream", "departed_at": at, "columns": ["t", "sog_kn"], "minutes": [[at, 5]], **extra}


def fill(var: Path, tmp: Path) -> None:
    """At least one row of both boats in every file a collector keeps."""
    ca, ais = var / "CA", var / "CA" / "ais"
    for store in (AisStore(ais), AisStore(ais / "backfill")):
        store.write([fix(b, k) for b in (A, B) for k in range(3)], [fix(b, 9) for b in (A, B)], [static(b) for b in (A, B)])
    archive.archive(AisStore(ais).raw_dir, tmp / "archive" / "CA")
    archive.archive(AisStore(ais / "backfill").raw_dir, tmp / "archive" / "CA-backfill")
    write_json(ais / "backfill" / "days" / "2026-10-05.json", {"mmsis": [A["mmsi"], B["mmsi"]], "schema_version": 1})
    write_json(ais / "watch.json", {"schema_version": 1, "region": "CA", "generated_at": AT, "watched": [A["mmsi"], B["mmsi"]]})
    state = State(ais / "state.sqlite")
    for n, b in enumerate((A, B)):
        state.set_resume(b["mmsi"], "aisstream", T0)
        state.db.execute("INSERT INTO events VALUES(?,?,?,?,?,?)", (f"event{n}", b["mmsi"], "aisstream", T0, "2026", json.dumps({"vessel_id": b["id"]})))
        state.db.execute("INSERT INTO cells VALUES(?,?,?)", (f"cell{n}", "2026", "x"))
    state.close()
    write_json(ais / "validation" / "labels.json", {"region": "CA", "trips": [{"id": id32(b["slug"]), "vessel_id": b["id"], "mmsi": str(b["mmsi"])} for b in (A, B)]})
    write_report(ais / "validation")
    for b in (A, B):
        validate._copy(ais / "validation" / f"{id32(b['slug'])}.sqlite", [fix(b)])
    for b in (A, B):
        write_json(ais / "sheets" / f"{sheet(b)['trip_id']}.json", sheet(b))
    run = ca / "runs" / "20261005T090000Z-aaaaaa"
    write_json(run / "candidates.jsonl", [{"source_id": "s", "name": b["name"], "keys": {"uscg_doc": b["doc"]}, "facts": []} for b in (A, B)])
    write_json(run / "ingest-ops.jsonl", [{"op": "vessel.upsert", "id": b["id"], "name": b["name"]} for b in (A, B)])
    write_json(run / "ingest-snapshot.json", {"now": AT, "snapshot": {"vessels": [{"id": b["id"], "slug": b["slug"], "name": b["name"]} for b in (A, B)]}})
    for b in (A, B):
        write_json(run / "profiles" / f"{b['id']}.json", {"vessel_id": b["id"], "name": b["name"]})
    (run / "summaries").mkdir()
    (run / "summaries" / "batch-001.md").write_text(f"- {A['name']}\n", encoding="utf-8")
    (ca / "inputs").mkdir()
    (ca / "inputs" / "boats.csv").write_text("name,uscg_doc\n" + "".join(f"{b['name']},{b['doc']}\n" for b in (A, B)), encoding="utf-8")
    write_json(ca / "confirmations" / "worker.json", {"version": 1, "entries": [{"vessel_id": b["id"], "mmsi": str(b["mmsi"])} for b in (A, B)]})
    (ca / "http-cache").mkdir()
    (ca / "http-cache" / "page.body").write_text(f"<b>{A['name']}</b>", encoding="utf-8")
    practice = var.with_name("fleet-staging")
    (practice / "staging").mkdir(parents=True)
    (practice / "CA").mkdir()
    (practice / "OR").mkdir()
    sink = SqliteSink(practice / "staging" / "CA.sqlite", "CA", "20261005T090000Z-aaaaaa")
    sink.apply([vessel_op(A), vessel_op(B)])
    sink.close()
    rows = [{"date": "2026-10-04", "boat": b["name"] + " (SH)", "boat_name": b["name"], "boat_slug": b["slug"] + "-sh"} for b in (A, B)]
    write_json(ca / "grounds" / "counts" / "counts-2026-10-04_2026-10-04.jsonl", rows)
    write_json(ca / "grounds" / "counts" / "boat-pages.json", {b["slug"] + "-sh": {"length_ft": 40, "checked": "2026-10-04"} for b in (A, B)})
    for zones in ("zones", "zones-before-20261004T000000"):
        write_json(ca / "grounds" / zones / "zones-x-rcgl.json", {"zones": [{"fleet": {"boats": 3}}]})
    # Copies and notes people left: none of them has a store of its own.
    write_json(ca / "grounds" / "counts-r3" / "counts-2026-10-03_2026-10-03.jsonl", rows)
    write_json(ca / "grounds" / "water-distances.json", {b["slug"] + "-sh": 12 for b in (A, B)})
    write_json(ca / "reviews" / "open.json", {"reviews": [{"subject_id": b["id"], "name": b["name"]} for b in (A, B)]})
    write_json(ais / "identity" / "evidence.json", {"rows": [{"mmsi": str(b["mmsi"]), "vessel_id": b["id"]} for b in (A, B)]})
    (ca / "reports").mkdir()
    (ca / "reports" / "fleet.md").write_text(f"- {A['name']}\n", encoding="utf-8")
    (var / "osint").mkdir()
    write_json(var / "osint" / "notes.json", [A["name"]])
    (var / "osint" / "run.stdout").write_text(f"{A['name']}\n", encoding="utf-8")
    evidence = ca / "schedule-evidence" / "evidence.sqlite3"
    evidence.parent.mkdir()
    db = sqlite3.connect(evidence)
    db.executescript("CREATE TABLE schedule_observations(trip_id TEXT, revision INTEGER, boat_name TEXT, boat_page_url TEXT);"
                     "CREATE TABLE schedule_current(trip_id TEXT, revision INTEGER); CREATE TABLE ais_assessments(trip_id TEXT, evidence_json TEXT)")
    for b in (A, B):
        db.execute("INSERT INTO schedule_observations VALUES(?,?,?,?)", ("t-" + b["slug"], 1, b["name"], f"https://example.com/boats/{b['slug']}.php"))
        db.execute("INSERT INTO schedule_current VALUES(?,1)", ("t-" + b["slug"],))
        db.execute("INSERT INTO ais_assessments VALUES(?,?)", ("t-" + b["slug"], "{}"))
    db.commit()
    db.close()


def vessel_op(b, **extra):
    return {"op": "vessel.upsert", "id": b["id"], "slug": b["slug"], "name": b["name"], "name_norm": b["norm"], "uscg_doc": b["doc"], "mmsi": str(b["mmsi"]),
            "first_seen_at": AT, "last_seen_at": AT, **extra}


def contents(folder: Path) -> dict[str, str]:
    """Every file as text; a SQLite file as its rows, plus its raw bytes for pages a delete left behind."""
    out = {}
    for path in sorted(p for p in folder.rglob("*") if p.is_file() and p.name != "do-not-collect.json" and p.suffix != ".lock"):
        if path.suffix in (".sqlite", ".sqlite3"):
            db = sqlite3.connect(path)
            rows = [json.dumps(r) for (t,) in db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall() for r in db.execute(f'SELECT * FROM "{t}"')]
            db.close()
            out[str(path)] = "\n".join(rows) + path.read_bytes().decode("latin-1")
        elif not path.name.endswith(("-wal", "-shm")):
            out[str(path)] = path.read_text(encoding="utf-8")
    return out


def holding(folder: Path, words=WORDS) -> list[str]:
    return [f"{path}: {w}" for path, text in contents(folder).items() for w in words if w in text]


def test_every_store_on_the_box_is_cleared_and_the_other_boat_stays(box, tmp_path):
    fill(box, tmp_path)
    before = contents(tmp_path)
    assert len({h.split(": ")[0] for h in holding(tmp_path)}) >= 17
    worker = FakeWorker(stores=erase.STORES)
    done = erase.run("CA", worker, settle=0)
    assert {s: r["remaining"] for s, r in done["stores"].items()} == dict.fromkeys(erase.STORES, 0), done
    assert all(r["removed"] for r in done["stores"].values()) and done["receipts"] == 5
    assert holding(tmp_path) == []
    after = contents(tmp_path)
    for path, text in before.items():
        if str(B["mmsi"]) in text or B["id"] in text or "t-" + B["slug"] in text or B["doc"] in text:
            assert path in after and any(w in after[path] for w in (str(B["mmsi"]), B["id"], "t-" + B["slug"], B["doc"])), path
    ais = box / "CA" / "ais"
    assert len(list(AisStore(ais).read_positions(0, T0 * 2))) == 3
    assert not list((ais / "validation").glob("report.*"))
    assert [p.stem for p in (ais / "sheets").iterdir()] == [sheet(B)["trip_id"]] and not list((box / "CA" / "grounds" / "zones").iterdir()), "built from the boat too"
    state = State(ais / "state.sqlite")
    assert state.aggregate_rebuilds() == {"2026": "grid"}, "the season's cells are counted again without it"
    state.close()
    assert not any(A["name"] in json.dumps(c) for c in done["stores"].values())
    assert (box / "CA" / "do-not-collect.json").stat().st_mode & 0o777 == 0o600
    assert all(dnc.load(r, box.with_name("fleet-staging")).keys for r in ("CA", "OR")), "practice runs obey the list too"
    assert erase.run("CA", worker, settle=0) == {"listed": len(KEYS), "open": 0, "receipts": 0}


@pytest.mark.parametrize("broken", sorted(erase.STORES))
def test_a_crash_or_an_unreadable_store_gives_no_receipt_and_the_next_run_finishes(box, tmp_path, monkeypatch, broken):
    fill(box, tmp_path)
    worker, real = FakeWorker(stores=erase.STORES), erase.STORES[broken]

    def fails(root, listed, dry):
        real(root, listed, dry)
        raise OSError("disk")
    monkeypatch.setitem(erase.STORES, broken, fails)
    assert erase.run("CA", worker, settle=0)["stores"][broken]["remaining"] is None
    assert worker.stores == [broken]

    def dies(root, listed, dry):
        raise KeyboardInterrupt
    monkeypatch.setitem(erase.STORES, broken, dies)
    with pytest.raises(KeyboardInterrupt):
        erase.run("CA", worker, settle=0)
    monkeypatch.setitem(erase.STORES, broken, real)
    erase.run("CA", worker, settle=0)
    assert worker.stores == [] and holding(tmp_path) == []


@pytest.mark.parametrize("dies_at", ["scrub_json", "scrub_sqlite"])
def test_a_run_that_dies_halfway_leaves_no_map_or_cell_built_from_the_boat(box, tmp_path, monkeypatch, dies_at):
    fill(box, tmp_path)
    real = getattr(erase, dies_at)

    def dies(path, listed, dry):
        gone = real(path, listed, dry)
        if gone and not dry:
            raise KeyboardInterrupt
        return gone
    monkeypatch.setattr(erase, dies_at, dies)
    with pytest.raises(KeyboardInterrupt):
        erase.run("CA", FakeWorker(stores=["box-private-map" if dies_at == "scrub_json" else "box-ais"]), settle=0)
    if dies_at == "scrub_json":
        assert not [p for p in (box / "CA" / "grounds").glob("zones*/*")]
    else:
        state = State(box / "CA" / "ais" / "state.sqlite")
        assert state.aggregate_rebuilds() == {"2026": "grid"}
        state.close()


def test_by_hand_on_the_box_only_all_and_feeds_work(box, tmp_path, monkeypatch, capsys):
    monkeypatch.delenv("ACTIONS_ID_TOKEN_REQUEST_URL", raising=False)
    fill(box, tmp_path)
    dnc.add("CA", KEYS)
    assert erase.main(["--region", "CA"]) == 2 and "fleet-ais job" in capsys.readouterr().err
    assert erase.main(["--region", "CA", "--all"]) == 1, "notes that lost the name wait for a person"
    assert holding(tmp_path) == []


def test_a_missing_archive_disk_is_not_a_clean_archive(box, tmp_path):
    (tmp_path / "archive").rmdir()
    AisStore(box / "CA" / "ais").write([fix(A)])
    worker = FakeWorker(stores=["box-archive", "box-ais"])
    done = erase.run("CA", worker, settle=0)["stores"]
    assert done["box-archive"]["remaining"] is None and "box-archive" in worker.stores
    assert done["box-ais"] == {"removed": 0, "remaining": 0, "undecided": 1}, "the archive may say that another boat has the number"


def test_a_static_report_gives_away_a_number_the_list_lacks(box, tmp_path):
    """Nobody has confirmed the new number, so what is stored under it alone is for a person."""
    AisStore(box / "CA" / "ais").write([], [fix({"mmsi": NEW_MMSI})], [static(A, NEW_MMSI, call_sign=A["cs"])])
    erase.run("CA", FakeWorker(stores=["box-ais"]), settle=0)
    ais = AisStore(box / "CA" / "ais")
    assert not list(ais.read_statics(0, T0 * 2)) and len(list(ais.read_positions(0, T0 * 2, table="discovery"))) == 1 and by_hand(box) == {("box-ais", "2026-10-05.sqlite"): 1}


def test_the_two_copies_of_the_list_make_each_other_whole(box):
    dnc.add("CA", KEYS)
    worker = FakeWorker(keys={})   # the database was restored from before the erase
    erase.run("CA", worker, settle=0)
    assert {k: tuple(v) for k, v in worker.keys.items()} == OPEN_KEYS, "this computer cannot say that a number is confirmed"
    assert not any(v[2] for v in dnc.load("CA").keys.values())
    extra = {dnc.key("mmsi", str(NEW_MMSI)): ("mmsi", SUBJECT, True)}
    erase.run("CA", FakeWorker(keys={**KEYS, **extra}), settle=0)
    assert dnc.load("CA").keys == {**KEYS, **extra}


def test_a_restored_box_is_cleared_with_no_job_open(box, tmp_path):
    fill(box, tmp_path)
    erase.run("CA", FakeWorker(), settle=0, everything=True)
    assert holding(tmp_path) == []


def test_feeds_are_cleared_in_a_copy(box, tmp_path, capsys):
    dnc.add("CA", KEYS)
    feeds = tmp_path / "feeds"
    write_json(feeds / "history" / "2026-09-01.json", {"reports": [{"boat": b["name"], "id": b["slug"]} for b in (A, B)]})
    assert erase.main(["--region", "CA", "--feeds", str(feeds)]) == 0
    assert json.loads((feeds / "history" / "2026-09-01.json").read_text())["reports"] == [{"boat": B["name"], "id": B["slug"]}]
    assert A["name"] not in capsys.readouterr().out


# ---------------------------------------------------------------- the first independent review (AGE-7726)

NAMESAKE = {"id": id32("CA:uscg:9900777"), "slug": "sea-example-2", "name": "Sea Example", "norm": "SEAEXAMPLE", "doc": "9900777", "mmsi": 366999888, "cs": "WZZ9977"}


def by_hand(var, region="CA"):
    path = var / region / erase.BY_HAND
    return {(r["store"], Path(r["path"]).name): r["places"] for r in json.loads(path.read_text(encoding="utf-8"))["files"]} if path.exists() else {}


def test_review_3_a_regional_run_signs_only_for_its_own_region(box, tmp_path):
    fill(box, tmp_path)
    dnc.add("OR", {})
    write_json(box / "OR" / "runs" / "r1" / "candidates.jsonl", [{"name": A["name"]}, {"name": B["name"]}])
    worker = FakeWorker(stores=["box-registry"], regions=["CA", "OR"])
    erase.run("CA", worker, settle=0)
    assert [(r["store"], r["region"]) for r in worker.receipts] == [("box-registry", "CA")]
    assert A["name"] + '"' in (box / "OR" / "runs" / "r1" / "candidates.jsonl").read_text(), "Oregon was not looked at, and nobody said so"
    northern = FakeWorker(stores=["box-registry"], regions=["OR"])
    assert erase.run("CA", northern, settle=0)["open"] == 0 and northern.receipts == []
    erase.run("OR", northern, settle=0)
    assert [(r["region"], r["undecided"]) for r in northern.receipts] == [("OR", 0)] and holding(box / "OR") == []


def test_review_4_a_name_alone_deletes_no_row_and_no_radio_with_another_number(box, tmp_path):
    """The same rows in a database, a JSON file and a CSV file are judged the same."""
    ais = AisStore(box / "CA" / "ais")
    write_json(ais.root / "watch.json", {"schema_version": 1, "region": "CA", "generated_at": AT, "watched": [NAMESAKE["mmsi"]]})
    unknown = {"mmsi": NEW_MMSI}
    ais.write([fix(A), fix(NAMESAKE)], [fix(unknown)], [static(A), static(NAMESAKE), static(A, NEW_MMSI)])   # before the list has the boat
    folder = box / "CA" / "inputs"
    rows = [{"name": A["name"], "uscg_doc": A["doc"], "note": ""}, {"name": A["name"], "uscg_doc": "", "note": "alone"}, {"name": NAMESAKE["name"], "uscg_doc": NAMESAKE["doc"], "note": "its own"},
            {"name": B["name"], "uscg_doc": B["doc"], "note": f"beside the {A['name']} at noon"}, {"name": A["name"], "uscg_doc": "", "note": "radio", "mmsi": str(NEW_MMSI)}]
    left = [rows[1], rows[2], {**rows[3], "note": "beside the [erased boat] at noon"}, rows[4]]   # the second can be the namesake's
    write_json(folder / "boats.jsonl", rows)
    (folder / "boats.csv").write_text("Name,USCG Doc,Note,MMSI\n" + "".join(f"{r['name']},{r['uscg_doc']},{r['note']},{r.get('mmsi', '')}\n" for r in rows), encoding="utf-8")
    db = sqlite3.connect(folder / "boats.sqlite")
    db.execute("CREATE TABLE boats(name TEXT NOT NULL, uscg_doc TEXT, note TEXT, mmsi TEXT, more_json TEXT)")
    db.executemany("INSERT INTO boats VALUES(?,?,?,?,?)", [(r["name"], r["uscg_doc"], r["note"], r.get("mmsi"), json.dumps({"near": A["mmsi"], "far": 1})) for r in rows])
    db.commit()
    db.close()
    worker = FakeWorker(stores=["box-ais", "box-registry"])
    done = erase.run("CA", worker, settle=0)["stores"]

    kept = [*ais.read_positions(0, T0 * 2), *ais.read_positions(0, T0 * 2, table="discovery")]
    assert {p.mmsi for p in kept} == {NAMESAKE["mmsi"], NEW_MMSI}, "a watched namesake and a radio nobody knows keep their positions"
    assert {s.mmsi for s in ais.read_statics(0, T0 * 2)} == {NAMESAKE["mmsi"], NEW_MMSI}
    assert [json.loads(x) for x in (folder / "boats.jsonl").read_text().splitlines()] == left
    assert (folder / "boats.csv").read_text().splitlines()[1:] == [f"{r['name']},{r['uscg_doc']},{r['note']},{r.get('mmsi', '')}" for r in left]
    db = sqlite3.connect(folder / "boats.sqlite")
    found = db.execute("SELECT name,uscg_doc,note,mmsi,more_json FROM boats").fetchall()
    db.close()
    assert [r[:4] for r in found] == [(r["name"], r["uscg_doc"], r["note"], r.get("mmsi")) for r in left]
    assert [json.loads(r[4]) for r in found] == [{"near": A["mmsi"], "far": 1}, {"far": 1}, {"far": 1}, {"near": A["mmsi"], "far": 1}], "in another boat's row its number goes; a row for a person is not touched"
    # What was not decided is counted, listed with its path, and not signed for.
    assert {s: (r["remaining"], r["undecided"]) for s, r in done.items()} == {"box-ais": (0, 1), "box-registry": (0, 6)}
    assert {r["store"]: r["undecided"] for r in worker.receipts} == {"box-ais": 1, "box-registry": 6}
    assert by_hand(box) == {("box-ais", "2026-10-05.sqlite"): 1, ("box-registry", "boats.csv"): 2, ("box-registry", "boats.jsonl"): 2, ("box-registry", "boats.sqlite"): 2}
    assert (box / "CA" / erase.BY_HAND).stat().st_mode & 0o777 == 0o600
    # A person has signed for both: the list goes, and nothing on it was touched.
    erase.run("CA", FakeWorker(), settle=0)
    assert by_hand(box) == {} and (folder / "boats.jsonl").exists()


def test_review_4_an_operator_erased_with_his_boat_goes_and_a_substitute_is_only_a_mention(box):
    keys = {**KEYS, dnc.key("operator", OP): ("operator", SUBJECT, True)}
    ops = [{"op": "operator.upsert", "id": OP, "name": "Sea Example Sportfishing", "phone": "555-0100"}, {"operator_id": OP, "name": "Office"},
           {"op": "vessel.upsert", "id": B["id"], "name": B["name"], "operator_id": OP}, {"boat_name": B["name"], "substitute_vessel": A["name"], "date": "2026-10-04"}]
    path = box / "CA" / "runs" / "r1" / "ops.jsonl"
    write_json(path, ops)
    db = sqlite3.connect(path.with_name("practice.sqlite"))
    db.execute("CREATE TABLE fleet_operators(id TEXT PRIMARY KEY, name TEXT, phone TEXT)")
    db.executemany("INSERT INTO fleet_operators VALUES(?,?,?)", [(OP, "Sea Example Sportfishing", "555-0100"), ("operator-example-0002", "Other", "555-0101")])
    db.commit()
    db.close()
    done = erase.run("CA", FakeWorker(keys=keys, stores=["box-registry"]), settle=0)["stores"]["box-registry"]
    assert [json.loads(x) for x in path.read_text().splitlines()] == [ops[1], {k: v for k, v in ops[2].items() if k != "operator_id"}, {k: v for k, v in ops[3].items() if k != "substitute_vessel"}]
    db = sqlite3.connect(path.with_name("practice.sqlite"))
    assert db.execute("SELECT id FROM fleet_operators").fetchall() == [("operator-example-0002",)]
    db.close()
    assert (done["remaining"], done["undecided"]) == (0, 1), "a row with his id and another name can be another boat's: it stays"


@pytest.mark.parametrize("text, left, asked", [   # asked: the lines that lost the name, and the places left for a person
    ("Sea Example landed fish\n", "[erased boat] landed fish\n", 1),
    ("the Sea Example's crew rested\n", "the [erased boat] crew rested\n", 1),
    ("Sea Example 12 lingcod\nSea Example II 9 lingcod\n", "[erased boat] 12 lingcod\nSea Example II 9 lingcod\n", 1),
    ("# Fleet\n- Sea Example, 40 ft\n- Sea Example II, 50 ft\n", "# Fleet\n- [erased boat], 40 ft\n- Sea Example II, 50 ft\n", 1),
    ("## Sea Example\nTwo engines.\n## Sea Example II\nOne engine.\n", "## [erased boat]\nTwo engines.\n## Sea Example II\nOne engine.\n", 1),
    ("Sea Example\n", "[erased boat]\n", 1),
    ("called 366999001 at noon\n", "called [erased boat] at noon\n", 1),
    ("see https://example.com/boats/sea-example.php and https://example.com/boats/sea-example-ii.php\n", "see https://example.com/boats/[erased boat] and https://example.com/boats/sea-example-ii.php\n", 1),
    ("<html><a href='https://example.com/sea-example/'>Other Boat</a>\n<p>Sea Example</p> <p>Call Pat</p></html>\n", "<html><a href='https://example.com/[erased boat]/'>Other Boat</a>\n<p>[erased boat]</p> <p>Call Pat</p></html>\n", 2),
    ("we met the Sea\nExample at noon\n", None, 1),
    ("Sea Example Sportfishing answered\n", None, None),
    ("https://example.com/sea-example-sportfishing/ answered\n", None, None),
    ("New Sea Example landed fish\n", None, 1),
    ("Sea Example Too landed fish\n", None, 1),
    ("SEA EXAMPLE LANDED FISH\n", None, 1),
    ("Sea Example 9900777\n", "[erased boat] 9900777\n", 1),
])
def test_review_7_short_texts_are_found_by_whole_words_and_a_doubt_is_for_a_person(box, text, left, asked):
    path = box / "CA" / "reports" / "note.txt"
    path.parent.mkdir()
    path.write_text(text, encoding="utf-8")
    worker = FakeWorker(stores=["box-registry"])
    done = erase.run("CA", worker, settle=0)["stores"]["box-registry"]
    assert path.read_text(encoding="utf-8") == (left or text)
    assert (done["removed"] > 0, done["remaining"], done["undecided"]) == (left is not None, 0, asked or 0)
    assert by_hand(box) == ({("box-registry", "note.txt"): asked} if asked else {}) and worker.receipts[0]["undecided"] == (asked or 0)


def test_review_7_a_one_word_name_can_be_a_fish(box):
    keys = {dnc.key(k, v): (k, SUBJECT, True) for k, v in (("name", "Halibut"), ("doc", A["doc"]), ("vessel", A["id"]))}
    rows = [{"boat": "Halibut", "count": 3}, {"boat": B["name"], "fish": {"halibut": 2}, "best": "Halibut", "note": "nice halibut today"}, {"boat": B["name"], "note": "tied up beside F/V Halibut today"}]
    path = box / "CA" / "reports" / "counts.json"
    write_json(path, rows)
    (path.parent / "halibut.json").write_text('{"season": "open"}', encoding="utf-8")
    done = erase.run("CA", FakeWorker(keys=keys, stores=["box-registry"]), settle=0)["stores"]["box-registry"]
    assert json.loads(path.read_text()) == [rows[1], {**rows[2], "note": "tied up beside F/V [erased boat] today"}], "another boat's catch stays"
    assert (path.parent / "halibut.json").exists() and by_hand(box) == {("box-registry", "counts.json"): 3, ("box-registry", "halibut.json"): 1} and done["undecided"] == 4


def test_third_review_4_a_one_word_name_behind_aboard_the_is_the_boat():
    listed = dnc.DoNotCollect({dnc.key("name", "Halibut"): ("name", SUBJECT, True)})
    assert [[sure for *_, sure in listed.found(t)] for t in ("We went aboard the Halibut", "Halibut is slow. Ask Pat", "Any halibut today?")] == [[True], [False], []]


def test_review_7_a_file_no_program_can_search_is_never_clean(box):
    folder = box / "CA" / "runs" / "r1"
    folder.mkdir(parents=True)
    (folder / "page.png").write_bytes(b"\x89PNG\0\0")
    (box / "osint").mkdir()
    (box / "osint" / "page.png").write_bytes(b"\x89PNG\0\0")   # box-papers: a person looks at it anyway
    worker = FakeWorker(stores=["box-registry"])
    erase.run("CA", worker, settle=0)
    assert worker.receipts[0]["undecided"] == 1 and by_hand(box) == {("box-registry", "page.png"): 1} and (folder / "page.png").exists()


# ---------------------------------------------------------------- the second independent review (AGE-7726)

ROW = {"boat": A["name"], "count": 3}


@pytest.mark.parametrize("name, before, after, asked", [   # after None: the file goes. The file's own name is one of the places.
    ("Sea Example.txt", "Sea Example landed fish\nSea Example II 9 lingcod\nCall Pat at noon\n", "[erased boat] landed fish\nSea Example II 9 lingcod\nCall Pat at noon\n", 2),
    ("Sea Example.txt", "Call Pat at noon\n", "Call Pat at noon\n", 1),
    ("sea-example.md", "# Sea Example\nTwo engines.\n", "# [erased boat]\nTwo engines.\n", 2),
    ("9900001.log", "Crew list: Pat\n", "Crew list: Pat\n", 1),
    ("sea-example.json", [ROW], None, 0),
    ("sea-example.json", {"rows": [ROW]}, None, 0),
    ("sea-example.json", [ROW, {"note": "call Pat"}], [{"note": "call Pat"}], 1),
    ("sea-example.json", {"length_ft": 40}, {"length_ft": 40}, 1),
    ("sea-example.jsonl", [ROW, {"boat": B["name"], "count": 9}], [{"boat": B["name"], "count": 9}], 1),
    (A["id"] + ".json", {"vessel_id": A["id"], "offerings": [{"id": id32("offer"), "name": "Full day"}]}, None, 0),
    (A["id"] + ".json", {"vessel_id": A["id"], "near": [{"mmsi": str(B["mmsi"]), "name": B["name"]}]}, {"vessel_id": None, "near": [{"mmsi": str(B["mmsi"]), "name": B["name"]}]}, 2),
    ("sea-example.csv", "name,count\nSea Example,3\n", None, 0),
    ("sea-example.csv", "date,count\n2026-10-04,3\n", "date,count\n2026-10-04,3\n", 1),
])
def test_second_review_1_what_is_in_a_file_named_after_the_boat_decides(box, name, before, after, asked):
    path = box / "CA" / "reports" / name
    write_json(path, before) if not isinstance(before, str) else (path.parent.mkdir(parents=True), path.write_text(before, encoding="utf-8"))
    worker = FakeWorker(stores=["box-registry"])
    done = erase.run("CA", worker, settle=0)["stores"]["box-registry"]
    left = None if not path.exists() else path.read_text(encoding="utf-8") if isinstance(after, str) else [json.loads(x) for x in path.read_text().splitlines()] if path.suffix == ".jsonl" else json.loads(path.read_text())
    assert left == after and (done["remaining"], done["undecided"]) == (0, asked)
    assert by_hand(box) == ({("box-registry", name): asked} if asked else {}) and worker.receipts[0]["undecided"] == asked


def test_second_review_1_a_database_named_after_the_boat(box):
    folder = box / "CA" / "reports"
    folder.mkdir()
    for name, boats in (("sea-example.sqlite", (A,)), ("sea-example.db", (A, B))):
        db = sqlite3.connect(folder / name)
        db.execute("CREATE TABLE boats(name TEXT, uscg_doc TEXT)")
        db.executemany("INSERT INTO boats VALUES(?,?)", [(b["name"], b["doc"]) for b in boats])
        db.commit()
        db.close()
    done = erase.run("CA", FakeWorker(stores=["box-registry"]), settle=0)["stores"]["box-registry"]
    db = sqlite3.connect(folder / "sea-example.db")
    assert db.execute("SELECT name FROM boats").fetchall() == [(B["name"],)] and not (folder / "sea-example.sqlite").exists()
    db.close()
    assert (done["remaining"], done["undecided"]) == (0, 1) and by_hand(box) == {("box-registry", "sea-example.db"): 1}


@pytest.mark.parametrize("name", ["Sea Example of the Far North", "Sea Example of the Far North Bay II", " ".join("ABCDEFGHJKLMNOPQRSTU"), " ".join(["Example"] * 15)])
def test_second_review_7_a_long_name_is_found_inside_a_sentence(box, name):
    assert len(name.split()) >= 6 and len(name) <= dnc.MAX_NAME
    keys = {dnc.key(k, v): (k, SUBJECT, True) for k, v in (("name", name), ("doc", A["doc"]), ("vessel", A["id"]))}
    folder = box / "CA" / "reports"
    folder.mkdir()
    (folder / "note.txt").write_text(f"We met the {name} at noon and went home\n", encoding="utf-8")
    write_json(folder / "rows.json", [{"boat": B["name"], "uscg_doc": B["doc"], "note": f"tied up beside the {name} at noon"}])
    worker = FakeWorker(keys=keys, stores=["box-registry"])
    done = erase.run("CA", worker, settle=0)["stores"]["box-registry"]
    assert (folder / "note.txt").read_text() == "We met the [erased boat] at noon and went home\n"
    assert json.loads((folder / "rows.json").read_text())[0]["note"] == "tied up beside the [erased boat] at noon"
    assert (done["removed"], done["remaining"], done["undecided"]) == (2, 0, 1) and by_hand(box) == {("box-registry", "note.txt"): 1}
    listed = dnc.DoNotCollect(keys)
    assert listed._prose(f"We met the {name} at noon and went home") and listed.in_page(f"<p>Come aboard the {name} for a day</p>".encode()), "nor does a collector keep such a page"


def test_second_review_7_a_short_name_after_the_is_found_as_before():
    listed = dnc.DoNotCollect({dnc.key("name", "Halibut"): ("name", SUBJECT, True)})
    assert listed._prose("we went out aboard the Halibut today") and not listed._prose("we went out for some halibut today")


# ---------------------------------------------------------------- the third independent review (AGE-7726)

class Unsigned(FakeWorker):
    """A job with places for a person stays open until he signs (server/fleet/erase.ts ``regionReceipt``)."""

    def post(self, path, body):
        stores = list(self.stores)
        reply = super().post(path, body)
        self.stores = [s for s in stores if any(r["store"] == s and r["undecided"] for r in body.get("receipts", []))]
        return reply


NOTE = """# Fleet, October
## Sea Example
Two engines. Ask Pat about the winch.
### Beside it: Sea Example II
One engine, 50 ft.
Pat's own number is 555-0100
- Sea Example: compared with Other Boat, slower
Sea Example, Other Boat and 9900777 left at six
## Weather
Calm.
"""


def lines_of(var):
    return {Path(f["path"]).name: f.get("lines") for f in json.loads((var / "CA" / erase.BY_HAND).read_text(encoding="utf-8"))["files"]}


def test_third_review_1_a_text_loses_the_name_and_nothing_else_and_waits_for_a_person(box, monkeypatch):
    folder, worker = box / "CA" / "reports", Unsigned(stores=["box-registry"])
    folder.mkdir()
    (folder / "fleet.md").write_bytes(NOTE.encode() + b"caf\xe9 at the pier\r\n")   # one byte that is no UTF-8
    write_json(folder / "notes.json", {"notes": ["Sea Example was slow. Ask Pat", "Calm"], "day": {"reporter": "Sea Example", "remark": "call Pat"}, "log": [{"seen_from": "Sea Example", "remark": "whales"}]})
    done = erase.run("CA", worker, settle=0)["stores"]["box-registry"]
    left = (folder / "fleet.md").read_bytes()
    assert left == NOTE.replace("Sea Example II", "Second").replace("Sea Example", "[erased boat]").replace("Second", "Sea Example II").encode() + b"caf\xe9 at the pier\r\n"
    assert json.loads((folder / "notes.json").read_text()) == {"notes": ["[erased boat] was slow. Ask Pat", "Calm"], "day": {"reporter": "[erased boat]", "remark": "call Pat"}, "log": [{"seen_from": "[erased boat]", "remark": "whales"}]}
    assert lines_of(box) == {"fleet.md": [2, 7, 8], "notes.json": None} and by_hand(box) == {("box-registry", "fleet.md"): 3, ("box-registry", "notes.json"): 3}
    assert (done["remaining"], done["undecided"]) == (0, 6)
    # Nothing in the files says the boat any more. They stay on the list all the same, in every later run, until he signs.
    real = erase.STORES["box-registry"]
    for fails in (False, True, False):
        monkeypatch.setitem(erase.STORES, "box-registry", (lambda *_: (_ for _ in ()).throw(OSError("disk"))) if fails else real)
        again = erase.run("CA", worker, settle=0)["stores"]["box-registry"]
        assert again["remaining"] is None if fails else again == {"removed": 0, "remaining": 0, "undecided": 6}
        assert lines_of(box) == {"fleet.md": [2, 7, 8], "notes.json": None} and worker.stores == ["box-registry"]
    assert (folder / "fleet.md").read_bytes() == left and all(r["undecided"] == 6 for r in worker.receipts)
    # Another store's files, and a run over a copy of the feeds, leave this store's files on the list.
    worker.stores = ["box-registry", "box-schedules"]
    dnc.add("CA", KEYS)
    write_json(box.parent / "feeds" / "x.json", {"remark": "Sea Example is back"})
    erase.main(["--region", "CA", "--feeds", str(box.parent / "feeds")])
    assert set(by_hand(box)) == {("box-registry", "fleet.md"), ("box-registry", "notes.json"), ("feed-history", "x.json")}
    worker.stores = ["box-schedules"]   # he has signed for the registry's files
    erase.run("CA", worker, settle=0)
    assert by_hand(box) == {}


def test_third_review_1_a_run_that_dies_right_after_the_change_has_said_where(box, monkeypatch):
    path, worker, real = box / "CA" / "reports" / "fleet.md", Unsigned(stores=["box-registry"]), erase._write
    path.parent.mkdir()
    path.write_text(NOTE, encoding="utf-8")

    def dies(*args):
        real(*args)
        raise KeyboardInterrupt
    monkeypatch.setattr(erase, "_write", dies)
    with pytest.raises(KeyboardInterrupt):
        erase.run("CA", worker, settle=0)
    assert "## [erased boat]" in path.read_text() and lines_of(box) == {"fleet.md": [2, 7, 8]}
    monkeypatch.setattr(erase, "_write", real)
    assert erase.run("CA", worker, settle=0)["stores"]["box-registry"]["undecided"] == 3 and lines_of(box) == {"fleet.md": [2, 7, 8]}


OTHER = {"mmsi": str(B["mmsi"]), "name": B["name"], "length_ft": 50}
HELD = [   # what stands inside a record of the boat, and whether another boat's record is in it
    ({"far": 1, "list": [{"id": id32("offer"), "name": "Full day"}]}, False),
    ({"near": [{"deep": {"deeper": [OTHER]}}]}, True),
    ({"near": [{"boat": B["name"], "count": 9}]}, True),
    ({"text": json.dumps({"near": OTHER})}, True),
    # The fourth review: a record that names another boat with nothing but a name; trips, people and places are none.
    ({"beside": {"name": "Other Boat", "notes": "slow, ask Pat"}}, True),
    ({"beside": {"Other Boat": {"notes": "slow"}}}, True),
    ({"beside": [{"name": "Sea Example Too", "notes": "slow"}]}, True),
    ({"offerings": [{"name": "Rockfish Special"}], "captains": [{"name": "Pat Doe"}], "port": {"name": "Example Bay"}, "days": {"2026-10-04": {"count": 3}}}, False),
]


@pytest.mark.parametrize("inside, another", HELD)
def test_third_review_2_one_check_for_json_csv_and_sqlite_before_a_record_goes(box, inside, another):
    folder, worker = box / "CA" / "inputs", Unsigned(stores=["box-registry"])
    row = {"name": A["name"], "uscg_doc": A["doc"], "note": f"the {A['name']} left at six"}
    write_json(folder / "rows.jsonl", [{**row, "more": inside}, {"name": B["name"], "uscg_doc": B["doc"]}])
    write_json(folder / "one.json", {**row, "more": inside})
    with open(folder / "rows.csv", "w", encoding="utf-8", newline="") as handle:
        import csv
        csv.writer(handle).writerows([["name", "uscg_doc", "note", "more"], [*row.values(), json.dumps(inside)], [B["name"], B["doc"], "", ""]])
    db = sqlite3.connect(folder / "rows.sqlite")
    db.execute("CREATE TABLE rows(name TEXT NOT NULL UNIQUE, uscg_doc TEXT, note TEXT, more TEXT NOT NULL)")
    db.executemany("INSERT INTO rows VALUES(?,?,?,?)", [(*row.values(), json.dumps(inside)), (B["name"], B["doc"], "", "{}")])
    db.commit()
    db.close()
    for _ in range(2):   # and the same again while nobody has signed
        done = erase.run("CA", worker, settle=0)["stores"]["box-registry"]
        db = sqlite3.connect(folder / "rows.sqlite")
        table = db.execute("SELECT name,uscg_doc,note,more FROM rows ORDER BY rowid").fetchall()
        db.close()
        lines, sheet = [json.loads(x) for x in (folder / "rows.jsonl").read_text().splitlines()], (folder / "rows.csv").read_text().splitlines()
        assert len(lines) == len(table) == len(sheet) - 1 == 1 + another and (folder / "one.json").exists() == another
        assert holding(box, [A["name"] + '"', A["name"] + ",", A["name"] + " left", A["doc"]]) == []
        assert (done["remaining"], bool(done["undecided"])) == (0, another)
        if not another:
            break   # the store has its receipt
        assert {name for _, name in by_hand(box)} == {"rows.jsonl", "one.json", "rows.csv", "rows.sqlite"}
        kept = {"uscg_doc": None, "name": "[erased boat]", "note": "the [erased boat] left at six", "more": inside}
        assert lines[0] == kept and json.loads((folder / "one.json").read_text()) == kept and json.loads(table[0][3]) == inside, "the other boat's record is as it was"
        assert table[0][0].startswith("[erased boat] ") and table[0][1:3] == (None, kept["note"]) and any(n in sheet[1] for n in (B["name"], "Other Boat", "Sea Example Too"))


def test_third_review_2_a_radio_number_that_passed_to_another_boat_does_not_take_its_row(box):
    row = {"vessel_id": B["id"], "name": B["name"], "uscg_doc": B["doc"], "mmsi": str(A["mmsi"]), "note": "bought the radio"}
    folder, worker = box / "CA" / "inputs", Unsigned(stores=["box-registry"])
    write_json(folder / "rows.json", [row, {"vessel_id": A["id"], "mmsi": str(A["mmsi"])}])
    (folder / "rows.csv").write_text(",".join(row) + "\n" + ",".join(row.values()) + "\n", encoding="utf-8")
    for _ in range(2):
        done = erase.run("CA", worker, settle=0)["stores"]["box-registry"]
        assert json.loads((folder / "rows.json").read_text()) == [row], "it is that boat's number now"
        assert (folder / "rows.csv").read_text().splitlines()[1] == ",".join(row.values())
        assert (done["remaining"], done["undecided"]) == (0, 2) and by_hand(box) == {("box-registry", "rows.json"): 1, ("box-registry", "rows.csv"): 1}


@pytest.mark.parametrize("passed", [False, True])
def test_third_review_2_rows_that_go_by_a_radio_number_or_a_trip_are_asked_the_same(box, passed):
    ais = box / "CA" / "ais"
    state = State(ais / "state.sqlite")
    for n, (mmsi, row) in enumerate([(A["mmsi"], {"vessel_id": A["id"]}), (A["mmsi"], {"kind": "drift"}), (A["mmsi"], {"near": [OTHER]}), (B["mmsi"], {"vessel_id": B["id"]})]):
        state.db.execute("INSERT INTO events VALUES(?,?,?,?,?,?)", (f"event{n}", mmsi, "aisstream", T0, "2026", json.dumps(row)))
    state.close()
    evidence = box / "CA" / "schedule-evidence" / "evidence.sqlite3"
    evidence.parent.mkdir()
    db = sqlite3.connect(evidence)
    db.executescript("CREATE TABLE boats(trip_id TEXT, boat_name TEXT); CREATE TABLE checks(trip_id TEXT, evidence_json TEXT); CREATE TABLE seen(mmsi INTEGER, vessel_id TEXT, call_sign TEXT)")
    db.execute("INSERT INTO boats VALUES('t1',?)", (A["name"],))
    db.executemany("INSERT INTO checks VALUES('t1',?)", [("{}",), (json.dumps({"beside": OTHER}),)])
    db.executemany("INSERT INTO seen VALUES(?,?,?)", [(A["mmsi"], None, None), *[(A["mmsi"], B["id"], None)] * passed, (NEW_MMSI, None, A["cs"]), (NEW_MMSI, None, None), (NEW_MMSI, B["id"], None)])
    db.commit()
    db.close()
    worker = Unsigned(stores=["box-ais", "box-schedules"])
    for _ in range(2):
        done = erase.run("CA", worker, settle=0)["stores"]
        db = sqlite3.connect(ais / "state.sqlite")
        assert [(m, json.loads(r)) for m, r in db.execute("SELECT mmsi,row FROM events ORDER BY id")] == [*([(A["mmsi"], {"kind": "drift"}), (A["mmsi"], {"near": [OTHER]})] if passed else [(0, {"near": [OTHER]})]), (B["mmsi"], {"vessel_id": B["id"]})], "the fifth review, 2: another file gives that number to another boat"
        db.close()
        db = sqlite3.connect(evidence)
        assert [json.loads(r) for (r,) in db.execute("SELECT evidence_json FROM checks")] == [{"beside": OTHER}]
        assert db.execute("SELECT mmsi,vessel_id,call_sign FROM seen").fetchall() == [*[(A["mmsi"], None, None), (A["mmsi"], B["id"], None)] * passed, (NEW_MMSI, None, None), (NEW_MMSI, B["id"], None)], "both boats had the number: nothing says whose the bare rows are"
        db.close()
        assert {s: (r["remaining"], r["undecided"] > 0) for s, r in done.items()} == {"box-ais": (0, True), "box-schedules": (0, True)}
    assert {name for _, name in by_hand(box)} == {"state.sqlite", "evidence.sqlite3"}


# ---------------------------------------------------------------- the fourth independent review (AGE-7726): never another boat's data

def test_fourth_review_2_only_a_worksheet_of_the_boat_goes(box):
    ais, worker = box / "CA" / "ais", Unsigned(stores=["box-ais"])
    AisStore(ais).write([fix(A), fix(B), fix(NAMESAKE)], [], [static(A), static(B), static(A, NEW_MMSI, call_sign=A["cs"])])
    write_json(ais / "validation" / "labels.json", {"trips": [{"id": "t", "vessel_id": B["id"], "mmsi": str(NAMESAKE["mmsi"])}]})
    unknown = {"mmsi": 366999444}
    folder, named = ais / "agent-labels", lambda b, **x: (sheet(b, **x)["trip_id"] + ".json", sheet(b, **x))
    docs = dict([named(A), named({"mmsi": NEW_MMSI}), named(B), named(unknown), ("batch.json", {"trips": [sheet(A), sheet(B), sheet(unknown)]}), ("both.json", {**sheet(A), "beside": {"name": "Other Boat", "notes": "slow"}}),
                 (id32("no departure") + ".json", {"trip_id": sheet(A)["trip_id"], "minutes": [[AT, 5]]})])
    for name, doc in docs.items():
        write_json(folder / name, doc)
    left = {k: v for k, v in docs.items() if k != named(A)[0]}   # nobody has confirmed the new radio
    left["batch.json"] = {"trips": [sheet(B), sheet(unknown)]}
    asked = {named(unknown)[0]: 1, named({"mmsi": NEW_MMSI})[0]: 1, "batch.json": 1, "both.json": 1, id32("no departure") + ".json": 1}
    for _ in range(2):
        done = erase.run("CA", worker, settle=0)["stores"]["box-ais"]
        assert {p.name: json.loads(p.read_text()) for p in folder.iterdir()} == left
        assert {name: n for (_, name), n in by_hand(box).items()} == asked and (done["remaining"], done["undecided"]) == (0, sum(asked.values()))
    # The sixth review, 3: one that is damaged stays as it is, and so does every other sheet until it is mended.
    broken = folder / f"{id32('broken')}.json"
    broken.write_text('{"trip_id": "Sea Example', encoding="utf-8")
    write_json(folder / named(A)[0], sheet(A))
    erase.run("CA", worker, settle=0)
    assert broken.read_text() == '{"trip_id": "Sea Example' and (folder / named(A)[0]).exists() and by_hand(box)[("box-ais", broken.name)] == 1


def test_fourth_review_2_a_worksheet_of_a_radio_two_boats_had_stays(box):
    ais = box / "CA" / "ais"
    write_json(ais / "identity" / "evidence.json", [])
    with sqlite3.connect(ais / "identity" / "seen.sqlite") as db:
        db.execute("CREATE TABLE seen(mmsi INTEGER, vessel_id TEXT)")
        db.executemany("INSERT INTO seen VALUES(?,?)", [(A["mmsi"], A["id"]), (A["mmsi"], B["id"])])
    db.close()
    path = ais / "sheets" / f"{sheet(A)['trip_id']}.json"
    write_json(path, sheet(A))
    erase.run("CA", FakeWorker(stores=["box-ais"]), settle=0)
    assert json.loads(path.read_text()) == sheet(A) and set(by_hand(box)) == {("box-ais", path.name), ("box-ais", "seen.sqlite")}


def test_fourth_review_a_number_beside_another_name_or_in_a_file_of_both_boats_takes_no_row(box):
    folder, number = box / "CA" / "inputs", str(A["mmsi"])
    write_json(folder / "name.json", [{"boat": "Other Boat", "mmsi": number, "note": "bought the radio from Sea Example"}, {"boat": A["name"], "mmsi": number}, {"mmsi": number}])
    write_json(folder / "both.json", [{"vessel_id": B["id"], "mmsi": number}, {"mmsi": number, "count": 3}, {"vessel_id": A["id"], "mmsi": number}])
    (folder / "both.csv").write_text(f"vessel_id,mmsi,count\n{B['id']},{number},1\n,{number},2\n{A['id']},{number},3\n", encoding="utf-8")
    for _ in range(2):
        erase.run("CA", FakeWorker(stores=["box-registry"]), settle=0)
        assert json.loads((folder / "name.json").read_text()) == [{"boat": "Other Boat", "mmsi": number, "note": "bought the radio from [erased boat]"}, {"boat": A["name"], "mmsi": number}, {"mmsi": number}]
        assert json.loads((folder / "both.json").read_text()) == [{"vessel_id": B["id"], "mmsi": number}, {"mmsi": number, "count": 3}]
        assert (folder / "both.csv").read_text().splitlines()[1:] == [f"{B['id']},{number},1", f",{number},2"]
        assert by_hand(box) == {("box-registry", "name.json"): 3, ("box-registry", "both.json"): 2, ("box-registry", "both.csv"): 2}


def test_fourth_review_a_radio_or_a_trip_of_two_boats_in_a_database_takes_no_bare_row(box):
    folder = box / "CA" / "schedule-evidence"
    folder.mkdir(parents=True)
    with sqlite3.connect(folder / "e.sqlite") as db:
        db.executescript("CREATE TABLE seen(id INTEGER PRIMARY KEY, trip_id TEXT, boat_name TEXT); CREATE TABLE checks(trip_id TEXT, n INTEGER); CREATE TABLE statics(mmsi INTEGER, name TEXT, call_sign TEXT); CREATE TABLE positions(mmsi INTEGER, lat REAL)")
        db.executemany("INSERT INTO seen(trip_id,boat_name) VALUES(?,?)", [("t1", A["name"]), ("t2", A["name"]), ("t2", "Other Boat")])   # another boat ran the second trip in the end
        db.executemany("INSERT INTO checks VALUES(?,?)", [("t1", 1), ("t2", 2)])
        db.executemany("INSERT INTO statics VALUES(?,?,?)", [(A["mmsi"], "SEA EXAMPLE", A["cs"]), (A["mmsi"], "OTHER BOAT", None)])
        db.executemany("INSERT INTO positions VALUES(?,?)", [(A["mmsi"], 35), (NEW_MMSI, 36)])
    db.close()
    for _ in range(2):
        done = erase.run("CA", FakeWorker(stores=["box-schedules"]), settle=0)["stores"]["box-schedules"]
        db = sqlite3.connect(folder / "e.sqlite")
        assert db.execute("SELECT trip_id,boat_name FROM seen").fetchall() == [("t2", "Other Boat")] and db.execute("SELECT * FROM checks").fetchall() == [("t2", 2)]
        assert db.execute("SELECT * FROM statics").fetchall() == [(A["mmsi"], "SEA EXAMPLE", A["cs"]), (A["mmsi"], "OTHER BOAT", None)] and db.execute("SELECT * FROM positions").fetchall() == [(A["mmsi"], 35.0), (NEW_MMSI, 36.0)]
        db.close()
        assert done["remaining"] == 0 and done["undecided"] >= 2 and set(by_hand(box)) == {("box-schedules", "e.sqlite")}


def rows_of(path, table):
    with sqlite3.connect(path) as db:
        rows = db.execute(f"SELECT * FROM {table}").fetchall()
    db.close()
    return rows


OTHERS = [   # what gives the radio number to somebody else, in a file of another store
    {"boat": "Other Boat", "mmsi": str(A["mmsi"])},
    {"near": [{"deep": {"name": "Other Boat", "ais": {"mmsi": A["mmsi"]}}}]},   # the name stands on the record around it
    {"Other Boat": {"mmsi": str(A["mmsi"])}},   # or is the key above it
    {"state_reg": "CF9999ZZ", "mmsi": str(A["mmsi"])},
    {"text": json.dumps({"uscg_doc": B["doc"], "mmsi": str(A["mmsi"])})},
]


@pytest.mark.parametrize("other", [None, *OTHERS])
@pytest.mark.parametrize("suffix", [".json", ".sqlite"])
def test_fifth_review_2_another_name_beside_the_number_in_any_file_keeps_its_bare_rows(box, other, suffix):
    """The radio's positions are in ``box-ais``. What says another boat is in ``box-registry``, which has no job now."""
    ais, seen = AisStore(box / "CA" / "ais"), box / "CA" / "runs" / "r1" / f"seen{suffix}"
    ais.write([fix(A), fix(B)], [], [])
    write_json(box / "CA" / "ais" / "days" / "one.json", [{"mmsi": A["mmsi"], "count": 3}, {"vessel_id": A["id"], "mmsi": A["mmsi"]}])
    write_json(box / "CA" / "ais" / "agent-labels" / "sheet.json", sheet(A))
    if suffix == ".json":
        write_json(seen, [other or {}])
    else:
        seen.parent.mkdir(parents=True)
        with sqlite3.connect(seen) as db:
            db.execute("CREATE TABLE seen(mmsi INTEGER, boat TEXT, more TEXT)")
            db.execute("INSERT INTO seen VALUES(?,?,?)", (A["mmsi"], "OTHER BOAT", None) if other is OTHERS[0] else (None, None, json.dumps(other or {})))
        db.close()
    for _ in range(2):
        done = erase.run("CA", FakeWorker(stores=["box-ais"]), settle=0)["stores"]["box-ais"]
        assert {p.mmsi for p in ais.read_positions(0, T0 * 2)} == ({A["mmsi"], B["mmsi"]} if other else {B["mmsi"]})
        assert json.loads((box / "CA" / "ais" / "days" / "one.json").read_text()) == ([{"mmsi": A["mmsi"], "count": 3}] if other else []), "its own id proves the second row"
        assert (box / "CA" / "ais" / "agent-labels" / "sheet.json").exists() == bool(other)
        assert done["remaining"] == 0 and {name for _, name in by_hand(box)} == ({"2026-10-05.sqlite", "one.json", "sheet.json"} if other else set())


def test_fifth_review_2_a_file_nobody_can_read_now_can_say_another_boat(box, monkeypatch):
    ais, locked = AisStore(box / "CA" / "ais"), box / "CA" / "runs" / "r1" / "seen.json"
    ais.write([fix(A)], [], [])
    write_json(locked, [{"boat": "Other Boat"}])
    real = erase._records
    monkeypatch.setattr(erase, "_records", lambda path, listed: (_ for _ in ()).throw(PermissionError("disk")) if path == locked else real(path, listed))
    done = erase.run("CA", FakeWorker(stores=["box-ais"]), settle=0)["stores"]["box-ais"]
    assert len(list(ais.read_positions(0, T0 * 2))) == 1 and done["undecided"] == 1
    monkeypatch.setattr(erase, "_records", real)
    erase.run("CA", FakeWorker(stores=["box-ais"]), settle=0)
    assert not list(ais.read_positions(0, T0 * 2)) and by_hand(box) == {}, "it goes when the file can be read and says nothing"


def test_fifth_review_a_name_that_a_namesake_has_too_proves_nothing_by_itself(box):
    folder, rows = box / "CA" / "reports", [{"boat": A["name"], "count": 3}, {"boat": A["name"], "uscg_doc": A["doc"]}]
    write_json(folder / "counts.json", rows)
    write_json(folder / "alone.json", {"boat": NAMESAKE["name"], "uscg_doc": NAMESAKE["doc"]})
    erase.run("CA", FakeWorker(stores=["box-registry"]), settle=0)
    assert json.loads((folder / "counts.json").read_text()) == rows[:1] and by_hand(box) == {("box-registry", "counts.json"): 1}
    (folder / "alone.json").unlink()
    erase.run("CA", FakeWorker(stores=["box-registry"]), settle=0)
    assert json.loads((folder / "counts.json").read_text()) == [] and by_hand(box) == {}


def test_fifth_review_what_counts_as_proof_and_what_is_a_doubt():
    listed, number = dnc.DoNotCollect({**KEYS, dnc.key("reg", "CF1234ZZ"): ("reg", SUBJECT, True)}), {"mmsi": str(A["mmsi"])}
    listed.watched = frozenset({NAMESAKE["mmsi"]})
    shared = {dnc.sign("mmsi", A["mmsi"]), dnc.sign("name", A["name"])}
    for row, whose, also in [({"vessel_id": A["id"], "name": "Other"}, "listed", ()), ({"uscg_doc": A["doc"], "mmsi": "366999777"}, "listed", ()), (number, "listed", ()), ({**number, "name": "Full day"}, "listed", ()),
                             ({"state_reg": "CF1234ZZ", "name": A["name"]}, "listed", ()), ({"boat": A["name"]}, "listed", ()), ({**number, "uscg_doc": A["doc"]}, "listed", shared),
                             ({**number, "vessel_id": B["id"]}, "mixed", ()), ({**number, "hull_id": "ZZZ00002B123"}, "mixed", ()), ({"state_reg": "CF1234ZZ", "uscg_doc": NAMESAKE["doc"], "name": A["name"]}, "mixed", ()),
                             ({**number, "state_reg": "CF5678ZZ"}, "mixed", ()), ({**number, "ais_name": "OTHER"}, "mixed", ()), ({**number, "name": A["name"], "ais_name": "OTHER"}, "mixed", ()), ({"call_sign": A["cs"], "mmsi": str(NAMESAKE["mmsi"])}, "mixed", ()),
                             ({"boat": A["name"], "mmsi": "366999777"}, "ask", ()), (number, "ask", shared), ({**number, "boat": A["name"]}, "ask", shared), ({**number, "call_sign": A["cs"]}, "ask", shared), ({"boat": A["name"]}, "ask", shared),
                             ({"boat": A["name"], "uscg_doc": NAMESAKE["doc"]}, "other", ()), ({"boat": "Other"}, "other", ()), ({"count": 3}, None, ())]:
        listed.shared = set(also)
        listed.learned.clear()
        assert listed.whose(row) == whose, row


def write_report(checks, edit=lambda doc: doc, text=lambda md: md):
    """The classifier's report as the program writes it, measured over two trips; ``edit`` and ``text`` change it."""
    doc = validate.report(load_region("CA"), checks / "none")
    doc["coverage"].update(ports={"morro-bay": 2}, modes={"transit": 2}, months={"2026-10": 2}, labelled_share=[0.5, 1.0])
    doc["labels"] = {"admin": 2}
    write_json(checks / "report.json", edit(doc))
    (checks / "report.md").write_text(text(validate.markdown(doc)), encoding="utf-8")


def test_fourth_review_cached_pages_and_results_of_others_stay(box):
    ca = box / "CA"
    for cache in (ca / "http-cache", ca / "grounds" / "http-cache"):
        cache.mkdir(parents=True)
        (cache / "b.body").write_text("<p>Other Boat has 3 lingcod</p>", encoding="utf-8")
        (cache / "a.body").write_text("<p>Sea Example</p>\n<p>Other Boat has 3 lingcod</p>", encoding="utf-8")
    counts = ca / "grounds" / "counts"
    write_json(counts / "counts-1.jsonl", [{"boat": A["name"], "boat_slug": "sea-example-sh"}, {"boat": A["name"], "boat_slug": "shared-sh"}, {"boat": "Other Boat", "boat_slug": "shared-sh"}])
    write_json(counts / "boat-pages.json", {"sea-example-sh": {"length_ft": 40}, "shared-sh": {"length_ft": 50}, "other-sh": {"length_ft": 60}})
    zones, checks = ca / "grounds" / "zones", ca / "ais" / "validation"
    write_json(zones / "zones-x.json", {"zones": [{"fleet": {"boats": 3}}], "by_port": {"morro-bay": {"n": 1}}})
    write_json(zones / "zones-y.json", {"zones": [{"mmsi": B["mmsi"]}]})
    write_json(zones / "notes.json", {"remark": "call Pat"})
    write_json(checks / "labels.json", {"trips": [{"vessel_id": A["id"], "mmsi": str(A["mmsi"])}]})
    write_report(checks)
    (checks / "report.md").write_text(f"trip {id32('of another boat')}: 0.8\n", encoding="utf-8")
    for _ in range(2):
        erase.run("CA", Unsigned(stores=["box-ais", "box-private-map", "box-registry"]), settle=0)
        for cache in (ca / "http-cache", ca / "grounds" / "http-cache"):
            assert (cache / "b.body").read_text() == "<p>Other Boat has 3 lingcod</p>" and (cache / "a.body").read_text() == "<p>[erased boat]</p>\n<p>Other Boat has 3 lingcod</p>"
        assert json.loads((counts / "boat-pages.json").read_text()) == {"shared-sh": {"length_ft": 50}, "other-sh": {"length_ft": 60}}
        assert sorted(p.name for p in zones.iterdir()) == ["notes.json", "zones-y.json"] and sorted(p.name for p in checks.iterdir()) == ["labels.json", "report.md"]
        assert {name for _, name in by_hand(box)} == {"a.body", "zones-y.json", "report.md", "boat-pages.json"}


def test_fourth_review_a_registration_that_passed_teaches_the_list_nothing():
    keys = {**KEYS, dnc.key("reg", "CF1234ZZ"): ("reg", SUBJECT, True)}
    for who, names, learned in (({"reg": "CF1234ZZ", "doc": B["doc"], "mmsi": str(B["mmsi"])}, [B["name"]], False), ({"reg": "CF1234ZZ", "mmsi": str(B["mmsi"])}, [B["name"]], False),
                                ({"reg": "CF1234ZZ", "mmsi": str(NEW_MMSI)}, [A["name"]], False), ({"doc": A["doc"], "mmsi": str(NEW_MMSI)}, ["Quiet Harbor"], True)):
        listed = dnc.DoNotCollect(keys)
        assert listed.refuses(names=names, **who) and bool(listed.learned) == learned, who


# ---------------------------------------------------------------- the sixth independent review (AGE-7726): asked with everything that is known

NUMBER = str(A["mmsi"])


@pytest.mark.parametrize("name, damaged", [
    ("seen.json", '[{"boat": "Other Boat", "mmsi": "' + NUMBER),
    ("seen.jsonl", '{"count": 1}\n{"boat": "Other Boat", "mmsi": "' + NUMBER + '\n{"count": 2}\n'),   # one line of three
    ("seen.csv", 'boat,mmsi\nCalm,1\n"Other Boat,' + NUMBER + "\nCalm,2\n"),   # an open quote makes one value of the rows behind it
    ("short.csv", "boat,mmsi,count\nCalm,1,2\nOther Boat,3669\n"),   # cut off in the last row
    ("inside.json", json.dumps([{"count": 1, "row_json": '{"boat": "Other Boat", "mmsi": "' + NUMBER}])),   # a damaged record in a sound file
    ("seen.sqlite", "not a database, Other Boat " + NUMBER),
])
def test_sixth_review_3_a_damaged_file_is_a_file_nobody_can_read(box, name, damaged):
    """Bare rows of the radio, a row with the name alone and the number in a text stay until it is mended. The person's list names the file."""
    ais, path, texts = AisStore(box / "CA" / "ais"), box / "CA" / "reports" / name, box / "CA" / "inputs"
    ais.write([fix(A), fix(B)], [], [])
    write_json(texts / "rows.json", [{"boat": A["name"], "count": 3}, {"vessel_id": A["id"], "count": 4}])
    (texts / "note.txt").write_text(f"radio {NUMBER} was quiet\n", encoding="utf-8")
    path.parent.mkdir()
    path.write_text(damaged, encoding="utf-8")
    for _ in range(2):
        done = erase.run("CA", FakeWorker(stores=["box-ais", "box-registry"]), settle=0)["stores"]
        assert {p.mmsi for p in ais.read_positions(0, T0 * 2)} == {A["mmsi"], B["mmsi"]} and all(r["remaining"] == 0 and r["undecided"] for r in done.values())
        assert json.loads((texts / "rows.json").read_text()) == [{"boat": A["name"], "count": 3}] and NUMBER in (texts / "note.txt").read_text(), "its own id proves the second row"
        assert {("box-ais", name), ("box-registry", name)} <= set(by_hand(box)) and (path.read_text() == damaged or name == "inside.json")
    path.unlink()
    erase.run("CA", FakeWorker(stores=["box-ais", "box-registry"]), settle=0)
    assert {p.mmsi for p in ais.read_positions(0, T0 * 2)} == {B["mmsi"]} and json.loads((texts / "rows.json").read_text()) == [], "it goes when every file can be read"
    assert set(by_hand(box)) == {("box-registry", "note.txt")}


def test_sixth_review_3_a_damaged_table_is_not_judged_row_by_row_and_an_empty_file_says_nothing(box):
    """The open quote puts the row of the other boat into the last value of the erased boat's row."""
    ais, path = AisStore(box / "CA" / "ais"), box / "CA" / "reports" / "boats.csv"
    ais.write([fix(A)], [], [])
    write_json(path.parent / "empty.json", {})
    (path.parent / "empty.json").write_text("", encoding="utf-8")   # a session that was stopped
    erase.run("CA", FakeWorker(stores=["box-ais"]), settle=0)
    assert not list(ais.read_positions(0, T0 * 2))
    path.write_text(f'name,uscg_doc,note\n{A["name"]},{A["doc"]},"calm\nOther Boat,{B["doc"]},fast\n', encoding="utf-8")
    erase.run("CA", FakeWorker(stores=["box-registry"]), settle=0)
    assert f"Other Boat,{B['doc']},fast" in path.read_text() and A["name"] not in path.read_text() and by_hand(box)[("box-registry", "boats.csv")]


def test_sixth_review_4_the_research_run_deletes_no_page_and_asks_with_the_files_of_the_region(listed):
    osint, run, pages = script("run_osint"), Run("CA"), listed / "CA" / "http-cache" / "agent"
    pages.mkdir(parents=True)
    page = f"<h1>{A['name']}</h1>\n<p>Other Boat has 3 lingcod</p>"
    (pages / "both.html").write_text(page, encoding="utf-8")
    write_json(run.dir / "profiles" / f"{A['id']}.json", {"vessel_id": A["id"], "name": A["name"]})
    write_json(run.dir / "profiles" / "found.json", [{"mmsi": NUMBER, "length_ft": 40}, {"uscg_doc": A["doc"], "length_ft": 41}])
    write_json(listed / "CA" / "inputs" / "theirs.json", {"boat": "Other Boat", "mmsi": NUMBER})   # not a file of this run
    osint.forget_listed("CA", run.dir)
    assert (pages / "both.html").read_text() == page, "the page of both boats is left to the erase"
    assert [p.name for p in (run.dir / "profiles").iterdir()] == ["found.json"] and json.loads((run.dir / "profiles" / "found.json").read_text()) == [{"mmsi": NUMBER, "length_ft": 40}]
    erase.run("CA", FakeWorker(stores=["box-registry"]), settle=0)
    assert (pages / "both.html").read_text() == page.replace(A["name"], "[erased boat]") and ("box-registry", "both.html") in by_hand(listed)


@pytest.mark.parametrize("row, whose", [
    ({"boat": A["name"], "keys": {"state_reg": "CF1234ZZ"}, "facts": [{"field": "uscg_doc", "value": B["doc"]}]}, "mixed"),
    ({"boat": A["name"], "keys": {"state_reg": "CF1234ZZ"}, "facts": [{"field": "state_reg", "value": "CF5678ZZ"}]}, "mixed"),   # a second one of a kind
    ({"keys": {"uscg_doc": A["doc"]}, "facts": [{"field": "uscg_doc", "value": B["doc"]}]}, "mixed"),
    ({"keys": {"mmsi": NUMBER}, "name": A["name"], "facts": [{"field": "name", "value": "Other Boat"}]}, "mixed"),
    ({"keys": json.dumps({"mmsi": NUMBER}), "facts": json.dumps([{"field": "hull_id", "value": "ZZZ00002B123"}])}, "mixed"),   # as a table has them
    ({"mmsi": [NUMBER], "uscg_doc": [B["doc"]]}, "mixed"),
    ({"boat": A["name"], "radio": str(B["mmsi"])}, "listed"),   # a number in a field nobody knows: his word counts (the seventh review)
    ({"boat": A["name"], "keys": {"uscg_doc": A["doc"]}, "facts": [{"field": "mmsi", "value": NUMBER}]}, "listed"),
    ({"boat": A["name"], "count": 366, "day": "2026-10-04"}, "listed"),
])
def test_sixth_review_sibling_a_record_is_judged_by_every_value_it_holds(row, whose):
    assert dnc.DoNotCollect({**KEYS, dnc.key("reg", "CF1234ZZ"): ("reg", SUBJECT, True)}).whose(row) == whose


@pytest.mark.parametrize("name, doc", [
    ("by-radio.json", {NUMBER: {"name": "Other Boat"}}),   # the radio number is the key
    ("by-document.json", {B["doc"]: {"mmsi": NUMBER}}),
    (f"{B['doc']}.json", {"mmsi": NUMBER}),   # or the name of the file
    (f"{NUMBER}.json", [{"boat": "Other Boat"}]),
])
def test_sixth_review_sibling_a_number_that_is_a_key_or_a_file_name_counts(box, name, doc):
    ais = AisStore(box / "CA" / "ais")
    ais.write([fix(A)], [], [])
    write_json(box / "CA" / "reports" / name, doc)
    erase.run("CA", FakeWorker(stores=["box-ais"]), settle=0)
    assert len(list(ais.read_positions(0, T0 * 2))) == 1 and by_hand(box)


@pytest.mark.parametrize("near", [{str(B["mmsi"]): {"count": 3}}, {B["doc"]: {"length_ft": 50}}, '{"boat": "Other Boat", "len'])
def test_sixth_review_sibling_what_stands_in_a_record_under_a_number_or_damaged_stays(box, near):
    path = box / "CA" / "inputs" / "rows.json"
    write_json(path, [{"vessel_id": A["id"], "uscg_doc": A["doc"], "near": near}])
    erase.run("CA", FakeWorker(stores=["box-registry"]), settle=0)
    assert [r["near"] for r in json.loads(path.read_text())] == [near] and by_hand(box)


def test_sixth_review_sibling_a_file_named_after_another_document_number_stays(box):
    """Nothing in it but the name: the look through all files reads the number as the record's own."""
    path, doc = f"inputs/{B['doc']}.json", {"name": A["name"], "length_ft": 50}
    write_json(box / "CA" / path, doc)
    erase.run("CA", FakeWorker(stores=["box-registry"]), settle=0)
    assert json.loads((box / "CA" / path).read_text()) == doc and by_hand(box) == {("box-registry", Path(path).name): 1}


def test_sixth_review_sibling_a_trip_is_asked_with_every_column(box):
    """One column of the row says the erased boat, the other one another boat."""
    folder = box / "CA" / "schedule-evidence"
    folder.mkdir(parents=True)
    with sqlite3.connect(folder / "e.sqlite") as db:
        db.executescript("CREATE TABLE seen(trip_id TEXT, was TEXT, now TEXT); CREATE TABLE boats(trip_id TEXT, boat_name TEXT); CREATE TABLE checks(trip_id TEXT, n INTEGER)")
        db.execute("INSERT INTO seen VALUES('t1',?,?)", (json.dumps({"vessel_id": B["id"]}), json.dumps({"vessel_id": A["id"]})))
        db.execute("INSERT INTO boats VALUES('t1',?)", (A["name"],))
        db.execute("INSERT INTO checks VALUES('t1',1)")
    db.close()
    erase.run("CA", FakeWorker(stores=["box-schedules"]), settle=0)
    assert rows_of(folder / "e.sqlite", "checks") == [("t1", 1)] and by_hand(box)


def test_sixth_review_sibling_a_copy_of_the_feeds_is_judged_by_what_the_region_knows(box, tmp_path):
    dnc.add("CA", KEYS)
    rows = [{"boat": A["name"], "count": 3}, {"boat": A["name"], "uscg_doc": A["doc"]}]
    write_json(tmp_path / "feeds" / "day.json", rows)
    write_json(box / "CA" / "inputs" / "namesake.json", {"boat": NAMESAKE["name"], "uscg_doc": NAMESAKE["doc"]})
    assert erase.main(["--region", "CA", "--feeds", str(tmp_path / "feeds")]) == 1
    assert json.loads((tmp_path / "feeds" / "day.json").read_text()) == rows[:1] and by_hand(box) == {("feed-history", "day.json"): 1}
    # On a computer that has only the list nobody knows whether there is a namesake.
    listed = dnc.DoNotCollect(KEYS)
    erase.look_through(erase._region_files(tmp_path / "elsewhere" / "CA"), listed)
    assert listed.blind and listed.whose({"boat": A["name"]}) == "ask"


# ---------------------------------------------------------------- the seventh independent review (AGE-7726): a person confirms the weak numbers

def test_seventh_review_1_what_nobody_confirmed_stays_and_goes_when_he_confirms_it(box, tmp_path):
    fill(box, tmp_path)
    worker, before = Unsigned(keys=OPEN_KEYS, stores=erase.STORES), {w for w in WORDS if holding(tmp_path, [w])}
    for _ in range(2):
        done = erase.run("CA", worker, settle=0)["stores"]
        assert holding(tmp_path, [A["id"], A["doc"]]) == [], "its id and document number prove what they stand in"
        assert {w for w in before if holding(tmp_path, [w])} >= {str(A["mmsi"]), "Sea Example<", "sea-example-sh"} and len(list(AisStore(box / "CA" / "ais").read_positions(0, T0 * 2))) == 6
        assert all(r["remaining"] == 0 and r["undecided"] for r in done.values()) and worker.stores == list(erase.STORES), "each store waits for a person"
        assert {"2026-10-05.sqlite", "watch.json", "batch-001.md", "page.body", "boat-pages.json", f"{sheet(A)['trip_id']}.json"} <= {name for _, name in by_hand(box)}
    with pytest.raises(confirm.ConfirmError):   # and nobody collects it again
        confirm.add("CA", "worker", B["id"], str(A["mmsi"]), confirm.METHODS[0], "2026-10-01", "ref", lambda: {B["id"]: str(A["mmsi"])})
    AisStore(box / "CA" / "ais").write([fix(A, 7)], [], [static(A)])
    assert len(list(AisStore(box / "CA" / "ais").read_positions(0, T0 * 2))) == 6
    # He confirms them on the erase's own page: the list says so, and the same stores are cleared.
    worker.keys = {k: list(v) for k, v in KEYS.items()}
    erase.run("CA", worker, settle=0)
    assert holding(tmp_path) == []


def test_seventh_review_1_each_number_counts_for_itself(box):
    path, rows = box / "CA" / "inputs" / "rows.json", [{"mmsi": NUMBER, "count": 1}, {"call_sign": A["cs"], "count": 2}, {"boat": A["name"], "count": 3}, {"boat": A["name"], "uscg_doc": A["doc"]}]
    note, near = path.with_name("note.txt"), path.with_name("theirs.json")   # in another boat's row the value or the key that is the name
    for kind, left in (("mmsi", rows[1:3]), ("cs", [rows[0], rows[2]]), ("name", rows[:2])):
        write_json(path, rows)
        write_json(near, [{"boat": B["name"], "uscg_doc": B["doc"], "near": A["name"], "counts": {A["name"]: 3}}])
        note.write_text(f"{A['name']}, radio {NUMBER}, call {A['cs']}\n", encoding="utf-8")
        erase.run("CA", FakeWorker(keys={k: v if v[0] == kind else v[:2] for k, v in KEYS.items()}, stores=["box-registry"]), settle=0)
        assert json.loads(path.read_text()) == left and by_hand(box)[("box-registry", "rows.json")] == 2, kind
        assert json.loads(near.read_text()) == [{"boat": B["name"], "uscg_doc": B["doc"], **({} if kind == "name" else {"near": A["name"], "counts": {A["name"]: 3}})}] or kind == "name" and A["name"] not in near.read_text().replace(B["name"], "")
        assert note.read_text() == f"{A['name']}, radio {NUMBER}, call {A['cs']}\n".replace({"mmsi": NUMBER, "cs": A["cs"], "name": A["name"]}[kind], erase.GONE)
        (box / "CA" / erase.BY_HAND).unlink()


def test_seventh_review_3_only_the_workers_list_says_what_is_confirmed(box):
    path, number = box / "CA" / "do-not-collect.json", dnc.key("mmsi", NUMBER)
    dnc.add("CA", KEYS)
    assert json.loads(path.read_text())["keys"][number] == ["mmsi", SUBJECT, True] and dnc.load("CA").confirmed("mmsi", NUMBER)
    worker = FakeWorker(keys=OPEN_KEYS)   # he has confirmed nothing there: a list on this computer that says more is not believed
    erase.run("CA", worker, settle=0)
    assert not dnc.load("CA").confirmed("mmsi", NUMBER) and dnc.load("CA").refuses(mmsi=NUMBER)
    del worker.keys[number]   # nor when the Worker has lost the number: it gets it back without his word
    dnc.add("CA", KEYS)
    erase.run("CA", worker, settle=0)
    assert worker.keys[number] == ["mmsi", SUBJECT] and not dnc.load("CA").confirmed("mmsi", NUMBER)
    path.write_text(json.dumps({"schema_version": 1, "keys": {k: list(v) for k, v in OPEN_KEYS.items()}}), encoding="utf-8")   # an old copy
    assert dnc.load("CA").whose({"mmsi": NUMBER}) == "ask" and dnc.load("CA").whose({"uscg_doc": A["doc"]}) == "listed"
    for bad in ("yes", 1, None):
        path.write_text(json.dumps({"schema_version": 1, "keys": {number: ["mmsi", SUBJECT, bad]}}), encoding="utf-8")
        with pytest.raises(dnc.DoNotCollectError):
            dnc.load("CA")


@pytest.mark.parametrize("confirmed", [True, False])
def test_seventh_review_4_a_row_that_says_another_boat_stays_and_a_text_is_not_searched_for_one(box, confirmed):
    """Findings 1 to 3: a sentence in a note, a field nobody knows and the name of a file say another boat. For those his word counts."""
    ais, folder = AisStore(box / "CA" / "ais"), box / "CA" / "inputs"
    ais.write([fix(A)], [], [])
    (box / "CA" / "reports").mkdir()
    (box / "CA" / "reports" / "note.txt").write_text(f"Other Boat, radio {NUMBER}\n", encoding="utf-8")
    write_json(folder / "rows.json", [{"mmsi": NUMBER, "skipper_vessel": "Other Boat"}])
    write_json(folder / "other-boat.json", [{"mmsi": NUMBER, "length_ft": 50}])
    erase.run("CA", FakeWorker(keys=KEYS if confirmed else OPEN_KEYS, stores=["box-ais", "box-registry"]), settle=0)
    assert len(list(ais.read_positions(0, T0 * 2))) == (0 if confirmed else 1)
    assert [len(json.loads((folder / name).read_text())) for name in ("rows.json", "other-boat.json")] == ([0, 0] if confirmed else [1, 1])
    assert {name for _, name in by_hand(box)} == ({"note.txt"} if confirmed else {"note.txt", "rows.json", "other-boat.json", "2026-10-05.sqlite"})
    # A row that itself says another boat stays all the same, and with it whatever is stored under the number alone.
    ais.write([fix(A, 3)], [], []) if not confirmed else None
    rows = [{"mmsi": NUMBER, "boat": "Other Boat"}, {"mmsi": NUMBER, "count": 3}]
    write_json(folder / "rows.json", rows)
    erase.run("CA", FakeWorker(keys=KEYS if confirmed else OPEN_KEYS, stores=["box-registry"]), settle=0)
    assert json.loads((folder / "rows.json").read_text()) == rows and by_hand(box)[("box-registry", "rows.json")] == 2


@pytest.mark.parametrize("edit, text, left", [
    (lambda doc: doc, lambda md: md, set()),
    (lambda doc: doc, lambda md: "Other Boat: 0.8\n", {"report.md"}),   # the finding
    (lambda doc: doc, lambda md: md + "Other Boat was slow\n", {"report.md"}),
    (lambda doc: {**doc, "note": 3}, lambda md: md, {"report.md", "report.json"}),
    (lambda doc: {**doc, "labels": {"Other Boat": 2}}, lambda md: md, {"report.md", "report.json"}),
    (lambda doc: {**doc, "split": "Other Boat"}, lambda md: md, {"report.md", "report.json"}),
    (lambda doc: {"trips": 2}, lambda md: md, {"report.md", "report.json"}),
])
def test_seventh_review_6_only_a_report_exactly_as_the_program_writes_it_goes(box, edit, text, left):
    checks = box / "CA" / "ais" / "validation"
    write_json(checks / "labels.json", {"trips": [{"vessel_id": A["id"], "mmsi": NUMBER}]})
    write_report(checks, edit, text)
    before = {p.name: p.read_text() for p in checks.glob("report.*")}
    for _ in range(2):
        erase.run("CA", Unsigned(stores=["box-ais"]), settle=0)
        assert {p.name: p.read_text() for p in checks.glob("report.*")} == {k: v for k, v in before.items() if k in left}
        assert {name for _, name in by_hand(box)} == left


# ---------------------------------------------------------------- the eighth independent review (AGE-7726)

SECOND = "subject-example-02"


@pytest.mark.parametrize("first, second, subject, goes", [
    (True, 0, SECOND, False),   # the finding: boat A's word in the erase of boat B
    (True, 0, SUBJECT, True),   # A's own erase goes by it all the same
    (False, 1, SECOND, True), (False, 1, SUBJECT, False),
    (True, 0, None, False), (False, 1, None, False), (True, 1, None, True),   # nobody says whose erase it is: all of them
])
def test_eighth_review_1_a_confirmation_counts_for_its_own_erase_only(box, first, second, subject, goes):
    """Two erased boats had the same name and number, and a person answered for each."""
    ais, folder, both = AisStore(box / "CA" / "ais"), box / "CA" / "inputs", (dnc.key("name", A["name"]), dnc.key("mmsi", NUMBER))
    ais.write([fix(A)], [], [])
    write_json(folder / "rows.json", [{"boat": A["name"], "count": 1}, {"mmsi": NUMBER, "count": 2}, {"boat": A["name"], "uscg_doc": A["doc"]}])
    (folder / "note.txt").write_text(f"{A['name']} went out\n", encoding="utf-8")
    worker = Unsigned(keys={k: [*v[:2], first, {SECOND: second}] if k in both else v for k, v in KEYS.items()}, stores=["box-ais", "box-registry"], subject=subject)
    erase.run("CA", worker, settle=0)
    assert len(json.loads((folder / "rows.json").read_text())) == (0 if goes else 2) and len(list(ais.read_positions(0, T0 * 2))) == (0 if goes else 1)
    assert (folder / "note.txt").read_text() == f"{erase.GONE if goes else A['name']} went out\n"
    assert {name for _, name in by_hand(box)} == ({"note.txt"} if goes else {"rows.json", "note.txt", "2026-10-05.sqlite"})
    kept = json.loads((box / "CA" / "do-not-collect.json").read_text())["keys"]
    assert kept[both[0]] == ["name", SUBJECT, first, {SECOND: second}] and dnc.load("CA").refuses(names=[A["name"]])


def test_eighth_review_1_each_store_goes_by_the_erase_that_waits_for_it(box):
    """The first boat's erase still waits for one store, the second one's for another."""
    rows = {name: box / "CA" / name / "rows.json" for name in ("schedule-evidence", "inputs")}
    for path in rows.values():
        write_json(path, [{"boat": A["name"], "count": 1}])
    name = dnc.key("name", A["name"])
    listed = dnc.DoNotCollect({**KEYS, name: (*KEYS[name], {SECOND: 0})})
    erase.clear(box / "CA", listed, ["box-registry", "box-schedules"], {"box-schedules": [SUBJECT], "box-registry": [SECOND]})
    assert json.loads(rows["schedule-evidence"].read_text()) == [] and len(json.loads(rows["inputs"].read_text())) == 1
    for bad in ({SECOND: 2}, {SECOND: "yes"}, [SECOND]):
        with pytest.raises(dnc.DoNotCollectError):
            dnc._parse({"schema_version": 1, "keys": {name: ["name", SUBJECT, True, bad]}})


# ---------------------------------------------------------------- each collector is fed the boat again

@pytest.fixture
def listed(box):
    dnc.add("CA", KEYS)
    return box


def test_no_list_no_collecting(box, tmp_path):
    (box / "CA" / "do-not-collect.json").unlink()
    ais = AisStore(box / "CA" / "ais")
    for write in (lambda: ais.write([fix(B)]), lambda: dnc.screen("CA", [{}]), lambda: cli.run_step("discover", "CA"), dnc.load_any,
                  lambda: process.Worker("https://example.com", token_source=lambda: "t").post("watch", {"region": "CA", "rows": [{}]})):
        with pytest.raises(dnc.DoNotCollectError):
            write()
    (box / "CA" / "do-not-collect.json").write_text("{", encoding="utf-8")
    with pytest.raises(dnc.DoNotCollectError):
        ais.write([fix(B)])
    assert not ais.raw_dir.exists()


def test_the_ais_store_keeps_nothing_under_any_number(listed):
    store = AisStore(listed / "CA" / "ais")
    unnamed = {"mmsi": NEW_MMSI}
    store.write([], [fix(unnamed, 1)])   # heard before it said its call sign
    store.write([fix(A), fix(B)], [fix(A, 2), fix(unnamed, 2)], [static(A), static(B), static(A, NEW_MMSI, call_sign=A["cs"]), static(B, 366999777, "OTHER", A["cs"])])
    store.write([], [fix(unnamed, 3), fix({"mmsi": 366999777}, 3)])
    kept = [*store.read_positions(0, T0 * 2), *store.read_positions(0, T0 * 2, table="discovery"), *store.read_statics(0, T0 * 2)]
    assert [r.mmsi for r in kept if r.mmsi != B["mmsi"]] == [NEW_MMSI], "what came before the call sign stays, for a person"


def test_second_review_the_listener_deletes_nothing_for_a_name_alone(listed):
    store, unknown, by_hand_path = AisStore(listed / "CA" / "ais"), {"mmsi": NEW_MMSI}, listed / "CA" / erase.BY_HAND
    times = lambda s: [(r.ts - T0) // 60_000 for r in s.read_positions(0, T0 * 2, table="discovery")]
    store.write([], [fix(unknown, 1)])
    store.write([], [fix(unknown, 2)], [static(A, NEW_MMSI)])
    assert times(store) == [1] and not list(store.read_statics(0, T0 * 2)), "what is stored stays, nothing new comes in under that name"
    assert json.loads(by_hand_path.read_text())["radios"] == [NEW_MMSI] and by_hand_path.stat().st_mode & 0o777 == 0o600
    again = AisStore(listed / "CA" / "ais")   # the listener starts again; the radio has not said its name yet
    again.write([], [fix(unknown, 3)])
    assert times(again) == [1]
    assert erase.run("CA", FakeWorker(), settle=0)["radios"] == 1 and json.loads(by_hand_path.read_text())["radios"] == [NEW_MMSI], "a run of the erase keeps it on the list"
    again.write([], [fix(unknown, 4)], [static(A, NEW_MMSI, "OTHER")])
    assert times(again) == [1, 4], "under another name it is collected"
    again.write([], [fix(unknown, 5)], [static(A, NEW_MMSI)])
    write_json(store.root / "watch.json", {"schema_version": 1, "region": "CA", "generated_at": AT, "watched": [NEW_MMSI]})   # a namesake: the registry says so
    again.write([], [fix(unknown, 6)], [static(A, NEW_MMSI)])
    assert times(again) == [1, 4, 6]
    erase.run("CA", FakeWorker(), settle=0)
    assert not by_hand_path.exists()
    by_hand_path.write_text("{", encoding="utf-8")
    with pytest.raises(dnc.DoNotCollectError):
        AisStore(listed / "CA" / "ais").write([], [fix(unknown, 7)])
    assert by_hand_path.read_text() == "{"


def test_sixth_review_sibling_the_listener_deletes_nothing_itself(listed):
    store, radio, by_hand_path = AisStore(listed / "CA" / "ais"), {"mmsi": NEW_MMSI}, listed / "CA" / erase.BY_HAND
    left = lambda: [r.mmsi for r in store.read_positions(0, T0 * 2, table="discovery")]
    store.write([], [fix(radio, 1), fix({"mmsi": 366999777}, 1)], [static(B, NEW_MMSI, "OTHER")])   # yesterday it was another boat's
    store.write([], [fix(radio, 2), fix({"mmsi": 366999777}, 2)], [static(A, NEW_MMSI, call_sign=A["cs"]), static(A, 366999777, "SEA EXAMPLE", A["cs"])])
    assert sorted(left()) == [NEW_MMSI, 366999777], "what is stored stays and nothing new comes in: only an erase knows what the other files of the region say"
    assert json.loads(by_hand_path.read_text())["radios"] == [NEW_MMSI, 366999777]


def test_a_watched_namesake_is_another_boat(listed):
    store = AisStore(listed / "CA" / "ais")
    write_json(store.root / "watch.json", {"schema_version": 1, "region": "CA", "generated_at": AT, "watched": [366999888]})
    store.write([fix({"mmsi": 366999888})], [], [static(A, 366999888)])
    assert len(list(store.read_positions(0, T0 * 2))) == 1


class Discovery:
    kind = "discover"

    def __init__(self, found):
        self.found = found

    def discover(self, binding, ctx):
        return self.found


def test_a_registry_run_keeps_neither_the_boat_nor_its_new_name(listed):
    region, run = load_region("CA"), Run("CA")
    ctx = RunContext(region=region, net=None, run_dir=run.dir, clock=lambda: AT)
    binding = next(b for b in region.enabled_sources() if b.adapter not in ingest.NOT_DISCOVERY)
    found = [Candidate(binding.id, A["name"]), Candidate(binding.id, "Quiet Harbor", keys={"uscg_doc": A["doc"], "mmsi": str(NEW_MMSI)}),
             Candidate(binding.id, B["name"], keys={"uscg_doc": B["doc"]})]
    ingest.discover(ctx, None, {b.adapter: Discovery(found if b is binding else []) for b in region.enabled_sources()})
    rows = [json.loads(x) for x in (run.dir / "candidates.jsonl").read_text().splitlines()]
    assert {r["name"] for r in rows} == {B["name"]}
    assert dnc.load("CA").refuses(mmsi=str(NEW_MMSI)) and dnc.load("CA").refuses(names=["Quiet Harbor"]), "the new name and number are listed now"
    sink = SqliteSink(listed / "practice.sqlite", "CA", run.id)
    fact = {"op": "fact.upsert", "vessel_id": A["id"], "field": "length_ft", "value_json": 40, "source_id": "osint", "source_url": "https://example.com/x",
            "method": "page", "confidence": 1, "rights": "facts-only", "retrieved_at": AT}
    sink.apply([vessel_op(A), fact, vessel_op(B), {"op": "run.record", "step": "ingest", "sink": "staging", "started_at": AT, "status": "ok", "counts_json": {"renamed": [A["name"]]}, "error": None}])
    assert [r[0] for r in sink.db.execute("SELECT id FROM fleet_vessels")] == [B["id"]]
    assert sink.db.execute("SELECT count(*) FROM fleet_vessel_facts").fetchone()[0] == 0
    assert A["name"] not in str(sink.db.execute("SELECT * FROM fleet_runs").fetchall())
    sink.close()


def test_nothing_about_the_boat_is_sent(listed):
    sent = []

    class Reply:
        def __enter__(self): return self
        def __exit__(self, *_): return False
        def read(self, *_): return b"{}"

    def opener(request, timeout=0):
        sent.append(request.data.decode())
        return Reply()
    WorkerSink("https://example.com", "CA", "20261005T090000Z-aaaaaa", lambda: 1, opener=opener, token_source=lambda: "t").apply([vessel_op(A), vessel_op(B)])
    worker = process.Worker("https://example.com", opener=opener, token_source=lambda: "t")
    worker.post("watch", {"region": "CA", "run_id": "r", "rows": [{"mmsi": str(b["mmsi"]), "vessel_id": b["id"]} for b in (A, B)], "ops": []})
    trips = [{"id": "trip-" + b["slug"], "mmsi": str(b["mmsi"]), "vessel_id": b["id"]} for b in (A, B)]
    worker.post("activity", {"region": "CA", "source": "aisstream", "replace": [{"mmsi": str(b["mmsi"])} for b in (A, B)], "trips": trips,
                             "segments": [{"trip_id": t["id"]} for t in trips], "events": [{"trip_id": t["id"]} for t in trips]})
    assert len(sent) == 3
    for body in sent:
        assert str(B["mmsi"]) in body and not any(w in body for w in WORDS) and '"trip-sea-example"' not in body
    assert process.collectable("CA", {b["mmsi"]: VesselRef(b["id"], None, None) for b in (A, B)}).keys() == {B["mmsi"]}


def test_a_profile_by_hand_a_plan_and_a_confirmation_are_refused(listed, tmp_path):
    region, run = load_region("CA"), Run("CA")
    ctx = RunContext(region=region, net=None, run_dir=run.dir, clock=lambda: AT)
    folder = tmp_path / "profiles"
    write_json(folder / f"{A['id']}.json", {"vessel_id": A["id"]})
    write_json(folder / "note.json", {"boat": {"name": A["name"]}})
    snapshot = ingest.Snapshot([{"id": b["id"], "name": b["name"], "uscg_doc": b["doc"], "status": "active"} for b in (A, B)], [], [], frozenset(), [])
    counts = ingest.ingest_profiles(ctx, None, folder, load=lambda *_: snapshot, off_limits=())
    assert counts["refused"] == 2
    agent.plan_agent(ctx, None, load=lambda *_: snapshot)
    assert holding(run.dir) == []
    with pytest.raises(confirm.ConfirmError):
        confirm.add("CA", "worker", A["id"], str(A["mmsi"]), confirm.METHODS[0], "2026-10-01", "ref", lambda: {A["id"]: str(A["mmsi"])})
    assert not (listed / "CA" / "confirmations" / "worker.json").exists()


def test_count_pages_and_page_copies_leave_it_out(listed, monkeypatch):
    day = [day_counts.BoatDay("2026-10-04", "Example", b["name"] + " (SH)", b["name"], b["slug"], None, None, None, None, 5, "Full Day") for b in (A, B)]
    monkeypatch.setattr(grounds.counts, "collect", lambda *_: [SimpleNamespace(date="2026-10-04", status="ok", rows=day, from_cache=False, error=None)])
    monkeypatch.setattr(grounds, "robots_policy", lambda get: lambda url: True)
    monkeypatch.setattr(grounds, "boat_lengths", lambda *_: ({}, {}))
    registry = listed / "registry.json"
    write_json(registry, {"snapshot": {"vessels": [], "operators": [], "reviews": [], "facts": [], "advisor_slugs": []}})
    monkeypatch.setattr(grounds.match, "load_registry", lambda doc: [])
    grounds.run_counts(argparse.Namespace(start="2026-10-04", end="2026-10-04", registry=str(registry), region="CA", out=None), None, region_port=lambda c: None)
    rows = (listed / "CA" / "grounds" / "counts" / "counts-2026-10-04_2026-10-04.jsonl").read_text()
    assert B["name"] in rows and A["name"] + " (SH)" not in rows

    cache = dnc.guard(http.HTTPCache(listed / "CA" / "http-cache"), "CA")
    headers = http.Headers([("ETag", "x")])
    for n, page in enumerate((f"<li><a href='/boats/{A['slug']}.php'>Boat</a>", f"<td>{A['name']}</td>", f"<p>Come aboard the {A['name']} for a full day of fishing</p>", f"<td>{B['name']}</td>")):
        cache.store(f"https://example.com/{n}", page.encode(), headers)
    assert [cache.lookup(f"https://example.com/{n}") is not None for n in range(4)] == [False, False, False, True]


def script(name):
    spec = importlib.util.spec_from_file_location("erase_test_" + name, ROOT / "scripts" / "fleet" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_the_schedule_collector_reads_neither_its_card_nor_its_page(listed, monkeypatch):
    se = script("schedule_evidence")
    index = "https://schedule.example.test/fleet.php"
    binding = SimpleNamespace(id="synthetic", adapter="landing-pages", rights="facts-only", params={"url": index, "template": "t", "landing": "x"})
    region = SimpleNamespace(id="CA", timezone="America/Los_Angeles", landings=[], ports=[], enabled_sources=lambda: [binding])
    fetched = []

    class Page:
        def __init__(self, *_): self.times = {}
        def fetch(self, url): return url, None

        def boat(self, card, fleet_url):
            fetched.append(card["name"])
            pages[0].pages_reviewed += 1
            return SimpleNamespace(departures=[], name=card["name"])
    pages, session = [], se.CachedPageSession
    monkeypatch.setattr(se, "CachedPageSession", lambda *a: pages.append(session(*a)) or pages[0])
    monkeypatch.setattr(se, "_Page", Page)
    monkeypatch.setattr(se, "fleet_entries", lambda *_: [{"name": b["name"], "link": f"https://schedule.example.test/boats/{b['slug']}.php"} for b in (A, B)]
                        + [{"name": "Boat of the day", "link": f"https://schedule.example.test/boats/{A['slug']}.php"}])
    monkeypatch.setattr(se.FleetSession, "for_region", lambda *_, **__: SimpleNamespace(skips=[]))
    monkeypatch.setattr(se, "teck_client", lambda ctx: SimpleNamespace(get=lambda *_, **__: b"", requests=[]))
    path = listed / "CA" / "schedule-evidence" / "evidence.sqlite3"
    assert se.collect_run(region, path, listed, now=datetime(2026, 10, 12, 3, tzinfo=timezone.utc))["status"] == "ok"
    db = sqlite3.connect(path)
    assert [r[0] for r in db.execute("SELECT boat_name FROM source_pages")] == [B["name"]] and fetched == [B["name"]]
    # A card kept from before the erase is not read either.
    db.execute("INSERT INTO source_pages(source_id,page_url,boat_name,listing_order,last_listed_at) VALUES('synthetic','https://schedule.example.test/x',?,9,?)", (A["name"], AT))
    db.commit()
    db.close()
    se.collect_run(region, path, listed, now=datetime(2026, 10, 12, 6, tzinfo=timezone.utc))
    assert A["name"] not in fetched


def test_the_agent_runner_and_the_by_hand_ais_check_leave_it_out(listed, tmp_path):
    osint, nais = script("run_osint"), script("nais_presence")
    run = Run("CA")
    docs = agent.manifests("CA", run.id, run.dir, AT, [({"id": b["id"], "name": b["name"]}, []) for b in (A, B)])
    path = run.dir / "manifests" / "batch-001.json"
    write_json(path, docs[0])
    assert [b["vessel_id"] for b in osint.load_manifest(path, "CA", run.id, run.dir)["boats"]] == [B["id"]]
    assert A["id"] not in path.read_text(), "the session reads the file"
    page = listed / "CA" / "http-cache" / "agent" / "page.html"
    page.parent.mkdir(parents=True)
    page.write_text(f"<h1>{A['name']}</h1>", encoding="utf-8")
    (run.dir / "summaries").mkdir()
    (run.dir / "summaries" / "batch-001.md").write_text(f"- {A['name']}: 40 ft\n- {B['name']}: 50 ft\n", encoding="utf-8")
    for b, extra in ((A, {}), (B, {"remark": f"often beside the {A['name']}"})):
        write_json(run.dir / "profiles" / f"{b['id']}.json", {"vessel_id": b["id"], "name": b["name"], **extra})
    osint.forget_listed("CA", run.dir)
    assert page.exists() and (run.dir / "summaries" / "batch-001.md").read_text() == f"- [erased boat]: 40 ft\n- {B['name']}: 50 ft\n"
    assert [json.loads(p.read_text()) for p in (run.dir / "profiles").iterdir()] == [{"vessel_id": B["id"], "name": B["name"], "remark": "often beside the [erased boat]"}], "another boat's profile stays"
    targets = tmp_path / "targets.json"
    write_json(targets, {"A": A["mmsi"]})
    with pytest.raises(SystemExit):
        nais.main(["--region", "CA", "--from", "2026-10-01", "--to", "2026-10-01", "--targets", str(targets)])


def test_the_daily_feed_drops_it_from_new_and_replayed_days(listed, box):
    def sources():
        return {f"catches-{d}": {"id": f"catches-{d}", "kind": "charter-reports", "status": "ok", "data": {"reports": [{"boat": b["name"]} for b in (A, B)]}} for d in ("new", "old")}
    found = sources()
    collect._without_listed_boats(found)
    assert all(s["data"]["reports"] == [{"boat": B["name"]}] for s in found.values())
    (box / "CA" / "do-not-collect.json").unlink()
    found = sources()
    collect._without_listed_boats(found)
    assert all(s["data"] is None and s["status"] == "failed" for s in found.values())


def test_the_worker_and_the_collectors_decide_alike():
    cases = json.loads((FIXTURES / "fleet" / "do-not-collect" / "cases.json").read_text(encoding="utf-8"))
    listed = dnc.DoNotCollect(cases["keys"])
    for kind, value, key in cases["hashes"]:
        assert dnc.key(kind, value) == key, (kind, value)
    for case in cases["cases"]:
        assert listed.refuses(**case["who"]) == case["refused"], case["why"]
        listed.learned.clear()
    for case in cases["mentions"]:
        assert listed.mentions(case["value"]) == case["listed"], case["why"]
