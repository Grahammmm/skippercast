// AGE-2481 preview at /next (G approved the 390 px journey sketches 12-09): the first steps of the three-screen
// phone app. First visit (G 12-11 pick 01): How first (Shore, Pier, Kayak, Boat; one tap, or Skip), then Where over a
// California map, led by the How: a boat taps a named port; shore, pier and kayak start from "Use my location"; a
// skipped How gets both. Every visit after: Home on that spot with the Next good window and the chat box. The spot is
// the site's saved home (web/ports.ts savePort) and the profile is the store's, so the existing app opens on the
// same place. English only until G signs off the screens (scripts/check_copy.mjs).
// Not here yet, by design (later steps of the same issue): the live map on Home, Should I go?, Ask, Layers, More.
import {useEffect, useMemo, useState} from 'preact/hooks';
import './next.css';
import {Button} from '../ui/Button.tsx';
import {loadPorts, locatePort, portURL, savePort, savedPortId, type Port} from '../ports.ts';
import {region, setParams} from '../state.ts';
import {horizonDays} from '../hour.ts';
import {useHourNow} from '../clock.ts';
import {useDayVerdicts} from './day-verdicts.ts';
import {refreshBriefNow, verdictPresentation} from '../brief/Brief.tsx';
import {zone} from './region-info.ts';
import {findSpots, HOW, keepUnits, labelPlaces, MAP, mapLabel, nearestPoint, nextWindow, profileFor, project, suggestedPrompts, WHERE_NO_MATCH, WHERE_SEARCH, whereFor, type How, type WhereMode} from './next-home.ts';

import {HOW_KEY, isHow} from './fishing-mode.ts';
export {HOW_KEY} from './fishing-mode.ts';

function stored(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function store(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* private mode: this visit only */ }
}

type Step = 'how' | 'where' | 'confirm' | 'home';

function WhereMap({ports, picked, named, onPick}: {ports: readonly Port[]; picked: Port | null; named: boolean; onPick: ((port: Port) => void) | null}) {
  const points = useMemo(() => ports.map(p => project(p.match)), [ports]);
  const labels = useMemo(() => ports.map(p => mapLabel(p.name)), [ports]);
  const places = useMemo(() => labelPlaces(points, labels), [points, labels]);
  const coast = ports.map((p, i) => ({lat: p.match[0], at: points[i]!.join(',')})).sort((a, b) => b.lat - a.lat).map(c => c.at).join(' ');
  // One tap handler for the whole map: the nearest dot wins (a Morro Bay tap picked Port San Luis when each dot had its
  // own tap circle). A label, or a click with no pointer (screen reader), picks its own port.
  const tap = (e: MouseEvent) => {
    if (!onPick) return;
    const own = ports.find(p => p.id === (e.target as Element).closest('[data-port]')?.getAttribute('data-port'));
    if (own && (e.detail === 0 || (e.target as Element).tagName === 'text')) { onPick(own); return; }
    const at = new DOMPoint(e.clientX, e.clientY).matrixTransform((e.currentTarget as SVGSVGElement).getScreenCTM()!.inverse());
    const i = nearestPoint(points, at.x, at.y);
    if (i >= 0) onPick(ports[i]!);
  };
  return (
    <svg class="next-map" viewBox={`0 0 ${MAP.w} ${MAP.h}`} role="group" aria-label={onPick ? 'California coast, north to south. Tap a port.' : 'California coast, north to south.'} onClick={tap}>
      <polyline class="next-map__coast" points={coast} />
      {ports.map((port, i) => {
        const [x, y] = points[i]!, on = picked?.id === port.id, {side, dy} = places[i]!, right = side === 'right';
        return (
          <g key={port.id} data-port={port.id} class={on ? 'next-map__port next-map__port--on' : 'next-map__port'} role={onPick ? 'button' : undefined}
            tabIndex={onPick ? 0 : undefined} aria-label={port.name} onKeyDown={e => { if (onPick && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onPick(port); } }}>
            <circle class="next-map__dot" cx={x} cy={y} r={on ? 7 : 5} />
            {named ? <text class="next-map__label" x={right ? x + 8 : x - 8} y={y + dy + 3.5} text-anchor={right ? 'start' : 'end'} aria-hidden="true">{labels[i]}</text> : null}
          </g>
        );
      })}
    </svg>
  );
}

const WHERE: Record<WhereMode, {title: string; line: string; mapLine: string}> = {
  ports: {title: 'Which port do you go out of?', line: 'Tap it on the map, or search.', mapLine: ''},
  nearby: {title: 'Where do you fish?', line: '', mapLine: 'Or tap the map.'},
  both: {title: 'Where do you fish?', line: 'Tap your port on the map, or search.', mapLine: ''},
};

function WhereCard({ports, mode, onPick, onBack}: {ports: readonly Port[]; mode: WhereMode; onPick: (port: Port) => void; onBack: () => void}) {
  const [query, setQuery] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const words = WHERE[mode], searchWords = WHERE_SEARCH[mode];
  const found = findSpots(ports, query);
  const locate = async () => {
    setBusy(true); setNote(null);
    const result = await locatePort(ports);
    setBusy(false);
    if (result.ok) onPick(result.port);
    else setNote("Couldn't get your location. Search or tap the map instead.");
  };
  const search = (
    <>
      <input class="next-input" type="search" placeholder={searchWords} aria-label={searchWords}
        value={query} onInput={e => setQuery((e.target as HTMLInputElement).value)} />
      {query.trim() && !found.length ? <p class="next-card__note">{WHERE_NO_MATCH}</p> : null}
      {found.length ? (
        <ul class="next-results">
          {found.map(({port, area}) => (
            <li key={port.id}><button type="button" class="next-results__row" onClick={() => onPick(port)}>
              <span>{port.name}</span><span class="next-results__area">{area ? port.forecast_name : port.region_name ?? port.forecast_name}</span>
            </button></li>
          ))}
        </ul>
      ) : null}
    </>
  );
  const located = mode === 'ports' ? 'Finds the nearest port. Stays on this phone.' : 'Finds the nearest coast we forecast. Stays on this phone.';
  const locateButton = (
    <Button variant={mode === 'ports' ? 'ghost' : 'primary'} class="next-wide" onClick={() => void locate()} disabled={busy}>{busy ? 'Finding you...' : 'Use my location'}</Button>
  );
  return (
    <section class="next-card" aria-labelledby="next-where-title">
      <div class="next-card__bar">
        <Button variant="quiet" size="sm" onClick={onBack}>Back</Button>
      </div>
      <p class="next-card__step">2 of 2</p>
      <h1 id="next-where-title" class="next-card__title">{words.title}</h1>
      {words.line ? <p class="next-card__line">{words.line}</p> : null}
      {mode === 'ports' ? search : locateButton}
      {note ? <p class="next-card__note" role="status">{note}</p> : <p class="next-card__quiet">{located}</p>}
      {mode === 'ports' ? locateButton : search}
      {words.mapLine ? <p class="next-card__line">{words.mapLine}</p> : null}
      <p class="next-card__quiet">Saved on this phone. No sign-up.</p>
    </section>
  );
}

function ConfirmCard({port, onYes, onAgain}: {port: Port; onYes: () => void; onAgain: () => void}) {
  return (
    <section class="next-card" aria-labelledby="next-confirm-title">
      <p class="next-card__step">2 of 2</p>
      <h1 id="next-confirm-title" class="next-card__title">{port.name}</h1>
      <p class="next-card__line">{port.region_name ?? port.forecast_name}</p>
      <Button variant="primary" class="next-wide" onClick={onYes}>This is my spot</Button>
      <Button variant="quiet" class="next-wide" onClick={onAgain}>Pick again</Button>
    </section>
  );
}

function HowCard({onPick, onSkip, onBack}: {onPick: (how: How) => void; onSkip: () => void; onBack: (() => void) | null}) {
  return (
    <section class="next-card" aria-labelledby="next-how-title">
      <div class="next-card__bar">
        {onBack ? <Button variant="quiet" size="sm" onClick={onBack}>Back</Button> : <span />}
        <Button variant="quiet" size="sm" onClick={onSkip}>Skip</Button>
      </div>
      <p class="next-card__step">1 of 2</p>
      <h1 id="next-how-title" class="next-card__title">How do you fish?</h1>
      <div class="next-how">
        {HOW.map(h => (
          <button key={h.id} type="button" class="next-how__choice" onClick={() => onPick(h.id)}>
            <span class="next-how__word">{h.word}</span><span class="next-how__line">{h.line}</span>
          </button>
        ))}
      </div>
      <p class="next-card__quiet">You can change this any time.</p>
    </section>
  );
}

// G pick 04 a: the number is asked only when someone wants a text. Texting needs a provider G has not picked, so the
// button ships switched off and nothing here takes a phone number (exported for tests/test_next_textme.mjs only).
export function TextMe() {
  return (
    <div class="next-text">
      <Button variant="ghost" class="next-wide" disabled aria-describedby="next-text-line">Text me when it's good</Button>
      <p id="next-text-line" class="next-card__quiet">Texts start soon. Then one text when a morning here turns Go, no more than that.</p>
    </div>
  );
}

function WindowCard({now, port, how}: {now: Date; port: Port; how: How}) {
  const tz = zone();
  const answers = useDayVerdicts(now, tz);
  const days = useMemo(() => horizonDays(now, tz).slice(0, 8), [now.getTime(), tz]);
  const card = nextWindow(answers, days, verdictPresentation(now, null).state === 'failed');
  const style = HOW.find(h => h.id === how)!.word.toLowerCase();
  const shouldGo = portURL(location.href, port, profileFor(how)).replace(/\?/, '?view=conditions&');
  if (!('chip' in card)) {
    return (
      <div class="next-window" aria-live="polite">
        <span class="next-window__label">Next good window</span>
        {card.state === 'failed' ? <span class="next-window__headline">{card.headline}</span> : <span class="next-window__wait" aria-hidden="true" />}
        <span class="next-window__quiet">{card.why}</span>
        {card.state === 'failed' ? <Button variant="ghost" class="next-wide" onClick={() => void refreshBriefNow()}>Try again</Button> : null}
      </div>
    );
  }
  return (
    <a class="next-window" href={shouldGo} aria-live="polite">
      <span class="next-window__label">Next good window</span>
      <span class="next-window__headline">{card.headline}{card.chip ? <span class={`next-chip next-chip--${card.state}`}>{card.chip}</span> : null}</span>
      {card.note ? <span class="next-window__why">{card.note}</span> : null}
      {card.why ? <span class="next-window__why">{keepUnits(card.why)}</span> : null}
      <span class="next-window__quiet">{how === 'pier' ? 'Using the shore reading for this pier. ' : ''}{`Fishing from ${style === 'boat' ? 'a boat' : style === 'kayak' ? 'a kayak' : style === 'pier' ? 'a pier' : 'shore'} at ${port.name}. Mornings, sunrise to noon.`}</span>
      {port.status === 'preview' ? <span class="next-window__quiet">Early coverage here. The forecast is live; local detail is still being checked.</span> : null}
    </a>
  );
}

// G's pick 03 B (12-11): the three starter questions are buttons, not a rotating grey idea in the box. Chat is not open
// yet, so a tap only puts that question in the box. A change of spot or style starts a fresh box (the key), even if
// the new starters share its words, so an old question never comes back. Exported for tests/test_next_chatbox.mjs only.
export function ChatBox({how, spot}: {how: How; spot: string}) {
  return <Starters key={`${how}\n${spot}`} how={how} spot={spot} />;
}

function Starters({how, spot}: {how: How; spot: string}) {
  const prompts = suggestedPrompts(how, spot);
  const [shown, setShown] = useState('');
  return (
    <form class="next-chat" onSubmit={e => e.preventDefault()} aria-label="Ask about your next trip">
      <div class="next-chat__prompts" role="group" aria-label="Questions to start with">
        {prompts.map(p => <Button key={p} variant="ghost" class="next-chat__prompt" pressed={p === shown} onClick={() => setShown(p)}>{p}</Button>)}
      </div>
      <textarea class="next-input next-input--prompt" rows={2} disabled value={shown} placeholder="Or type your own question" aria-label="Your question. Chat opens soon" />
      <Button variant="ghost" type="submit" disabled>Send</Button>
      <p class="next-card__quiet">Chat opens soon. The window above works now.</p>
    </form>
  );
}

function Home({now, port, how, onWhere, onHow}: {now: Date; port: Port; how: How; onWhere: () => void; onHow: () => void}) {
  const mapHref = portURL(location.href, port, profileFor(how));
  return (
    <div class="next-home">
      <header class="next-top">
        <button type="button" class="next-top__spot" onClick={onWhere} aria-label={`${port.name}. Change your spot`}>{port.name} ▾</button>
        <button type="button" class="next-chip next-chip--style" onClick={onHow} aria-label={`${HOW.find(h => h.id === how)!.word}. Change how you fish`}>{HOW.find(h => h.id === how)!.word}</button>
      </header>
      <a class="next-home__map" href={mapHref}>Open the map on {port.name}</a>
      <WindowCard now={now} port={port} how={how} />
      <TextMe />
      <ChatBox how={how} spot={port.name} />
      <nav class="next-tabs" aria-label="Screens">
        <a class="next-tabs__tab" aria-current="page" href="/next">Home</a>
        <a class="next-tabs__tab" href={portURL(location.href, port, profileFor(how)).replace(/\?/, '?view=conditions&')}>Should I go?</a>
        <span class="next-tabs__tab next-tabs__tab--off" aria-disabled="true">Ask</span>
        <a class="next-tabs__tab" href={mapHref}>More</a>
      </nav>
    </div>
  );
}

/** The /next preview shell (main.tsx renders it on that path only). It reads the shared hour clock; tests pass `now`. */
export function Next({now: fixedNow}: {now?: Date} = {}) {
  const now = useHourNow(fixedNow);
  const [ports, setPorts] = useState<readonly Port[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [picked, setPicked] = useState<Port | null>(null);
  const [how, setHow] = useState<How | null>(() => { const h = stored(HOW_KEY); return isHow(h) ? h : null; });
  const [step, setStep] = useState<Step>('how');

  useEffect(() => {
    loadPorts().then(list => {
      setPorts(list);
      const saved = list.find(p => p.id === savedPortId()) ?? null;
      // A spot saved on the main site but no How yet: ask How only, then Home.
      if (saved) setPicked(saved);
      if (saved && how) { setStep('home'); setParams({region: saved.region, port: saved.id, profile: profileFor(how)}); }
    }).catch(() => setFailed(true));
  }, []);

  const pick = (port: Port) => { setPicked(port); setStep('confirm'); };
  // The How is kept with the spot, so a first visit stores nothing until "This is my spot"; a skipped How reads as shore.
  const finish = (port: Port, h: How) => {
    store(HOW_KEY, h); setHow(h);
    savePort(port.id); setParams({region: port.region, port: port.id, profile: profileFor(h)});
    setStep('home');
  };
  const chooseHow = (h: How) => { if (picked) finish(picked, h); else { setHow(h); setStep('where'); } };
  const skipHow = () => { if (picked) finish(picked, how ?? 'shore'); else { setHow(null); setStep('where'); } };
  const returning = picked !== null && how !== null;

  if (failed) return <main class="next next--plain"><p class="next-card__note" role="alert">Couldn't load the list of ports. Check your connection and reload.</p></main>;
  if (!ports) return <main class="next next--plain" aria-busy="true" />;
  if (step === 'home' && picked && how && region.value) {
    return <main class="next"><p class="next-preview">Preview of the new SkipperCast. Not the live site yet.</p>
      <Home now={now} port={picked} how={how} onWhere={() => setStep('where')} onHow={() => setStep('how')} /></main>;
  }
  const mode = whereFor(how);
  return (
    <main class="next next--onboard">
      <p class="next-preview">Preview of the new SkipperCast. Not the live site yet.</p>
      <WhereMap ports={ports} picked={step === 'where' ? null : picked} named={step !== 'how' && mode !== 'nearby'} onPick={step === 'how' ? null : pick} />
      {step === 'how' ? <HowCard onPick={chooseHow} onSkip={skipHow} onBack={returning ? () => setStep('home') : null} /> : null}
      {step === 'where' ? <WhereCard ports={ports} mode={mode} onPick={pick} onBack={() => setStep(returning ? 'home' : 'how')} /> : null}
      {step === 'confirm' && picked ? <ConfirmCard port={picked} onYes={() => finish(picked, how ?? 'shore')} onAgain={() => { setPicked(null); setStep('where'); }} /> : null}
    </main>
  );
}
