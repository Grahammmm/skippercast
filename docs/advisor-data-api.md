# SkipperCast data API (the Fishing Friend's data door), v1

Spec 012 FR-004 / SC-003 (ops repo `specs/012-fishing-friend-brain`): every advisor
tool reads SkipperCast data through one documented API, and a future SkipperCast MCP server
exposes the same list. This page is that list. `tests/test_advisor_data_door.mjs` keeps it
equal to the code.

The door is one directory, `server/advisor/data/`. It is the only place in the Friend's
brain that reads catalog JSON, the published regional feeds, the build-injected region
manifests or SkipperCast's published records (D1 reports, boats and rules, and the built
site's search plans). The brain is `server/advisor/answers/`, `score/`, `tools/`, `vision/`, `intake/`
and `links.ts`. The operator console (`admin/`), the public advisor pages (`pages/`), social
posting (`social/`) and the reply wording (`strings.ts`, which is copy, not data) are not part
of the brain.

The model call lives in `engine.ts`. No tool calls a model provider, and every tool returns
plain JSON, so the brain can be pointed at another capable LLM without any tool change.
(`identify_fish` and the daily answer make their own model calls; see "Outside the data API".)

Privacy: everything behind the door today is public. The catalogs are repository files, the
feeds and region manifests are the ones the public site serves, and the records are the
published reports, verified boats, rules and search plans the site shows. Private data (Pro Grounds
zones, private counts) is not behind the door. When it arrives it gets its own endpoints that
only the private preview's tools can call, never shared or public LLM traffic.

## Endpoints

### Catalogs (`server/advisor/data/catalog.ts`)

| Endpoint | File | What it holds |
|---|---|---|
| `homePorts` | `catalog/home-ports.json` | ports, their region and place |
| `speciesCatalog` | `catalog/species.json` | species keys, names and claims |
| `targets` | `catalog/targets.json` | region target groups and members |
| `primaryStrategies` | `catalog/primary-strategies.json` | strategy per target |
| `searchMethods` | `catalog/search-methods.json` | search methods per strategy |
| `bestBetGrounds` | `catalog/advisor/best-bet-grounds.json` | reviewed grounds for best bets |
| `speciesExtra` | `catalog/advisor/species-extra.json` | sub-species and groups the advisor adds |
| `lookalikes` | `catalog/advisor/lookalikes.json` | look-alike cues |
| `audiencePlaybook` | `catalog/advisor/audience-playbook.json` | 6 modes x 3 region groups (FR-001) |
| `speciesDrivers` | `catalog/advisor/species-drivers.json` | 10 species driver cards (FR-002) |
| `portAliases` | `catalog/advisor/port-aliases.json` | port name aliases |
| `speciesSynonyms` | `catalog/advisor/species-synonyms.json` | species name synonyms |
| `mpaNotice` | `catalog/advisor/mpa-notice.json` | MPA notice per region |
| `protectedAreas` | `catalog/advisor/protected-areas.json` | every marine protected area and special closure (14 CCR 632(b)): what a visitor may take there |
| `publicPiers` | `catalog/advisor/public-piers.json` | CDFW's public fishing piers, jetties and breakwaters (ds3090): name, county, towns, CDFW's closed mark and license note |
| `publicGrounds` | `catalog/advisor/public-grounds.json` | allowlisted public grounds |
| `datedRules` | `catalog/advisor/dated-rules.json` | dated rule changes |
| `protectedSpecies` | `catalog/advisor/protected.json` | must-release species |
| `speciesKb` | `catalog/advisor/species-kb.json` | species knowledge base |
| `fishBrainRegions` | `catalog/advisor/fish-brain-regions.json` | Fish Brain FB02 door: the 21 fishing regions and the feed each reads |
| `fishBrainSpots` | `catalog/advisor/fish-brain-spots.json` | Fish Brain FB04 public place index: Estero Bay shore stretches and Port San Luis sea cells; each shore stretch carries its first and last vertex (`ends`, wave 2 n) so a go can name the stretch it assessed |
| `fishBrainDay` | `catalog/advisor/fish-brain-day.json` | Fish Brain FB04 frozen as-issued forecast day for the spot trial; wave 2 (e6) when frozen with `--systems`, avila hours also carry the same GFS-Wave run's station bulletin systems at point 46215 (`sources.systems`, sha256-bound; direction turned from TOWARD to FROM) |
| `fishBrainWeek` | `catalog/advisor/fish-brain-week.json` | Fish Brain FB05 frozen as-issued week (today plus six Pacific dates, one issue) for the week window |
| `fishBrainHabitat` | `catalog/advisor/fish-brain-habitat.json` | Fish Brain FB06 habitat index: per-place measured/not-measured footprint summaries (slope, depth band, structure), no values or rasters |
| `fishBrainSurf` | `catalog/advisor/fish-brain-surf.json` | Fish Brain wave 2 (e1) frozen as-issued NWS Surf Zone Forecast segments (LOX, CAZ340/CAZ346) and each public place's beach zone: the spot evaluator's local surf check |
| `fishBrainLaunches` | `catalog/advisor/fish-brain-launches.json` | Fish Brain wave 2 (b) reviewed launch records with quoted public sources: each index launch's harbor-entrance input (Port San Luis not applicable; Morro Bay applies, no status on file) and published launch hours; wave 2 (e5) Port San Luis open-harbor exposure (south and southeast; storm marks 13 kt wind or 8 ft waves from that side are a skip; a wave train the forecast does not give, or gives at the mark without a direction, cannot be recommended) |
| `fishBrainBeachAlerts` | `catalog/advisor/fish-brain-beach-alerts.json` | Fish Brain wave 2 (e2) frozen as-issued NWS coastal hazard alert messages (LOX, CAZ340/CAZ346: high surf, beach hazards, rip current, coastal flood), reduced to send time, event and P-VTEC: the spot evaluator's beach hazard gate |
| `fishBrainTides` | `catalog/advisor/fish-brain-tides.json` | Fish Brain wave 2 (e3) NOAA CO-OPS high and low tide predictions for Port San Luis (9412110), the region's reference station: ebb and flood for the offshore bar estimate at the Morro Bay entrance (a skip only; never a bar clearance) |
| `fishBrainBarReport` | `catalog/advisor/fish-brain-bar-report.json` | Fish Brain wave 2 (e4) the Coast Guard's last Morro Bay bar report as NWS Local Bar Observations publishes it (Pacific time, status, restrictions, conditions; an observation, not a forecast): a same-day closed or restricted report stops later crossings; it never clears the bar |
| `fishBrainMpaTake` | `catalog/advisor/fish-brain-mpa-take.json` | Fish Brain wave 2 (m2) reviewed records of the recreational take 14 CCR 632(b) allows in a protected area, quoted as CDFW posts it (Cambria SMCA: recreational take; Morro Bay SMRMA: recreational finfish north of 35° 19.700' N, structures only): a shore place or pier in or next to only such areas is answered, naming the area and its rule; a record reviewed after a replay is not used for it; never a marine reserve, never a legal finding |
| `fishBrainAccess` | `catalog/advisor/fish-brain-access.json` | Fish Brain wave 2 (acc) what a public shore place's or pier's owner posts about using it, quoted from the owner's page on the read date (a fishing ban on the listed approach, a closure, closed approaches, a seasonal closure, posted hours, notes): records only restrict, so they apply whatever the replay time; a ban, closure, every approach closed or a season in force stops the answer, hours keep the search inside them; never a legal finding |

### Feeds (`server/advisor/data/feeds.ts`)

| Endpoint | What it returns |
|---|---|
| `feedReader` | the reader (`readFeed`: R2, then the GitHub branch; tests inject `EngineDeps.feeds`) |
| `dailyFeed` | a region's daily feed (landing reports, NWS alerts, tides, SST), or null when it fails the app's checks |
| `intelligenceFeed` | a region's intelligence feed (forecast models), or null when malformed |

### Regions (`server/advisor/data/regions.ts`)

| Endpoint | What it returns |
|---|---|
| `regionConfig` | a region manifest (`regions/<id>/region.json`), or null |
| `jurisdictionFor` | a region's rules jurisdiction id, or null |
| `tideRegionFor` | the unique published region matching a forecast point and primary tide station, or null |

### Records (`server/advisor/data/records.ts`)

Published SkipperCast records in D1 and the built site's search plans (through the `ASSETS`
binding). Each is public on the site. Callers keep their own shaping: an unverified boat is
"a boat", report counts are parsed and capped, a rule is marked stale.

| Endpoint | What it returns |
|---|---|
| `publishedReports` | a port's published skipper reports with their boat, dated from..to, newest first, at most `limit` |
| `verifiedBoats` | a port's verified boats with their latest report date, most recent first, never ranked |
| `verifiedBoatCount` | how many verified boats a port has |
| `boatTripTypes` | the trip types in these boats' published reports since a date |
| `rulesFor` | the active and review rules (never retired) for species keys in a region and its jurisdiction |
| `markRulesForReview` | write, not a read: puts a jurisdiction's active rules back into review (the rule-change watch hook; no tool calls it and an MCP server would not expose it) |
| `searchPlans` | a region's published search-plan features (`regions/<id>/search-plans.json`), or [] |

## Not yet through the door

SkipperCast data the brain still reads directly: none. A new direct read must either go
behind a door endpoint or be listed here with the file that holds it; the test fails
otherwise.

| Data | Read today in |
|---|---|

## Outside the data API

The Friend's own records and actions are not SkipperCast data, and an MCP server would not
expose them. They are the contact's profile, reports, crew, photos and posts, the
conversation, the daily answer cache and its limits, and the vision and daily-answer model
calls. These files read or write them directly:

`server/advisor/tools/add_crew.ts`, `server/advisor/tools/edit_report.ts`,
`server/advisor/tools/identify_fish.ts`, `server/advisor/tools/offer_text_link.ts`,
`server/advisor/tools/phone-intent.ts` (the contact's preceding request for a web text link),
`server/advisor/tools/propose_post.ts`, `server/advisor/tools/read_count_board.ts`,
`server/advisor/tools/remove_crew.ts`, `server/advisor/tools/share_angler_photo.ts`,
`server/advisor/vision/claude.ts`, `server/advisor/vision/hermes.ts`,
`server/advisor/vision/index.ts`, `server/advisor/intake/anglers.ts`,
`server/advisor/intake/reports.ts`, `server/advisor/intake/skippers.ts`,
`server/advisor/answers/reports.ts` (the daily answer cache, its limit and its model call;
its skipper reports come through `publishedReports`) and
`server/advisor/tools/get_strategy.ts` (the "asked before" check on the conversation; its
search plans come through `searchPlans`).

## Tools

Every registered tool, with its kind and the data it reads. A `data` tool answers from
SkipperCast data; an `action` tool changes the contact's own records or sends something.

| Tool | Kind | Reads |
|---|---|---|
| `update_profile` | action | `homePorts`, `speciesCatalog`, `speciesExtra`, `targets` (to check keys) |
| `get_port_report` | data | `publishedReports`, `rulesFor`, `dailyFeed`, `intelligenceFeed`, `regionConfig`, `homePorts` |
| `get_conditions` | data | `dailyFeed`, `intelligenceFeed`, `regionConfig`, `homePorts`, `rulesFor`, `publishedReports` |
| `get_best_bets` | data | `dailyFeed`, `intelligenceFeed`, `bestBetGrounds`, `regionConfig`, `homePorts`, `rulesFor` |
| `get_approach` | data | `audiencePlaybook`, `speciesDrivers`, `speciesExtra`, `publicPiers`, `dailyFeed`, `regionConfig`, `homePorts` |
| `get_rules` | data | `datedRules`, `mpaNotice`, `protectedAreas`, `regionConfig`, `rulesFor`, species catalogs |
| `get_species` | data | `speciesCatalog`, `speciesExtra`, `lookalikes`, `protectedSpecies`, `speciesKb` |
| `get_strategy` | data | `primaryStrategies`, `searchMethods`, `targets`, `publicGrounds`, `regionConfig`, `searchPlans` |
| `get_trips` | data | `homePorts`, `verifiedBoats`, `boatTripTypes`, `verifiedBoatCount` |
| `identify_fish` | action | `speciesSynonyms`, species catalogs; the contact's photo and the vision model |
| `read_count_board` | action | the skipper's photo and the vision model |
| `propose_report` | action | the skipper's own boat and reports |
| `edit_report` | action | the skipper's own reports |
| `propose_post` | action | the skipper's own photo and consent |
| `register_boat` | action | `homePorts` |
| `add_crew` | action | the skipper's own boat |
| `remove_crew` | action | the skipper's own boat |
| `share_angler_photo` | action | the angler's own photo |
| `send_upload_link` | action | none |
| `send_contact_card` | action | none |
| `offer_text_link` | action | the web contact's own session and recent request for a text |
| `escalate` | action | none |
