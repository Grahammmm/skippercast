# Weekly California ocean report

`/report/weekly` lists every report. `/report/weekly/<yyyy-ww>` is one ISO week (Monday to Sunday, Pacific time), with two SVG charts. `/report/weekly/feed.xml` is the RSS feed.

All of them answer 404, and nothing links to them, until the Worker variable `PUBLIC_PAGES_ENABLED` is `true`. A separate-model fact-check of the report must pass before the switch is turned on. When it is on, `/sitemap-advisor.xml`, `/llms.txt` and `/report` list the pages.

## Make one

```bash
node scripts/build_weekly_report.mjs --week 2026-51
```

Run it on the Monday after the week ends, once that day's daily files are published on the `data` branch. It adds one entry to `catalog/weekly-reports.json`. Commit that file. Past weeks are never rewritten unless you pass `--replace`.

The same files always give the same report. `--source <folder>` reads a local copy instead of the `data` branch and NOAA. Put the station files in `<folder>/ndbc/`.

Each daily file holds one day of readings, and the files are made at different times, so some hours fall between them. The script fills those hours from [NOAA's station files](https://www.ndbc.noaa.gov/data/realtime2/), which go back 45 days. Make the report within 45 days of the week, or the hours stay missing.

Only one run can write at a time. A run that is stopped partway can leave `catalog/weekly-reports.json.lock` behind. Delete it if no other run is going.

## Not automatic yet

Nothing runs the script on a schedule. That needs a weekly job which runs the command above and opens a pull request. Workflow files are the owner's to change.

## Rules

- One buoy and one forecast point stand for each of the five CDFW areas (`AREAS` in the script).
- Readings are hourly means. An area needs readings in 118 of the week's 168 hours (70%), or the page says "Too few readings". When any hour is missing, the page gives the count and does not call a value the week's highest.
- "Normal" is the monthly median from the published buoy history. We hold that for Cape San Martin (46028) and Diablo Canyon (46215) only, so only the Central area has it.
- The forecast is the model run in the following Monday's daily file, 6 a.m. to 6 p.m., both ends included. Each figure is the higher of the NOAA and ECMWF models. The lightest four hours are the block with the highest comfort score.
- Alerts come from one check a day of the region's marine zones. A daily file counts only for a check made on its own Pacific date, so one check carried in several files counts once. An alert counts if a check during the week listed it, or if it ran or was issued in the week. One issued for a later day shows that date. If a day's check failed or a zone was missing, the page says how many of the seven checks were complete. It never says "none" without them.
- A short alert can be missed, and beach alerts are not included.
- The sentences in "What does this mean for anglers?" are fixed rules in `server/weekly-report.ts`. They never claim a catch or say that a trip is safe.
