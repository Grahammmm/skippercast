"""Offline checks for local documentation links and accidental private material.

This is a small release guard, not an exhaustive secret-scanning product.
Only paths/rule names are printed on a match, never a potential secret value.
"""

from pathlib import Path
import hashlib
import json
import re
import sys
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
IGNORED = {".git", ".venv", "var", "__pycache__", ".ruff_cache", ".pytest_cache", "build", "node_modules", ".wrangler", "test-results", "playwright-report"}
PATTERNS = {
    "private home path": re.compile(r"/(?:Users|home)/[A-Za-z0-9_.-]+/"),
    "private tailnet address": re.compile(r"\b100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.\d+\.\d+\b"),
    "GitHub credential": re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b"),
    "bot credential": re.compile(r"\b\d{8,}:[A-Za-z0-9_-]{30,}\b"),
    "private key": re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----"),
}
LINK = re.compile(r"\[[^\]]*\]\(([^)]+)\)")
# These files moved to the private repository; no file or folder with the name comes back.
PRIVATE_NAME = re.compile(r"fish[-_]?brain", re.I)

# Text Advisor fixtures, plan and runbooks (docs/plans/text-advisor/02-data-model.md
# § Privacy invariants): phone numbers only from the fictional 555 series, and
# Instagram handles only from catalog/advisor/fixture-handles.json.
ADVISOR_SCOPES = ("tests/fixtures/advisor/", "docs/plans/text-advisor/")
ADVISOR_RUNBOOK = re.compile(r"docs/operations/runbooks/advisor-[^/]+\.md")
# The charter fleet fixtures and plan get the same scan (docs/plans/charter-fleet/design.md § 17):
# registry data, OSINT output, positions and outreach never enter the repository.
FLEET_SCOPES = ("tests/fixtures/fleet/", "docs/plans/charter-fleet/")
# The advisor's test files get the handle rule too (hardening, threat model § 9.10): an @mention, or a quoted
# value of a handle field (instagram: '...', username: "...", collaborators: ['...']), must be a listed handle.
ADVISOR_TESTS = re.compile(r"tests/test_advisor_[^/]+\.mjs")
JS_HANDLE = re.compile(r"\b(?:instagram|username|handle|ig_handle|ig_username)\s*:\s*(['\"])(@?[A-Za-z0-9._]{1,30})\1")
JS_COLLABORATORS = re.compile(r"\bcollaborators\s*:\s*\[([^\]]*)\]")
QUOTED = re.compile(r"(['\"])(@?[A-Za-z0-9._]{1,30})\1")
FIXTURE_HANDLES = "catalog/advisor/fixture-handles.json"
E164_NANP = re.compile(r"\+1\d{10}")
# +1555XXXXXXX (no 555 area code is assigned), or +1 NPA 555-01XX (the North
# American Numbering Plan's fictional range; other 555 lines can be real).
FICTIONAL_PHONE = re.compile(r"\+1(?:555\d{7}|\d{3}55501\d{2})")
# An @mention: not part of an email address or a path, not an npm scope (@scope/pkg, @scope-name).
MENTION = re.compile(r"(?<![\w.@/+-])@([A-Za-z0-9._]{2,30})(?![\w/-])")
HANDLE_KEYS = {"instagram", "username", "handle", "ig_handle", "ig_username", "collaborators"}
HANDLE_VALUE = re.compile(r"@?[A-Za-z0-9._]{1,30}")
FICTIONAL_HANDLE = re.compile(r"example|placeholder")
# An email address: on a reserved name (RFC 2606/6761) or, for a fixture that needs a real provider such as a webmail
# domain, with a local part that says it is fictional (the FICTIONAL_HANDLE words). Image names like x@2x.png are not mail.
EMAIL = re.compile(r"(?<![\w.%+-])([A-Za-z0-9._%+-]+)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.([A-Za-z]{2,24}))(?![\w-])")
RESERVED_EMAIL_DOMAIN = re.compile(r"(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid|localhost)$", re.I)
ASSET_SUFFIXES = {"png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "ico"}


def advisor_scoped(relative):
    """True for a file the Text Advisor privacy scan covers (a repository-relative path)."""
    name = relative.as_posix()
    return name.startswith(ADVISOR_SCOPES) or bool(ADVISOR_RUNBOOK.fullmatch(name))


def fleet_scoped(relative):
    """True for a charter fleet fixture or plan file, which get the advisor privacy scan."""
    return relative.as_posix().startswith(FLEET_SCOPES)


def advisor_test_file(relative):
    """True for a Text Advisor test file, which the handle rule covers (a repository-relative path)."""
    return bool(ADVISOR_TESTS.fullmatch(relative.as_posix()))


def advisor_test_handles(relative, text, allowed):
    """Handle-rule violations in an advisor test file as 'path:line: rule'; never the handle itself."""
    errors = []

    def line(offset):
        return text.count("\n", 0, offset) + 1

    found = [(m.start(), m.group(1).rstrip(".")) for m in MENTION.finditer(text)]
    found += [(m.start(), m.group(2)) for m in JS_HANDLE.finditer(text)]
    for block in JS_COLLABORATORS.finditer(text):
        found += [(block.start(), m.group(2)) for m in QUOTED.finditer(block.group(1))]
    seen = set()
    for offset, handle in sorted(found):
        value, at = handle.lstrip("@").lower(), line(offset)
        if len(value) >= 2 and value not in allowed and (at, value) not in seen:   # one finding per handle per line
            seen.add((at, value))
            errors.append(f"{relative}:{at}: Instagram handle not in {FIXTURE_HANDLES}")
    return errors


def load_fixture_handles(root=ROOT):
    """The allowed handles (lower case), and any problems with the list itself."""
    try:
        data = json.loads((root / FIXTURE_HANDLES).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return set(), [f"{FIXTURE_HANDLES}: missing or not JSON"]
    allowed, problems = set(), []
    for group in ("own", "fictional", "placeholders"):
        entries = data.get(group) if isinstance(data, dict) else None
        if not isinstance(entries, dict):
            problems.append(f"{FIXTURE_HANDLES}: '{group}' must be an object of handle -> reason")
            continue
        for handle in entries:
            if not re.fullmatch(r"[a-z0-9._]{1,30}", handle):
                problems.append(f"{FIXTURE_HANDLES}: '{group}' has an entry that is not a lower-case handle")
            elif group == "fictional" and not FICTIONAL_HANDLE.search(handle):
                problems.append(f"{FIXTURE_HANDLES}: a fictional handle must contain 'example' or 'placeholder'")
            else:
                allowed.add(handle)
    return allowed, problems


def json_handles(value, key=None):
    """Every handle-shaped string under a handle field (HANDLE_KEYS), at any depth of parsed JSON.

    A provenance object under a handle field (a fleet profile's {"handle": {"value": ...}}) passes
    the field on to its value.
    """
    if isinstance(value, dict):
        for k, v in value.items():
            yield from json_handles(v, key if k == "value" and key in HANDLE_KEYS else k)
    elif isinstance(value, list):
        for item in value:
            yield from json_handles(item, key)
    elif isinstance(value, str) and key in HANDLE_KEYS and HANDLE_VALUE.fullmatch(value):
        yield value


def advisor_privacy(relative, text, allowed):
    """Violations in one scanned file as 'path:line: rule'; never the matched number or handle."""
    errors = []

    def line(offset):
        return text.count("\n", 0, offset) + 1

    for match in E164_NANP.finditer(text):
        if not FICTIONAL_PHONE.fullmatch(match.group()):
            errors.append(f"{relative}:{line(match.start())}: phone number outside the fictional 555 series "
                          "(+1555XXXXXXX or +1NPA55501XX)")
    for match in MENTION.finditer(text):
        handle = match.group(1).rstrip(".").lower()   # a handle never ends with a period; a sentence can
        if len(handle) >= 2 and handle not in allowed:
            errors.append(f"{relative}:{line(match.start())}: Instagram handle not in {FIXTURE_HANDLES}")
    for match in EMAIL.finditer(text):
        local, domain, suffix = match.groups()
        if suffix.lower() in ASSET_SUFFIXES or RESERVED_EMAIL_DOMAIN.search(domain) or FICTIONAL_HANDLE.search(local.lower()):
            continue
        errors.append(f"{relative}:{line(match.start())}: email address outside the reserved example domains "
                      "(example.com, .example, .test, .invalid)")
    if relative.suffix == ".json":
        try:
            document = json.loads(text)
        except ValueError:
            document = None
        for value in json_handles(document):
            if value.lstrip("@").lower() not in allowed:
                errors.append(f"{relative}: handle field value not in {FIXTURE_HANDLES}")
    return errors


def main():
    errors, checked = [], 0
    handles, problems = load_fixture_handles(ROOT)
    errors.extend(problems)
    manifest = ROOT / "scripts/web-vendor-sha256.json"
    vendor_hashes = json.loads(manifest.read_text()) if manifest.exists() else {}
    for path in sorted(ROOT.rglob("*")):
        relative = path.relative_to(ROOT)
        if relative.parts[:2] in {("dist","client"),("dist","server")}:
            continue
        if not path.is_file() or set(relative.parts) & IGNORED or any(p.endswith(".egg-info") for p in relative.parts):
            continue
        if PRIVATE_NAME.search(relative.as_posix()):
            errors.append(f"{relative}: belongs in the private repository")
        if path.name in {"state.json", "config.json"} or path.suffix in {".pem", ".key"}:
            errors.append(f"{relative}: forbidden private/runtime filename")
        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            if vendor_hashes.get(relative.as_posix()) != hashlib.sha256(path.read_bytes()).hexdigest():
                errors.append(f"{relative}: unexpected or changed binary file requires review")
            continue
        checked += 1
        for label, pattern in PATTERNS.items():
            if pattern.search(text):
                errors.append(f"{relative}: possible {label}")
        if advisor_scoped(relative) or fleet_scoped(relative):
            errors.extend(advisor_privacy(relative, text, handles))
        elif advisor_test_file(relative):
            errors.extend(advisor_test_handles(relative, text, handles))
        if path.suffix == ".md":
            for raw in LINK.findall(text):
                url = urlsplit(raw.strip("<>"))
                if url.scheme or url.netloc or not url.path:
                    continue
                target = (path.parent / unquote(url.path)).resolve()
                if not target.is_relative_to(ROOT) or not target.exists():
                    errors.append(f"{relative}: missing or external local link {url.path}")
    if errors:
        for error in errors:
            print(error, file=sys.stderr)
        return 1
    print(f"Checked {checked} text files: local Markdown links, release privacy rules and the Text Advisor and charter fleet fixture scans passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
