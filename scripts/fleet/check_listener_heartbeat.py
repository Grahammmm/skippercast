"""Check the listener heartbeat for a just-started revision (no network)."""
from datetime import datetime
import json
import sys


def stamp(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() if value else None


def check(path, sha, since, verbose=False):
    try:
        with open(path, encoding="utf-8") as handle:
            doc = json.load(handle)
        started = stamp(doc.get("started_at"))
        last = stamp(doc.get("last_message_at"))
        written = stamp(doc.get("written_at"))
    except (OSError, ValueError, AttributeError, TypeError):
        if verbose:
            print(f"no readable heartbeat at {path}")
        return False
    fresh = doc.get("git_sha") == sha and started is not None and started >= since - 5
    paused = doc.get("paused") is True and written is not None and started is not None and written >= started
    ok = fresh and (paused or (last is not None and started is not None and last >= started))
    if ok or verbose:
        fields = ("git_sha", "started_at", "written_at", "connected", "paused", "last_message_at", "messages_per_min",
                  "watched_messages_per_min", "vessels", "reconnects", "last_error", "queue_depth", "watch_size")
        print("heartbeat: " + ", ".join(f"{name}={doc.get(name)!r}" for name in fields))
        if not fresh:
            print("heartbeat is not from the process this install started (old git_sha or started_at)")
    return ok


if __name__ == "__main__":
    path, sha, since, verbose = sys.argv[1], sys.argv[2], float(sys.argv[3]), sys.argv[4] == "verbose"
    sys.exit(0 if check(path, sha, since, verbose) else 1)
