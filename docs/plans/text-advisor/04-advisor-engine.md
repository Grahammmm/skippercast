# 04. The advisor engine

`server/advisor/engine.ts` exports one function:

```ts
export async function runTurn(input: {env: Env; contact: Contact; message: StoredInbound; now: number; deps: EngineDeps}): Promise<EngineResult>
```

`EngineDeps` carries injectable `fetcher`, `vision`, `clock` and `random` so
every test runs offline and deterministic, the same way `lookupBoat` takes a
`fetcher`. `EngineResult` is `{actions: Action[]; intent: string; usage: LlmUsage; model: string | null}`.

The consumer applies the actions (01 § request flow). The engine never
touches D1 for writes itself except through the tool executors, which return
actions rather than writing, so a crash before the apply step leaves nothing
half-done.

## Stage 0: guards (no model call)

In order; the first that applies ends the turn.

0. `ADVISOR_REPLIES_ENABLED=false` → store, mark the inbound `held`, no
   model call, no reply (the soft kill switch, 11).
1. `contact.status === 'blocked'` → drop silently.
2. Daily cap (OP-3): `messages_today >= ADVISOR_DAILY_MESSAGES_PER_CONTACT`
   → one reply per day: "You've reached today's message limit. Ask again
   tomorrow, or see skippercast.com/<port>. Reply STOP to end all texts." Record `intent = 'capped'`.
3. Global LLM cap reached → "I'm swamped right now. Try again in a bit, or
   see skippercast.com. Reply STOP to end all texts." (`intent = 'global_cap'`). Checked with the same
   `request_limits` UPSERT…RETURNING idiom as `routes/boat.ts`.
4. Group chat → "I only work in one-to-one chats. Text me directly." once
   per group per day.

## Stage 1: commands and language (no model call)

Exact-match commands after trimming and lower-casing, in any language listed:

| Input | Action |
| --- | --- |
| `stop`, `stopall`, `unsubscribe`, `cancel`, `end`, `quit`, `alto`, `parar` | set `stopped`; reply "SkipperCast: you're unsubscribed and won't get more texts. Reply START to resubscribe. In an emergency, call 911." (es: "SkipperCast: te diste de baja…") |
| `start`, `unstop`, `yes` (when stopped), `empezar` | set `active`; reply the welcome, or the terms ask (§ Terms) |
| `help`, `ayuda`, `?` | the help text (what you can ask, message frequency and rates, STOP, "forget me", link) |
| `forget me`, `delete my data`, `olvídame`, `borra mis datos` | ask "Reply DELETE within 24 hours to erase everything SkipperCast has about this number. This can't be undone." then on `delete` run the 02 § forget-me procedure. When stopped: run it at once and send nothing (02) |
| `send me my data`, `export`, `mis datos` | export action |

Language: `detectLanguage(text)` is a stopword-ratio heuristic over `en`/`es`
(≥ 3 Spanish function words and more Spanish than English → `es`). A single
message switches the reply language; the contact's stored `language` changes
after two consecutive messages in the other language (FC-6). Media-only
messages inherit the stored language.

## Stage 2: deterministic flows (no model call, or a vision call only)

Some states are a state machine, not a conversation, and must not depend on
the model doing the right thing:

- **Pending confirmation** (`advisor_reports.status = 'pending_confirm'` for
  this contact's boat, created in the last 24 h): `y`, `yes`, `ok`, `sí`,
  `publish` → publish; `n`, `no`, `cancel` → withdraw; a message that parses
  as a correction (05 § corrections) → apply and re-confirm; anything else
  falls through to the model with the pending report in context.
- **Registration in progress** (`contact.role='skipper'` and the boat row
  lacks a required field): the intake flow asks the next missing field
  (05 § registration) and parses the answer; "skip" is allowed for optional
  fields.
- **Consent prompt outstanding** (boat has no `consent_photos_at` and a photo
  just arrived): the consent question is asked once per 7 days; `yes` records
  it with the message id.
- **Media-only message from a skipper or crew contact** → intake: vision
  reads it (07); a count board becomes a report draft, a catch/action photo
  becomes a social draft (05). No chat model call unless the vision result is
  ambiguous (`kind='unknown'`), in which case the model asks what it is.
- **Media-only message from an angler** → fish ID flow (06) when the image
  classifies as `fish`; otherwise "Nice shot. Want me to ID a fish, or can we
  share this with credit?" (AC-1).
- **Upload-link request** (`send me a link`, `link`, or an SMS skipper's
  photo under 200 KB) → mint the upload token (03) and reply with it.

Each flow records its own `intent` (`report.count_board`, `report.text`,
`consent.yes`, `skipper.register.<field>`, `fishid`, …).

## Stage 3: the model turn

Everything else goes to Claude (`ADVISOR_MODEL`) with tools. Request shape
(raw `fetch` to the Messages API, `anthropic-version: 2023-06-01`, same
headers and `pause_turn` handling as `lookupBoat`):

- `system`: `prompts/system.ts` (below) + the **contact brief** (role, boat,
  language, home port, targets, display name, whether a report is pending,
  whether they are a new contact) + the **situation brief** (today's date and
  weekday in America/Los_Angeles, the region, where today's port answer
  comes from, relay channel capabilities).
- `messages`: the last 12 turns or 48 hours of this contact's conversation,
  whichever is smaller, as alternating user/assistant text; images are not
  replayed (vision results are summarized as text in the user turn: "[photo:
  classified as count board, 22 anglers…]").
- `tools`: the set below, filtered by role (anglers never see skipper tools;
  nobody sees admin tools).
- `max_tokens: 2000`. The default model thinks first when a question needs it, and
  that counts toward the limit; a full reply is about 200 tokens. A response
  stopped at the limit is never sent, because half an answer can lose its
  warning: the person gets "Let me check on that and get back to you" and a
  `conversation` review opens with reason `cut_off` (AGE-6621), also when the
  model had asked for a review itself. If it was sending the person to 911, or
  said help was called, they get the fixed emergency text, never its first aid.
  The same for every other way the API stops before the end (`refusal`, a full
  context window).
- The reply is the text of a finished last step. When the model sends the person
  to 911 or the Coast Guard in a step before it, in the first sentence of the
  reply or in a part that the length limit takes off, the fixed emergency text
  goes out on its own before the reply, also when the API then fails (AGE-6621;
  key `danger`, see "Someone in trouble").
- No `temperature`: Claude Sonnet 5 returns a 400 for it.
- Loop: at most 4 tool rounds, 30 s total; a fifth `tool_use` is not
  executed: the last text is the reply or, if none, "Let me check on that and
  get back to you" plus a `review.conversation` action with reason `tool_loop`.

The reply is the final assistant text, post-processed: strip markdown, cap
at 3 SMS segments unless the intent is a list, append at most one link (the
model emits links as `{{link:port:morro-bay}}` placeholders that
`links.ts` resolves to real URLs, so it cannot invent URLs), and run the
**rules guard**: a regex sweep for numbers next to `inch`, `"`, `limit`,
`bag`, `season`, `closed`, `open` in a reply where no `get_rules` tool was
called → replace the sentence with "Check the current CDFW rules for that:
{{link:rules}}" and open a `review.conversation` with reason
`rules_without_tool`. This guard is a hard backstop for principle 4; the
prompt is the first line of defence and the tests cover both.

### Tools (`server/advisor/tools/*.ts`)

Each file exports `{name, description, input_schema, run(input, ctx) => Promise<{result: unknown; actions?: Action[]}>}`.
`ctx` has the env, contact, message, deps and a read-only D1 handle. Results
are compact JSON; descriptions tell the model when to use the tool and what
it may not do without it.

| Tool | Who | Reads / proposes |
| --- | --- | --- |
| `update_profile` | all | `{display_name?, home_port?, targets?, language?}` → `contact.update` action. The model is told to ask for home port and targets *once*, naturally, on the first substantive question (FC-2). |
| `get_port_report` | all | `{port}` → daily answer text (FR-1), latest 5 skipper reports (date, boat, counts, verified), landing-report confidence from the daily feed (`landing-reports`, labelled as such), freshness. Never a catch probability (FR-4). |
| `get_conditions` | all | `{port, date}` → wind, gust, seas, period, swell direction for the trip window from the regional forecast feed (`readFeed` of `forecast`/`intelligence` as `server/trips.ts` does), plus the small-craft/gale status from the NWS alerts of that minute (`data/alerts.ts`, AD-4). |
| `get_best_bets` | all, only with `ADVISOR_BEST_BETS` | `{port?, date?}` → fishing friend: the top 3 reef ground x day x 3-hour block calls by boat (`server/advisor/score/best-bets.ts` over the same feeds, H from `catalog/advisor/best-bet-grounds.json`), with reasons, `confidence_words`, closed days; no call on a stale forecast or an incomplete alert check. Never a percentage or coordinate. |
| `get_rules` | all | `{species_key, region}` → active `advisor_rules` rows with source and reviewed date; rows in `review` state come back flagged `stale: true` and the model must say "double-check" (ID-2, OP-6). |
| `get_species` | all | `{species_key}` → `catalog/species.json` claims (habitat, depth, season notes, look-alikes from `catalog/advisor/lookalikes.json`). |
| `get_strategy` | all | `{species_key, region}` → `primary-strategies.json` / `search-methods.json` summary: rig, bait or lure, line, weight, depth band, general areas and named public grounds from `charter-grounds.json`. Never a coordinate (AD-1, AD-2). |
| `get_trips` | all | `{port}` → verified boats with trip types, landing, booking link, boat page link (AD-3). |
| `identify_fish` | all | `{media_id}` → vision fish ID result (07): species candidates with confidence, cues, and a `needs_better_photo` flag (ID-1, ID-3). |
| `read_count_board` | skipper, crew | `{media_id}` → structured counts (07) → `report.draft` action (05). |
| `propose_report` | skipper, crew | `{report_date?, anglers?, trip_type?, counts:[…], notes?}` from plain text (SC-2) → `report.draft` action. |
| `edit_report` | skipper, crew | `{report_id, patch}` (SC-4) → `report.edit` action. |
| `propose_post` | skipper, crew | `{media_id, hint?}` (SC-3) → `post.draft` action (09 § drafts). |
| `register_boat` | all (makes them a skipper) | `{name, landing?, port, instagram?, booking_url?}` (SK-1) → `boat.create` action and the consent question (SK-2). |
| `add_crew` / `remove_crew` | skipper | `{phone}` (SK-3) → `crew.add` sends the invite text to the crew number through the channel; crew is linked when they reply. The phone goes straight to hashing; the model never sees it echoed back. |
| `share_angler_photo` | angler | `{media_id, consent: boolean}` (AC-1) → review item `angler_photo` when consent is yes. |
| `send_upload_link` | all | → `{url}` (03). |
| `send_contact_card` | all | → `card.send` action (FC-3). |
| `offer_text_link` | web only | asks for the phone, `{phone}` → the 6-digit code flow (03 § web). |
| `stop_texts` | all but web-only | → `set_status` stopped: an opt-out in words the pre-router does not know. The turn ends at this call and sends the STOP confirmation. |
| `escalate` | all | `{reason}` → `review.conversation`; reply "I've flagged this for the team." |

Admin actions (verify a skipper, approve a post, change a rule, publish)
have no tool. The engine proposes; `routes/admin.ts` decides.

### Intent recording

`intent` is the pre-router's label when a Stage 1–2 path answered, otherwise
the first tool called (`report.*`, `fishid`, `rules`, `conditions`,
`strategy`, `trips`, `profile`), or `chat` when no tool was used, or
`refused` when the model used the refusal template. The funnel dashboard
groups on it (OP-5).

## The system prompt (`prompts/system.ts`)

Written in full in the task that builds the engine (TA-E1) and reviewed by
the owner in that PR; the required content is:

- **Identity and voice.** "You are SkipperCast, a professional fishing
  advisor for the California Central Coast, texting from the dock. Friendly,
  direct, short. You sound like an experienced captain who respects people's
  time." Never claims to be human; if asked, says it is SkipperCast's
  automated advisor with a team behind it.
- **Format.** Plain text, no markdown, no emoji unless the person uses them,
  under 480 characters unless listing trips or boats, one question at a time,
  one link at most, placeholders only for links.
- **Rules of evidence.** Reports are dated and attributed; say how fresh
  (FR-4). Never state odds or a bite score. Never give a skipper's spot;
  general areas and depths only. Regulations only from `get_rules`; if the
  tool returns nothing or `stale`, say to check CDFW and give the rules link.
  Safety: if `get_conditions` shows an advisory, lead with it (AD-4).
- **Honesty.** "Not sure" beats a guess (ID-3). Confidence words map to the
  tool's numbers (`high ≥ 0.85`, `medium ≥ 0.6`, else ask for another angle).
- **Scope** (OP-4). Fishing, boats, the coast, SkipperCast. Off-topic or
  unsafe requests: one line, "I only do fishing. Ask me what's biting, send a
  fish photo, or ask how to rig for something." Harassment or threats:
  "I'm going to stop here." and `escalate`.
- **Language.** Reply in `{{language}}`. Spanish replies use the same
  register (tú), fishing terms as local crews use them.
- **Skippers.** Treat them as customers: thank them, confirm what you'll do
  with the content, and tell them where it will show (their boat page, the
  SkipperCast feed with their boat tagged).
- **Onboarding.** For a new contact, answer first, then ask the one question
  that improves future answers (home port, then targets). Never ask both at
  once. Never ask again once stored.
- **Funnel.** When the text can't hold the answer (maps, charts, all boats),
  link to the matching page (WH-1). When a web visitor asks for something
  worth keeping, offer to text it (WH-2).

Few-shot examples (`prompts/examples.ts`): six short exchanges covering a
first contact, a "what's biting", a trip-planning question with an advisory,
a fish ID with rules, a rig question, and a refusal. Spanish versions of the
first three.

## Spend and caps

- Per contact per day: `ADVISOR_DAILY_LLM_PER_CONTACT` model calls (a turn
  with 3 tool rounds counts once) and `ADVISOR_DAILY_MESSAGES_PER_CONTACT`
  inbound messages.
- Global per day: `ADVISOR_GLOBAL_DAILY_LLM`; vision separately
  (`ADVISOR_GLOBAL_DAILY_VISION`, Claude provider only).
- As built (hardening, threat model § 9.3): the web chat has its own budget,
  because a new cookie is a new contact and its caps start over. A turn that
  arrives on the web channel also counts, per client address (hashed;
  `ConsumerDeps.ipHash` from the web route, `EngineInput.ipHash`), against the
  daily message cap (`advisor-msg-ip:<hash>`) and
  `ADVISOR_DAILY_LLM_PER_IP` (default 30, `advisor-llm-ip:<hash>`), each with
  one "limit" line; then against `ADVISOR_GLOBAL_DAILY_LLM_WEB` (default 400,
  `global:advisor-llm-web`), which answers the "swamped" line; and then against
  the global cap like any turn. Web turns count against both, so the text and
  Instagram channels always keep `ADVISOR_GLOBAL_DAILY_LLM` minus the web
  share. Vision calls from web photos stay under the shared
  `ADVISOR_GLOBAL_DAILY_VISION` (bounded by the per-address model cap).
- Prompt caching: the system prompt and tool definitions are marked
  `cache_control: {type: 'ephemeral'}` so repeated turns pay the cached rate.
- Daily answers (FR-1) are generated once per port per day by cron and
  served from `advisor_daily_answers`; a "what's biting" needs no model call
  when the cached answer exists and the question has no qualifier (the
  pre-router matches `what's biting|how's the fishing|qué está picando` +
  optional port name; TA-A1 adds `cómo está la pesca`, 06 § As built (TA-A1)).
- Every model call writes an `llm` analytics point (`feature =
  'advisor:' + intent`, `outcome`, model, tokens, turns) and one
  `console.log` line, like `recordLookupUsage`.

## Tests (`tests/test_advisor_engine.mjs`, `test_advisor_tools.mjs`, `test_advisor_prompts.mjs`)

- Guards and commands: table-driven, no fetcher.
- Deterministic flows: a pending report + `y`, + a correction, + nonsense.
- Model turns: a fake fetcher replays recorded responses from
  `tests/fixtures/advisor/engine/<case>.json` (request → response pairs,
  including a tool-use round). Cases: the six few-shots plus `rules_without_tool`
  (guard fires), `tool_loop` (a fifth tool_use → escalate), `pause_turn`, HTTP 529.
- Prompt tests: the system prompt contains each required phrase above; no
  fixture contains a non-fictional phone number (the 02 § privacy regex),
  enforced by `test_advisor_privacy.mjs`.
- An opt-in live eval `scripts/advisor/eval.mjs` (needs `ANTHROPIC_API_KEY`,
  never in CI) runs the fixture prompts against the real model and prints a
  diff for a human to judge before changing prompts.

## As built (TA-E1)

`server/advisor/engine.ts` exports `runTurn` and `engineHandler` (the
consumer's `Handler`, wired in `server/index.ts`, `inbound.ts`'s inline runner
and the web chat route). Where the code differs from the text above:

- **Signature.** `runTurn({env, contact, message, now, deps, signal})`:
  `contact` and `message` are the D1 rows (`AdvisorContactRow`,
  `AdvisorMessageRow`), and `signal` is the consumer's 45 s hard stop. The
  consumer passes `deps.engine` (`EngineDeps`: `fetcher`, `clock`, `random`,
  `sleep`; `vision` is reserved for TA-I2/I3).
- **Writes.** The engine writes only counters before replying: the
  `request_limits` caps and `advisor_contacts.messages_today/messages_day`
  (recomputed from today's inbound rows, so a retried message counts once).
  Everything else is an action.
- **Stage order.** Soft switch, blocked, stopped (only START and forget me get through),
  then the commands, then the daily message cap, then Stage 2, then the LLM
  caps and the model. STOP, START, HELP, forget me and the data export work
  past the daily cap (carriers require STOP and HELP to work). The per-contact
  LLM cap (`ADVISOR_DAILY_LLM_PER_CONTACT`) and the global cap are counted
  just before the model call, with the `request_limits` UPSERT…RETURNING idiom
  (keys `advisor-llm:<contact>:<day>` and `global:advisor-llm:<day>`, UTC
  day). Each capped reply goes out once a day; the global one ("swamped")
  every time.
- **Someone in trouble** (AGE-6621). After the commands and before the daily
  message cap, on texts, DMs and the web chat, never on a public comment:
  - A message that may mean danger (`safety.ts` `mayBeDanger`, a broad word
    check) gets the 911 text at once: the consumer asks `alarmFor` and sends it
    before it fetches a photo or starts the turn. Then the turn goes on as usual,
    so a wrong guess costs one text and not the answer.
  - It is always a text of its own, never part of an answer, and it is out before
    any answer (`consumer.ts` `sayDanger`). So its row (key `danger`)
    decides who sends it, also when two deliveries of one message run at the same
    time: a retry never repeats it, and while another delivery is still sending
    it, the answer waits (50 s at most). Refused: tried again, three times before
    the answer. May have arrived (a 5xx, or its sender died): once more under the
    next key (`danger-again`, `danger-last`), since twice is better than never.
    Still not out: no answer goes and the queue tries the message again. The
    person gets "Still working" in that same try, as after a failed model call.
    That text and the apology wait for one more round of tries of the 911 text;
    refused again, they go without it, since both name 911. Each claims the 911
    text's row first, so no cron tick or other delivery sends that meanwhile.
    Once the apology is out the row is `dropped`. After "Still working", or when
    the apology is refused or may not have arrived, the 911 text is tried again.
    While the relay is down the answer and the apology wait behind it, and
    "Still working" is not sent. An answer that says the same text, as the prompt
    asks, is sent without it. The web chat shows it with the answer, when the
    turn ends.
  - The clear cases (`protectiveAction`: a call for help, a person carried out by
    a rip current, a storm over a small boat) end the turn with fixed text (NWS
    steps, or 911 and VHF channel 16), intent `safety` and no model call.
  - The word check misses many ways to say it. The system prompt therefore puts
    danger before every other rule, and the replies sent when there is no answer
    (limit, busy, tool loop, apology) say to call 911.
  - Both stop ten messages past the daily cap, counted at the message itself:
    on the day it was sent, without the texts that came after it. A new texter
    gets the welcome after it. A stopped contact still gets nothing.
- **Group chats** never reach the engine: the adapters drop them (03 §
  BlueBubbles "As built"), so stage 0 step 4 has no code.
- **No API key.** Without `ANTHROPIC_API_KEY` the model turn answers the
  warm-up text (intent `unconfigured`), as the stub did.
- **Commands.** `server/advisor/intents.ts` `COMMANDS`: the 04 table, plus
  `olvidame` (no accent), `borrar` (the Spanish DELETE the Spanish prompt asks
  for) and the upload-link words (`send me a link`, `link`, `mándame un
  enlace`, `enlace`). `yes` is START only for a stopped contact. DELETE runs
  forget only when the contact's previous inbound message (within 24 h) was
  answered with the forget prompt (`intent = 'forget.ask'`). `optout`, `opt out`
  and `opt-out` also stop, as does `revoke` (05 § Consent), and `info` is HELP (AGE-6621). So does a stop word with a "please",
  said twice, or "Stop?" (`STOP_WORD`). `BAJA` alone does not: it is a place. An opt-out in other words stops too, in
  either language, and one clear request anywhere in the message is enough (`opt-out.ts`: "darme de baja", "I sold the boat and I
  dont want any more texts"), unless it is refused ("don't stop texting me"), somebody
  else's, about part of the texts ("stop texting me at night"), or the person may be in trouble ("Stop! We are taking on
  water": a stopped person gets no answer; `danger.ts`). Those, and what the patterns miss, reach the model, which calls `stop_texts`.
  With no key, over a cap or while blocked, only the patterns read a text, so every reply that is not an answer (a limit,
  busy, "let me check", not understood, warming up, the apology) ends with "Reply STOP to end all texts." on every channel but the web (`noAnswer`). A registration answer about our texts goes to
  the model too, not into the boat's name. On Twilio SMS the
  engine skips its own STOP confirmation for the words Twilio answers itself
  (03 § Twilio "As built"). STOP is decided before the engine reads anything
  from the database, so nothing can hold it up (02 § STOP). HELP is the
  runbook's wording, word for word.
- **Language.** `detectLanguage` returns `null` when it cannot tell (short or
  mixed text); `null` keeps the stored language. A message in a `¿`/`¡`/`ñ`
  with one Spanish word and no English one also counts as Spanish. A Spanish
  command (`alto`, `ayuda`, …) is answered in Spanish.
- **Terms** (AGE-6621, the owner's decision of 2026-12-22). Nobody who texts us gets an answer, a model call or a photo
  fetched before they reply YES to "18 or older, and agree to our terms". The ask (`terms_ask`) takes the place of the first
  welcome and goes out once per person. A later text that is not a yes gets `terms_remind`, once an hour (key
  `terms.<hour>`, one id per person) and once more within an hour if it sounds like a yes, and a "no" gets nothing; one stored before the ask went out gets nothing more. A YES counts only
  if the ask was out before it. `terms.ts` is strict: a yes and nothing but words that confirm it ("Yes, I'm over 18").
  Anything more, a question too ("YES. What time is low tide?"), is asked again, because a missed yes costs one text and a wrong one is no agreement. "ok" is none.
  Someone who says they are under 18 (`saysUnder18`) gets `terms_minor`, as often as the reminder. It is saved on the
  contact when the text arrives (`terms_minor_at`), so every later turn erases what they sent (body and media links null), also one
  that ends with safety advice or the daily limit. No later YES from that number counts until FORGET ME. Without "I'm", a number is an age only
  as the whole text ("17"): "My son, 12, wants to go" and "What's the limit, 10?" come from adults.
  A YES with a photo goes back to the queue too and is answered in its next turn. Opt-outs in other words are read as they are later
  (`opt-out.ts`); one it misses gets the reminder, which names STOP. STOP, START, HELP, FORGET ME, the data export, the safety advice and the 911 text work without
  it. Before the YES no model reads a call for help that the word list misses, so both texts name 911.
  What they sent waits with intent `terms.wait`; an "ok" or "no" to the ask does not. The YES saves its time and message id on the contact and puts the texts of
  the last 24 hours back in the queue; each gets a normal turn, photos included. With none waiting, `terms_agreed` says they
  can ask. The web chat and Instagram do not ask here.
- **Welcome.** The first reply to someone new who texts us starts with the welcome (the ask above, until they agree). Its outbound row has one id per
  person (02 § advisor_messages), so of several turns at once only one sends it and the others wait for it. A failed one
  goes out with the next answer, and so does one that is still held once the relay is back. While it is held or on its way,
  the answers behind it are held too (`welcome-first`), and the cron sends it before them. Held again after a refusal, it keeps
  its place before the answers that were held since, and it does not expire (01 § idempotency) while the person has a message
  from the last 6 hours. Someone we answered before the row existed, or texted first (an invitation), is not new.
  STOP, FORGET ME, the limit text and the warm-up text are answered without it, so it comes with the answer after them. The text is ("… Msg frequency varies. Msg & data rates may apply. Reply HELP
  for help, STOP to opt out.") and the contact card (a file on iMessage, the
  `/contact.vcf` link on SMS), once. Web visitors get neither.
- **Stage 2.** Built here: the text admin fallback (08), the web phone-link
  code (03 § web), the upload link, and media-only messages, which get a short
  acknowledgement until TA-I2/I3. `STAGE_TWO_FLOWS: Flow[]` is the extension
  point TA-I1 (registration, consent) and TA-I2 (pending confirmation,
  corrections, count text) push into; registered flows run after the built-in
  ones and before the model.
- **Stage 3.** The system is two blocks: the prompt with few-shots (one per
  reply language, `cache_control: ephemeral`) and the contact + situation
  brief (uncached). The last tool definition carries `cache_control`, so the
  tool list is cached with the prompt. History is the last 12 rows or 48 h,
  whichever is fewer; failed outbound rows are skipped; consecutive same-role
  rows are joined so the turns alternate; photos are `[photo]` notes. 429 and
  529 are retried once after 2 s; any other HTTP error throws, so the consumer
  retries the message. `pause_turn` is continued up to 3 times and its text is
  joined to the continuation. The 30 s budget ends the loop like a fifth
  `tool_use`: the last text, or "Let me check on that and get back to you. In danger? Call 911."
  with a `conversation` review (reason `tool_loop`, or `model_timeout` for the
  budget).
- **Post-processing order.** Strip markdown → rules guard (only when no
  `get_rules` call returned data; an `unavailable` stub does not count) →
  links (the first valid placeholder becomes a URL, the rest are dropped with
  their "see"/":" lead-in) → the 480-character cap (sentence boundaries, the
  link kept at the end) unless the intent is `trips`. The guard removes every
  rule-like sentence and puts the CDFW line in place of the first.
- **Intent.** `refused` when the reply starts with the refusal or the abuse
  line (en or es); otherwise the first tool's intent, else `chat`. Stage 0–2
  intents: `held`, `blocked`, `stopped`, `capped`, `global_cap`, `stop`,
  `start`, `help`, `forget.ask`, `forget`, `export`, `upload_link`, `media`,
  `empty`, `unconfigured`, `admin.*`, `link.*`.
- **Tools.** Every tool in the table exists in `server/advisor/tools/`, with
  its final name, roles and `input_schema`; the shared types are in
  `tools/tool.ts` (so tool files never import the registry). Built here:
  `update_profile`, `escalate` (reasons `refused`, `abuse`,
  `prompt_injection`, `low_confidence`, `complaint`, `needs_human`),
  `send_upload_link`, `send_contact_card`, `offer_text_link`. The data tools
  (TA-E2, `identify_fish` TA-I3) and skipper tools (TA-I1/I2/I3) are stubs
  answering `{unavailable: true, reason: 'not built yet'}`. Crew see the
  report tools but not `add_crew`/`remove_crew`; `share_angler_photo` is for
  anglers only; `admin-test` contacts see the angler set.
- **New actions** (`types.ts`), applied by the consumer: `set_status`
  (`applyStop`/`applyStart`), `forget` (the confirmation text, then
  `forgetContact`), `export` (`exportContact` → R2
  `advisor/exports/<contact_id>/<local date>.json` → a text with
  `GET /api/advisor/export/<token>`, token
  `base64url(contact_id|key|expiry|HMAC(upload subkey))`, 24 h, in
  `server/advisor/exports.ts`), `send_file` (inline bytes or an R2 key;
  BlueBubbles attaches it through the new `OutboundMessage.files`, every other
  channel gets the caption and the fallback link), `link_start`, `link_merge`
  and `admin_review`.
- **Web phone link.** `offer_text_link` checks the number (`e164`), 3 codes per
  web visitor per day (`request_limits`), and returns a `link_start` action
  with the phone hash, the encrypted number, `sha256(code)` and the expiry
  (10 minutes). The consumer creates (or finds) the phone contact, stores
  `{code_hash, expires_at, phone_contact_hash, phone_contact_id}` in
  `job_state` `advisor.link.<web contact id>`, and texts the code through the
  phone contact's own channel (the outbound row stores the text with the code
  masked). Six digits from that web visitor then run the check (5 guesses a
  day); a match merges: messages, media and reviews move to the phone contact,
  the web session moves to it (so the chat keeps working, and the web route
  reports `linked: true`), the web contact and the `job_state` row are
  deleted.
- **Text admin.** `ok|no <6 hex>` from the contact whose id is
  `ADVISOR_ADMIN_CONTACT_ID` and whose role is `admin-test`, sent by text
  (inbound channel `sms` or `imessage`; from a web chat linked to that phone
  it is an ordinary message), for exactly one
  open `skipper` or `media` review. `skipper`/`new_skipper` sets
  `advisor_boats.status` `verified` (with `verified_at`) or `rejected`; other
  skipper reasons only decide the review. `media` sets `publish_state`
  `approved`/`rejected`. `notifyAdmin(env, review)` texts that contact for each
  newly opened `skipper` or `media` review, through its own channel.
- **Strings.** Every engine text is in `catalog/advisor/strings.json` (en and
  es), read through `server/advisor/strings.ts` `t(language, key, vars)`.
- **Eval.** `scripts/advisor/eval.mjs` runs the fixture messages against the
  live model (needs `ANTHROPIC_API_KEY`; never in CI) and prints recorded vs
  live replies with the format checks.

## As built (TA-E2)

- The data tools replace their stubs (06 § As built (TA-E2)); `identify_fish`
  and the skipper tools are still stubs. `EngineDeps.feeds` (the feed reader)
  is new, for offline tests.
- Prompt: RULES OF EVIDENCE now tells the model to end a reply with "General
  areas only; I don't share anyone's numbers." when `get_strategy` returns
  `first_time: true`, to leave out any field a tool left empty, and to say
  "the boats I work with so far" when `get_trips` returns `few: true`; the
  three are in `REQUIRED_PHRASES`. The owner should read the two new lines.
- The recorded `whats-biting` and `trip-planning-advisory` fixtures now run
  the real tools on `tests/fixtures/feeds/` (the alert moved to the test day):
  the first cites the landing's report with its Low label; the second starts
  with "SMALL CRAFT ADVISORY" and has no percentage.


## As built (TA-I1)

- `STAGE_TWO_FLOWS` starts with the skipper flow (`intake/skippers.ts`;
  05 § As built (TA-I1)). Registration in progress is tracked in `job_state`
  `advisor.flow.<contact_id>`, not by a boat row missing a field (Stage 2's
  second bullet above): the boat is created only when registration completes.
- `FlowContext.carry` is new: actions a flow needs whatever answers the turn
  (deleting a stale flow, the one-time consent decline line, a consent re-ask
  after a photo). They go after the language update on the model path and
  after the acknowledgement of a media-only message.
- When a tool already texted (register_boat's next question) and the model
  adds no text, no "not understood" filler is sent.
- New actions: `boat_create` (05's `boat.create`), `flow_set`, `consent`,
  `post_revoke` (logs until TA-S1), `crew_add`, `crew_remove`; the contact
  brief lists the boat, ownership or crew, status and consent.

## As built (TA-I3)

- `STAGE_TWO_FLOWS` ends with the angler flow (`intake/anglers.ts`; 06 § As
  built (TA-I3)): the media-only angler path (classify, then the fish ID or
  "Nice shot…") and the AC-1 pre-router (YES within 24 h of the offer, the
  credit reply, `id` after "Nice shot"). No model call on these paths; the
  intents are `fishid.high|medium|ask|unavailable`, `media.nice_shot`,
  `photo.share`, `photo.credit`.
- A photo with a caption goes to the model with its `media_id` for every role
  (TA-I2 did this for skippers and crew only), so `identify_fish` and
  `share_angler_photo` can read it.
- An `identify_fish` result with a current (not stale) rules row counts as a
  usable rules call for the rules guard.
- `capReply` and `REPLY_MAX` moved to `server/advisor/reply.ts` (re-exported
  by `engine.ts`) so the fish-ID answer is capped the same way.
- New actions: `share_state` (the offer in `job_state`) and `angler_share`.

## As built (TA-A1)

- `STAGE_TWO_FLOWS` ends with the daily pre-router (`answers/reports.ts`
  `dailyFlow`; 06 § As built (TA-A1)): the plain "what's biting" forms, with
  an optional port of an active region, are answered from
  `advisor_daily_answers` with no chat model call (one shared generation call
  when today's answer is missing or stale), then the home-port question once.
  Intents `reports.daily.cache|model|composed`.
- The situation brief's "today's port answer" line points to
  `get_port_report`. It carried the stored answer until December 30, 2026; the
  marine alerts in that text can be hours old (AGE-6621).
- `get_port_report` returns `daily` (`{text, source, note}`), never starting a
  second model call inside a turn.
- `rulesGuard`, `statesRuleNumber` and `stripMarkdown` live in `reply.ts`.
  Opening hours of a ramp, gate, park, pier or office pass the guard; any
  other number next to "open" or "closed" is still replaced (AGE-6621).
- The `whats-biting` engine fixture now asks a nuanced question ("any
  lingcod?"), since the plain one never reaches the model; the stage 3 caps
  test does the same.


## As built (TA-A2)

- `get_conditions` takes `species` and returns the planning brief (06 § As
  built (TA-A2)); it always returns `advisory_line` in the reply language when
  there is an advisory.
- **Advisory backstop** (AD-4), after the rules guard and before links: when a
  turn's first `get_conditions` result had `lead_with_advisory` and the reply's
  first sentence does not name one of its events in capitals ("SMALL CRAFT
  ADVISORY"; a Spanish "Hay SMALL CRAFT ADVISORY…" passes), the engine puts
  `advisory_line` in front and logs `advisor_advisory_backstop`. Deterministic,
  like the rules guard; no review is opened. The 480-character cap keeps
  sentences from the start, so the advisory survives it.
- `TOOL_RESULT_MAX` (4000) lives in `tools/tool.ts`; the engine and the
  planning brief share it. A tool can set its own `resultMax` (`get_rules` does).
- New engine fixtures `trip-planning-brief` (the reply leads; no backstop) and
  `trip-planning-backstop` (the reply does not lead; the line is put first and
  logged); the model-turn runner checks `expect.log` / `expect.log_not`.

## As built (TA-A6)

- Every user-facing text outside the model's reply is a `strings.json` key in
  English and Spanish, the consumer's included; a static scan in
  `tests/test_advisor_strings.mjs` fails on a hard-coded sentence at a send
  (06 § As built (TA-A6)).
- Few-shots: Spanish versions of the first three cases and of the fish ID
  (`fish-id-rules-es`), so four in Spanish.
- Golden conversation 5 (Spanish angler) is in; 1–9 now exist.
