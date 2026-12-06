# SkipperCast data API (the Fishing Friend's data door), v1

Spec 012 FR-004 / SC-003 (AgentOrange `specs/012-fishing-friend-brain`): every advisor
tool reads SkipperCast data through one documented API, and a future SkipperCast MCP server
exposes the same list. This page is that list. `tests/test_advisor_data_door.mjs` keeps it
equal to the code.

The door is one directory, `server/advisor/data/`. It is the only place in the Friend's
brain that reads catalog JSON, the published regional feeds or the build-injected region
manifests. The brain is `server/advisor/answers/`, `score/`, `tools/`, `vision/`, `intake/`
and `links.ts`. The operator console (`admin/`), the public advisor pages (`pages/`), social
posting (`social/`) and the reply wording (`strings.ts`, which is copy, not data) are not part
of the brain.

The model call lives in `engine.ts`. No tool calls a model provider, and every tool returns
plain JSON, so the brain can be pointed at another capable LLM without any tool change.
(`identify_fish` and the daily answer make their own model calls; see "Outside the data API".)

Privacy: everything behind the door today is public. The catalogs are repository files, and
the feeds and region manifests are the ones the public site serves. Private data (Pro Grounds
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
| `publicGrounds` | `catalog/advisor/public-grounds.json` | allowlisted public grounds |
| `datedRules` | `catalog/advisor/dated-rules.json` | dated rule changes |
| `protectedSpecies` | `catalog/advisor/protected.json` | must-release species |
| `speciesKb` | `catalog/advisor/species-kb.json` | species knowledge base |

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

## Not yet through the door

SkipperCast data the brain still reads directly. The next slice moves each one behind a
door endpoint and deletes its row here. The test fails if a direct read appears in a file
that is not listed in this section or the next one.

| Data | Read today in |
|---|---|
| landing reports (D1 `advisor_reports`, `advisor_boats`) | `server/advisor/answers/reports.ts`, `server/advisor/tools/get_port_report.ts` |
| rules (D1 `advisor_rules`) | `server/advisor/answers/rules.ts` |
| verified boats and their trip types (D1) | `server/advisor/tools/get_trips.ts` |
| published search plans (ASSETS `regions/<id>/search-plans.json`) | `server/advisor/tools/get_strategy.ts` |

## Outside the data API

The Friend's own records and actions are not SkipperCast data, and an MCP server would not
expose them. They are the contact's profile, reports, crew, photos and posts, the
conversation, the daily answer cache and its limits, and the vision and daily-answer model
calls. These files read or write them directly:

`server/advisor/tools/add_crew.ts`, `server/advisor/tools/edit_report.ts`,
`server/advisor/tools/identify_fish.ts`, `server/advisor/tools/offer_text_link.ts`,
`server/advisor/tools/propose_post.ts`, `server/advisor/tools/read_count_board.ts`,
`server/advisor/tools/remove_crew.ts`, `server/advisor/tools/share_angler_photo.ts`,
`server/advisor/vision/claude.ts`, `server/advisor/vision/hermes.ts`,
`server/advisor/vision/index.ts`, `server/advisor/intake/anglers.ts`,
`server/advisor/intake/reports.ts`, `server/advisor/intake/skippers.ts`.

`answers/reports.ts` (daily answer cache and its model call) and `get_strategy` (the
"asked before" check on the conversation) also hold such reads next to their data reads
above.

## Tools

Every registered tool, with its kind and the data it reads. A `data` tool answers from
SkipperCast data; an `action` tool changes the contact's own records or sends something.

| Tool | Kind | Reads |
|---|---|---|
| `update_profile` | action | `homePorts`, `speciesCatalog`, `speciesExtra`, `targets` (to check keys) |
| `get_port_report` | data | `dailyFeed`, `regionConfig`, `homePorts`; landing reports (not yet through the door) |
| `get_conditions` | data | `dailyFeed`, `intelligenceFeed`, `regionConfig`, `homePorts`; rules and reports (not yet) |
| `get_best_bets` | data | `dailyFeed`, `intelligenceFeed`, `bestBetGrounds`, `regionConfig`, `homePorts`; rules (not yet) |
| `get_approach` | data | `audiencePlaybook`, `speciesDrivers`, `speciesExtra`, `dailyFeed`, `regionConfig`, `homePorts` |
| `get_rules` | data | `datedRules`, `mpaNotice`, `regionConfig`, species catalogs; rules (not yet) |
| `get_species` | data | `speciesCatalog`, `speciesExtra`, `lookalikes`, `protectedSpecies`, `speciesKb` |
| `get_strategy` | data | `primaryStrategies`, `searchMethods`, `targets`, `publicGrounds`, `regionConfig`; search plans (not yet) |
| `get_trips` | data | `homePorts`; verified boats (not yet) |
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
| `offer_text_link` | action | the web contact's own session |
| `escalate` | action | none |
