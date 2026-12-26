"""skippercast.fleet.ais archive: the write-once long-term copy of closed raw day files.

Synthetic MMSIs (999xxxxxx) only.
"""
from datetime import date, datetime, timezone
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import stat
import tempfile
import unittest
from contextlib import ExitStack, closing, redirect_stdout
from dataclasses import replace
from unittest import mock

from skippercast.fleet.ais import __main__ as ais_cli
from skippercast.fleet.ais import archive as archive_mod
from skippercast.fleet.ais.archive import archive
from skippercast.fleet.ais.sources.base import AisPosition, AisStatic
from skippercast.fleet.ais.sources.open_waters import OpenWatersPosition
from skippercast.fleet.ais.store import AisStore, OpenWatersStore, RetentionLimits

TODAY = date(2026, 11, 28)


def ms(y, m, d, h=12):
    return int(datetime(y, m, d, h, tzinfo=timezone.utc).timestamp() * 1000)


def pos(ts, mmsi=999000001):
    return AisPosition(mmsi=mmsi, ts=ts, lat=35.3, lon=-120.9, sog=2.0, cog=90.0, heading=90, nav_status=0,
                       msg_type="PositionReport", source="aisstream", received_at=ts + 1000)


def static(ts, mmsi=999000001):
    return AisStatic(mmsi=mmsi, ts=ts, name="TEST", call_sign=None, imo=None, ship_type=37, dim_bow=None,
                     dim_stern=None, dim_port=None, dim_starboard=None, ais_class="B", source="aisstream")


def count(path, table="positions"):
    with closing(sqlite3.connect(path)) as con:
        return con.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


class ArchiveTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.store = AisStore(base / "ais")
        self.raw = self.store.root / "raw"
        self.dest = base / "archive" / "CA"

    def tearDown(self):
        self.tmp.cleanup()

    def names(self):
        return sorted(p.name for p in self.dest.iterdir())

    def test_copies_closed_days_only(self):
        self.store.write(positions=[pos(ms(2026, 11, 26)), pos(ms(2026, 11, 27)), pos(ms(2026, 11, 28))])
        result = archive(self.raw, self.dest, today=TODAY)
        self.assertEqual((result.files, result.copied, result.open_days, result.rows), (2, 2, 1, 2))
        archive(self.raw, self.dest, today=TODAY)   # reading the copies leaves no sidecars
        self.assertEqual(self.names(), [".archive.lock", "2026-11-26.sqlite", "2026-11-27.sqlite"])
        self.assertEqual(count(self.dest / "2026-11-27.sqlite"), 1)
        self.assertEqual(count(self.raw / "2026-11-28.sqlite"), 1, "the store is only read")

    def test_rerun_keeps_and_late_rows_stay_in_the_store(self):
        self.store.write(positions=[pos(ms(2026, 11, 27))])
        archive(self.raw, self.dest, today=TODAY)
        out = self.dest / "2026-11-27.sqlite"
        before = digest(out)
        again = archive(self.raw, self.dest, today=TODAY)
        self.assertEqual((again.copied, again.kept), (0, 1))
        self.store.write(positions=[pos(ms(2026, 11, 27, 13), mmsi=999000002)])   # a late receipt
        late = archive(self.raw, self.dest, today=TODAY)
        self.assertEqual((late.copied, late.kept, late.rows), (0, 1, 0), "write once: the copy is not replaced")
        self.assertEqual(digest(out), before)
        self.assertEqual(count(self.raw / out.name), 2, "the late row stays in the store")

    def test_retention_emptied_file_never_overwrites_archive(self):
        self.store.write(positions=[pos(ms(2026, 10, 1)), pos(ms(2026, 10, 1, 13), mmsi=999000002)])
        archive(self.raw, self.dest, today=date(2026, 10, 2))
        self.store.apply_retention(RetentionLimits(30, 400, 400), today=TODAY)
        self.assertEqual(count(self.raw / "2026-10-01.sqlite"), 0, "retention emptied the store copy")
        result = archive(self.raw, self.dest, today=TODAY)
        self.assertEqual((result.copied, result.kept), (0, 1))
        self.assertEqual(count(self.dest / "2026-10-01.sqlite"), 2)

    def test_archived_copy_is_never_changed_by_later_store_states(self):
        # Every case the three replacement rules lost (return 1: one table shrinks while another grows;
        # return 2: late rows in the emptied table; return 3: a replayed row without a field the archived
        # row had). Write once: the archived file stays byte for byte.
        filled = replace(static(ms(2026, 10, 1)), call_sign="TEST1")
        self.store.write(positions=[pos(ms(2026, 10, 1)), pos(ms(2026, 10, 1, 13), mmsi=999000002)],
                         statics=[filled])
        archive(self.raw, self.dest, today=date(2026, 10, 2))
        out = self.dest / "2026-10-01.sqlite"
        before = digest(out)
        self.store.apply_retention(RetentionLimits(30, 30, 30), today=TODAY)
        self.store.write(positions=[pos(ms(2026, 10, 1, h), mmsi=999000010 + h) for h in (14, 15, 16)],
                         statics=[static(ms(2026, 10, 1)), static(ms(2026, 10, 1, 17), mmsi=999000003)])
        day = self.raw / out.name
        self.assertEqual((count(day), count(day, "statics")), (3, 2), "store now holds other rows")
        result = archive(self.raw, self.dest, today=TODAY)
        self.assertEqual((result.copied, result.kept, result.rows, result.failed), (0, 1, 0, False))
        self.assertEqual(digest(out), before)
        with closing(sqlite3.connect(out)) as con:
            self.assertEqual(con.execute("SELECT call_sign FROM statics").fetchall(), [("TEST1",)])
        self.assertEqual(count(out), 2)
        self.assertEqual(self.names(), [".archive.lock", out.name], "no .part left")

    def test_copy_that_appears_at_install_time_is_never_overwritten(self):
        # Return 1 at 43f136ee: a complete copy written by anyone at the instant of the install (after
        # every check). The install itself is no-replace (renameat2 RENAME_NOREPLACE, else a hard link).
        day = self.raw / "2026-11-27.sqlite"
        self.store.write(positions=[pos(ms(2026, 11, 27))])
        out = self.dest / day.name
        rename, link = archive_mod._renameat2(), os.link
        assert rename is not None, "Linux test hosts have renameat2"

        def rename_after_other_writer(*args):
            out.write_bytes(b"existing")
            return rename(*args)

        def link_after_other_writer(a, b):
            out.write_bytes(b"existing")
            return link(a, b)

        for fallback in (False, True):   # renameat2 here; then the hard-link fallback
            with self.subTest(link_fallback=fallback), ExitStack() as stack:
                out.unlink(missing_ok=True)
                stack.enter_context(mock.patch.object(archive_mod, "_renameat2",
                                                      return_value=None if fallback else rename_after_other_writer))
                stack.enter_context(mock.patch.object(archive_mod.os, "link", link_after_other_writer))
                result = archive(self.raw, self.dest, today=TODAY)
                self.assertEqual((result.copied, result.kept, result.failed), (0, 1, False))
                self.assertEqual(out.read_bytes(), b"existing", "an existing copy is never replaced")
                self.assertFalse((self.dest / (day.name + ".part")).exists())

    def test_link_fallback_installs_a_new_day(self):
        self.store.write(positions=[pos(ms(2026, 11, 27))])
        with mock.patch.object(archive_mod, "_renameat2", return_value=None):
            result = archive(self.raw, self.dest, today=TODAY)
        self.assertEqual((result.copied, result.failed), (1, False))
        self.assertEqual(self.names(), [".archive.lock", "2026-11-27.sqlite"], "no .part left after a link")
        self.assertEqual(count(self.dest / "2026-11-27.sqlite"), 1)

    def test_no_no_replace_primitive_fails_instead_of_replacing(self):
        # e.g. exFAT without rename flags: a hard link is refused too. The day fails; nothing is replaced.
        self.store.write(positions=[pos(ms(2026, 11, 27))])
        with mock.patch.object(archive_mod, "_renameat2", return_value=None), \
                mock.patch.object(archive_mod.os, "link", side_effect=PermissionError(1, "Operation not permitted")):
            result = archive(self.raw, self.dest, today=TODAY)
        self.assertEqual((result.failed, result.copied), (True, 0))
        self.assertEqual(self.names(), [".archive.lock"])

    def test_disk_full_during_a_snapshot_leaves_no_part(self):
        # The first day is copied, the second day's snapshot is created and then the disk fills
        # (SQLITE_FULL). The failed .part goes, the complete first copy stays, exit 1.
        self.store.write(positions=[pos(ms(2026, 11, 26)), pos(ms(2026, 11, 27))])
        real = archive_mod._snapshot

        def full_on_second(src, tmp):
            if src.name == "2026-11-27.sqlite":
                os.close(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
                raise sqlite3.OperationalError("database or disk is full")
            real(src, tmp)

        with mock.patch.object(archive_mod, "_snapshot", full_on_second):
            result = archive(self.raw, self.dest, today=TODAY)
        self.assertTrue(result.failed)
        self.assertEqual((result.copied, result.rows), (1, 1))
        self.assertEqual(self.names(), [".archive.lock", "2026-11-26.sqlite"], "no .part left")
        self.assertEqual(count(self.dest / "2026-11-26.sqlite"), 1)
        retry = archive(self.raw, self.dest, today=TODAY)   # space freed: the next run finishes the job
        self.assertEqual((retry.failed, retry.copied, retry.kept), (False, 1, 1))

    def test_failed_install_leaves_no_copy_and_no_part(self):
        self.store.write(positions=[pos(ms(2026, 11, 27))])
        with mock.patch.object(archive_mod, "_install", side_effect=OSError(28, "No space left on device")):
            result = archive(self.raw, self.dest, today=TODAY)
        self.assertEqual((result.failed, result.copied), (True, 0))
        self.assertEqual(self.names(), [".archive.lock"])
        self.assertEqual(archive(self.raw, self.dest, today=TODAY).copied, 1, "the next run copies it")

    def test_cli_exits_1_when_a_snapshot_fails(self):
        base = Path(self.tmp.name)
        AisStore.for_region("CA", base).write(positions=[pos(ms(2020, 1, 1))])
        out = io.StringIO()
        with mock.patch.dict(os.environ, {"SKIPPERCAST_FLEET_VAR": str(base)}, clear=False), \
                mock.patch.object(archive_mod, "_snapshot",
                                  side_effect=sqlite3.OperationalError("database or disk is full")), \
                redirect_stdout(out):
            code = ais_cli.main(["archive", "--region", "CA", "--dest", str(base / "arc")])
        self.assertEqual(code, 1)
        self.assertTrue(json.loads(out.getvalue())["archive"]["failed"])

    def test_second_run_waits_for_the_lock(self):
        self.store.write(positions=[pos(ms(2026, 11, 27))])
        self.dest.mkdir(parents=True)
        with open(self.dest / ".archive.lock", "w") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            result = archive(self.raw, self.dest, today=TODAY)
        self.assertTrue(result.busy)
        self.assertEqual(result.copied, 0)
        self.assertFalse((self.dest / "2026-11-27.sqlite").exists())
        self.assertEqual(archive(self.raw, self.dest, today=TODAY).copied, 1)

    def test_copies_are_private_whatever_the_umask(self):
        self.store.write(positions=[pos(ms(2026, 11, 27))])
        dest = Path(self.tmp.name) / "fresh" / "CA"
        old = os.umask(0o022)
        try:
            archive(self.raw, dest, today=TODAY)
        finally:
            os.umask(old)
        self.assertEqual(stat.S_IMODE(dest.parent.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(dest.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((dest / "2026-11-27.sqlite").stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE((dest / ".archive.lock").stat().st_mode), 0o600)

    def test_cli_needs_destination_and_prints_counts_only(self):
        base = Path(self.tmp.name)
        AisStore.for_region("CA", base).write(positions=[pos(ms(2020, 1, 1))])
        env = {"SKIPPERCAST_FLEET_VAR": str(base)}
        with mock.patch.dict(os.environ, env, clear=False):
            os.environ.pop("SKIPPERCAST_FLEET_ARCHIVE", None)
            self.assertEqual(ais_cli.main(["archive", "--region", "CA"]), 2)
            out = io.StringIO()
            with redirect_stdout(out):
                code = ais_cli.main(["archive", "--region", "CA", "--dest", str(base / "arc")])
        self.assertEqual(code, 0)
        line = json.loads(out.getvalue())
        self.assertEqual(line["archive"]["copied"], 1)
        self.assertNotIn("999000001", out.getvalue())
        self.assertTrue((base / "arc" / "CA" / "2020-01-01.sqlite").exists())

    def test_cli_open_waters_store_goes_to_its_own_archive_directory(self):
        base = Path(self.tmp.name)
        live = AisStore.for_region("CA", base)
        live.write(positions=[pos(ms(2020, 1, 1))])
        heard = OpenWatersPosition(**{**vars(pos(ms(2020, 1, 1))), "source": "station:example"}, station="s", attribution="credit")
        OpenWatersStore(live).write(positions=[heard, replace(heard, ts=heard.ts + 1000)])
        with mock.patch.dict(os.environ, {"SKIPPERCAST_FLEET_VAR": str(base)}, clear=False):
            for name, rows in (("live", 1), ("open-waters", 2)):
                out = io.StringIO()
                with redirect_stdout(out):
                    self.assertEqual(ais_cli.main(["archive", "--region", "CA", "--dest", str(base / "arc"), "--store", name]), 0)
                line = json.loads(out.getvalue())
                self.assertEqual((line["store"], line["archive"]["copied"], line["archive"]["rows"]), (name, 1, rows))
        self.assertEqual(count(base / "arc" / "CA" / "2020-01-01.sqlite"), 1, "the two feeds never share a file")
        with closing(sqlite3.connect(base / "arc" / "CA-open-waters" / "2020-01-01.sqlite")) as con:
            self.assertEqual(con.execute("SELECT DISTINCT source, station, attribution FROM positions").fetchall(),
                             [("station:example", "s", "credit")], "who heard it and the credit line are kept")

    def test_cli_backfill_store_goes_to_its_own_archive_directory(self):
        base = Path(self.tmp.name)
        live = AisStore.for_region("CA", base)
        live.write(positions=[pos(ms(2020, 1, 1))])
        AisStore(live.root / "backfill").write(positions=[pos(ms(2019, 6, 1)), pos(ms(2019, 6, 2))])
        lines = []
        with mock.patch.dict(os.environ, {"SKIPPERCAST_FLEET_VAR": str(base)}, clear=False):
            for argv in (["--store", "backfill"], ["--store", "live"]):
                out = io.StringIO()
                with redirect_stdout(out):
                    self.assertEqual(ais_cli.main(["archive", "--region", "CA", "--dest", str(base / "arc"), *argv]), 0)
                lines.append(json.loads(out.getvalue()))
            with self.assertRaises(SystemExit):
                with redirect_stdout(io.StringIO()), mock.patch("sys.stderr", io.StringIO()):
                    ais_cli.main(["archive", "--region", "CA", "--dest", str(base / "arc"), "--store", "other"])
        self.assertEqual([(x["store"], x["archive"]["copied"]) for x in lines], [("backfill", 2), ("live", 1)])
        self.assertEqual(sorted(p.name for p in (base / "arc" / "CA-backfill").glob("*.sqlite")),
                         ["2019-06-01.sqlite", "2019-06-02.sqlite"])
        self.assertEqual(sorted(p.name for p in (base / "arc" / "CA").glob("*.sqlite")), ["2020-01-01.sqlite"])
        self.assertEqual(stat.S_IMODE((base / "arc" / "CA-backfill").stat().st_mode), 0o700)


if __name__ == "__main__":
    unittest.main()
