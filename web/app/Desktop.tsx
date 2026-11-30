// Desktop layout (FE-05, design § 6): the 300 px brief column beside the map
// stage with its chrome. The brief renders the FE-31 model through
// web/brief/Brief.tsx (FE-37): the day verdict and its limit (#616), four
// tiles on one row, Details (readings line, deck, gaps, caveat), the
// lower-exposure window, the notice, fleet and local-report lines and the
// footer; before a brief is in hand it shows its empty state. "Where to look"
// is web/brief/WhereToLook.tsx (FE-34); the tide sparkline is
// web/brief/TideSpark.tsx (FE-33). The map is MapStage.tsx (FE-71); in the Conditions view
// (FE-32) the view covers the map above the time dock, and the map stays
// mounted. Mobile.tsx (FE-06) composes the same pieces into
// the sheet in its own order.
// is web/brief/WhereToLook.tsx (FE-34); the tide sparkline (FE-33) is still a
// placeholder. The map is MapStage.tsx (FE-71); in the Conditions view (FE-32)
// the view covers the map above the time dock, and the map stays mounted. The
// Fleet view (FE-53) takes the brief column's place, so the map it drives stays
// in view. Mobile.tsx (FE-06) composes the same pieces into
// and the History view (FE-35) the view covers the map above the time dock,
// and the map stays mounted.
// Mobile.tsx (FE-06) composes the same pieces into
// the sheet in its own order. The Reports view (FE-52) covers the brief and
// the map; the stage stays mounted beneath it.
import {BriefFooter, PrintBrief, PrintBriefButton, BriefLinks, BriefTiles, Details, LowerExposure, Verdict, currentBrief, leadDayText, shownRegion} from '../brief/Brief.tsx';
import {TideSpark} from '../brief/TideSpark.tsx';
import {WhereToLook, type Ranking} from '../brief/WhereToLook.tsx';
import {RunLine} from '../brief/Run.tsx';
import {Guard} from '../ui/Guard.tsx';
import {LayerRail} from './LayerRail.tsx';
import {Legend} from './Legend.tsx';
import {useEffect, useRef, useState} from 'preact/hooks';
import {MapStage, mapUnavailable} from './MapStage.tsx';
import {PrototypeAnswer, prototypeLayout} from './PrototypeAnswer.tsx';
import {MarkCard} from './MarkCard.tsx';
import {TimeDock} from './TimeDock.tsx';
import {Conditions} from './views/Conditions.tsx';
import {Fleet} from './views/Fleet.tsx';
import {History} from './views/History.tsx';
import {Reports} from './views/Reports.tsx';
import {PlanView} from './PlanView.tsx';
import {appView, region} from '../state.ts';
import {useHourNow, type HourClock} from '../clock.ts';
import {BRIEF_ID} from './SkipLinks.tsx';
import {language, t, type Language} from '../i18n.ts';
import {DEFAULT_ZONE} from '../zone.ts';

export {emptyTiles} from '../brief/Tiles.tsx';
export {DISCLAIMER} from '../brief/Brief.tsx';

/** The evidence heading: English keeps the model's own label; Spanish names the brief's date in the page's words (hoy, mañana, else the date), capitalised. */
export function briefHeading(brief: {label: string; date: string} | null, now: Date, lang: Language): string {
  if (!brief) return t('shell.todayBrief', lang);
  if (lang === 'en') return brief.label;
  const day = leadDayText(brief.date, now, shownRegion()?.timezone ?? DEFAULT_ZONE, lang);
  return day.charAt(0).toUpperCase() + day.slice(1);
}

export function Brief({ranking, now = new Date(), nested = false}: {ranking?: Ranking; now?: Date; nested?: boolean} = {}) {
  const brief = currentBrief(now);
  return (
    <aside class="app-brief" id={nested ? undefined : BRIEF_ID} tabIndex={-1} aria-label={t('shell.brief', language.value)} data-basis={brief?.basis}>
      {/* SC-LAUNCH-3: the lead names its own day (tomorrow until a time is chosen); the eyebrow heads the evidence for the dock's day. */}
      <Guard name="verdict"><Verdict now={now} /></Guard>
      <span class="ui-eyebrow">{briefHeading(brief, now, language.value)}</span>
      <Guard name="tiles"><BriefTiles brief={brief} dense /></Guard>
      <Guard name="details"><Details brief={brief} /></Guard>
      <Guard name="tide"><TideSpark brief={brief} now={now} /></Guard>
      <Guard name="where-to-look"><WhereToLook ranking={ranking} /></Guard>
      <Guard name="lower-exposure"><LowerExposure brief={brief} /></Guard>
      <Guard name="run"><RunLine brief={brief} ranking={ranking} now={now} /></Guard>
      <Guard name="brief-links"><BriefLinks brief={brief} /></Guard>
      <PrintBrief now={now} />
      <BriefFooter />
    </aside>
  );
}

function PrototypeDesktopBrief({now}: {now: Date}) {
  const [open, setOpen] = useState(false), trigger = useRef<HTMLButtonElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  useEffect(() => { if (open) detail.current?.focus(); }, [open]);
  return <div class="app-prototype-column" id={BRIEF_ID} tabIndex={-1} data-prototype={prototypeLayout}
    onKeyDown={event => { if (open && event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); setOpen(false); trigger.current?.focus(); } }}>
    <PrototypeAnswer now={now} onDetails={() => setOpen(!open)} detailsOpen={open} detailsRef={trigger} panelId="desktop-answer-details" primary={false} />
    {!open && <PrintBriefButton />}
    <div id="desktop-answer-details" class={open ? undefined : 'app-coast-print-brief'} ref={detail} tabIndex={-1}><Brief now={now} nested /></div>
  </div>;
}

export function Desktop({now: fixedNow, clock}: {now?: Date; clock?: HourClock} = {}) {
  const now = useHourNow(fixedNow, clock), usePrototype = appView.value === 'coast' && !!region.value;
  return (
    <main class="app-main" data-overlay={appView.value === 'plan' || appView.value === 'reports' ? appView.value : undefined}>
      {usePrototype ? <PrototypeDesktopBrief now={now} /> : appView.value === 'fleet' ? <aside class="app-brief" aria-label={t('shell.fleet', language.value)}><Guard name="fleet"><Fleet /></Guard></aside> : <Brief now={now} />}
      <MapStage clock={clock}>
        {appView.value === 'conditions' ? <Guard name="conditions"><Conditions now={now} /></Guard> : appView.value === 'history' ? <Guard name="history"><History now={now} /></Guard> : <>{mapUnavailable.value ? null : <div class="app-chrome-left"><Guard name="mark-card"><MarkCard /></Guard><Guard name="legend"><Legend /></Guard></div>}<Guard name="layer-rail"><LayerRail /></Guard></>}
        <Guard name="time-dock"><TimeDock now={now} /></Guard>
      </MapStage>
      {appView.value === 'plan' ? <div class="app-page"><Guard name="plan"><PlanView now={now} /></Guard></div> : null}
      {appView.value === 'reports' ? <div class="app-page"><Guard name="reports"><Reports now={now} /></Guard></div> : null}
    </main>
  );
}
