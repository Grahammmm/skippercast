"""The raw AIS store on Hermes: one SQLite file per UTC day (design.md sections 4, 5 and 10).

Layout under ``$SKIPPERCAST_FLEET_VAR`` (default ``<repo>/var/fleet``, gitignored)::

    <FLEET_VAR>/<region>/ais/raw/YYYY-MM-DD.sqlite   positions, discovery, statics (WAL)
    <FLEET_VAR>/<region>/ais/validation/             labelled trips' raw positions (CF-48)

Each day file holds three tables:

- ``positions`` for watched MMSIs and ``discovery`` for unwatched vessels the
  listener keeps (inside the region bbox and a harbor geofence), both
  keyed ``(mmsi, ts, source)`` ``WITHOUT ROWID``. A repeated key is stored
  once: the row with the earliest ``received_at`` wins, whichever arrives first,
  so the same report heard twice, or a batch written twice, gives one row. A
  position with ``received_at - ts`` over ``aisstream.LATE_MS`` may sit in the
  wrong minute; the processor (CF-43) treats its time as suspect.
- ``statics`` for every vessel in the box, keyed the same way. A repeated key keeps its first
  values and only fills fields that are still NULL (the two parts of a Class B type-24
  report arrive in one millisecond), and only when the class and every field known on both
  rows agree; otherwise the first row stays as it is. An exact duplicate changes nothing.

A record goes to the file of the UTC day of its ``ts``. Which vessels are
written is the listener's decision, with one exception: ``write`` keeps nothing of a
boat on the do-not-collect list (``do_not_collect``), and writes nothing at all
without that list. An unwatched vessel that sends a listed call sign is
refused from then on, and what it sent before is deleted. One that only sends a
listed name can be a namesake: nothing stored is deleted, nothing more is written
while it sends that name, and its number goes on the list for a person
(``erase-by-hand.json``), which also keeps it refused after a restart. When the
registry has matched the number to a boat, it is that boat's and is written again.

Retention (``thresholds.retention``: ``raw_days``, ``discovery_days``,
``static_days``) works by age in whole days: a day's ``positions`` are kept until
more than ``raw_days`` days have passed since it (day ``D`` goes on day
``D + raw_days + 1``), and likewise ``discovery`` and ``statics``. A file is
deleted once all three are past their limit; before that, a table past its
limit is emptied in place. Retention only ever touches ``raw/YYYY-MM-DD.sqlite``
files (and their ``-wal``/``-shm`` siblings) that really live in ``raw/``:
``validation/`` and anything else is never read, moved or deleted. A day file
with more than one hard link (for example one also linked into ``validation/``)
is never emptied in place, only unlinked from ``raw/`` when it expires. The
listener and processor must not hold expired day files open across retention.

Standard library only (``sqlite3``).
"""
from __future__ import annotations

from collections import defaultdict
from contextlib import closing
from dataclasses import astuple, dataclass, field
from datetime import date, datetime, timedelta, timezone
import os
from pathlib import Path
import re
import sqlite3
from typing import Callable, Iterable, Iterator, Mapping

from ...paths import repo_root
from .. import do_not_collect
from .sources.base import AisPosition, AisStatic, valid_mmsi
from .sources.open_waters import OpenWatersPosition, OpenWatersSource

__all__ = ["SCHEMA_VERSION", "POSITION_TABLES", "TABLES", "AisStore", "RetentionLimits", "RetentionResult",
           "WriteCounts", "fleet_var", "ais_root", "day_of", "retention_limits"]

SCHEMA_VERSION = 1
POSITION_TABLES = ("positions", "discovery")
TABLES = POSITION_TABLES + ("statics",)
DAY_FILE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})\.sqlite$")
_SIDECARS = ("-wal", "-shm", "-journal")
_POSITION_COLUMNS = ("mmsi", "ts", "lat", "lon", "sog", "cog", "heading", "nav_status", "msg_type", "source",
                     "received_at")
_STATIC_COLUMNS = ("mmsi", "ts", "name", "call_sign", "imo", "ship_type", "dim_bow", "dim_stern", "dim_port",
                   "dim_starboard", "ais_class", "source")
_POSITION_DDL = """CREATE TABLE IF NOT EXISTS {table} (
  mmsi INTEGER NOT NULL, ts INTEGER NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL,
  sog REAL, cog REAL, heading INTEGER, nav_status INTEGER, msg_type TEXT NOT NULL, source TEXT NOT NULL,
  received_at INTEGER NOT NULL,{provenance}
  PRIMARY KEY (mmsi, ts, source)) WITHOUT ROWID"""
_STATIC_FILL_COLUMNS = ("name", "call_sign", "imo", "ship_type", "dim_bow", "dim_stern", "dim_port", "dim_starboard")
_STATIC_DDL = """CREATE TABLE IF NOT EXISTS statics (
  mmsi INTEGER NOT NULL, ts INTEGER NOT NULL, name TEXT, call_sign TEXT, imo INTEGER, ship_type INTEGER,
  dim_bow INTEGER, dim_stern INTEGER, dim_port INTEGER, dim_starboard INTEGER, ais_class TEXT NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (mmsi, ts, source)) WITHOUT ROWID"""


def _insert_sql(table: str, position_columns: tuple[str, ...] = _POSITION_COLUMNS) -> str:
    """Statics fill NULL fields of a compatible repeated key; positions keep the earliest receipt.

    A repeated static key keeps every known value of the first row. It is updated (one SQLite change) only
    when ``ais_class`` and every field known on both rows agree and the new row supplies at least one field
    that is NULL in the stored row; anything else (exact duplicate, subset, conflict) changes nothing.
    """
    columns = _STATIC_COLUMNS if table == "statics" else position_columns
    sql = f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({', '.join('?' * len(columns))}) "
    if table == "statics":
        compatible = " AND ".join(["statics.ais_class = excluded.ais_class"] + [
            f"(statics.{c} IS NULL OR excluded.{c} IS NULL OR statics.{c} = excluded.{c})"
            for c in _STATIC_FILL_COLUMNS])
        fills = " OR ".join(f"(statics.{c} IS NULL AND excluded.{c} IS NOT NULL)" for c in _STATIC_FILL_COLUMNS)
        sets = ", ".join(f"{c} = COALESCE(statics.{c}, excluded.{c})" for c in _STATIC_FILL_COLUMNS)
        return sql + f"ON CONFLICT (mmsi, ts, source) DO UPDATE SET {sets} WHERE ({compatible}) AND ({fills})"
    updates = ", ".join(f"{c} = excluded.{c}" for c in position_columns[2:])
    return sql + (f"ON CONFLICT (mmsi, ts, source) DO UPDATE SET {updates} "
                  f"WHERE excluded.received_at < {table}.received_at")


def fleet_var(environ: Mapping[str, str] | None = None) -> Path:
    """``$SKIPPERCAST_FLEET_VAR``, else ``<repo>/var/fleet`` (design.md section 4)."""
    configured = (os.environ if environ is None else environ).get("SKIPPERCAST_FLEET_VAR", "").strip()
    return Path(configured).expanduser() if configured else repo_root() / "var" / "fleet"


def ais_root(region: str, var: Path | None = None) -> Path:
    """``<FLEET_VAR>/<region>/ais``."""
    if not re.fullmatch(r"[A-Z]{2}", region or ""):
        raise ValueError("fleet region ids are two upper-case letters")
    return (var if var is not None else fleet_var()) / region / "ais"


def day_of(ts_ms: int) -> date:
    """The UTC day of an epoch-millisecond time."""
    return datetime.fromtimestamp(ts_ms / 1000, timezone.utc).date()


def _day_start_ms(day: date) -> int:
    return int(datetime(day.year, day.month, day.day, tzinfo=timezone.utc).timestamp()) * 1000


@dataclass(frozen=True)
class RetentionLimits:
    raw_days: int
    discovery_days: int
    static_days: int

    def __post_init__(self):
        for name, value in (("raw_days", self.raw_days), ("discovery_days", self.discovery_days),
                            ("static_days", self.static_days)):
            if isinstance(value, bool) or not isinstance(value, int) or value < 1:
                raise ValueError(f"retention {name} must be a whole number of days >= 1")

    def table_days(self) -> dict[str, int]:
        return {"positions": self.raw_days, "discovery": self.discovery_days, "statics": self.static_days}


def retention_limits(region) -> RetentionLimits:
    """The ``thresholds.retention`` of a loaded ``FleetRegion``."""
    node = region.thresholds["retention"]
    return RetentionLimits(int(node["raw_days"]), int(node["discovery_days"]), int(node["static_days"]))


@dataclass
class WriteCounts:
    """SQLite changes per table: rows inserted, position rows replaced by an earlier receipt and static rows
    enriched with a missing field (each counts 1); plain duplicates and conflicting statics are not counted.
    So ``statics`` counts write operations, not the number of rows kept."""
    positions: int = 0
    discovery: int = 0
    statics: int = 0

    @property
    def total(self) -> int:
        return self.positions + self.discovery + self.statics


@dataclass
class RetentionResult:
    deleted_files: list[str] = field(default_factory=list)              # day file names, e.g. 2026-08-01.sqlite
    emptied: dict[str, list[str]] = field(default_factory=dict)         # day file name -> tables emptied
    skipped: list[str] = field(default_factory=list)                    # hard-linked files left as they are
    stopped: bool = False                                               # ``stop`` ended the pass early


class AisStore:
    """Day-file store rooted at ``<FLEET_VAR>/<region>/ais``."""

    _position_columns = _POSITION_COLUMNS
    _position_record = AisPosition
    _provenance_ddl = ""

    def __init__(self, root: Path):
        self.root = Path(root)
        self.raw_dir = self.root / "raw"
        self.validation_dir = self.root / "validation"
        self._barred: set[int] = set()   # vessels that sent a listed call sign
        self._namesakes: set[int] | None = None   # vessels that send a listed name and may be another boat; None: the list is not read yet

    @classmethod
    def for_region(cls, region: str, var: Path | None = None) -> "AisStore":
        return cls(ais_root(region, var))

    def day_path(self, day: date) -> Path:
        return self.raw_dir / f"{day.isoformat()}.sqlite"

    def connect(self, day: date) -> sqlite3.Connection:
        """Open (creating if needed) the day file with its schema, in WAL mode."""
        self.raw_dir.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.day_path(day))
        try:
            version = conn.execute("PRAGMA user_version").fetchone()[0]
            if version > SCHEMA_VERSION:
                raise RuntimeError(f"{self.day_path(day).name}: schema version {version} is newer than this code")
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            if version < SCHEMA_VERSION:
                with conn:
                    for table in POSITION_TABLES:
                        conn.execute(_POSITION_DDL.format(table=table, provenance=self._provenance_ddl))
                    conn.execute(_STATIC_DDL)
                    conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
        except BaseException:
            conn.close()
            raise
        return conn

    def days(self) -> list[date]:
        """UTC days with a day file, oldest first."""
        found = []
        if self.raw_dir.is_dir():
            for entry in self.raw_dir.iterdir():
                day = _parse_day(entry.name)
                if day is not None and entry.is_file():
                    found.append(day)
        return sorted(found)

    def write(self, positions: Iterable[AisPosition] = (), discovery: Iterable[AisPosition] = (),
              statics: Iterable[AisStatic] = ()) -> WriteCounts:
        """Insert records into their days' files, one transaction per day; duplicate keys are ignored.

        A repeated static key is enriched in the same transaction, as described at ``_insert_sql``.
        """
        positions, discovery, statics = self._collectable(positions, discovery, statics)
        by_day: dict[date, dict[str, list[tuple]]] = defaultdict(lambda: defaultdict(list))
        for table, records, kind in (("positions", positions, self._position_record),
                                     ("discovery", discovery, self._position_record),
                                     ("statics", statics, AisStatic)):
            for record in records:
                if not isinstance(record, kind):
                    raise TypeError(f"{table} takes {kind.__name__} records")
                if not valid_mmsi(record.mmsi):
                    raise ValueError(f"{table}: invalid MMSI")
                by_day[day_of(record.ts)][table].append(astuple(record))
        counts = WriteCounts()
        for day in sorted(by_day):
            with closing(self.connect(day)) as conn, conn:
                for table, rows in by_day[day].items():
                    before = conn.total_changes
                    conn.executemany(_insert_sql(table, self._position_columns), rows)
                    setattr(counts, table, getattr(counts, table) + conn.total_changes - before)
        return counts

    def _collectable(self, positions: Iterable, discovery: Iterable, statics: Iterable) -> tuple[list, list, list]:
        """The records of boats that are not on the do-not-collect list; raises without the list."""
        home = next((p for p in (self.root, *self.root.parents) if p.name == "ais"), self.root)   # <FLEET_VAR>/<region>/ais
        listed = do_not_collect.current(home.parent.name, home.parent.parent)
        given = (list(positions), list(discovery), list(statics))
        if not listed:
            return given
        statics = [s for s in given[2] if isinstance(s, AisStatic)]
        signed = {s.mmsi for s in statics if s.mmsi not in self._barred and listed.refuses(cs=s.call_sign)}
        by_hand = home.parent / do_not_collect.BY_HAND
        if self._namesakes is None:
            self._namesakes = set(do_not_collect.by_hand(by_hand))
        named = {s.mmsi for s in statics if s.name and s.mmsi not in self._barred and listed.refuses(names=[s.name])}
        if signed or named or self._namesakes:
            from .watch import WatchFileError, read_watch
            try:   # a watched vessel is matched to another boat in the registry: a namesake, not this one
                watched = read_watch(home / "watch.json", home.parent.name).watched
            except WatchFileError:
                watched = frozenset()
            signed, named = signed - watched, named - watched - signed
            self._barred |= signed
            proved = self._proved(listed, watched, signed, statics) if signed else set()
            for day in self.days() if proved else ():
                with closing(self.connect(day)) as conn, conn:
                    for table in TABLES:
                        conn.executemany(f"DELETE FROM {table} WHERE mmsi = ?", [(m,) for m in proved])
            if doubts := (named | signed - proved) - self._namesakes:
                do_not_collect.by_hand(by_hand, radios=doubts)
            # Refused while it sends that name: a vessel that says another one now is collected again.
            self._namesakes = (self._namesakes - watched - {s.mmsi for s in statics if s.name}) | named
        refused = self._barred | self._namesakes
        kept = [[r for r in rows if r.mmsi not in refused and not listed.refuses(mmsi=str(r.mmsi))] for rows in given]
        return kept[0], kept[1], kept[2]

    def _proved(self, listed: do_not_collect.DoNotCollect, watched: Iterable[int], signed: set[int], statics: list[AisStatic]) -> set[int]:
        """Of the radios that send the listed call sign, those that are the boat's (``DoNotCollect.whose``): no report, new or stored, says another name."""
        asked = do_not_collect.DoNotCollect(listed.keys)
        asked.watched = frozenset(watched)
        for s in (*statics, *self.read_statics(0, 1 << 62)):
            if s.mmsi in signed or listed.refuses(cs=s.call_sign):
                asked.note({"mmsi": str(s.mmsi), "call_sign": s.call_sign, "ais_name": s.name})
        return {m for m in signed if asked.radio(m) == "listed"}

    def read_positions(self, start_ms: int, end_ms: int, mmsis: Iterable[int] | None = None,
                       table: str = "positions") -> Iterator[AisPosition]:
        """Positions with ``start_ms <= ts < end_ms``, by MMSI then time, from ``positions`` or ``discovery``."""
        if table not in POSITION_TABLES:
            raise ValueError(f"table must be one of {POSITION_TABLES}")
        for row in self._read(table, self._position_columns, start_ms, end_ms, mmsis):
            yield self._position_record(*row)

    def read_statics(self, start_ms: int, end_ms: int, mmsis: Iterable[int] | None = None) -> Iterator[AisStatic]:
        for row in self._read("statics", _STATIC_COLUMNS, start_ms, end_ms, mmsis):
            yield AisStatic(*row)

    def _read(self, table, columns, start_ms, end_ms, mmsis):
        wanted = None if mmsis is None else sorted(set(mmsis))
        if wanted is not None and not wanted:
            return
        days = [d for d in self.days() if _day_start_ms(d) < end_ms and _day_start_ms(d + timedelta(days=1)) > start_ms]
        rows = []
        for day in days:
            sql = f"SELECT {', '.join(columns)} FROM {table} WHERE ts >= ? AND ts < ?"
            params: list = [start_ms, end_ms]
            if wanted is not None:
                sql += f" AND mmsi IN ({', '.join('?' * len(wanted))})"
                params += wanted
            with closing(sqlite3.connect(self.day_path(day))) as conn:
                try:
                    rows.extend(conn.execute(sql, params).fetchall())
                except sqlite3.OperationalError as error:   # a file this store did not create
                    if "no such table" not in str(error):
                        raise
        rows.sort(key=lambda r: (r[0], r[1], r[columns.index("source")]))
        yield from rows

    def apply_retention(self, limits: RetentionLimits, today: date | None = None,
                        clock: Callable[[], datetime] | None = None,
                        stop: Callable[[], bool] | None = None) -> RetentionResult:
        """Delete or empty day files past their limits (module docstring); never touches ``validation/``.

        ``stop`` is asked before each expired day file is deleted or emptied; once it answers true
        the pass ends (``result.stopped``) and the remaining days stay. A day already started finishes."""
        if today is None:
            today = (clock or (lambda: datetime.now(timezone.utc)))().astimezone(timezone.utc).date()
        result = RetentionResult()
        if not self.raw_dir.is_dir() or self.raw_dir.is_symlink():
            return result
        raw = self.raw_dir.resolve()
        validation = self.validation_dir.resolve()
        if raw == validation or validation in raw.parents:
            raise RuntimeError("the raw store must not live inside validation/")
        table_days = limits.table_days()
        for entry in sorted(self.raw_dir.iterdir()):
            day = _parse_day(entry.name)
            if day is None or entry.is_symlink() or not entry.is_file() or entry.resolve().parent != raw:
                continue
            age = (today - day).days
            expired = [t for t in TABLES if age > table_days[t]]
            if not expired:
                continue
            if stop is not None and stop():
                result.stopped = True
                break
            if len(expired) == len(TABLES):
                for sidecar in _SIDECARS:
                    extra = entry.with_name(entry.name + sidecar)
                    if extra.is_file() and not extra.is_symlink():
                        extra.unlink()
                entry.unlink()
                result.deleted_files.append(entry.name)
                continue
            if entry.stat().st_nlink > 1:   # shared with another path: emptying would change that copy too
                result.skipped.append(entry.name)
                continue
            with closing(self.connect(day)) as conn:
                emptied = []
                with conn:
                    for table in expired:
                        if conn.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone():
                            conn.execute(f"DELETE FROM {table}")
                            emptied.append(table)
                if emptied:
                    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                    conn.execute("VACUUM")
                    result.emptied[entry.name] = emptied
        return result


class OpenWatersStore(AisStore):
    """Separate raw files: a relay can have the same native key as a direct aisstream report."""

    _position_columns = _POSITION_COLUMNS + ("station", "attribution")
    _position_record = OpenWatersPosition
    _provenance_ddl = "\n  station TEXT NOT NULL, attribution TEXT NOT NULL,"

    def __init__(self, incumbent: AisStore):
        super().__init__(incumbent.root / "open-waters")


class OpenWatersFeed(OpenWatersStore):
    """The Open Waters store as the processor reads it: one source, ``open-waters``, whichever receivers heard a report.

    The rows keep their native source; two feeds that heard the same moment count once, by native source name.
    """

    def __init__(self, root: Path):
        super().__init__(AisStore(root))

    def read_positions(self, start_ms, end_ms, mmsis=None, table="positions"):
        last = None
        for p in super().read_positions(start_ms, end_ms, mmsis, table):
            if (p.mmsi, p.ts) != last:
                last = p.mmsi, p.ts
                yield AisPosition(p.mmsi, p.ts, p.lat, p.lon, p.sog, p.cog, p.heading, p.nav_status, p.msg_type,
                                  OpenWatersSource.id, p.received_at)


def _parse_day(name: str) -> date | None:
    match = DAY_FILE.match(name)
    if not match:
        return None
    try:
        return date(*(int(part) for part in match.groups()))
    except ValueError:
        return None
