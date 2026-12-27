# Runbook: restore the D1 database

**Symptom:** private records (accounts and passkeys, saved trips, alert events, notification devices, comfort feedback, the private catch log and saved spots, Text Advisor and charter-fleet data) are missing, wrong or corrupt after a migration, a bad deploy or a mistaken manual query; or private routes answer `503 "This service is temporarily unavailable. Your existing records are preserved."` because the database is unreachable.
**Severity:** SEV1 if records were exposed to the wrong person; SEV2 for loss or corruption of user records; SEV3 for a D1 outage with records intact (private features unavailable, public map unaffected). See [incident response](../incident-response.md).
**Owner:** repository owner. Restores overwrite user data and must be done by the owner, never by an agent.

**Where this applies today:**

- **ChatGPT Sites (skippercast.com):** the platform provisions the `DB` binding from `.openai/hosting.json` and applies `drizzle/` migrations. There is no Wrangler access to that database; restores there go through the Sites platform. Escalate (below).
- **Cloudflare (`skippercast` D1 database):** the commands in this runbook. The database holds every table in the inventory below (accounts, trips, the Text Advisor and the charter fleet registry), whether or not a feature is switched on in a given deployment, so the procedure covers all of them.

## What is in the database

Every table `db/schema.ts` defines (migrations in `drizzle/`) plus Wrangler's `d1_migrations`. The inventory lists each table once with what it holds, how current code retires its rows and where. It holds personal data: treat every export as confidential. A new table in `db/schema.ts` must be added to the inventory, the count query and the clear list below; `node scripts/check_d1_restore.mjs` (run in CI) fails until it is.

Retention here is what the code does today, not a promise. "No automatic age-based deletion found in current code" means exactly that: the rows stay until an explicit supported deletion or replacement, and no other table's age limit applies to them. The ages are measured as the code measures them (`server/trips.ts` `prune`, `server/advisor/retention.ts`). Restoring D1 does not restore media objects in R2 (`ADVISOR_MEDIA`, `skippercast-backups`) and does not reverse messages, posts or pushes already sent.

<!-- d1-restore:inventory:start -->
| Table | Contents / sensitivity | Retention / deletion in current code | Source |
| --- | --- | --- | --- |
| `trips` | Saved trip plans: owner id, point, limits, boat, plan JSON, and the forecast and warnings kept for the trip's page. Private. | Deleted 90 days after the trip date by `prune`; four calendar years after it if the trip was checked and `terms_version` is set (then the boat's name, private spots and notes go after the 90 days). The owner deletes one trip; account deletion removes all of the owner's. What is a record moves to `kept_records` first. Nothing under an open incident hold is deleted. | `server/records.ts` `pruneRecords`, `deleteTrip`, `deleteAccount` |
| `catch_log` | The account's private effort log, with coordinates. Private. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement: the owner deletes one entry, or account deletion removes all. | `server/routes/catch-log.ts` `DELETE /api/catch-log/:id`; `server/routes/account.ts` `DELETE /api/privacy` |
| `saved_spots` | The account's private saved places, with coordinates. Private. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement: the owner deletes one spot, or account deletion removes all. | `server/routes/spots.ts` `DELETE /api/spots/:id`; `server/routes/account.ts` `DELETE /api/privacy` |
| `bar_reports` | The Coast Guard's public bar report: the newest one read, the restriction in force, those that ended in the last two days and when the file was last read. One row per bar. No user data. | Not an age limit: the row is overwritten on each read. After a restore the next read fills it; until then trips from Morro Bay are held. | `server/bar-report-read.ts` `refreshBarReport` |
| `truth_checks` | The daily truth check, one row per Pacific day: how many made-up test trips were answered, which were not, and the admin who started sales. No user data. | No age limit. | `server/truth-check.ts`. After a restore the days since the export are missing, so sales stay stopped until a green morning and a new tap. |
| `subscriptions` | Web push endpoints and keys. Private. | No age limit. Deleted when the owner turns alerts off, when a push endpoint answers 404 or 410 (expired), and by account deletion. | `server/routes/subscriptions.ts` `DELETE /api/subscription`; `server/trips.ts` `deliver`; `server/routes/account.ts` |
| `alert_events` | Trip alert messages. Private. | Deleted 90 days after `created_at` by `prune`; deleted with their trip or the account. | `server/trips.ts` `prune`; `server/routes/trips.ts`; `server/routes/account.ts` |
| `delivery_receipts` | Push delivery attempts per event and subscription. | Deleted with their events: `prune` selects receipts through events older than 90 days and has no age test of its own; also deleted with a trip or the account. | `server/trips.ts` `prune`; `server/routes/trips.ts`; `server/routes/account.ts` |
| `trip_message` | What members were told of a trip: one row for each try at one message, its state by push, email and text, the provider's ids and what it was built from. No phone number or address. Private. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement: account deletion. It outlives its trip. | `server/trip-members.ts`; `server/routes/account.ts` |
| `trip_remedy` | What a missed evening or morning message brings a member, once for each apology, and the payment whose end moved for it. Private. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement: account deletion. | `server/trip-members.ts`; `server/plans.ts` `giveDays`; `server/routes/account.ts` |
| `free_trip` | The free first trip of an account: which trip holds it and since when it is used up. Private. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement: account deletion. It outlives its trip. **After a restore, a free trip used since the backup is free again.** | `server/cover.ts`; `server/routes/account.ts` |
| `offer_answer` | "Not now" on the offer, once for a trip, and why in one word. Private. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement: account deletion. | `server/offer.ts`; `server/routes/account.ts` |
| `safety_stop` | The safety stop: when nobody is told "within" or "close" and nothing is sold, what was seen, the trip's id, and the cause an admin wrote at the restart. No owner. Private. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. After a restore check in the admin, under Safety, that a stop that stood still stands. | `server/trip-safety.ts` |
| `safety_check` | What the two safety checks found of a member's trip, and since when they could not be made, by the trip's id. No owner. Private. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. | `server/trip-safety.ts` |
| `safety_test` | Runs of the staged tests, with the time each message arrived. No user data beyond the admin's id. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. | `server/trip-safety.ts` |
| `comfort_feedback` | Comfort ratings with owner and region. Private. | Deleted 365 days after `observed_at` by `prune`; account deletion removes the owner's. | `server/trips.ts` `prune`; `server/routes/account.ts` |
| `request_limits` | Rate-limit counters. No user data. | Deleted once `expires_at` has passed, by `prune`. | `server/trips.ts` `prune` |
| `users` | Accounts: id, display name, admin role. No password or email. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement: account deletion. | `server/records.ts` `deleteAccount`; `server/routes/account.ts` `DELETE /api/privacy` |
| `passkeys` | Passkey public keys per user. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement: the owner removes one passkey while another remains, or account deletion removes all. | `server/auth.ts` passkey removal; `server/records.ts` `deleteAccount` |
| `sessions` | Sign-in sessions (sha256 of the cookie token, user agent). | Deleted once `expires_at` has passed, by `prune` and when read; deleted at sign-out or sign-in; account deletion removes the user's. | `server/trips.ts` `prune`; `server/auth.ts` `sessionUser`, `authRoute` |
| `auth_challenges` | Single-use sign-in challenges. | Deleted when used and once `expires_at` has passed, by `prune`; account deletion removes the user's. | `server/auth.ts` `consumeChallenge`; `server/trips.ts` `prune` |
| `account_email` | The email address of an account, stored once its link was used. Private. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement: the owner adds another address, or account deletion removes it. | `server/email-sign-in.ts` `addByLink`, `forgetEmail`; `server/routes/account.ts` `DELETE /api/privacy` |
| `email_links` | Open sign-in links: sha256 of the token and the address. Private. | Deleted when used and once `expires_at` (15 minutes) has passed, by `prune`; account deletion removes the account's. | `server/email-sign-in.ts` `takeLink`, `forgetEmail`; `server/trips.ts` `prune` |
| `terms_acceptance` | Who ticked which version of the terms, with the box's words and the time. Private. | Kept while the account is open. Account deletion replaces the account with a random id; the row is deleted four years after that, by `prune`, or later while an incident hold stands on the account or one of its trips. **After a restore, an account deleted since the backup is back with its address: delete it again.** | `server/records.ts` `deleteAccount`, `pruneRecords`; `server/routes/account.ts` `DELETE /api/privacy` |
| `kept_records` | What stays of deleted trips and closed accounts: a trip's facts and assessment, its messages and receipts; also the earlier attempts at a message that was tried again; under the owner's id or, once the account is closed, its random id. No name, address, boat name, note or push address. Private; read only by the owner's export and by an admin's hold. | Deleted by `prune` after `keep_until`: four calendar years after the trip's date (90 days for a trip that only a hold kept), or later while an incident hold stands; an earlier attempt goes with its trip while that is in the list. **After a restore, a trip or account deleted since the backup is back in the owner's tables: delete it again, and compare this table with the saved copy, so no record is lost.** | `server/records.ts` |
| `incident_holds` | Holds an admin set on a trip or an account, with reason, who and when. Private. | No age limit while open. A lifted hold is deleted by `prune` once nothing it was about is left. **After a restore, set every hold again that is newer than the backup, before `prune` runs.** | `server/incident-holds.ts`; `server/records.ts` `pruneRecords` |
| `billing_refund` | Refunds of paid plans: ids, cents, state. No name or card. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. **After a restore run `afterRestore` (`server/billing/restore.ts`) before anything else: it stops every charge and refund, and reads back what Stripe holds.** | `server/billing/` |
| `billing_dispute` | Chargebacks: ids, cents, the bank's word. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. | `server/billing/` |
| `billing_item` | Each page of Stripe's that we opened and what came of it: ids, cents, state. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. | `server/billing/` |
| `billing_news` | What Stripe confirmed and when. It dates payments and chargebacks for the cover of a plan. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. Never prune it: `server/coverage.ts` reads it. | `server/billing/`; `server/coverage.ts` |
| `billing_stop` | One row while a restore is being read back from Stripe. No user data. | Removed by `afterRestore` when it is done. | `server/billing/restore.ts` |
| `billing_turn` | Where a run that had no more room stopped in its round. No user data. | Not an age limit: the row is overwritten, and removed when a run gets all the way round. | `server/billing/turns.ts` |
| `billing_off` | Yearly charges that were called off, by the id of our own order. No user data. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. | `server/billing/billing.ts` |
| `plan_order` | Each paid plan somebody set out to buy: account, plan, price, days, when it was paid, ended or refunded. Private. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. Account deletion puts a random id in place of the account. **After a restore, an order from after the backup is missing: its payment comes back from Stripe, and Graham is told that it fits no order.** A year that was paid since the backup is made again from its payment, with the same id, also when its reminder is gone; it covers, or goes back whole if the renewal was over by then. **A cancel since the backup is made again from the log outside the database: see [paid plans after any restore](#paid-plans-after-any-restore).** | `server/plans.ts` `closePlans`; `server/renewal.ts` |
| `plan_link` | The links that cancel a renewal without signing in: a hash, the order, its end. Private. | Removed within the hour after it has run out: a day for one that was asked for, the end of the plan's year for the one in a reminder. Account deletion removes them. | `server/plans.ts` `planTimer`; `server/renewal.ts` |
| `plan_consent` | What a buyer agreed to: its words, version, language and time. Private. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. Account deletion puts a random id in place of the account and sets `closed_at`; to be kept four years from then. | `server/plans.ts` `closePlans` |
| `plan_stop` | That we end the service: when, why and which admin said so. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. **After a restore, an end that was announced since the backup is made again from the log outside the database, before anything runs: see [paid plans after any restore](#paid-plans-after-any-restore).** | `server/plans.ts` `stopService` |
| `plan_lapse` | Which trips were ahead when their owner's cover ended, and until when they were not watched. Private. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement: account deletion. | `server/cover-end.ts`; `server/plans.ts` `closePlans` |
| `plan_message` | Messages about a plan, to its owner or to Graham, and whether they went out. Private. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement: account deletion removes the owner's. | `server/plans.ts` |
| `visit_total` | Visitors, as a number for each day, link code, page family and kind of phone. Names nobody. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. **After a restore, the visits since the backup are gone: the scorecard shows too few for those days.** | `server/visits.ts` |
| `visit_way` | How visitors go, as a number for each day, link code and way. Names nobody. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. **After a restore, as `visit_total`.** | `server/visits.ts` |
| `score_day` | Money spent and hours worked on a day, as an admin typed them. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. **After a restore, type the days since the backup again.** | `server/scorecard.ts` |
| `port_news` | Who wants to hear when a port is covered: address, port, time and the token of his link. Private. | Unconfirmed rows are deleted after 7 days, by `prune`; the link in every letter removes the row; account deletion removes the rows of the account's address. **After a restore, an address removed since the backup is back: remove it again.** | `server/port-news.ts` `pruneNews`, `removeNews`, `forgetNews` |
| `email` | One row for each email handed to Postmark: its kind, the `trip_message` row it belongs to, a keyed hash of the address, its state and Postmark's id. No address, no words. Empty while email is off. Private. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement; account deletion does not reach it yet. **After a restore nothing may be sent before `catchUp`: an email sent since the backup is missing here.** | `server/shared/email/send.ts`; `server/email.ts` |
| `email_bounce` | Each bounce or complaint Postmark reported, by its number, with the `email` row it is about. Private. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. Its rows go before the `email` rows they name. | `server/shared/email/status.ts` |
| `email_sweep` | How far Postmark's list of bounces has been read. One row per stream. No user data. | Not an age limit: the row is overwritten on each read. | `server/shared/email/status.ts` `sweepBounces` |
| `email_stop` | Addresses nothing is sent to any more, by keyed hash, and why. Private. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. **After a restore, a bounce or complaint since the backup is missing until `catchUp` has read it again.** | `server/shared/email/status.ts` |
| `email_stopped_by` | Which bounce or complaint, by Postmark's number, stopped which address, by keyed hash. Private. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. | `server/shared/email/status.ts` |
| `email_restore` | The newest restore of this database. While its `ended_at` is empty no email goes. One row. No user data. | Not an age limit: the row is overwritten by the next restore. | `server/shared/email/restore.ts` `catchUp` |
| `weekend_email` | Who asked for the Thursday weekend letter: account, port, language, the box's words and the times. No address. Private. | Kept while the account is open, also after the box was unticked. Account deletion replaces the account with a random id; the row goes four years later, by `prune`. **After a restore, an untick or unsubscribe since the backup is missing until `weekendAgain` has made it again from the removal log.** | `server/weekend.ts` `forgetWeekend`, `pruneWeekend`, `weekendAgain` |
| `weekend_text` | The words of the weekend letter and each letter of a week with something posted, with Graham's yes. No user data. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. | `server/weekend.ts` |
| `weekend_sent` | Which account had the letter of which week. Private. | Deleted after 90 days by `prune`; account deletion removes the account's. | `server/weekend.ts` `forgetWeekend`, `pruneWeekend` |
| `job_state` | Shared key/value state for background jobs: advisor flow, link, share and once-markers, caption and graphic keys, fleet heartbeat and processed markers, and what was last read of each NWS alert zone (`nws_alerts.`) with its log of two days (`nws_log.`). | No whole-table age limit. Only the advisor keys named in `AGED_KEY_PREFIXES` (and the listed once-marker and graphic cases) are deleted 30 days after `updated_at`; `forgetContact` deletes a contact's keys; every other key stays until its job deletes or overwrites it. | `server/advisor/retention.ts` `pruneJobState`; `server/advisor/contacts.ts` `forgetContact` |
| `feed_lease` | One row: which computer builds the live feeds, the lease number, since when. No user data. After a restore the lease may name the other computer; the timer or the admin page puts that right. | No age limit; one row, updated in place. | `server/feed-lease.ts` |
| `feed_hosts` | The last report of each computer that builds the live feeds. No user data. | No age limit; one row per computer, updated in place. | `server/feed-lease.ts` `report` |
| `feed_host_calls` | Numbers of the signed calls already answered. No user data. | Deleted ten minutes after `at`, with the next call. | `server/feed-host-auth.ts` `signedHost` |
| `advisor_contacts` | Text Advisor people: phone hash, encrypted phone, web session, Instagram id. Private. | Web-only contacts inactive 90 days are erased weekly through `forgetContact` (bounded per run); contacts reached by phone or Instagram have no age rule; "forget me" erases on request. | `server/advisor/retention.ts` `pruneContacts`; `server/advisor/contacts.ts` `forgetContact` |
| `advisor_boats` | Skipper boats and consent records. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. Erasing the owner keeps the boat and clears `owner_contact_id`. | `server/advisor/contacts.ts` `forgetContact` |
| `advisor_crew` | Crew who may post for a boat; removal sets `removed_at`. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement: `forgetContact` deletes a contact's crew rows. | `server/advisor/contacts.ts` `forgetContact` |
| `advisor_messages` | Every inbound and outbound message. Private. | The `body` is set to NULL 180 days after `created_at` and the row stays; the row is deleted only by `forgetContact` (including the 90-day web-only contact rule). | `server/advisor/retention.ts` `pruneBodies`, `pruneContacts`; `server/advisor/contacts.ts` `forgetContact` |
| `advisor_media` | Photo, video and audio metadata and R2 keys. Private. | Unreferenced originals older than 90 days: the R2 object goes and the row stays with a cleared key; the row is deleted only by `forgetContact`. Restoring D1 does not bring the R2 object back. | `server/advisor/retention.ts` `pruneMedia`; `server/advisor/contacts.ts` `forgetContact` |
| `advisor_reports` | Skipper fish reports, the boat's record. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. `forgetContact` keeps the report and clears `contact_id`. | `server/advisor/contacts.ts` `forgetContact` |
| `advisor_report_edits` | Corrections to reports. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement: `forgetContact` deletes a contact's edits. | `server/advisor/contacts.ts` `forgetContact` |
| `advisor_reviews` | The admin review queue. | Decided reviews are deleted 90 days after `decided_at`; open reviews stay; `forgetContact` deletes reviews about the contact's messages and media. | `server/advisor/retention.ts` `pruneReviews`; `server/advisor/contacts.ts` `forgetContact` |
| `advisor_review_events` | Private moderation audit and retry state; no reply bodies or contact addresses. | Cascades when the parent `advisor_reviews` row is deleted. | `server/advisor/admin/review-store.ts`; migration `0019_advisor_review_events` |
| `advisor_trip_outcomes` | Fishing friend "how'd it go?": a trip day the friend gave a call for (port, day, angler type) and the person's one-tap answer. Private. | No automatic age-based deletion found in current code; `forgetContact` deletes the contact's rows; the web phone link moves them to the phone contact. | `server/advisor/outcomes.ts`; `server/advisor/contacts.ts` `forgetContact`; migration `0022_advisor_trip_outcomes` |
| `advisor_rules` | Regulation rows the advisor may quote. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. Retired rows stay in the table. | `server/advisor/retention.ts` (no rule for this table) |
| `advisor_daily_answers` | Cached daily answer per port and day. | Deleted 30 days after `generated_at`; also deleted for a port when a new report invalidates its answer. | `server/advisor/retention.ts` `pruneDaily`; `server/advisor/intake/reports.ts` `invalidateDailyAnswer` |
| `advisor_posts` | Social posts in any state, with captions and Meta ids. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement: `forgetContact` deletes posts of a contact's photos that never went out; a posted one stays. | `server/advisor/contacts.ts` `forgetContact` |
| `advisor_post_stats` | Insights per post, platform and day. | Deleted 730 days after `day`. | `server/advisor/retention.ts` `pruneStats` |
| `fleet_operators` | Charter operators: business contact, consent, outreach status. Private registry data. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. | `db/schema.ts` `fleet_operators` (no `DELETE` under `server/`) |
| `fleet_vessels` | One row per charter vessel with resolved fields and consent. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. | `db/schema.ts` `fleet_vessels` (no `DELETE` under `server/`) |
| `fleet_vessel_facts` | Observed values with provenance. | Not an age limit: the `fact.purge` operation deletes the facts of one source in one region last seen before a given time, except kept fields. | `server/fleet/registry.ts` `applyRegistry` |
| `fleet_aliases` | Other names a vessel goes by. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. | `db/schema.ts` `fleet_aliases` (no `DELETE` under `server/`) |
| `fleet_offerings` | Trips a vessel sells, with prices. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. | `db/schema.ts` `fleet_offerings` (no `DELETE` under `server/`) |
| `fleet_departures` | Dated departures where a schedule is published. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. | `db/schema.ts` `fleet_departures` (no `DELETE` under `server/`) |
| `fleet_reviews` | The fleet review queue. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. | `db/schema.ts` `fleet_reviews` (no `DELETE` under `server/`) |
| `fleet_changes` | Detected changes to vessels. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. | `db/schema.ts` `fleet_changes` (no `DELETE` under `server/`) |
| `fleet_outreach` | Private outreach notes and drafts. Never sent by code. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. A vessel removal request (`editVessel` with `removal_requested`) deletes every row of that vessel's operator in the same D1 batch as the removal date, including consent-change and status audit notes; the current consent stays on `fleet_operators`, and the deletion is operator-wide even when the operator has other listed vessels. | `db/schema.ts` `fleet_outreach`; `server/fleet/admin/vessels.ts` `editVessel`; `server/fleet/admin/operators.ts` |
| `fleet_link_clicks` | Outbound link click counts per vessel, target, placement and day. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. | `db/schema.ts` `fleet_link_clicks` (no `DELETE` under `server/`) |
| `fleet_page_requests` | What an owner asked to fix or remove on his boat's page, how to reach him, and what was done. | 90 days after it is closed, but not while a legal demand is on the boat; with the boat's erase. | `server/fleet/page-requests.ts` `clearClosed`, `server/fleet/erase.ts` |
| `fleet_runs` | One row per pipeline step run or job call. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. | `db/schema.ts` `fleet_runs` (no `DELETE` under `server/`) |
| `fleet_ais_watch` | MMSIs the listener watches and candidates. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement. | `db/schema.ts` `fleet_ais_watch` (no `DELETE` under `server/`) |
| `fleet_trips` | Derived port-to-port trips of watched vessels. | Not an age limit: replaced per MMSI, source and departure window each time the activity push reprocesses it. | `server/fleet/activity.ts` `activity` |
| `fleet_segments` | Derived classified stretches of a trip. | Not an age limit: replaced with their trips by the activity push. | `server/fleet/activity.ts` `activity` |
| `fleet_events` | Derived fishing events per segment. | Not an age limit: replaced with their trips by the activity push. | `server/fleet/activity.ts` `activity` |
| `fleet_aggregates` | Binned events from an aggregate module. | Not an age limit: deleted by id, or replaced per region, season and module when the push names a prune marker. | `server/fleet/activity.ts` `activity` |
| `fleet_segment_labels` | Validation labels on a trip's time range; they survive reprocessing. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement: an admin deletes one label, or an agent import replaces that labeller's labels on a trip. | `server/fleet/admin/labels.ts` `deleteLabel`, `importAgentLabels` |
| `fleet_ais_hours` | Listener counters per region and UTC hour. | No automatic age-based deletion found in current code; retained until an explicit supported deletion/replacement; rows are upserted per region and hour. | `server/fleet/activity.ts` `heartbeat` |
| `fleet_trip_reports` | Catch-log pairing of trips with reports. | Not an age limit: removed when a pairing no longer holds, or when its trip is replaced. | `server/fleet/pairing.ts` `advisorPrune`, `landingPrune`; `server/fleet/activity.ts` `activity` |
| `fleet_do_not_collect` | Hashes that recognise a boat its owner had erased, each confirmed by a person or not, and hashes of numbers another boat had too, which only keep the open answer. Private: a short number can be guessed from its hash. | Never deleted: it is what keeps the boat from being collected again. | `server/fleet/do-not-collect.ts` |
| `fleet_erasures` | One line per erased boat: when, by whom, how many rows, never which boat. | No automatic age-based deletion found in current code; kept as the record of the erase. | `server/fleet/erase.ts` |
| `fleet_erasure_jobs` | Deadline and receipt of each store outside D1; storage keys, post ids and regions until the receipt, and the boat's names while a record under a legal demand, or a text somebody edited during the erase, still holds them, or while one of its numbers or names is not confirmed; which posts, texts and rows wait for a person, with radio numbers and ids of other boats. | The detail is cleared with the receipt; the row stays. | `server/fleet/erase.ts` `settle` |
| `fleet_legal_holds` | Boats under a legal demand, with the reason. Private. | A released hold goes with its boat; a current one blocks the erase. | `server/fleet/erase.ts` `legalDemand` |
| `d1_migrations` | Wrangler's migration history. | Not an application retention job: kept until a whole-database restore or a migration-history change. | Wrangler (`$W d1 migrations`) |
<!-- d1-restore:inventory:end -->

## Recovery points

1. **D1 Time Travel** (always on): restore to any minute inside the retention window. Wrangler's help says "within the last 30 days"; Cloudflare documents a shorter window on the Workers Free plan, so check the plan before relying on an older point.
2. **Pre-migration exports**. Before migrations, `scripts/cloudflare_deploy.sh` logs `D1 restore bookmark before migrations: <bookmark>` and uploads a private export at `skippercast-backups/d1/<UTC stamp>-<commit>.sql` by default. See [release rollback](rollback-release.md) when reverting the Worker with a migration.

### Deploy export expiry (owner only)

The target is 90 days from upload for objects under `d1/` in the private backup bucket. This is separate from Time Travel and the feed bucket. Deploys do not set this rule. Until the owner verifies it, treat expiry as unconfirmed. Never use the feed lifecycle command or a whole-bucket `set` for these exports.

1. From the repository root, run `python3 -B -m scripts.d1_export_lifecycle` to inspect the single rule offline. Its age is 7,776,000 seconds. Use the repository's locked deployment tools.
2. In the intended account, confirm the deploy uses `skippercast-backups` and only deploy exports use `d1/`. Check for holds or a custom destination. Stop on either. [R2 lifecycle rules](https://developers.cloudflare.com/r2/buckets/object-lifecycles/) also affect existing objects. Older exports can become eligible immediately. Deletion is asynchronous and irreversible.
3. Run `python3 -B -m scripts.d1_export_lifecycle --check`. It only lists lifecycle rules. Confirm the result in the intended account. If the rule is missing or different, this tool stops. It cannot enable, edit or remove rules.
4. **Owner action only.** An [R2 lifecycle update](https://developers.cloudflare.com/api/r2/buckets/lifecycle/methods/replace/) replaces the entire ruleset. Even a named CLI add can erase an edit made during the update. A later list cannot prove that no edit was lost. Leave the setting unchanged unless the account owner has exclusive control of all writers, including outstanding requests and retries. If that is established, have the owner use the bucket’s Object Lifecycle Rules settings to add only `d1-deploy-exports` for the confirmed prefix with expiry after 90 days. Keep existing rules, including multipart cleanup. If there is overlap or a different rule already exists, stop for owner review.
5. Under that same exclusive control, compare the dashboard with the original list and repeat `--check`. Confirm the enabled rule, `d1/`, 90 days and unchanged neighboring rules. After lifecycle processing, the owner must also confirm that no over-age exports remain. Record only the verification time, scope and result. Recheck if the bucket is recreated. Never attach account details, object names, exports or command output.

To stop future expiry the owner needs the same exclusive control. Remove only `d1-deploy-exports` in that bucket and confirm other rules remain. Reverting a deploy does not remove the rule or recover expired objects.

### Check the age of the exports

With deploys and bucket writers quiet, the owner checks the rule above and gets a fresh, private [ListObjectsV2](https://developers.cloudflare.com/r2/api/s3/api/) listing for exactly `skippercast-backups`, prefix `d1/`, using existing approved read access. Start at the beginning, without a delimiter, filters, grouping or a start key. Keep each [single response](https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjectsV2.html) intact. Follow each next cursor through the final page. Keep pagination separate. An automatically combined listing may omit fields this check needs.

Pass the ordered pages as a single JSON array on standard input to `python3 -B -m scripts.d1_export_lifecycle --inventory` from the repository root. Retain `Name`, `Prefix`, `KeyCount`, `MaxKeys`, `IsTruncated`, any continuation fields and the `Contents` records with `Key`, `LastModified` (UTC ISO 8601) and `Size`. Only listing metadata is needed. Keep it local. Do not supply object bodies, authorization details or request headers. Only record the time, scope, total and result.

The offline check rejects empty, partial and unexpected listings. It flags any export at least 90 days old using the earlier export stamp, including an older file uploaded again. Compare the newest stamp and revision with the last completed export. Check the counts and any gaps against successful uploads. If anything differs, repeat with a fresh complete listing. A check on saved pages cannot establish their freshness or prove what exists outside them.

Verify actual disappearance after [lifecycle processing](https://developers.cloudflare.com/r2/buckets/object-lifecycles/). Check other destinations, old prefixes, copies from incidents, scratch databases, devices and provider retention separately. Record any gap. Keep expiry unconfirmed until the live checks pass.

## Former texting test inventory

Only the authorized owner can verify or remove real records. Work privately with delivery, publishing and retries stopped. Do not restart the relay or restore a backup to look for messages. Record the test period, stores and boundaries. Compare the current tables with the inventory in Diagnose. Investigate any difference before relying on the counts. For a notice about a minor, start with [the removal procedure](#a-notice-about-someone-under-18).

Use the existing owner read channel to run this read-only query before and after cleanup. Keep the results private. It counts detached records and the Advisor part of two shared tables without returning names or individual totals.

<!-- d1-restore:advisor-counts:start -->
```sql
SELECT 'advisor_contacts' AS table_name, COUNT(*) AS row_count FROM advisor_contacts
UNION ALL SELECT 'advisor_boats' AS table_name, COUNT(*) AS row_count FROM advisor_boats
UNION ALL SELECT 'advisor_crew' AS table_name, COUNT(*) AS row_count FROM advisor_crew
UNION ALL SELECT 'advisor_messages' AS table_name, COUNT(*) AS row_count FROM advisor_messages
UNION ALL SELECT 'advisor_media' AS table_name, COUNT(*) AS row_count FROM advisor_media
UNION ALL SELECT 'advisor_reports' AS table_name, COUNT(*) AS row_count FROM advisor_reports
UNION ALL SELECT 'advisor_report_edits' AS table_name, COUNT(*) AS row_count FROM advisor_report_edits
UNION ALL SELECT 'advisor_reviews' AS table_name, COUNT(*) AS row_count FROM advisor_reviews
UNION ALL SELECT 'advisor_review_events' AS table_name, COUNT(*) AS row_count FROM advisor_review_events
UNION ALL SELECT 'advisor_trip_outcomes' AS table_name, COUNT(*) AS row_count FROM advisor_trip_outcomes
UNION ALL SELECT 'advisor_rules' AS table_name, COUNT(*) AS row_count FROM advisor_rules
UNION ALL SELECT 'advisor_daily_answers' AS table_name, COUNT(*) AS row_count FROM advisor_daily_answers
UNION ALL SELECT 'advisor_posts' AS table_name, COUNT(*) AS row_count FROM advisor_posts
UNION ALL SELECT 'advisor_post_stats' AS table_name, COUNT(*) AS row_count FROM advisor_post_stats
UNION ALL SELECT 'job_state' AS table_name, COUNT(*) AS row_count FROM job_state WHERE key GLOB 'advisor.*'
UNION ALL SELECT 'fleet_trip_reports' AS table_name, COUNT(*) AS row_count FROM fleet_trip_reports WHERE report_kind='advisor';
```
<!-- d1-restore:advisor-counts:end -->

Expect one row per `advisor_` table plus two shared counts. Zero contacts can coexist with messages. A nonzero count can include rules or unrelated work. Check the actual namespaces and references outside them. Never clear a table or bucket based on a count.

1. **Trace before removing.** While links still exist, identify only the test material. Include detached boats and reports, crew, notes, edits, outcomes, cached answers, moderation history, posts in all states, captions, statistics, fleet pairings, pending jobs and retries. Review consent, blocked senders, opt-outs and other retention obligations separately. Keep relationship details inside the authorized system.
2. **Account for copies.** Check every page of the media inventory under `advisor/`, including originals in `media/`, images and videos in `derived/`, graphics in `posts/` and files in `exports/`. Verify access before removing contact or media rows. Without the original media IDs, retrying the contact action can miss resized images even when the database counts look right. Reconcile orphaned files independently. Check unexpected prefixes, the relay phone and Mac, synced photos and messages, local files, logs, caches, public copies, hosting and messaging providers, other processors and recipients. Follow the backup expiry and restore steps separately.
3. **Remove and verify.** For each verified item, list its copies and dependencies privately. Recheck ownership and scope immediately before using the matching removal control. Confirm files and derivatives are gone before discarding the references needed to find them. `forgetContact` can leave boats, reports, posted captions and graphics. Trace these separately. Where there is no control, require a reviewed, item-specific removal or redaction. Preserve unrelated rows and fields.
4. **Reconcile.** Repeat the counts and trace. Check that the identified content and links are gone, unrelated records are unchanged and no retry or restore can bring the material back. An unavailable destination is an open gap.

## A notice about someone under 18

1. **Act on the notice.** The owner records receipt privately and stops further use or distribution of the affected material. Use the minimum existing information to locate it. Do not request identity documents, birth dates, private trip records or a new copy of a photo. Never disclose whether an account exists to an unverified reporter.
2. **Confirm the match and scope.** A display name or a single search result is insufficient. Corroborate the record and reporter's authority for account actions through an established private channel. If the account is uncertain, keep it intact and request only the clarification needed to identify the affected material. Independently address clearly identified chats and pictures even without an account. Keep ambiguous cases open.
3. **Remove the material.** Remove the identified chats, photos, attachments, metadata and derivatives using the [inventory and removal steps](#former-texting-test-inventory). Include quoted messages and files from another uploader. Preserve unrelated uploads. For a verified account removal use the full account batch in `server/routes/account.ts`. The sign-in helper alone misses related records. Trace delivery receipts before losing their parent links. Request removal from the relevant processors and recipients through approved channels and verify their responses.
4. **Check again.** Verify each destination and any linked, cached or queued copy. Carry the removal into the independent record for [privacy after any restore](#privacy-after-any-restore). Check it before reopening. Restrict any exception or unresolved copy and name an owner and follow-up date. Do not mark the case complete while a copy remains unaccounted for.

For either procedure, keep a dated private receipt of scope, aggregate before and after counts, destinations checked, removal and replay results, exceptions, owner and next review. Record only completion or the remaining gap on the issue. Do not attach messages, images, identifying details, object names, record links or per-boat figures.

## Detect

```bash
export SITE=https://skippercast.example.workers.dev    # the CLOUDFLARE_SITE_URL repository variable
curl -sS "$SITE/api/session"                              # public; must answer 200
curl -sS -o /dev/null -w '%{http_code}\n' "$SITE/api/trips"   # 401 without a session; 503 = storage failure
```

Worker logs show `SkipperCast request failed` with `type: "dependency"` for storage errors:

```bash
npx --yes wrangler@4.142.0 tail skippercast --format pretty --status error
```

## Diagnose (in order)

Work from an empty directory (so Wrangler ignores the placeholder id in the repository's `wrangler.jsonc`) with the owner's credentials:

```bash
cd "$(mktemp -d)"
export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=...
W="npx --yes wrangler@4.142.0"
```

1. **Is D1 up?** Check cloudflarestatus.com, then `$W d1 info skippercast`. A platform outage with intact data needs no restore: wait, keep the incident open, verify afterwards.
2. **What is in it now?** Copy the SQL between the `d1-restore:counts` markers below, exactly, into a local `restore-counts.sql`, then:
   ```bash
   $W d1 execute skippercast --remote --command "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
   $W d1 execute skippercast --remote --file restore-counts.sql
   $W d1 execute skippercast --remote --command "SELECT id, name, applied_at FROM d1_migrations ORDER BY id"
   ```
   The table list must be the inventory plus SQLite's and Cloudflare's internal tables (`sqlite_*`, `_cf_*`); the counts query returns one row per inventory table. Save all three outputs with the incident notes.
3. **When did it go wrong?** Match the damage to a deploy (Actions → *Deploy to Cloudflare* run times, or `$W deployments list --name skippercast`) or to a manual command. Pick the restore time: the last minute before the damage.
4. **Save the current point first,** so the restore itself can be undone:
   ```bash
   $W d1 time-travel info skippercast --json | tee "before-restore-$(date -u +%Y%m%dT%H%M%SZ).json"
   ```
   Keep the printed `bookmark`.

The counts query is the one complete count check. Run it for Diagnose, for the scratch rehearsal and for Verify, and compare each result only with a saved result from the same recovery point. A trips count alone proves nothing about the other tables, and counts from different recovery points are not expected to be equal.

<!-- d1-restore:counts:start -->
```sql
SELECT 'trips' AS table_name, COUNT(*) AS row_count FROM trips
UNION ALL SELECT 'catch_log' AS table_name, COUNT(*) AS row_count FROM catch_log
UNION ALL SELECT 'saved_spots' AS table_name, COUNT(*) AS row_count FROM saved_spots
UNION ALL SELECT 'bar_reports' AS table_name, COUNT(*) AS row_count FROM bar_reports
UNION ALL SELECT 'truth_checks' AS table_name, COUNT(*) AS row_count FROM truth_checks
UNION ALL SELECT 'subscriptions' AS table_name, COUNT(*) AS row_count FROM subscriptions
UNION ALL SELECT 'alert_events' AS table_name, COUNT(*) AS row_count FROM alert_events
UNION ALL SELECT 'delivery_receipts' AS table_name, COUNT(*) AS row_count FROM delivery_receipts
UNION ALL SELECT 'trip_message' AS table_name, COUNT(*) AS row_count FROM trip_message
UNION ALL SELECT 'trip_remedy' AS table_name, COUNT(*) AS row_count FROM trip_remedy
UNION ALL SELECT 'free_trip' AS table_name, COUNT(*) AS row_count FROM free_trip
UNION ALL SELECT 'offer_answer' AS table_name, COUNT(*) AS row_count FROM offer_answer
UNION ALL SELECT 'safety_stop' AS table_name, COUNT(*) AS row_count FROM safety_stop
UNION ALL SELECT 'safety_check' AS table_name, COUNT(*) AS row_count FROM safety_check
UNION ALL SELECT 'safety_test' AS table_name, COUNT(*) AS row_count FROM safety_test
UNION ALL SELECT 'comfort_feedback' AS table_name, COUNT(*) AS row_count FROM comfort_feedback
UNION ALL SELECT 'request_limits' AS table_name, COUNT(*) AS row_count FROM request_limits
UNION ALL SELECT 'users' AS table_name, COUNT(*) AS row_count FROM users
UNION ALL SELECT 'passkeys' AS table_name, COUNT(*) AS row_count FROM passkeys
UNION ALL SELECT 'sessions' AS table_name, COUNT(*) AS row_count FROM sessions
UNION ALL SELECT 'auth_challenges' AS table_name, COUNT(*) AS row_count FROM auth_challenges
UNION ALL SELECT 'account_email' AS table_name, COUNT(*) AS row_count FROM account_email
UNION ALL SELECT 'port_news' AS table_name, COUNT(*) AS row_count FROM port_news
UNION ALL SELECT 'email' AS table_name, COUNT(*) AS row_count FROM email
UNION ALL SELECT 'email_bounce' AS table_name, COUNT(*) AS row_count FROM email_bounce
UNION ALL SELECT 'email_sweep' AS table_name, COUNT(*) AS row_count FROM email_sweep
UNION ALL SELECT 'email_stop' AS table_name, COUNT(*) AS row_count FROM email_stop
UNION ALL SELECT 'email_stopped_by' AS table_name, COUNT(*) AS row_count FROM email_stopped_by
UNION ALL SELECT 'email_restore' AS table_name, COUNT(*) AS row_count FROM email_restore
UNION ALL SELECT 'billing_refund' AS table_name, COUNT(*) AS row_count FROM billing_refund
UNION ALL SELECT 'billing_dispute' AS table_name, COUNT(*) AS row_count FROM billing_dispute
UNION ALL SELECT 'billing_item' AS table_name, COUNT(*) AS row_count FROM billing_item
UNION ALL SELECT 'billing_news' AS table_name, COUNT(*) AS row_count FROM billing_news
UNION ALL SELECT 'billing_stop' AS table_name, COUNT(*) AS row_count FROM billing_stop
UNION ALL SELECT 'billing_turn' AS table_name, COUNT(*) AS row_count FROM billing_turn
UNION ALL SELECT 'billing_off' AS table_name, COUNT(*) AS row_count FROM billing_off
UNION ALL SELECT 'plan_order' AS table_name, COUNT(*) AS row_count FROM plan_order
UNION ALL SELECT 'plan_consent' AS table_name, COUNT(*) AS row_count FROM plan_consent
UNION ALL SELECT 'plan_stop' AS table_name, COUNT(*) AS row_count FROM plan_stop
UNION ALL SELECT 'plan_lapse' AS table_name, COUNT(*) AS row_count FROM plan_lapse
UNION ALL SELECT 'plan_link' AS table_name, COUNT(*) AS row_count FROM plan_link
UNION ALL SELECT 'plan_message' AS table_name, COUNT(*) AS row_count FROM plan_message
UNION ALL SELECT 'visit_total' AS table_name, COUNT(*) AS row_count FROM visit_total
UNION ALL SELECT 'visit_way' AS table_name, COUNT(*) AS row_count FROM visit_way
UNION ALL SELECT 'score_day' AS table_name, COUNT(*) AS row_count FROM score_day
UNION ALL SELECT 'email_links' AS table_name, COUNT(*) AS row_count FROM email_links
UNION ALL SELECT 'weekend_email' AS table_name, COUNT(*) AS row_count FROM weekend_email
UNION ALL SELECT 'weekend_text' AS table_name, COUNT(*) AS row_count FROM weekend_text
UNION ALL SELECT 'weekend_sent' AS table_name, COUNT(*) AS row_count FROM weekend_sent
UNION ALL SELECT 'terms_acceptance' AS table_name, COUNT(*) AS row_count FROM terms_acceptance
UNION ALL SELECT 'kept_records' AS table_name, COUNT(*) AS row_count FROM kept_records
UNION ALL SELECT 'incident_holds' AS table_name, COUNT(*) AS row_count FROM incident_holds
UNION ALL SELECT 'job_state' AS table_name, COUNT(*) AS row_count FROM job_state
UNION ALL SELECT 'feed_lease' AS table_name, COUNT(*) AS row_count FROM feed_lease
UNION ALL SELECT 'feed_hosts' AS table_name, COUNT(*) AS row_count FROM feed_hosts
UNION ALL SELECT 'feed_host_calls' AS table_name, COUNT(*) AS row_count FROM feed_host_calls
UNION ALL SELECT 'advisor_contacts' AS table_name, COUNT(*) AS row_count FROM advisor_contacts
UNION ALL SELECT 'advisor_boats' AS table_name, COUNT(*) AS row_count FROM advisor_boats
UNION ALL SELECT 'advisor_crew' AS table_name, COUNT(*) AS row_count FROM advisor_crew
UNION ALL SELECT 'advisor_messages' AS table_name, COUNT(*) AS row_count FROM advisor_messages
UNION ALL SELECT 'advisor_media' AS table_name, COUNT(*) AS row_count FROM advisor_media
UNION ALL SELECT 'advisor_reports' AS table_name, COUNT(*) AS row_count FROM advisor_reports
UNION ALL SELECT 'advisor_report_edits' AS table_name, COUNT(*) AS row_count FROM advisor_report_edits
UNION ALL SELECT 'advisor_reviews' AS table_name, COUNT(*) AS row_count FROM advisor_reviews
UNION ALL SELECT 'advisor_review_events' AS table_name, COUNT(*) AS row_count FROM advisor_review_events
UNION ALL SELECT 'advisor_trip_outcomes' AS table_name, COUNT(*) AS row_count FROM advisor_trip_outcomes
UNION ALL SELECT 'advisor_rules' AS table_name, COUNT(*) AS row_count FROM advisor_rules
UNION ALL SELECT 'advisor_daily_answers' AS table_name, COUNT(*) AS row_count FROM advisor_daily_answers
UNION ALL SELECT 'advisor_posts' AS table_name, COUNT(*) AS row_count FROM advisor_posts
UNION ALL SELECT 'advisor_post_stats' AS table_name, COUNT(*) AS row_count FROM advisor_post_stats
UNION ALL SELECT 'fleet_operators' AS table_name, COUNT(*) AS row_count FROM fleet_operators
UNION ALL SELECT 'fleet_vessels' AS table_name, COUNT(*) AS row_count FROM fleet_vessels
UNION ALL SELECT 'fleet_vessel_facts' AS table_name, COUNT(*) AS row_count FROM fleet_vessel_facts
UNION ALL SELECT 'fleet_aliases' AS table_name, COUNT(*) AS row_count FROM fleet_aliases
UNION ALL SELECT 'fleet_offerings' AS table_name, COUNT(*) AS row_count FROM fleet_offerings
UNION ALL SELECT 'fleet_departures' AS table_name, COUNT(*) AS row_count FROM fleet_departures
UNION ALL SELECT 'fleet_reviews' AS table_name, COUNT(*) AS row_count FROM fleet_reviews
UNION ALL SELECT 'fleet_changes' AS table_name, COUNT(*) AS row_count FROM fleet_changes
UNION ALL SELECT 'fleet_outreach' AS table_name, COUNT(*) AS row_count FROM fleet_outreach
UNION ALL SELECT 'fleet_link_clicks' AS table_name, COUNT(*) AS row_count FROM fleet_link_clicks
UNION ALL SELECT 'fleet_page_requests' AS table_name, COUNT(*) AS row_count FROM fleet_page_requests
UNION ALL SELECT 'fleet_runs' AS table_name, COUNT(*) AS row_count FROM fleet_runs
UNION ALL SELECT 'fleet_ais_watch' AS table_name, COUNT(*) AS row_count FROM fleet_ais_watch
UNION ALL SELECT 'fleet_trips' AS table_name, COUNT(*) AS row_count FROM fleet_trips
UNION ALL SELECT 'fleet_segments' AS table_name, COUNT(*) AS row_count FROM fleet_segments
UNION ALL SELECT 'fleet_events' AS table_name, COUNT(*) AS row_count FROM fleet_events
UNION ALL SELECT 'fleet_aggregates' AS table_name, COUNT(*) AS row_count FROM fleet_aggregates
UNION ALL SELECT 'fleet_segment_labels' AS table_name, COUNT(*) AS row_count FROM fleet_segment_labels
UNION ALL SELECT 'fleet_ais_hours' AS table_name, COUNT(*) AS row_count FROM fleet_ais_hours
UNION ALL SELECT 'fleet_trip_reports' AS table_name, COUNT(*) AS row_count FROM fleet_trip_reports
UNION ALL SELECT 'fleet_do_not_collect' AS table_name, COUNT(*) AS row_count FROM fleet_do_not_collect
UNION ALL SELECT 'fleet_erasures' AS table_name, COUNT(*) AS row_count FROM fleet_erasures
UNION ALL SELECT 'fleet_erasure_jobs' AS table_name, COUNT(*) AS row_count FROM fleet_erasure_jobs
UNION ALL SELECT 'fleet_legal_holds' AS table_name, COUNT(*) AS row_count FROM fleet_legal_holds
UNION ALL SELECT 'd1_migrations' AS table_name, COUNT(*) AS row_count FROM d1_migrations;
```
<!-- d1-restore:counts:end -->

## Fix

Prefer the least destructive option that works.

**A. Forward fix (bad data from a migration, schema otherwise fine).** Write a corrective migration in a PR (`pnpm run db:generate` after editing `db/schema.ts`, or a hand-written SQL file in `drizzle/` with its journal entry). Never edit a migration that has already been applied.

### Before restoring any copy

For **B**, **C** and **Rollback**, isolate the destination from all readers, writers, scheduled work and outbound delivery first. Quarantine pending deliveries. Verify isolation. After the last write, preserve the original rollback bookmark and capture the latest one separately. Save current state. Keep independent records and comparison files access-restricted. Keep it closed through [privacy reconciliation](#privacy-after-any-restore) and verification. A database rollback can also revive deleted records. On a hosted restore require equivalent isolation and confirmation from the platform owner.

The owner needs a complete, independent record of deletions, revocations and redactions from the earliest possible snapshot time through reopening. Include requests already pending at the snapshot. For a damaged database, preserve a trustworthy current comparison outside the restore target before overwriting anything. Where current state is incomplete, require an independent record covering the gap. Include self-service actions, mailbox notices, moderation, provider removals and expiry. An old mailbox or row counts alone cannot provide this history. The Worker has no comprehensive deletion journal.

Never select a deploy export that has reached its 90-day deadline. If isolation or coverage is missing, stop before restoring. Use a forward fix or recover only independently verified nonpersonal data. Never put unknown personal data back into service. Do not rely on a public notice or on people repeating their requests.

**B. Time Travel restore in place.** Restores the whole database, including `d1_migrations`, to the chosen point:

```bash
$W d1 time-travel restore skippercast --timestamp 2026-09-28T17:05:00Z    # RFC 3339 or Unix seconds
# or, with the bookmark logged by a deploy (after PR #26):
$W d1 time-travel restore skippercast --bookmark <bookmark>
```

If the restore point is before a migration that the deployed Worker needs, roll the Worker back to the matching version as well (`$W versions list --name skippercast`, then `$W rollback <version-id> --name skippercast --message "match D1 restore"`), or redeploy after re-applying migrations.

**C. Restore from an export (outside the Time Travel window; after PR #26).** The owner alone runs this. The export contains `CREATE TABLE` statements for every table, so every existing table must be dropped first; a table left behind makes its `CREATE` fail part way through the load. The drop list below is the clear list for the whole database, in an order that removes dependent rows before their parents, and it is the only list to use: never build `DROP` statements from `sqlite_master`, never skip a table and never turn off foreign-key enforcement. If a future real foreign key stops this order working, the scratch rehearsal fails: revise the documented order, do not work around it.

<!-- d1-restore:clear:start -->
```sql
DROP TABLE IF EXISTS advisor_post_stats;
DROP TABLE IF EXISTS advisor_posts;
DROP TABLE IF EXISTS advisor_report_edits;
DROP TABLE IF EXISTS advisor_review_events;
DROP TABLE IF EXISTS advisor_trip_outcomes;
DROP TABLE IF EXISTS advisor_reviews;
DROP TABLE IF EXISTS advisor_reports;
DROP TABLE IF EXISTS advisor_crew;
DROP TABLE IF EXISTS advisor_media;
DROP TABLE IF EXISTS advisor_messages;
DROP TABLE IF EXISTS advisor_rules;
DROP TABLE IF EXISTS advisor_daily_answers;
DROP TABLE IF EXISTS advisor_boats;
DROP TABLE IF EXISTS advisor_contacts;
DROP TABLE IF EXISTS fleet_trip_reports;
DROP TABLE IF EXISTS fleet_segment_labels;
DROP TABLE IF EXISTS fleet_events;
DROP TABLE IF EXISTS fleet_segments;
DROP TABLE IF EXISTS fleet_trips;
DROP TABLE IF EXISTS fleet_departures;
DROP TABLE IF EXISTS fleet_offerings;
DROP TABLE IF EXISTS fleet_vessel_facts;
DROP TABLE IF EXISTS fleet_aliases;
DROP TABLE IF EXISTS fleet_ais_watch;
DROP TABLE IF EXISTS fleet_link_clicks;
DROP TABLE IF EXISTS fleet_page_requests;
DROP TABLE IF EXISTS fleet_changes;
DROP TABLE IF EXISTS fleet_vessels;
DROP TABLE IF EXISTS fleet_outreach;
DROP TABLE IF EXISTS fleet_operators;
DROP TABLE IF EXISTS fleet_aggregates;
DROP TABLE IF EXISTS fleet_ais_hours;
DROP TABLE IF EXISTS fleet_runs;
DROP TABLE IF EXISTS fleet_reviews;
DROP TABLE IF EXISTS fleet_do_not_collect;
DROP TABLE IF EXISTS fleet_erasures;
DROP TABLE IF EXISTS fleet_erasure_jobs;
DROP TABLE IF EXISTS fleet_legal_holds;
DROP TABLE IF EXISTS delivery_receipts;
DROP TABLE IF EXISTS trip_message;
DROP TABLE IF EXISTS trip_remedy;
DROP TABLE IF EXISTS free_trip;
DROP TABLE IF EXISTS offer_answer;
DROP TABLE IF EXISTS safety_stop;
DROP TABLE IF EXISTS safety_check;
DROP TABLE IF EXISTS safety_test;
DROP TABLE IF EXISTS alert_events;
DROP TABLE IF EXISTS subscriptions;
DROP TABLE IF EXISTS trips;
DROP TABLE IF EXISTS catch_log;
DROP TABLE IF EXISTS saved_spots;
DROP TABLE IF EXISTS bar_reports;
DROP TABLE IF EXISTS truth_checks;
DROP TABLE IF EXISTS passkeys;
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS auth_challenges;
DROP TABLE IF EXISTS account_email;
DROP TABLE IF EXISTS email_links;
DROP TABLE IF EXISTS port_news;
DROP TABLE IF EXISTS email_bounce;
DROP TABLE IF EXISTS email;
DROP TABLE IF EXISTS email_sweep;
DROP TABLE IF EXISTS email_stop;
DROP TABLE IF EXISTS email_stopped_by;
DROP TABLE IF EXISTS email_restore;
DROP TABLE IF EXISTS billing_refund;
DROP TABLE IF EXISTS billing_dispute;
DROP TABLE IF EXISTS billing_item;
DROP TABLE IF EXISTS billing_news;
DROP TABLE IF EXISTS billing_stop;
DROP TABLE IF EXISTS billing_turn;
DROP TABLE IF EXISTS billing_off;
DROP TABLE IF EXISTS plan_order;
DROP TABLE IF EXISTS plan_consent;
DROP TABLE IF EXISTS plan_stop;
DROP TABLE IF EXISTS plan_lapse;
DROP TABLE IF EXISTS plan_link;
DROP TABLE IF EXISTS plan_message;
DROP TABLE IF EXISTS visit_total;
DROP TABLE IF EXISTS visit_way;
DROP TABLE IF EXISTS score_day;
DROP TABLE IF EXISTS weekend_email;
DROP TABLE IF EXISTS weekend_text;
DROP TABLE IF EXISTS weekend_sent;
DROP TABLE IF EXISTS terms_acceptance;
DROP TABLE IF EXISTS kept_records;
DROP TABLE IF EXISTS incident_holds;
DROP TABLE IF EXISTS users;
DROP TABLE IF EXISTS comfort_feedback;
DROP TABLE IF EXISTS request_limits;
DROP TABLE IF EXISTS job_state;
DROP TABLE IF EXISTS feed_lease;
DROP TABLE IF EXISTS feed_hosts;
DROP TABLE IF EXISTS feed_host_calls;
DROP TABLE IF EXISTS d1_migrations;
```
<!-- d1-restore:clear:end -->

**Before production is cleared, all of these must hold.** If any does not, or if the production table list shows a table the inventory does not name, or the inventory names a table the export does not create, print and obey:

> **STOP: schema or counts do not match the reviewed restore; do not clear production.**

There is no automatic remediation and no "ignore the extra table" step: escalate to the owner's review, fix the runbook or choose another recovery point.

1. A verified pre-restore bookmark after the last write and a current confidential export of production (`$W d1 export skippercast --remote --output current-before-restore.sql`) exist.
2. The export's source revision is known (`<stamp>-<commit>` in its name), its `d1_migrations` rows match the migration journal (`drizzle/meta/_journal.json`) at that commit, and the deployed Worker version matches that journal (see B).
3. The table inventory is known: the production table list from Diagnose step 2 is the inventory plus internal tables, and every table the export creates is in the inventory.
4. Writers and cron are quiet for the whole clear-and-load: the Worker's scheduled handler, the fleet activity and heartbeat pushes, the Text Advisor webhooks and any Actions job that calls the job endpoints are paused, and `wrangler tail` shows no writing requests.
5. The scratch rehearsal below ran with the same files and its counts were reviewed and saved.

**Rehearse in a scratch database first,** the same clear, import and count sequence you will run on production, on a scratch database the owner creates for this and that already holds the tables, not an empty one:

```bash
$W r2 object get "skippercast-backups/d1/<stamp>-<commit>.sql" --remote --file restore.sql
$W d1 create skippercast-restore-check
$W d1 execute skippercast-restore-check --remote --file restore.sql --yes              # first load: the scratch now holds every table
$W d1 execute skippercast-restore-check --remote --file restore-counts.sql            # save as expected-counts.txt and review it
$W d1 execute skippercast-restore-check --remote --yes --file restore-clear.sql       # the clear block above, copied exactly
$W d1 execute skippercast-restore-check --remote --yes --file restore.sql             # must load with no "already exists" error
$W d1 execute skippercast-restore-check --remote --file restore-counts.sql            # must equal expected-counts.txt row for row
```

`restore-counts.sql` and `restore-clear.sql` are the text between the markers above, copied as is. If the second load reports that a table already exists, a table is missing from the clear list: STOP as above. Delete the scratch database only after the owner has read the counts.

When the rehearsal passes and every condition above holds, load the export into production. The verified pre-restore bookmark undoes this if anything fails:

```bash
$W d1 execute skippercast --remote --yes --file restore-clear.sql
$W d1 execute skippercast --remote --yes --file restore.sql
$W d1 execute skippercast --remote --file restore-counts.sql
$W d1 delete skippercast-restore-check
# Keep the confidential comparison until reconciliation and verification are complete.
```

Before processing any removals, production counts must match `expected-counts.txt` row for row. On any difference, stop and follow Rollback. Keep access closed.

Never attach an export to an issue, a PR or a workflow artifact, and delete local copies when done: the repository is public and the export holds users' accounts, trips, catch logs, saved spots, advisor messages and push endpoints.

### Privacy after any restore

Complete these steps under isolation, including after Time Travel or undo. Use only approved owner procedures against the isolated target. Never connect a rehearsal to live media or delivery services.

1. Start from the recovered table counts before applying privacy changes. For Time Travel, verify the chosen point and migration history and record the isolated counts. If the old schema cannot support the current removal procedures, stop and obtain a reviewed way to apply them before continuing. Compare each restored table against trustworthy current state by owner, stable record identity, relationships and field values. An absent row, revoked permission, removed link, cleared field or change of owner needs a decision even if counts match. Reconcile later changes and requests up to the cutover. Reject ambiguous matches. Preserve later redactions and withdrawals.
2. Reapply every confirmed removal in scope. For accounts use the full batch of `DELETE /api/privacy` (`server/records.ts` `deleteAccount`), including dependent rows and the authentication statements. For individual removals follow the matching owner-scoped operations for trips and dependent alerts and receipts (`DELETE /api/trips`), private logs (`DELETE /api/catch-log/:id`), spots (`DELETE /api/spots/:id`), subscriptions (`DELETE /api/subscription`) and passkeys. Check for broken links against the independent record. For example, a delivery receipt whose alert is missing can survive the standard account batch. Resolve these exceptions individually. Revoke restored sessions and challenges. Do not reactivate old delivery permissions.
3. Reapply chat, photo and [former texting removals](#former-texting-test-inventory), including [notices about minors](#a-notice-about-someone-under-18). Check message content, attached files, links, report text, captions, moderation copies, caches, exports and pending jobs. `forgetContact` can leave detached reports and posts. Verify other stores and recipients separately. D1 does not restore media objects or retract messages. Do not reconnect deleted media or retry past sends.
   **Erased charter boats** come back with an old copy, and the list that recognises them does not. `fleet/do-not-collect.json` in the `ADVISOR_MEDIA` bucket and `<FLEET_VAR>/<REGION>/do-not-collect.json` on the box hold the list. Never restore or delete either together with D1. When the restored database is connected, the Worker compares the two before the first page, API answer, queue message or scheduled job that can show or send anything about a boat: it erases those boats again, opens new jobs for the other stores and then puts the missing entries back. A boat whose operator has another boat under a legal demand is hidden instead, and its line waits for the lawyer. While it is hidden no post that names it is published, also not one of the boat under the demand: that post stays as it is, and the line says which. Texts of others are searched as in an erase, also when the old copy has no row of the boat itself; what cannot be settled (a record under a demand, a text somebody goes on changing, words that can be something else) keeps a line open. If it cannot read the copy or a step fails, those pages answer 503 and the next request or cron run tries again; the row `fleet.erase.sweep` in `job_state` says that this is still under way, so never delete it by hand. Afterwards check in the admin's *Erased boats* list that each one is there again and finishes. If the box itself is restored from a backup, first let one `fleet-ais` job fetch the list, then run `python -m skippercast.fleet erase --region CA --all` there. Start the listener and the other timers after that.
4. Apply the current retention rules in `server/trips.ts` and `server/advisor/retention.ts` under isolation. Do not start delivery jobs to trigger cleanup. Repeat bounded passes until there is no eligible backlog. Verify expired data and every affected record, relation and copy are absent or correctly redacted. Check for new requests again before opening.
5. Reconcile the original counts with the reviewed changes by table. Save the resulting expected counts privately for Verify. Record only the window, aggregate actions and verification result in the incident. If any action or interval remains unverified, keep the target offline and escalate to the owner.

### Paid plans after any restore

A restore undoes every cancel and our own end of the service, and Stripe undoes nothing. Work under the same isolation, in this order. The cancels come first: only after them may the billing module's stop be lifted.

The steps are calls to `POST /api/plans/restored`, made by a signed-in admin from the site's own origin while access is still isolated, as with the probe in [Verify](#verify). `restored_to` is the restore point in UTC, the same in every call. If it turns out to be too late, first stop every call that sends `"read": true`, also another admin's: it would go on reading, and could lift the stop before the cancels of the added time are entered. Then begin again at step 1 with the earlier one, and send the notes from there on. Everything goes on standing still. Without Stripe's secrets there is nothing to do here: the answer is 409. A 404 means that you aren't signed in as an admin, or that both `FLEET_ENABLED` and `TEXT_ADVISOR_ENABLED` are off.

1. Before anything else runs, send `{"restored_to": "<restore point>", "notes": []}`. It sets the billing module's stop: nothing is charged or refunded, and `server/renewal.ts` decides nothing about a renewal while it stands.
2. Read the log outside the database (`plugs.noteStop` in `server/trip-plugs.ts`) from the restore point on, and send each note in the same call as in step 1, up to 20 at a time: `"notes": [{"who": "plan:<order>", "at": <milliseconds>}]`. It is safe to send one twice. If one is refused, the answer names it and nothing of that call was done: mend it and send them all again. Add by hand every stop that the owner was told "could not be noted outside the database". If the log can't be read to its end, stop here: the next step would let a cancelled renewal be charged.
3. Two minutes after step 1 or later, send `{"restored_to": "<restore point>", "read": true}` again and again until it answers `"done": true`. Each call reads as much of Stripe as one run may, and the next goes on there. The stop is lifted at that moment, so nothing can be added between the two. Look up each id under `unmatched` in Stripe. A call after the last one answers 409 and changes nothing. If `done` stays false for long, look whether Stripe answers. Once the timer runs, the owner is told of a stop that is older than an hour. Refunds and chargebacks since the copy come back from Stripe here, and stop their renewals too.
4. Let the timer run. A year that was paid since the copy is made again from the payment. It covers, or all of it goes back if the renewal was over before it was paid. Nobody is charged twice.

## Verify

1. Run `restore-counts.sql` (Diagnose step 2): every inventory table is present, the counts equal the expected counts after privacy reconciliation, and `d1_migrations` lists every migration in `drizzle/meta/_journal.json`.
2. Migrations are in step with the repository (run at the repository root with a generated config; `wrangler.deploy.jsonc` is gitignored):
   ```bash
   DB_ID=$($W d1 list --json | python3 -c "import json,sys; print(next(r.get('uuid') or r.get('database_id') for r in json.load(sys.stdin) if r.get('name')=='skippercast'))")
   sed "s/00000000-0000-0000-0000-000000000000/$DB_ID/" wrangler.jsonc > wrangler.deploy.jsonc
   npx --yes wrangler@4.142.0 d1 migrations list skippercast --remote --config wrangler.deploy.jsonc   # expect no pending migrations
   ```
3. With access still isolated, use an owner-only probe of `/api/session`. Confirm HTTP 200 and no new dependency errors, without recording session details. If an isolated probe is unavailable, keep access closed.

After successful verification, reconcile any final arrivals. If any action or evidence changed, repeat reconciliation and verification. Only then can the owner reopen access. Remove the local working copies, including the comparison export, under the approved cleanup procedure. Keep only the minimum incident record.

## Rollback

Apply [the isolation and coverage rules](#before-restoring-any-copy) first. Undo a restore with the retained bookmark for the last verified pre-restore state: `$W d1 time-travel restore skippercast --bookmark <that bookmark>`. Repeat [privacy reconciliation](#privacy-after-any-restore) and Verify before restoring access.

## Escalate

- ChatGPT Sites database: the Sites platform support channel; the owner holds that account.
- Cloudflare D1 platform issues: Cloudflare support.
- Any exposure of one person's records to another, or loss of personal data: SEV1; the owner decides on user notification with counsel (California breach-notification rules may apply).

## Postmortem

Always required. Use the [postmortem template](../incident-response.md#postmortem-template).
