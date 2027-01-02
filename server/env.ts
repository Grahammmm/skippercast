// Worker bindings, variables and secrets, written from wrangler.jsonc. Every
// binding is optional here because the Worker must degrade (fail closed or no-op)
// where one is absent: local tests, a bare `wrangler dev`, a new deployment.
// tests/test_worker_types.mjs checks this list against wrangler.jsonc.
import type {SessionUser} from './auth.ts';
import type {TripCheckMessage} from './trip-queue.ts';
import type {AdvisorMessage} from './advisor/types.ts';
import type {JobClaims} from './job-auth.ts';
import type {EmailSender} from './email.ts';

export interface Env {
  // Bindings (wrangler.jsonc)
  ASSETS?: Fetcher;                  // assets.binding: the built site in dist/client
  DB?: D1Database;                   // d1_databases: accounts, trips, alerts, limits
  FEEDS?: R2Bucket;                  // r2_buckets: published feeds and tiles
  PUBLIC_LIMITER?: RateLimit;        // ratelimits: /api/om and /api/telemetry, 60 a minute per IP each
  FEED_LIMITER?: RateLimit;          // ratelimits: /feeds/, 300 a minute per IP
  // Added to the deploy config only with ENABLE_ANALYTICS / ENABLE_QUEUES / ENABLE_PRIVATE_ADMIN=true (scripts/wrangler_config.mjs):
  ANALYTICS?: AnalyticsEngineDataset; // analytics_engine_datasets: skippercast_events (server/analytics.ts)
  TRIP_QUEUE?: Queue<TripCheckMessage>; // queues.producers: skippercast-trip-checks (server/trip-queue.ts)
  PRIVATE_ADMIN?: Fetcher;           // services: the owner's private pages, behind the admin check (routes/admin.ts)
  // Added only with ENABLE_ADVISOR=true (docs/plans/text-advisor/01-architecture.md):
  ADVISOR_MEDIA?: R2Bucket;          // r2_buckets: skippercast-advisor-media, private (never served directly)
  ADVISOR_QUEUE?: Queue<AdvisorMessage>; // queues.producers: skippercast-advisor (inbound messages to process)
  // Variables (wrangler.jsonc "vars", or the dashboard)
  IDENTITY_PROVIDER?: string;        // "skippercast" (passkeys) or none
  BOAT_LOOKUP_ENABLED?: string;      // "false" is the kill switch
  BOAT_LOOKUP_GLOBAL_DAILY_LIMIT?: string;
  BOAT_AI_MODEL?: string;
  COST_CEILING_R2_READS_PER_DAY?: string; // R2 reads a UTC day before the Worker degrades (server/cost-ceiling.ts); "off" disables
  EXTRA_ORIGINS?: string;            // comma-separated extra allowed origins (staging, wrangler dev)
  STAGING_COMMIT?: string;           // the staging copy only (server/staging.ts, docs/staging.md): the commit it runs
  TEST_CALLER_KEY?: string;          // the staging copy only: the key to its own job paths (server/staging-door.ts)
  // Text Advisor vars (repository variables copied by scripts/wrangler_config.mjs);
  // read only through advisorSettings() in server/advisor/settings.ts, which holds the defaults.
  TEXT_ADVISOR_ENABLED?: string;     // "true" turns the advisor on; anything else: every advisor route 404s
  PUBLIC_PAGES_ENABLED?: string;     // public launch port pages independently of the advisor
  ADVISOR_REPLIES_ENABLED?: string;  // "false" stores and acks inbound but sends nothing and calls no model
  ADVISOR_NUMBER?: string;           // the owned number, E.164 (+1XXXXXXXXXX)
  ADVISOR_CHANNEL?: string;          // outbound adapter: "bluebubbles" (default) or "twilio"
  BLUEBUBBLES_PRIVATE_API?: string;  // "true": typing indicators and read receipts (Private API on the Mac)
  ADVISOR_ADMIN_CONTACT_ID?: string; // owner's contact id for the text-based admin fallback
  ADVISOR_INBOX_PUBLIC_REPLIES?: string; // "true": public replies to non-keyword Instagram comments
  ADVISOR_MODEL?: string;            // text model id
  ADVISOR_VISION_MODEL?: string;     // Claude vision fallback model id
  ADVISOR_VISION_PROVIDERS?: string; // ordered comma list of hermes, claude
  ADVISOR_DAILY_MESSAGES_PER_CONTACT?: string;
  ADVISOR_DAILY_LLM_PER_CONTACT?: string;
  ADVISOR_GLOBAL_DAILY_LLM?: string;
  ADVISOR_GLOBAL_DAILY_VISION?: string;
  ADVISOR_DAILY_LLM_PER_IP?: string; // web chat model calls a day per client address
  ADVISOR_GLOBAL_DAILY_LLM_WEB?: string; // web chat model calls a day, part of ADVISOR_GLOBAL_DAILY_LLM
  ADVISOR_GLOBAL_DAILY_COLD?: string; // texts a day we start to numbers that never texted us
  ADVISOR_COLD_INVITES?: string;     // "true": crew and skipper invites may go to numbers that never texted us; off by default
  ADVISOR_PUBLIC_BASE?: string;      // https base for links in replies and Meta-fetchable media
  ADVISOR_REGION_DEFAULT?: string;   // region id for contacts with no home port
  ADVISOR_BETA_REGIONS?: string;     // optional comma-separated pilot region ids
  ADVISOR_BETA_LANGS?: string;       // optional comma-separated pilot languages (en, es)
  ADVISOR_AUTO_PUBLISH_AFTER?: string; // clean reports before auto-publish is offered
  ADVISOR_SOCIAL_ENABLED?: string;   // "true": publish to Meta; otherwise drafts queue only
  ADVISOR_INBOX_ENABLED?: string;    // "true": Instagram DM and comment handling
  ADVISOR_BEST_BETS?: string;        // "true": the get_best_bets tool and its prompt rule (fishing friend, Morro Bay reef); off by default
  ADVISOR_HOWD_IT_GO?: string;       // "true": one-day best-bets calls recorded and the web chat asks "how'd it go?" after the day; off by default
  // Charter fleet vars (repository variables copied by scripts/wrangler_config.mjs);
  // read only through fleetSettings() in server/fleet/settings.ts (docs/plans/charter-fleet/design.md § 16).
  FLEET_ENABLED?: string;            // "true" turns the fleet on; anything else: every /api/fleet/* route 404s
  FLEET_MAP_ENABLED?: string;        // "true" (with FLEET_ENABLED): the admin map routes /api/fleet/map/*
  FLEET_PUBLIC_HEAT_ENABLED?: string; // "true" (with FLEET_ENABLED): the anonymous /api/fleet/public/heat route
  // FE-84: coast snapshot sources served from SkipperCast's own feeds instead of the Fish Worker (repository variable
  // copied by scripts/wrangler_config.mjs); read only through coastFeeds() in server/coast-data.ts. Unset: all from Fish.
  COAST_FEEDS?: string;              // comma list of nearshore, water-quality, ocean, history, report
  // K-11 (repository variables copied by scripts/wrangler_config.mjs). Absent: everybody keeps what he has, and there is no offer.
  TRIP_LIMITS_FROM?: string;         // the moment the free limits count from, ISO with its offset; read only in server/cover.ts. Not to be set without K-12, which tells people when their cover ends
  TERMS_STAND_IN?: string;           // 'true' in tests and on a test copy only: the stand-in terms are asked as the final ones will be (server/terms.ts). A deploy refuses it
  VISIT_COUNT?: string;              // Explicit opt-in only after the privacy notice is live (server/visits.ts).
  // Email through Postmark (K-08), read only in server/email.ts. In no deploy config: they come with the new privacy notice. One of the first six missing or
  // malformed: email is off, no address is stored and nothing is asked of the database.
  EMAIL_NOTICE_LIVE?: string;        // "true": the privacy notice that speaks of email addresses is live
  EMAIL_FROM?: string;               // the sending address, on our own domain, plain
  EMAIL_REPLY_TO?: string;           // a mailbox that a person reads
  POSTMARK_SERVER_TOKEN?: string;    // secret: the API token of our own Postmark server
  EMAIL_HASH_KEY?: string;           // secret, 32 characters or more: hashes addresses. A new one forgets every bounce and complaint
  EMAIL_LINK_KEY?: string;           // secret, another one: signs the unsubscribe links of the weekend letter
  EMAIL_STATUS_PASSWORD?: string;    // secret, 32 characters or more: in the address Postmark calls about bounces. Missing: that address is closed, and bounces are read every quarter hour
  // The Thursday weekend letter (K-19), read only in server/weekend-settings.ts, which says its form. In no deploy config. Missing or malformed: no box and no letter.
  WEEKEND_EMAIL?: string;            // JSON: the switch, the season's first and last day, the postal address and Postmark's broadcast stream
  REMOVALS?: R2Bucket;               // the private bucket of the removal log (server/shared/removals): unsubscribes a restore must not lose
  // Secrets (wrangler secret put)
  TRIP_OFFER?: string;               // K-11: everything on sale: plans, prices, dates, places and the moment sales open, JSON; read only in server/sale.ts, which says its form. No key, but a deploy variable would print it in the public log. Absent: no offer
  VISIT_LABELS?: string;             // K-18: the scorecard's names for the links, JSON {"f1": "..."}. No key, but names of businesses, which a deploy variable would print in the public log
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  STRIPE_SECRET_KEY?: string;        // K-12: a test-mode key, or a live one where STRIPE_LIVE says so: the copied billing module takes no other; without it and the next one nothing is sold (server/plans.ts)
  STRIPE_LIVE?: string;              // 'true': real money. Only on a database that never had a row from test mode; then STRIPE_SECRET_KEY has to be a live key
  STRIPE_WEBHOOK_SECRET?: string;    // the signing secret of this Worker's own Stripe endpoint, /api/stripe/webhook
  ANTHROPIC_API_KEY?: string;
  GITHUB_TOKEN?: string;             // cron watchdog and the advisor-media dispatch (TA-M1): Actions read and write
  // Text Advisor secrets: declared now, uploaded by the task that first needs each
  // (01 secrets table); a missing one disables only the feature that needs it.
  ADVISOR_WEBHOOK_TOKEN?: string;    // BlueBubbles webhook path secret
  BLUEBUBBLES_URL?: string;          // Cloudflare Tunnel to the Mac relay
  BLUEBUBBLES_PASSWORD?: string;
  CF_ACCESS_CLIENT_ID?: string;      // Cloudflare Access service token presented to the Tunnel
  CF_ACCESS_CLIENT_SECRET?: string;
  TWILIO_ACCOUNT_SID?: string;       // Twilio adapter and signature check
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_FROM?: string;
  HERMES_VISION_URL?: string;        // Hermes local classifier
  HERMES_VISION_TOKEN?: string;
  META_APP_ID?: string;              // Graph API app and webhook verification
  META_APP_SECRET?: string;
  META_VERIFY_TOKEN?: string;
  META_IG_USER_ID?: string;          // Instagram professional account linked to the Page (TA-S0, social/meta.ts)
  META_IG_TOKEN?: string;            // unused: an Instagram-Login token; the Facebook-Login route (09 § Setup) uses META_PAGE_TOKEN for both
  META_PAGE_ID?: string;             // Facebook Page and its Page token (does not expire; serves the Page and the IG account)
  META_PAGE_TOKEN?: string;
  ADVISOR_PHONE_KEY?: string;        // 32-byte master key (base64) for phone hashing and encryption
  ADVISOR_TEXTING_OPEN?: string;     // "true": texting runs while ADVISOR_WEB_INVITE keeps the web chat private; no effect without the invite; off by default
  ADVISOR_WEB_INVITE?: string;       // fishing friend slice P1: set = private preview, the web chat answers only browsers admitted by this invite code (chat.html#invite=...); unset = open
  CF_ANALYTICS_TOKEN?: string;       // Analytics Engine SQL reads for the admin funnel
  CLOUDFLARE_ACCOUNT_ID?: string;    // TA-W4: the account the Analytics Engine SQL API reads (uploaded with CF_ANALYTICS_TOKEN)
}

/** Per-request values the middleware sets for the routes. */
export interface Variables {
  requestId: string;
  path: string;                       // raw (still percent-encoded) URL path, as routed
  identityProvider: string;
  extraOrigins: Set<string>;
  identify: () => Promise<SessionUser | null>;
  user: SessionUser | null | undefined; // set once identify() has run
  owner: string;                      // the signed-in user id on private routes
  feeds: R2Bucket | null;             // FEEDS, metered, or null when unbound or degraded (server/cost-ceiling.ts)
  degraded: boolean;                  // past today's cost ceiling: no R2 reads, last-known copies
  embed: string | undefined;          // set only by routes/widget.ts: the policy of an answer other sites may frame
  sealed: boolean | undefined;        // set only by routes/trip-page.ts and routes/email-link.ts: forms to this site, no referrer
  ownForm: true | undefined;          // set only for the "fix or remove" form (routes/advisor.ts): its page may send a form to us
  fleetJob: JobClaims;                // the verified job identity on /api/fleet/jobs/* (routes/fleet.ts requireFleetJob)
}

export type AppEnv = {Bindings: Env; Variables: Variables};
