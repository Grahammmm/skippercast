# The conditions model

`web/score.ts` is the one conditions model. Every surface that rates the water
reads it; none keeps its own copy of the numbers.

| Surface | Reads |
| --- | --- |
| Tomorrow card, meteogram, search plans, trip planner (`dist/tomorrow.js`, `dist/morning-outlook.js`) | `hourScores`, `limitedScores`, `verdictFor`, `THRESHOLDS` |
| Text advisor comfort word (`server/advisor/answers/comfort.ts`, `conditions.ts`) | `rateComfort` (the comfort half of `hourScores` and `limitedScores`), `verdictFor` |
| Brief day verdict (`web/brief/verdict.ts`) | `rateComfort`, `comfortCosts` (to name the limit), `verdictFor`, `THRESHOLDS.capHazard` |
| Brief lower-exposure windows (`packages/coast/src/assessment.ts`, `daily.ts`) | `withinWindowLimits`, `WINDOW_LIMITS`, `LONG_PERIOD_SWELL` |
| Your limits (`packages/coast/src/limits.ts`, `web/limits.ts`) | `WINDOW_LIMITS` as the defaults |
| Boat brief fishing time and return (`web/brief/run.ts`) | the brief's lower-exposure windows, so the turn-back time inherits every rule above; no score of its own |

Every number is a disclosed planning heuristic tuned on the reference 23 ft
boat. None is a sea-keeping calculation, a safety clearance or a catch
probability.

## Two questions, answered on purpose by two rules

**The score** grades an hour from 0 to 10 for comfort and, when fishing the
bottom or the water column, for boat control. It charges wind, gusts, combined
seas and wind chop on slopes, adds flat penalties for a crossing secondary
swell and short steep chop, and caps any estimate built from partial fields.
A limited estimate charges every input the hour carries and caps the result; it
is never calmer than the full rubric on the same values.
`verdictFor` turns it into go, marginal or no-go.

**The window rule** asks whether an hour sits inside the person's own
numerical limits for wind, gusts and seas. The defaults are `WINDOW_LIMITS`
(boat 10 kt, 15 kt gusts, 4 ft; shore, spear and kayak 8 kt, 12 kt, 3 ft), and
the person can set them looser or stricter on the device. Seas of at least
2.5 ft at 15 s or longer keep an hour out whatever the limits, unless a fresh
nearshore model judges the hour (spear surge). An unknown field never fits a
window.

The two are kept separate because they answer different questions. A window
must stay in the person's own numbers, which the graded score cannot express,
and the long-period rule is a hazard screen for surge and the harbour bar, not
a comfort cost. Merging them would change what users see, so the decision is to
share one module and record where they part.

## Where they disagree

For the reference boat, `tests/test_score.mjs` compares the boat-comfort "go"
verdict with the default boat window on the 69 golden hours that carry a wave
period. They agree on 65:

- Three hours rate go but fall outside the window: two carry long-period swell
  (2.6 ft at 16 s and 3.4 ft at 15 s), and one has 12.8 kt wind, over the 10 kt
  default limit, that the graded score absorbs.
- One hour fits the window but rates marginal (6.9): short steep chop (0.6 ft
  at 3.5 s) costs its flat penalty, which the window rule does not see.

Change a threshold or a default limit and that test fails with the new list;
update this page in the same pull request.

## The day verdict

The brief's first line (`web/brief/verdict.ts`, #616) turns the score into one
word for the morning window: the whole hours starting at or after sunrise and
before noon on the brief's date (from the current hour when that is today;
once noon has passed, the hours ending by sunset). An hour that straddles
sunrise or sunset is left out, as the profile graders score it dark. It is a comfort rating for the reference boat, not a bite or catch
forecast and not a safety clearance.

- **Boat.** Each hour is rated by `rateComfort` over the regional dual-model
  feed (NOAA GFS and GFS-Wave, ECMWF IFS and WAM) at the forecast point the
  Conditions view reads, the same function the text advisor uses. The worst
  hour sets the day through `verdictFor`: 7 and above is Comfortable, under 4
  is Rough, Marginal between. The sentence names the charge the score took
  most for in that hour (`chargedCosts` over `comfortCosts`: wind with its
  gust, combined seas with period, wind chop, or a crossing swell; the smaller
  of the wind and wave burdens counts at its overlap share, and whichever of
  seas and chop the wave burden did not use counts nothing) and a second
  charge when the score took a point or more for it. From the day after
  tomorrow the verdict line is marked Provisional.
- **Shore, Spear and Kayak.** Their own hourly grades (`shore-conditions.ts`,
  `spear.ts`, `kayak.ts` in `packages/coast`), the roughest hour in the same
  window; Calmer reads Comfortable. The sentence names the hour's reasons that
  cost it most in the grader's own score table (fog or darkness for a kayak
  first); bonuses such as dawn, dusk or the tide are never named as a limit.
- **Never reassuring on thin evidence.** An active marine alert makes the day
  Rough. A Comfortable window is held at Marginal, with a sentence saying why,
  when any hour is a limited estimate, hours have no forecast, a model run is
  over 18 h old, the marine alert check is unavailable, or the bar estimate
  reads hazardous in the window. On a Marginal or Rough day a missing alert
  check is still said ("No current marine alert check."), and under an alert
  no hour score is shown. Runs over 36 h old are not used; with no
  forecast the verdict is Unknown. Buoy readings never enter it, so a stale
  buoy cannot raise it.
- **Seas read up, never down.** Printed seas maxima round up (brief to 0.1 ft, advisor to whole feet), so a printed maximum is never below the value the window rule used.

**Advisor holds.** The text advisor's day word (`server/advisor/answers/conditions.ts`,
`planning.ts`, `reports.ts`) applies a subset of these holds, in its own words
(Bumpy where the brief says Marginal) and over its own window (the asked
hours of the asked date, by default 06:00-14:00, not the brief's sunrise-to-noon
window). A present boating advisory makes the day Rough (SC2007-05). A Comfortable day is
held at Bumpy, with `comfort_held` naming each reason once and in this order,
when a rated hour is in the long-period swell rule (SC1952-05), when listed
hours have no forecast ("N of M hours have no forecast", counted from the
window's forecast hours that scored nothing; SC0237-01), when the marine alert
check is unavailable (a configured zone has no record, a failed status, no
alerts list or no parseable check time; no age limit; SC0237-01), and, for
`get_conditions` only, when the bar estimate reads hazardous (SC0022-08). A
model run's end time makes later hours unknown samples (SC2007-06), which
count as hours with no forecast. A day that is already Bumpy, Rough or
Unknown, or unavailable, is not given a held reason; an old model run still
holds a calmer word at Unknown and an unusable run reads as no forecast. The
daily-report inputs apply the same advisory, long-period and thin-evidence
holds but do not check the bar. Limited estimates keep the shared score cap;
the advisor adds no separate limited-estimate hold.

`tests/test_brief_verdict.mjs` pins the bands, the caps, the limit sentence
and the Unknown cases.

## Staleness and failover inputs

The feeds keep `ok`, `stale`,
`missing`, `failed` and `retained` distinct, and retained data keeps its
original retrieval time. One exception: tides are worked out days ahead, so when
a tide read fails, a table read less than 12 hours ago stays `ok` under its own
check time, and `issue` names the failure. When no station in a configured chain is fresh, the
collector serves the newest data by its own clock, so an older retained reading
never replaces a newer stale one
([station priorities](operations/station-failover.md)).

Stale data never wears a calmer label. Each surface that can say calm holds or
drops its word when its inputs age (`tests/test_stale_never_calmer.mjs` pins
every limit; the limits differ because each surface reads a different input):

| Surface | Calm label | Aged input and limit | Past the limit |
| --- | --- | --- | --- |
| Brief verdict (`web/brief/verdict.ts`) | Comfortable | model run older than 18 h (`FORECAST_AGE.holdHours`); older than 36 h (`dropHours`) or more than 1 h ahead is read as missing; alert check missing | held at Marginal with the run's age; no usable run reads Unknown |
| Coast assessment (`packages/coast/src/assessment.ts`) | a status with a window | forecast issued over 18 h ago or over 1 h ahead; fetched over 2 h ago; `nws-alerts` over 2 h old | Unknown |
| Trip alert policy (`server/alert-policy.ts`) | within limits | a reading that only model runs over 18 h old give (`FORECAST_AGE.holdHours`); feed `completed_at` over 3 h old or ahead; a model run over 36 h old or over 1 h ahead, or its source not `ok`, is not read | unverified (`above limits` stays); a run that is not read leaves the hour to the other model, and an hour neither has makes the trip unverified |
| Text advisor comfort word (`server/advisor/answers/forecast-clock.ts`) | comfortable | oldest model run over 18 h; over 36 h, over 1 h ahead or with no run time; `completed_at` is not read | a calmer word held at unknown with `comfort_held` (rough stays rough); past 36 h the forecast reads as unavailable |

Saved-trip alerts (`server/alert-policy.ts`) decide `within limits` or `above
limits` from every hour of a trip's window against the limits saved on the trip.
Each hour counts the higher of NOAA and ECMWF for wind, gusts and seas; where
one has no reading, the other's stands. An hour that lacks one of the three in
both models is unchecked: it is named, and the trip is `unverified`, or `above
limits` when another hour is over. A posted advisory, or fog or a thunderstorm
in the forecast, also keeps a trip from being `within limits`, and so does
everything that takes a result away under the hour rule below. The alert opens with
what holds the trip: NWS notices by name, then the entrance.

The limits are the skipper's own (`web/trip-form.ts`): the form starts blank and
suggests none. A blank limit needs no reading and is not judged, and every message
names it as not judged. With wind, gusts and seas all blank, and for every kayak,
shore, dive or charter trip, the status is `numbers only`: the forecast and the
warnings, no answer about limits. Beside a limit the form counts last year's
mornings that met it, from `web/buoy-mornings.json`, which
`scripts/build_buoy_mornings.mjs` builds once a year from NDBC's yearly files.

Four things never change that answer; the message says each beside it:

- **Fishing rules.** A closed or unconfirmed season has its own line, before the
  conditions.
- **Visibility** comes from GFS only (ECMWF's open data has none). Without it the
  message says "Fog not checked".
- **Chop** is judged only against the chop limit typed for the trip or, on a trip
  from before the form asked, a saved boat's, in the hours that report it. The wave model names no chop where it finds only swell; the message
  then says "not reported".
- **Long swell.** From 15 s the message gives the longest period and says to watch
  shallow reef.

A gap that opens is news: an hour that can't be checked any more, or fog,
thunderstorms or the swell period no longer looked at, sends an alert update. A
note that goes away doesn't. Chop counts as such a gap when the last answer had it
for every hour and the trip has a chop limit. Between some hours and none nothing
is news, because that changes from run to run. The weekend list on the saved
trips page shows the season line, the hours not checked and these notes beside the
answer.

Separately, when the wave-model height and period for the
same model and hour reach `LONG_PERIOD_SWELL` (`web/score.ts`: 2.5 ft at 15 s),
the assessment adds a hazard note naming the earliest such local hour in the
saved window (departure and return extensions included). The note is not a
missing-data issue, ignores the saved sea limit and boat factors, and does not
clear the trip; an alert update is sent when it appears, changes or clears. This
long-period note reads only the combined-wave height and period of the two wave
models; the brief and the advisor may also read GFS swell partitions, which the
long-period note does not (the bar note below may).

For the four bars named in 33 CFR 165.1196 (Morro Bay, Humboldt Bay, Noyo River
and Crescent City Harbor), the assessment also adds a separate bar hazard note,
after any long-period note and never in `issues`. It uses the same shared
`barHours` estimate as the brief and the advisor (offshore basis, no new
fetch and no copied threshold) on the intelligence and daily feeds the checker
already reads, and it changes neither the status nor the legal reading. A
saved trip stores no boat profile, so every saved trip in one of those four
regions gets it, whether it was saved for a boat, shore, spear or kayak day; a
trip's launch point is never read as a verified crossing. Morro Bay & Avila
trips are covered through the Morro Bay entrance, and the note says the
estimate is regional and does not establish the trip's launch or crossing.
It reads the saved forecast point's GFS wind and GFS-Wave seas and swell
partitions for every hour of the saved window (departure and return
extensions included), and the daily feed's tide highs and lows. When the
estimate reads hazardous it names the earliest local hour. When any hour lacks
a usable forecast or tide phase, or wind against the ebb cannot be judged
(the other three bars have no entrance bearing), it says the bar was not
judged for the complete saved window; a known hazard is still named beside that
sentence. Quiet, caution and no-flag hours add no text, and no note says a bar
is open, closed or safe. Each note carries the Coast Guard (VHF 16 or 22A) and
harbor-patrol check line, and an alert update is sent when a note appears,
changes or clears. This is a regional screening estimate, not a live or
official bar report.

The Boat brief's entrance current line (SC-TIDAL-1, `packages/coast/src/entrance-current.ts`) reads the same `barHours` estimate for the hour and adds flood, ebb or slack from the tide predictions (slack is a 30-minute window either side of each predicted high or low) and a second opinion from the NOAA WCOFS forecast point's surface current: a flow of at least 0.5 kn within 45 degrees of the entrance's seaward bearing reads the hour as an ebb when the tide says otherwise, and the band becomes the worse of the two. The hour is read again at the tide phase of the instant itself, with the hour's wind (`BarHour.wind`) for the wind-against-ebb rule, and is also read as an ebb near slack and when the WCOFS sample cannot be read at an entrance that has a seaward bearing, so an aging forecast never makes the band calmer. Old or missing tide or swell holds the band at Unknown (which ranks above Caution); a hazardous hour stays hazardous, in words too.

## The hour rule

`server/trip-call.ts` says from which hour a trip nears or passes its own limits.
`assessTrip` returns it as `call`; no status, text or alert reads it yet. Each
hour from launch to trip end, the higher of the two models, is compared with the
limits:

- **Near hour:** the first with wind or gusts more than the limit minus 3 kn, or
  seas or chop over the limit.
- **Passing hour:** the first with any of them over the limit.

| Near hour | Passing hour | Result |
| --- | --- | --- |
| none | none | `within` all trip |
| 4 h or more after launch | none, later or the same | `within-until` the near hour |
| under 4 h after launch | none | `close` from the near hour |
| under 4 h after launch | later | `close-then-above` |
| under 4 h after launch | the same | `above` |

The four hours are real hours, also on the days the clocks change. A blank limit
is not judged.

Any one of these takes every result but `above` away: an NWS advisory, watch or
warning on any part of the trip; a Coast Guard restriction that applies to the
boat; our own entrance estimate reading hazardous; an hour or an alert feed that
could not be checked. A trip that gets numbers only (no wind, gust or sea limit)
has no result at all.
The entrance counts for trips from Morro Bay ([its rules](#the-morro-bay-entrance)).
With an unchecked hour and another over a limit the result is `above`, and the
unchecked hour is named.
A blocked trip names its near hour, never the passing hour alone: of the 43 trips
in the replay below that near a limit early and pass one from 7 am on, the buoy
was over before the passing hour in 15 and before the near hour in 2.

The results stand best to worst in the table. `gotWorse` is a step down, a near
or passing hour that comes an hour or more earlier, a passing hour where there
was none, or a result that is now blocked. `changed` adds a step up, and a result
that can be given again.

`tests/test_trip_call_replay.mjs` replays the rule on 120 mornings of 2026 for
four boats and holds its counts; its data and their sources are in
[tests/fixtures/hour-rule](../tests/fixtures/hour-rule/README.md).

## The Morro Bay entrance

`server/bar-report.ts` reads the Morro Bay entry of the Coast Guard's bar
reports, as NWS Portland publishes them (`AllBars.xml`; US Government work).
`server/bar-report-read.ts` fetches the file and keeps one row in `bar_reports`:
the newest report, the restriction in force, those of the last two days that are over,
each with the time of the report that ended it, and when the file was last read.
`assessTrip` returns the line for a trip as `entrance`. The file is read every 15
minutes, before the trips are checked. These rules hold for a trip from Morro Bay, and for one with no
launch saved unless its water is Avila. A trip from Port San Luis has none, nor has a
trip from shore. A kayak, dive or charter trip is asked whether it launches from
Morro Bay, and counts as if it does until it is answered.

- **What restricts.** "Closed", "all", or wording that can't be read as a length
  counts for every boat. A length counts for boats that long or shorter, and for a
  boat whose length we don't hold (`trips.boat_length_ft`). A bare number is feet.
  Where a report gives two lengths, the recreational one is read.
- **What lifts.** Only a later report that reads "No Restrictions", or that names a
  length the boat is over. An unmanned, unknown, unreadable or missing report
  changes nothing, and an older report never replaces a newer one.
- **The line.** A restriction is given with the time of its report, and the day once
  that has passed. "No restrictions" is repeated only on the day of the report;
  after that there is no report yet today. Anything else reads "not checked", which
  by itself blocks nothing.
- **What is sent.** A restriction for this boat counts as an NWS warning does: the
  alert opens with the line and says the trip can't be called within its limits. It is
  news when the last message didn't carry one, also after the day-before message and
  on the water. A report with only a new time or other remarks isn't, nor is one that is
  unmanned or unknown. A lifted restriction is sent until the day-before message, not after.
- **No file, or no entry.** A failed fetch, or a file without a Morro Bay entry that can
  be read, changes nothing for 24 hours. From then on, and before the first read, a trip
  can't be called within its limits, and the alert says that the entrance was not
  checked. A restriction already in force stays.
- **Our own estimate** (`barHours`) is read for every hour of the trip at the
  forecast point of the Morro Bay ramp, not at the water the trip fishes. A hazardous
  hour blocks, and the alert says so first, with whom to ask. An estimate that can't be judged is said and blocks nothing. The bar
  note in today's alerts still reads the trip's own water.

## Model agreement

The Boat brief shows two separate outputs: the worst-hour comfort score and
measured wind/seas gaps between the two models over the same window.
`MODEL_GAP` uses the existing rule: more than 4 kn wind or 1 ft seas differs.
Missing readings never count as agreement; old runs suppress agreeing readouts.
Agreement never moves the score, verdict, limit sentence or held rules.
