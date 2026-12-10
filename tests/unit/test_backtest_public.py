"""Offline contracts for the pre-registered public catch comparison."""
import math
from io import StringIO

import pytest

from scripts.fishbrain import backtest_public as bt


def test_splits_are_shared_calendar_months_not_sampled_observations():
    train, tests = bt.splits()
    early = range(bt.month(2018, 1), bt.month(2024, 1))
    assert sorted(train + tests['random']) == list(early)
    assert (len(train), len(tests['random'])) == (50, 22)
    assert list(tests['years']) == list(range(early.stop, bt.month(2026, 1)))
    assert bt.splits() == (train, tests)


def test_weather_uses_calendar_days_not_count_of_reports_and_is_lagged():
    text = '#YY MM DD WTMP WVHT WDIR WSPD\n2019 12 31 100 100 0 60\n'
    text += ''.join(f'2020 12 {d} 12 2 180 4\n' for d in range(1, 15))
    text += '2020 12 15 999 4 999 99\n' * 10
    weather = bt.monthly_weather(StringIO(text), 2020)
    m = bt.month(2021, 1)
    assert set(weather) == {m - 1}
    assert weather[m - 1] == (None, pytest.approx((14 * 2 + 4) / 15), None)
    weather[m] = (50, 20, 100)  # target month's future observations
    assert bt.features(m, weather)[:3] == weather[m - 1]
    illumination = bt.features(m, weather)[3]
    assert illumination is not None and 0 < illumination < 1


def test_weighted_fit_uses_only_training_labels_and_training_scales():
    train, test = [0, 12], [24, 36]
    x = {0: (0, None, None, 1), 12: (2, None, None, 1),
         24: (0, None, None, 1), 36: (10000, None, None, 1)}
    catch = {0: 10, 12: 20, 23: 7, 24: 0, 35: 0, 36: 999999}
    # Training SD=1, so the second observation has relative weight exp(-2).
    expected = (10 + 20 * math.exp(-2)) / (1 + math.exp(-2))
    losses, skipped = bt.evaluate(catch, x, train, test)
    assert losses[24] == pytest.approx((expected, 15, 7))
    assert not skipped
    # Previous label used by persistence must be the immediate previous month, including zero.
    assert losses[36][2] == 999999
    del catch[23]
    losses, skipped = bt.evaluate(catch, x, train, test)
    assert set(losses) == {36} and skipped == {'missing previous month': 1}


def test_paired_quarter_intervals_and_two_baseline_verdict():
    same_quarter = {m: (10, 13, 8) for m in range(3)}
    assert bt.band(same_quarter, 1) is None
    four_quarters = {m: (10, 13, 8) for m in range(12)}
    assert bt.band(four_quarters, 1) == (3, 3)
    assert bt.band(four_quarters, 2) == (-2, -2)
    assert bt.verdict([(3, 3), (-2, -2)]) == 'no evidence'
    assert bt.verdict([None, (1, 3)]) == 'no evidence'
    assert bt.verdict([(1, 3), (2, 4)]) == 'helps'
    assert bt.verdict([(-4, -1), (-2, -1)]) == 'hurts'


def test_mfde_suppression_is_not_a_kept_zero_or_a_month(tmp_path):
    for year in range(2018, 2026):
        (tmp_path / f'cpfv_portside_{year}.csv').write_text(
            'year,majorPortName,portsideGroupName,numKept\n'
            f'{year},Test Port,Lingcod,-1.00\n{year},Test Port,"Rockfishes, other",0\n')
    groups = bt.port_coverage(tmp_path)['Test Port']
    assert not groups['LINGCOD'] and groups['ROCKFISH'] == set(range(2018, 2026))


def test_reject_unregistered_extract(tmp_path):
    (tmp_path / bt.RECFIN).write_text('year,month,group,retained_n\n')
    with pytest.raises(ValueError, match='registered'):
        bt.read_catch(tmp_path)
