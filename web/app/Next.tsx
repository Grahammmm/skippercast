// AGE-2481 preview at /next (G approved the 390 px journey sketches 12-09): the first steps of the three-screen
// phone app. First visit: two cards over a California map, Where (a port, search or "Use my location"), then How
// (Shore, Pier, Kayak, Boat; one tap, no Next). Every visit after: Home on that spot with the Next good window and
// the chat box. The spot is the site's saved home (web/ports.ts savePort) and the profile is the store's, so the
// existing app opens on the same place. English only until G signs off the screens (scripts/check_copy.mjs).
// Not here yet, by design (later steps of the same issue): the live map on Home, Should I go?, Ask, Layers, More.
import {useEffect, useMemo, useState} from 'preact/hooks';
import './next.css';
import {Button} from '../ui/Button.tsx';
import {loadPorts, locatePort, matchPorts, portURL, savePort, savedPortId, type Port} from '../ports.ts';
import {region, setParams} from '../state.ts';
import {horizonDays} from '../hour.ts';
import {useHourNow} from '../clock.ts';
import {useDayVerdicts} from './day-verdicts.ts';
import {refreshBriefNow, verdictPresentation} from '../brief/Brief.tsx';
import {zone} from './region-info.ts';
import {HOW, nextWindow, profileFor, suggestedPrompts, type How} from './next-home.ts';

import {HOW_KEY, isHow} from './fishing-mode.ts';
export {HOW_KEY} from './fishing-mode.ts';

function stored(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function store(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* private mode: this visit only */ }
}

type Step = 'where' | 'confirm' | 'how' | 'home';

// The Where map: a plain California outline through the 18 listed ports, north up. A drawing, not a chart.
const MAP = {w: 390, h: 520, north: 42.2, south: 32.4, west: -125.0, east: -116.8};
function project([lat, lon]: readonly [number, number]): [number, number] {
  const kx = Math.cos(37.3 * Math.PI / 180);
  const spanX = (MAP.east - MAP.west) * kx, spanY = MAP.north - MAP.south, scale = Math.min(MAP.w / spanX, MAP.h / spanY);
  const x = (MAP.w - spanX * scale) / 2 + (lon - MAP.west) * kx * scale;
  return [Math.round(x), Math.round((MAP.north - lat) * scale)];
}

function WhereMap({ports, picked, onPick}: {ports: readonly Port[]; picked: Port | null; onPick: (port: Port) => void}) {
  const coast = [...ports].sort((a, b) => b.match[0] - a.match[0]).map(p => project(p.match).join(',')).join(' ');
  return (
    <svg class="next-map" viewBox={`0 0 ${MAP.w} ${MAP.h}`} role="group" aria-label="California coast, north to south. Tap a port.">
      <polyline class="next-map__coast" points={coast} />
      {ports.map(port => {
        const [x, y] = project(port.match), on = picked?.id === port.id;
        return (
          <g key={port.id} class={on ? 'next-map__port next-map__port--on' : 'next-map__port'} role="button" tabIndex={0}
            aria-label={port.name} onClick={() => onPick(port)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPick(port); } }}>
            <circle class="next-map__hit" cx={x} cy={y} r={14} />
            <circle class="next-map__dot" cx={x} cy={y} r={on ? 7 : 5} />
          </g>
        );
      })}
    </svg>
  );
}

function WhereCard({ports, onPick}: {ports: readonly Port[]; onPick: (port: Port) => void}) {
  const [query, setQuery] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const found = query.trim() ? matchPorts(ports, query).slice(0, 5) : [];
  const locate = async () => {
    setBusy(true); setNote(null);
    const result = await locatePort(ports);
    setBusy(false);
    if (result.ok) onPick(result.port);
    else setNote("Couldn't get your location. Search or tap the map instead.");
  };
  return (
    <section class="next-card" aria-labelledby="next-where-title">
      <p class="next-card__step">1 of 2</p>
      <h1 id="next-where-title" class="next-card__title">Where do you fish?</h1>
      <p class="next-card__line">Pick your home port or beach. We'll remember it.</p>
      <input class="next-input" type="search" placeholder="Search a port or town" aria-label="Search a port or town"
        value={query} onInput={e => setQuery((e.target as HTMLInputElement).value)} />
      {query.trim() && !found.length ? <p class="next-card__note">No match on the California coast. Try a town name, or tap the map.</p> : null}
      {found.length ? (
        <ul class="next-results">
          {found.map(port => (
            <li key={port.id}><button type="button" class="next-results__row" onClick={() => onPick(port)}>
              <span>{port.name}</span><span class="next-results__area">{port.region_name ?? port.forecast_name}</span>
            </button></li>
          ))}
        </ul>
      ) : null}
      <Button variant="primary" class="next-wide" onClick={() => void locate()} disabled={busy}>{busy ? 'Finding you...' : 'Use my location'}</Button>
      {note ? <p class="next-card__note" role="status">{note}</p> : <p class="next-card__line">Or tap a dot on the map.</p>}
      <p class="next-card__quiet">Saved on this phone. No sign-up.</p>
    </section>
  );
}

function ConfirmCard({port, onYes, onAgain}: {port: Port; onYes: () => void; onAgain: () => void}) {
  return (
    <section class="next-card" aria-labelledby="next-confirm-title">
      <p class="next-card__step">1 of 2</p>
      <h1 id="next-confirm-title" class="next-card__title">{port.name}</h1>
      <p class="next-card__line">{port.region_name ?? port.forecast_name}</p>
      <Button variant="primary" class="next-wide" onClick={onYes}>This is my spot</Button>
      <Button variant="quiet" class="next-wide" onClick={onAgain}>Pick again</Button>
    </section>
  );
}

function HowCard({onPick, onBack}: {onPick: (how: How) => void; onBack: () => void}) {
  return (
    <section class="next-card" aria-labelledby="next-how-title">
      <div class="next-card__bar">
        <Button variant="quiet" size="sm" onClick={onBack}>Back</Button>
        <Button variant="quiet" size="sm" onClick={() => onPick('shore')}>Skip</Button>
      </div>
      <p class="next-card__step">2 of 2</p>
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
      {card.why ? <span class="next-window__why">{card.why}</span> : null}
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
  const [step, setStep] = useState<Step>('where');

  useEffect(() => {
    loadPorts().then(list => {
      setPorts(list);
      const saved = list.find(p => p.id === savedPortId()) ?? null;
      if (saved && how) { setPicked(saved); setStep('home'); setParams({region: saved.region, port: saved.id, profile: profileFor(how)}); }
    }).catch(() => setFailed(true));
  }, []);

  const pick = (port: Port) => { setPicked(port); setStep('confirm'); };
  const chooseHow = (h: How) => {
    store(HOW_KEY, h); setHow(h);
    if (picked) { savePort(picked.id); setParams({region: picked.region, port: picked.id, profile: profileFor(h)}); }
    setStep('home');
  };

  if (failed) return <main class="next next--plain"><p class="next-card__note" role="alert">Couldn't load the list of ports. Check your connection and reload.</p></main>;
  if (!ports) return <main class="next next--plain" aria-busy="true" />;
  if (step === 'home' && picked && how && region.value) {
    return <main class="next"><p class="next-preview">Preview of the new SkipperCast. Not the live site yet.</p>
      <Home now={now} port={picked} how={how} onWhere={() => setStep('where')} onHow={() => setStep('how')} /></main>;
  }
  return (
    <main class="next next--onboard">
      <p class="next-preview">Preview of the new SkipperCast. Not the live site yet.</p>
      <WhereMap ports={ports} picked={step === 'where' ? null : picked} onPick={pick} />
      {step === 'where' ? <WhereCard ports={ports} onPick={pick} /> : null}
      {step === 'confirm' && picked ? <ConfirmCard port={picked} onYes={() => how ? chooseHow(how) : setStep('how')} onAgain={() => { setPicked(null); setStep('where'); }} /> : null}
      {step === 'how' || (step === 'home' && !how) ? <HowCard onPick={chooseHow} onBack={() => setStep(picked ? 'confirm' : 'where')} /> : null}
    </main>
  );
}
