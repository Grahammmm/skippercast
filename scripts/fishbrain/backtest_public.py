"""Offline held-out comparison on public monthly kept fish; see PUBLIC-BACKTEST.md."""
import argparse
import calendar
import csv
import gzip
import hashlib
import itertools
import math
import random
from collections import Counter, defaultdict
from datetime import date
from pathlib import Path
from statistics import fmean, pstdev

SEED = 2682
RECFIN = 'central_cpfv_bottomfish_monthly_rockfish_lingcod_2018_2026.csv'
DIGEST = '160e07c2953b361b6e2fb91109863d7122b624ffbd2d36d159aeb758a5ef088d'
GROUPS = ('LINGCOD', 'ROCKFISH')


def month(year, number):
    if not 1 <= number <= 12:
        raise ValueError('invalid calendar month')
    return year * 12 + number - 1


def splits():
    early = range(month(2018, 1), month(2024, 1))
    sample = set(random.Random(SEED).sample(early, 22))
    return sorted(set(early) - sample), {'years': range(early.stop, month(2026, 1)),
                                         'random': sorted(sample)}


def read_catch(directory):
    path = directory / RECFIN
    if hashlib.sha256(path.read_bytes()).hexdigest() != DIGEST:
        raise ValueError('expected the registered Central CTE001 public extract')
    series = {g: {} for g in GROUPS}
    with path.open(newline='') as f:
        for row in csv.DictReader(f):
            y = int(row['year'])
            if not 2018 <= y <= 2025:
                continue
            m = month(y, int(row['month']))
            catch = series[row['group']]
            value = float(row['retained_n'])
            if m in catch or value < 0 or not math.isfinite(value):
                raise ValueError('invalid or duplicate retained catch')
            catch[m] = value
    return series


def monthly_weather(lines, year):
    """Equal-weight UTC daily means, not equal-weight reporting intervals."""
    header = next(lines).lstrip('#').split()
    indices = [header.index(k) for k in ('YY', 'MM', 'DD', 'WTMP', 'WVHT', 'WDIR', 'WSPD')]
    days = defaultdict(lambda: [[], [], []])
    for line in lines:
        if not line.strip() or line.startswith('#'):
            continue
        fields = line.split()
        y, m, d, t, h, direction, speed = (fields[i] for i in indices)
        # Some annual files start with the previous December's last report.
        if (int(y), int(m), int(d)) == (year - 1, 12, 31):
            continue
        if int(y) != year:
            raise ValueError('NDBC archive year mismatch')
        key = date(year, int(m), int(d))
        t, h, direction, speed = map(float, (t, h, direction, speed))
        values = days[key]
        if -5 <= t < 50:
            values[0].append(t)
        if 0 <= h < 99:
            values[1].append(h)
        if 0 <= direction <= 360 and 0 <= speed < 99:
            values[2].append(speed * math.cos(math.radians(direction)))
    months = defaultdict(lambda: [[], [], []])
    for key, columns in days.items():
        for aggregate, samples in zip(months[month(year, key.month)], columns):
            if samples:
                aggregate.append(fmean(samples))
    return {m: tuple(fmean(c) if len(c) >= 15 else None for c in columns)
            for m, columns in months.items()}


def features(m, weather):
    y, i = divmod(m, 12)
    start = (date(y, i + 1, 1) - date(2000, 1, 6)).days
    moon = fmean((1 - math.cos(math.tau * (start + d) / 29.53059)) / 2
                 for d in range(calendar.monthrange(y, i + 1)[1]))
    return (*weather.get(m - 1, (None,) * 3), moon)


def predict(target, peers, catch, x, scales):
    # Subtract the smallest distance before exponentiating: same normalized weights.
    distances = []
    for m in peers:
        ds = [((a - b) / s) ** 2 for a, b, s in zip(x[target], x[m], scales)
              if a is not None and b is not None and s > 0]
        distances.append(fmean(ds) if ds else 0.)
    best = min(distances)
    weights = [math.exp(-.5 * (d - best)) for d in distances]
    return sum(w * catch[m] for w, m in zip(weights, peers)) / sum(weights)


def evaluate(catch, x, train, test):
    fit = [m for m in train if m in catch]
    scales = []
    for i in range(4):
        values = [x[m][i] for m in fit if x[m][i] is not None]
        scales.append(pstdev(values) if values else 0.)
    losses, skipped = {}, Counter()
    for m in test:
        peers = [p for p in fit if p % 12 == m % 12]
        if m not in catch:
            skipped['missing target'] += 1
        elif not peers:
            skipped['no seasonal history'] += 1
        elif m - 1 not in catch:
            skipped['missing previous month'] += 1
        else:
            predictions = (predict(m, peers, catch, x, scales), fmean(catch[p] for p in peers), catch[m-1])
            losses[m] = tuple(abs(catch[m] - v) for v in predictions)
    return losses, skipped


def band(losses, baseline):
    quarters = defaultdict(list)
    for m, errors in sorted(losses.items()):
        quarters[m // 3].append(errors[baseline] - errors[0])
    if len(quarters) < 4:
        return None
    rng = random.Random(SEED)
    groups = list(quarters.values())
    draws = sorted(fmean(itertools.chain.from_iterable(rng.choices(groups, k=len(groups))))
                   for _ in range(2000))
    return draws[49], draws[1949]  # inverse empirical CDF


def verdict(bands):
    if all(b and b[0] > 0 for b in bands):
        return 'helps'
    if all(b and b[1] < 0 for b in bands):
        return 'hurts'
    return 'no evidence'


def port_coverage(directory):
    """Annual stratum availability, not reconstructed totals or monthly labels."""
    ports = defaultdict(lambda: defaultdict(set))
    for y in range(2018, 2026):
        with (directory / f'cpfv_portside_{y}.csv').open(newline='') as f:
            for row in csv.DictReader(f):
                if int(row['year']) != y:
                    raise ValueError('MFDE archive year mismatch')
                port = ports[row['majorPortName']]
                label = row['portsideGroupName'].upper()
                group = 'ROCKFISH' if label.startswith('ROCKFISH') else label
                if group in GROUPS and float(row['numKept']) >= 0:
                    port[group].add(y)
    return ports


def render(catches, weather, ports):
    train, tests = splits()
    x = {m: features(m, weather) for m in range(month(2018, 1), month(2026, 1))}
    print('# Fish Brain public monthly backtest\n')
    print('Central district CPFV bottomfish; MAE in estimated retained fish per month, not fish per angler-day. '
          'Positive skill means fewer fish of absolute error than the named baseline. Intervals: 95% paired quarter bootstrap.\n')
    print('|Species|Holdout|Paired / calendar months|Candidate MAE|Season MAE|Persistence MAE|Skill vs season [CI]|Skill vs persistence [CI]|Verdict|')
    print('|---|---|---:|---:|---:|---:|---|---|---|')
    notes = []
    for g, catch in catches.items():
        for name, test in tests.items():
            losses, skipped = evaluate(catch, x, train, test)
            means = [fmean(col) for col in zip(*losses.values())]
            bands = [band(losses, i) for i in (1, 2)]
            skills = []
            for i, interval in enumerate(bands, start=1):
                skill = 'n/a' if not losses else f'{means[i]-means[0]:+,.1f}'
                ci = ', '.join(f'{v:+,.1f}' for v in interval) if interval else 'insufficient quarters'
                skills.append(f'{skill} [{ci}]')
            mae_cells = [f'{v:,.1f}' for v in means] if means else ['n/a'] * 3
            cells = [g, name, f'{len(losses)} / {len(test)}', *mae_cells, *skills, verdict(bands)]
            print('|' + '|'.join(cells) + '|')
            notes.append(f'- {g} {name}: {sum(m in catch for m in train)} training months; exclusions: {dict(skipped)}; '
                         f'paired months with lagged temperature/wave/wind: ' + '/'.join(str(sum(x[m][i] is not None for m in losses)) for i in range(3)) + '.')
    print('\n2024–25 (years) is primary; random months are an interpolation check only.\n\n' + '\n'.join(notes))
    print('\nCDFW MFDE portside: years with at least one unsuppressed annual row per group. '
          'Monthly MAE, skill and CIs are not estimable at any of these ports; -1 is missing, not zero.\n')
    print('|Port cluster|Lingcod years / 8|Rockfish years / 8|\n|---|---:|---:|')
    for port, groups in sorted(ports.items()):
        print(f'|{port}|{len(groups["LINGCOD"])}|{len(groups["ROCKFISH"])}|')
    print('\nCCFRP (California Collaborative Fisheries Research Program), Point Buchon, CC BY 4.0: '
          'reference-site survey releases per angler-hour are not CPFV kept fish. No comparable monthly port verdict. '
          'RecFIN Central is not Morro Bay or Avila Beach. No inference about a trip, safety, or as-issued forecast skill.')


def main():
    p = argparse.ArgumentParser(description=__doc__)
    for option in ('recfin-dir', 'ndbc-dir', 'mfde-dir'):
        p.add_argument('--' + option, type=Path, required=True)
    args = p.parse_args()
    series = read_catch(args.recfin_dir)
    weather = {}
    for y in range(2017, 2026):
        with gzip.open(args.ndbc_dir / f'46028h{y}.txt.gz', 'rt') as f:
            weather.update(monthly_weather(f, y))
    render(series, weather, port_coverage(args.mfde_dir))


if __name__ == '__main__':
    main()
