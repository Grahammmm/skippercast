// The admin app's API client and shared shapes (server/routes/admin.ts; TA-W2).
// Same-origin fetches with the session cookie; the browser sends Origin on
// every POST, which requireUser checks.
import {ADMIN_COPY} from '../advisor/copy.ts';

export type ReviewKind = 'media' | 'report' | 'post' | 'skipper' | 'conversation' | 'rule';
export type ReviewStatus = 'open' | 'approved' | 'edited' | 'rejected';
export type Decision = 'approve' | 'edit' | 'reject';
export const KINDS: readonly ReviewKind[] = ['media', 'report', 'skipper', 'conversation', 'post', 'rule'];
export const STATUSES: readonly (ReviewStatus | 'all')[] = ['open', 'approved', 'edited', 'rejected', 'all'];

export interface Count {species_key: string; label: string; kept: number | null; released: number | null; uncertain?: boolean}
export interface QueueItem {
  id: string; kind: ReviewKind; ref_id: string; reason: string; status: ReviewStatus; note: string | null; opened_at: string; decided_at: string | null;
  detail: Record<string, any> | null;   // the kind's detail (server/advisor/admin/queue.ts reviewDetail)
}
export type ReviewSummary = Omit<QueueItem, 'note' | 'detail'>;
export interface QueuePage {items: ReviewSummary[]; next: string | null}
export interface DecisionBody {decision: Decision; patch?: Record<string, unknown>; note?: string; reply?: string}
export interface DecisionResult {review: QueueItem; sends?: number; held?: string; repeated?: boolean}
export interface Health {
  checked_at: string; enabled: boolean; replies_enabled: boolean; channel: string;
  relay: {state: 'up' | 'down'; failures: number; checked_at: string; last_ok_at: string | null} | null;
  queue: {stale_queued: number; oldest_queued_at: string | null; held_outbound: number; failed_today: number};
  vision: {name: string; configured: boolean; down_until: string | null; last_ok_at: string | null}[];   // TA-V2: configured and last_ok_at
  caps: {day: string; llm: {used: number; limit: number}; vision: {used: number; limit: number}};
  media_jobs: {pending: number};
  reviews: {open: number};
  meta: {configured: boolean; quota_usage: number | null; quota_total: number | null; checked_at: string | null; error: 'unavailable' | null};
  inbox: {enabled: boolean; public_replies: boolean; webhook_ready: boolean};   // TA-S6
}

// ---- TA-W3: Skippers and Contacts (server/advisor/admin/skippers.ts) ----
export interface ContactRef {id: string; channel: string; language: string; display_name: string | null; role: string; status: string}
export interface Crew {contact_id: string; display_name: string | null; channel: string; status: string; added_at: string}
export interface Boat {
  id: string; slug: string; name: string; landing: string | null; port: string; region: string; instagram: string | null;
  booking_url: string | null; phone_public: string | null; status: 'pending' | 'verified' | 'rejected'; verified_at: string | null; created_at: string;
  owner: ContactRef | null; last_report_date: string | null; reports_30d: number; posts: number;
  consent: 'given' | 'revoked' | 'not given'; consent_photos_at: string | null; consent_revoked_at: string | null;
  consent_note: {note: string; at: string} | null; crew: Crew[]; review_open: boolean;
}
export type BoatSummary = Omit<Boat, 'owner' | 'crew' | 'consent_note'> & {crew_count: number; has_note: boolean};
export type BoatFields = Partial<Record<'name' | 'port' | 'landing' | 'instagram' | 'booking_url' | 'phone_public', string | null>>;
export interface BoatEdit {fields?: BoatFields; status?: 'verified' | 'rejected'; consent_note?: string | null}
export interface BoatResult {boat: Boat; sends?: number; held?: string}
export interface InviteResult {contact_id: string; sends: number; created: boolean}
export interface ContactDetail {
  contact: ContactRef & {source: string | null; home_port: string | null; created_at: string; last_seen_at: string; messages_today: number; blocked_from: string | null};
  boats: {id: string; name: string; slug: string; status: string; relation: 'owner' | 'crew'}[];
  messages: {direction: 'in' | 'out'; body: string | null; intent: string | null; status: string; created_at: string; team: boolean; media: number}[];
  export: string;
}

// ---- TA-S7: post insights (server/advisor/social/insights.ts) ----
export const SOCIAL_COLUMNS = ['views', 'reach', 'likes', 'comments', 'saved', 'shares', 'follows', 'profile_visits'] as const;
export type SocialTotals = Record<typeof SOCIAL_COLUMNS[number], number>;
export type SurfaceStats = SocialTotals & {link_taps: number; day: string; fetched_at: string; notes: string[]};
export interface PostStats {instagram: SurfaceStats | null; facebook: SurfaceStats | null; chats: number}

// ---- TA-W4: the Funnel (server/advisor/admin/funnel.ts) ----
export interface Funnel {
  days: 7 | 30; since: string; generated_at: string;
  contacts: {new: number; sources: string[]; by_day: {day: string; total: number; by_source: Record<string, number>}[]};
  messages: {inbound: number; by_intent: {intent: string; count: number}[]};
  replies: {outbound: number; contacts: number; per_contact: number | null};
  unconfirmed_replies: {held: number; sending: number; unknown: number; other: number; pending: number};   // SCA-214
  return_rate: {active: number; returning: number; rate: number | null};
  boats: {verified: number; verified_total: number; pending: number; reports_published: number; boats_reporting: number; reports_per_boat: number | null};
  photos: {submitted: number; approved: number};
  consent: {boats: number; given: number; rate: number | null};
  social: {posts: number; instagram: SocialTotals; facebook: SocialTotals; by_kind: ({kind: string; posts: number; chats: number} & SocialTotals)[];   // TA-S7
    chats_from_posts: number; chats_from_instagram: number; site_visits_per_post: null};
  analytics: {available: boolean; reason: 'not-configured' | 'no-data' | 'error' | null;
    llm: {feature: string; calls: number; input_tokens: number; output_tokens: number}[];
    turns: {count: number; p50_ms: number | null; p95_ms: number | null};
    pages: {event: string; source: string; count: number}[]};
}

// ---- TA-A4: Rules (server/advisor/admin/rules.ts) ----
export interface Rule {
  id: string; region: string; jurisdiction: string; species_key: string; species_label: string;
  size_min_in: number | null; size_max_in: number | null; bag_limit: number | null; bag_notes: string | null;
  season_open: string | null; season_close: string | null; depth_limit_ft: number | null; area_notes: string | null; gear_notes: string | null;
  source_name: string; source_url: string; reviewed_at: string; review_due: string; status: 'active' | 'review' | 'retired';
  updated_by: string; updated_at: string; due: boolean;
}
export interface RulesList {rules: Rule[]; today: string; jurisdictions: string[]; regions: {id: string; jurisdiction: string}[]; species: {key: string; name: string}[]}
export type RuleFields = Partial<Record<'species_label' | 'size_min_in' | 'size_max_in' | 'bag_limit' | 'bag_notes' | 'season_open' | 'season_close' |
  'depth_limit_ft' | 'area_notes' | 'gear_notes' | 'source_name' | 'source_url', string | number | null>>;
export interface NewRule extends RuleFields {jurisdiction: string; region: string; species_key: string}

// ---- TA-S1: social posts (server/advisor/admin/posts.ts postView) ----
export interface PostMedia {id: string; kind: string; has_person: boolean | null; publish_state: string; credit: string | null; review_open: boolean; thumb: string | null; original: string | null}
export interface Post {
  id: string; kind: string; region: string; status: string; caption: string; caption_stats: {length: number; hashtags: number; mentions: number};
  targets: string[]; allowed_targets: string[]; collaborators: string[]; user_tags: {username: string; x: number; y: number}[];
  scheduled_for: string | null; error: string | null; created_by: string; approved_by: string | null; approved_at: string | null; posted_at: string | null;
  created_at: string; updated_at: string; boat: {id: string; name: string; slug: string; status: string; instagram: string | null} | null;
  media: PostMedia[]; review_id: string | null; hold: string | null;
  ig_media_id: string | null; fb_post_id: string | null; fb_story_id: string | null; collab_status: string | null;   // TA-S2
  graphics?: string[];   // TA-S4: admin preview URLs of a daily card, roundup slides or Story card
  stats?: PostStats | null;   // TA-S7: a posted post's latest insights and the chats it started
}
/** GET /api/admin/posts/calendar (TA-S4, server/advisor/social/calendar.ts calendarWeek). */
export interface WeekPost {id: string; kind: string; region: string; status: string; at: string; scheduled_for: string | null; posted_at: string | null; boat: string | null; summary: string}
export interface WeekSlot {slot: string; kind: string; region: string; time: string; at: string; capacity: number; posts: WeekPost[]; empty: boolean; past: boolean}
export interface WeekDay {date: string; weekday: string; slots: WeekSlot[]; others: WeekPost[]}
export interface CalendarWeek {tz: string; start: string; end: string; days: WeekDay[]}
/** POST /api/admin/posts/:id/{publish,schedule,retry} (TA-S2). */
export interface PostActionResult {post: Post; outcome?: string; error?: string}
export type PostSummary = Pick<Post, 'id' | 'kind' | 'region' | 'status' | 'ig_media_id' | 'fb_post_id' | 'fb_story_id' | 'collab_status' | 'updated_at'> & {media_count: number};
export interface PostsPage {posts: PostSummary[]; next: string | null}
export const POST_STATUSES: readonly string[] = ['all', 'draft', 'approved', 'scheduled', 'publishing', 'posted', 'partial', 'failed', 'rejected'];
export const POST_KINDS: readonly string[] = ['photo', 'carousel', 'reel', 'story', 'daily', 'roundup'];
/** The query string for a Posts page. */
export function postsPath(status: string, kind: string, cursor?: string | null): string {
  const q = new URLSearchParams({status: status || 'all'});
  if (kind) q.set('kind', kind);
  if (cursor) q.set('cursor', cursor);
  return `/api/admin/posts?${q}`;
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {credentials: 'same-origin', ...init});
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message = isObject(data) && typeof data.error === 'string' ? data.error : `HTTP ${response.status}`;
    throw new ApiError(response.status, message);
  }
  if (!isObject(data)) {
    // An unreadable acknowledgement does not tell us whether a write took effect.
    throw new ApiError(response.status, init?.method === 'POST'
      ? 'The server did not confirm the change. Reload to check before trying again.' : 'Invalid admin response');
  }
  return data as T;
}

/** The query string for a queue page. */
export function queuePath(status: string, kind: string, cursor?: string | null): string {
  const q = new URLSearchParams({status});
  if (kind) q.set('kind', kind);
  if (cursor) q.set('cursor', cursor);
  return `/api/admin/reviews?${q}`;
}

function isReviewSummary(item: unknown): item is ReviewSummary {
  return isObject(item) && typeof item.id === 'string' && typeof item.ref_id === 'string' &&
    typeof item.reason === 'string' && typeof item.opened_at === 'string' && KINDS.some(kind => kind === item.kind) &&
    STATUSES.some(status => status !== 'all' && status === item.status) &&
    (item.decided_at === null || typeof item.decided_at === 'string');
}

export async function getQueue(status: string, kind: string, cursor?: string | null): Promise<QueuePage> {
  const page = await call<Record<string, unknown>>(queuePath(status, kind, cursor));
  if (!Array.isArray(page.items) || !page.items.every(isReviewSummary) || (page.next !== null && typeof page.next !== 'string')) {
    throw new Error('Invalid admin queue response');
  }
  return {items: page.items, next: page.next};
}
export async function getReview(id: string): Promise<QueueItem> {
  const {review} = await call<{review: QueueItem}>(`/api/admin/reviews/${encodeURIComponent(id)}`);
  if (!isReviewSummary(review) || review.id !== id || !(review.note === null || typeof review.note === 'string') ||
    !(review.detail === null || isObject(review.detail))) throw new Error('Invalid admin review response');
  return review;
}
export async function getHealth(): Promise<Health> {
  const health = await call<Health>('/api/admin/health', {redirect: 'error'});
  if (health?.enabled !== true || typeof health.checked_at !== 'string') throw new Error('Invalid admin health response');
  return health;
}
export const decide = (id: string, body: DecisionBody): Promise<DecisionResult> =>
  call(`/api/admin/reviews/${encodeURIComponent(id)}`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});

const postJson = <T>(path: string, data: unknown): Promise<T> =>
  call(path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)});

export const getBoats = (cursor?: string | null): Promise<{boats: BoatSummary[]; next: string | null}> => call(`/api/admin/boats${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
export const getBoat = (id: string): Promise<Boat> => call<{boat: Boat}>(`/api/admin/boats/${encodeURIComponent(id)}`).then(r => r.boat);
export const editBoat = (id: string, edit: BoatEdit): Promise<BoatResult> => postJson(`/api/admin/boats/${encodeURIComponent(id)}`, edit);
export const removeCrew = (boat: string, contact: string): Promise<{boat: Boat}> =>
  postJson(`/api/admin/boats/${encodeURIComponent(boat)}/crew/${encodeURIComponent(contact)}/remove`, {});
export const invite = (phone: string, boatName: string, language: 'en' | 'es'): Promise<InviteResult> =>
  postJson('/api/admin/boats/invite', {phone, ...(boatName.trim() ? {boat_name: boatName.trim()} : {}), language});
export const getContact = (id: string): Promise<ContactDetail> => call(`/api/admin/contacts/${encodeURIComponent(id)}`);
export const setBlocked = (id: string, blocked: boolean): Promise<{status: string}> => postJson(`/api/admin/contacts/${encodeURIComponent(id)}/block`, {blocked});
export const getFunnel = (days: 7 | 30): Promise<Funnel> => call(`/api/admin/funnel?days=${days}`);
export const subscribeWebhooks = (): Promise<{subscribed: boolean; fields: string}> => postJson('/api/admin/meta/subscribe', {});   // TA-S6
// ---- K-10: incident holds (server/incident-holds.ts) ----
export interface Hold {id: string; trip_id: string | null; account: string | null; account_closed: boolean; reason: string; set_by: string; set_at: string; lifted_by: string | null; lifted_at: string | null; lift_reason: string | null}
export const getHolds = (): Promise<{holds: Hold[]}> => call('/api/admin/holds');
export const placeHold = (hold: Record<string, string>): Promise<{hold: Hold}> => postJson('/api/admin/holds', hold);
export const liftHold = (id: string, reason: string): Promise<{hold: Hold}> => postJson(`/api/admin/holds/${encodeURIComponent(id)}/lift`, {reason});
export const getPosts = (status: string, kind: string, cursor?: string | null): Promise<PostsPage> => call(postsPath(status, kind, cursor));
export const getPost = (id: string): Promise<Post> => call<{post: Post}>(`/api/admin/posts/${encodeURIComponent(id)}`).then(r => r.post);
export const publishPost = (id: string): Promise<PostActionResult> => postJson(`/api/admin/posts/${encodeURIComponent(id)}/publish`, {});
export const schedulePost = (id: string, scheduledFor: string | null): Promise<PostActionResult> => postJson(`/api/admin/posts/${encodeURIComponent(id)}/schedule`, {scheduled_for: scheduledFor});
export const retryPost = (id: string): Promise<PostActionResult> => postJson(`/api/admin/posts/${encodeURIComponent(id)}/retry`, {});
export const getCalendar = (start: string | null): Promise<CalendarWeek> => call(`/api/admin/posts/calendar${start ? `?start=${encodeURIComponent(start)}` : ''}`);
export function rulesPath(jurisdiction: string, status: string): string {
  const q = new URLSearchParams();
  if (jurisdiction) q.set('jurisdiction', jurisdiction);
  if (status) q.set('status', status);
  const query = q.toString();
  return `/api/admin/rules${query ? `?${query}` : ''}`;
}
export const getRules = (jurisdiction: string, status: string): Promise<RulesList> => call(rulesPath(jurisdiction, status));
export const createRule = (rule: NewRule): Promise<{rule: Rule}> => postJson('/api/admin/rules', rule);
export const editRule = (id: string, fields: RuleFields): Promise<{rule: Rule}> => postJson(`/api/admin/rules/${encodeURIComponent(id)}`, fields);
export const retireRule = (id: string): Promise<{rule: Rule}> => postJson(`/api/admin/rules/${encodeURIComponent(id)}/retire`, {});
/** The admin app's link to a contact (08: reached by id from a review or a boat only). */
export const contactHref = (id: string): string => `#contact/${encodeURIComponent(id)}`;

/** A short local time for an ISO timestamp. */
export const when = (iso: string | null | undefined): string => {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('en-US', {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'});
};

/** TA-V2: a vision provider's Health line: not configured, or skipped until / available, with its last answer. */
export function visionLine(v: Health['vision'][number]): string {
  if (!v.configured) return ADMIN_COPY.providerNotConfigured;
  const state = v.down_until ? ADMIN_COPY.providerDown(when(v.down_until)) : ADMIN_COPY.providerUp;
  return `${state} · ${ADMIN_COPY.providerLastOk(when(v.last_ok_at) || ADMIN_COPY.providerNever)}`;
}

// ---- Charter fleet (/api/admin/fleet/*; charter-fleet design § 12, § 13) ----
/** A fleet admin API path: '/api/admin/fleet/<path>' with the non-empty query values. */
export function fleetPath(path: string, query: Record<string, string | null | undefined> = {}): string {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value) q.set(key, value);
  const text = q.toString();
  return `/api/admin/fleet/${path}${text ? `?${text}` : ''}`;
}
export const getFleet = <T>(path: string, query?: Record<string, string | null | undefined>): Promise<T> => call(fleetPath(path, query));
export const postFleet = <T>(path: string, data: unknown): Promise<T> => postJson(fleetPath(path), data);
// ---- K-20: the safety stop (server/trip-safety.ts) ----
export interface SafetyReport {stop: {id: string; kind: 'stopped' | 'ended'; at: number; seen: string} | null; may_restart: boolean; staged: Record<string, string>;
  stops: {id: string; kind: string; open: string | null; at: number; seen: string; trip_id: string | null; cause: string | null; restarted_at: number | null}[];
  checks: {which: string; state: 'failed' | 'cannot'; trip_id: string; at: number; seen: string; source_late: number | null}[]; test: {at: number; passed: boolean; arrived: Record<string, number>} | null}
export const getSafety = (): Promise<SafetyReport> => call('/api/admin/safety');
export const postSafety = (path: 'tests' | 'restart' | 'end', data: unknown): Promise<SafetyReport> => postJson(`/api/admin/safety/${path}`, data);
// ---- K-06: the daily truth check and the sales stop (server/truth-check.ts) ----
export interface SalesDay {day: string; finished_at: string | null; answered: number | null; total: number | null; green: boolean | null; share: string | null; message: string | null; opened_at: string | null;
  misses: {point: string; day: string; species: string; reason: string}[]; summary: string[]; ages: Record<string, number | null> | null}
export interface SalesReport {open: boolean; why: string | null; start: string | null; checked_at: string; days: SalesDay[]}
export const getSales = (): Promise<SalesReport> => call('/api/admin/sales');
export const startSales = (day: string): Promise<SalesReport> => postJson('/api/admin/sales/start', {day});

/** Only the private, no-content capability response enables Fleet navigation. */
/** The computers that build the forecasts (server/routes/feed-hosts.ts). */
export interface FeedHosts {now: number; feed_age_minutes: number | null; lease: {number: number; holder: string; since: number; ready: boolean} | null;
  hosts: {host: string; reported_at: number | null; building: boolean}[]}
export const getFeedHosts = (): Promise<FeedHosts> => call('/api/admin/feed-hosts');
export const moveFeedLease = (to: string, lease: number): Promise<FeedHosts> =>
  call('/api/admin/feed-hosts/move', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({to, lease})});

export async function getFleetEnabled(): Promise<boolean> {
  const response = await fetch(fleetPath('capability'), {credentials: 'same-origin', redirect: 'error'});
  if (response.status === 401 || response.status === 403) throw new ApiError(response.status, `HTTP ${response.status}`);
  return response.status === 204;
}

// ---- CF-31: fleet reviews and vessels (server/fleet/admin/reviews.ts, vessels.ts) ----
export const FLEET_REVIEW_KINDS = ['merge', 'mmsi', 'class', 'fact-conflict', 'change', 'vanished', 'advisor-link', 'scope', 'profile-import'] as const;
export type FleetReviewKind = typeof FLEET_REVIEW_KINDS[number];
export const FLEET_REVIEW_STATUSES = ['open', 'decided', 'dismissed', 'all'] as const;
export type FleetAction = 'same-vessel' | 'new-vessel' | 'set-mmsi' | 'reject-mmsi' | 'set-class' | 'set-status' | 'confirm' | 'dismiss';
export const VESSEL_CLASSES = ['six-pack', 'inspected-party', 'long-range'] as const;
export const VESSEL_STATUSES = ['active', 'inactive', 'sold', 'excluded'] as const;
export const PROFILE_STATUSES = ['listed', 'hidden'] as const;
export const MAP_CONSENTS = ['none', 'aggregate', 'named'] as const;
export const WATERS = ['ocean', 'bay', 'delta', 'inland'] as const;
export interface FleetReview {
  id: string; region: string; kind: FleetReviewKind; subject_id: string | null; subject_name?: string | null; subject_slug?: string | null;
  candidate: unknown; proposal: unknown; decision: unknown; score: number | null; status: 'open' | 'decided' | 'dismissed';
  decided_by: string | null; decided_at: string | null; opened_at: string; run_id: string | null; actions?: FleetAction[];
}
export interface FleetDecision {action: FleetAction; vessel_id?: string; mmsi?: string; vessel_class?: string; status?: string; note?: string}
/** A vessel in the list (vessels.ts listVessels). `pinned` is ['*'] when the pin record is unreadable. */
export interface FleetVesselRow {
  id: string; region: string; slug: string; name: string; operator_id: string | null; port_id: string | null; landing_id: string | null;
  vessel_class: string | null; mmsi: string | null; uscg_doc: string | null; status: string; profile_status: string;
  completeness: number | null; last_seen_at: string | null; updated_at: string; ais_watched: boolean; open_reviews: number; pinned: string[];
}
/** A column's pin: who set it and when; true when pinned_json is unreadable (everything is pinned); null when unpinned. */
export type FleetPin = {by: string; at: string; fact_id: string} | true | null;
export interface FleetFact {
  id: string; field: string; value: unknown; source_id: string; source_url: string; method: string; confidence: number; rights: string;
  retrieved_at: string; first_seen_at: string; last_seen_at: string; superseded_at: string | null; superseded_by: string | null; run_id: string | null;
}
/** GET /api/admin/fleet/vessels/:id (vessels.ts vesselDetail). */
export interface FleetVesselDetail {
  legal_demand?: {reason: string; held_at: string} | null;
  vessel: Record<string, unknown> & {id: string; region: string; slug: string; name: string; status: string; profile_status: string;
    map_display_consent: string; removal_requested_at: string | null; has_page: boolean; completeness: number | null; pinned: string[]};
  fields: Record<string, {value: unknown; pinned: FleetPin; fact_id: string | null}>;
  facts: FleetFact[];
  aliases: {alias: string; alias_norm: string; kind: string; source_url: string | null; first_seen_at: string; last_seen_at: string}[];
  offerings: (Record<string, unknown> & {id: string; name: string; trip_type: string | null; status: string; price_cents: number | null; departs_local: string | null;
    season_from: string | null; season_to: string | null})[];
  changes: {id: string; kind: string; before: unknown; after: unknown; detected_at: string; run_id: string | null; review_id: string | null}[];
  watch: {region: string; mmsi: string; match_method: string; confidence: number | null; status: string; ais_name: string | null; last_seen_at: string | null; positions_30d: number | null}[];
  trips: {id: string; mmsi: string; departed_at: string; returned_at: string | null; local_date: string; status: string; trip_type_inferred: string | null;
    distance_nm: number | null; fishing_min: number | null; claims: {rung: string; count: number; caveat: string}[]}[];
  advisor_boats: {id: string; slug: string; name: string; port: string; status: string}[];
  open_reviews: {id: string; kind: FleetReviewKind; score: number | null; opened_at: string}[];
  operator: {id: string; slug: string; name: string; consent_status: string; outreach_status: string} | null;
}
export type FleetFieldValue = string | number | string[] | null;
export interface FleetVesselEdit {fields?: Record<string, FleetFieldValue>; unpin?: string[]; removal_requested?: true}
export interface FleetVesselQuery {region?: string; port?: string; class?: string; status?: string; profile_status?: string; ais?: string; completeness_max?: string}

export const getFleetReviews = (status: string, kind: string, region: string, cursor?: string | null): Promise<{reviews: FleetReview[]; next: string | null}> =>
  getFleet('reviews', {status: status || 'open', kind, region, cursor});
export const decideFleetReview = (id: string, decision: FleetDecision): Promise<{review: FleetReview; repeated?: true}> =>
  postFleet(`reviews/${encodeURIComponent(id)}`, decision);
export const getFleetVessels = (filters: FleetVesselQuery, cursor?: string | null): Promise<{vessels: FleetVesselRow[]; next: string | null}> =>
  getFleet('vessels', {...filters, cursor});
export const getFleetVessel = (id: string): Promise<FleetVesselDetail> => getFleet(`vessels/${encodeURIComponent(id)}`);
export const editFleetVessel = (id: string, edit: FleetVesselEdit): Promise<FleetVesselDetail> => postFleet(`vessels/${encodeURIComponent(id)}`, edit);

// Erase a boat, or hide it under a legal demand (server/fleet/erase.ts).
/** A radio number, call sign, registration or name that can be another boat's too, with what the database knows of it (erase.ts Weak). */
export interface EraseNumber {key: string; kind: string; value: string; rows: number; seen: string[]; since: string | null; other_boat: boolean}
export interface ErasePreview {name: string; total: number; rows: Record<string, number>; operator_too: boolean; same_boat: {id: string; name: string}[];
  look_alikes: {id: string; name: string; region: string}[]; waits_for_lawyer: number; numbers: EraseNumber[]; outside: {store: string; who: string; hours: number; what: string}[]}
export interface FleetErasure {id: string; requested_at: string; rows: number; finished_at: string | null; owner_text: string | null;
  stores: {store: string; who: string; what: string; due_at: string; done_at: string | null; removed: number | null; overdue: boolean; posts?: string[]; radios?: string[]; texts?: string[]; numbers?: EraseNumber[]; regions?: string[]; undecided?: number}[]}
export const getErasePreview = (id: string): Promise<ErasePreview> => getFleet(`vessels/${encodeURIComponent(id)}/erase`);
export const eraseFleetVessel = (id: string, name: string, only: string[]): Promise<FleetErasure> => postFleet(`vessels/${encodeURIComponent(id)}/erase`, {confirm_name: name, cannot_be_undone: true, only_this_boats: only});
export const confirmEraseNumber = (id: string, key: string): Promise<FleetErasure> => postFleet(`erasures/${encodeURIComponent(id)}/confirm`, {only_this_boats: key});
export const setLegalDemand = (id: string, change: {reason: string} | {release: true}): Promise<{owner_text?: string}> => postFleet(`vessels/${encodeURIComponent(id)}/legal-demand`, change);
export const getFleetErasures = (): Promise<{erasures: FleetErasure[]}> => getFleet('erasures');
export const postEraseReceipt = (id: string, store: string, removed: number): Promise<unknown> => postFleet(`erasures/${encodeURIComponent(id)}/receipt`, {store, removed});

/** A source URL as a link target: plain https only (an admin:<id> source is never a link). */
export function httpsUrl(url: unknown): string | null {
  if (typeof url !== 'string' || !url.startsWith('https://')) return null;
  try { return new URL(url).protocol === 'https:' ? url : null; } catch { return null; }
}
/** A JSON value as one short line for the admin's tables. */
export function valueText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value) && value.every(v => v === null || typeof v !== 'object')) return value.map(v => String(v)).join(', ');
  return JSON.stringify(value);
}
// ---- end CF-31 ----
