# Conditions widget

A site owner picks a place at [/widget](https://skippercast.com/widget), previews the widget and pastes one line into their page. There is no sign-up. The widget shows, for one port in `catalog/home-ports.json`:

| Line | Source | When it cannot be read |
| --- | --- | --- |
| Marine alerts | NWS alerts for the port's zones, including any that start later, with the start time. An alert whose bulletin has expired is still named, marked as needing a check. Beach and coastal flood alerts are not included, and the widget says so | "Marine alerts could not be checked" |
| Wind and swell (height, period, direction) | The current hour of the GFS and GFS-Wave runs at the port's forecast point, with the run time | "No current forecast" |
| Combined seas, under the swell | The higher of the GFS-Wave and ECMWF WAM heights for that hour, by the port page's own rule (`combinedSeas` in `port-weather.ts`). It says when only one model has a height, and gives ECMWF's own run time when its height is the one shown. An ECMWF run past its limit still counts, because it can only add height, and is marked old | "No combined seas reading". ECMWF alone never fills a GFS-Wave gap |
| Next tides | NOAA predictions for the port's tide station | "No current prediction" |
| Water | The port's nearshore buoy, with the reading's time | "No recent reading" |
| Easier boat ride | The next clear daylight block or day in the port page's midsize-boat outlook | "Can't tell yet" |

It always says "Forecast data, not a safety assessment."

## Embed code

```html
<iframe src="https://skippercast.com/widget/morro-bay?size=compact&amp;theme=auto" title="Morro Bay conditions by SkipperCast" height="570" style="width:100%;max-width:340px;height:570px;border:0" loading="lazy"></iframe><p><a href="…">Morro Bay on SkipperCast</a></p>
```

- `size`: `compact` (a sidebar, from 300 px) or `wide` (a page column; two columns when narrow).
- `theme`: `auto` (the visitor's light or dark setting), `light` or `dark`. An unknown value falls back to the first one.
- The place is a port id. An unknown id shows a "Place not found" card.

Two links credit SkipperCast. "Conditions by SkipperCast" is inside the frame, so search engines treat it as a link from skippercast.com. The ordinary link after the frame belongs to the host's page. The site owner sees it in the code and may remove it; never make the widget depend on it. Both go to `/ports/<id>` while the public pages are on (`PUBLIC_PAGES_ENABLED`), and to the map at that port while they are off. A code copied while they are off keeps its map link.

## How it stays honest and small

- **Same rules as the port page.** `server/widget.ts` reads `portWeather()`, so a value that is too old there is a gap here. A held forecast run is marked "Old forecast run".
- **Freshness.** Our edge reuses a copy for at most five minutes, and browsers never store one. Every copy counts down to its own deadline: the next forecast hour, tide turn, alert change or source limit. At that moment a notice covers it, using CSS alone, and a second later it reloads. With no deadline near, it reloads every five minutes, and the notice covers a copy that could not reload after 15. The countdown starts when the page is sent, so a slow connection adds its own delay, and a sleeping computer may pause it.
- **No tracking.** The frame has no script, cookie, font, image or third-party request. Its policy is `default-src 'none'` plus its own style sheet by hash. The server counts requests by route and never records the host page or the visitor.
- **Framing.** Every other SkipperCast page still refuses to be framed. Only the handler in `server/routes/widget.ts` sets `embed`, which `server/middleware/security-headers.ts` turns into the widget's policy.
- **Size.** One document, under 30 KB (`tests/test_widget.mjs`).

## Check it

`tests/fixtures/widget-host.html` is a plain host page with three widgets. `node --test tests/test_widget.mjs` checks the fixture against the picker's code, stale and missing data, the headers and the size. The picker is `dist/widget.html` and `dist/widget-page.js`; its place list must match `catalog/home-ports.json`.
