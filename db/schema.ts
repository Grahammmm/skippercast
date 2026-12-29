import {sql} from 'drizzle-orm';
import {customType, sqliteTable, text, integer, real, index, uniqueIndex, primaryKey, check} from 'drizzle-orm/sqlite-core';

export const trips=sqliteTable('trips',{
  id:text('id').primaryKey(), owner:text('owner').notNull(), region:text('region').notNull(),
  point:text('point').notNull(), species:text('species').notNull(), date:text('date').notNull(),
  startHour:integer('start_hour').notNull(),endHour:integer('end_hour').notNull(),
  // The skipper's own limits, 0027: null = he set none, so it is never judged. No wind, gust or sea limit: numbers only. Chop is for trips with a travel_mode.
  windLimit:real('wind_limit'),gustLimit:real('gust_limit'),seaLimit:real('sea_limit'),chopLimit:real('chop_limit'),
  enabled:integer('enabled').notNull().default(1), createdAt:text('created_at').notNull(),
  lastAssessment:text('last_assessment'),finalDeliveredAt:text('final_delivered_at'),
  // Saved boat when the trip was saved (dist/boat-handling.js factors); null = reference boat.
  boatName:text('boat_name'),boatSea:real('boat_sea'),boatWind:real('boat_wind'),boatChopPeriod:real('boat_chop_period'),
  // Feet, for the length a Coast Guard restriction names (server/bar-report.ts); null = not given, so every length counts.
  boatLengthFt:real('boat_length_ft'),
  // The planned trip (server/trips.ts validateTripPlan): where it launches, the
  // target species beyond the primary one, and the JSON plan of spots, legs, the
  // window and the exports taken. Null on trips saved before the planner.
  launchPoint:text('launch_point'),targets:text('targets'),plan:text('plan'),
  status:text('status').notNull().default('planned'),updatedAt:text('updated_at'),
  // 0026: how they go (web/trip-form.ts TRAVEL_MODES). Kayak, shore and dive trips read the beach zones too; null = not asked.
  travelMode:text('travel_mode'),
  // 0027: the local hour of the morning message, before launch; from 7 pm on it may be the evening before (web/trip-form.ts morningDay). Null = not asked.
  morningHour:integer('morning_hour'),
  // 0028: the random id of the trip's page, /t/<id> (server/trip-page.ts). Made when a link is first asked for.
  pageId:text('page_id'),
  // 0028: the forecast numbers and official warnings of the trip's hours, JSON, for the page once the trip is over (server/trip-kept.ts).
  pageKept:text('page_kept'),
  // 0029: when the date, hours, limits, launch or boat length last changed; null = never since created_at. A member's watch starts anew then (server/trip-members.ts).
  savedAt:text('saved_at'),
  // 0029 (K-10): the version of the terms its owner had ticked when he saved or last changed it; then its record stays four years (server/records.ts).
  // Null: saved before, so 90 days, as its owner was told.
  termsVersion:text('terms_version'),
},t=>[index('trip_owner').on(t.owner),index('trip_due').on(t.enabled,t.date),uniqueIndex('trip_page').on(t.pageId)]);
// BF-catch-log: the account's own private effort log (server/routes/catch-log.ts). A blank is a
// first-class outcome. Coordinates are private and never leave the owner's own routes, export included.
export const catchLog=sqliteTable('catch_log',{
  id:text('id').primaryKey(),owner:text('owner').notNull(),tripId:text('trip_id'),
  startedAt:text('started_at').notNull(),endedAt:text('ended_at'),method:text('method'),species:text('species'),
  outcome:text('outcome').notNull(),count:integer('count').notNull().default(0),
  lat:real('lat'),lon:real('lon'),note:text('note'),createdAt:text('created_at').notNull(),
},t=>[index('catch_log_owner').on(t.owner,t.startedAt)]);
// BF-saved-spots: the account's own private places (server/routes/spots.ts). Private is the only state:
// there is deliberately no visibility column. Never read by a public route, feed or preview.
export const savedSpots=sqliteTable('saved_spots',{
  id:text('id').primaryKey(),owner:text('owner').notNull(),name:text('name').notNull(),
  lat:real('lat').notNull(),lon:real('lon').notNull(),note:text('note'),createdAt:text('created_at').notNull(),
},t=>[index('saved_spots_owner').on(t.owner,t.createdAt)]);
// The Coast Guard's bar report, one row per bar (server/bar-report-read.ts): the newest report and the one whose
// restriction is in force, both JSON, whether the last file lacked our entry, and when our entry was last read.
export const barReports=sqliteTable('bar_reports',{
  bar:text('bar').primaryKey(),report:text('report'),restriction:text('restriction'),
  missing:integer('missing').notNull().default(0),readAt:text('read_at').notNull(),
  restrictionSince:integer('restriction_since'),restrictionSeen:integer('restriction_seen'),restrictionPast:text('restriction_past'),
});
export const subscriptions=sqliteTable('subscriptions',{
  id:text('id').primaryKey(),owner:text('owner').notNull(),endpoint:text('endpoint').notNull(),
  p256dh:text('p256dh').notNull(),auth:text('auth').notNull(),createdAt:text('created_at').notNull(),
},t=>[index('subscription_owner').on(t.owner),uniqueIndex('subscription_endpoint').on(t.endpoint)]);
export const events=sqliteTable('alert_events',{
  id:text('id').primaryKey(),tripId:text('trip_id').notNull(),owner:text('owner').notNull(),
  kind:text('kind').notNull(),message:text('message').notNull(),createdAt:text('created_at').notNull(),
  status:text('status').notNull().default('pending'),deliveredAt:text('delivered_at'),
},t=>[index('event_owner_date').on(t.owner,t.createdAt),index('event_status').on(t.status)]);
export const receipts=sqliteTable('delivery_receipts',{
  id:text('id').primaryKey(),eventId:text('event_id').notNull(),subscriptionId:text('subscription_id').notNull(),
  status:text('status').notNull(),attemptAt:text('attempt_at').notNull(),httpStatus:integer('http_status'),
},t=>[index('receipt_event').on(t.eventId)]);
// 0029: what members are told (server/trip-members.ts). A row is one try at one message, written before it is sent. push, email and text are
// 'open' (handed over, no answer yet), 'accepted', 'failed', 'held' (a text that waits for 5 am) or null (not by this way; all three: the check decided not to send it). email_id and text_id are the
// provider's own ids, for its receipts; no number and no address is kept here. sending: epoch ms, since when a check hands it over; null once the answers are
// written, or if there is nothing to hand over. found: what the message was built from, JSON; with it the trip's saved_at then, and in eve its date when that was after 6 pm the evening before. See server/records.ts for retention.
export const tripMessages=sqliteTable('trip_message',{
  id:text('id').primaryKey(),owner:text('owner').notNull(),tripId:text('trip_id').notNull(),
  key:text('key').notNull(),try:integer('try').notNull(),kind:text('kind').notNull(),at:integer('at').notNull(),
  push:text('push'),email:text('email'),text:text('text'),emailId:text('email_id'),textId:text('text_id'),
  segments:integer('segments').notNull(),found:text('found').notNull(),sending:integer('sending'),
},t=>[index('trip_message_owner').on(t.owner,t.at),index('trip_message_trip').on(t.tripId),index('trip_message_text').on(t.textId),index('trip_message_email').on(t.emailId)]);
// 0031 (K-11): the free first trip of an account (server/cover.ts). trip_id: the trip that holds it; the row stays when that trip goes. began_at: its first check; from then
// on it is used up. given: it was given again after a missed message, once. Only the deletion of the account removes the row.
export const freeTrips=sqliteTable('free_trip',{
  owner:text('owner').primaryKey(),tripId:text('trip_id').notNull(),beganAt:text('began_at'),given:integer('given').notNull(),
});
// 0031: "Not now" on the offer, once for a trip: no second card for it. why: one of a few words, or null. Goes with the account.
export const offerAnswers=sqliteTable('offer_answer',{
  owner:text('owner').notNull(),tripId:text('trip_id').notNull(),why:text('why'),at:text('at').notNull(),
},t=>[primaryKey({columns:[t.owner,t.tripId]})]);
// 0029: what a missed evening or morning message brings, once for each apology and in the same transaction as its row. K-12 acts on it and fills done_at.
export const tripRemedies=sqliteTable('trip_remedy',{
  id:text('id').primaryKey(),owner:text('owner').notNull(),tripId:text('trip_id').notNull(),remedy:text('remedy').notNull(),
  createdAt:text('created_at').notNull(),doneAt:text('done_at'),
  orderId:text('order_id'),
},t=>[index('trip_remedy_owner').on(t.owner),index('trip_remedy_open').on(t.owner).where(sql`done_at IS NULL`)]);
// 0030: the safety stop (server/trip-safety.ts). One row is one stop, and `open` its kind while it stands, so there is never a second one of a kind. A row is
// never deleted: a restart writes its cause and empties `open`. No table of the three holds an owner, only the trip's id.
export const safetyStops=sqliteTable('safety_stop',{
  id:text('id').primaryKey(),kind:text('kind').notNull(),open:text('open'),at:integer('at').notNull(),seen:text('seen').notNull(),tripId:text('trip_id'),setBy:text('set_by'),
  toldAt:integer('told_at'),told:integer('told').notNull().default(0),
  cause:text('cause'),restartedAt:integer('restarted_at'),restartedBy:text('restarted_by'),testId:text('test_id'),
},t=>[uniqueIndex('safety_stop_open').on(t.open)]);
// What a check found, once for each trip and thing: `fine`, `again` (too early to say), `cannot` (it could not be made) or `failed`.
export const safetyChecks=sqliteTable('safety_check',{
  id:text('id').primaryKey(),tripId:text('trip_id').notNull(),which:text('which').notNull(),state:text('state').notNull(),
  firstAt:integer('first_at').notNull(),at:integer('at').notNull(),seen:text('seen').notNull(),issued:text('issued'),sourceLate:integer('source_late'),stopId:text('stop_id'),
},t=>[index('safety_check_trip').on(t.tripId)]);
// One run of the staged tests, with the time each message arrived.
export const safetyTests=sqliteTable('safety_test',{
  id:text('id').primaryKey(),at:integer('at').notNull(),setBy:text('set_by').notNull(),passed:integer('passed').notNull(),arrived:text('arrived').notNull(),
});
export const feedback=sqliteTable('comfort_feedback',{
  id:text('id').primaryKey(),owner:text('owner').notNull(),region:text('region').notNull(),
  observedAt:text('observed_at').notNull(),rating:integer('rating').notNull(),context:text('context').notNull(),
},t=>[index('feedback_owner').on(t.owner)]);
export const limits=sqliteTable('request_limits',{
  id:text('id').primaryKey(),count:integer('count').notNull(),expiresAt:integer('expires_at').notNull(),
},t=>[index('limit_expires').on(t.expiresAt)]);

// SkipperCast accounts (passkeys only; no passwords or email). `owner` in the
// tables above holds users.id. Sessions and challenges store only what the
// server issued: sessions.id is sha256(token), never the cookie value.
export const users=sqliteTable('users',{
  id:text('id').primaryKey(),createdAt:text('created_at').notNull(),displayName:text('display_name'),
  // 'admin' or null. Set only by scripts/advisor/grant-admin.mjs; /api/session never
  // exposes it beyond is_admin (docs/plans/text-advisor/02-data-model.md).
  role:text('role'),
});
export const passkeys=sqliteTable('passkeys',{
  id:text('id').primaryKey(),userId:text('user_id').notNull(),publicKey:text('public_key').notNull(),
  counter:integer('counter').notNull().default(0),transports:text('transports'),
  createdAt:text('created_at').notNull(),lastUsedAt:text('last_used_at'),
},t=>[index('passkey_user').on(t.userId)]);
export const sessions=sqliteTable('sessions',{
  id:text('id').primaryKey(),userId:text('user_id').notNull(),createdAt:text('created_at').notNull(),
  expiresAt:integer('expires_at').notNull(),userAgent:text('user_agent'),
},t=>[index('session_user').on(t.userId),index('session_expires').on(t.expiresAt)]);
export const challenges=sqliteTable('auth_challenges',{
  id:text('id').primaryKey(),challenge:text('challenge').notNull(),kind:text('kind').notNull(),
  userId:text('user_id'),expiresAt:integer('expires_at').notNull(),
},t=>[uniqueIndex('challenge_value').on(t.challenge),index('challenge_expires').on(t.expiresAt)]);

// 0030 (K-09): sign-in by email link (server/email-sign-in.ts). An address belongs to one account and is here only once its link was used.
export const accountEmail=sqliteTable('account_email',{
  userId:text('user_id').primaryKey(),email:text('email').notNull(),verifiedAt:text('verified_at').notNull(),
},t=>[uniqueIndex('account_email_address').on(t.email)]);
// id is the sha256 of the link's token. user_id: the account the address is to be added to; null: sign in. Gone when used, or after 15 minutes.
export const emailLinks=sqliteTable('email_links',{
  id:text('id').primaryKey(),email:text('email').notNull(),userId:text('user_id'),expiresAt:integer('expires_at').notNull(),
},t=>[index('email_link_address').on(t.email),index('email_link_user').on(t.userId),index('email_link_expires').on(t.expiresAt)]);
// 0028: who ticked which version of the terms, with the box's words as shown (server/terms.ts, server/records.ts). When the account closes, account becomes a
// random id and closed_at is set, to the day and no finer; the row goes four years later.
// 0032: who wants to hear when a port is covered (server/port-news.ts). id is the token of the link in every letter. Address, port and time only.
export const portNews=sqliteTable('port_news',{
  id:text('id').primaryKey(),email:text('email').notNull(),port:text('port').notNull(),askedAt:text('asked_at').notNull(),confirmedAt:text('confirmed_at'),
},t=>[uniqueIndex('port_news_address').on(t.email,t.port)]);
// 0033: every email that was handed to Postmark, and what came back (server/shared/email, whose own 0001_email.sql says what each column means;
// server/email.ts joins it). No address and no word of an email: address_hash is a keyed hash. about: the trip_message row a trip's email belongs to.
export const emails=sqliteTable('email',{
  id:text('id').primaryKey(),kind:text('kind').notNull(),bulk:integer('bulk').notNull(),about:text('about'),addressHash:text('address_hash').notNull(),
  state:text('state').notNull().default('waiting'),kept:integer('kept').notNull().default(0),removedAt:integer('removed_at'),
  attempts:integer('attempts').notNull().default(0),triedAt:integer('tried_at'),dueAt:integer('due_at').notNull(),sentAt:integer('sent_at'),
  messageId:text('message_id'),problem:text('problem'),reportedAt:integer('reported_at'),
},t=>[uniqueIndex('email_message_id').on(t.messageId),index('email_by_state').on(t.state,t.dueAt),
  index('email_to_report').on(t.id).where(sql`problem IS NOT NULL AND reported_at IS NULL`),index('email_to_forget').on(t.id).where(sql`kept = 1`)]);
export const emailBounces=sqliteTable('email_bounce',{
  id:integer('id').primaryKey(),emailId:text('email_id').notNull().references(()=>emails.id),type:text('type').notNull(),at:integer('at').notNull(),
});
export const emailSweeps=sqliteTable('email_sweep',{
  stream:text('stream').primaryKey(),readTo:integer('read_to').notNull(),alertedAt:integer('alerted_at'),
  turn:integer('turn').notNull().default(0),swept:integer('swept').notNull().default(0),
});
// Addresses nothing is sent to any more, by their hash. A new address of the same person isn't among them.
export const emailStops=sqliteTable('email_stop',{
  addressHash:text('address_hash').notNull(),scope:text('scope').notNull(),reason:text('reason').notNull(),at:integer('at').notNull(),news:integer('news').notNull().default(0),
},t=>[primaryKey({columns:[t.addressHash,t.scope]}),check('email_stop_scope',sql`scope IN ('all', 'bulk')`)]);
// 0034: which bounce or complaint has stopped which address (0002_lift.sql of the module), so that one read twice doesn't stop a lifted one again.
export const emailStoppedBy=sqliteTable('email_stopped_by',{
  bounce:integer('bounce').notNull(),addressHash:text('address_hash').notNull(),scope:text('scope').notNull(),
},t=>[primaryKey({columns:[t.bounce,t.addressHash,t.scope]})]);
export const emailRestores=sqliteTable('email_restore',{
  onlyRow:integer('only_row').primaryKey(),number:integer('number').notNull(),beganAt:integer('began_at').notNull(),endedAt:integer('ended_at'),
},()=>[check('email_restore_one',sql`only_row = 1`)]);
// 0030: who ticked which version of the terms, with the box's words as shown (server/terms.ts). When the account closes, account becomes a
// random id and closed_at is set; the row goes four years later.
export const termsAcceptance=sqliteTable('terms_acceptance',{
  id:text('id').primaryKey(),account:text('account').notNull(),version:text('version').notNull(),words:text('words').notNull(),
  language:text('language').notNull(),acceptedAt:text('accepted_at').notNull(),closedAt:text('closed_at'),
},t=>[uniqueIndex('terms_account_version').on(t.account,t.version),index('terms_closed').on(t.closedAt)]);
// 0034: the Thursday weekend letter (server/weekend.ts). A row of weekend_email is one tick of the box, with its words as shown; ended_at: unticked, or taken
// off by the link. No address: that is account_email's. When the account closes, account becomes a random id, and the row goes four years later.
// unnoted: the removal log didn't take the untick yet, and whether Graham was told so.
export const weekendEmails=sqliteTable('weekend_email',{
  id:text('id').primaryKey(),account:text('account').notNull(),port:text('port').notNull(),language:text('language').notNull(),version:text('version').notNull(),
  words:text('words').notNull(),agreedAt:text('agreed_at').notNull(),endedAt:text('ended_at'),closedAt:text('closed_at'),unnoted:text('unnoted'),
},t=>[uniqueIndex('weekend_email_account').on(t.account).where(sql`ended_at IS NULL`),index('weekend_email_port').on(t.port,t.account).where(sql`ended_at IS NULL`),index('weekend_email_closed').on(t.closedAt)]);
// What waits for Graham's yes, by number: the words of the letter (kind words), and each letter of a week with something posted (kind week). Nothing about people.
// The words stand here once for each wording; of the letters the highest number counts, and server/weekend.ts writes one only after the number it has read.
export const weekendTexts=sqliteTable('weekend_text',{
  number:integer('number').primaryKey({autoIncrement:true}),kind:text('kind').notNull(),week:text('week').notNull(),port:text('port').notNull(),
  posted:text('posted').notNull(),forecastAt:integer('forecast_at').notNull(),oldestRun:integer('oldest_run').notNull(),letters:text('letters').notNull(),
  madeAt:integer('made_at').notNull(),toldAt:integer('told_at'),approvedAt:integer('approved_at'),
},t=>[uniqueIndex('weekend_text_words').on(t.posted).where(sql`kind='words'`)]);
// Who had the letter of which week (its Thursday): one each, whatever becomes of the port, the address or the tick. number: the text Graham released, if it waited.
export const weekendSent=sqliteTable('weekend_sent',{
  account:text('account').notNull(),week:text('week').notNull(),port:text('port').notNull(),number:integer('number'),at:integer('at').notNull(),
},t=>[primaryKey({columns:[t.account,t.week]}),index('weekend_sent_at').on(t.at)]);

// 0029 (K-10): what stays of a deleted trip or a closed account, and earlier attempts at a message that was tried again (server/records.ts). account: the owner while he has the account, then the closed
// account's random id. source: the table the row was in; body: what is kept of it, JSON. Read only by the owner's export and by the admin's hold.
export const keptRecords=sqliteTable('kept_records',{
  id:text('id').primaryKey(),account:text('account').notNull(),tripId:text('trip_id').notNull(),source:text('source').notNull(),
  body:text('body').notNull(),keepUntil:text('keep_until').notNull(),
},t=>[index('kept_account').on(t.account),index('kept_trip').on(t.tripId),index('kept_until').on(t.keepUntil)]);
// 0029: an admin's hold on a trip or an account (server/incident-holds.ts). While lifted_at is null no record of it is deleted.
export const incidentHolds=sqliteTable('incident_holds',{
  id:text('id').primaryKey(),tripId:text('trip_id'),account:text('account'),reason:text('reason').notNull(),
  setBy:text('set_by').notNull(),setAt:text('set_at').notNull(),liftedBy:text('lifted_by'),liftedAt:text('lifted_at'),liftReason:text('lift_reason'),
},t=>[index('hold_trip').on(t.tripId),index('hold_account').on(t.account)]);
// 0033: payments through Stripe's hosted pages. The SQL is the billing module's own, unchanged (server/billing/COPY.md), and says what each column means.
// Ids, amounts, times and results only. billing_news also dates a payment and a chargeback (server/coverage.ts), so it is never pruned.
export const billingItem=sqliteTable('billing_item',{
  id:text('id').primaryKey(),orderId:text('order_id').notNull(),kind:text('kind').notNull(),amount:integer('amount').notNull(),currency:text('currency').notNull(),
  state:text('state').notNull(),attempt:integer('attempt').notNull().default(1),tries:integer('tries').notNull().default(1),triedAt:integer('tried_at').notNull(),
  request:text('request'),closesAt:integer('closes_at'),holdUntil:integer('hold_until'),givenBack:integer('given_back').notNull().default(0),
  sessionId:text('session_id').unique(),paymentId:text('payment_id').unique(),customerId:text('customer_id'),methodId:text('method_id'),url:text('url'),problem:text('problem'),
},t=>[uniqueIndex('billing_one_page').on(t.orderId).where(sql`kind <> 'charge' AND (state IN ('asking', 'open', 'pending') OR (kind = 'pay' AND state = 'paid'))`),
  index('billing_item_by_order').on(t.orderId),index('billing_item_by_state').on(t.state)]);
export const billingRefund=sqliteTable('billing_refund',{
  id:text('id').primaryKey(),itemId:text('item_id').notNull().references(()=>billingItem.id),amount:integer('amount').notNull(),state:text('state').notNull(),
  triedAt:integer('tried_at').notNull().default(0),refundId:text('refund_id').unique(),problem:text('problem'),
},t=>[index('billing_refund_by_item').on(t.itemId),index('billing_refund_by_state').on(t.state)]);
export const billingDispute=sqliteTable('billing_dispute',{
  id:text('id').primaryKey(),itemId:text('item_id').notNull().references(()=>billingItem.id),amount:integer('amount').notNull(),status:text('status').notNull(),
});
export const billingNews=sqliteTable('billing_news',{
  key:text('key').primaryKey(),what:text('what').notNull(),orderId:text('order_id'),rowId:text('row_id'),refund:text('refund'),stripeId:text('stripe_id'),
  amount:integer('amount'),currency:text('currency'),problem:text('problem'),time:integer('time'),at:integer('at').notNull(),tellingAt:integer('telling_at'),toldAt:integer('told_at'),
},t=>[index('billing_news_to_tell').on(t.at).where(sql`told_at IS NULL`)]);
export const billingStop=sqliteTable('billing_stop',{
  id:integer('id').primaryKey(),restoredTo:integer('restored_to').notNull(),stoppedAt:integer('stopped_at').notNull(),run:integer('run').notNull().default(0),
});
// 0037 (0002_turn.sql of the module): where a run that had no more room stopped. `after` is a row's number or Stripe's id, so it has no type.
const untyped=customType<{data:string|number}>({dataType:()=>''});
export const billingTurns=sqliteTable('billing_turn',{name:text('name').primaryKey(),list:integer('list').notNull(),after:untyped('after').notNull()});
// 0038 (0003_off.sql of the module): the charges that were called off, by the id of our row. Nothing more is sent for them.
export const billingOff=sqliteTable('billing_off',{id:text('id').primaryKey(),at:integer('at').notNull()});

// 0034 (K-12): one row for each paid plan somebody set out to buy. What was bought is written once: plan, price in cents, what it covers and until when a button
// refunds it. `paid_at`, `covers_until` (epoch ms) and `refused` are written by the one statement that takes the payment; `ended_*` by the one that ends it before its
// time, `refund_all_at` by the button. Nothing here says "has access": server/coverage.ts works that out. When the account closes, account becomes a random id.
export const planOrders=sqliteTable('plan_order',{
  id:text('id').primaryKey(),account:text('account').notNull(),plan:text('plan').notNull(),price:integer('price').notNull(),
  coversDay:text('covers_day'),coversDays:integer('covers_days'),refundUntil:text('refund_until').notNull(),language:text('language').notNull(),createdAt:integer('created_at').notNull(),
  paidAt:integer('paid_at'),coversUntil:integer('covers_until'),refused:text('refused'),
  endedAt:integer('ended_at'),endedWhy:text('ended_why'),refundCents:integer('refund_cents'),refundAllAt:integer('refund_all_at'),
  source:text('source'), // The first counted visit, null when counting is off.
  // 0036: the annual plan. covers_months: its length. renews: he ticked the box; renew_ended_*: nothing is charged any more, and why. Both stand on the first year's row.
  // Each later year is a row of its own, written before Stripe is asked: first_order (whose card and place it goes on with), prior (the year before it), starts_at (epoch ms,
  // where that one ends) and open_until (so long the year before goes on covering while nobody can tell whether the card was charged).
  coversMonths:integer('covers_months'),renews:integer('renews').notNull().default(0),renewEndedAt:integer('renew_ended_at'),renewEndedWhy:text('renew_ended_why'),
  // renew_noted_at: when that was noted outside the database, where a restore can't undo it. Null: still to be noted.
  renewNotedAt:integer('renew_noted_at'),
  firstOrder:text('first_order'),prior:text('prior'),startsAt:integer('starts_at'),openUntil:integer('open_until'),
  // looked_at: when the billing module was last asked about this later year.
  lookedAt:integer('looked_at'),
  // asked_at: when a run last went to have it charged. Until the module knows of that try, nobody says that nothing more is charged.
  askedAt:integer('asked_at'),
  // kept: the module had this later year as paid at the moment he cancelled, so his cancel doesn't send it back.
  kept:integer('kept').notNull().default(0),
},t=>[index('plan_order_account').on(t.account),index('plan_order_first').on(t.firstOrder),uniqueIndex('plan_order_prior').on(t.prior)]);
// 0036: the links that cancel a renewal without signing in. id: sha256 of the token, which only the letter has. expires_at: epoch ms.
export const planLinks=sqliteTable('plan_link',{
  id:text('id').primaryKey(),orderId:text('order_id').notNull(),expiresAt:integer('expires_at').notNull(),
},t=>[index('plan_link_order').on(t.orderId)]);

// 0034: what he agreed to before he paid, with its version, words and time. Kept four years after the account closes.
export const planConsents=sqliteTable('plan_consent',{
  id:text('id').primaryKey(),orderId:text('order_id').notNull(),account:text('account').notNull(),version:text('version').notNull(),words:text('words').notNull(),
  language:text('language').notNull(),agreedAt:text('agreed_at').notNull(),closedAt:text('closed_at'),
},t=>[index('plan_consent_account').on(t.account),index('plan_consent_closed').on(t.closedAt)]);
// 0034: we end the service: when it was said, when cover ends (both epoch ms), why, and which admin did it. The earliest end counts. Any row stops sales.
export const planStops=sqliteTable('plan_stop',{
  id:text('id').primaryKey(),at:integer('at').notNull(),endsAt:integer('ends_at').notNull(),reason:text('reason').notNull(),caseName:text('case_name'),by:text('by_admin').notNull(),
  // 0036: when it was noted outside the database (server/renewal.ts). Null: still to be noted.
  notedAt:integer('noted_at'),
});
// 0034: a trip that was ahead when its owner's cover ended. at: that end, epoch ms. seen: the last check that found it unwatched. No message that was due between the two was missed.
export const planLapses=sqliteTable('plan_lapse',{
  tripId:text('trip_id').primaryKey(),owner:text('owner').notNull(),at:integer('at').notNull(),seen:integer('seen').notNull(),
},t=>[index('plan_lapse_owner').on(t.owner)]);
// 0034: a message about a plan, to its owner (account set) or to Graham (account null). Written before it is sent, sent until somebody took it.
export const planMessages=sqliteTable('plan_message',{
  key:text('key').primaryKey(),account:text('account'),words:text('words').notNull(),at:integer('at').notNull(),tries:integer('tries').notNull().default(0),triedAt:integer('tried_at'),toldAt:integer('told_at'),
  // 0036: its letter: null, not sent or refused; 'open', handed over and nobody knows, so it is never sent again; 'accepted'.
  mail:text('mail'),
},t=>[index('plan_message_account').on(t.account),index('plan_message_open').on(t.at).where(sql`told_at IS NULL`)]);

// 0035: visitors, as totals of a day (Pacific) and nothing about a single visit (server/visits.ts). How they go is counted apart, so nothing ties the answer to an arrival.
export const visitTotals=sqliteTable('visit_total',{
  day:text('day').notNull(),code:text('code').notNull(),page:text('page').notNull(),phone:text('phone').notNull(),visits:integer('visits').notNull(),
},t=>[primaryKey({columns:[t.day,t.code,t.page,t.phone]})]);
export const visitWays=sqliteTable('visit_way',{
  day:text('day').notNull(),code:text('code').notNull(),way:text('way').notNull(),visits:integer('visits').notNull(),
},t=>[primaryKey({columns:[t.day,t.code,t.way]})]);
// 0035: what an admin typed for a day of the scorecard (server/scorecard.ts): money spent and minutes worked. Null: not known.
export const scoreDays=sqliteTable('score_day',{day:text('day').primaryKey(),spendCents:integer('spend_cents'),minutes:integer('minutes')});

// Small key/value state for the Worker's own background jobs (P3-04): e.g. the
// last live-conditions publication whose trip checks were queued. No user data.
export const jobState=sqliteTable('job_state',{
  key:text('key').primaryKey(),value:text('value').notNull(),updatedAt:text('updated_at').notNull(),
});

// The daily truth check (server/truth-check.ts), one row per Pacific day. No finished_at: 5:30 am passed without a result. Counts, the
// unanswered test trips and the ages are of made-up trips and of our own jobs; no user data but opened_by, the admin whose tap started sales.
export const truthChecks=sqliteTable('truth_checks',{
  day:text('day').primaryKey(),finishedAt:text('finished_at'),answered:integer('answered'),total:integer('total'),green:integer('green'),
  misses:text('misses'),ages:text('ages'),message:text('message'),openedAt:text('opened_at'),openedBy:text('opened_by'),
});

// Which computer builds the forecast feeds (server/feed-lease.ts). feed_lease holds one row, id 1. Times are epoch ms.
// number: rises with every handover. ready: the release pointers in R2 carry this number, so nothing of an earlier one can land.
export const feedLease=sqliteTable('feed_lease',{
  id:integer('id').primaryKey(),holder:text('holder').notNull(),number:integer('number').notNull(),since:integer('since').notNull(),
  renewedAt:integer('renewed_at').notNull(),publishedAt:integer('published_at'),ready:integer('ready').notNull().default(0),
});
// The last report of each of them. told_at: when its silence was reported; null again with its next report.
export const feedHosts=sqliteTable('feed_hosts',{
  host:text('host').primaryKey(),reportedAt:integer('reported_at').notNull(),state:text('state').notNull(),toldAt:integer('told_at'),
});
// Signed calls already answered, so none counts twice. Kept for ten minutes.
export const feedHostCalls=sqliteTable('feed_host_calls',{
  id:text('id').primaryKey(),at:integer('at').notNull(),
},t=>[index('feed_host_call_at').on(t.at)]);

// Text Advisor core (docs/plans/text-advisor/02-data-model.md, migration 0006).
// No phone number is stored in clear: phone_hash is HMAC-SHA256 under a key
// derived from ADVISOR_PHONE_KEY (lookup), phone_enc is AES-GCM (sending only);
// see server/advisor/contacts.ts. Bodies and media live here and in the private
// ADVISOR_MEDIA bucket, never in git, feeds or analytics. "Forget me" deletes a
// contact's rows from every table below (forgetContact).

// One row per person (phone number) or web visitor (web_session = sha256 of the
// sc_adv cookie). status 'stopped' (texted STOP) means no outbound of any kind.
export const advisorContacts=sqliteTable('advisor_contacts',{
  id:text('id').primaryKey(),phoneHash:text('phone_hash'),phoneEnc:text('phone_enc'),webSession:text('web_session'),
  channel:text('channel').notNull(),role:text('role').notNull().default('angler'),boatId:text('boat_id'),
  displayName:text('display_name'),language:text('language').notNull().default('en'),homePort:text('home_port'),
  targetsJson:text('targets_json'),source:text('source'),status:text('status').notNull().default('active'),
  // 0011 (TA-S0): the Instagram-scoped user id of a DM contact (09 § Inbox); unique, null for everyone else.
  igSid:text('ig_sid'),
  // 0012 (TA-S7): the post a first message came from (`[via ig:<post_id>]`, the per-post /text?s=ig&p=<post_id>
  // link, 09 § Insights), set with source on the first inbound message; counts "chats started" per post.
  sourcePostId:text('source_post_id'),
  // 0023 (spec 012 check 2): how they fish, a catalog/advisor/audience-playbook.json mode id (charter, private_boat,
  // kayak, shore, pier, spear) saved by update_profile so the Friend asks once; null until they say.
  fishingMode:text('fishing_mode'),
  // 0025 (AGE-6621): when a texter said they are 18 or older and agree to the terms, and the text that said it. Null: not yet.
  termsAgreedAt:text('terms_agreed_at'),termsMessageId:text('terms_message_id'),
  // 0025: when a text said that they are under 18. No YES counts after it, and what they send is erased.
  termsMinorAt:text('terms_minor_at'),
  // Inbound messages processed on messages_day (YYYY-MM-DD, America/Los_Angeles), for the OP-3 cap.
  messagesToday:integer('messages_today').notNull().default(0),messagesDay:text('messages_day'),
  lastSeenAt:text('last_seen_at').notNull(),lastErrorNoticeAt:text('last_error_notice_at'),
  createdAt:text('created_at').notNull(),updatedAt:text('updated_at').notNull(),
},t=>[uniqueIndex('contact_phone_hash').on(t.phoneHash),uniqueIndex('contact_web_session').on(t.webSession),
  index('contact_boat').on(t.boatId),index('contact_seen').on(t.lastSeenAt),uniqueIndex('contact_ig_sid').on(t.igSid),
  index('contact_source_post').on(t.sourcePostId)]);

// A skipper's boat. status pending -> verified/rejected by an admin (SK-4); photo
// consent is recorded with the message that gave it (SK-2). owner_contact_id is
// null once the owner has asked to be forgotten (the boat and its reports stay).
export const advisorBoats=sqliteTable('advisor_boats',{
  id:text('id').primaryKey(),slug:text('slug').notNull(),name:text('name').notNull(),landing:text('landing'),
  port:text('port').notNull(),region:text('region').notNull(),instagram:text('instagram'),bookingUrl:text('booking_url'),
  phonePublic:text('phone_public'),ownerContactId:text('owner_contact_id'),status:text('status').notNull().default('pending'),
  verifiedAt:text('verified_at'),verifiedBy:text('verified_by'),
  consentPhotosAt:text('consent_photos_at'),consentMessageId:text('consent_message_id'),consentRevokedAt:text('consent_revoked_at'),
  // SC-5: auto-publish once enough reports were confirmed without an edit.
  autoPublish:integer('auto_publish').notNull().default(0),cleanReports:integer('clean_reports').notNull().default(0),
  createdAt:text('created_at').notNull(),updatedAt:text('updated_at').notNull(),
  // 0013 (CF-02, charter-fleet D5): the registry vessel this boat is, set only by an admin
  // deciding an advisor-link review (docs/plans/charter-fleet/design.md § 5); null otherwise.
  fleetVesselId:text('fleet_vessel_id'),
},t=>[uniqueIndex('boat_slug').on(t.slug),index('boat_port').on(t.port),index('boat_owner').on(t.ownerContactId),
  index('boat_fleet').on(t.fleetVesselId)]);

// Crew who post for a boat (SK-3). Removal sets removed_at and keeps the row for audit.
export const advisorCrew=sqliteTable('advisor_crew',{
  boatId:text('boat_id').notNull(),contactId:text('contact_id').notNull(),addedBy:text('added_by').notNull(),
  addedAt:text('added_at').notNull(),removedAt:text('removed_at'),
},t=>[primaryKey({columns:[t.boatId,t.contactId]}),index('crew_contact').on(t.contactId)]);

// Every inbound and outbound message on every channel. Outbound ids are
// deterministic (sha256(in_message_id:action_index)) so a retry cannot double-send.
// body is nulled by retention after 180 days; created_by is users.id for an admin reply.
// send_until (0024) is an outbound row's claim: until then its sender may still hand the text to the provider.
export const advisorMessages=sqliteTable('advisor_messages',{
  id:text('id').primaryKey(),contactId:text('contact_id').notNull(),direction:text('direction').notNull(),
  channel:text('channel').notNull(),providerId:text('provider_id'),body:text('body'),mediaJson:text('media_json'),
  intent:text('intent'),status:text('status').notNull(),error:text('error'),inReplyTo:text('in_reply_to'),
  tokensIn:integer('tokens_in'),tokensOut:integer('tokens_out'),createdBy:text('created_by'),
  createdAt:text('created_at').notNull(),sentAt:text('sent_at'),sendUntil:text('send_until'),
},t=>[index('message_contact_time').on(t.contactId,t.createdAt),index('message_status').on(t.status),
  uniqueIndex('message_provider').on(t.channel,t.providerId)]);

// Photos, videos and audio a contact sent. The original sits in ADVISOR_MEDIA at
// r2_key (advisor/media/<contact_id>/<id>.<ext>) with EXIF already stripped;
// nothing is public unless publish_state allows it. provider_ref (0007) is the
// channel's attachment reference (BlueBubbles attachment guid, Twilio media URL)
// on a placeholder row written at the webhook, with r2_key '' until TA-C4's
// download fills it.
export const advisorMedia=sqliteTable('advisor_media',{
  id:text('id').primaryKey(),contactId:text('contact_id').notNull(),messageId:text('message_id'),boatId:text('boat_id'),
  kind:text('kind').notNull(),mime:text('mime').notNull(),bytes:integer('bytes').notNull(),
  width:integer('width'),height:integer('height'),r2Key:text('r2_key').notNull(),sha256:text('sha256').notNull(),
  exifStripped:integer('exif_stripped').notNull().default(0),classificationJson:text('classification_json'),
  hasPerson:integer('has_person'),publishState:text('publish_state').notNull().default('private'),credit:text('credit'),
  providerRef:text('provider_ref'),createdAt:text('created_at').notNull(),
  // TA-M1 (0009): when the advisor-media job wrote advisor/derived/<id>/ (or gave up, with derived_error).
  derivedAt:text('derived_at'),derivedError:text('derived_error'),
  // 0010: the EXIF Orientation (1-8) read from a JPEG before its APP1 was stripped; null for other formats.
  orientation:integer('orientation'),
},t=>[index('media_contact').on(t.contactId),index('media_publish').on(t.publishState),index('media_boat').on(t.boatId)]);

// A skipper's (or crew member's) fish report for one trip date. contact_id is
// null after "forget me": a published report is the boat's record. One draft per
// boat, day and source; a second report the same day becomes an edit (SC-4).
export const advisorReports=sqliteTable('advisor_reports',{
  id:text('id').primaryKey(),boatId:text('boat_id').notNull(),contactId:text('contact_id'),
  region:text('region').notNull(),port:text('port').notNull(),reportDate:text('report_date').notNull(),
  tripType:text('trip_type'),anglers:integer('anglers'),countsJson:text('counts_json').notNull(),
  source:text('source').notNull(),mediaId:text('media_id'),status:text('status').notNull().default('draft'),
  verified:integer('verified').notNull().default(0),notes:text('notes'),version:integer('version').notNull().default(1),
  confirmedAt:text('confirmed_at'),publishedAt:text('published_at'),
  createdAt:text('created_at').notNull(),updatedAt:text('updated_at').notNull(),
},t=>[index('report_port_date').on(t.port,t.reportDate),index('report_boat_date').on(t.boatId,t.reportDate),
  index('report_status').on(t.status),uniqueIndex('report_boat_day_source').on(t.boatId,t.reportDate,t.source)]);

// Each correction to a report ("lings were 14"), as a list of {field, from, to}.
export const advisorReportEdits=sqliteTable('advisor_report_edits',{
  id:text('id').primaryKey(),reportId:text('report_id').notNull(),contactId:text('contact_id'),messageId:text('message_id'),
  patchJson:text('patch_json').notNull(),createdAt:text('created_at').notNull(),
},t=>[index('edit_report').on(t.reportId)]);

// The admin queue (OP-1): one row per thing needing a human. The id is
// sha256(kind:ref_id:reason)[:32], so a repeat updates rather than duplicates.
export const advisorReviews=sqliteTable('advisor_reviews',{
  id:text('id').primaryKey(),kind:text('kind').notNull(),refId:text('ref_id').notNull(),reason:text('reason').notNull(),
  status:text('status').notNull().default('open'),note:text('note'),
  openedAt:text('opened_at').notNull(),decidedAt:text('decided_at'),decidedBy:text('decided_by'),
},t=>[index('review_open').on(t.status,t.openedAt)]);

// Private moderation audit and retry state. The audit result is present only
// when decided_at is set; cascades follow review retention and forget-me.
export const advisorReviewEvents=sqliteTable('advisor_review_events',{
  id:text('id').primaryKey(),reviewId:text('review_id').notNull().references(()=>advisorReviews.id,{onDelete:'cascade'}),
  kind:text('kind').notNull(),decision:text('decision').notNull(),actor:text('actor').notNull(),decidedAt:text('decided_at'),
  intent:text('intent'),followup:text('followup'),
},t=>[index('review_event_review').on(t.reviewId)]);

// Fishing friend slice 8 (how'd it go?, migration 0022): a trip day the friend gave a call for
// (get_best_bets with one day, port and angler type) and the person's own one-tap answer after
// it. Private outcome log: never shown to anyone else, deleted by FORGET ME, moved by the web
// phone link. result is null until answered: good | slow | skunked | didnt_go.
export const advisorTripOutcomes=sqliteTable('advisor_trip_outcomes',{
  id:text('id').primaryKey(),contactId:text('contact_id').notNull(),port:text('port').notNull(),
  tripDate:text('trip_date').notNull(),angler:text('angler').notNull(),result:text('result'),
  createdAt:text('created_at').notNull(),answeredAt:text('answered_at'),
},t=>[uniqueIndex('trip_outcome_day').on(t.contactId,t.port,t.tripDate),index('trip_outcome_contact').on(t.contactId,t.tripDate)]);

// Text Advisor answers (docs/plans/text-advisor/02-data-model.md, migration 0008).
// advisor_rules is the only source of regulations the advisor may quote (OP-6,
// principle 4). Seeded by scripts/advisor/import-rules.mjs as status 'review'
// (nothing is quotable as current until an admin marks a row 'active'); a row
// past review_due is quoted with "double-check" or not at all; 'retired' rows
// are never returned. region is a region id or '*' for the whole jurisdiction.
export const advisorRules=sqliteTable('advisor_rules',{
  id:text('id').primaryKey(),region:text('region').notNull(),jurisdiction:text('jurisdiction').notNull(),
  speciesKey:text('species_key').notNull(),speciesLabel:text('species_label').notNull(),
  sizeMinIn:real('size_min_in'),sizeMaxIn:real('size_max_in'),bagLimit:integer('bag_limit'),bagNotes:text('bag_notes'),
  seasonOpen:text('season_open'),seasonClose:text('season_close'),depthLimitFt:integer('depth_limit_ft'),
  areaNotes:text('area_notes'),gearNotes:text('gear_notes'),sourceName:text('source_name').notNull(),sourceUrl:text('source_url').notNull(),
  reviewedAt:text('reviewed_at').notNull(),reviewDue:text('review_due').notNull(),status:text('status').notNull().default('review'),
  updatedBy:text('updated_by').notNull(),updatedAt:text('updated_at').notNull(),
  importOrigin:text('import_origin'),
},t=>[index('rule_lookup').on(t.region,t.speciesKey,t.status),index('rule_due').on(t.reviewDue)]);

// One answer per port per day (FR-1): key '<port>:<YYYY-MM-DD>', regenerated
// when inputs_hash (report ids, conditions snapshot, rules used) changes.
export const advisorDailyAnswers=sqliteTable('advisor_daily_answers',{
  key:text('key').primaryKey(),textEn:text('text_en').notNull(),textEs:text('text_es').notNull(),
  inputsHash:text('inputs_hash').notNull(),generatedAt:text('generated_at').notNull(),
});

// Text Advisor social (docs/plans/text-advisor/02-data-model.md, 09; migration 0011).
// A post in any state: drafts (social/drafts.ts) wait for one admin approval;
// publishing (TA-S2) fills the Meta ids. media_json is the ordered advisor_media
// ids; collaborators_json up to 3 IG usernames; user_tags_json [{username,x,y}];
// targets_json the surfaces (instagram, facebook, instagram_story, facebook_story).
export const advisorPosts=sqliteTable('advisor_posts',{
  id:text('id').primaryKey(),kind:text('kind').notNull(),region:text('region').notNull(),boatId:text('boat_id'),
  mediaJson:text('media_json').notNull(),caption:text('caption').notNull(),collaboratorsJson:text('collaborators_json'),
  userTagsJson:text('user_tags_json'),targetsJson:text('targets_json').notNull(),status:text('status').notNull().default('draft'),
  scheduledFor:text('scheduled_for'),igContainerId:text('ig_container_id'),igMediaId:text('ig_media_id'),
  fbPostId:text('fb_post_id'),fbStoryId:text('fb_story_id'),collabStatus:text('collab_status'),error:text('error'),
  createdBy:text('created_by').notNull(),approvedBy:text('approved_by'),approvedAt:text('approved_at'),postedAt:text('posted_at'),
  // H8 #13: when Instagram itself accepted the post (a Story's 24 h life runs from here); null on legacy rows.
  igPostedAt:text('ig_posted_at'),
  createdAt:text('created_at').notNull(),updatedAt:text('updated_at').notNull(),
},t=>[index('post_status_time').on(t.status,t.scheduledFor),index('post_boat').on(t.boatId)]);

// Insights per post, platform and fetch day (SP-10, TA-S7); 0 where a metric is unavailable.
export const advisorPostStats=sqliteTable('advisor_post_stats',{
  postId:text('post_id').notNull(),platform:text('platform').notNull(),day:text('day').notNull(),
  views:integer('views').notNull().default(0),reach:integer('reach').notNull().default(0),likes:integer('likes').notNull().default(0),
  comments:integer('comments').notNull().default(0),saved:integer('saved').notNull().default(0),shares:integer('shares').notNull().default(0),
  follows:integer('follows').notNull().default(0),profileVisits:integer('profile_visits').notNull().default(0),linkTaps:integer('link_taps').notNull().default(0),
  rawJson:text('raw_json').notNull(),fetchedAt:text('fetched_at').notNull(),
},t=>[primaryKey({columns:[t.postId,t.platform,t.day]})]);

// Charter fleet registry (docs/plans/charter-fleet/design.md § 5, migration 0013).
// Registry data (operator contacts, OSINT output, outreach) lives only here, never
// in git. Ids are text: sha256(...)[:32] hex where a re-run must hit the same row,
// random otherwise. Enumerated values are checked in code, not by the database.
// Stable keys (MMSI, USCG doc, state registration) are indexed but not unique: a
// conflict opens a review instead of failing an insert.

// An operator (business) running one or more vessels. user_id is a future operator
// account (US-B3); consent_revoked_at non-null means no consent from the next request (US-S3).
export const fleetOperators=sqliteTable('fleet_operators',{
  id:text('id').primaryKey(),region:text('region').notNull(),slug:text('slug').notNull(),name:text('name').notNull(),
  userId:text('user_id'),website:text('website'),phoneBusiness:text('phone_business'),emailBusiness:text('email_business'),
  bookingPlatform:text('booking_platform'),consentStatus:text('consent_status').notNull().default('unknown'),
  consentScopeJson:text('consent_scope_json'),consentRecordedAt:text('consent_recorded_at'),consentRecordedBy:text('consent_recorded_by'),
  consentRevokedAt:text('consent_revoked_at'),outreachStatus:text('outreach_status').notNull().default('none'),
  leadScore:real('lead_score'),leadScoreJson:text('lead_score_json'),
  createdAt:text('created_at').notNull(),updatedAt:text('updated_at').notNull(),
},t=>[uniqueIndex('fo_slug').on(t.slug),index('fo_region').on(t.region),index('fo_outreach').on(t.outreachStatus)]);

// One row per vessel with the current resolved value of each field (D4). id is
// sha256(region:creation_key)[:32]; slug is also checked against advisor_boats.slug in code.
// map_display_consent (none/aggregate/named, US-C4) gates public activity layers only;
// removal_requested_at (US-C3) is kept when an admin later unhides the vessel.
// profile_status starts 'hidden' (fail closed): listing is an explicit admin or resolver
// action. vessel_class and waters_json are null on discovery candidates until classified.
export const fleetVessels=sqliteTable('fleet_vessels',{
  id:text('id').primaryKey(),region:text('region').notNull(),slug:text('slug').notNull(),
  name:text('name').notNull(),nameNorm:text('name_norm').notNull(),
  operatorId:text('operator_id'),portId:text('port_id'),landingId:text('landing_id'),
  vesselClass:text('vessel_class'),watersJson:text('waters_json'),
  uscgDoc:text('uscg_doc'),stateReg:text('state_reg'),hullId:text('hull_id'),callSign:text('call_sign'),mmsi:text('mmsi'),
  yearBuilt:integer('year_built'),passengersMax:integer('passengers_max'),bunks:integer('bunks'),
  lengthFt:real('length_ft'),beamFt:real('beam_ft'),cruiseKn:real('cruise_kn'),
  website:text('website'),bookingUrl:text('booking_url'),bookingPlatform:text('booking_platform'),
  phoneBusiness:text('phone_business'),emailBusiness:text('email_business'),
  status:text('status').notNull().default('active'),profileStatus:text('profile_status').notNull().default('hidden'),
  mapDisplayConsent:text('map_display_consent').notNull().default('none'),removalRequestedAt:text('removal_requested_at'),
  pinnedJson:text('pinned_json').notNull().default('{}'),completeness:real('completeness').notNull().default(0),
  firstSeenAt:text('first_seen_at').notNull(),lastSeenAt:text('last_seen_at').notNull(),lastProfiledAt:text('last_profiled_at'),
  createdAt:text('created_at').notNull(),updatedAt:text('updated_at').notNull(),
  // The operator whose written yes to a page names this boat (K-26). It counts only while that operator is the boat's own (server/fleet/display.ts hasPageSql).
  pageYesOperatorId:text('page_yes_operator_id'),
},t=>[uniqueIndex('fv_slug').on(t.slug),index('fv_region_port').on(t.region,t.portId),index('fv_mmsi').on(t.mmsi),
  index('fv_doc').on(t.uscgDoc),index('fv_state_reg').on(t.stateReg),index('fv_name').on(t.region,t.nameNorm),
  index('fv_operator').on(t.operatorId)]);

// One row per observed value, with its provenance (all required). id is
// sha256(vessel_id|field|source_id|source_url|value_key)[:32], so re-seeing a fact
// touches it; a new scalar value from the same source sets superseded_at/by on the old row.
export const fleetVesselFacts=sqliteTable('fleet_vessel_facts',{
  id:text('id').primaryKey(),vesselId:text('vessel_id').notNull(),field:text('field').notNull(),
  valueJson:text('value_json').notNull(),valueKey:text('value_key').notNull(),
  sourceId:text('source_id').notNull(),sourceUrl:text('source_url').notNull(),method:text('method').notNull(),
  confidence:real('confidence').notNull(),rights:text('rights').notNull(),retrievedAt:text('retrieved_at').notNull(),
  firstSeenAt:text('first_seen_at').notNull(),lastSeenAt:text('last_seen_at').notNull(),
  supersededAt:text('superseded_at'),supersededBy:text('superseded_by'),runId:text('run_id'),
},t=>[index('fact_vessel_field').on(t.vesselId,t.field,t.supersededAt),index('fact_source').on(t.sourceId,t.lastSeenAt)]);

// Other names a vessel goes by (former-name, spelling, ais-name, report-name).
export const fleetAliases=sqliteTable('fleet_aliases',{
  vesselId:text('vessel_id').notNull(),aliasNorm:text('alias_norm').notNull(),alias:text('alias').notNull(),
  kind:text('kind').notNull(),sourceUrl:text('source_url'),firstSeenAt:text('first_seen_at').notNull(),lastSeenAt:text('last_seen_at').notNull(),
},t=>[primaryKey({columns:[t.vesselId,t.aliasNorm]}),index('alias_lookup').on(t.aliasNorm)]);

// A trip a vessel sells. id sha256(vessel_id|name_norm|season)[:32]; price in cents with
// its basis; season_from/to MM-DD; target_species_json holds catalog/species.json keys.
export const fleetOfferings=sqliteTable('fleet_offerings',{
  id:text('id').primaryKey(),vesselId:text('vessel_id').notNull(),name:text('name').notNull(),tripType:text('trip_type').notNull(),
  durationH:real('duration_h'),priceCents:integer('price_cents'),priceBasis:text('price_basis'),capacity:integer('capacity'),
  currency:text('currency').notNull().default('USD'),departsLocal:text('departs_local'),daysJson:text('days_json'),
  seasonFrom:text('season_from'),seasonTo:text('season_to'),targetSpeciesJson:text('target_species_json'),
  bookingUrl:text('booking_url'),status:text('status').notNull().default('active'),sourceFactIdsJson:text('source_fact_ids_json'),
  validFrom:text('valid_from'),validTo:text('valid_to'),updatedAt:text('updated_at').notNull(),
},t=>[index('offer_vessel').on(t.vesselId,t.status)]);

// Dated trips where a schedule is published. id sha256(offering_id|date|departs)[:32].
export const fleetDepartures=sqliteTable('fleet_departures',{
  id:text('id').primaryKey(),offeringId:text('offering_id').notNull(),vesselId:text('vessel_id').notNull(),date:text('date').notNull(),
  departsLocal:text('departs_local'),priceCents:integer('price_cents'),loadText:text('load_text'),
  sourceUrl:text('source_url').notNull(),retrievedAt:text('retrieved_at').notNull(),
},t=>[index('dep_vessel_date').on(t.vesselId,t.date)]);

// The fleet review queue. id sha256(kind|fingerprint)[:32]: a repeat updates, never
// duplicates; decided rows come back in the snapshot so re-runs never re-ask.
export const fleetReviews=sqliteTable('fleet_reviews',{
  id:text('id').primaryKey(),region:text('region').notNull(),kind:text('kind').notNull(),subjectId:text('subject_id'),
  candidateJson:text('candidate_json'),proposalJson:text('proposal_json'),score:real('score'),
  status:text('status').notNull().default('open'),decisionJson:text('decision_json'),decidedBy:text('decided_by'),decidedAt:text('decided_at'),
  openedAt:text('opened_at').notNull(),runId:text('run_id'),
},t=>[index('fr_open').on(t.region,t.status,t.openedAt)]);

// Detected changes (new, renamed, sold, moved, ...). id sha256(vessel_id|kind|after_json)[:32].
export const fleetChanges=sqliteTable('fleet_changes',{
  id:text('id').primaryKey(),vesselId:text('vessel_id').notNull(),kind:text('kind').notNull(),
  beforeJson:text('before_json'),afterJson:text('after_json'),detectedAt:text('detected_at').notNull(),
  runId:text('run_id'),reviewId:text('review_id'),
},t=>[index('fc_vessel').on(t.vesselId),index('fc_kind').on(t.kind,t.detectedAt)]);

// Private outreach notes and drafts (D14); body at most 8,000 characters (checked in
// code). No code path sends anything. A vessel removal request (editVessel, same D1 batch as
// the removal date) deletes every row of that vessel's operator, consent-change and status
// audit notes included, even when the operator has other listed vessels; the current consent
// stays on fleet_operators. There is no age-based deletion.
export const fleetOutreach=sqliteTable('fleet_outreach',{
  id:text('id').primaryKey(),operatorId:text('operator_id').notNull(),kind:text('kind').notNull(),channel:text('channel'),
  body:text('body').notNull(),status:text('status').notNull().default('draft'),
  createdBy:text('created_by').notNull(),createdAt:text('created_at').notNull(),approvedBy:text('approved_by'),approvedAt:text('approved_at'),
},t=>[index('out_operator').on(t.operatorId)]);

// Outbound link clicks per vessel, target, placement and day (D15). Counts only: no
// IP, user agent, user id or referrer.
export const fleetLinkClicks=sqliteTable('fleet_link_clicks',{
  vesselId:text('vessel_id').notNull(),target:text('target').notNull(),placement:text('placement').notNull(),day:text('day').notNull(),
  count:integer('count').notNull().default(0),
},t=>[primaryKey({columns:[t.vesselId,t.target,t.placement,t.day]})]);

// One row per pipeline step run or job call. id is '<run_id>:<step>'.
export const fleetRuns=sqliteTable('fleet_runs',{
  id:text('id').primaryKey(),region:text('region').notNull(),step:text('step').notNull(),sink:text('sink').notNull(),
  startedAt:text('started_at').notNull(),finishedAt:text('finished_at'),status:text('status').notNull().default('running'),
  countsJson:text('counts_json'),error:text('error'),
},t=>[index('run_region_time').on(t.region,t.startedAt)]);

// Charter fleet activity (docs/plans/charter-fleet/design.md § 5, migration 0014): what
// the AIS processor (§ 11) derives on Hermes and pushes here. Raw positions never reach
// D1. Rows the pipeline derives are replaced per MMSI, source and departure window;
// labels survive reprocessing. rights carries the source's tag (noaa-planning-only for
// MarineCadastre), so paid surfaces can filter it out in code.

// MMSIs the listener watches, and candidates still being matched. vessel_id is null
// while a candidate; match_method fcc-uls/call-sign/ais-static-name/geofence-presence/admin/
// schedule-correlation (a watched row: not call-sign or ais-static-name, confidence >= 0.85).
export const fleetAisWatch=sqliteTable('fleet_ais_watch',{
  region:text('region').notNull(),mmsi:text('mmsi').notNull(),vesselId:text('vessel_id'),
  matchMethod:text('match_method').notNull(),confidence:real('confidence').notNull(),status:text('status').notNull().default('candidate'),
  aisName:text('ais_name'),aisCallSign:text('ais_call_sign'),aisClass:text('ais_class'),
  firstSeenAt:text('first_seen_at').notNull(),lastSeenAt:text('last_seen_at').notNull(),lastSeenSource:text('last_seen_source'),
  positions30d:integer('positions_30d').notNull().default(0),updatedAt:text('updated_at').notNull(),
},t=>[primaryKey({columns:[t.region,t.mmsi]}),index('watch_vessel').on(t.vesselId)]);

// One port-to-port trip of a watched vessel. id sha256(mmsi|departed_at|source)[:32].
// local_date is the departure date in the region timezone: the catch-log join key
// (US-B4, fleet_trip_reports). status open/closed/truncated; ports are null when the
// trip starts or ends outside every geofence (a truncated or backfilled trip).
export const fleetTrips=sqliteTable('fleet_trips',{
  id:text('id').primaryKey(),region:text('region').notNull(),vesselId:text('vessel_id').notNull(),mmsi:text('mmsi').notNull(),
  departPortId:text('depart_port_id'),returnPortId:text('return_port_id'),departedAt:text('departed_at').notNull(),returnedAt:text('returned_at'),
  localDate:text('local_date').notNull(),season:text('season').notNull(),seasonPart:text('season_part'),
  status:text('status').notNull().default('open'),tripTypeInferred:text('trip_type_inferred'),
  distanceNm:real('distance_nm'),maxOffshoreNm:real('max_offshore_nm'),fishingMin:integer('fishing_min'),
  positionsN:integer('positions_n'),gapMin:integer('gap_min'),
  source:text('source').notNull(),rights:text('rights').notNull(),classifierVersion:text('classifier_version').notNull(),
  computedAt:text('computed_at').notNull(),
},t=>[index('trip_vessel_date').on(t.vesselId,t.localDate),index('trip_region_season').on(t.region,t.season),
  index('trip_source_time').on(t.source,t.departedAt)]);

// A classified stretch of a trip (in-port, transit, drift-anchor, troll-slow, troll-pelagic,
// uncertain, gap). id sha256(trip_id|seq)[:32]; geometry is an encoded polyline (precision 5),
// null for transit (statistics only, #469 D20) and gap.
export const fleetSegments=sqliteTable('fleet_segments',{
  id:text('id').primaryKey(),tripId:text('trip_id').notNull(),seq:integer('seq').notNull(),kind:text('kind').notNull(),
  startedAt:text('started_at').notNull(),endedAt:text('ended_at').notNull(),geometry:text('geometry'),
  pointsN:integer('points_n'),meanSog:real('mean_sog'),p90Sog:real('p90_sog'),distanceNm:real('distance_nm'),straightness:real('straightness'),headingVar:real('heading_var'),
},t=>[index('seg_trip').on(t.tripId,t.seq)]);

// One event per fishing segment (drift-anchor, troll-slow or troll-pelagic): median point, p90 radius.
// id sha256(trip_id|started_at|kind)[:32]. basis is always inferred-from-movement: a
// place the boat stopped or trolled, never a catch location. species_json stays null
// until catch-log pairing (attribution "report-paired").
export const fleetEvents=sqliteTable('fleet_events',{
  id:text('id').primaryKey(),tripId:text('trip_id').notNull(),segmentId:text('segment_id').notNull(),vesselId:text('vessel_id').notNull(),
  region:text('region').notNull(),kind:text('kind').notNull(),lat:real('lat').notNull(),lon:real('lon').notNull(),radiusM:real('radius_m'),
  startedAt:text('started_at').notNull(),endedAt:text('ended_at').notNull(),dwellMin:integer('dwell_min').notNull(),
  portId:text('port_id'),vesselClass:text('vessel_class'),tripType:text('trip_type'),season:text('season').notNull(),seasonPart:text('season_part'),
  basis:text('basis').notNull().default('inferred-from-movement'),source:text('source').notNull(),rights:text('rights').notNull(),
  classifierVersion:text('classifier_version').notNull(),speciesJson:text('species_json'),
},t=>[index('ev_region_time').on(t.region,t.startedAt),index('ev_vessel').on(t.vesselId,t.startedAt),
  index('ev_season').on(t.region,t.season,t.kind),index('ev_trip').on(t.tripId)]);

// Binned events from an aggregate module (grid, later h3).
// id sha256(module|params_hash|season|season_part|kind|cell)[:32]; rights is the most
// restrictive input's tag.
export const fleetAggregates=sqliteTable('fleet_aggregates',{
  id:text('id').primaryKey(),region:text('region').notNull(),module:text('module').notNull(),paramsJson:text('params_json').notNull(),
  cellId:text('cell_id').notNull(),lat:real('lat').notNull(),lon:real('lon').notNull(),
  season:text('season').notNull(),seasonPart:text('season_part'),kind:text('kind').notNull(),
  vesselsN:integer('vessels_n').notNull().default(0),eventsN:integer('events_n').notNull().default(0),dwellMin:integer('dwell_min').notNull().default(0),
  firstDate:text('first_date'),lastDate:text('last_date'),rights:text('rights').notNull(),computedAt:text('computed_at').notNull(),
},t=>[index('agg_lookup').on(t.region,t.module,t.season,t.kind)]);

// Validation labels on a trip's time range (§ 11). Keyed by trip id and time, so they
// survive reprocessing. labeller is a users.id or agent:<name>.
export const fleetSegmentLabels=sqliteTable('fleet_segment_labels',{
  id:text('id').primaryKey(),tripId:text('trip_id').notNull(),startedAt:text('started_at').notNull(),endedAt:text('ended_at').notNull(),
  label:text('label').notNull(),labeller:text('labeller').notNull(),basis:text('basis'),createdAt:text('created_at').notNull(),
},t=>[index('label_trip').on(t.tripId)]);

// Listener counters per region and UTC hour (AIS health, § 13).
export const fleetAisHours=sqliteTable('fleet_ais_hours',{
  region:text('region').notNull(),hour:text('hour').notNull(),
  messages:integer('messages').notNull().default(0),watchedMessages:integer('watched_messages').notNull().default(0),
  vessels:integer('vessels').notNull().default(0),reconnects:integer('reconnects').notNull().default(0),
  maxGapS:integer('max_gap_s').notNull().default(0),dropped:integer('dropped').notNull().default(0),
},t=>[primaryKey({columns:[t.region,t.hour]})]);

// Catch-log pairing (US-B4), filled by a later task. report_kind advisor (report_ref is
// advisor_reports.id, joined through advisor_boats.fleet_vessel_id) or landing (report_ref
// is the landing report id in the daily feed, joined through fleet_aliases.alias_norm plus
// port); match boat-date or alias-port-date on the trip's local_date.
export const fleetTripReports=sqliteTable('fleet_trip_reports',{
  tripId:text('trip_id').notNull(),reportKind:text('report_kind').notNull(),reportRef:text('report_ref').notNull(),
  match:text('match').notNull(),confidence:real('confidence').notNull(),createdAt:text('created_at').notNull(),
},t=>[primaryKey({columns:[t.tripId,t.reportKind,t.reportRef]})]);

// ---- Erase a boat (docs/plans/charter-fleet/design.md § 5 Retention; server/fleet/erase.ts) ----

// What recognises an erased boat, so no collector stores it again (server/fleet/do-not-collect.ts).
// key is sha256('do-not-collect|<kind>|<value>'); kind vessel, doc, reg, hin, mmsi, cs, name or
// operator, or 'shared' for a number that a boat not erased had too: that entry refuses nothing; subject is a random id that ties one boat's keys together and appears nowhere else.
// confirmed: a person said that this number or name is only this boat's, so an erase may go by it when all of `others` say so too.
// others: JSON {subject: 1 or 0}, the other erased boats that have it too, each with the answer of its own erase.
// No plain name or number, no date and no link to fleet_erasures.
export const fleetDoNotCollect=sqliteTable('fleet_do_not_collect',{
  key:text('key').primaryKey(),kind:text('kind').notNull(),subject:text('subject').notNull(),
  confirmed:integer('confirmed').notNull().default(0),others:text('others'),
},t=>[index('dnc_subject').on(t.subject)]);

// The audit line an erase leaves: when, by whom (users.id, or 'restore-check') and how many rows.
// It never says which boat. finished_at is set when every store outside these tables is done too.
export const fleetErasures=sqliteTable('fleet_erasures',{
  id:text('id').primaryKey(),requestedAt:text('requested_at').notNull(),requestedBy:text('requested_by').notNull(),
  rowsN:integer('rows_n').notNull().default(0),finishedAt:text('finished_at'),
});

// One row per store outside the fleet tables, with its deadline and its receipt (done_at, removed_n).
// detail_json holds only what is still to do: storage keys, the regions whose collectors have not signed, or what finds the boat in a record
// under a legal demand or by a number nobody has confirmed yet. It is cleared with the receipt.
export const fleetErasureJobs=sqliteTable('fleet_erasure_jobs',{
  erasureId:text('erasure_id').notNull(),store:text('store').notNull(),dueAt:text('due_at').notNull(),
  doneAt:text('done_at'),removedN:integer('removed_n'),detailJson:text('detail_json'),
},t=>[primaryKey({columns:[t.erasureId,t.store]}),index('erasure_job_open').on(t.doneAt,t.dueAt)]);

// A boat under a legal demand: hidden, nothing erased, and the erase refuses it until an admin
// releases the hold (released_at). before_json is what hiding changed, so nothing is lost.
export const fleetLegalHolds=sqliteTable('fleet_legal_holds',{
  vesselId:text('vessel_id').primaryKey(),reason:text('reason').notNull(),beforeJson:text('before_json').notNull(),
  heldAt:text('held_at').notNull(),heldBy:text('held_by').notNull(),releasedAt:text('released_at'),releasedBy:text('released_by'),
});

// "Fix or remove" on a boat's page or its draft (server/fleet/page-requests.ts, K-26): a task due in 24 hours. what and reach are
// the owner's own words, so a row goes with the boat's erase and 90 days after it is closed. place is the town and country the
// request came from and sender_n which of that sender's requests of the day it was; no network address is stored.
export const fleetPageRequests=sqliteTable('fleet_page_requests',{
  id:text('id').primaryKey(),vesselId:text('vessel_id').notNull(),kind:text('kind').notNull(),what:text('what'),reach:text('reach'),
  source:text('source').notNull(),place:text('place'),senderN:integer('sender_n'),
  createdAt:text('created_at').notNull(),dueAt:text('due_at').notNull(),closedAt:text('closed_at'),closedBy:text('closed_by'),outcome:text('outcome'),
},t=>[index('page_request_open').on(t.closedAt,t.dueAt),index('page_request_vessel').on(t.vesselId)]);
