# Truth-check fixture

`feed.json` is the Morro Bay feed as skippercast.com served it on December 22, 2026: the forecast built at 23:19 UTC and the daily file of
22:17 UTC. It is cut down to what a trip check reads: the four inshore points, the hourly numbers with their units, the model run times, the tide
times, and each species' reviewed season with its source checks. No number was changed. `tests/test_truth_check.mjs` moves its clocks to the
morning it tests; the season dates stay as they are.

- Forecast: NOAA GFS and GFS-Wave, public domain; ECMWF IFS and WAM.
- Tides: NOAA CO-OPS, public domain. Seasons: our own reviewed reading of the California Department of Fish and Wildlife's pages.

ECMWF data: Copyright © 2026 European Centre for Medium-Range Weather Forecasts (ECMWF). Source: www.ecmwf.int. Published under
[Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/). Changed here: read at four points and converted to
knots and feet. ECMWF does not accept any liability for errors or omissions in the data, their availability, or any loss or damage arising from
their use.
