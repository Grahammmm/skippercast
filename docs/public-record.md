# The public record

`/record` shows what we said each evening for four invented boats, what the buoys read the next morning, and how often we were wrong. This page describes the archive and the scoring in words, so that anyone can recompute every number on the page without reading our code.

## Where it is

The record is the branch [`public-record`](https://github.com/Grahammmm/skippercast/commits/public-record). It keeps every commit, so its history shows when each file was saved and whether one was ever changed. The site reads a copy, the folder [`public-record/` on the `data` branch](https://github.com/Grahammmm/skippercast/tree/data/public-record), which has no history. A second branch, `public-record-seen`, only marks the last commit that a run has read back from GitHub ([below](#the-job)).

| File | Written | Changed later |
| --- | --- | --- |
| `calls/<date>.json` | The evening before that date, from 6 pm | Never |
| `outcomes/<date>.json` | That afternoon, from 3 pm, or later when something could not be read | Never |
| `late/<date>.json` | Only when a call can't be shown to have been on GitHub before 6 am | Never |
| `summary.json` | On every run that adds a file | Yes. It is made from the others, and the page reads only this file |

`<date>` is the morning the file speaks of, in Pacific time. A morning is 6 am to 1 pm Pacific, both ends included. Times in the files are UTC and end in `Z`, except in `alerts.listed`, which keeps them as the National Weather Service gave them.

A date without a `calls` file, from the first date on, is a morning whose call was not published before 6 am. The page says "No call: late". A date with a `late` file reads the same: its `calls` file stays where it is and counts as if it weren't there. `found_at` in the `late` file is when a run first saw that call on GitHub.

## `calls/<date>.json`

| Field | What it is |
| --- | --- |
| `written_at` | When the call was written. Always before 6 am Pacific of `date` |
| `hours` | The eight whole hours from 6 am to 1 pm. Every list below follows this order |
| `forecast` | One row for each of four models |
| `forecast[].latitude`, `longitude` | Where the model is read: wind and gusts at buoy 46011, seas at the model's own grid cell by the Diablo Canyon buoy |
| `forecast[].run`, `ready` | When the model run started, and when it was ready for us to read |
| `forecast[].used`, `why` | Whether the row counts, and if not, why |
| `forecast[].wind`, `gust`, `sea` | Knots, knots and feet for each hour. `null` is no number, never calm |
| `alerts.zones` | The two NWS marine zones the points lie in (PZZ645 and PZZ670), when each was read, and whether that worked |
| `alerts.listed` | Every alert active in them at that time. `counts` is true for an advisory, watch or warning that touches 6 am to 1 pm. An alert whose name or times can't be read counts |
| `boats` | The four boats: `wind`, `gust` and `sea` are the limits, `said` is the call |
| `boats[].near`, `passing` | The hours the call names (below). They are filled in also when no call was made |

A row is not used when it could not be read, when its run is more than 36 hours old at `written_at`, or when it became ready after 7 pm that evening. The last case happens only when our job starts late. The evening's own forecast is then gone, and a newer one would make us look better than we were.

### How the call is made

1. For each hour, wind is the higher of the used models' wind. Seas likewise. Gust is the higher of the used models' gusts, and never less than that hour's wind.
2. `near` is the first hour when wind or gust is more than the limit minus 3 knots, or seas are over the limit.
3. `passing` is the first hour when wind, gust or seas are over the limit.
4. The call:

| `near` | `passing` | `said` | On the page |
| --- | --- | --- | --- |
| none | none | `within` | Within all trip |
| 10 am or later | none, later or the same hour | `within-until` | Within until `near`, and above from `passing` if there is one |
| before 10 am | none | `close` | Close from `near` |
| before 10 am | later than `near` | `close-then-above` | Close from `near`, above from `passing` |
| before 10 am | the same hour | `above` | Above from `passing` |

5. If any alert counts, all four boats read `no call: advisory`, whatever the forecast says.
6. Otherwise, if either zone's alerts could not be read, all four read `could not check`.
7. Otherwise, if an hour has no wind, no gust or no seas from any used model, or if a row came after 7 pm, the boat reads `above` when some hour is over a limit, and `could not check` when none is.

## `outcomes/<date>.json`

| Field | What it is |
| --- | --- |
| `read_at` | When we read the buoys. NOAA can correct a reading later. We keep what we read |
| `readings.46011` | Every reading of the Santa Maria buoy from 6 am to 1 pm: time, wind, gust, in metres per second as NOAA printed them |
| `readings.46215` | Every reading of the Diablo Canyon buoy: time, wave height in metres |
| `missing_minutes` | For wind, gust and seas each: the minutes without a reading |
| `complete` | True when none of the three is more than 60 |
| `why` | Only when we read the buoys so late that a buoy file no longer reached back to this morning |
| `alerts` | The NWS alerts for the morning, read again afterwards (below). `null` when no boat had a call |
| `boats` | For each boat, in the order of the `calls` file: `outcome` and `over` (below). Empty when there is no `calls` file, or a `late` file beside it |

**Missing minutes.** The Santa Maria buoy reports every 10 minutes and the Diablo Canyon buoy every 30. Take 6 am, the times of the readings, and 1 pm. For each step from one to the next, count the minutes beyond the usual 10 or 30. Add them up. A `null` is not a reading. Exactly 60 is allowed. When NOAA lists two rows for the same time and they differ, that value is `null`.

If a morning has more missing than that on the first afternoon, the file waits until the next day's 1 pm, because readings can arrive late. Then it is written as it is. NOAA's files reach back 45 days. A morning older than that is written with no readings, as missing.

**Alerts, read again.** An advisory can come after the call. NWS keeps every message of the last seven days, also those it replaced or cancelled. `alerts.zones` says when each of the two zones was read and whether that worked. `alerts.listed` holds every message whose `onset` to `ends` (or `expires` when there is no `ends`) touches 6 am to 1 pm. `until` is when a newer message for the same zone took its place. `counts` is true when the message stood during the morning: it is an advisory, watch or warning, it was sent by 1 pm, it isn't a cancellation (`type` is `Cancel`), and `until` is empty or after both 6 am and its own `onset`. So an advisory for 10 am that was cancelled at 8 am doesn't count. A message we can't read counts.

If one counts, the morning isn't scored. If a zone can't be read and no other message counts, the morning waits, up to five days after it began. Then it is written as not scored.

**Units.** Knots are metres per second × 1.9438444924 × 1.093. The last factor raises the buoy's wind, measured about 4 m above the water, to the 10 m of the forecasts. Feet are metres × 3.28084. Round each to a thousandth before comparing.

## How a call is scored

A morning is scored when at least one boat has a call, `complete` is true, both zones were read again, and no alert in the `outcomes` file counts.

- **`within` and `within-until`** are wrong if a reading is more than 2 knots (wind, gust) or 1 foot (seas) over the boat's limit. For `within-until`, only readings before `near` count. For `within`, all from 6 am to 1 pm do. Wind, gusts and seas are counted apart, so one call can be wrong for two of them.
- **`above` and `close-then-above`** are wrong if no reading from 6 am to 1 pm is over any of the three limits. A reading exactly at the limit is inside.
- **`close`** is shown and not counted.

`outcome` is `right`, `wrong`, `not counted` (a `close`) or `not scored` (no call, or the morning isn't scored).

`over` names the readings behind that answer: for wind, gust and seas each, the highest one over the bar, and the earliest if two are equal. For `within` and `within-until` the bar is the limit plus 2 knots or 1 foot, and only the readings that count for that call are looked at. For every other call it is the limit itself, from 6 am to 1 pm. It is empty when the boat is not scored.

## `summary.json`

| Field | What it is |
| --- | --- |
| `from` | The first morning of the record |
| `days` | Every morning from `from` to the latest that is over, by state. A morning is over at 1 pm |
| `advised.judged` | The `advised` mornings whose `complete` is true. On the others the buoys sent too little to tell |
| `advised.wrong` | Of the `advised.judged` mornings, those on which at least one call would have been wrong by the rules above |
| `within.calls`, `within.wrong` | "Within" calls of the scored mornings, and how many were wrong for wind, gusts and seas |
| `above.calls`, `above.wrong` | The same for "above" |
| `close.calls` | "Close" calls of the scored mornings |
| `mornings` | The last 30 mornings, newest first, with the highest reading of each kind |

The state of a morning is the first of these that fits: `late` (no `calls` file, or a `late` file); `advisory`; `unchecked` (all four boats could not be checked); `waiting` (no `outcomes` file yet); `advised` (an alert in the `outcomes` file counts); `missing` (`complete` is false); `unread` (a zone could not be read again); `scored`.

The call for a morning still ahead is in the archive from the evening on. It is not in `summary.json` and not on the page until 1 pm, because there it would read like advice.

The counts cover every morning since the first, not only the 30 shown. A percentage is wrong calls divided by calls, to one decimal, a half rounded up. The page gives percentages from 30 scored mornings on.

## The job

[`public-record.yml`](../.github/workflows/public-record.yml) runs [`scripts/publish_public_record.mjs`](../scripts/publish_public_record.mjs), which calls [`scripts/public_record.mjs`](../scripts/public_record.mjs). It writes whatever is due and not there yet, so a late or repeated run changes nothing already written.

- **Before 6 am.** From 5:50 am on, no call is written and no push of one starts. A call that isn't on its way by then is dropped, and the day reads `late`. The rest still goes out.
- **Read back.** After every push the run reads the branch again. If the clock then says it is before 6 am, or if there is no new call, it moves `public-record-seen` to that commit. GitHub could in theory take a push after we have stopped waiting for it. A later run then finds a call that no run saw before 6 am, and writes a `late` file for it. The same happens to a call that somebody adds by hand after its morning.
- **Without the mark.** The very first run finds no `public-record-seen`, and it could be deleted later. Then a call whose morning has begun counts only if the copy on the `data` branch holds it. An earlier run made that copy, and only after it had read every call back or marked it late. A call that isn't in the copy reads `late`.
- **Nothing changes unseen.** Every run first compares each file with the one that was first saved, on the branch and in the copy. It also checks that the commit in `public-record-seen` is still part of `public-record`. If a file is missing or differs, or the branch was set back, the run fails, says which, and publishes nothing. To repair it, restore the file as it was first saved, or put `public-record` back on the commit in `public-record-seen`.
- **The summary.** Every run makes `summary.json` again from the day files. If the one on the branch, or the copy the site reads, was changed by hand, the next run replaces it and says so in its log. Until then the page shows the changed one: at most from the last run of an evening to 3 pm.
- **The copy.** Every run also brings the `data` branch and R2 up to date, so a copy that failed is made good by the next one.

**What this can't stop.** All of it needs write access to the repository, which only we and our own jobs have:

- Someone who changes `public-record`, `public-record-seen` and the copy in the same way leaves nothing for the next run to find.
- If a run dies in the seconds between its push and the look back, and someone then sets `public-record` back before the next run, that call is gone without a word from us. GitHub's own [list of pushes](https://github.com/Grahammmm/skippercast/activity?ref=public-record) and the log of that run still show it.
- Someone who deletes `public-record-seen` makes a call read `late` if its copy had failed and no run has made it good since. Every other call keeps its score.

`FROM` in the job is the first morning of the record. Its call is written the evening before, and the page answers 404 until then. `FROM` stays as it is once a call is saved, because every count starts there. To stop the job, take out its schedules and the step in [`feed-freshness.yml`](../.github/workflows/feed-freshness.yml) that starts it: the archive and the page stay.

To try it without publishing, give it a folder of your own:

```bash
node scripts/public_record.mjs --archive /tmp/public-record --from 2027-01-22
```

## Sources

Forecasts: NOAA GFS and GFS-Wave (public domain), and ECMWF IFS and WAM, from the site's [served forecast tiles](forecast-data.md) at `/feeds/forecasts/`. If a manifest and a tile no longer agree on the model run during publication, the record retries instead of judging a mixture. ECMWF data: Copyright © European Centre for Medium-Range Weather Forecasts (ECMWF), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), read at one point, converted to knots and feet, and put on the hour. ECMWF does not accept any liability for errors or omissions in the data, their availability, or any loss or damage arising from their use. Buoy readings: [NOAA National Data Buoy Center](https://www.ndbc.noaa.gov/). Alerts: [National Weather Service](https://www.weather.gov/).
