"""Python steps of install_listener.sh; the caller holds the app's install lock for env updates."""
from pathlib import Path
import os
import re
import sys


def listener_env(path, mode, *write_args):
    stored = {}
    try:
        with path.open(encoding="utf-8") as handle:
            for line in handle:
                name, sep, value = line.partition("=")
                name = name.strip()
                if sep and name in ("AISSTREAM_API_KEY", "SKIPPERCAST_AIS_RESUME", "OPENWATERS_TOKEN"):
                    stored[name] = value.strip()
    except FileNotFoundError:
        if mode == "rollback":
            sys.exit("install_listener: no env file to roll back with; run a full install")
    except (OSError, UnicodeError):
        sys.exit("install_listener: cannot read fleet-ais.env (contents not shown)")

    supplied = {} if mode == "rollback" else os.environ
    key = (supplied.get("AISSTREAM_API_KEY") or stored.get("AISSTREAM_API_KEY", "")).strip()
    if not key:
        if mode == "rollback":
            sys.exit("install_listener: no AISSTREAM_API_KEY in fleet-ais.env; run a full install")
        sys.exit("install_listener: no AISSTREAM_API_KEY in the environment or fleet-ais.env (owner step: supply the key)")
    if not re.fullmatch(r"[A-Za-z0-9._~+/=-]{8,512}", key):
        sys.exit("install_listener: AISSTREAM_API_KEY has unexpected characters (value not shown)")

    resume = supplied.get("SKIPPERCAST_AIS_RESUME", "").strip()
    if resume not in ("", "0", "1"):
        sys.exit("install_listener: SKIPPERCAST_AIS_RESUME must be 1 (resume live tracking) or 0 (keep the pause)")
    resume = resume or stored.get("SKIPPERCAST_AIS_RESUME", "")

    # Only an empty value means reuse; validate nonempty input exactly as supplied.
    token = supplied.get("OPENWATERS_TOKEN") or stored.get("OPENWATERS_TOKEN", "")
    if token and not re.fullmatch(r"(?:(?![\"'\\$`#])[!-~]){8,512}", token):
        sys.exit("install_listener: OPENWATERS_TOKEN has unexpected characters (value not shown)")
    if not write_args:
        return
    sha, fleet_var = write_args
    if not re.fullmatch(r"/[^\s\"'\\$`#]*", fleet_var):
        sys.exit("install_listener: SKIPPERCAST_FLEET_VAR must be an absolute path without spaces or quotes")
    body = f"AISSTREAM_API_KEY={key}\nSKIPPERCAST_FLEET_VAR={fleet_var}\nSKIPPERCAST_GIT_SHA={sha}\n"
    if resume == "1":
        body += "SKIPPERCAST_AIS_RESUME=1\n"
    if token:
        body += f"OPENWATERS_TOKEN={token}\n"
    tmp = path.with_name(f"{path.name}.tmp-{os.getpid()}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            os.fchmod(handle.fileno(), 0o600)
            handle.write(body)
            handle.flush()
            os.fsync(handle.fileno())
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


def requirements(path):
    import tomllib

    with path.open("rb") as handle:
        project = tomllib.load(handle)["project"]
    extras = project.get("optional-dependencies", {})
    packages, seen = list(project.get("dependencies", [])), set()

    def add(extra):
        if extra in seen:
            return
        seen.add(extra)
        for package in extras.get(extra, []):
            own = re.fullmatch(r"skippercast\[([\w,-]+)\]", package.replace(" ", ""))
            if own:
                for name in own.group(1).split(","):
                    add(name)
            else:
                packages.append(package)

    add("fleet")
    print("\n".join(dict.fromkeys(packages)))


def main(command, *args):
    if command == "check-python":
        sys.exit(sys.version_info < (3, 11))
    if command == "env":
        listener_env(Path(args[0]), *args[1:])
    elif command == "requirements":
        requirements(Path(args[0]))
    elif command == "check-region":
        sys.path.insert(0, str(Path(args[0]) / "src"))
        from skippercast.fleet.config import load_region
        load_region(args[1])
    else:
        sys.exit("install_listener: unknown helper command")


if __name__ == "__main__":
    main(*sys.argv[1:])
