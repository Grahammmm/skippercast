"""Two made-up boats of one operator in every kind of file the collectors keep, and what in those files still names one.

``tests/unit/test_fleet_erase.py`` erases the first one here; ``scripts/staging/erase_box.py`` does it for the proof on the staging copy
(docs/staging.md), with two boats of its own. So a new kind of file that is added here is in both.
"""
from __future__ import annotations

import json
from pathlib import Path
import sqlite3

from skippercast.fleet.ais import archive, events, validate
from skippercast.fleet.ais.process import State
from skippercast.fleet.ais.sources.base import AisPosition, AisStatic
from skippercast.fleet.ais.store import AisStore
from skippercast.fleet.config import load_region
from skippercast.fleet.ops import id32
from skippercast.fleet.sinks import SqliteSink

T0 = 1_791_190_800_000   # 2026-10-05T09:00:00Z
AT = "2026-10-05T09:00:00.000Z"
A = {"id": id32("CA:uscg:9900001"), "slug": "sea-example", "name": "Sea Example", "norm": "SEAEXAMPLE", "doc": "9900001", "mmsi": 366999001, "cs": "WZZ9901"}
B = {"id": id32("CA:uscg:9900002"), "slug": "sea-example-ii", "name": "Sea Example II", "norm": "SEAEXAMPLE2", "doc": "9900002", "mmsi": 366999002, "cs": "WZZ9902"}


def words(boat):
    """How a boat stands in these files. The second boat's name begins with the first one's, so a name counts only up to its end."""
    name, slug = boat["name"], boat["slug"]
    return [boat["id"], boat["doc"], str(boat["mmsi"]), boat["cs"], f'{name}"', f"{name}<", f'{name.upper()}"', f'{slug}"', f"{slug}.", f"{slug}-sh", f"{name} (", f'{boat["norm"]}"']


WORDS = words(A)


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


def fill(var: Path, tmp: Path, boats=(A, B)) -> None:
    """At least one row of both boats in every file a collector keeps."""
    A, B = boats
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


def contents(folder: Path, raw: bool = True) -> dict[str, str]:
    """Every file as text; a SQLite file as its rows, plus (``raw``) its bytes for pages a delete left behind."""
    out = {}
    for path in sorted(p for p in folder.rglob("*") if p.is_file() and p.name != "do-not-collect.json" and p.suffix != ".lock"):
        if path.suffix in (".sqlite", ".sqlite3"):
            db = sqlite3.connect(path)
            rows = [json.dumps(r) for (t,) in db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall() for r in db.execute(f'SELECT * FROM "{t}"')]
            db.close()
            out[str(path)] = "\n".join(rows) + (path.read_bytes().decode("latin-1") if raw else "")
        elif not path.name.endswith(("-wal", "-shm")):
            out[str(path)] = path.read_text(encoding="utf-8")
    return out


def holding(folder: Path, words=WORDS) -> list[str]:
    return [f"{path}: {w}" for path, text in contents(folder).items() for w in words if w in text]


def write_report(checks, edit=lambda doc: doc, text=lambda md: md):
    """The classifier's report as the program writes it, measured over two trips; ``edit`` and ``text`` change it."""
    doc = validate.report(load_region("CA"), checks / "none")
    doc["coverage"].update(ports={"morro-bay": 2}, modes={"transit": 2}, months={"2026-10": 2}, labelled_share=[0.5, 1.0])
    doc["labels"] = {"admin": 2}
    write_json(checks / "report.json", edit(doc))
    (checks / "report.md").write_text(text(validate.markdown(doc)), encoding="utf-8")
