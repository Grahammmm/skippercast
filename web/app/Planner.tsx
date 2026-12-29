// The day planner inside the trip dialog (FE-51, #602): spots, layers and the
// GPX hand-off, rendered from web/planner.ts's signals. It replaces v1's
// dist/export-ui.js markup with the same controls, ids and copy, so a plan reads
// and exports as before. Loaded with the planner on first open. Styles:
// web/app/trip.css. SC0707-10: every word is a catalogue id read at render in the
// chosen language; the model's English messages go through web/planner-copy.ts.
import {useEffect, useLayoutEffect, useRef} from 'preact/hooks';
import {signal} from '@preact/signals';
import {coordinates} from '../state.ts';
import {session} from '../account.ts';
import {formatCoordinates} from '../../dist/coordinates.js';
import {USER_WAYPOINT_CATEGORIES} from '../../dist/trip-export.js';
import type {Filters, LayerKey, Planner as Model, Preset, ProtectedHit, Target, TripSpecies} from '../planner.ts';
import {ALERT_STORAGE_NOTE, PORTS_FAILED_NOTE, sharedConfidence, type AlertLegsFn} from '../planner.ts';
import {AREA_NOTE} from '../planner-alerts.ts';
import {openBriefAlerts} from '../brief-alerts.ts';
import {readableDate, readableDates} from '../dates.ts';
import {EnglishDetail} from './EnglishDetail.tsx';
import {tripLegs} from '../trip-legs.ts';
import {clockText, DEFAULT_TIMING, MAX_FISH_MIN, parseTiming, tripTimes} from '../trip-times.ts';
import {tripStopForecast} from '../trip-forecast.ts';
import {forecastPointName} from '../conditions.ts';
import {currentBrief, ensureRegionalForecast, regionalForecast, savedForecast, shownRegion} from '../brief/Brief.tsx';
import {savedBoat} from '../../dist/boat-handling.js';
import {BOAT_MAX, OVERDUE_MAX, seedFloatPlan, type FloatField, type FloatReason} from '../float-plan.ts';
import {regionInfo} from './region-info.ts';
import {hour, profile} from '../state.ts';
import {protectedScreen} from '../trip.ts';
import {cruiseSpeed, hasOwnLimits, limitsFor} from '../limits.ts';
import {landWater, loadLandWaterLines, type LandWaterState} from '../land-water.ts';
import {language, t, type Language, type StringId} from '../i18n.ts';
import {categoryText, countText, evidenceLabel, fitText, hitReading, nmText, plannerText, plannerVerdict, reefTerrainText, routeStatusText} from '../planner-copy.ts';
import {PlanRules} from './PlanRules.tsx';
import {waterRoute, type Route, type RoutePoint} from '../route.ts';
// Leg routes over the land/water product and lines the Boat brief reads (FSC-05), kept until either changes so a re-render does not search again.
let legRoutes: {model: unknown; lines: unknown; byKey: Map<string, Route>} | null = null;
function legRoute(lw: LandWaterState, id: string): (a: RoutePoint, b: RoutePoint) => Route {
  const model = lw.state === 'ready' && lw.region === id ? lw.model : null;
  if (!(legRoutes && legRoutes.model === model && legRoutes.lines === lw.lines)) legRoutes = {model, lines: lw.lines, byKey: new Map()};
  const byKey = legRoutes.byKey;
  return (a, b) => { const key = `${a.latitude},${a.longitude}>${b.latitude},${b.longitude}`; if (!byKey.has(key)) byKey.set(key, waterRoute(model, lw.lines, a, b)); return byKey.get(key)!; };
}

/** Device help: the published device name (a catalogue id for a name that is not a model's own), the translated steps and the official reference. */
const DEVICE_HELP: Readonly<Record<string, readonly [StringId, StringId, string]>> = {
  generic: ['planner.help.generic', 'planner.device.generic', 'https://www8.garmin.com/manuals/webhelp/GUID-3E67C80C-0812-4EEC-BC60-699751B9CF6F/EN-US/GPSMAP_x3_OM_EN-US.pdf'],
  garmin: ['planner.deviceName.garmin', 'planner.device.garmin', 'https://support.garmin.com/en-US/?faq=zFDPlv7AnK2eNWRp2AgMkA'],
  lowrance: ['planner.deviceName.lowrance', 'planner.device.lowrance', 'https://www.lowrance.com/hds-pro/specs/'],
  simrad: ['planner.deviceName.simrad', 'planner.device.simrad', 'https://www.simrad-yachting.com/en-eu/nsx/specifications/'],
  raymarine: ['planner.deviceName.raymarine', 'planner.device.raymarine', 'https://docs.raymarine.com/81406/en-US/latest/index.html'],
  inavx: ['planner.deviceName.inavx', 'planner.device.inavx', 'https://inavx.com/h/inavx/waypoints.htm'],
};
const LAYERS: readonly (readonly [LayerKey, StringId, StringId])[] = [
  ['waypoints', 'planner.layer.waypoints', 'planner.layer.waypoints.text'],
  ['outlines', 'planner.layer.outlines', 'planner.layer.outlines.text'],
  ['alignments', 'planner.layer.alignments', 'planner.layer.alignments.text'],
  ['exclusions', 'planner.layer.exclusions', 'planner.layer.exclusions.text'],
];
/** C1 and C4 short forms, verbatim from docs/legal/disclaimers.md (placement item 4: before a chartplotter file is downloaded). The English constants; the page renders them in the chosen language. */
export const EXPORT_CAVEATS = [t('brief.planning', 'en'), t('planner.caveat.c4', 'en')] as const;
const PRESETS: readonly Preset[] = ['map', 'filtered', 'region', 'none'];

/** The spot's checkbox title and lines, as v1 listed them. */
function SpotRow({t: spot, checked, hit, showConfidence = true, onToggle}: {t: Target; checked: boolean; hit?: ProtectedHit; showConfidence?: boolean; onToggle: (on: boolean) => void}) {
  const lang = language.value;
  const depth = spot.canonical_habitat ? (spot.neighborhood_depth_ft ?? []).map(n => Math.round(n)).join('–') : spot.center_depth_ft;
  return (
    <label class="export-check">
      <input type="checkbox" data-spot={spot.id} checked={checked} onChange={e => onToggle(e.currentTarget.checked)} />
      <span>
        <strong>{spot.trip_rank ? `#${spot.trip_rank} · ${fitText(spot.trip_fit, lang)}${showConfidence && Number.isFinite(spot.evidence_confidence?.percent) ? ` · ${t('planner.spot.confidence', lang, {n: spot.evidence_confidence!.percent})}` : ''}` : spot.label}</strong>
        <small>{evidenceLabel(spot, lang)}</small>
        <small>{formatCoordinates(spot.latitude, spot.longitude, coordinates.value)}</small>
        <small>{spot.trip_rank ? spot.name : spot.id} · {t('planner.spot.grade', lang, {grade: spot.habitat_grade ?? ''})} · {depth} ft</small>
        {spot.trip_rank && spot.distance_basis && typeof spot.distance_nm === 'number' && Number.isFinite(spot.distance_nm) ? <small>{nmText(spot.distance_nm, lang)} nm {t(spot.distance_basis === 'water' ? 'planner.dist.water' : 'planner.dist.straight', lang)}</small> : null}
        {spot.trip_rank ? <small>{reefTerrainText(spot, lang)}</small> : null}
        {hit ? <small>{hitReading(hit, lang)} {t('planner.boundary.context', lang)} {hit.matches.map(m => <span key={m.url + m.name}>{m.name} · <a href={m.url} target="_blank" rel="noopener">{t('planner.boundary.link', lang, {agency: m.agency})}</a> </span>)}</small> : null}
      </span>
    </label>
  );
}

/** A leg's protected-area line after its distance and minutes: not checked, inside, or near; a checked clear leg adds nothing (no claim of safety). Plain text, so a closure's name is never markup. */
const legLine = (v: Parameters<typeof plannerVerdict>[0], lang: Language): string => { const line = plannerVerdict(v, lang); return line ? ` · ${line}` : ''; };

function BoundaryNote({hit}: {hit?: ProtectedHit}) {
  const lang = language.value;
  return hit ? <p>{hitReading(hit, lang)} {t('planner.boundary.context', lang)} {hit.matches.map(m => <span key={m.url + m.name}>{m.name} · <a href={m.url} target="_blank" rel="noopener">{t('planner.boundary.link', lang, {agency: m.agency})}</a> </span>)}</p> : null;
}

/** SC0022-11: the signed-in person's own spots as stops (plain text throughout). Add copies a name and a position into this browser's plan; the model reads the screen again on every Add. */
function SavedSpots({m}: {m: Model}) {
  const lang = language.value, state = m.savedSpotsState.value, rows = m.savedSpots.value, status = m.savedSpotsStatus.value;
  return (
    <section class="export-card" id="export-saved-spots" aria-label={t('planner.saved.aria', lang)}>
      <h3>{t('planner.saved.aria', lang)}</h3>
      <p class="export-note">{t('planner.saved.note', lang)}</p>
      {state === 'loading' ? <p role="status">{t('planner.saved.loading', lang)}</p> : null}
      {state === 'failed' ? <p role="status">{t('planner.saved.failed', lang)} <button type="button" onClick={() => void m.refreshSavedSpots()}>{t('planner.saved.retry', lang)}</button></p> : null}
      {state === 'ready' && !rows.length ? <p role="status">{t('planner.saved.none', lang)}</p> : null}
      {rows.length ? <ul aria-label={t('planner.saved.list', lang)}>{rows.map(r => <li key={r.id}>
        <strong>{r.name}</strong> <small>{formatCoordinates(r.latitude, r.longitude, coordinates.value)}</small> <small>{plannerText(r.reading, lang)}</small>{' '}
        <button type="button" disabled={r.refused} aria-label={t('planner.saved.addAria', lang, {name: r.name})} onClick={() => m.addSavedSpot(r.id)}>{t('planner.saved.add', lang)}</button>
      </li>)}</ul> : null}
      <p role="status" id="export-saved-spots-status">{plannerText(status, lang)}</p>
    </section>
  );
}

/** SC1822-04: the signed-in person's explicit "Alert me for this trip": a preview of exactly what is saved, then one private snapshot. Nothing is sent until the click. */
function AlertSave({m, legs, open}: {m: Model; legs: AlertLegsFn; open: boolean}) {
  useEffect(() => { if (!open) return; m.setAlertOpen(true); return () => m.setAlertOpen(false); }, [open, m]);
  const lang = language.value, plan = open ? m.alertPreview(legs) : null, status = m.alertStatus.value;
  if (!plan) return null;
  const p = plan.ok ? plan.preview : null, done = plan.ok && m.alertIsSaved(plan.body);
  /** K-11: the form says what the trip carries, and starts from this one. Closed again, it gives the focus back to Save. */
  const toForm = (body: Record<string, unknown>) => () => {
    const save = document.querySelector<HTMLButtonElement>('#planner-save-alert');
    if (!save) return;
    openBriefAlerts({region: m.region.id, profile: profile.peek()!, date: String(body.date), start: NaN, end: NaN, port: null, target: String(body.species), ownLimits: null, planned: body}, save);
    m.alertTaken();
  };
  return (
    <section class="export-card" id="planner-alert" aria-label={t('planner.alert.aria', lang)}>
      <h3>{t('planner.alert.aria', lang)}</h3>
      {p ? <>
        <p class="export-note" id="planner-alert-preview">{`${readableDate(p.date, lang, m.region.timezone)} · ${p.area} · ${p.target} · ${p.hours} · ${p.limits ? `${t('planner.alert.limits', lang, {wind: p.limits.wind, gust: p.limits.gust, sea: p.limits.sea})} · ${plannerText(p.boat, lang)}` : t('planner.alert.noLimits', lang)} · ${t(p.stops === 1 ? 'planner.alert.stop' : 'planner.alert.stops', lang, {n: p.stops})}, ${t(p.legs === 1 ? 'planner.alert.leg' : 'planner.alert.legs', lang, {n: p.legs})}`}</p>
        <ol aria-label={t('planner.alert.legsAria', lang)} id="planner-alert-legs">{p.legList.map((l, i) => <li key={i}>{`${l.from} → ${l.to} · ${nmText(l.nm, lang)} nm${l.basis === 'straight' ? t('planner.leg.straight', lang) : ''}${t('planner.leg.min', lang, {n: l.minutes})}${l.screen ? legLine(l.screen as Parameters<typeof plannerVerdict>[0], lang) : t('planner.alert.notChecked', lang)}`}</li>)}</ol>
        {p.legList.some(l => l.basis === 'straight') ? <p class="export-note" id="planner-alert-legs-note">{t('planner.leg.straightCaveat', lang)}{t('planner.leg.common', lang)}</p> : null}
        {p.groupNote ? <p class="export-note">{plannerText(p.groupNote, lang)}</p> : null}
        <p class="export-note">{plannerText(AREA_NOTE, lang)} {t('planner.alert.estimates', lang)}</p>
        <button type="button" id="planner-save-alert" disabled={m.alertBusy.value || done} onClick={() => void m.saveAlert(legs)}>{t('planner.alert.save', lang)}</button>
      </> : <p class="export-note" id="planner-alert-preview">{plan.ok ? '' : plannerText(plan.message, lang)}</p>}
      <p role="status" id="planner-alert-status">{plannerText(status, lang)}</p>
      {plan.ok && m.alertForm.value === JSON.stringify(plan.body) ? <button type="button" id="planner-alert-form" onClick={toForm(plan.body)}>{t('planner.alert.form', lang)}</button> : null}
    </section>
  );
}

const FLOAT_ERRORS: Readonly<Record<FloatReason, StringId>> = {'boat-long': 'planner.float.err.boat', 'overdue-long': 'planner.float.err.overdue', people: 'planner.float.err.people', time: 'planner.float.err.time',
  gap: 'planner.float.err.gap', ambiguous: 'planner.float.err.ambiguous', order: 'planner.float.err.order', date: 'planner.float.err.date', zone: 'planner.float.err.zone'};

/** SC1407-14: the optional float plan. Memory only; reaches nothing but the English offline notes the person downloads. */
function FloatPlanGroup({m}: {m: Model}) {
  const lang = language.value, v = m.floatPlan.value, errors = m.floatErrors.value as Partial<Record<FloatField, FloatReason>>;
  const err = (k: FloatField) => errors[k] ? <small class="export-note" id={`float-${k}-error`} role="status">{t(FLOAT_ERRORS[errors[k]!], lang)}</small> : null;
  const edit = (k: FloatField) => (e: Event) => m.editFloatPlan({[k]: (e.currentTarget as HTMLInputElement).value});
  return (
    <fieldset class="export-card" id="float-plan">
      <legend>{t('planner.float.title', lang)}</legend>
      <p class="export-note">{t('planner.float.note', lang)}</p>
      <div class="export-fields">
        <label>{t('planner.float.boat', lang)}<input id="float-boat" maxLength={BOAT_MAX} value={v.boat} onInput={edit('boat')} />{err('boat')}</label>
        <label>{t('planner.float.people', lang)}<input id="float-people" type="number" min="1" max="999" step="1" value={v.people} onInput={edit('people')} />{err('people')}</label>
        <label>{t('planner.float.departure', lang)}<input id="float-departure" type="time" value={v.departure} onInput={edit('departure')} />{err('departure')}</label>
        <label>{t('planner.float.backBy', lang)}<input id="float-back-by" type="time" value={v.backBy} onInput={edit('backBy')} />{err('backBy')}</label>
      </div>
      <label>{t('planner.float.overdue', lang)}<textarea id="float-overdue" maxLength={OVERDUE_MAX} rows={3} value={v.overdue} onInput={edit('overdue')} /></label>{err('overdue')}
    </fieldset>
  );
}

export function Planner({model: m, open, now}: {model: Model; open: boolean; now?: () => number}) {
  // While the dialog shows: the screen's age each minute and new boundaries refresh the counts; opening restores a saved ranked plan, else ranks an empty one (SCJ-8).
  useEffect(() => {
    if (!open) return;
    m.tick.value++;
    void m.restore();
    m.openReady();
    const bump = () => { m.tick.value++; };
    document.addEventListener('skippercast:boundaries', bump);
    const timer = setInterval(bump, 60000);
    return () => { document.removeEventListener('skippercast:boundaries', bump); clearInterval(timer); };
  }, [open, m]);

  useEffect(() => { if (!open) return; m.setSavedSpotsOpen(true); return () => m.setSavedSpotsOpen(false); }, [open, m]);

  // SC1407-14: the float plan exists only while the dialog shows (`open`); closing wipes it.
  // Seed from the saved boat and hour-based brief, independent of a port link's day alone.
  const planDate = m.draft.value.date || m.today;
  const floatSeed = (date: string) => seedFloatPlan({boat: savedBoat()?.boat, brief: currentBrief(new Date(), hour.value), shown: shownRegion(), region: m.region, date});
  useEffect(() => { if (!open) return; m.setFloatPlanOpen(true, floatSeed(m.draft.peek().date || m.today)); return () => m.setFloatPlanOpen(false); }, [open, m]);
  useEffect(() => { if (open) m.reseedFloatBackBy(floatSeed(planDate).fields.backBy); }, [open, planDate, m]);

  const lang = language.value;
  const d = m.draft.value, f = m.filters.value, s = m.summary.value, ranked = m.ranked.value, research = m.allowResearch.value;
  const blocked = !ranked || m.filtersDirty.value || !d.ids.length;
  const filter = <K extends keyof Filters>(key: K, parse: (v: string) => Filters[K]) => (e: Event) => m.setFilter(key, parse((e.currentTarget as HTMLInputElement).value));
  const device = DEVICE_HELP[deviceChoice.value] ?? DEVICE_HELP.generic!;
  const spots = m.spots.value, shared = sharedConfidence(spots);
  const port = !m.portsFailed.value && m.ports.value.find(p => p.id === f.port);
  const stops = m.orderedStops.value;
  const orderFocus = useRef<{id: string; direction: 'up' | 'down'} | null>(null);
  const orderButtons = useRef(new Map<string, HTMLButtonElement>());
  useLayoutEffect(() => {
    const wanted = orderFocus.current;
    if (!wanted) return;
    const other = wanted.direction === 'up' ? 'down' : 'up';
    (orderButtons.current.get(`${wanted.id}:${wanted.direction}`) ?? orderButtons.current.get(`${wanted.id}:${other}`))?.focus();
    orderFocus.current = null;
  }, [d.ids]);
  const move = (id: string, direction: 'up' | 'down') => {
    orderFocus.current = {id, direction};
    if (!m.moveStop(id, direction)) orderFocus.current = null;
  };
  // SC2052-09: the note (model signal) belongs to the order it was about (`ids` identity), so any later change to the stops clears it.
  const shorter = m.shorterNote.value;
  // BF-closures-everywhere: the planner's shared screen for THIS region, else null (every leg then reads not checked). Its contents are mutable, so the tick (minute and boundary updates) is read here too.
  void m.tick.value;
  const shown = protectedScreen.value, screen = shown.state === 'loaded' && shown.region === m.region.id ? shown.screen : null;
  const route = tripLegs(port ? {name: port.name, lat: port.match[0], lon: port.match[1]} : null,
    stops.map(t => ({id: t.id, name: t.name || t.label || t.id, lat: t.latitude, lon: t.longitude})), cruiseSpeed.value,
    legRoute(landWater.value, m.region.id), screen);
  // The shoreline lines are asked for once when a leg waits on them (shared with the brief's request); the legs re-render when they land.
  const alertLegs: AlertLegsFn = stops => tripLegs(port ? {name: port.name, lat: port.match[0], lon: port.match[1]} : null, stops, cruiseSpeed.value, legRoute(landWater.value, m.region.id), screen);
  const waits = route.legs.some(leg => leg.why === 'lines-needed');
  // SC2252-04: clock times from the same at-least run minutes. A half-typed or out-of-range value shows no times, never stale ones.
  const typed = timingTyped.value, setTyped = (v: {leave: string; fish: string} | null) => { timingTyped.value = v; };
  const timing = d.timing ?? DEFAULT_TIMING;
  const typeTiming = (leave: string, fish: string) => { const ok = parseTiming(leave, fish); if (ok) { m.editTiming(ok); setTyped(null); } else setTyped({leave, fish}); };
  const zone = m.region.timezone;
  const routeShown = m.routeView.value, routeText = routeStatusText(routeShown, lang, zone);
  const routeLine = routeText ?? (typeof routeShown === 'object' && routeShown.kind === 'error' ? <EnglishDetail lang={lang} prefix={false}>{routeShown.message}</EnglishDetail> : '');
  const times = typed || !stops.length ? null : tripTimes({date: d.date, zone, timing, port: port ? {lat: port.match[0], lon: port.match[1]} : null,
    stops: stops.map(s => ({id: s.id, fishing: !s.id.startsWith('user:launch-')})), route});
  const clock = (at: number, after: boolean) => `${clockText(at, zone, d.date, lang, t('planner.times.nextDay', lang))}${after ? t('planner.times.afterSunset', lang) : ''}`;
  const stopTimes = times?.state === 'ready' ? new Map(times.stops.map(s => [s.id, s])) : null;
  // SC2252-05: the regional forecast at each arrival hour, from the mark card's reader and cache. One read per opening and region, only while the plan has arrivals.
  const info = regionInfo.value, ready = times?.state === 'ready' && info?.id === m.region.id, wantRead = open && ready;
  useEffect(() => { if (open) return resetArrivalRead; }, [open, m.region.id]);
  useEffect(() => { if (wantRead && info) readArrivalForecast(info.id, info.center); }, [wantRead, open, m.region.id]);
  const read = arrivalRead.value, feed = regionalForecast.value;
  const arrival = times?.state === 'ready' && ready ? tripStopForecast({forecast: feed, region: m.region.id, now: (now ?? Date.now)(), zone, language: lang, times,
    stops: stops.map(s => ({id: s.id, lat: s.latitude, lon: s.longitude})), ownLimits: hasOwnLimits(profile.value) ? limitsFor(profile.value) : null}) : null;
  const arrivalNote = !ready ? null : arrival
    ? <p class="export-note" id="export-forecast-basis">{t('planner.forecast.basis', lang, {point: forecastPointName(info, m.region.id, arrival.point)})}{savedForecast.value ? ` ${t('planner.forecast.saved', lang)}` : ''}</p>
    : <p class="export-note" id="export-forecast-status" role="status">{t(read?.status === 'failed' || read?.status === 'done' ? 'planner.forecast.failed' : 'planner.forecast.loading', lang)}</p>;
  useEffect(() => { if (waits) void loadLandWaterLines(m.region.id); }, [waits, m]);
  const minutes = (n: number | null): string => n === null ? '' : t('planner.leg.min', lang, {n});
  const storage = session.value.state === 'signed-in' && m.storageNote.value === t('pm.storageOk', 'en') ? ALERT_STORAGE_NOTE : m.storageNote.value;

  return (
    <div id="export-content">
      <div class="export-card export-plan">
        <div class="export-fields">
          <label>{t('planner.planName', lang)}<input id="export-name" maxLength={80} value={d.name} onInput={e => m.edit({name: e.currentTarget.value})} /></label>
          <label>{t('planner.fishingDate', lang)}<input type="date" id="export-date" value={d.date} onInput={e => m.edit({date: e.currentTarget.value})} /></label>
          <label>{t('planner.times.leave', lang)}<input type="time" id="export-leave-time" step="60" value={typed?.leave ?? timing.leavePortAt} onInput={e => typeTiming(e.currentTarget.value, typed?.fish ?? String(timing.fishMin))} /></label>
          <label>{t('planner.times.fishMin', lang)}<input type="number" id="export-fish-min" min="0" max={MAX_FISH_MIN} step="1" value={typed?.fish ?? String(timing.fishMin)} onInput={e => typeTiming(typed?.leave ?? timing.leavePortAt, e.currentTarget.value)} /></label>
        </div>
        {typed ? <p class="export-note" id="export-times-invalid" role="status">{t('planner.times.invalid', lang, {max: MAX_FISH_MIN})}</p> : null}
        <p class="export-note" id="export-storage">{plannerText(storage, lang)}</p>
      </div>
      <details class="export-card" id="export-spots" open>
        <summary><span>{t('planner.step1', lang)}</span><strong id="export-selection-count">{t('planner.selected', lang, {n: d.ids.length})}</strong></summary>
        <div class="export-card-body">
          {stops.length > 0 && <section aria-label={t('planner.stops.heading', lang)}>
            <h3>{t('planner.stops.heading', lang)}</h3>
            {d.ids.length > 1 && <p><button type="button" id="export-shorter-order" disabled={m.restorePending.value} onClick={() => { m.shortenRun(); }}>{t('planner.order.shorter', lang)}</button>
              <small class="export-note" role="status" id="export-shorter-note"> {shorter?.ids === d.ids ? t(shorter.key, lang) : ''}</small></p>}
            <ol aria-label={t('planner.stops.aria', lang)}>{stops.map(stop => {
              const index = d.ids.indexOf(stop.id), name = stop.name || stop.label;
              return <li key={stop.id} data-stop-id={stop.id}>{name}{index >= 0 && (['up', 'down'] as const).map(direction =>
                (direction === 'up' ? index > 0 : index < d.ids.length - 1) ? <button key={direction} type="button" disabled={m.restorePending.value}
                  ref={el => { const key = `${stop.id}:${direction}`; if (el) orderButtons.current.set(key, el); else orderButtons.current.delete(key); }}
                  aria-label={t(direction === 'up' ? 'planner.order.upAria' : 'planner.order.downAria', lang, {name})}
                onClick={() => move(stop.id, direction)}>{t(direction === 'up' ? 'planner.order.up' : 'planner.order.down', lang)}</button> : null)}
                {stopTimes?.get(stop.id) ? <small class="export-note"> {t('planner.times.stop', lang, {arrive: clock(stopTimes.get(stop.id)!.arriveAt, stopTimes.get(stop.id)!.arriveAfterSunset), leave: clock(stopTimes.get(stop.id)!.leaveAt, stopTimes.get(stop.id)!.leaveAfterSunset)})}</small> : null}
                {arrival?.stops.get(stop.id) ? <><br /><small class="export-note" data-stop-forecast={stop.id}>{arrival.stops.get(stop.id)!.line}</small></> : null}</li>;
            })}</ol>
            {!port && <p>{t('planner.stops.noPort', lang)}</p>}
            <ol aria-label={t('planner.order.legs', lang)}>{route.legs.map((leg, i) => <li key={i}>{`${leg.from} → ${leg.to} · ${nmText(leg.nm, lang)} nm${leg.basis === 'straight' ? t('planner.leg.straight', lang) : ''}${minutes(leg.runMin)}${legLine(leg.screen, lang)}`}</li>)}</ol>
            <p>{t('planner.leg.total', lang, {nm: nmText(route.totalNm, lang), minutes: minutes(route.totalRunMin)})}</p>
            <p class="export-note">{route.legs.some(leg => leg.basis === 'straight') ? t('planner.leg.straightCaveat', lang) : ''}{t('planner.leg.common', lang)}</p>
            {arrivalNote}
            {times?.state === 'ready' ? <>
              <p id="export-back-at">{t('planner.times.back', lang, {time: clock(times.backAt, times.backAfterSunset)})}</p>
              <p class="export-note" id="export-times-note">{t('planner.times.note', lang)}{times.firstOccurrence ? ` ${t('planner.times.firstOccurrence', lang)}` : ''}{times.sunsetAt === null ? ` ${t('planner.times.noSunset', lang)}` : ''}</p>
            </> : null}
            {times?.state === 'unavailable' ? <p class="export-note" id="export-times-note">{t('planner.times.missing', lang, {what: times.reasons.map(r => t(`planner.times.why.${r}` as StringId, lang)).join(', ')})}</p> : null}
          </section>}
          {route.skipped.length > 0 && <p>{t('planner.leg.skipped', lang, {names: route.skipped.join(', ')})}</p>}
          <button class="primary export-best" id="export-best" disabled={!m.portsReady.value || m.loading.value} onClick={() => void m.selectBest()}>{t('planner.best', lang, {n: f.limit})}</button>
          {m.portsFailed.value && <p class="export-note" id="export-ports-note">{plannerText(PORTS_FAILED_NOTE, lang)}</p>}
          <p class="export-note">{t('planner.rankedNote', lang)}</p>
          <details class="export-trip-filters">
            <summary>{t('planner.filters', lang)}</summary>
            <div class="export-fields">
              <label>{t('planner.target', lang)}<select id="export-species" value={f.species} onChange={filter('species', v => v as TripSpecies)}>
                <option value="reef">{t('planner.target.reef', lang)}</option><option value="lingcod">{t('planner.target.lingcod', lang)}</option><option value="rockfish">{t('planner.target.rockfish', lang)}</option></select></label>
              <label>{t('planner.maxSpots', lang)}<select id="export-limit" value={String(f.limit)} onChange={filter('limit', Number)}>
                {[10, 20, 30, 50].map(n => <option key={n} value={String(n)}>{n}</option>)}</select></label>
              <label>{t('planner.maxDepth', lang)}<input id="export-depth" type="number" min="25" max="300" defaultValue={String(f.depth)} onChange={filter('depth', Number)} /></label>
              <label>{t('planner.searchArea', lang)}<select id="export-best-scope" value={f.scope} onChange={filter('scope', v => v as Filters['scope'])}>
                <option value="region">{t('planner.scope.region', lang)}</option><option value="map">{t('planner.scope.map', lang)}</option></select></label>
              <label>{t('planner.fromPort', lang)}<select id="export-port" value={f.port} onChange={filter('port', String)}>
                <option value="">{t('planner.noLimit', lang)}</option>{m.ports.value.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
              <label>{t('planner.maxDistance', lang)}<input id="export-distance" type="number" min="1" max="100" defaultValue={String(f.distance)} onChange={filter('distance', Number)} /></label>
            </div>
            <p class="export-note">{t('planner.distanceNote', lang)}</p>
          </details>
          <p><button id="export-map" disabled={blocked} onClick={m.showOnMap}>{t('planner.showMap', lang)}</button> <button id="export-conditions" disabled={blocked} onClick={m.checkConditions}>{t('planner.conditions', lang)}</button></p>
          <details>
            <summary>{t('planner.how', lang)}</summary>
            <p>{t('planner.how.fit', lang)}</p>
            <p>{t('planner.how.index', lang)}</p>
          </details>
          <label class="export-check"><input id="export-research" type="checkbox" checked={research} onChange={e => m.setResearch(e.currentTarget.checked)} />
            <span><strong>{t('planner.research.label', lang)}</strong><small>{t('planner.research.text', lang)}</small></span></label>
          <p class="export-note">{t('planner.research.note', lang)}</p>
          <p>{t('planner.presets.intro', lang)}</p>
          <div class="export-presets">
            {PRESETS.map(scope => <button key={scope} data-scope={scope} id={scope === 'filtered' ? 'export-filtered-research' : undefined} disabled={scope === 'filtered' && !research} onClick={() => m.preset(scope)}>{t(`planner.preset.${scope}` as StringId, lang)}</button>)}
          </div>
          <p id="export-scope-status" role="status">{readableDates(plannerText(m.scopeStatus.value, lang), lang, m.region.timezone)}</p>
          <label>{t('planner.find', lang)}<input id="export-search" type="search" placeholder={t('planner.find.placeholder', lang)} autoComplete="off" value={m.search.value} onInput={e => { m.search.value = e.currentTarget.value; }} /></label>
          {shared === null ? null : <p id="export-shared-confidence">{t('planner.sharedConfidence', lang, {n: shared})}</p>}
          <div id="export-spot-list" class="export-spot-list" role="group" aria-label={t('planner.spotList.aria', lang)}>
            {spots.length ? spots.map(spot => <SpotRow key={spot.id} t={spot} showConfidence={shared === null} checked={d.ids.includes(spot.id)} hit={m.protectedHits.value.find(h => h.id === spot.id)} onToggle={on => m.toggleSpot(spot.id, on)} />)
              : <p>{t('planner.spotList.empty', lang)}</p>}
          </div>
          {session.value.state === 'signed-in' ? <SavedSpots m={m} /> : null}
        </div>
      </details>
      <PlanRules date={d.date} species={f.species} region={m.region} />
      {open ? <FloatPlanGroup m={m} /> : null}
      <section class="export-card" aria-label={t('planner.waypoints.heading', lang)}>
        <h2>{t('planner.waypoints.heading', lang)}</h2>
        <p>{t('planner.waypoints.note', lang)}</p>
        <button id="waypoint-place" onClick={m.chooseWaypoint}>{t('planner.waypoints.place', lang)}</button>
        {m.waypointPosition.value ? <form onSubmit={e => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          m.saveWaypoint(String(data.get('name')), String(data.get('category')));
        }}>
          <p>{formatCoordinates(m.waypointPosition.value.latitude, m.waypointPosition.value.longitude, coordinates.value)}</p>
          <label>{t('planner.waypoints.name', lang)}<input name="name" maxLength={80} required /></label>
          <label for="waypoint-category">{t('planner.waypoints.category', lang)}</label><select id="waypoint-category" name="category">{USER_WAYPOINT_CATEGORIES.map(category => <option key={category} value={category}>{categoryText(category, lang)}</option>)}</select>
          <button type="submit">{t('planner.waypoints.save', lang)}</button> <button type="button" onClick={() => { m.waypointPosition.value = null; }}>{t('planner.cancel', lang)}</button>
        </form> : null}
        {(d.userWaypoints ?? []).map(wp => <article key={wp.id}>
          <label class="export-check"><input type="checkbox" checked={d.ids.includes(wp.id)} onChange={e => m.toggleSpot(wp.id, e.currentTarget.checked)} /><span>{wp.name} · {categoryText(wp.category, lang)}</span></label>
          <p>{formatCoordinates(wp.latitude, wp.longitude, coordinates.value)}</p>
          {d.ids.includes(wp.id) ? <BoundaryNote hit={m.protectedHits.value.find(h => h.id === wp.id)} /> : null}
          <button onClick={() => m.removeWaypoint(wp.id)} aria-label={t('planner.waypoints.removeAria', lang, {name: wp.name})}>{t('planner.waypoints.remove', lang)}</button>
        </article>)}
      </section>
      <AlertSave m={m} legs={alertLegs} open={open} />
      <details class="export-card" id="export-layers">
        <summary><span>{t('planner.layers', lang)}</span><strong id="export-layer-count">{t('planner.layers.count', lang, {n: Object.values(d.layers).filter(Boolean).length + (m.contourTracks.value ? 1 : 0)})}</strong></summary>
        <div class="export-card-body export-checks">
          {m.launch.value || d.launchId ? <label class="export-check"><input type="checkbox" checked={!!d.launchId} onChange={e => m.setLaunch(e.currentTarget.checked)} /><span>{t('planner.layers.launch', lang, {name: m.launch.value?.name ?? '—'})}</span></label> : null}
          {LAYERS.map(([id, name, description]) => (
            <label key={id} class="export-check"><input type="checkbox" data-layer={id} checked={d.layers[id]} onChange={e => m.setLayer(id, e.currentTarget.checked)} />
              <span><strong>{t(name, lang)}</strong><small>{t(description, lang)}</small></span></label>
          ))}
          <label class="export-check"><input type="checkbox" data-export="contours" checked={m.contourTracks.value} onChange={e => m.setContourTracks(e.currentTarget.checked)} />
            <span><strong>{t('planner.layer.contours', lang)}</strong><small>{t('planner.layer.contours.text', lang)}</small></span></label>
          <label>{t('planner.coverage', lang)}<select id="export-avoid-scope" value={d.avoidScope} onChange={e => m.edit({avoidScope: e.currentTarget.value === 'region' ? 'region' : 'map'})}>
            <option value="map">{t('planner.coverage.map', lang)}</option><option value="region">{t('planner.coverage.region', lang)}</option></select></label>
          <p class="export-note">{t('planner.layers.note', lang)}</p>
        </div>
      </details>
      <section class="export-card export-transfer" aria-labelledby="export-transfer-title">
        <h2 id="export-transfer-title">{t('planner.transfer', lang)}</h2>
        <div id="export-counts" class="export-counts" aria-live="polite">
          {s.ok ? <><strong>{s.counts.waypoints} <span>{t('planner.counts.waypoints', lang)}</span></strong><strong>{s.counts.tracks} <span>{t('planner.counts.tracks', lang)}</span></strong></> : t('planner.counts.plan', lang, {n: d.ids.length})}
        </div>
        <p id="export-validation" role="status">{s.ok
          ? t('planner.validation', lang, {outlines: s.counts.outlines, alignments: s.counts.alignments, exclusions: s.counts.exclusions,
            contours: s.counts.contours === undefined ? '' : t('planner.validation.contours', lang, {n: s.counts.contours}),
            points: countText(s.counts.trackPoints, lang), largest: countText(s.counts.largestTrack, lang), capacity: s.counts.tracks > 15 ? t('planner.validation.capacity', lang) : ''})
          : plannerText(s.message, lang)}</p>
        {!s.ok && m.protectedHits.value.slice(0, 3).map(h => <p key={h.id}>{t('planner.notExported', lang, {label: h.label, names: h.matches.map(a => a.name).join(', ')})} <button onClick={() => m.removeWaypoint(h.id)}>{t('planner.remove', lang, {label: h.label})}</button></p>)}
        <p class="export-note">{t('planner.snapshot', lang)}</p>
        <p id="export-gpx-help" class="export-note">{t('planner.gpxHelp', lang)}</p>
        <p id="export-caveats" class="export-note">{t('brief.planning', lang)} {t('planner.caveat.c4', lang)}</p>
        <div class="export-actions">
          <button class="primary" aria-describedby="export-gpx-help" id="export-download" disabled={!s.ok} onClick={() => void m.deliver('gpx')}>{t('planner.download', lang)}</button>
          <button aria-describedby="export-gpx-help" id="export-share" disabled={!s.ok} onClick={() => void m.deliver('share')}>{m.preparing.value ? t('planner.preparing', lang) : t('planner.share', lang)}</button>
          <button id="export-notes" disabled={!m.notesReady.value} onClick={() => void m.deliver('notes')}>{t('planner.notes', lang)}</button>
        </div>
        <p id="export-action-status" role="status">{plannerText(m.actionStatus.value, lang)}</p>
        <section aria-labelledby="route-export-title">
          <h3 id="route-export-title">{t('planner.route.title', lang)}</h3>
          <p>{t('planner.route.note', lang)}</p>
          <p class="export-note">{t('planner.route.warning', lang)}</p>
          <p><a href="https://wildlife.ca.gov/Conservation/Marine/MPAs" target="_blank" rel="noopener">CDFW MPA</a> · <a href="https://www.fisheries.noaa.gov/west-coast/sustainable-fisheries/west-coast-groundfish-closed-areas" target="_blank" rel="noopener">NOAA</a></p>
          <button id="export-route" disabled={!s.ok || m.routing.value} onClick={() => void m.deliverRoute()}>{t(m.routing.value ? 'planner.route.busy' : 'planner.route.download', lang)}</button>
          <button id="show-planning-route" disabled={!s.ok || m.routing.value} onClick={() => void m.showRouteOnChart()}>{t(m.routing.value ? 'planner.route.busy' : 'planner.route.show', lang)}</button>
          <p role="status">{routeLine}</p>
        </section>
        {!s.ok && m.notesReady.value ? <p>{t('planner.withheld', lang)}</p> : null}
        <details class="export-help">
          <summary>{t('planner.help', lang)}</summary>
          <label>{t('planner.help.device', lang)}<select id="export-device" value={deviceChoice.value} onChange={e => { deviceChoice.value = e.currentTarget.value; }}>
            {Object.entries(DEVICE_HELP).map(([id, [name]]) => <option key={id} value={id}>{t(name, lang)}</option>)}</select></label>
          <p id="export-device-help">{t(device[1], lang)}</p>
          <a id="export-device-source" href={device[2]} target="_blank" rel="noopener">{t('planner.help.source', lang)}</a>
          <ol><li>{t('planner.help.step1', lang)}</li><li>{t('planner.help.step2', lang)}</li><li>{t('planner.help.step3', lang)}</li></ol>
          <p>{t('planner.help.caveat', lang)}</p>
          <p>{t('planner.help.notes', lang)}</p>
        </details>
      </section>
    </div>
  );
}

/** SC2252-05: the plan's one read of the regional forecast for its arrival lines. One attempt per opening and region, shared with the mark card's loader and cache; a failed read is not retried by a redraw, an edit, a reorder or a limits or language change, only by closing and opening the plan again. */
export const arrivalRead = signal<{region: string; status: 'loading' | 'failed' | 'done'} | null>(null);
let arrivalGeneration = 0;
export function readArrivalForecast(id: string, center: readonly [number, number], ensure: typeof ensureRegionalForecast = ensureRegionalForecast): void {
  if (arrivalRead.peek()?.region === id) return;
  const generation = ++arrivalGeneration, settle = (status: 'failed' | 'done') => { if (generation === arrivalGeneration) arrivalRead.value = {region: id, status}; };
  arrivalRead.value = {region: id, status: 'loading'};
  ensure(id, center).then(f => settle(f && f.region === id ? 'done' : 'failed'), () => settle('failed'));
}
/** Closing the plan or changing region: forget the attempt, so an answer still on its way is ignored. */
export function resetArrivalRead(): void { arrivalGeneration++; arrivalRead.value = null; }

/** SC2252-04: the leave-port and fishing-minutes text while it is not a valid pair (this page session only; the draft keeps the last valid pair). */
export const timingTyped = signal<{leave: string; fish: string} | null>(null);
/** The chartplotter whose import help shows; this page session only, as in v1. */
const deviceChoice = signal('generic');
