// Two made-up boats of one operator with a row in every table that can hold a boat, the way its writer stores it. tests/test_fleet_erase.mjs erases the
// first one in memory, and holds that every table with a rule has a row here; scripts/staging/erase.mjs does it on the staging copy, with boats of its own.
// So a new table that is added here is in both. `put(table, row)`: the first column of each row finds it again.
import {createHash} from 'node:crypto';

export const sha = s => createHash('sha256').update(s, 'utf8').digest('hex'), id32 = s => sha(s).slice(0, 32);
const later = (at, days) => new Date(Date.parse(at) + days * 86_400_000).toISOString(), day = (at, days = 0) => later(at, days).slice(0, 10);

/** `b`: its numbers and names, and `n` (ends the ids of its rows), `op` (the operator), `at` (when it was first seen), `season`, `port`, `crew` (a contact), `posted` (it has a post on Instagram). */
export function fillBoat(put, b) {
  const {n, at, season} = b, end = later(at, 4), times = {created_at: at, updated_at: at}, seen = {first_seen_at: at, last_seen_at: at};
  put('fleet_vessels', {id: b.id, region: 'CA', slug: b.slug, name: b.name, name_norm: b.norm, operator_id: b.op, page_yes_operator_id: b.op, port_id: 'morro-bay', vessel_class: 'six-pack', uscg_doc: b.doc, state_reg: b.reg, hull_id: b.hin,
    call_sign: b.cs, mmsi: b.mmsi, website: `https://${b.slug}.example.com/`, profile_status: 'listed', ...seen, ...times});
  put('fleet_vessel_facts', {id: id32('fact' + n), vessel_id: b.id, field: 'mmsi', value_json: JSON.stringify(b.mmsi), value_key: 'k', source_id: 'operator-site', source_url: `https://example.com/${b.slug}.html`, method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: at, ...seen});
  put('fleet_aliases', {vessel_id: b.id, alias_norm: b.alias.replace(' ', '').toUpperCase(), alias: b.alias, kind: 'former-name', ...seen});
  put('fleet_offerings', {id: id32('offer' + n), vessel_id: b.id, name: 'Full day', trip_type: 'full-day', updated_at: at});
  put('fleet_departures', {id: id32('dep' + n), offering_id: id32('offer' + n), vessel_id: b.id, date: day(at, 8), source_url: 'https://example.com/s', retrieved_at: at});
  put('fleet_reviews', {id: id32('review' + n), region: 'CA', kind: 'class', subject_id: b.id, candidate_json: JSON.stringify({name: b.name}), opened_at: at});
  put('fleet_changes', {id: id32('change' + n), vessel_id: b.id, kind: 'renamed', before_json: JSON.stringify(b.alias), after_json: JSON.stringify(b.name), detected_at: at});
  put('fleet_link_clicks', {vessel_id: b.id, target: 'website', placement: 'profile', day: day(at), count: 3});
  put('fleet_page_requests', {id: id32('request' + n), vessel_id: b.id, kind: 'fix', what: `${b.name} carries six`, reach: 'owner@example.com', source: 'page', created_at: at, due_at: end});
  put('fleet_ais_watch', {mmsi: b.mmsi, region: 'CA', vessel_id: b.id, match_method: 'fcc-uls', confidence: 1, status: 'watched', ais_name: b.name.toUpperCase(), ais_call_sign: b.cs, ...seen, updated_at: at});
  put('fleet_trips', {id: b.trip, region: 'CA', vessel_id: b.id, mmsi: b.mmsi, departed_at: at, local_date: day(at), season, source: 'aisstream', rights: 'internal-only', classifier_version: '1', computed_at: at});
  put('fleet_segments', {id: id32('seg' + n), trip_id: b.trip, seq: 1, kind: 'drift-anchor', started_at: at, ended_at: end});
  put('fleet_events', {id: id32('event' + n), trip_id: b.trip, segment_id: id32('seg' + n), vessel_id: b.id, region: 'CA', kind: 'drift-anchor', lat: 35, lon: -121, started_at: at, ended_at: end, dwell_min: 60, season, source: 'aisstream', rights: 'internal-only', classifier_version: '1'});
  put('fleet_aggregates', {id: id32('cell' + n), region: 'CA', module: 'grid', params_json: '{}', cell_id: 'c' + n, lat: 35, lon: -121, season, kind: 'drift-anchor', vessels_n: 1, rights: 'internal-only', computed_at: at});
  put('fleet_segment_labels', {id: 'label-' + n, trip_id: b.trip, started_at: at, ended_at: end, label: 'fishing', labeller: 'agent:x', created_at: at});
  put('fleet_trip_reports', {trip_id: b.trip, report_kind: 'advisor', report_ref: 'report-' + n, match: 'boat-date', confidence: 0.9, created_at: at});
  put('advisor_boats', {id: b.boat, slug: b.slug + '-text', name: b.name, port: b.port, region: 'morro-bay', status: 'verified', fleet_vessel_id: b.id, ...times});
  put('advisor_contacts', {id: 'contact-' + n, channel: 'web', boat_id: b.boat, last_seen_at: at, ...times});
  put('advisor_crew', {boat_id: b.boat, contact_id: b.crew, added_by: 'x', added_at: at});
  put('advisor_media', {id: 'media-' + n, contact_id: b.crew, boat_id: b.boat, kind: 'image', mime: 'image/jpeg', bytes: 1, r2_key: `advisor/media/${b.crew}/media-${n}.jpg`, sha256: 'x', created_at: at});
  put('advisor_reports', {id: 'report-' + n, boat_id: b.boat, region: 'morro-bay', port: 'morro-bay', report_date: day(at), counts_json: '[]', source: 'text', status: 'published', ...times});
  put('advisor_report_edits', {id: 'edit-' + n, report_id: 'report-' + n, patch_json: '[]', created_at: at});
  put('advisor_posts', {id: 'post-' + n, kind: 'photo', region: 'morro-bay', boat_id: b.boat, media_json: '[]', caption: `Aboard ${b.name}`, targets_json: '[]', ...(b.posted ? {ig_media_id: 'ig-' + n} : {}), created_by: 'x', ...times});
  put('advisor_post_stats', {post_id: 'post-' + n, platform: 'instagram', day: day(at, 1), raw_json: '{}', fetched_at: at});
  put('advisor_reviews', {id: 'areview-' + n, kind: 'report', ref_id: 'report-' + n, reason: 'x', opened_at: at});
  put('advisor_review_events', {id: 'aevent-' + n, review_id: 'areview-' + n, kind: 'report', decision: 'approve', actor: 'x'});
  put('advisor_daily_answers', {key: `${b.port}:${day(at)}`, text_en: `${b.name} did well`, text_es: b.name, inputs_hash: 'x', generated_at: at});
  put('job_state', {key: 'advisor.boat-note.' + b.boat, value: `"${b.name}"`, updated_at: at});
}

/** The operator of both, with his yes to their pages in writing (`yes`), and what others' rows say of the first one. `n` ends the ids. */
export function fillOperator(put, a, b, {admin, yes, name = `${a.name} Sportfishing`, slug = `${a.slug}-sportfishing`, n = ''}) {
  const {at} = a;
  put('fleet_operators', {id: a.op, region: 'CA', slug, name, lead_score_json: JSON.stringify({why: [{boat: a.name}]}),
    consent_status: 'content-sharing', consent_scope_json: yes, consent_recorded_by: admin, consent_recorded_at: at, created_at: at, updated_at: at});
  put('fleet_outreach', {id: 'out-1' + n, operator_id: a.op, kind: 'note', body: `Spoke about ${a.name}`, created_by: admin, created_at: at});
  put('fleet_runs', {id: `run-1${n}:ingest`, region: 'CA', step: 'ingest', sink: 'worker', started_at: at, counts_json: JSON.stringify({renamed: [a.name]}), error: `slug: ${a.slug} already taken`});
  put('fleet_runs', {id: `run-2${n}:ingest`, region: 'CA', step: 'ingest', sink: 'worker', started_at: at, counts_json: JSON.stringify({renamed: [b.name]}), error: `slug: ${b.slug} already taken`});
  put('advisor_messages', {id: 'message-1' + n, contact_id: 'contact-9' + n, direction: 'in', channel: 'web', status: 'done', body: `Is ${a.name} going out?`, created_at: at});
}
