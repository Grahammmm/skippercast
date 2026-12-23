// "Fix or remove" (K-26): what the owners asked for on their boats' pages. Open ones first, the next deadline at the top; closing one
// says what was done. A page that "remove" took down comes back only from here, by hand (server/fleet/page-requests.ts).
import {useEffect, useState} from 'preact/hooks';
import {ApiError, getFleet, postFleet, when} from './api.ts';
import {fleetVesselHref} from './route.ts';

const COPY = {
  heading: 'Fix or remove', loading: 'Loading…', failed: 'Could not load. Try again.', none: 'Nobody has asked for anything.', saved: 'Saved.',
  help: 'Each request is due 24 hours after it came in. “Remove” has already taken the page down. It erases nothing: if the owner wants everything erased, check that the boat is his, then erase it on the boat’s own page here.',
  open: 'Open', closed: 'Closed', openNone: 'Nothing is open.',
  kinds: {fix: 'Fix', remove: 'Remove'} as Record<string, string>,
  left: (time: string): string => `${time} left`, late: (time: string): string => `Late by ${time}`,
  hours: (h: number, m: number): string => (h ? `${h} h ${m} min` : `${m} min`),
  what: 'What', reach: 'Reach him at', noReach: 'He left no phone or email.', noWhat: 'He wrote nothing.', from: 'From',
  draft: 'Your draft, on your phone', page: (place: string | null, n: number | null): string => `The public page · ${place ?? 'place unknown'}${n ? ` · request ${n} of that sender today` : ''}`,
  stranger: 'Anybody can send this from a public page. If you doubt it, ask the owner before you put the page back.',
  boat: 'Open the boat', draftLink: 'Open the draft', pageLink: 'Open the page',
  done: 'What was done', close: 'Close', outcome: 'Done', by: (by: string, at: string): string => `${by}, ${at}`,
  down: 'The page is down.', why: 'Why the page may come back', back: 'Put the page back', closeFirst: 'Close the open request to remove it first. Then you can put the page back.',
  kept: 'What an owner wrote is deleted 90 days after you close it.',
};
/** The nav and page-title label (web/admin/app.tsx FLEET_PAGES). */
export const REQUESTS_LABEL = COPY.heading;

interface PageRequest {id: string; vessel_id: string; name: string; kind: string; what: string | null; reach: string | null; source: string; place: string | null; sender_n: number | null;
  created_at: string; due_at: string; closed_at: string | null; closed_by: string | null; outcome: string | null; page_down: boolean; has_page: boolean; late: boolean}
const TICK_MS = 10_000;
type Run = (path: string, body: Record<string, unknown>) => Promise<boolean>;

const span = (ms: number): string => { const minutes = Math.floor(Math.abs(ms) / 60000); return COPY.hours(Math.floor(minutes / 60), minutes % 60); };

export function FleetRequestsView() {
  const [rows, setRows] = useState<PageRequest[] | null | 'failed'>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // The time left runs on, and a request turns late by itself, while the list stays open.
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const clock = setInterval(() => setNow(Date.now()), TICK_MS); return () => clearInterval(clock); }, []);
  useEffect(() => { getFleet<{requests: PageRequest[]}>('page-requests').then(r => setRows(r.requests), () => setRows('failed')); }, []);
  const run: Run = async (path, body) => {
    if (busy) return false;
    setBusy(true); setError(''); setNotice('');
    try { setRows((await postFleet<{requests: PageRequest[]}>(path, body)).requests); setNotice(COPY.saved); return true; }
    catch (e) { setError(e instanceof ApiError && e.status !== 500 ? e.message : COPY.failed); return false; } finally { setBusy(false); }
  };
  const list = Array.isArray(rows) ? rows : [], open = list.filter(r => !r.closed_at), closed = list.filter(r => r.closed_at);
  const waiting = new Set(open.filter(r => r.kind === 'remove').map(r => r.vessel_id));
  // One "put back" for each boat, on its newest request.
  const first = new Set(list.filter((r, i) => list.findIndex(x => x.vessel_id === r.vessel_id) === i).map(r => r.id));
  const cards = (some: PageRequest[]) => <ol class="admin-queue">{some.map(r => <li key={r.id}><Card r={r} now={now} busy={busy} run={run} back={r.page_down && first.has(r.id)} waiting={waiting.has(r.vessel_id)} /></li>)}</ol>;
  return (
    <section class="admin-view" aria-labelledby="fleet-requests-heading">
      <h1 id="fleet-requests-heading" tabIndex={-1}>{COPY.heading}</h1>
      <p class="admin-hint">{COPY.help}</p>
      <p class="admin-notice" role="status">{notice}</p>
      {error ? <p class="admin-error" role="alert">{error}</p> : null}
      {rows === null ? <p>{COPY.loading}</p> : rows === 'failed' ? <p class="admin-error" role="alert">{COPY.failed}</p> : !list.length ? <p>{COPY.none}</p> : <>
        <h2>{COPY.open} ({open.length})</h2>
        {open.length ? cards(open) : <p>{COPY.openNone}</p>}
        {closed.length ? <><h2>{COPY.closed}</h2><p class="admin-hint">{COPY.kept}</p>{cards(closed)}</> : null}
      </>}
    </section>
  );
}

function Card({r, now, busy, run, back, waiting}: {r: PageRequest; now: number; busy: boolean; run: Run; back: boolean; waiting: boolean}) {
  const title = `request-${r.id}`, left = Date.parse(r.due_at) - now, late = left <= 0;
  return (
    <article class="admin-card" aria-labelledby={title}>
      <div class="admin-card-head">
        <h3 id={title}>{COPY.kinds[r.kind] ?? r.kind}: {r.name}</h3>
        {r.closed_at ? null : <span class={`admin-reason${late ? ' is-due' : ''}`}>{(late ? COPY.late : COPY.left)(span(left))}</span>}
      </div>
      <dl class="admin-fields">
        <dt>{COPY.what}</dt><dd>{r.what ?? COPY.noWhat}</dd>
        <dt>{COPY.reach}</dt><dd>{r.reach ?? COPY.noReach}</dd>
        <dt>{COPY.from}</dt><dd>{r.source === 'draft' ? COPY.draft : COPY.page(r.place, r.sender_n)} · {when(r.created_at)}</dd>
        {r.closed_at ? <><dt>{COPY.outcome}</dt><dd>{r.outcome} · {COPY.by(r.closed_by ?? '', when(r.closed_at))}</dd></> : null}
      </dl>
      {r.source === 'page' && r.kind === 'remove' && !r.closed_at ? <p class="admin-hint">{COPY.stranger}</p> : null}
      <p class="admin-actions"><a class="admin-button" href={fleetVesselHref(r.vessel_id)}>{COPY.boat}</a>
        <a class="admin-button" href={`/admin/drafts/${r.vessel_id}`}>{r.has_page ? COPY.pageLink : COPY.draftLink}</a></p>
      {r.closed_at ? null : <Say id={`done-${r.id}`} label={COPY.done} button={COPY.close} busy={busy} onSay={done => run(`page-requests/${encodeURIComponent(r.id)}`, {done})} />}
      {!back ? null : waiting ? <p class="admin-hint">{COPY.down} {COPY.closeFirst}</p>
        : <><p>{COPY.down}</p><Say id={`back-${r.id}`} label={COPY.why} button={COPY.back} busy={busy} onSay={why => run(`vessels/${encodeURIComponent(r.vessel_id)}/put-back`, {why})} /></>}
    </article>
  );
}

function Say({id, label, button, busy, onSay}: {id: string; label: string; button: string; busy: boolean; onSay: (text: string) => Promise<boolean>}) {
  const [text, setText] = useState('');
  return (
    <form class="admin-editor" onSubmit={e => { e.preventDefault(); void onSay(text.trim()).then(ok => { if (ok) setText(''); }); }}>
      <label for={id}>{label}<input id={id} type="text" required maxLength={2000} value={text} onInput={e => setText((e.currentTarget as HTMLInputElement).value)} /></label>
      <div class="admin-actions"><button type="submit" class="admin-button is-primary" disabled={busy || !text.trim()}>{button}</button></div>
    </form>
  );
}
