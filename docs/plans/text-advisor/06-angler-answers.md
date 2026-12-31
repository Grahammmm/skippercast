# 06. Angler answers: reports, planning, fish ID, rules, advice, safety

Stories: FR-1, FR-2, FR-4, ID-1…ID-3, AD-1…AD-4, AC-1, WH-1 (FR-3, AC-2 are
Next). Code: `server/advisor/answers/*.ts` and the tools in 04.

## "What's biting out of Morro Bay" (FR-1)

`answers/reports.ts`:

- `portForQuestion(text, contact)`: a port named in the text (aliases file)
  else the contact's home port else `ADVISOR_REGION_DEFAULT`'s first port.
- `dailyAnswer(env, port, date, language)`: read `advisor_daily_answers`;
  if missing or `inputs_hash` differs from `currentInputsHash(port, date)`,
  generate it. Inputs: published reports for the port from the last 3 days
  (verified boats only; unverified counted as "another boat reports…" without
  the name), the `landing-reports` confidence and species from the daily
  feed (`readFeed` of `data` → `reports[]`, the same records `dist/bite-evidence.js`
  uses, with the Insufficient/Low/Moderate label computed by
  `answers/confidence.ts`, a server re-implementation of the ladder in
  `web/confidence.ts`; `server/` does not import from `web/`, so the test
  pins both to the same fixtures), the live conditions summary (wind, seas,
  advisories) for today, and the active rules with any `stale` flags.
- Generation is one model call with a fixed template prompt
  (`prompts/daily.ts`), output ≤ 480 chars, in both languages (TA-A1: one
  call with a forced tool whose input is `{en, es}`), e.g.:
  ```
  Morro Bay, Sat Oct 3: 3 boats reported Fri—limits of rockfish for most
  trips (vermilion, copper), lingcod 8–14 per boat, a few cabezon. Seas 4–5 ft
  at 9 s, wind light until noon. Rockfish open; check depth limits.
  Full picture: skippercast.com/ports/morro-bay
  ```
  Never a probability. When no skipper reports exist in 3 days, say so and
  fall back to the landing-report confidence label with its source named
  ("the landing reports…"). When nothing exists at all: "No reports from the
  last three days for Morro Bay yet. Conditions: … Want me to text you when
  one comes in?" (the follow offer is Next, FR-3; in v1 the answer stops at
  the conditions).
- Cron (`daily-answers` slot at 05:30 local) pre-generates every active
  port's answer so the first text of the day is instant; the `inputs_hash`
  check regenerates during the day when a report is published.

The pre-router answers these without a chat model call when the question is
the plain form; the model's `get_port_report` tool returns the same answer
plus the raw latest reports for a nuanced question.

## "Is Saturday worth going for rockfish" (FR-2, AD-4)

`answers/planning.ts: planningBrief(env, {port, date, species, boatType?})`:

1. Date parsing: weekday names (en/es), "tomorrow/mañana", "this weekend"
   (→ both days), ISO dates; beyond the forecast horizon (7 days) → say so.
2. Conditions for the day's fishing window (06:00–14:00 local unless the
   person said otherwise): from the regional forecast feed the trip checker
   already reads: `server/trips.ts` exports only the `FeedCache` type, so
   `answers/planning.ts` calls `readFeed(region.intelligence_feed)` and the
   daily feed itself with its own small parsers (tested against the same
   fixtures `tests/test_trip_queue.mjs` uses): wind, gusts, seas, swell
   period and direction, and the comfort rubric word for the reference boat,
   computed by `answers/comfort.ts` (a server copy of the few lines of
   `web/score.ts` it needs, pinned by test to `web/score.ts` fixtures; the
   person's own
   boat is unknown by text; say "for a mid-size center console"). Never a
   catch number.
3. Advisories: NWS alerts for the port's zones, read when asked; a Small
   Craft Advisory, Gale, or hazardous seas statement is the first sentence
   of the reply, in capitals on the word only ("SMALL CRAFT ADVISORY posted
   for Sat…"), and the reply ends with "Check the latest NWS forecast before
   you go." (AD-4). Hazardous bar conditions for Morro Bay use the
   `Morro Bay Harbor` daily check only as "harbor page updated"; the advisor
   never says the bar is open or closed.
4. Season and rules: `get_rules` for the species; closed season → say so
   first; `stale` → "double-check".
5. Recent activity: the daily answer's report summary for the port.
6. Confidence: one phrase from a fixed ladder tied to evidence coverage, the
   same words `docs/bite-evidence.md` uses ("recent reported activity:
   Moderate / Low / Insufficient"); the model is told these are the only
   confidence words allowed.

The tool returns the facts; the prompt composes them. Tests assert that a
reply built from a feed fixture with an advisory starts with the advisory
and contains no digit followed by `%`.

## Freshness (FR-4)

Every report the advisor mentions carries its date ("Fri" / "3 days ago")
and the boat name (or "a boat" when unverified). `get_port_report` refuses
to return reports older than 14 days; the daily answer says "no reports in
the last 3 days" rather than reaching further back.

## Fish ID (ID-1, ID-2, ID-3)

`answers/fishid.ts: identify(env, media, contact)`:

1. `vision.identifyFish(media)` (07) → `{candidates: [{species_key, label, confidence, cues}], needs_better_photo, reason}`.
2. Confidence ≥ 0.85 → "That's a {label}. {one cue}." Then rules.
   0.6–0.85 → "Looks like a {label}, could be {second label}: {distinguishing
   cue}. {how to tell}." Then rules for the top candidate, with "if it's a
   {second}, {its key rule}" when the rules differ.
   < 0.6 or `needs_better_photo` → "Not sure from this one. {reason}: can
   you send a side-on shot with the fins spread?" and no rules.
3. Rules (ID-2): `get_rules(species_key, contact region)` → "Rules
   ({source_name}, checked {reviewed_at date}): {size}, {bag}, {season}.
   Double-check before you keep it: {{link:rules:<species>}}". `stale` rows
   add "this rule is due for review" and the `check CDFW` link replaces the
   numbers.
4. Look-alike cues come from `catalog/advisor/lookalikes.json` (vermilion vs
   canary vs yelloweye; lingcod vs cabezon; bocaccio vs chilipepper; California
   vs Pacific halibut; white seabass vs croaker), authored once by the owner
   and the agent from CDFW's identification pages, each cue with its source.
   A yelloweye or cowcod candidate at confidence ≥ 0.3 (any band, the 07
   threshold; settled in TA-I3: "any confidence" would warn on every red fish)
   adds "If it's a yelloweye or cowcod it must be released — use a
   descending device."
5. The photo is kept as `publish_state='private'`; the AC-1 offer
   ("can we share this with credit?") is appended only when the ID
   confidence was ≥ 0.6 and the contact is not a skipper (their photos flow
   through intake).

## Rigging and area advice (AD-1, AD-2)

`answers/advice.ts` backs `get_strategy`. Source data: `catalog/targets.json`,
`catalog/primary-strategies.json`, `catalog/search-methods.json`,
`dist/data/charter-grounds.json` (named public grounds), `catalog/species.json`
depth bands, and the region's `dist/regions/<id>/search-plans.json` for the
species' general areas. The tool output is a compact object:
`{rig, bait_or_lure, line, weight, depth_band_ft, season_note, areas: [{name, kind: 'reef'|'bank'|'edge', general_depth_ft}], source_notes}`.
"Areas" are named public grounds and broad descriptions ("the inshore reefs
north of the rock in 60–120 ft"); the tool never returns coordinates, and
`search-plans.json` spot names that are not public ground names are
excluded by an allowlist (`catalog/advisor/public-grounds.json`). AD-2
replies end with "General areas only; I don't share anyone's numbers." the
first time a contact asks.

## Trips for newcomers (AD-3)

`get_trips(port)` lists verified boats from `advisor_boats` with their
landing, booking link and boat page, plus the trip types seen in their
reports (`trip_type` distinct values, last 60 days). With fewer than two
verified boats the reply says "the boats I work with so far" and links the
port page. SkipperCast never recommends one boat over another; order is by
most recent report.

## Angler photos (AC-1)

When an angler agrees to share: `share_angler_photo` → `publish_state='queued'`,
`review.media` reason `angler_photo`, `credit` = the display name the angler
gives (asked once: "How should we credit you? A first name is fine, or
'anonymous'"). Approved angler photos become a `post.draft` of kind `photo`
with no boat, caption style `angler`. AC-2 (where it was caught) is Next and
is stored only as a free-text `notes` tip on the media row, never as a
report.

## Links in replies (WH-1)

`links.ts` resolves placeholders to `ADVISOR_PUBLIC_BASE` paths:
`{{link:port:<id>}}` → `/ports/<id>`, `{{link:species:<key>}}` →
`/species/<key>`, `{{link:boat:<slug>}}` → `/boats/<slug>`,
`{{link:rules:<species>}}` → `/species/<key>#rules`, `{{link:rules}}` →
CDFW's ocean fishing page, `{{link:map:<port>}}` → the app with `?region=` set,
`{{link:home}}` → `/`. Unknown placeholders are dropped. While texting runs
beside the private web chat, most port and species pages are closed
(`settings.openPages`): a closed port page becomes the map of its region, a
closed rules page CDFW's, and a closed species page gives no link. Every link to our site carries
`?s=txt` so the funnel dashboard can attribute site visits to the advisor
(the existing telemetry reads the `s` parameter into `source`; TA-W1 adds
that one line in `web/telemetry.ts` if it is not already there).

## As built (TA-E2)

The data tools are in `server/advisor/tools/` with their helpers in
`server/advisor/answers/`; `answers/reports.ts`, `planning.ts` and
`fishid.ts` (the daily answer, the planning brief and the fish-ID flow) are
TA-A1, TA-A2 and TA-I3. Where the code differs from the text above:

- **Feeds.** `data/feeds.ts` (the data API door, `docs/advisor-data-api.md`) reads the region's `daily_feed` and
  `intelligence_feed` with `readFeed`, with the checks `routes/public.ts`
  applies; `EngineDeps.feeds` replaces the reader in tests (the engine and tool
  tests serve `tests/fixtures/feeds/`). A feed that fails to load is
  `available: false` / `advisories_checked: false`, never a guess.
- **Marine alerts.** The daily feed is made once a day, so `data/alerts.ts`
  asks NWS for the port's zones at every answer (`readFeed` keeps a reply for
  five minutes; an answer waits 2.5 seconds at most). For a zone without a
  reply the notices of the feed stay, and `advisories_checked` is false
  unless the feed's own check is at most an hour old. A reply that says its
  list goes on adds its notices to the feed's and is never a check. A bulletin
  of the feed that ran out before its hazard ends stays until NWS lists a
  newer one of its kind (wind and sea bulletins replace each other, fog does
  not) or has cancelled it (one more question, only then). The port, place
  and charter boat pages and the widget read them the same way
  (`pages/port-weather.ts`), but there the feed's own check counts for
  `ALERT_CHECK_MAX_HOURS`, because the page shows its time.
- **Confidence ladder.** The Insufficient/Low/Moderate rule lives in
  `dist/bite-evidence.js` (`reportEvidence`), not in `web/confidence.ts` (that
  file holds the map's depth, terrain and fish badges). `answers/confidence.ts`
  copies `reportEvidence` and the test pins it to `dist/bite-evidence.js` on the
  `tests/test_evidence.mjs` feeds and the daily fixture. Landing reports are
  matched to a port through `landing_names` in
  `catalog/advisor/port-aliases.json` (the feed calls Port San Luis "Avila
  Beach").
- **Comfort.** `answers/comfort.ts` copies only the comfort half of
  `web/score.ts` (`hourScores`, `limitedScores`, `verdictFor`) for the reference
  boat; the test pins it to `web/score.ts` on the 150 golden cases in
  `tests/fixtures/score-golden.json`. The word is `comfortable`, `bumpy`,
  `rough` or `unknown` (never "go"), "for a mid-size center console". The
  window's score is its roughest hour.
- **get_port_report** `{port}` → `daily: null` (TA-A1), up to five
  `published` skipper reports from the last 14 days, newest first (a verified
  boat by name with a `{{link:boat:<slug>}}`, an unverified one as "a boat"),
  and `landing`: the port's landing reports of the last seven days with the
  ladder per region target (`label: 'reported by the landing'`),
  `freshness`, `catch_probability: null`.
- **get_conditions** `{port, date?, start_hour?, end_hour?}`: the forecast
  point is the port's `forecast_point` in `catalog/home-ports.json`; wind and
  gusts from GFS, seas as the higher of GFS-Wave and ECMWF WAM, swell from
  GFS-Wave; `advisories` (small craft, gale, storm, hazardous seas, high surf,
  special marine) from the alerts read now for every zone in the
  region's `marine_zones` that overlaps the window, gale first, listed before
  the numbers with `lead_with_advisory`. Date words: English and Spanish
  weekdays, today/hoy, tomorrow/mañana, pasado mañana, this weekend/fin de
  semana (two days; on a Sunday, Sunday only), `next <weekday>`, ISO. More
  than 7 days ahead → `beyond_horizon: true` and no numbers; a past date is
  an error.
- **get_species** `{species_key}`: catalog claims (a sub-species gets its
  parent group's, marked `about`), the depth note, cues and look-alikes from
  `lookalikes.json`, the `protected.json` note. No rule.
- **get_strategy** `{species_key, region?}` (`answers/advice.ts`): `rig`,
  `bait_or_lure`, `line`, `weight` come only from the catalog text; the
  catalogs have no line or weight specs, so those are usually `null` and the
  prompt says not to fill them in. `depth_band_ft` is the span of the
  allowlisted grounds' `general_depth_ft` (rounded charter-grounds depths;
  nominal, datum unverified), `areas` only names in
  `catalog/advisor/public-grounds.json` (Morro Bay: Pecho Rock, Diablo coast,
  Morro Bay coast), each with a broad description. The region's
  `search-plans.json` names (fetched from `ASSETS` when bound) pass through the
  same allowlist, so `SC-AREA-*` and the habitat names never come out;
  `publicOnly()` also drops any sentence with a coordinate-like number.
  `first_time` is true when the contact has no earlier inbound message with
  intent `strategy`; the prompt then ends the reply with the AD-2 line.
- **get_trips** `{port}`: verified boats only, ordered by latest published
  report, trip types from published reports of the last 60 days, `https`
  booking links only, `few: true` under two boats.
- **Names.** `answers/resolve.ts` resolves ports (ids, catalog names,
  `port-aliases.json`; Cayucos → Morro Bay) and species (keys, names,
  `species-synonyms.json` in English and Spanish) whole-word, accent- and
  case-insensitively, longest phrase first; every data tool accepts either.



## As built (TA-I3)

The fish-ID flow is `server/advisor/answers/fishid.ts` (`identify`,
`answerFor`, the rules lines), the angler's media path and the AC-1 replies are
`server/advisor/intake/anglers.ts` (the Stage 2 flow `anglerFlow`, registered
after TA-I2's in `engine.ts` `STAGE_TWO_FLOWS`), and `identify_fish` and
`share_angler_photo` replace their stubs. Where the code differs from the text
above:

- **Who.** Any contact that is not a skipper or crew. A skipper's or crew's
  media still go through TA-I2's `reportFlow`, which runs first; a skipper with
  no boat gets the plain acknowledgement, never the angler path.
- **Media-only.** The first stored image is classified (07); `kind='fish'` runs
  `identifyFish` with the contact's region (home port, else
  `ADVISOR_REGION_DEFAULT`). No chat model call. Anything else (a deck, a
  sunset, a person) gets "Nice shot. Want me to ID a fish, or can we share this
  with credit?" and records the offer; a reply of `id` / `identify it` /
  `qué pez` then runs the fish ID on that photo. A video gets "Nice shot" too
  (nothing to identify). Vision down: "I can't read photos right now…"; over
  4.5 MB or a rejected file: the upload link.
- **Reply shapes** (strings `fishid_*`, en and es). High: "That's a {name}.
  {cue}." Medium: "Looks like a {name}, could be a {second}: check for {cue}
  ({name}) against {cue} ({second})." The cue pair is the two species'
  `lookalikes.json` cues that share a feature word (the jaw against the jaw),
  else the first of each; names come from the catalog (Spanish: the first
  Spanish synonym, "colorado"). The cues are English, so a Spanish reply leaves
  them out until TA-A6 (now `cues_es`, § As built (TA-A6)). Ask: "Not sure
  from this one. {reason}: can you send a side-on shot with the fins spread?" with a reason per `reason` code (blurry,
  partial, several fish, no fish, too far; else "I can't tell it apart from its
  look-alikes"). A top candidate under 0.6 is "ask" even without
  `needs_better_photo`.
- **Protected.** `decideProtected` at **≥ 0.3** (step 4 above now says so);
  only `must_release` species (yelloweye, cowcod, bronzespotted) add the line,
  in every band including "ask"; canary (`must_release: false`, a sub-bag
  species) does not.
- **Rules (ID-2).** `lookupRules` for the top candidate (its own row, else its
  group's, so a vermilion with only a rockfish row quotes the rockfish row):
  "Rules ({source_name}, checked {Mon D}): {size min/max}, bag {n} (or no take),
  open {Apr 1} to {Dec 31} (or open all year), {depth limit}. Double-check
  before you keep it: {{link:rules:<key>}}". A stale row (in review or past
  `review_due`) is never quoted with numbers: "this rule is due for review, so
  double-check with CDFW before you keep it: <link>". No row: "I have no
  reviewed rule for it, so check the current CDFW rules…". A medium ID whose
  second candidate has a different rule adds "If it's a {second}: …" (or "its
  rule is due for review: double-check"). The ask band quotes no rule. The
  reply is capped at 480 characters like a model reply.
- **AC-1 offer.** "Nice fish. Can we share this photo on SkipperCast with
  credit? Reply YES if so." as a second text, only when the top candidate is
  ≥ 0.6 and the contact is not a skipper or crew. The offer is `job_state`
  `advisor.share.<contact_id>` (`{step: 'offered' | 'credit', media_id,
  asked_at, id_offered?}`, written by the consumer's `share_state` action), good
  for 24 h. `yes`, `y`, `sure`, `ok`, `sí`, `si`, `claro`, `dale`, … within 24 h
  share; any other message deletes the offer and goes on as usual ("else
  ignore"). The photo stays `private` until then. Only while
  `ADVISOR_SOCIAL_ENABLED` is on (AGE-6621): with posting off nobody is asked to
  share, "Nice shot" offers an ID alone and asks for `ID` (`yes` works too), a
  yes to an offer made before the switch shares nothing and ends it, and
  `share_angler_photo` answers that sharing is not open yet. An offer nobody
  answered stays good for its 24 h, so a yes counts again if posting is back on
  by then. Before posting is turned on: the permission wording and the privacy
  text are approved ([data rights](../../legal/data-rights-register.md),
  `advisor-angler-photos`), and FORGET ME ends an open offer, also when its turn
  overlaps with a yes or a photo. Today a yes after FORGET ME still answers the
  offer.
- **Sharing.** A yes: the `angler_share` action (the contact's own photo with no
  boat, `private` → `queued`), a `review.media` item with reason `angler_photo`
  (which texts the admin), and the credit. The credit is asked once per contact:
  "How should we credit you? A first name is fine, or 'anonymous'." The reply is
  read by `parseCredit` (1–4 words of letters, ≤ 40 characters, "call me Joe",
  "me llamo Lupe", `anonymous`/`anónimo`) and stored on `advisor_media.credit`;
  a later shared photo reuses the contact's last credit without asking. A reply
  that is not a name leaves the photo queued with no credit and goes on. The
  post draft (`kind photo`, caption style `angler`) is TA-S1's: approving the
  `angler_photo` review now makes it ("Photo: {credit}", no collaborators; 09 §
  Drafts, As built (TA-S1)).
- **Tools.** `identify_fish {media_id}` (the contact's own image) returns the
  band, the candidates, `must_release`, the rules summaries, `reply` (the same
  deterministic text, which the model is told to send as it is) and, when
  eligible, a `share_offer` note; a current rules row in its result satisfies
  the engine's rules guard like `get_rules`. A photo with a caption now reaches
  the model with its `media_id` for anglers too. `share_angler_photo {media_id,
  consent}` (anglers only): false clears the offer; true runs the same share
  actions and the system sends the credit question itself.
- **Forget me** also deletes the contact's `advisor.share.` row.

## As built (TA-A1)

The daily answer is `server/advisor/answers/reports.ts` (`portForQuestion`,
`dailyInputs`, `currentInputsHash`, `dailyAnswer`, `composeDaily`, the
`daily-answers` slot job `pregenerateDaily` and the pre-router `dailyFlow`),
with the template in `server/advisor/prompts/daily.ts`. Where the code differs
from the text above:

- **Inputs and hash.** `dailyInputs(env, port, date)` collects, in a fixed
  order: the port's `published` skipper reports dated from three days before
  `date` through `date` (id, version, date, counts; a verified boat by name,
  any other as `"a boat"`, so the name never reaches the model), the landing
  reports the daily feed holds for the port with the ladder label per region
  target (`answers/confidence.ts`), today's advisories and the 06:00–14:00
  conditions (wind, seas, period, the comfort word), the region's rules for
  its targets (`open` today, `stale`), and whether each feed loaded.
  `currentInputsHash` is the sha256 of that JSON. A publish or an edit (new
  version) changes it; a pending report, another port's report or one older
  than three days does not. Publishing also deletes the port's rows (TA-I2),
  so the next question regenerates in any case.
- **One call, both languages.** `record_daily_answer` is forced
  (`tool_choice`), its input `{en, es}`; the prompt asks for
  ≤ 420 characters each so the resolved link fits inside 480 (the cap is
  applied after link resolution, `capReply`). The prompt is given the facts
  as JSON plus the conditions sentence and date words already written in both
  languages, so the model does not restate numbers on its own. The pick was
  made on the recorded fixtures, not a live eval: `scripts/advisor/eval.mjs`
  does not run the daily prompt yet.
- **What is stored.** A model answer is kept only when both languages pass
  `acceptable`: no markdown, no `%`, "percent", "probab…", "chance", "odds",
  "por ciento", "probabilidad"; no rule number (the rules-guard pattern); no
  follow offer ("text you when", "want me to", "te aviso", "quieres que");
  with no skipper report, the landing's ladder label (kept in English in both
  languages, the only confidence words) and, in English, "no skipper
  reports". Anything else (an HTTP error, no API key, the global LLM cap, a
  refused answer) stores `composeDaily`, the same facts in the fixed
  `daily_*` strings (en and es). The composed answer stays for the day until
  the hash changes; it is a correct answer, only plainer.
- **The two fallbacks.** No skipper report but landing reports: "No skipper
  reports from the last three days. The landing reports {n} trips with
  {species} this week; recent reported activity: {label}." (or the model's
  wording with the same parts). Nothing at all: "No reports from the last
  three days for {port} yet." and the conditions, with no model call and no
  link (the follow offer is FR-3, Next). Advisories always lead, the event in
  capitals ("SMALL CRAFT ADVISORY posted for today.").
- **Failed feeds.** A feed that fails to load changes the hash but is not new
  information: when a row exists for today, it is served as it is, so a
  passing R2 or GitHub error never replaces a good answer with "Today's
  forecast isn't in yet". With no row, the degraded answer is made and stored,
  and the next read with both feeds back regenerates it.
- **Slot.** `SLOTS` has `daily-answers` at 05:30 America/Los_Angeles (01 §
  cron slots; the name replaces `advisor-digest` above). It runs
  `pregenerateDaily` for every port in `catalog/home-ports.json` whose region
  (the build's `REGIONS`) has `status: active`, today Morro Bay and Port San
  Luis, and throws when any port failed so `runSlot` releases the claim and
  the next tick retries (ports already stored are cache hits). Slot jobs now
  receive the cron deps (`CronDeps.daily`: feeds and fetcher, for tests).
- **Pre-router.** `dailyFlow`, the last Stage 2 flow (after TA-I3's), answers
  a text-only message that is exactly "what's biting", "what is biting",
  "how's the fishing", "qué está picando" or "cómo está la pesca" (after
  folding case, accents and punctuation; optional "hey/hola", an optional
  port after out of/at/in/en/de…, an optional today/hoy/lately), with the port
  from the text or `portForQuestion`. Only ports of active regions; a preview
  region's port, a species ("for lingcod") or any other qualifier goes to the
  model. A stored current answer costs no model call at all; a missing or
  stale one costs the one generation call, shared by everyone asking about
  that port today (the chat model is never called). The reply is in the
  turn's language. A contact (role `angler`) with no home port gets "Which
  port do you fish out of most? I'll keep my answers to it." once
  (`mark_once` `homeport.<contact_id>`, deleted by forget me); the model's
  `update_profile` saves the answer. Intents: `reports.daily.cache|model|composed`.
- **Elsewhere.** `get_port_report` returns `daily: {text, source:
  'stored'|'composed', note}`: the stored answer when current, else the
  composed one without a second model call and without storing it. The
  situation brief points to this tool and carries no stored answer. `rulesGuard`,
  `statesRuleNumber` and `stripMarkdown` moved to `reply.ts` (re-exported by
  `engine.ts`).
- **Cost note.** The hash includes the window's wind and seas, so a forecast
  update that changes those numbers regenerates the port's answer on the
  next question (one call per port per change).


## As built (TA-A2)

The planning brief is `server/advisor/answers/planning.ts` (`tripConditions`,
`planningBrief`, `advisoryLine`, `seasonFor`, `leadsWithAdvisory`, `fit`).
Where the code differs from § "Is Saturday worth going" above:

- **Exposure.** No `plan_trip` tool: `get_conditions` takes an optional
  `species` and then returns the brief as its `planning` field (the smaller
  change: one tool, one call, the `conditions` intent, no registry or role
  change). Without `species` it returns what it did (TA-E2), plus
  `advisory_line`. The signature is `planningBrief(env, {port, date, species,
  startHour?, endHour?}, {now, language, deps, contact, settings})`; 06's
  `boatType?` is not taken (the person's boat is unknown by text, so the
  comfort word stays the reference boat's).
- **Dates.** As TA-E2 (`parseTripDate`): English and Spanish weekdays, today/hoy,
  tomorrow/mañana, pasado mañana, this weekend/fin de semana (two days; on a
  Sunday only Sunday), `next <weekday>`, ISO. Beyond seven days the result has
  `beyond_horizon: true`, no conditions and no advisories, and `horizon_line`
  ("The forecast only reaches 7 days out, so I can't call the weather for Thu
  yet. Ask me again closer to the day."); the season and recent activity still
  come back.
- **Advisory first.** `advisory_line` is written in the reply language from the
  alerts that overlap each day's window: "SMALL CRAFT ADVISORY posted for Sat
  and Sun." / "SMALL CRAFT ADVISORY (aviso del NWS) para el sábado y el
  domingo." (gale first; the NWS event name stays English, in capitals). The
  closer is `planning.closer` ("Check the latest NWS forecast before you go." /
  "Revisa el pronóstico más reciente del NWS antes de salir."). The engine
  backstop is in 04 § As built (TA-A2).
- **Season.** `lookupRules` for the species (its own row, else its group's:
  a vermilion uses the rockfish row), checked with `seasonOpen` on every trip
  date: `open`, `closed` (on any of the dates) or `no_rule`, with `stale` and a
  line in the reply language. The lines carry no number (the season dates,
  sizes and limits are `get_rules`' to quote), so a planning call does not
  satisfy the rules guard; a stale row's line says "double-check"; no row says
  to check the current CDFW rules. The note puts a closed season right after
  the advisory.
- **Recent activity.** `dailyInputs` for the port and today (TA-A1's inputs:
  published skipper reports of three days, a verified boat by name, any other
  as "a boat"), narrowed to the species' count lines (at most three reports),
  and the landing's trips for the species in the seven days before today,
  labelled "reported by the landing". The brief reads each feed once (a
  per-call memo around the feed reader), so the conditions, the inputs and the
  ladder share one read.
- **Confidence.** One ladder word for the species asked about, not the region
  target: the landing's `reportEvidence` for the feed species the catalog files
  it under (vermilion → rockfish; `reef` stays the lingcod-and-rockfish group),
  so lingcod trips are not rockfish evidence. A published skipper report of the
  species in the three days lifts Insufficient to Low (positive reports exist,
  coverage weaker: `docs/bite-evidence.md`'s Low), never to Moderate. Dungeness
  is always Insufficient (boat reports are no crab evidence). The brief carries
  the word and `confidence_phrase` ("recent reported activity: Low" /
  "actividad reciente reportada: Low"; the word stays English, as in TA-A1) and
  no other confidence word; the prompt says to use the phrase exactly once.
- **Size.** The engine passes the model at most 4000 characters of a tool
  result (`TOOL_RESULT_MAX`, now in `tools/tool.ts`); a longer JSON would be cut
  and no longer parse, so `fit` drops the advisory headlines first, then the
  oldest skipper reports, then count lines past three. `get_rules` alone has more
  room (`resultMax`, 18000): a rockfish question has up to 18 rows, and with
  4000 the bag limit was among the rows cut (AGE-3341). Its rows go in the order
  the trip day needs them (`rowsByNeed`): limits, seasons and closures in force
  first, then closures on other days, gear and transit rules, and expired rows.
  `rules_not_shown` counts every row left out. Lingcod, cabezon and greenlings
  also get the rockfish season rows whose label names them; lingcod gets no limit
  from them (it has its own). A row whose words cover only the other side of Point
  Sur is not quoted (`coversRegion`); halibut has its own row for Monterey and
  Santa Cruz. `checked` is the day a person read the source: the importer takes
  it from the feed file, never from its own clock.
- **Prompt.** RULES OF EVIDENCE has the planning order (advisory_line first, a
  closed season, conditions and comfort, the season line, reports with date and
  boat, `confidence_phrase` exactly once, the closer last; `horizon_line` past
  seven days); the planning few-shots (en, es) call `get_conditions` with the
  species.

## As built (TA-A5)

`get_trips` (TA-E2, verified-only since TA-I1) already met § Trips for
newcomers, so TA-A5 is tests only: verified boats only (pending and rejected
never, even with newer reports), the landing, an `https` booking link (else
null), the `{{link:boat:<slug>}}` boat page, trip types from published reports
of the last 60 days (the 60th day counts; drafts and withdrawn reports never),
ordered by the latest published report rather than by name (boats with none
last), at most twelve, no rank, score or rating field and a note that the
order is not a ranking, `few: true` under two verified boats with the port
link, and a `trips` reply that is not cut at 480 characters. Open question for
the owner: `booking_url` is returned as a raw URL, while the prompt allows
links only as placeholders, so the model can only point to the boat page.

## As built (TA-A6)

The Spanish pass. Every text the advisor sends without the model comes from
`catalog/advisor/strings.json` through `t(language, key, vars)`:

- **Moved into the catalog:** the consumer's warm-up, "still working" and
  apology texts (now in the contact's language; `WARM_UP_TEXT` and the others
  stay exported as the English strings), the AD-2 line (`ad2_line`, given to
  the model in the reply language by `get_strategy`), the few-boats phrase
  (`trips_few`, in `get_trips`' note), `escalate`'s `reply` (the flagged line,
  or the abuse line), the daily answer's day words and "rockfish and lingcod",
  the fish-ID articles ("a"/"an"/"un") and the "or" of the release warning, and
  TA-A2's planning lines. The daily answer's no-model fallback named a landing
  target by its key ("trips with salmon", "pacific-halibut" in English too);
  it now uses `target_*` names ("salmón", "halibut del Pacífico", "Pacific
  halibut"), with the key kept only for halibut, barracuda, bonito and dorado,
  which are the same word in both languages. The landing attribution
  (`landing_label`, "reportado por el muelle") follows the reply language in
  `get_port_report` and the planning brief, like the brief's other lines. Tool
  notes, descriptions, the rest of the briefs and log or error text stay
  English: they go to the model or the logs, not to a person.
- **Spanish cues (the TA-I3 gap).** `catalog/advisor/lookalikes.json` has
  `cues_es` for every species, the same cues in Latin American Spanish in the
  same order; the owner reviews them with the English ones. The high ID quotes
  the first Spanish cue ("Es un colorado. Cuerpo rojo con manchas grises u
  oscuras."); the medium ID picks the pair on the English cues (the jaw against
  the jaw) and quotes the Spanish cues at the same places ("busca mandíbula
  inferior lisa (canario) frente a escamas pequeñas y ásperas debajo de la
  mandíbula inferior (colorado)"). The provider's own cues are English, so a
  Spanish reply without a catalog cue still leaves the cue out. `get_species`
  returns the cues in the reply language.
- **Few-shots.** The Spanish planning example passes the species and ends with
  the NWS closer; `fish-id-rules-es` is new (the medium ID with Spanish cues and
  a stale rule).
- **Tests.** `tests/test_advisor_strings.mjs` scans `server/advisor/**/*.ts`
  (outside `strings.ts` and `prompts/`) for a string or template literal of four
  or more words at a send: a `text`, `caption` or `reply` value (either arm of a
  conditional there too), an argument of the text-action helpers, or a constant
  named `*_TEXT`/`*_LINE` or used at one of those places. Log events and error
  messages never sit at a send, so the allowlist is empty; a synthetic source
  proves the scan finds what it should and skips logs, errors, comments and
  regular expressions. It also checks that every `t()` key exists. Golden
  conversation 5 (`05-spanish-angler.json`) is a Spanish angler end to end: the
  welcome and the day's answer, a planning question with the advisory first,
  two fish IDs with Spanish cues, the share and credit, and AYUDA.

## As built (TA-A3)

Species data for fish ID and the species pages, checked 2026-10-04. Nothing in
these files states a rule: limits, sizes and seasons stay in the rules table
(`advisor_rules`).

- **Look-alikes complete.** `catalog/advisor/lookalikes.json` has an entry for
  every fish key in `catalog/species.json` (`halibut` and `salmon` through
  their synonyms `california-halibut` and `king-salmon`, as `species.ts`
  already resolved them) and every `species-extra.json` key, plus Dungeness
  and lobster: 2–3 cues, the same cues in Spanish, the keys it is confused
  with, and one `source`, the agency page the cues come from. New entries:
  rockfish (the group), quillback, yellowfin, dorado, sheephead, whitefish,
  kelp, barred and spotted sand bass, bonito, barracuda and lobster. No entry
  cites the generic `wildlife.ca.gov/Fishing/Ocean` index any more.
- **Cues corrected against CDFW's flyers.** Where the TA-V1 cues and CDFW's
  identification flyers disagreed, the flyer won: Pacific halibut no longer
  has "a gentle arch" in the lateral line (CDFW draws a high arch over the
  pectoral fin on both halibuts; they differ by the jaw, which reaches the back
  of the eye on the California halibut and only the middle of the lower eye on
  the Pacific, and the tail, crescent-shaped on the Pacific); canary is told by
  the thick grey band along the whole lateral line; yelloweye by the raspy
  ridge above the eye; bocaccio and chilipepper by the jaw; black and blue
  rockfish by the jaw and the anal fin; copper and gopher by the lateral-line
  band; kelp greenling by the males' blue and the females' red-brown spots.
  Cues that no cited page supports were dropped (yellowtail's "no finlets",
  cabezon's eye flap, the greenling's notched fin). The vermilion and canary
  jaw cues and the vermilion colour cue are unchanged, so the golden fish-ID
  conversations keep their text; the lingcod cue now follows NOAA ("huge head
  and mouth with large, sharp teeth") and golden conversation 4 says so.
- **Cue pairs.** `contrastingCues` (`answers/fishid.ts`) pairs the cues of two
  species that share the most feature words, so look-alikes are worded to
  share the feature that tells them apart (jaw against jaw, spine against
  spine, tail against tail). Barred and spotted sand bass both have a long
  third dorsal spine; only the barred sand bass carries that cue, so the pair
  between them is bars against spots.
- **Protected list.** CDFW's
  [Summary of Recreational Groundfish Fishing Regulations](https://wildlife.ca.gov/Fishing/Ocean/Regulations/Groundfish-Summary)
  (updated 2026-06-23) lists four rockfishes that may not be taken or
  possessed in California: bronzespotted, cowcod, quillback and yelloweye.
  Canary is still a sub-bag species there, as are copper and vermilion/sunset.
  So quillback joins `protected.json` (`must_release: true`) and becomes a
  `species-extra.json` key (parent `rockfish`, English synonyms in
  `species-synonyms.json`); canary stays `must_release: false`. Every entry
  cites that page with `checked_at: 2026-10-04`; the notes still say "check
  the rules table" and hold no number. Side effect: the rules importer now
  files the regulation files' quillback rows under `quillback` instead of
  `other` (`tests/test_advisor_rules.mjs` updated), so the fish-ID reply can
  quote that row. If the import already ran against the remote D1, re-run it
  and retire the old `other` row labelled "Quillback rockfish".
- **Species-page data.** New `catalog/advisor/species-pages.json`, one entry
  per key a `/species/<key>` page shows (catalog keys, then the
  `species-extra.json` keys that are not synonyms, 34 in all): `names` (en,
  es), `parent` (the catalog key it is filed under; itself for a catalog key,
  null for cabezon and kelp greenling), a one-paragraph `description` (en, es)
  built from its `sources`, and `season_note_source`
  (`{table: 'advisor_rules', species_key}`), which tells TA-W1 to take the
  season and rules card from the rules table, falling back to the parent's
  group row as `get_rules` does. The page's look-alike cues come from
  `lookalikes.json`.
- **Tests.** `tests/test_advisor_species_data.mjs`: every fish key and
  species-extra key has cues in both languages and `speciesCues` returns them;
  every look-alike key resolves and is not the species itself; every source is
  an https CDFW or NOAA Fisheries page; protected keys resolve, cite the CDFW
  summary and have cues; species-pages entries match the page keys, have both
  languages, a valid parent and the rules-table pointer; and no cue,
  description or note has a digit followed by `in`, `"`, `inch` or `pulg`, a
  percentage or "hotspot". `tests/test_advisor_vision.mjs` accepts the CDFW
  portal and document-library hosts and expects quillback in the protected
  list.

Sources (each URL was fetched on 2026-10-04 and names the species):

| Source | Used for |
| --- | --- |
| CDFW flyer [Yelloweye, Vermilion/Sunset and Canary Rockfish ID](https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=138378&inline) | vermilion, canary, yelloweye cues; rockfish description |
| CDFW flyer [Copper, Canary and Gopher Rockfish ID](https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=197164&inline) (Aug 2025) | copper, gopher |
| CDFW flyer [Quillback, Copper and Gopher Rockfish ID](https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=222200&inline) (Apr 2024) | quillback |
| CDFW [Nearshore Rockfish of California](https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=36305&inline) (Dec 2023) | black, blue, copper |
| CDFW [Shelf Rockfish of California](https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=36552&inline) (Aug 2025) | cowcod, bronzespotted, bocaccio, chilipepper |
| CDFW [Common Sport-Caught Flatfishes of Del Norte, Humboldt and Mendocino Counties](https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=151205&inline) | California and Pacific halibut |
| CDFW [California Ocean Fish Identification](https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=59206&inline) (2025 booklet pages) | cabezon roe, bronzespotted rarity |
| CDFG *California's Living Marine Resources*: [Cabezon](https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=34243&inline), [Black Rockfish](https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=34224&inline); *Status of the Fisheries*: [Kelp Greenling](https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=34409&inline) | cabezon, black, kelp greenling |
| CDFG [White Seabass Information](https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=36629&inline) | white seabass belly ridge |
| CDFW Marine Species Portal Enhanced Status Reports, "The Species": [kelp bass](https://marinespecies.wildlife.ca.gov/kelp-bass/the-species/), [barred sand bass](https://marinespecies.wildlife.ca.gov/barred-sand-bass/the-species/), [spotted sand bass](https://marinespecies.wildlife.ca.gov/spotted-sand-bass/the-species/), [sheephead](https://marinespecies.wildlife.ca.gov/california-sheephead/the-species/), [ocean whitefish](https://marinespecies.wildlife.ca.gov/ocean-whitefish/the-species/), [white seabass](https://marinespecies.wildlife.ca.gov/white-seabass/the-species/), [yellowtail](https://marinespecies.wildlife.ca.gov/yellowtail/the-species/), [Pacific bonito](https://marinespecies.wildlife.ca.gov/pacific-bonito/the-species/), [Pacific barracuda](https://marinespecies.wildlife.ca.gov/pacific-barracuda/the-species/), [California halibut](https://marinespecies.wildlife.ca.gov/california-halibut/the-species/), [spiny lobster](https://marinespecies.wildlife.ca.gov/california-spiny-lobster/the-species/) | those species' cues and descriptions |
| CDFW Marine Species Portal species-at-a-glance pages (`/<species>/false/`): vermilion, canary, yelloweye, cowcod, copper, gopher, quillback, black, blue, bocaccio, chilipepper, cabezon, kelp greenling, lingcod | range and habitat in the descriptions |
| CDFW [Dungeness Crab of California and Its Close Relatives](https://wildlife.ca.gov/Fishing/Ocean/Dungeness-Crab) | Dungeness |
| CDFW [Groundfish](https://wildlife.ca.gov/Conservation/Marine/Groundfish), [Pacific Halibut](https://wildlife.ca.gov/Conservation/Marine/Pacific-Halibut) | rockfish and Pacific halibut descriptions |
| NOAA Fisheries species pages: [lingcod](https://www.fisheries.noaa.gov/species/lingcod), [bocaccio](https://www.fisheries.noaa.gov/species/bocaccio), [Pacific halibut](https://www.fisheries.noaa.gov/species/pacific-halibut), [Chinook salmon](https://www.fisheries.noaa.gov/species/chinook-salmon), [albacore](https://www.fisheries.noaa.gov/species/pacific-albacore-tuna), [Pacific bluefin](https://www.fisheries.noaa.gov/species/pacific-bluefin-tuna), [yellowfin](https://www.fisheries.noaa.gov/species/pacific-yellowfin-tuna), [mahimahi](https://www.fisheries.noaa.gov/species/pacific-mahimahi) | those species' cues and descriptions |
| NOAA Fisheries [Rockfish Identification Manual](https://www.fisheries.noaa.gov/resource/document/rockfish-identification-manual) | the rockfish group cues (head spines, three anal-fin spines) |

For the owner to check:

- **The cues and descriptions**, as a fishing-knowledge read (10 § TA-A3).
- **Spanish names** in `species-pages.json`. Those already in
  `species-synonyms.json` or `strings.json` were reused (colorado, canario,
  cobrizo, ojo amarillo, lenguado, jurel, corvina blanca, cabrillas, vieja,
  pierna). These are proposals: rocote vaca (cowcod), rocote de manchas bronce,
  rocote chile, rocote negro, rocote azul, rocote tuza, barracuda del
  Pacífico, langosta espinosa de California. Quillback and kelp greenling keep
  their English names ("rocote quillback", "kelp greenling"): no
  established Spanish name was found.
- **Portal pages.** `marinespecies.wildlife.ca.gov` serves an incomplete TLS
  chain, so the build sandbox could not fetch it directly; its pages were read
  through a text-extraction proxy (each returned the species' own heading and
  text). CDFW's own groundfish summary links to the same portal pages. Worth
  one click each in a browser.
- **Rockfish group cues** come from NOAA's rockfish field guide, written for
  Alaska; the two traits used (head spines, three anal-fin spines) hold for the
  whole family, but a California page would be a better citation if CDFW
  publishes one.
- **Rules table rows.** The CDFW summary sets canary, copper and
  vermilion/sunset sub-bag limits and the no-retention list; those numbers
  live in the rules import, not here. Re-run `scripts/advisor/import-rules.mjs`
  after this merges if it has been applied (see the quillback note above).
