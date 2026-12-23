# Coast Guard bar reports

Two saved copies of `https://www.weather.gov/source/pqr/barcams/AllBars.xml`, the
Local Bar Observations of NWS Portland (page: https://www.weather.gov/pqr/allbars).
US Government work, public domain. Each `<barstatus>` holds a Coast Guard station's
last report. Times are Pacific.

| File | Fetched |
| --- | --- |
| `allbars-20261221.xml` | December 21, 2026, evening |
| `allbars-20261222.xml` | December 22, 2026, 1:55 pm |

`tests/test_bar_report.mjs` reads both. The other cases there are made up: it puts
its own Morro Bay entry into the first file.
