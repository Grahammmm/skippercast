"""host_identity.py - the ONE shared host-identity rule for public-tree privacy scanners (Fable F-RECHECK F12H).

Copy this file verbatim into tools/ of avocado-shack, skippercast and DeFlock (campaign_tool/records) and pin its sha256 in
the repo's test. stdlib only. Rule H in reports/fable/HANDOFFS.md "## F-RECHECK F12H":

  The denylist describes the COMMITTING boxes, never the SCANNING host, is derived (never committed) and uses no resolver.
  S1 history : machine-derived author/committer e-mail domains in `git log HEAD` (works identically on the box and in CI).
  S2 box     : kernel nodename + its canonical names from a pure-text /etc/hosts parse + $HOME. Skipped in hosted CI.
  S3 never   : hostname -f, socket.getfqdn, gethostbyname*, getaddrinfo.
  S6 coverage: report how many patterns each source produced; shallow/unreadable history or zero coverage exits 2.
"""
from __future__ import annotations

import os
import re
import socket
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath

MACHINE_SUFFIXES = (".ts.net", ".local", ".localdomain", ".localhost", ".lan", ".internal", ".home.arpa")
GENERIC_NAMES = frozenset({
    "localhost", "localhost.localdomain", "localhost4", "localhost6", "ip6-localhost", "ip6-loopback",
    "ip6-allnodes", "ip6-allrouters", "ip6-mcastprefix", "broadcasthost",
})
GENERIC_USERS = frozenset({"runner", "github", "root", "actions"})
CI_HOMES = frozenset({"/home/runner", "/github/home"})
_BOUNDARY_L = r"(^|[^a-zA-Z0-9_.-])"
_BOUNDARY_R = r"($|[^a-zA-Z0-9_.-])"
_PATH_R = r"($|[^a-zA-Z0-9_.-])"


@dataclass
class Identities:
    """Resolver-free identity facts. `hostnames` are exact names; `homes` are absolute home directories."""
    hostnames: set[str] = field(default_factory=set)
    homes: set[str] = field(default_factory=set)
    history_count: int = 0  # patterns contributed by S1
    box_count: int = 0      # patterns contributed by S2


def is_machine_domain(domain: str, nodename: str = "") -> bool:
    """git's fallback identity is <os-user>@<hostname or fqdn>; those domains (and tailnet/mDNS/LAN suffixes) are machine
    identities. Public mail and the approved noreply form are not."""
    dom = (domain or "").strip().lower().rstrip(".")
    if not dom or dom in GENERIC_NAMES:
        return False
    if dom.endswith("users.noreply.github.com"):
        return False
    node = (nodename or "").strip().lower()
    if node and (dom == node or dom.startswith(node + ".")):
        return True
    if "." not in dom:
        return True  # single label: a bare kernel nodename
    return dom.endswith(MACHINE_SUFFIXES)


def history_identities(repo: Path, nodename: str = "", git_log=None) -> Identities:
    """S1: every author/committer e-mail in HEAD's history whose domain is machine-derived.
    `git_log` is injectable for tests; default reads complete HEAD ancestry and raises on incomplete history.
    Output is never echoed."""
    out = Identities()
    if git_log is None:
        shallow = subprocess.run(["git", "rev-parse", "--is-shallow-repository"], cwd=repo, capture_output=True,
                                 text=True, check=True)
        if shallow.stdout.strip() != "false":
            raise ValueError("shallow or unreadable history")
        result = subprocess.run(["git", "log", "--format=%ae%n%ce", "HEAD"], cwd=repo, capture_output=True,
                                text=True, check=True)
        lines = result.stdout.splitlines()
    else:
        lines = list(git_log)
    for raw in lines:
        email = raw.strip().lower()
        if "@" not in email:
            continue
        local, _, dom = email.rpartition("@")
        if not is_machine_domain(dom, nodename):
            continue
        dom = dom.rstrip(".")
        out.hostnames.add(dom)
        if local and local not in GENERIC_USERS and re.fullmatch(r"[a-z0-9._-]+", local):
            out.homes.add(f"/home/{local}")
            out.homes.add(f"/Users/{local}")
    return out


def hosts_canonical_names(nodename: str, hosts_text: str) -> set[str]:
    """S2 part: names the local hosts data associates with the kernel nodename (Debian puts the FQDN on 127.0.1.1).
    Pure text parse; case-insensitive like the hosts lookup; generic loopback names and single-label aliases other than the
    nodename are never added (they would match everywhere)."""
    node = (nodename or "").strip().lower()
    found: set[str] = set()
    if not node:
        return found
    for raw in hosts_text.splitlines():
        fields = raw.split("#", 1)[0].split()
        if len(fields) < 2:
            continue
        names = [n.lower().rstrip(".") for n in fields[1:]]
        if node not in names and node not in {n.partition(".")[0] for n in names}:
            continue
        for n in names:
            if n in GENERIC_NAMES or n == node:
                continue
            if "." in n:
                found.add(n)
    return found


def in_hosted_ci(env: dict) -> bool:
    home = env.get("HOME", "")
    return env.get("GITHUB_ACTIONS", "").lower() == "true" or str(PurePosixPath(home)) in CI_HOMES


def box_identities(env: dict, nodename: str | None = None, hosts_path: str = "/etc/hosts") -> Identities:
    """S2: the scanning host's own identity. Only meaningful when the scanner runs on a committing box; in hosted CI the
    runner's name is noise, so it contributes nothing (box_count 0) and the caller reports that."""
    out = Identities()
    if in_hosted_ci(env):
        return out
    if nodename is None:
        try:
            nodename = socket.gethostname().strip()  # kernel nodename: no resolver (RETURN 1)
        except OSError:
            nodename = ""
    if nodename:
        out.hostnames.add(nodename.lower())
        try:
            hosts_text = Path(hosts_path).read_text(encoding="utf-8", errors="replace")
        except OSError:
            hosts_text = ""
        out.hostnames |= hosts_canonical_names(nodename, hosts_text)  # canonical FQDN without NSS (RETURN 2)
    home = env.get("HOME", "")
    hp = PurePosixPath(home)
    if hp.is_absolute() and len(hp.parts) > 2:
        out.homes.add(str(hp))
    return out


def merge(*parts: Identities) -> Identities:
    out = Identities()
    for p in parts:
        out.hostnames |= p.hostnames
        out.homes |= p.homes
    return out


def host_path_patterns(ids: Identities) -> list[str]:
    """git-grep -E patterns (case-insensitive use). Each hostname yields its exact form and, for its first label, the
    supported tailnet form <label>.<tailnet>.ts.net. Boundaries identical to avocado-shack 37879edd."""
    pats: list[str] = []
    for home in sorted(ids.homes):
        pats.append(re.escape(home) + _PATH_R)
    labels: set[str] = set()
    for host in sorted(ids.hostnames):
        pats.append(_BOUNDARY_L + re.escape(host) + _BOUNDARY_R)
        labels.add(host.partition(".")[0])
    for label in sorted(labels):
        if label and label not in GENERIC_NAMES:
            pats.append(_BOUNDARY_L + re.escape(label) + r"\.[a-zA-Z0-9-]+\.ts\.net" + _BOUNDARY_R)
    return pats


def count_findings(root: Path, patterns: list[str]) -> int:
    """Committed blobs only (git grep HEAD); -h -c so no path or text is ever read back. Unchanged from 37879edd."""
    if not patterns:
        return 0
    command = ["git", "grep", "--no-textconv", "-I", "-h", "-c", "-i", "-E"]
    for pattern in patterns:
        command.extend(["-e", pattern])
    result = subprocess.run([*command, "HEAD", "--"], cwd=root, capture_output=True, check=False)
    if result.returncode == 1 and not result.stderr:
        return 0
    result.check_returncode()
    return sum(int(line) for line in result.stdout.splitlines())


def run(root: Path, env: dict | None = None, fail_on_match: bool = False, nodename: str | None = None,
        hosts_path: str = "/etc/hosts", out=None, err=None) -> int:
    """Report: `Public tree privacy scan: N matching text lines (sources: history=H box=B; <mode>).`
    exit 0 report-only / 1 when fail_on_match and N>0 / 2 when the scan is incomplete or has ZERO coverage."""
    env = dict(os.environ if env is None else env)
    out = out or sys.stdout
    err = err or sys.stderr
    node_for_history = nodename
    if node_for_history is None and not in_hosted_ci(env):
        try:
            node_for_history = socket.gethostname().strip()
        except OSError:
            node_for_history = ""
    try:
        hist = history_identities(root, node_for_history or "")
    except (OSError, ValueError, subprocess.SubprocessError):
        print("Public tree privacy scan incomplete: shallow/unreadable history.", file=err)
        return 2
    box = box_identities(env, nodename=nodename, hosts_path=hosts_path)
    hist_pats = host_path_patterns(hist)
    box_pats = host_path_patterns(box)
    patterns = host_path_patterns(merge(hist, box))
    mode = "fail-on-match" if fail_on_match else "report only"
    try:
        count = count_findings(root, patterns)
    except (OSError, ValueError, subprocess.SubprocessError):
        print("Public tree privacy scan incomplete: unable to scan the requested tree.", file=err)
        return 2
    print(f"Public tree privacy scan: {count} matching text lines (sources: history={len(hist_pats)} "
          f"box={len(box_pats)}; {mode}).", file=out)
    if not patterns:
        print("Public tree privacy scan incomplete: no host identity available (zero coverage).", file=err)
        return 2
    if fail_on_match and count:
        return 1
    return 0


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    fail = "--fail-on-match" in argv
    return run(Path(__file__).resolve().parents[1], fail_on_match=fail)


if __name__ == "__main__":
    raise SystemExit(main())
