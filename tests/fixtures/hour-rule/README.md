# Hour-rule fixtures

| File | What it is |
| --- | --- |
| `replay.json` | 120 mornings, February 1 to May 31, 2026, one a line: both forecasts for 6 am to 1 pm Pacific, and every buoy reading of the hours they stand for. Read by `tests/test_trip_call_replay.mjs`. |
| `build.py` | The script that wrote `replay.json` from the downloaded files. |
| `trips.mjs` | Made-up trips and a made-up feed. No real trip or person. |
| `assessments.json`, `record-assessments.mjs` | What a saved-trip check returned for those trips before it carried the hour-by-hour call. |

## Where the replay's numbers come from

Every forecast is the 12Z run of the day before, so a skipper could have had it the evening before.

- `noaa`: wind and gust (knots) from GFS 0.25 degree, hourly, interpolated to buoy 46011 (34.937 N, 120.999 W);
  seas (feet) from GFS-Wave at the grid cell 35.1667 N, 120.8333 W, by buoy 46215. NOAA, public domain, read from its open archive on AWS.
- `ecmwf`: wind and gust from IFS and seas from WAM (grid cell 35.25 N, 121.0 W), 3-hourly, put on the hour with a monotone
  cubic curve. Read from ECMWF's open data on AWS, and from Google's copy for May 24 to 31.
- `46011`: `[minute of the day, wind m/s, gust m/s]` at the Santa Maria buoy, as reported, about 4 m above the water.
- `46215`: `[minute of the day, wave height m]` at the Diablo Canyon buoy. Both from
  [NDBC's monthly files](https://www.ndbc.noaa.gov/data/stdmet/), NOAA, public domain.

A gust is never less than the wind of its hour. The test raises buoy wind and gusts to 10 m, the height of the forecasts, by
multiplying by 1.093.

ECMWF data: Copyright © 2026 European Centre for Medium-Range Weather Forecasts (ECMWF). Source: www.ecmwf.int. Published under
[Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/). Changed here: read at one point,
converted to knots and feet, and put on the hour. ECMWF does not accept any liability for errors or omissions in the data, their
availability, or any loss or damage arising from their use.
