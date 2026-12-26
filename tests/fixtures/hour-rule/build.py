"""Write replay.json, the data of tests/test_trip_call_replay.mjs: 120 mornings, February 1 to May 31, 2026.

    python build.py --forecasts noaa.csv ecmwf.csv ecmwf3.csv --buoys <folder of NDBC monthly files> --out replay.json

Forecast files have the columns date, hour, model, name, value; README.md says which run and grid points they hold.
Buoy files are NDBC's own monthly files, saved as <station>-2026-<Mon>.txt.gz. Nothing is averaged, filled in or converted:
forecasts stay in knots and feet to three decimals, buoy readings in the metres and metres per second NDBC printed.
"""
import argparse
import csv
import gzip
import json
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

PACIFIC = ZoneInfo("America/Los_Angeles")
HOURS = range(6, 14)
MODELS = {"noaa": {"wind": "gfs_global", "gust": "gfs_global", "sea": "ncep_gfswave016"},
          "ecmwf": {"wind": "ecmwf_ifs025", "gust": "ecmwf_ifs025", "sea": "ecmwf_wam"}}
STATIONS = {"46011": ("WSPD", "GST"), "46215": ("WVHT",)}
MISSING = 90  # NDBC writes 99.0 or 99.00 for a reading it does not have


def forecasts(files):
    out = defaultdict(dict)
    for name in files:
        with open(name, encoding="utf-8", newline="") as handle:
            for row in csv.DictReader(handle):
                out[row["date"], row["model"], row["name"]][int(row["hour"])] = float(row["value"])
    return out


def buoys(folder):
    """{station: {date: [[minute of the Pacific day, reading, ...], ...]}} from 5:31 am to 1:30 pm: the half hour either side of 6 am to 1 pm."""
    out = {station: defaultdict(list) for station in STATIONS}
    for station, columns in STATIONS.items():
        for month in ("Feb", "Mar", "Apr", "May", "Jun"):
            with gzip.open(Path(folder) / f"{station}-2026-{month}.txt.gz", "rt", encoding="latin-1") as handle:
                head = handle.readline().lstrip("#").split()
                for line in handle:
                    if line.startswith("#"):
                        continue
                    cells = line.split()
                    local = datetime(*map(int, cells[:5]), tzinfo=timezone.utc).astimezone(PACIFIC)
                    minute = local.hour * 60 + local.minute
                    values = [float(cells[head.index(column)]) for column in columns]
                    if 330 < minute <= 810 and any(value < MISSING for value in values):
                        out[station][local.date().isoformat()].append([minute, *(value if value < MISSING else None for value in values)])
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--forecasts", nargs="+", required=True)
    parser.add_argument("--buoys", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    table, seen, lines = forecasts(args.forecasts), buoys(args.buoys), []
    for offset in range(120):
        day = (date(2026, 2, 1) + timedelta(days=offset)).isoformat()
        row = {"date": day}
        for source, models in MODELS.items():
            row[source] = {name: [table[day, model, name][hour] for hour in HOURS] for name, model in models.items()}
        for station in STATIONS:
            row[station] = seen[station][day]
        lines.append(json.dumps(row, separators=(",", ":")))
    Path(args.out).write_text("[\n" + ",\n".join(lines) + "\n]\n", encoding="utf-8")


if __name__ == "__main__":
    main()
