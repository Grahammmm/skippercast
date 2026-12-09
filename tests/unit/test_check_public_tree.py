"""Rule H T1–T12: offline identity derivation, committed scope and count-only reporting."""
import contextlib
import hashlib
import io
import os
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tools import host_identity as hi
from tests._support import ROOT

NODE = "fixture-node"
FQDN_HOSTS = "fixture-node.fixture.invalid"          # canonical name from a hosts file (RETURN 2 shape)
FQDN_TS = "fixture-node.tailabcd.ts.net"              # MagicDNS/tailnet form (the real #2120 leak shape)
GIT_ENV_BASE = {"GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_SYSTEM": "/dev/null"}


def git(repo, *args, author=None, committer=None):
    env = dict(os.environ, **GIT_ENV_BASE)
    env.setdefault("HOME", str(repo))
    a = author or "9+fixture@users.noreply.github.com"
    c = committer or a
    env.update({"GIT_AUTHOR_NAME": "f", "GIT_AUTHOR_EMAIL": a, "GIT_COMMITTER_NAME": "f", "GIT_COMMITTER_EMAIL": c})
    return subprocess.run(["git", *args], cwd=repo, env=env, capture_output=True, text=True, check=True)


def make_repo(directory, files, identities):
    repo = Path(directory)
    git(repo, "init", "-q", "-b", "main")
    for i, ((name, text), (a, c)) in enumerate(zip(files, identities)):
        (repo / name).write_text(text, encoding="utf-8")
        git(repo, "add", name)
        git(repo, "commit", "-q", "-m", f"c{i}", author=a, committer=c)
    return repo


def forbid_resolver():
    boom = AssertionError("resolver call")
    return contextlib.ExitStack(), [
        patch.object(socket, "getfqdn", side_effect=boom),
        patch.object(socket, "gethostbyname", side_effect=boom),
        patch.object(socket, "gethostbyname_ex", side_effect=boom),
        patch.object(socket, "gethostbyaddr", side_effect=boom),
        patch.object(socket, "getaddrinfo", side_effect=boom),
    ]


class RuleH(unittest.TestCase):
    def test_shared_module_matches_rule_h_pin(self):
        # An uncoordinated edit would make the same scan mean different things across repos.
        self.assertEqual(hashlib.sha256(Path(hi.__file__).read_bytes()).hexdigest(),
                         "542d17880bbe8e60cdc02540f2a892e45835f4fb1c52280bfef2b7b74630764f")

    def test_T1_no_resolver_on_any_path(self):
        stack, patches = forbid_resolver()
        with stack, tempfile.TemporaryDirectory() as d:
            for p in patches:
                stack.enter_context(p)
            repo = make_repo(d, [("a.txt", "x\n")], [("u@" + FQDN_TS, "u@" + FQDN_TS)])
            out, err = io.StringIO(), io.StringIO()
            hosts = Path(d) / "hosts"
            hosts.write_text(f"127.0.1.1 {FQDN_HOSTS} {NODE}\n")
            code = hi.run(repo, env={"HOME": "/home/fixture.person"}, nodename=NODE, hosts_path=str(hosts), out=out, err=err)
        self.assertEqual(code, 0, err.getvalue())

    def test_T2_history_machine_domains_and_homes(self):
        log = ["u@" + FQDN_TS, "9+x@users.noreply.github.com", "y@gmail.com", "bob@fixturebox", "r@localhost",
               "runner@fixturebox", "z@Fixture-Node.Fixture.Invalid."]
        ids = hi.history_identities(Path("."), nodename=NODE, git_log=log)
        self.assertEqual(ids.hostnames, {FQDN_TS, "fixturebox", FQDN_HOSTS})
        self.assertEqual(ids.homes, {"/home/u", "/Users/u", "/home/bob", "/Users/bob", "/home/z", "/Users/z"})

    def test_T3_hosts_canonical_name_for_short_nodename(self):  # RETURN 2 control
        text = f"127.0.0.1 localhost\n127.0.1.1 {FQDN_HOSTS} {NODE}\n::1 ip6-localhost ip6-loopback\n"
        self.assertEqual(hi.hosts_canonical_names(NODE, text), {FQDN_HOSTS})
        self.assertEqual(hi.hosts_canonical_names(NODE.upper(), text), {FQDN_HOSTS})

    def test_T4_hosts_without_entry_keeps_nodename_and_tailnet(self):  # RETURN 1 control
        ids = hi.box_identities({"HOME": "/home/fixture.person"}, nodename=NODE, hosts_path="/nonexistent/hosts")
        self.assertEqual(ids.hostnames, {NODE})
        pats = hi.host_path_patterns(ids)
        self.assertTrue(any("ts\\.net" in p for p in pats))

    def test_T5_generic_and_single_label_aliases_never_added(self):
        text = f"127.0.0.1 localhost {NODE} box\n100.1.2.3 {FQDN_TS} {NODE}\n"
        self.assertEqual(hi.hosts_canonical_names(NODE, text), {FQDN_TS})

    def test_T6_hosted_ci_contributes_no_box_identity(self):
        for env in ({"HOME": "/home/runner"}, {"HOME": "/root", "GITHUB_ACTIONS": "true"}, {"HOME": "/github/home"}):
            ids = hi.box_identities(env, nodename="fv-az123-456")
            self.assertEqual((ids.hostnames, ids.homes), (set(), set()), env)
        ids = hi.box_identities({"HOME": "/home/fixture.person"}, nodename=NODE, hosts_path="/nonexistent")
        self.assertEqual(ids.homes, {"/home/fixture.person"})

    def test_T7_pattern_boundaries_match_37879edd_corpus(self):
        home = "/home/fixture.person"
        ids = hi.Identities(hostnames={FQDN_HOSTS}, homes={home})
        pats = hi.host_path_patterns(ids)
        runner_home = "/home/runner"
        corpus = (f"path: {home}/report.md\nhost: {FQDN_HOSTS.upper()}\nalternate: {FQDN_TS}\n"
                  f"CI: {runner_home}/work\nlookalike: {home}-other/report.md\nlookalike: {FQDN_HOSTS}.example\n")
        cmd = ["grep", "-n", "-i", "-E"]
        for p in pats:
            cmd += ["-e", p]
        res = subprocess.run(cmd, input=corpus, capture_output=True, text=True)
        self.assertEqual([l.split(":", 1)[0] for l in res.stdout.splitlines()], ["1", "2", "3"])

    def test_T8_output_is_counts_only_even_on_error(self):
        with tempfile.TemporaryDirectory() as d:
            home = "/home/u"
            repo = make_repo(d, [("a.txt", f"{FQDN_TS} {home}/x\n")], [("u@" + FQDN_TS, "u@" + FQDN_TS)])
            out, err = io.StringIO(), io.StringIO()
            hi.run(repo, env={"HOME": "/home/fixture.person"}, nodename=NODE, hosts_path="/nonexistent", out=out, err=err)
            boom = subprocess.CalledProcessError(128, ["git"], stderr=b"/home/u secret path")
            out2, err2 = io.StringIO(), io.StringIO()
            with patch.object(hi, "count_findings", side_effect=boom):
                code = hi.run(repo, env={"HOME": "/home/fixture.person"}, nodename=NODE, hosts_path="/nonexistent",
                              out=out2, err=err2)
        self.assertEqual(code, 2)
        for s in (out.getvalue(), err.getvalue(), out2.getvalue(), err2.getvalue()):
            for secret in (FQDN_TS, NODE, "/home/u", "/home/fixture.person", "secret path"):
                self.assertNotIn(secret, s)

    def test_T9_zero_coverage_is_exit_2_not_silent_zero(self):
        with tempfile.TemporaryDirectory() as d:
            repo = make_repo(d, [("a.txt", "clean\n")], [(None, None)])  # noreply history only
            out, err = io.StringIO(), io.StringIO()
            code = hi.run(repo, env={"HOME": "/home/runner", "GITHUB_ACTIONS": "true"}, nodename="fv-az1", out=out, err=err)
        self.assertEqual(code, 2)
        self.assertIn("history=0 box=0", out.getvalue())
        self.assertIn("zero coverage", err.getvalue())

    def test_T10_fail_on_match_flag(self):
        with tempfile.TemporaryDirectory() as d:
            repo = make_repo(d, [("a.txt", f"{FQDN_TS}\n")], [("u@" + FQDN_TS, "u@" + FQDN_TS)])
            env = {"HOME": "/home/runner", "GITHUB_ACTIONS": "true"}
            self.assertEqual(hi.run(repo, env=env, nodename="fv", out=io.StringIO(), err=io.StringIO()), 0)
            self.assertEqual(hi.run(repo, env=env, nodename="fv", fail_on_match=True, out=io.StringIO(), err=io.StringIO()), 1)

    def test_T10b_ci_entry_point_is_blocking(self):
        """The CI step runs tools/check_public_tree.py: a committed box name must fail it, not just be counted."""
        with tempfile.TemporaryDirectory() as d:
            repo = make_repo(d, [("a.txt", f"{FQDN_TS}\n")], [("u@" + FQDN_TS, "u@" + FQDN_TS)])
            (repo / "tools").mkdir()
            for name in ("check_public_tree.py", "host_identity.py"):
                (repo / "tools" / name).write_bytes((ROOT / "tools" / name).read_bytes())
            env = dict(os.environ, HOME="/home/runner", GITHUB_ACTIONS="true")
            dirty = subprocess.run([sys.executable, "tools/check_public_tree.py"], cwd=repo, env=env, capture_output=True,
                                   text=True)
            (repo / "a.txt").write_text("clean\n", encoding="utf-8")
            git(repo, "commit", "-q", "-am", "clean")
            clean = subprocess.run([sys.executable, "tools/check_public_tree.py"], cwd=repo, env=env, capture_output=True,
                                   text=True)
        self.assertEqual(dirty.returncode, 1, dirty.stderr)
        self.assertIn("scan: 1 matching", dirty.stdout)
        self.assertNotIn(FQDN_TS, dirty.stdout + dirty.stderr)
        self.assertEqual(clean.returncode, 0, clean.stderr)

    def test_T11_return2_end_to_end_on_a_box(self):
        with tempfile.TemporaryDirectory() as d:
            repo = make_repo(d, [("a.txt", f"see {FQDN_HOSTS} today\n")], [(None, None)])
            hosts = Path(d) / "hosts"
            hosts.write_text(f"127.0.1.1 {FQDN_HOSTS} {NODE}\n")
            out = io.StringIO()
            hi.run(repo, env={"HOME": "/home/fixture.person"}, nodename=NODE, hosts_path=str(hosts), out=out, err=io.StringIO())
            self.assertIn("scan: 1 matching", out.getvalue())
            out = io.StringIO()
            hi.run(repo, env={"HOME": "/home/fixture.person"}, nodename=NODE, hosts_path="/nonexistent", out=out, err=io.StringIO())
            self.assertIn("scan: 0 matching", out.getvalue())  # the RETURN-2 symptom, now visible as box=<n> coverage

    def test_T12_hosted_ci_counts_the_committing_box_not_the_runner(self):
        """A runner-only denylist misses both lines; dirty and staged content must not add hits."""
        with tempfile.TemporaryDirectory() as d:
            home = "/home/u"
            repo = make_repo(d, [("doc.md", f"built on {FQDN_TS}\nlog at {home}/x.log\n")],
                             [("u@" + FQDN_TS, "u@" + FQDN_TS)])
            self.assertEqual(hi.count_findings(repo, ["fv-az123-456"]), 0)
            (repo / "doc.md").write_text("dirty and clean of identities\n")
            (repo / "staged.md").write_text(f"{FQDN_TS}\n" * 4)
            git(repo, "add", "staged.md")
            out = io.StringIO()
            code = hi.run(repo, env={"HOME": "/home/runner", "GITHUB_ACTIONS": "true"}, nodename="fv-az123-456",
                          out=out, err=io.StringIO())
        self.assertEqual(code, 0)
        self.assertIn("scan: 2 matching", out.getvalue())
        self.assertIn("box=0", out.getvalue())


    def test_T13_shallow_history_cannot_pass_with_box_coverage(self):
        # Box identity alone used to mask a truncated history (and certify a partial scan).
        self._assert_incomplete_history(shallow="true\n", log_rc=0, expected_commands=["rev-parse"])

    def test_T14_failed_history_log_cannot_pass_with_box_coverage(self):
        # A failed log used to be treated as an empty but readable history.
        self._assert_incomplete_history(shallow="false\n", log_rc=128, expected_commands=["rev-parse", "log"])

    def _assert_incomplete_history(self, *, shallow, log_rc, expected_commands):
        out, err = io.StringIO(), io.StringIO()
        commands = []

        def git_result(args, **kwargs):
            commands.append(args[1])
            if args[1] == "rev-parse":
                self.assertEqual(args[2:], ["--is-shallow-repository"])
                result = subprocess.CompletedProcess(args, 0, stdout=shallow, stderr="")
            else:
                self.assertEqual(args[1], "log")
                result = subprocess.CompletedProcess(args, log_rc, stdout="u@" + FQDN_TS, stderr=FQDN_HOSTS)
            if kwargs.get("check"):
                result.check_returncode()
            return result

        with patch.object(hi.subprocess, "run", side_effect=git_result), patch.object(hi, "count_findings", return_value=0) as scan:
            code = hi.run(Path("."), env={"HOME": "/home/fixture.person"}, nodename=NODE, hosts_path="/nonexistent",
                          out=out, err=err)
        self.assertEqual(code, 2)
        self.assertEqual(out.getvalue(), "")
        self.assertEqual(err.getvalue(), "Public tree privacy scan incomplete: shallow/unreadable history.\n")
        self.assertEqual(commands, expected_commands)
        scan.assert_not_called()


if __name__ == "__main__":
    unittest.main()
