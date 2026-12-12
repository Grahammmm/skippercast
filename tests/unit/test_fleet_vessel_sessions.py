"""Vessel-scoped sessions on an existing plan. Only a synthetic provider runs."""
import json
from pathlib import Path
import re
from types import SimpleNamespace

import pytest

from tests.unit.test_f21_07_audit import write_profile
from tests.unit.test_fleet_run_osint import Harness, run_osint


def recorder(seen, fail_at=None, costs=None):
    def run(cmd, prompt, _cwd, _env, out, _err, timeout, *, live):
        path = Path(re.search(r"batch manifest (\S+\.json)", prompt)[1])
        doc = json.loads(path.read_text())
        boats = [b["vessel_id"] for b in doc["boats"]]
        turns = int(cmd[cmd.index("--max-turns") + 1])
        seen.append((boats, turns, path, out, timeout))
        if len(seen) == fail_at:
            return 1, False
        cost = (costs or {}).get(boats[0], 1) if boats else 1
        if turns < cost:
            out.write_text(json.dumps({"subtype": "error_max_turns", "num_turns": turns}))
            return 1, False
        for boat in boats:
            write_profile(doc, boat)
        out.write_text(json.dumps({"subtype": "success", "num_turns": cost}))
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
    assert [row[1] for row in seen] == [8, 7, 6]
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
    assert [row[1] for row in seen] == [8, 7, 8, 7]
    assert h.state()["osint"]["batches"]["batch-001"]["attempts"] == 2


def test_twenty_vessels_resume_when_the_first_needs_an_eleventh_turn(tmp_path):
    h = Harness(tmp_path, boats=20, batch_size=20)
    boats = [b["vessel_id"] for b in h.docs[0]["boats"]]
    seen = []
    provider = recorder(seen, costs={boats[0]: 11})

    # This provider cannot produce the first profile at ten turns, even on retry.
    code, counts = h.run(session=provider, max_turns=10)
    assert (code, counts["failed"], counts["profiles"]) == (1, 1, 0)
    assert [row[0] for row in seen] == [[boats[0]]] * 2
    first_limits = [row[1] for row in seen]

    seen.clear()
    code, counts = h.run(session=provider, max_turns=200)
    assert (code, counts["done"], counts["profiles"]) == (0, 1, 20)
    assert first_limits == [10, 10]
    assert [row[0] for row in seen] == [[boat] for boat in boats]
    assert [row[1] for row in seen] == [200, *range(189, 170, -1)]
    assert h.state()["osint"]["batches"]["batch-001"]["num_turns"] == 30


def test_retry_spends_only_the_new_attempt_budget_on_missing_vessels(tmp_path):
    h = Harness(tmp_path, boats=3, batch_size=3)
    first, second, third = [b["vessel_id"] for b in h.docs[0]["boats"]]
    seen = []
    provider = recorder(seen, costs={first: 2, second: 11})
    code, counts = h.run(session=provider, max_turns=12)
    assert (code, counts["done"], counts["profiles"]) == (0, 1, 3)
    assert [(row[0], row[1]) for row in seen] == [
        ([first], 12), ([second], 10), ([second], 12), ([third], 1),
    ]
    batch = h.state()["osint"]["batches"]["batch-001"]
    assert (batch["attempts"], batch["num_turns"]) == (2, 12)


@pytest.mark.parametrize("count", [None, True, 0, -1, 1.5, "1", 9])
def test_unusable_accounting_never_grants_a_second_budget(tmp_path, count):
    h = Harness(tmp_path, boats=2, batch_size=2)
    seen = []
    invoke = recorder(seen)

    def uncounted(cmd, prompt, cwd, env, out, err, timeout, *, live):
        status = invoke(cmd, prompt, cwd, env, out, err, timeout, live=live)
        result = {"subtype": "success"}
        if count is not None:
            result["num_turns"] = count
        out.write_text(json.dumps(result))
        return status

    code, counts = h.run(session=uncounted, max_turns=8)
    assert (code, counts["partial"], counts["profiles"]) == (1, 1, 1)
    assert [row[1] for row in seen] == [8]
    assert h.state()["osint"]["batches"]["batch-001"]["num_turns"] is None
    code, counts = h.run(session=invoke, max_turns=8)
    assert (code, counts["done"], counts["profiles"]) == (0, 1, 2)
    assert [row[0] for row in seen] == [[b["vessel_id"]] for b in h.docs[0]["boats"]]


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
    assert [row[1] for row in seen] == [2, 1]
    code, counts = h.run(session=recorder(seen), max_turns=2)
    assert (code, counts["done"], counts["profiles"]) == (0, 1, 3)
    assert [row[0] for row in seen] == [[b["vessel_id"]] for b in h.docs[0]["boats"]]
