"""Our own computer's side of the erase proof on the staging copy (docs/staging.md, "The erase proof"); scripts/staging/erase.mjs starts it.

``erase_box.py <folder> <what>``, with the run's two made-up boats in ``<folder>/boats.json``. Every file is in that folder, and the code that
clears, lists and refuses is the real one (``skippercast.fleet``). Prints one JSON line: counts and paths inside the folder, never an address or a key.

    fill   fetch the list, then write both boats into every kind of file the collectors keep, two papers and a feed file
    look   which files say the first boat, and how often; what each file says of the second, as a hash; and the radio numbers on the person's list, by themselves
    clear  the real erase run: fetch the list and the open jobs, clear, post the receipts
    list   what that run left to a person, and whether it still says the boat
    papers a person's look through the pictures and PDFs: those of the erased boat go
    feeds  the real ``erase --feeds`` on the copy of the feeds
    back   try to collect the first boat again
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "src"), str(ROOT)]

from skippercast.fleet import do_not_collect, erase  # noqa: E402
from skippercast.fleet.ais.process import Worker  # noqa: E402
from skippercast.fleet.ais.store import AisStore  # noqa: E402
from skippercast.fleet.ops import id32  # noqa: E402
from tests import fleet_files as files  # noqa: E402

FEED = "data/erase-proof"


def door() -> Worker:
    """The staging wrapper's own paths (server/staging-door.ts), by staging's key. Never a GitHub identity."""
    worker = Worker(os.environ["SITE"], token_source=lambda: os.environ["BP_TEST_TEST_CALLER_KEY"])
    worker.audience = worker.base + "/staging/jobs"
    return worker


def says(home: Path, boat: dict) -> dict[str, int]:
    """Each file that says the boat, in its text, its rows, its name, or in bytes that a delete left behind."""
    words = [*files.words(boat), files.sheet(boat)["trip_id"], id32(boat["slug"])]
    texts = {**files.contents(home), **{str(p): p.read_bytes().decode("latin-1") for p in home.rglob("*-wal")}}
    texts.pop(str(home / "boats.json"), None)
    if (listed := str(home / "fleet" / "CA" / erase.BY_HAND)) in texts:
        texts[listed] = json.dumps({**json.loads(texts[listed]), "radios": []})
    found = {str(Path(p).relative_to(home)): sum((text + p).count(w) for w in words) for p, text in texts.items()}
    return {p: n for p, n in found.items() if n}


def main(home: Path, what: str) -> object:
    boats = [{**b, "mmsi": int(b["mmsi"])} for b in json.loads((home / "boats.json").read_text(encoding="utf-8"))]
    a, b = boats
    var = home / "fleet"
    os.environ.pop(do_not_collect.ENV, None)
    os.environ.update(SKIPPERCAST_FLEET_VAR=str(var), SKIPPERCAST_FLEET_ARCHIVE=str(home / "archive"))
    papers = [var / "osint" / f"paper-{n}.pdf" for n in (1, 2)]
    if what == "fill":
        (home / "archive").mkdir()
        do_not_collect.sync("CA", door(), var)
        files.fill(var, home, boats)
        for path, boat in zip(papers, boats):
            path.write_text(f"%PDF made up: {boat['name']} (paper)\n", encoding="utf-8")
        files.write_json(home / "feeds" / FEED / f"{a['mark']}.json", {"reports": [{"boat": x["name"], "id": x["slug"]} for x in boats]})
        return {"feed": f"{FEED}/{a['mark']}.json"}
    if what == "look":
        return {"a": says(home, a), "b": records(home, b),
                "radios": sorted(do_not_collect.by_hand(var / "CA" / erase.BY_HAND))}
    if what == "clear":
        return erase.run("CA", door(), var=var, settle=0)   # no radio listener writes here, so there is none to wait for
    if what == "list":
        left = says(home, a)
        return [{"store": f["store"], "path": f["path"], "says": any(p.endswith(f["path"]) for p in left)} for f in do_not_collect.files_by_hand(var / "CA" / erase.BY_HAND)]
    if what == "papers":
        gone = [p for p in papers if p.exists() and a["name"] in p.read_text(encoding="utf-8")]
        for path in gone:
            path.unlink()
        return {"removed": len(gone)}
    if what == "feeds":
        return {"code": erase.main(["--region", "CA", "--feeds", str(home / "feeds")])}
    if what == "back":
        kept = do_not_collect.screen("CA", [files.vessel_op(x) for x in boats], ops=True)
        AisStore(var / "CA" / "ais").write([files.fix(a, 50)], [files.fix(a, 51)], [files.static(a)])
        return {"kept": [x["id"] for x in kept]}
    raise ValueError("no such step")


def records(home: Path, boat: dict) -> dict[str, str]:
    """A hash of all that each file says of the boat: the whole file when its name says it, else each row, line, or entry of a JSON file, with everything in it.
    What stands beside those may change: the other boat goes, and with it free pages, commas and places in a list."""
    words, out = [*files.words(boat), files.sheet(boat)["trip_id"], id32(boat["slug"])], {}

    def said(value: object) -> bool:
        return any(w in json.dumps(value) for w in words)

    def entries(value: object) -> list:
        if isinstance(value, list):
            return [e for v in value for e in (entries(v) if isinstance(v, (dict, list)) else [v] if said(v) else [])]
        if any(said(v) for v in value.values() if not isinstance(v, (dict, list))):
            return [value]
        return [e for k, v in value.items() for e in ([{k: v}] if said(k) else entries(v) if isinstance(v, (dict, list)) else [])]

    for path, text in files.contents(home, raw=False).items():
        name = str(Path(path).relative_to(home))
        if name == "boats.json":
            continue
        its = [text] if any(w in name for w in words) else [json.dumps(e, sort_keys=True) for e in entries([json.loads(line) for line in text.splitlines()] if name.endswith(".jsonl") else json.loads(text))] \
            if name.endswith((".json", ".jsonl")) else [line for line in text.splitlines() if any(w in line for w in words)]
        if its:
            out[name] = hashlib.sha256("\n".join(sorted(its)).encode()).hexdigest()
    return out


if __name__ == "__main__":
    try:
        print(json.dumps(main(Path(sys.argv[1]).resolve(), sys.argv[2])))
    except Exception as error:  # the job's log is public, and a message can repeat the address
        print(json.dumps({"stopped": type(error).__name__}))
        sys.exit(3)
