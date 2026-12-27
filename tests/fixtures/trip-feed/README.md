# Cut-down public feeds

`<region>-intelligence.json` and `<region>-latest.json` are SkipperCast's own published feeds of December 23, 2026 (`/feeds/conditions/regions/<region>/intelligence.json` and `/feeds/data/regions/<region>/latest.json`), used by `tests/test_trip_feed.mjs`.

Kept: all hours and all fields of three forecast points, the model runs, the season rules and the tides, unchanged. Left out: the other points, and all other sources but two small ones. Nothing in them is private; charter reports are not in the public feed. Forecasts are from NOAA and ECMWF, tides and alerts from NOAA, rules from CDFW ([NOTICE](../../../NOTICE.md)).
