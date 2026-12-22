# Weekly California ocean report

`/report/weekly` lists every report. `/report/weekly/<yyyy-ww>` is one ISO week (Monday to Sunday, Pacific time), with two SVG charts. `/report/weekly/feed.xml` is the RSS feed.

## Make one

```bash
node scripts/build_weekly_report.mjs --week 2026-51
```

Run it on the Monday after the week ends, once that day's daily files are published on the `data` branch. It adds one entry to `catalog/weekly-reports.json` and one line to `dist/sitemap.xml`. Commit both. Past weeks are never rewritten unless you pass `--replace`.

The same daily files always give the same report. `--source <folder>` reads a local copy instead of the `data` branch.

## Not automatic yet

Nothing runs the script on a schedule. That needs a weekly job which runs the command above and opens a pull request. Workflow files are the owner's to change.

## Rules

- One buoy and one forecast point stand for each of the five CDFW areas (`AREAS` in the script).
- Readings are hourly means. An area needs readings in 118 of the week's 168 hours (70%), or the page says "Too few readings".
- "Normal" is the monthly median from the published buoy history. We hold that for Cape San Martin (46028) and Diablo Canyon (46215) only, so only the Central area has it.
- The forecast is the model run in the following Monday's daily file, 6 a.m. to 6 p.m. The lightest four hours are the block with the highest comfort score.
- Alerts come from one check a day of marine zones. A short alert can be missed, and beach alerts are not included.
- The sentences in "What does this mean for anglers?" are fixed rules in `server/weekly-report.ts`. They never claim a catch or say that a trip is safe.
