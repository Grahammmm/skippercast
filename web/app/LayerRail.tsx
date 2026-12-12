// Layer rail (FE-05, FE-20; design § 6, § 8 and § 9): the six rail entries as
// toggles bound to `?layers=`, each with its basis sentence in an info popover,
// then the one base choice.
// Currents (FE-15) is the one surface-current source choice, `?current=`, for
// the Chart and the terrain alike: the toggle turns the forecast on or the
// source off, and the source select picks exactly one product.
// Any other layer that draws says under its name what it shows or why it cannot
// (web/map/layers.ts railNotes; Clouds, FE-22: the newest observed frame).
// In Terrain 2D and 3D an entry none of whose layers draws there (layers.ts
// drawsIn) reads "Chart only" and is disabled, so it never toggles a hidden
// layer (FE-20); Currents draws in both, and Seafloor holds the terrain's options (FE-80).
// Charter fleet (FE-21): the public charter grounds draw while it is on; its
// option adds v1's commercial AIS 2024 cells, off by default as in v1. For an
// admin whose session v1's `fleetAccess` admits (both fleet flags on, FE-24) it
// also offers the three activity layers, off by default as in v1; for anyone
// else they are absent, not disabled.
// FE-80: in Terrain 2D and 3D the Seafloor entry holds the renderer's own options
// (FE-79's host chrome): seabed relief, water and its opacity, depth contours,
// source coverage, and reefs and species pins, which the entry's toggle also
// hides. They draw only in the terrain, so the Chart shows none of them.
// The base (§ 8, one at a time) is one select: Night (the token basemap alone),
// Chart detail (the ENC display from zoom 10) and Aerial where the region's
// package offers it (FE-23), so a link's `?base=chart` can be chosen again.
// The bases draw on the Chart only; `?base=aerial` where no aerial is offered
// shows Night, which is what draws.
// Walkthrough slice 3 (#620): the terrain grade filter (`?grade=`, web/grade.ts)
// shares the base row and narrows the reef marks, their density below zoom 10 and
// the seafloor candidates together. In the phone's Layers sheet the rail also opens
// with the target species ("Look for": the command bar's list, the same `?target=`).
import {GRADE_FILTERS, gradeParam, parseGrade} from '../grade.ts';
import {language, t, type Language, type StringId} from '../i18n.ts';
import {PROFILE_TABLE} from '../profile.ts';
import {regionMenu} from '../species.ts';
import {Popover} from '../ui/Popover.tsx';
import {Icon} from '../ui/icons.tsx';
import {Rail, RailItem} from '../ui/Rail.tsx';
import {aerialOffer, flownText, type AerialBase} from '../map/aerial.ts';
import {chartFailed, ENC_MIN_ZOOM} from '../map/chart.ts';
import {aisOn, aisState} from '../map/commercial-ais.ts';
import {CURRENT_SOURCES, currentsState} from '../map/currents.ts';
import {ACTIVITY, ACTIVITY_ENTRY, activityAccess, activityOn, toggleActivity} from '../map/fleet.ts';
import {chartOnly, depthLinesOn, drawsIn, layerCopy, menuList, railNoteCopies, railNotes, spotsOn, withDepthLines, withSpots} from '../map/layers.ts';
import {seafloorHeld, seafloorUnpublished} from '../map/seafloor.ts';
import {contoursPublished} from '../chart-files.ts';
import {contourState} from '../map/depth-contours.ts';
import {contourCopy} from '../map/legend-model.ts';
import {statusText} from '../map/status-copy.ts';
import type {CoastHabitat} from '../../packages/coast/src/embed-types.ts';
import {
  camera, choosePresentation, currentStatus, exploreRankedReef, PHONE_QUERY, selectRankedReef, setTerrainOption, shownPresentation, terrainBlocked, terrainFixedRamp, terrainHabitat, terrainOptions,
  terrainReason, terrainShading, threeDOffered,
} from '../map/stage.ts';
import {base, current, DEFAULT_CURRENT, grade, isBase, layers, layersParam, profile, region, setParams, species, UNSUPPORTED, type Base} from '../state.ts';
import {railEntries, railOn} from './rail.ts';
import {ThemeChoice} from './ThemeChoice.tsx';
import {Presets} from './Presets.tsx';
import {PreviewRailItems} from './PreviewLayers.tsx';
import {EnglishDetail} from './EnglishDetail.tsx';
import {shellGroupLabel, shellTargetText} from './CommandBar.tsx';

export {RAIL_ENTRIES, railEntries, railOn, toggled, type RailEntry} from './rail.ts';

/** Choose a surface-current source; the rail's Currents entry is on exactly when one is chosen. */
export function chooseCurrent(value: string): void {
  setParams({current: value, layers: layersParam(menuList(layers.value, 'currents', value !== 'off'))});
}

/** The one `?current=` control, shared by the Currents rail entry and the Conditions view (FE-32). */
export function CurrentSource() {
  const value = current.value, lang = language.value;
  return (
    <label class="app-rail-source">{t('rail.source', lang)}
      <select value={value} onChange={event => chooseCurrent((event.currentTarget as HTMLSelectElement).value)}>
        {CURRENT_SOURCES.map(s => <option key={s.value} value={s.value}>{t(s.labelId, lang)}</option>)}
        {value === UNSUPPORTED ? <option value={UNSUPPORTED}>{t('rail.unsupported', lang)}</option> : null}
      </select>
    </label>
  );
}

/** WCAG 2.5.8: a rail checkbox is a 24 px target (the 16 px box is drawn inside it, as FleetAdmin's checkboxes do). */
const CHECK_TARGET = {minWidth: '24px', minHeight: '24px'};

/** The Charter fleet entry's option (FE-21): v1's commercial AIS layer, off by default. */
function AisOption() {
  return (
    <label class="app-rail-option">
      <input type="checkbox" style={CHECK_TARGET} checked={aisOn.value} onChange={event => { aisOn.value = (event.currentTarget as HTMLInputElement).checked; }} />
      {layerCopy('commercial-ais', language.value).label}
    </label>
  );
}

/**
 * The Charter fleet entry's options: commercial AIS where the region has it (FE-21) and, once v1's access check has
 * answered for this viewer, the admin activity layers (FE-24). Their box takes no width of its own (app.css), so
 * wrapped options never widen the rail.
 */
function FleetOptions() {
  const ais = aisState.value.offered, admin = activityAccess.value, on = activityOn.value, lang = language.value;
  if (!ais && !admin) return null;
  return (
    <div class="app-rail-options">
      {ais ? <AisOption /> : null}
      {admin ? ACTIVITY.map(name => (
        <label key={name} class="app-rail-option">
          <input type="checkbox" style={CHECK_TARGET} checked={on.includes(name)} onChange={event => toggleActivity(name, (event.currentTarget as HTMLInputElement).checked)} />
          {t('rail.admin', lang, {label: layerCopy(ACTIVITY_ENTRY[name], lang).label})}
        </label>
      )) : null}
    </div>
  );
}

/** A checkbox option under a rail entry. */
function Option({label, checked, disabled, onChange}: {label: string; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void}) {
  return (
    <label class="app-rail-option">
      <input type="checkbox" style={CHECK_TARGET} checked={checked} disabled={disabled} onChange={event => onChange((event.currentTarget as HTMLInputElement).checked)} />
      {label}
    </label>
  );
}

/** A range option: its label and value above the slider, then what each end means. */
function Range({id, label, value, text, min, max, step, ends, onInput}: {
  id: string; label: string; value: number; text: string; min: number; max: number; step: number; ends?: readonly [string, string]; onInput: (value: number) => void;
}) {
  return (
    <div class="app-rail-range">
      <label for={id}>{label} <b class="ui-mono">{text}</b></label>
      <input id={id} type="range" min={min} max={max} step={step} value={value} aria-valuetext={text}
        onInput={event => onInput(Number((event.currentTarget as HTMLInputElement).value))} />
      {ends ? <span class="app-rail-ends" aria-hidden="true"><span>{ends[0]}</span><span>{ends[1]}</span></span> : null}
    </div>
  );
}

/**
 * The renderer's habitat rail (#519): its status sentence (why there are no reefs: withheld, unavailable for this target), its
 * ranked reefs, at most 12, each selecting that reef, and v1's "Explore a ranked reef". Every string but that label is the renderer's.
 */
function HabitatRanks({habitat}: {habitat: CoastHabitat}) {
  const ranks = habitat.ranks.slice(0, 12), lang = language.value;
  return (
    <>
      <p class="app-rail-hint" role="status" data-reason="habitat"><EnglishDetail lang={lang}>{habitat.status}</EnglishDetail></p>
      {ranks.length ? (
        <ol>
          {ranks.map(r => (
            <li key={r.id}>
              <button type="button" class="ui-button ui-button--quiet ui-button--sm" onClick={() => selectRankedReef(r.id)}>
                <b>{r.title}</b> <small>{r.detail}</small>
              </button>
            </li>
          ))}
        </ol>
      ) : null}
      <button type="button" class="ui-button ui-button--sm" disabled={!habitat.canExplore} onClick={() => { exploreRankedReef(); }}>{t('rail.terrain.explore', lang)}</button>
    </>
  );
}

/** The terrain's options under the Seafloor entry (FE-80), with the native panel's labels and notes, in a disclosure so the rail stays short. */
export function TerrainOptions({on}: {on: boolean}) {
  const o = terrainOptions.value, habitat = terrainHabitat.value, lang = language.value, tx = (id: StringId) => t(id, lang);
  const shading = terrainShading.value;
  return (
    <details class="app-rail-options app-rail-terrain">
      <summary class="app-rail-option">{tx('rail.terrain.options')}</summary>
      <div class="app-rail-terrain-body">
      <Range id="terrain-relief" label={tx('rail.terrain.relief')} value={o.relief} text={`×${o.relief}`} min={1} max={12} step={1} ends={[tx('rail.terrain.trueScale'), tx('rail.terrain.emphasized')]}
        onInput={v => setTerrainOption('relief', v)} />
      <Option label={tx('rail.terrain.water')} checked={o.water} onChange={v => setTerrainOption('water', v)} />
      {o.water ? <Range id="terrain-water" label={tx('rail.terrain.waterOpacity')} value={o.waterOpacity} text={`${Math.round(o.waterOpacity * 100)}%`} min={0} max={0.8} step={0.05}
        onInput={v => setTerrainOption('waterOpacity', v)} /> : null}
      <p class="app-rail-hint">{tx('rail.terrain.waterHint')}</p>
      <Option label={tx('rail.terrain.contours')} checked={o.contours} onChange={v => setTerrainOption('contours', v)} />
      <Option label={tx('rail.terrain.fixedRamp')} checked={terrainFixedRamp.value} disabled={!!shading?.unmatched} onChange={v => setTerrainOption('fixedRamp', v)} />
      {shading ? <p class="app-rail-hint" role="status">
        <EnglishDetail lang={lang}>{shading.readout}</EnglishDetail>
        {shading.unmatched ? <> · {tx('rail.terrain.unmatched')}</> : null}
        {shading.noData ? <> · <span aria-hidden="true" style={{color: shading.noData}}>■</span> {tx('rail.terrain.noData')}</> : null}
      </p> : null}
      <Range id="terrain-sun" label={tx('rail.terrain.sun')} value={o.sunAzimuth} text={`${o.sunAzimuth}°`} min={0} max={360} step={5} ends={[tx('rail.terrain.lightingOnly'), tx('rail.terrain.heightsUnchanged')]}
        onInput={v => setTerrainOption('sunAzimuth', v)} />
      <Range id="terrain-photo" label={tx('rail.terrain.land')} value={o.photoMix} text={o.photoMix >= 1 ? tx('rail.terrain.photo') : o.photoMix <= 0 ? tx('rail.terrain.shaded') : t('rail.terrain.photoPct', lang, {n: Math.round(o.photoMix * 100)})} min={0} max={1} step={0.05}
        ends={[tx('rail.terrain.shaded'), tx('rail.terrain.photo')]} onInput={v => setTerrainOption('photoMix', v)} />
      <Option label={tx('rail.terrain.coverage')} checked={o.sourceCoverage} onChange={v => setTerrainOption('sourceCoverage', v)} />
      <Option label={tx('rail.terrain.pins')} checked={o.habitat && on} disabled={!on} onChange={v => setTerrainOption('habitat', v)} />
      {habitat ? <HabitatRanks habitat={habitat} /> : null}
      </div>
    </details>
  );
}

/** The bases offered here: Night and Chart detail everywhere, Aerial where the region's package names one. */
export function baseOptions(offer: AerialBase | null, lang: Language = 'en'): {value: Base; label: string}[] {
  return [{value: 'night', label: t('rail.base.night', lang)}, {value: 'chart', label: layerCopy('chart', lang).label}, ...(offer ? [{value: 'aerial' as const, label: layerCopy('aerial', lang).label}] : [])];
}
/** The base the Chart draws for `?base=`: an aerial base no region offers leaves the token basemap alone. */
export const shownBase = (chosen: Base, offer: AerialBase | null): Base => chosen === 'aerial' && !offer ? 'night' : chosen;
/** The base's note: why it draws nothing here, the imagery's dates, or the chart's zoom gate. */
export function baseNote(shown: Base, offer: AerialBase | null, drawn: boolean, lang: Language = 'en'): string {
  if (!drawn) return chartOnly(lang);
  if (shown === 'aerial' && offer) return flownText(offer);
  return shown === 'chart' ? t('rail.base.fromZoom', lang, {n: ENC_MIN_ZOOM}) : '';
}
const BASE_NOTE = 'app-rail-base-note';

const GRADE_MEANING_ID = 'app-rail-grade-meaning';
/**
 * The terrain grade filter (#620), beside the base so the rail grows no taller: it narrows reef marks, their
 * wide-view density and seafloor candidates; what a grade means is read with the control and shown in the legend.
 */
function GradeChoice() {
  // The description sits outside the label, so the label's text stays "Grade" alone.
  const lang = language.value;
  return (
    <>
      <label class="app-rail-source app-rail-grade">{t('rail.grade.label', lang)}
        <select value={grade.value} aria-describedby={GRADE_MEANING_ID}
          onChange={event => setParams({grade: gradeParam(parseGrade((event.currentTarget as HTMLSelectElement).value))})}>
          {GRADE_FILTERS.map(value => <option key={value} value={value}>{t(`rail.grade.${value}` as StringId, lang)}</option>)}
        </select>
      </label>
      <span id={GRADE_MEANING_ID} class="app-visually-hidden">{t('rail.grade.meaning', lang)} {t('rail.grade.unranked', lang)}</span>
    </>
  );
}

function BaseChoice() {
  const offer = aerialOffer.value, drawn = drawsIn('base', shownPresentation.value), lang = language.value;
  const value = shownBase(base.value, offer), note = baseNote(value, offer, drawn, lang);
  return (
    <div class="app-rail-base">
      <GradeChoice />
      <label class="app-rail-source">{t('rail.base.label', lang)}
        <select value={value} disabled={!drawn} aria-describedby={note ? BASE_NOTE : undefined}
          onChange={event => { const next = (event.currentTarget as HTMLSelectElement).value; if (isBase(next)) setParams({base: next}); }}>
          {baseOptions(offer, lang).map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </label>
      <Popover iconOnly align="end" summary={t('rail.basisSummary', lang, {label: t('rail.base.label', lang)})}>
        <p>{t('rail.base.night', lang)}: {layerCopy('basemap', lang).basis}</p>
        <p>{layerCopy('chart', lang).label}: {layerCopy('chart', lang).basis}</p>
        {offer ? <p>{layerCopy('aerial', lang).label}: {layerCopy('aerial', lang).basis} <EnglishDetail lang={lang}>{offer.note}</EnglishDetail> {t('rail.base.coverage', lang, {date: offer.checkedAt})}</p> : null}
      </Popover>
      {note ? <span id={BASE_NOTE} class="ui-rail-note ui-mono" lang={lang === 'es' && value === 'aerial' && drawn ? 'en' : undefined}>{note}</span> : null}
    </div>
  );
}

/** An option's "name · state" as the Look for face's two lines; text with no state is one line. */
export function faceLines(text: string): [string, string] {
  const i = text.indexOf(' · ');
  return i < 0 ? [text, ''] : [text.slice(0, i), text.slice(i + 3)];
}

/** What to look for (#620): the target species at the head of the rail, shown in the phone's sheet only (app.css); on a computer the command bar holds it. */
export function LookFor() {
  const p = profile.value, target = species.value ?? PROFILE_TABLE[p].defaultTarget, lang = language.value;
  const menu = regionMenu(p, region.value, species.value), chosen = menu.flatMap(g => g.options).find(o => o.id === target);
  const [name, state] = faceLines(chosen ? shellTargetText(chosen, lang) : target);
  return (
    <div class="app-rail-look">
      {/* "Look for", not "Target": the command bar's Target select stays the one control by that name. */}
      <label class="app-rail-source app-rail-target">{t('rail.lookFor', lang)}
        {/* AGE-2481: "name · state" is wider than the phone sheet at 16 px, so the chosen option shows on two lines under the
            transparent select, which still takes the tap and the focus and is what a screen reader reads. */}
        <span class="app-rail-pick">
          <select value={target} onChange={event => setParams({target: (event.currentTarget as HTMLSelectElement).value})}>
            {menu.map(g => (
              <optgroup key={g.label} label={shellGroupLabel(g, p, lang)}>{g.options.map(o => <option key={o.id} value={o.id} disabled={!!o.unavailable}>{shellTargetText(o, lang)}</option>)}</optgroup>
            ))}
          </select>
          <span class="app-rail-face" aria-hidden="true"><span><b>{name}</b>{state ? <small>{state}</small> : null}</span><Icon name="chevron" size={16} /></span>
        </span>
      </label>
    </div>
  );
}

/** The phone's viewport (the 3D choice is offered from a later zoom there, MB-14). */
const phoneQuery = typeof matchMedia === 'function' ? matchMedia(PHONE_QUERY) : null;

/** The menu's 3D view row: on while the 3D terrain shows; waits for the zoom and the renderer as the presentation toggle does. */
function View3dItem({basisLabel}: {basisLabel: string}) {
  const shown = shownPresentation.value, blocked = terrainBlocked.value, lang = language.value;
  const zoomedOut = blocked === null && shown !== '3d' && !threeDOffered(camera.value?.zoom, phoneQuery?.matches ?? false);
  const off = shown !== '3d' && (!!blocked || zoomedOut);
  const note = shown === '3d' ? undefined : blocked ? terrainReason(blocked, lang) : zoomedOut ? t('stage.zoomFor3d', lang) : undefined;
  return (
    <RailItem id="view-3d" label={t('rail.view3d', lang)} icon="map" on={shown === '3d'} disabled={off} note={off ? note : undefined} basisLabel={basisLabel}
      onToggle={(_, next) => choosePresentation(next ? '3d' : 'chart')} />
  );
}

export function LayerRail() {
  const on = layers.value, source = current.value, shown = shownPresentation.value, lang = language.value;
  // SC1922-07: the Chart could not start, so none of its layers can draw; the buttons say so and ignore presses, and keep what was chosen.
  const failed = shown === 'chart' && chartFailed.value, failedReason = t('rail.chartFailed', lang);
  const basisLabel = (label: string) => t('rail.basisSummary', lang, {label});
  const runtime = (note: string | undefined) => note ? <EnglishDetail lang={lang}>{note}</EnglishDetail> : undefined;
  // The Currents entry's note: the terrain renderer's own status line, or the Chart's frame note, else its reason; SC1352-03: in the page's language when the producer attached parts.
  const currentsNote = () => {
    if (shownPresentation.value !== 'chart') return runtime(currentStatus.value);
    const state = currentsState.value, raw = state.drawn ? state.note : state.reason || state.note;
    const r = statusText(raw, state.drawn || !state.reason ? state.copy?.note : state.copy?.reason, lang);
    return r.translated ? r.text : runtime(raw);
  };
  // SC1352-02: a note whose producer attached catalogue parts reads in the page's language; any other stays labelled English.
  const railNote = (id: string) => { const raw = railNotes.value[id as keyof typeof railNotes.value]; const r = raw ? statusText(raw, railNoteCopies.value[id as keyof typeof railNotes.value], lang) : null; return r?.translated ? r.text : runtime(raw || undefined); };
  const entries = railEntries(lang);
  // MB-13: the menu's own names for two rows; the rail ids, and so the links and saved lists, are unchanged.
  const MENU_LABEL: Partial<Record<string, string>> = {seafloor: t('rail.seafloorType', lang), fleet: t('rail.spots', lang)};
  const entry = (id: string) => {
    const e = entries.find(x => x.id === id);
    if (!e) return null;
    const here = drawsIn(e.id, shown), label = MENU_LABEL[id] ?? e.label;
    // Gap 3: on the Chart, a region with no seafloor publication shows Seafloor type off and not published, never pressed.
    const unpublished = id === 'seafloor' && shown === 'chart' && seafloorUnpublished.value;
    // A publication held for screening review draws nothing either: off and held, never pressed.
    const held = id === 'seafloor' && shown === 'chart' && !unpublished && seafloorHeld.value;
    const active = !unpublished && !held && (id === 'fleet' ? spotsOn(on) || railOn(e.id, on, source) : railOn(e.id, on, source));
    // The one place a list changes: markers and the field and flow rules live in layers.ts (menuList, withSpots).
    // Wind (the swell + wind entry) turning on also ends a chosen current source: one flow at a time.
    const toggle = (_: string, next: boolean) => setParams({layers: layersParam(id === 'fleet' ? withSpots(layers.value, next) : menuList(layers.value, id, next)), ...id === 'swell' && next ? {current: 'off'} : {}});
    return id === 'currents' ? (
      <RailItem key={id} id={id} label={label} icon={e.icon} on={active} basis={e.basis} basisLabel={basisLabel(label)} disabled={!here || failed}
        note={!here ? chartOnly(lang) : failed ? failedReason : active ? currentsNote() : undefined} onToggle={(_, next) => chooseCurrent(next ? DEFAULT_CURRENT : 'off')}>
        {active && here && !failed ? <CurrentSource /> : null}
      </RailItem>
    ) : (
      <RailItem key={id} id={id} label={label} icon={e.icon} on={active} basis={e.basis} basisLabel={basisLabel(label)} disabled={!here || failed || unpublished || held}
        note={!here ? chartOnly(lang) : failed ? failedReason : unpublished ? t('rail.notPublished', lang) : held ? t('rail.seafloorHeld', lang) : id === 'seafloor' && shown !== 'chart' ? undefined : railNote(id)} onToggle={toggle}>
        {id === 'fleet' && railOn(id, on, source) && here && !failed ? <FleetOptions /> : null}
        {id === 'seafloor' && shown !== 'chart' ? <TerrainOptions on={active} /> : null}
      </RailItem>
    );
  };
  const lines = depthLinesOn(on), drawsLines = shown === 'chart';  // the lines are a Chart layer (layers.ts: depth-contours)
  // Gap 3: a terrain-only region publishes no contour file, so Depth lines is off and not published there (never pressed).
  const noLines = !contoursPublished(region.value);
  return (
    <Rail class="app-rail" label={t('rail.aria', lang)} header={<><h2 class="ui-eyebrow app-rail-title">{t('rail.title', lang)}</h2><LookFor /><Presets /></>} footer={<><BaseChoice /><ThemeChoice inMenu /></>}>
      {[
        <RailItem key="depth" id="depth-shading" label={t('rail.depth', lang)} icon="layers" on basis={t('layer.relief.shading', lang)} basisLabel={basisLabel(t('rail.depth', lang))}
          disabled={failed} note={failed ? failedReason : t('rail.depth.note', lang)} onToggle={() => {}} />,
        <RailItem key="lines" id="depth-lines" label={t('rail.lines', lang)} icon="chart" on={lines && !noLines} basis={t(contourCopy(contourState.value.set ?? 'ft-v2').basis as StringId, lang)} basisLabel={basisLabel(t('rail.lines', lang))}
          disabled={!drawsLines || failed || noLines} note={!drawsLines ? chartOnly(lang) : failed ? failedReason : noLines ? t('rail.notPublished', lang) : undefined}
          onToggle={(_, next) => setParams({layers: layersParam(withDepthLines(layers.value, next))})} />,
        entry('seafloor'),
        <View3dItem key="view3d" basisLabel={basisLabel(t('rail.view3d', lang))} />,
        entry('fleet'),
        <li key="conditions" class="ui-rail-group">
          <h3 class="ui-eyebrow">{t('rail.conditions', lang)}</h3>
          <p class="app-rail-hint">{t('rail.conditions.note', lang)}</p>
        </li>,
        ...['swell', 'currents', 'water-temp', 'chlorophyll', 'stations'].map(entry),
        <li key="more" class="ui-rail-group"><h3 class="ui-eyebrow">{t('rail.moreConditions', lang)}</h3></li>,
        ...['sst-contrast', 'sst-fronts', 'clouds'].map(entry),
        <PreviewRailItems key="previews" disabledReason={failed ? failedReason : undefined} />,
      ]}
    </Rail>
  );
}
