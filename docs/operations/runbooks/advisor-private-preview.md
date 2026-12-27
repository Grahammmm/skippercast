# Runbook: switch the fishing friend's private web-chat preview on or off

**What it is:** the Text Advisor's web chat (`/chat.html`) open to invited browsers only, with the fishing-friend tools
(best bets, how'd it go?) on. Nothing is texted and no public page changes.
**Owner:** repository owner. Setting a Worker secret or a repository variable is an owner action; an agent prepares
and checks, it does not switch anything on.
**Not this runbook:** texting (BlueBubbles or Twilio) → [relay setup](advisor-relay-setup.md); replies not arriving →
[queue stuck](advisor-queue-stuck.md).

## What the invite changes

While the Worker secret `ADVISOR_WEB_INVITE` is set (non-blank), `server/advisor/gate.ts` lets through only
`/chat.html`, `/api/advisor/web/*`, `/api/advisor/health` and `/api/advisor/jobs/*`. Everything else the advisor
switch would open stays as if `TEXT_ADVISOR_ENABLED` were off:

- port, species and boat pages and the advisor sitemap answer 404 (unless `PUBLIC_PAGES_ENABLED` / `FLEET_ENABLED`
  open them on their own, as today), and pages render without the chat or text call to action;
- `/text`, `/qr/*`, `/contact.vcf`, upload and export links and every inbound webhook answer 404, so no channel can
  start a conversation even if an old channel secret is still on the Worker;
- the masthead hint (`/api/session` `advisor`) is false, so the site shows no chat entry;
- the advisor cron runs no daily answers, drafts, posts, insights or relay checks (none of them spends the daily model
  cap); only the media re-dispatch (web chat photos) and the weekly retention slot run;
- nothing is texted or sent by DM: the chat does not offer to text a visitor (no `offer_text_link`, no phone-link
  code), and `server/advisor/consumer.ts` refuses every send that is not the web chat's own reply (owner notification
  texts, crew invites, apologies, held texts), drops queued messages from any other channel unanswered, and leaves
  held texts unreleased, even if relay or Twilio secrets are still on the Worker;
- `robots.txt` stays the static file (it names the advisor sitemap only while that sitemap answers).

Inside the chat, a browser must first open `/chat.html#invite=<code>` (08 § Web chat); others get "This chat is a
private preview right now." and nothing is stored.

**Texting beside the private chat (AGE-6621).** With the repository variable `ADVISOR_TEXTING_OPEN=true` the invite
covers the web chat only: texting, its links, boat pages and the schedules run, and texts are sent. Port, species and
boat pages show the number, its QR code and the consent line, but only while `ADVISOR_REPLIES_ENABLED` is on, so nobody
is invited to text a number that does not answer. The masthead entry stays hidden, the chat still offers no phone link and
no crew invitation, and port and species pages still wait for `PUBLIC_PAGES_ENABLED`. While replies are off, held texts are
not released either.
Instagram and Facebook stay off: no post, draft, Story or direct message, even with `ADVISOR_SOCIAL_ENABLED` or
`ADVISOR_INBOX_ENABLED` on. They start only once the invite is removed.
Leave it unset for a web-only preview. Before setting it, raise the preview's caps (step 2) and clear
`ADVISOR_BETA_REGIONS`: texts use the same limits and the same region list.

## Switch on, in this order

1. **Invite first.** Make a long random code (32 or more URL-safe characters: letters, digits, `-`, `_`; the admit
   call reads at most 256) and keep it out of chat logs, issues and commits. Store it as the repository secret
   `ADVISOR_WEB_INVITE` (Settings → Secrets and variables → Actions); every deploy uploads it with the new Worker
   version while it is set, so the next ordinary deploy, still dark, carries it. Confirm that deploy's version serves
   100% before step 4. Setting it on the Worker directly also works, but the next deploy then uploads the repository
   secret over it whenever that is set:

   ```bash
   npx --yes wrangler@4.142.0 secret put ADVISOR_WEB_INVITE --name skippercast
   ```

   The Worker is still dark at this point, so the order is what keeps the chat private from its first second.
2. **Caps.** Choose the day's model calls from the monthly budget: `calls/day = floor(budget / (31 x worst cost per
   reply))`, worst cost = the larger model with a cold cache and tool rounds ([04 § Spend and caps](../../plans/text-advisor/04-advisor-engine.md)). Set the same
   number for `ADVISOR_GLOBAL_DAILY_LLM`, `ADVISOR_GLOBAL_DAILY_LLM_WEB`, `ADVISOR_DAILY_LLM_PER_CONTACT` and
   `ADVISOR_DAILY_LLM_PER_IP`, and a small `ADVISOR_GLOBAL_DAILY_VISION` (photos). The defaults are sized for a public
   launch and are far too high for a preview.
3. **Model key.** The Worker uses its `ANTHROPIC_API_KEY` secret (the deploy uploads the repository secret). Check
   which key that is and that its account limit matches the budget; the caps above are the hard stop either way.
4. **Switches, replies off.** Before setting any variable, check two things.
   The newest automatic Deploy to Cloudflare run for main must be green with its `stage_relief` job passed: a manual
   run only reads relief objects back, so while that job is red (a relief pointer whose final release is not
   published) every manual deploy, this one and every switch-off deploy below included, is skipped the same way.
   Stop and hand that to the relief release owner (`catalog/relief/README.md`); do not retry here or set the variables.
   If you already set them, put them back before stopping: the next automatic deploy could otherwise turn on the preview.
   Record the version id serving 100% in `npx --yes wrangler@4.142.0 deployments list --name skippercast`. It must
   still be dark and carry the step 1 invite. If you cannot confirm that one version, stop without setting the variables.
   Use that version as the rollback target in "Switch off". Then set the repository variables (Settings → Secrets and
   variables → Actions → Variables): `ENABLE_ADVISOR=true`, `TEXT_ADVISOR_ENABLED=true`, `ADVISOR_REPLIES_ENABLED=false`,
   `ADVISOR_BEST_BETS=true`, `ADVISOR_HOWD_IT_GO=true`, `ADVISOR_BETA_REGIONS=morro-bay`. Leave `ADVISOR_SOCIAL_ENABLED`,
   `ADVISOR_INBOX_ENABLED`, `PUBLIC_PAGES_ENABLED` and `ADVISOR_NUMBER` unset. Then deploy: Actions → Deploy to Cloudflare →
   Run workflow (main); the run's `deploy` job must succeed and `/deploy.json` must show that commit. The run summary
   lists the deployed switches. The invite from step 1 keeps the chat
   private, and with replies off messages are held and no model is called. The admin rules page and
   `/api/admin/rules` answer 404 while `TEXT_ADVISOR_ENABLED` is off, so the rules can only be checked from here on.
   Do not share the link yet.

   - **4d. Admin session (do this first).** The attended owner signs in with their existing account. If it lacks the
     advisor admin role, only the authorized owner runs `node scripts/advisor/grant-admin.mjs <user-id> --apply`
     with that account's `users.id`. This grants the role; it does not create a session. Run the dark preflight
     shown in step 5 with the signed-in admin session. If it reports `no session`, a non-admin response, or an
     unavailable endpoint, stop and resolve that first. None of those results proves that rules are missing.
   - **4c. Rules present.** After a successful, smoke-tested main deploy with a changed dated rules batch, the
     `import_rules` job dry-runs the batch, checks for the `skippercast` D1 database used by the private preview,
     and applies it with the existing GitHub Actions Cloudflare credential. No key-holder step. New or changed
     rows enter `review`; unchanged active rows stay active. The import does not turn on or share the preview.
     If the job reports a permission denial, stop and report `NEEDS G` on AGE-915: the existing credential needs
     **Account → D1 → Edit** on the SkipperCast account. Do not create or replace credentials. Re-run the dark
     preflight; if a required row is missing, stop with replies off and hand off to the release owner rather than
     manually importing or repeating the import. Row presence alone is not a pass.

   For the first batch, verify that the job succeeded for the deployed main SHA and run
   `node scripts/advisor/eval.mjs --questions <approved-private-questions-file> --rules-coverage` from that SHA.
   Record only the aggregate source-date candidate and gap counts on AGE-915 (expected: 18 and 32), with the
   successful import run link. This evaluator checks the deployed revision's inputs offline; it does not query D1
   or substitute for the authenticated preflight.

5. **Activate the Central rules rows.** New and changed rules rows are imported as `review`, and while a row is in `review` the
   friend tells the visitor to double-check for that fish on every day. In Admin → Rules, for EVERY `california-central`
   row Morro Bay reads (region `morro-bay` or all regions `*`; today the 17 `*` rows: rockfish, lingcod, halibut,
   cabezon, canary, copper, cowcod, quillback, vermilion, yelloweye, bronzespotted, kelp greenling, salmon, Dungeness
   crab, albacore, bluefin and other): visitors ask about any of these fish, not only the three main ones. Open its CDFW
   source link, then press **Checked, no change** (or **Edit**, then save, if the page differs). Either one makes the row `active`, stamps
   it reviewed now and sets its next review date itself (90 days on, or the season's end if sooner); neither date can
   be typed. A row that cannot be confirmed stays `review` (the friend then says "double-check" for that fish, which
   is honest). Then run the preflight with an admin session:

   ```bash
   SKIPPERCAST_SESSION=<admin session cookie> node scripts/advisor/preflight.mjs --stage dark
   ```

   Check 6 "Rules the private preview reads (morro-bay: every row it reads ...)" must be PASS: it lists every Morro Bay
   row still in `review`, and rockfish, lingcod and halibut must each have a row. Rows for other regions (Cambria, Big Sur)
   do not count for it. (The wider check 6 for every pilot species may still fail on fish without a row; that line is
   for the public launch, not the preview.) A PASS proves only that those three fish have a row; it is not proof that
   all 17 rows are present. Record the count and keys of the rows you confirmed in Admin → Rules (keys only, not
   contents); the 17 named rows must be present and `active` before step 6.
6. **Replies on:** set `ADVISOR_REPLIES_ENABLED=true` and deploy again (same workflow). Run the preflight once more
   without `--stage dark`; check 6 for the preview must still be PASS.

## Check before sharing the link

From a browser profile that never opened the invite (or `curl`):

- `GET /chat.html` → 200; `POST /api/advisor/web/message` with `{"text":"hi"}` → 403 "private preview";
- `GET /text`, `/ports/morro-bay`, `/sitemap-advisor.xml` → 404; `GET /api/session` → `"advisor": false`;
  `GET /robots.txt` has no `sitemap-advisor.xml` line;
- the home page masthead shows no chat entry.

Then open `/chat.html#invite=<code>` once in the invited browser: the address loses the fragment, the chat answers,
and the next day's log shows `advisor_model_turn` lines and no `advisor_slot_ran` lines.

## Switch off

Fastest: set `ADVISOR_REPLIES_ENABLED=false` and deploy (messages are held, no model calls). Full: unset
`TEXT_ADVISOR_ENABLED` and deploy (every advisor path 404s). If deploys are held at `stage_relief` (see step 4),
both of those deploys are skipped. Use Actions → Deploy to Cloudflare → Run workflow, action `rollback`, with the
exact version id from step 4. In the same sitting, set `ADVISOR_REPLIES_ENABLED=false` and unset `TEXT_ADVISOR_ENABLED`
before submitting the rollback: rollback does not change the repository variables, so the next automatic deploy could
otherwise turn the preview back on. If you cannot confirm the id, leave both switches off, retain the invite, treat the
preview as still on, and escalate to the release owner without submitting a rollback. Never leave the rollback version
blank or accept a default. Rollback does not need relief staging.

The release owner must watch the rollback run through completion. A newer automatic run can replace a pending rollback
in the shared deploy queue, then itself skip deployment at the relief gate. The rollback job must succeed, and a fresh
`npx --yes wrangler@4.142.0 deployments list --name skippercast` readback must confirm that the pinned step 4 version is
serving 100% of traffic before calling the preview off. Clearing the repository switches is not proof of what's serving.
If the run is cancelled or fails, or the readback is inconclusive (including a different version or split traffic),
treat the preview as still on: keep both repository switches off, retain the invite, and escalate to the release owner.

After a rollback, do not delete the invite. Cloudflare refuses a secrets change unless the latest version is deployed;
forcing it from the dashboard could deploy the switched-on version without the invite. Wait until a normal switch-off
deploy succeeds and `/deploy.json` shows its commit. Only then delete the invite: first the repository secret
`ADVISOR_WEB_INVITE` (otherwise the next deploy uploads it again), then the Worker's
(`npx --yes wrangler@4.142.0 secret delete ADVISOR_WEB_INVITE --name skippercast`): deleting it while the switches
are on opens the chat and every other advisor surface to everyone.

## Changing who is invited

Set the repository secret `ADVISOR_WEB_INVITE` to a new code and deploy (or, with no repository secret set,
`wrangler secret put ADVISOR_WEB_INVITE`): every browser admitted with the old code is refused on its
next message (the admit cookie is bound to the code) and needs the new link.
