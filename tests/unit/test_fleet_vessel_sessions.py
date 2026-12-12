"""Vessel-scoped sessions on an existing plan. Only a synthetic provider runs."""
import json
from pathlib import Path
import re
from types import SimpleNamespace

from tests.unit.test_f21_07_audit import write_profile
from tests.unit.test_fleet_run_osint import Harness, run_osint


def recorder(seen, fail_at=None):
    def run(cmd, prompt, _cwd, _env, out, _err, timeout, *, live):
        path = Path(re.search(r"batch manifest (\S+\.json)", prompt)[1])
        doc = json.loads(path.read_text())
        boats = [b["vessel_id"] for b in doc["boats"]]
        turns = int(cmd[cmd.index("--max-turns") + 1])
        seen.append((boats, turns, path, out, timeout))
        if len(seen) == fail_at:
            return 1, False
        for boat in boats:
            write_profile(doc, boat)
        out.write_text(json.dumps({"subtype": "success", "num_turns": 1}))
        return 0, False
    return run


def test_one_context_per_vessel_and_one_budget_for_the_batch(tmp_path):
    h = Harness(tmp_path, boats=3, batch_size=3)
    original = h.run_dir / "manifests/batch-001.json"
    before = original.read_bytes()
    seen = []
    code, counts = h.run(session=recorder(seen), max_turns=8, timeout_min=12)
    assert (code, counts["done"], counts["profiles"]) == (0, 1, 3)
    assert [boats for boats, *_ in seen] == [[v["vessel_id"]] for v in h.docs[0]["boats"]]
    assert [row[1] for row in seen] == [3, 3, 2]
    assert len({row[2] for row in seen}) == len({row[3] for row in seen}) == 3
    assert all(0 < row[4] <= 720 for row in seen)
    assert h.state()["osint"]["batches"]["batch-001"]["num_turns"] == 3
    assert original.read_bytes() == before


def test_retry_never_resends_a_completed_vessel(tmp_path):
    h = Harness(tmp_path, boats=3, batch_size=3)
    first, second, third = [b["vessel_id"] for b in h.docs[0]["boats"]]
    seen = []
    code, counts = h.run(session=recorder(seen, fail_at=2), max_turns=8)
    assert (code, counts["done"], counts["profiles"]) == (0, 1, 3)
    assert [row[0] for row in seen] == [[first], [second], [second], [third]]
    assert sum(row[1] for row in seen[:2]) <= 8
    assert sum(row[1] for row in seen[2:]) <= 8
    assert h.state()["osint"]["batches"]["batch-001"]["attempts"] == 2


def test_one_clock_for_the_batch_and_no_restart_of_completed_work(tmp_path, monkeypatch):
    h = Harness(tmp_path, boats=3, batch_size=3)
    seen = []
    clock = [0.0]
    monkeypatch.setattr(run_osint, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    invoke = recorder(seen)

    def consume(*args, **kwargs):
        clock[0] += 20
        return invoke(*args, **kwargs)

    code, counts = h.run(session=consume, timeout_min=1)
    assert (code, counts["done"]) == (0, 1)
    assert [row[4] for row in seen] == [60, 40, 20]


def test_stop_between_vessels_at_the_run_deadline(tmp_path, monkeypatch):
    h = Harness(tmp_path, boats=2, batch_size=2)
    seen = []
    clock = [0.0]
    monkeypatch.setattr(run_osint, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    invoke = recorder(seen)

    def consume(*args, **kwargs):
        clock[0] += 61
        return invoke(*args, **kwargs)

    code, counts = h.run(session=consume, deadline_min=6)
    assert (code, counts["profiles"], counts["stopped"]) == (1, 1, "deadline")
    assert len(seen) == 1
    code, counts = h.run(session=invoke)
    assert (code, counts["done"], counts["profiles"]) == (0, 1, 2)
    assert [row[0] for row in seen] == [[b["vessel_id"]] for b in h.docs[0]["boats"]]


def test_small_turn_budget_leaves_remaining_work_for_resume(tmp_path):
    h = Harness(tmp_path, boats=3, batch_size=3)
    seen = []
    code, counts = h.run(session=recorder(seen), max_turns=2)
    assert (code, counts["partial"], counts["profiles"]) == (1, 1, 2)
    assert [row[1] for row in seen] == [1, 1]
    code, counts = h.run(session=recorder(seen), max_turns=2)
    assert (code, counts["done"], counts["profiles"]) == (0, 1, 3)
    assert [row[0] for row in seen] == [[b["vessel_id"]] for b in h.docs[0]["boats"]]
