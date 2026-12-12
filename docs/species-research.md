# Species, sea state, and search areas

## Does suitable habitat mean fish are biting?

A habitat grade describes how well the bottom fits a species. It cannot tell you whether fish are feeding there today or how comfortable the ride will be.

Research review: **September 21, 2026**. Scope: recreational boat fishing off the Central California coast; bottom-habitat candidates within 200 feet, with separately labeled offshore tuna search references. This is a literature-informed search guide, not a fitted catch model.

## What “good conditions” can mean

Three questions need separate answers: does the bottom or water mass fit the species, can the angler present the gear effectively, and will the boat have a comfortable trip? A rocky reef's A/B/C grade answers only the first question for a subset of bottom fish. The web comfort screen addresses an hour of modeled wind and waves. Neither answers whether fish are feeding or whether a complete trip qualifies for the personal monitor's 9/10 recommendation.

No reviewed primary source establishes one transferable combination of temperature, tide, wind, and swell that maximizes recreational catches across these species off Morro Bay. The implementation therefore avoids invented temperature optima, bite percentages, bottom-current speeds, and solunar scores. Its operational suggestions are explicitly field-search guidance, not findings of a local catch-rate experiment.

## Species findings and implementation decisions

| Target | Evidence-based habitat context | Map implementation | Practical condition to seek |
| --- | --- | --- | --- |
| Lingcod | Rocky reefs and kelp are important habitats, although the species also uses other bottom types. | 115 existing reef candidates meet an author-selected preference of ≥3 m local relief and ≥60% rough cover. The A/B/C terrain formula is unchanged. | Enough control to keep a near-bottom presentation over the structure and reset the drift. |
| Rockfish | Different species occupy reefs, kelp, midwater, low-relief bottom, and sediment interfaces. “Rock cod” is not one ecological niche. | All 132 published rocky targets remain available. This does not claim to map every rockfish habitat. | Use sonar at multiple heights; reliable presentation matters more than an unsupported universal tide rule. |
| California halibut | CDFW describes an inner-shelf/estuarine ambush predator, with most angler catches in 10–90 ft. | Five connected soft-sediment regions whose whole screened depth range is ≤100 ft; no reef grade. The 100-ft selection cutoff is our planning choice. | Manageable drift and motion for a consistent bottom presentation; verify bait and visibility locally. |
| Chinook salmon | Ocean-foraging, migratory fish; older Chinook feed on other fish. | Three coastal forecast/search circles replace reef pins. They are constructed reference areas, not sightings or historic grounds. | Controllable trolling and an acceptable return, informed by current forage and legal-season reports. |
| Albacore tuna | Temperature and oceanic fronts influence distribution; juveniles migrate widely, with timing affected by ocean conditions. | Nine offshore search sectors and the modeled SST layer. Neither is a detected front or a fish location. | Investigate water-mass changes alongside actual bait/fish evidence; inspect the exposed return window. |
| Pacific bluefin tuna | Highly mobile predators with a broad thermal/geographic range. | The same offshore geographic references as albacore, with different guidance. No unsupported species-specific fixed coordinates. | Fresh fish/forage observations and sea conditions that support the longer trip. |
| Dungeness crab | Soft-sediment habitat is relevant; access and gear restrictions are independent of substrate. | Seven connected soft-bottom regions within the depth ceiling, without a catch rank. | Conditions that permit controlled gear deployment and retrieval; the model does not predict trap movement. |

Primary ecology sources: [CDFW fish life histories](https://wildlife.ca.gov/Conservation/Marine/Life-History-Fish), [CDFW California halibut research](https://wildlife.ca.gov/Conservation/Marine/Nearshore), [NOAA Chinook salmon](https://www.fisheries.noaa.gov/species/chinook-salmon), [NOAA albacore](https://www.fisheries.noaa.gov/species/pacific-albacore-tuna), [NOAA Pacific bluefin](https://www.fisheries.noaa.gov/species/pacific-bluefin-tuna), and [CDFW Dungeness monitoring/habitat](https://marinespecies.wildlife.ca.gov/dungeness-crab/monitoring/).

### Evidence we deliberately did not overextend

- NOAA's [ocean indicators for juvenile salmon](https://www.fisheries.noaa.gov/west-coast/science-data/local-physical-indicators) concern food-web conditions and survival. They are not a local adult-Chinook catch-temperature model. Freshwater spawning or egg-survival temperatures are excluded as ocean-fishing targets.
- NOAA's [albacore](https://www.fisheries.noaa.gov/inport/item/80237) and [bluefin essential-fish-habitat definitions](https://www.fisheries.noaa.gov/inport/item/80247) are broad management habitat descriptions. Essential habitat is not a hotspot. The app assigns no tuna school to a management polygon.
- A [2026 primary study of commercial Dungeness effort](https://journal.wildlife.ca.gov/2026/05/22/identifying-highly-used-dungeness-crab-fleet-fishing-areas-off-central-and-northern-california-to-inform-entanglement-risks-of-large-whales/) modeled fishing behavior from vessel loggers. Commercial effort depends on operational variables as well as environment. Its effort surface is not a recreational crab catch-probability surface, and no coordinates from that study are republished as local crab spots.
- Surface temperature and surface currents cannot establish seabed temperature, bottom drift, or Morro Bay entrance currents. Missing bait, chlorophyll, thermocline, fish observations, and bottom currents remain explicit gaps.
- The historical AIS research has not verified local sportfishing-charter identities or target visits. It adds no species score or hotspot label.

## New soft-bottom geometry

`research/scripts/build_habitat_regions.py` replaces the earlier isolated search circles with contiguous surveyed sediment outlines. It uses the same public USGS Point Buchon, Morro Bay and Point Estero releases in [the source register](data-sources.md), excluding Cambria. The published layer contains five halibut regions and seven Dungeness regions; these are habitat candidates, not catch locations.

Each 10-m output cell must have full native bathymetry and classification coverage. Native minimum and maximum elevations enforce depths of 25–100 ft MLLW for halibut and 25–195 ft for crab; native minimum and maximum substrate class must both equal 1 (fine-grained soft flat sediment). The September 16 closure screen receives a 505-m buffer. The mask is eroded by 20 m, then outlined, buffered inward another 12 m and simplified by 8 m. Connected pieces smaller than 0.2 km² are removed. Holes and gaps remain; no convex hulls bridge rock, deeper water, missing coverage or closures. Coordinates are rounded to six decimals, finer than source resolution.

The five halibut regions range from 0.23 to 9.17 km². Actual water depths can differ from recorded survey depths because of tides and sediment movement. The outlines are conservative portions of mapped suitable substrate, not complete biological habitat or current legal permission. Source credit: USGS, CSUMB Seafloor Mapping Lab and University of California Center for Integrated Spatial Research. Historical circle data are retained for reproducibility but no longer drawn.

## Sea-state interpretation

NOAA's [wave definitions](https://www.ndbc.noaa.gov/faq/wavecalc.shtml) distinguish significant height, dominant period, and average period. Significant height approximates the average height of the highest third of waves; individual waves can be larger. Height alone cannot describe short chop, crossing swell, boat heading, or entrance behavior.

The app shows combined significant seas and separate available swell/chop components. Arrows point in the travel direction; numeric wave/wind directions state where they come **from**. Current direction is **toward**. The wave sketches encode reported height and period schematically. They do not animate a predicted sequence of actual waves or simulate a Parker's motion. The cycles-per-minute annotation is simply 60 divided by the displayed period.

The [provider's GFS adapter](https://github.com/open-meteo/open-meteo/blob/main/Sources/App/Gfs/GfsWaveVariable.swift) maps the headline period/direction to primary-wave fields, while the [ECMWF adapter](https://github.com/open-meteo/open-meteo/blob/main/Sources/App/Ecmwf/EcmwfVariable.swift) uses mean wave period/direction. The UI labels this difference rather than treating the periods as interchangeable. The ECMWF WAM 9 km feed does not provide the same component detail as GFS; unavailable components stay blank. Model grids also differ.

The disclosed comfort thresholds are preferences, not biological optima or a validated small-craft safety model: wind ≤8 kt, gusts ≤12 kt, combined seas ≤3 ft, and chop ≤1 ft. Missing critical values, inconsistent gusts/components, material model disagreement, unavailable run metadata, and stale data lower confidence. Alerts and a fog/thunderstorm signal override calm numbers. A “calmer signal” still requires whole-trip and entrance review. The screen does not produce the monitor's 9/10 score.

NOAA [Port San Luis tide predictions](https://tidesandcurrents.noaa.gov/noaatidepredictions.html?id=9412110) are displayed in feet MLLW and Pacific time. A recent measured water level remains timestamped as an observation when the forecast slider moves into the future. High/low water is not equated with slack current. The [NOAA API](https://api.tidesandcurrents.noaa.gov/api/dev) supplies predictions and observations separately.

## Maps, time, and legal scope

[NOAA's Chart Display Service](https://www.nauticalcharts.noaa.gov/data/gis-data-and-services.html) provides detailed ENC-derived chart images, refreshed by NOAA weekly. Its display service is a planning basemap, not a certified onboard navigation product. The default Fishing chart uses groups 0, 1, 2 and 6, retaining depths, coastal features and navigation aids while hiding seabed/pipeline symbols, traffic routes and additional chart-area markings. Full NOAA restores those groups. MPAs and groundfish exclusion areas remain independent, visible layers. Display labels follow the service's configured units; habitat, wave, and tide cards explicitly use feet. Street tiles remain a selectable fallback.

The slider covers the current forecast hour through 168 elapsed hours ahead. Dates ≥72 hours ahead are marked provisional. Each model is requested separately at 13 public reference coordinates so its own returned grid is retained. [Open-Meteo's published coverage and definitions](https://open-meteo.com/en/docs/marine-weather-api) guide the unit and coverage checks. Coarse weather circles are regional samples, not continuous high-resolution fields. Data are cached in the page session for an hour; refresh is available. Unpopulated forecasts are never extended.

Rules reviewed September 21: the [Central Region summary](https://wildlife.ca.gov/Fishing/Ocean/Regulations/Fishing-Map/Central) and [salmon page](https://wildlife.ca.gov/Fishing/Ocean/Regulations/Salmon) schedule local salmon access through September 30 subject to an earlier harvest closure; local Dungeness is closed with a scheduled November 7 reopening. These dated notes do not authorize future fishing. [Whale-risk restrictions](https://wildlife.ca.gov/Conservation/Marine/Whale-Safe-Fisheries), MPAs, species rules, and health closures must be checked for the trip date. Neither the timeline nor species selection recalculates legal permission.

NWS [PZZ645](https://forecast.weather.gov/MapClick.php?TextType=2&zoneid=PZZ645) covers coastal waters out to 10 nautical miles; [PZZ670](https://forecast.weather.gov/MapClick.php?TextType=2&zoneid=PZZ670) covers the adjacent 10–60-nm offshore zone. Both active-alert feeds are checked. The offshore distance/time annotation is only a straight-line lower bound from the harbor entrance at the configured 20 kt planning cruise speed, not a charted route or a predicted arrival time. Harbor travel, detours, search time, fuel planning, and a slower return are additional.

## Morning ratings

The top bar highlights the best rated available day at the selected regional forecast sample across the displayed Pacific dates. The normal morning window samples every hour from 7 a.m. through 1 p.m.; an incomplete window is labeled partial and receives Low confidence. This is an environmental window, not a charted route or proof that transit leaves four hours of fishing. The personal monitor remains separate.

Scores are disclosed author-selected planning heuristics, not catch-trained models. Let W be the higher of the two models' sustained winds (kt), G their higher gust (kt), H their higher combined significant sea (ft), and C GFS wind-wave height (ft). The comfort wind burden is 0.22×max(W−4,0) + 0.10×max(G−7,0). Its wave burden is the larger of 0.70×max(H−1.5,0) and 0.90×max(C−0.4,0). Gear-control wind burden is 0.32×max(W−4,0) for bottom species (0.22 for pelagics), plus 0.08×max(G−8,0). Its wave burden is the larger of 0.45×max(H−2,0) and 1.10×max(C−0.4,0) for bottom species (0.80 for pelagics). For each component, subtract the larger burden plus 45% of the smaller from 10. This avoids charging the full wind-wave height twice inside combined seas while retaining the added effect of wind and waves together. Both subtract 0.7 for a secondary swell ≥1 ft crossing the primary by ≥60°, and 0.8 for chop ≥0.5 ft with period ≤6 s. Clamp 0–10 and round to a tenth.

The conditions score is the lower component score and the lowest rated hourly value across the window. A complete rating uses two current model runs and all needed wind, gust, sea and wave-component fields. When a comparison model, gust or wave detail is missing but at least one current wind and combined-sea forecast remains, a limited estimate uses those available fields only. It is capped at 6.9/10 with Low confidence; no missing gust, chop or swell is assumed to be zero. A missing hour also limits the day. A marine advisory or visibility hazard caps the result at 1.9/10. No usable wind or combined-sea forecast, or a stale whole bundle, still prevents a score. The rougher valid model is used where both exist. Dates four through seven are provisional. Current alerts do not establish that no future warnings will be issued.

Bite potential and an overall bite-plus-comfort score remain null: current fish presence, forage, bottom drift and species-specific catches are unavailable. Good gear control does not establish a good bite. No numeric bite score, charter-activity score, catch probability or 8+ combined-fishing claim is manufactured.

## Charter context

No verified local sportfishing-charter tracks were identified in the expanded eleven-date NOAA sample. Map Options now exposes that status directly. A first-hand [June 10, 2019 Fiesta report](https://wonews.com/a-trip-to-lingcod-alley/) places one historical charter trip around Cape San Martin / southern Big Sur, starting in 280 ft before moving shallower. It is outside the requested bottom-fishing area/depth and provides no reusable exact GPS stops. It is presented as dated context, not mapped as a present hotspot. Keep named features such as White Rocks distinct from a similarly named reef near Cayucos.
