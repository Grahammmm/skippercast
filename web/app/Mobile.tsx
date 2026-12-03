// Mobile layout (FE-06, design § 6 mobile, D8): the map fills the viewport;
// a top strip over it holds the brand and location card, the layers button
// and the Boat / Shore / Spear switch; one bottom sheet with three detents
// holds the brief (peek: the time window, freshness and the day verdict with
// its limit (#616); half: the
// four tiles and the top pick; full: the whole brief (FE-37: deck, the
// lower-exposure window, caveat, notice, fleet and local lines) with the day, target
// and area menus, the area group holding the port and locate controls as on
// the desktop, FE-08) with the hour slider pinned at its top edge; a four-tab
// nav sits under the sheet. The layers button swaps the sheet's content for
// the rail and the legend; a selected mark replaces the peek content with
// its card. In the Conditions view (FE-32) and the Fleet view (FE-53) the
// sheet holds that view instead of the brief. Every piece is the desktop's,
// composed in this order. The Reports view (FE-52) opens from its tab (SCJ-9)
// or the sheet's footer and replaces the sheet with its page over the map.
// its card. In the Conditions (FE-32) and History (FE-35) views the sheet holds that view instead
// of the brief. Every piece is the desktop's, composed in this order. The
// Reports view (FE-52) opens from its tab or the sheet's footer and replaces
// the sheet with its page over the map.
import type {ComponentChildren} from 'preact';
import {useSignal} from '@preact/signals';
import {useEffect, useRef, useState} from 'preact/hooks';
import {Button, IconButton} from '../ui/Button.tsx';
import {Segmented} from '../ui/Chip.tsx';
import {Range} from '../ui/Dock.tsx';
import {Sheet, type Detent} from '../ui/Sheet.tsx';
import {zone} from './App.tsx';
import {AreaSelect, PortControl, ProfileSwitch, TargetSelect, windowText} from './CommandBar.tsx';
import {LimitsControl} from './LimitsPanel.tsx';
import {AccountMenu} from './AccountMenu.tsx';
import {BriefFooter, PrintBrief, BriefLinks, BriefTiles, Details, LowerExposure, Verdict, currentBrief, leadDate, leadDayText} from '../brief/Brief.tsx';
import {TideSpark} from '../brief/TideSpark.tsx';
import {WhereToLook, type Ranking} from '../brief/WhereToLook.tsx';
import {RunLine} from '../brief/Run.tsx';
import {Guard} from '../ui/Guard.tsx';
import {boatEntryOpen} from './FirstRun.tsx';
import {LayerRail} from './LayerRail.tsx';
import {Legend} from './Legend.tsx';
import {MapStage, mapUnavailable} from './MapStage.tsx';
import {PrototypeAnswer, prototypeLayout} from './PrototypeAnswer.tsx';
import {BRIEF_ID, SkipLinks} from './SkipLinks.tsx';
import {useHourNow, type HourClock} from '../clock.ts';
import {MarkCard, currentMark} from './MarkCard.tsx';
import {Brand, DegradedNotice, FreshnessDot, Location, ViewNav, viewLabel} from './Masthead.tsx';
import {Conditions} from './views/Conditions.tsx';
import {Fleet} from './views/Fleet.tsx';
import {History} from './views/History.tsx';
import {Reports} from './views/Reports.tsx';
import {PlanView} from './PlanView.tsx';
import {appView, navigate, region, withParams, type AppView} from '../state.ts';
import {waypointPlacement} from '../waypoint-placement.ts';
import {language, t} from '../i18n.ts';
import {dayOptions, dockState, dockValueText} from './TimeDock.tsx';
import {previewDockState, requestDockDay, requestDockHour, useDockSelection} from '../dock-selection.ts';
import {useDayVerdicts, withVerdicts} from './day-verdicts.ts';

/** What the sheet shows: the brief, or the layer rail with the legend. */
export type Panel = 'brief' | 'layers';

/** The detent and panel after the sheet moves: the layers panel closes when the sheet drops to peek. */
export function afterDetent(panel: Panel, next: Detent): {panel: Panel; detent: Detent} {
  return {panel: next === 'peek' ? 'brief' : panel, detent: next};
}

/**
 * The detent and panel after the layers button: open at half, or back to the brief.
 * MORRO-M3: `openedFrom` is the detent the button raised the sheet from. Closing returns there, so a
 * layer switched on from a peeked sheet (the survey-detail gap cue) is not left under a half sheet.
 * Without it (or after the user moved the sheet themselves) the sheet stays where it is.
 */
export function toggleLayers(panel: Panel, detent: Detent, openedFrom: Detent | null = null): {panel: Panel; detent: Detent} {
  return panel === 'layers' ? {panel: 'brief', detent: openedFrom ?? detent} : {panel: 'layers', detent: detent === 'peek' ? 'half' : detent};
}

/** The detent to return to when Layers closes: only the peek the button itself raised (MORRO-M3). */
export const layersOpenedFrom = (panel: Panel, detent: Detent): Detent | null => panel !== 'layers' && detent === 'peek' ? 'peek' : null;

/** History's series sits below the peek detent's clipped body, so entering History opens a peeked sheet to full. */
export const viewDetent = (view: AppView, detent: Detent): Detent => view === 'history' && detent === 'peek' ? 'full' : detent;

/** The boat step's fields and Save / Not now sit below the peek detent's clipped body, so showing it opens a peeked sheet to full. */
export const boatEntryDetent = (open: boolean, detent: Detent): Detent => open && detent === 'peek' ? 'full' : detent;

/** The first-run prompt yields the sheet to the layers panel; it is still due and returns when Layers closes. */
export const showsFirstRun = (panel: Panel): boolean => panel !== 'layers';

/** UXFIX-11: the sheet body's scroll position stays where it was across a day change, until the person scrolls it themselves. */
export function pinBodyScroll(from: Element, frames = 40): void {
  const body = from.closest('.ui-sheet')?.querySelector<HTMLElement>('.ui-sheet-body');
  if (!body) return;
  const top = body.scrollTop, stop = (): void => { frames = 0; };
  const events = ['wheel', 'touchstart', 'keydown'] as const;
  for (const name of events) body.addEventListener(name, stop, {once: true, passive: true});
  const hold = (): void => {
    if (frames-- > 0) { if (body.scrollTop !== top) body.scrollTop = top; requestAnimationFrame(hold); }
    else for (const name of events) body.removeEventListener(name, stop);
  };
  requestAnimationFrame(hold);
}

/**
 * The day chips and the hour slider with its readout, pinned at the sheet's top edge (S4-07: "what about Saturday?" is one tap).
 * SC1407-05: both read and request the dock's pending preview, so the rest of the sheet stays on the settled hour. The chips show
 * from half up (CSS); at peek the readout names the day and the first-run card and verdict keep the peek's height.
 */
export function HourEdge({now}: {now: Date}) {
  const tz = zone(), lang = language.value;
  useDockSelection(now, tz);
  const state = previewDockState(now, tz), outside = state.index < 0, answers = useDayVerdicts(now, tz);
  const at = (i: number): number => state.hours[i] ?? state.at, edge = useRef<HTMLDivElement>(null);
  return (
    <div class="app-sheet-hour" ref={edge} role="group" aria-label={t('shell.time', lang)} onFocusIn={event => {
      const chip = event.target;
      if (!edge.current?.closest('.app-prototype-overlay') || !(chip instanceof HTMLElement) || !chip.matches('.ui-chip:focus-visible')) return;
      const row = chip.parentElement!;
      const target = chip.getBoundingClientRect(), strip = row.getBoundingClientRect();
      if (target.left < strip.left) row.scrollLeft += Math.floor(target.left - strip.left);
      else if (target.right > strip.right) row.scrollLeft += Math.ceil(target.right - strip.right);
    }}>
      <Segmented label={t('shell.day', lang)} options={withVerdicts(dayOptions(now, tz, state.day, lang), answers, lang)} value={state.day}
        onChange={d => { requestDockDay(now, tz, d, state); if (edge.current) pinBodyScroll(edge.current); }} />
      <div class="app-sheet-hour-row">
        <Range label={t('shell.hour', lang)} value={Math.max(0, state.index)} max={outside ? 0 : state.hours.length - 1} onChange={i => requestDockHour(now, tz, at(i))} disabled={outside}
          valueText={i => dockValueText(now, tz, state, lang, at(i))} class="ui-dock-range" />
        <output class="ui-dock-readout ui-mono" aria-live="off">{dockValueText(now, tz, state, lang)}</output>
      </div>
    </div>
  );
}

/** The brief in sheet order; a selected mark's card stands in for the eyebrow and headline. Below full the tiles are compact (detail and basis at full). */
export function SheetBrief({now, ranking, onFocus, detent = 'full', nested = false}: {now: Date; ranking?: Ranking; onFocus?: () => void; detent?: Detent; nested?: boolean}) {
  const tz = zone(), state = dockState(now, tz), brief = currentBrief(now);
  // SC-LAUNCH-3: the head introduces the lead, so it names the lead's day. When the lead answers
  // for another day than the dock's (tomorrow, until a time is chosen) the dock's heading moves
  // below the lead to head the dock-day evidence, as the desktop column does.
  const lead = leadDate(now), apart = lead !== state.day, dockHead = <span class="ui-eyebrow">{windowText(now, tz, language.value)}</span>;
  const lang = language.value, leadText = leadDayText(lead, now, tz, lang);
  return (
    <div class="app-sheet-brief" id={nested ? undefined : BRIEF_ID} tabIndex={-1} aria-label={t('shell.brief', lang)} onFocusIn={onFocus} data-basis={brief?.basis}>
      {currentMark.value && !mapUnavailable.value ? <Guard name="mark-card"><MarkCard /></Guard> : (
        <>
          <div class="app-sheet-head">
            {apart ? <span class="ui-eyebrow">{leadText.charAt(0).toUpperCase() + leadText.slice(1)}</span> : dockHead}
            <FreshnessDot />
          </div>
          <DegradedNotice />
          <Guard name="verdict"><Verdict now={now} /></Guard>
          {apart ? dockHead : null}
        </>
      )}
      <Guard name="tiles"><BriefTiles brief={brief} compact={detent !== 'full'} /></Guard>
      <Guard name="where-to-look"><WhereToLook ranking={ranking} /></Guard>
      <Guard name="details"><Details brief={brief} /></Guard>
      <Guard name="lower-exposure"><LowerExposure brief={brief} /></Guard>
      <Guard name="run"><RunLine brief={brief} ranking={ranking} now={now} /></Guard>
      <Guard name="tide"><TideSpark brief={brief} now={now} /></Guard>
      <div class="app-sheet-menus">
        <TargetSelect />
        <div class="app-area" role="group" aria-label={t('command.areaPort', lang)}>
          <AreaSelect />
          <PortControl />
        </div>
      </div>
      <Guard name="brief-links"><BriefLinks brief={brief} /></Guard>
      <PrintBrief now={now} />
      <BriefFooter><ReportsLink /><AccountMenu inline /></BriefFooter>
    </div>
  );
}

/** The sheet footer's second way into the Reports view (the Reports tab is the first). */
export const ReportsLink = () =>
  <a href={withParams(typeof location === 'undefined' ? 'https://skippercast.com/map' : location.href, {view: 'reports'})} class="app-reports-link"
    onClick={event => { event.preventDefault(); if (appView.value !== 'reports') navigate(withParams(location.href, {view: 'reports'})); }}>{viewLabel('reports', language.value)}</a>;

/** The layer rail and the legend as the sheet's content. */
export function LayersPanel({onClose}: {onClose: () => void}) {
  const lang = language.value;
  return (
    <div class="app-sheet-layers">
      <div class="app-sheet-head">
        <span class="ui-eyebrow">{t('shell.layers', lang)}</span>
        <Button size="sm" icon="close" onClick={onClose}>{t('shell.done', lang)}</Button>
      </div>
      <Guard name="layer-rail"><LayerRail /></Guard>
      <Guard name="legend"><Legend /></Guard>
    </div>
  );
}

export function Mobile({now: fixedNow, clock, firstRun}: {now?: Date; clock?: HourClock; firstRun?: ComponentChildren} = {}) {
  const now = useHourNow(fixedNow, clock);
  const [detent, setDetent] = useState<Detent>('peek');
  const [panel, setPanel] = useState<Panel>('brief');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailTrigger = useRef<HTMLButtonElement>(null), layersTrigger = useRef<HTMLButtonElement>(null);
  const prototypePanel = useRef<HTMLDivElement>(null);
  const usePrototype = appView.value === 'coast' && !!region.value && !waypointPlacement.value && !currentMark.value;
  const protoOpen = usePrototype && (panel === 'layers' || detailsOpen);
  const answerDock = useRef<HTMLDivElement>(null), coastFrame = useRef<HTMLDivElement>(null);
  const scaleWidth = useSignal(120);
  useEffect(() => {
    const dock = answerDock.current, chart = coastFrame.current?.querySelector('.app-chart');
    if (!dock || !chart || protoOpen) return;
    const measure = () => {
      const column = chart.querySelector('.maplibregl-ctrl-bottom-right');
      const dockStyle = getComputedStyle(dock);
      scaleWidth.value = column && chart.clientWidth && dockStyle.position === 'absolute'
        ? Math.floor(dock.getBoundingClientRect().left - column.getBoundingClientRect().left - parseFloat(dockStyle.right))
        : 120;
    };
    // Chart mounts asynchronously; its control container is a direct child of its host.
    const mounted = new MutationObserver(measure);
    mounted.observe(chart, {childList: true});
    const resized = new ResizeObserver(measure);
    resized.observe(chart);
    resized.observe(dock);
    measure();
    return () => { mounted.disconnect(); resized.disconnect(); scaleWidth.value = 120; };
  }, [usePrototype, protoOpen, scaleWidth]);
  useEffect(() => { if (protoOpen) prototypePanel.current?.focus(); }, [protoOpen, panel]);
  // MORRO-M3: where the layers button raised the sheet from, so closing Layers puts the map back.
  const [layersFrom, setLayersFrom] = useState<Detent | null>(null);
  // RF1935-4: only the focused sheet target needs keyboard-viewport correction.
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    let frame = 0, restore: (() => void) | undefined;
    // The sheet's header and content can keep growing after the last viewport or focus event (late data on a slow phone).
    // While the field is edited, a size change there runs the reveal again.
    const resized = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => schedule());
    const observed = new Set<Element>();
    const unobserve = () => { resized?.disconnect(); observed.clear(); };
    const reveal = () => {
      const input = document.activeElement;
      if (!(input instanceof HTMLInputElement) || !input.matches('.app-mobile .app-sheet .app-target-search')) {
        unobserve(); restore?.(); restore = undefined; return;
      }
      const sheet = input.closest<HTMLElement>('.app-sheet')!;
      const body = input.closest<HTMLElement>('.ui-sheet-body')!;
      if (!restore) {
        const height = sheet.style.maxHeight, bottom = sheet.style.bottom, scroll = body.scrollTop;
        restore = () => { sheet.style.maxHeight = height; sheet.style.bottom = bottom; body.scrollTop = scroll; };
      }
      // The body's box stays fixed while its content grows, so its children are observed too.
      // Only new elements are added: observe() reports at once, and re-observing every pass would never settle.
      for (const el of [sheet.querySelector('.ui-sheet-edge'), body, ...body.children]) {
        if (resized && el && !observed.has(el)) { observed.add(el); resized.observe(el); }
      }
      // The visual viewport can shrink without resizing the layout viewport.
      sheet.style.maxHeight = `${viewport.height}px`;
      sheet.style.bottom = `calc(${Math.max(0, innerHeight - viewport.offsetTop - viewport.height)}px + env(safe-area-inset-bottom, 0px))`;
      const bounds = body.getBoundingClientRect(), field = input.getBoundingClientRect();
      const top = Math.max(bounds.top + body.clientTop, viewport.offsetTop);
      const bottom = Math.min(bounds.top + body.clientTop + body.clientHeight, viewport.offsetTop + viewport.height);
      if (body.scrollHeight > body.clientHeight) {
        // Round outward: scrollTop snaps to whole pixels, so a fractional step leaves the field clipped.
        body.scrollTop += field.bottom > bottom ? Math.ceil(field.bottom - bottom) : field.top < top ? Math.floor(field.top - top) : 0;
      }
    };
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(reveal); };
    viewport.addEventListener('resize', schedule);
    viewport.addEventListener('scroll', schedule);
    document.addEventListener('focusin', schedule);
    document.addEventListener('focusout', schedule);
    return () => {
      cancelAnimationFrame(frame); unobserve(); restore?.();
      viewport.removeEventListener('resize', schedule);
      viewport.removeEventListener('scroll', schedule);
      document.removeEventListener('focusin', schedule);
      document.removeEventListener('focusout', schedule);
    };
  }, []);
  const apply = ({panel: p, detent: d}: {panel: Panel; detent: Detent}) => { setPanel(p); setDetent(d); };
  const flipLayers = () => { setLayersFrom(layersOpenedFrom(panel, detent)); apply(toggleLayers(panel, detent, layersFrom)); };
  useEffect(() => setDetent(d => viewDetent(appView.value, d)), [appView.value]);
  useEffect(() => setDetent(d => boatEntryDetent(boatEntryOpen.value, d)), [boatEntryOpen.value]);
  const lang = language.value;
  // RF1925-2: no Chart, no layers: the stored panel is kept, but the sheet shows the ordinary view and the trigger is gone.
  const noMap = mapUnavailable.value, shownPanel: Panel = panel;
  const layersOpen = shownPanel === 'layers';
  const closePrototype = () => {
    const trigger = layersOpen ? layersTrigger : detailTrigger;
    setDetailsOpen(false); setLayersFrom(null); apply({panel: 'brief', detent: 'peek'});
    requestAnimationFrame(() => trigger.current?.focus());
  };
  const toggleDetails = () => {
    if (detailsOpen) closePrototype();
    else { setDetailsOpen(true); apply({panel: 'brief', detent: 'half'}); }
  };
  const escapePrototype = (event: KeyboardEvent) => {
    if (protoOpen && event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); closePrototype(); }
  };
  return (
    <div class="app-coast-envelope"><main class="app-mobile" data-prototype={usePrototype ? prototypeLayout : undefined} onKeyDown={escapePrototype}>
      <SkipLinks phone prepare={target => { if (!usePrototype && target === 'brief') apply({panel: 'brief', detent: 'half'}); else if (protoOpen) closePrototype(); }} />
      {/* Keep the location and method controls ahead of the map in the reading order. */}
      <header class="app-top">
        <div class="app-top-row">
          <div class="app-top-card">
            <Brand />
            <Location compact={usePrototype} />
          </div>
          {usePrototype ? <button ref={layersTrigger} class="ui-button ui-button--ghost app-prototype-layer-trigger" type="button" aria-expanded={layersOpen} aria-controls={layersOpen ? 'mobile-prototype-panel' : undefined} onClick={() => {
            if (layersOpen) closePrototype(); else { setDetailsOpen(false); flipLayers(); }
          }}>{t('shell.prototype.mapOptions', lang)}</button> : <IconButton icon="layers" label={t('shell.layers', lang)} variant="ghost" pressed={layersOpen} onClick={() => flipLayers()} />}
          <LimitsControl compact />
          <AccountMenu top />
        </div>
        <ProfileSwitch class="app-profile" refine={usePrototype} />
      </header>
      <div class="app-coast-frame" ref={coastFrame}>
      {usePrototype ? <div class="app-prototype-dock" ref={answerDock} id={BRIEF_ID} tabIndex={-1} hidden={protoOpen}>
        <PrototypeAnswer now={now} detailsOpen={detailsOpen} onDetails={toggleDetails} detailsRef={detailTrigger} panelId="mobile-prototype-panel" />
        <DegradedNotice />
      </div> : null}
        <MapStage clock={clock} scaleWidth={scaleWidth} />
      </div>
      {usePrototype ? <>
        {protoOpen ? <div class="app-prototype-overlay" id="mobile-prototype-panel" ref={prototypePanel} tabIndex={-1} role="region" aria-label={t(layersOpen ? 'shell.prototype.mapOptions' : 'brief.details', lang)} data-options-panel={layersOpen ? '' : undefined}>
          <Sheet landmark={false} label={t(layersOpen ? 'shell.prototype.mapOptions' : 'brief.details', lang)} class="app-sheet" detent={detent}
            onDetent={next => { if (next === 'peek') closePrototype(); else setDetent(next); }}
            edge={!layersOpen ? <HourEdge now={now} /> : undefined}>
            {layersOpen ? <LayersPanel onClose={closePrototype} /> : <><Button onClick={closePrototype}>{t('shell.done', lang)}</Button>{firstRun}<SheetBrief now={now} detent={detent} nested /></>}
          </Sheet>
        </div> : null}
      </> : appView.value === 'reports' || appView.value === 'plan' ? <div class="app-mobile-page">{firstRun}{appView.value === 'plan' ? <Guard name="plan"><TargetSelect /><PlanView now={now} /></Guard> : <Guard name="reports"><Reports now={now} /></Guard>}</div> : <Sheet landmark={false} label={layersOpen ? t('shell.layers', lang) : appView.value === 'conditions' || appView.value === 'fleet' || appView.value === 'history' ? viewLabel(appView.value, lang) : t('shell.brief', lang)} detent={waypointPlacement.value ? 'peek' : detent} onDetent={next => { setLayersFrom(null); apply(afterDetent(panel, next)); }}
        class={['app-sheet', currentMark.value && !noMap ? 'app-sheet--mark' : ''].filter(Boolean).join(' ')} edge={<Guard name="time-dock"><HourEdge now={now} /></Guard>}
        onBodyFocus={event => {
          const target = event.target as Element | null;
          // Pointer focus must not move a pressed choice before its click is delivered.
          if (target?.closest('.app-firstrun') && target.matches(':focus-visible') && detent !== 'full') {
            setDetent('full');
            // Full lays the card out again (the peek row becomes the whole card), which moves the focused choice: bring it back.
            requestAnimationFrame(() => target.scrollIntoView({block: 'nearest'}));
          }
        }}>
        {showsFirstRun(shownPanel) ? firstRun : null}
        {layersOpen ? <LayersPanel onClose={() => flipLayers()} /> : appView.value === 'conditions' ? <Guard name="conditions"><Conditions now={now} /></Guard> : appView.value === 'fleet' ? <Guard name="fleet"><Fleet onShowMap={() => setDetent('peek')} /></Guard> : appView.value === 'history' ? <Guard name="history"><History now={now} /></Guard> : <SheetBrief now={now} detent={detent} onFocus={() => { if (detent === 'peek') setDetent('half'); }} />}
      </Sheet>}
      <ViewNav icons class="app-tabs" />
    </main></div>
  );
}
