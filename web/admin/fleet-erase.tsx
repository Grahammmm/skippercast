// Erase a boat when its owner asks, or hide it under a legal demand (server/fleet/erase.ts; design § 5 Retention).
// EraseBoat sits on a vessel's page and asks twice: the first button shows the boat's name and what will go, the
// second needs that name typed. Between them a person ticks the numbers and names that are only this boat's; one left open can be confirmed later in Erasures. Erasures lists each erase by date, never by boat, with every store's deadline and
// receipt, and the text for the owner once it is finished. Nothing is sent from here. Strings: ./fleet-copy.ts.
import {useEffect, useState} from 'preact/hooks';
import {ADMIN_COPY} from '../advisor/copy.ts';
import {ERASE_COPY as COPY, storeState} from './fleet-copy.ts';
import {ApiError, confirmEraseNumber, eraseFleetVessel, getErasePreview, getFleetErasures, postEraseReceipt, setLegalDemand, when} from './api.ts';
import type {EraseNumber, ErasePreview, FleetErasure, FleetVesselDetail} from './api.ts';
import {fleetHref} from './route.ts';

const errorText = (e: unknown): string => (e instanceof ApiError && e.status !== 500 ? e.message : ADMIN_COPY.decisionFailed);

/** One action at a time, with its error under the buttons. */
function useAction(): {busy: boolean; error: string; run: (action: () => Promise<void>) => Promise<void>} {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return {busy, error, run: async action => {
    if (busy) return;
    setBusy(true); setError('');
    try { await action(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }};
}

export function EraseBoat({detail, onChange}: {detail: FleetVesselDetail; onChange: () => void}) {
  const {id, name, region} = detail.vessel;
  const [preview, setPreview] = useState<ErasePreview | null>(null);
  const [typed, setTyped] = useState('');
  const [only, setOnly] = useState<string[]>([]);
  const [reason, setReason] = useState<string | null>(null);
  const [ownerText, setOwnerText] = useState('');
  const {busy, error, run} = useAction();
  const held = detail.legal_demand;

  return (
    <section class="admin-card" aria-labelledby="fleet-erase-heading">
      <h2 id="fleet-erase-heading">{COPY.heading}</h2>
      {held ? (
        <>
          <p><span class="admin-reason is-due">{COPY.held(when(held.held_at))}</span> {held.reason}</p>
          {ownerText ? <OwnerText text={ownerText} /> : null}
          <div class="admin-actions"><button type="button" class="admin-button" disabled={busy}
            onClick={() => void run(async () => { await setLegalDemand(id, {release: true}); onChange(); })}>{COPY.release}</button></div>
        </>
      ) : preview ? (
        <form class="admin-editor" onSubmit={e => { e.preventDefault(); void run(async () => { await eraseFleetVessel(id, typed, only); location.hash = fleetHref('fleet-vessels', region); }); }}>
          <p><strong>{COPY.will(preview.name, preview.total)}</strong></p>
          <ul>
            {preview.same_boat.map(b => <li key={b.id}>{COPY.sameBoat(b.name)}</li>)}
            {preview.operator_too ? <li>{COPY.operatorToo}</li> : null}
            {preview.outside.map(o => <li key={o.store}>{o.what}</li>)}
            {preview.waits_for_lawyer ? <li>{COPY.willWait(preview.waits_for_lawyer)}</li> : null}
            {preview.look_alikes.map(b => <li key={b.id}>{COPY.lookAlike(b.name, b.region)}</li>)}
          </ul>
          <fieldset>
            <legend>{COPY.numbers}</legend>
            <p class="admin-hint">{COPY.numbersHelp}</p>
            {preview.numbers.map(n => (
              <label key={n.key}><input type="checkbox" checked={only.includes(n.key)} disabled={n.other_boat} onChange={e => { const on = (e.currentTarget as HTMLInputElement).checked; setOnly(had => on ? [...had, n.key] : had.filter(k => k !== n.key)); }} />{' '}<NumberLine n={n} /></label>
            ))}
          </fieldset>
          <p class="admin-hint">{COPY.copies}</p>
          <label>{COPY.typeName(preview.name)}{' '}<input type="text" autocomplete="off" value={typed} onInput={e => setTyped((e.currentTarget as HTMLInputElement).value)} /></label>
          <div class="admin-actions">
            <button type="submit" class="admin-button is-danger" disabled={busy || typed !== preview.name}>{COPY.eraseForGood}</button>
            <button type="button" class="admin-button" onClick={() => { setPreview(null); setTyped(''); setOnly([]); }}>{COPY.cancel}</button>
          </div>
        </form>
      ) : reason !== null ? (
        <form class="admin-editor" onSubmit={e => { e.preventDefault(); void run(async () => { setOwnerText((await setLegalDemand(id, {reason})).owner_text ?? ''); setReason(null); onChange(); }); }}>
          <label>{COPY.demandReason}{' '}<input type="text" maxLength={500} value={reason} onInput={e => setReason((e.currentTarget as HTMLInputElement).value)} /></label>
          <p class="admin-hint">{COPY.demandHelp}</p>
          <div class="admin-actions">
            <button type="submit" class="admin-button is-primary" disabled={busy || !reason.trim()}>{COPY.hideOnly}</button>
            <button type="button" class="admin-button" onClick={() => setReason(null)}>{COPY.cancel}</button>
          </div>
        </form>
      ) : (
        <div class="admin-actions">
          <button type="button" class="admin-button is-danger" disabled={busy} onClick={() => void run(async () => { setPreview(await getErasePreview(id)); })}>{COPY.erase(name)}</button>
          <button type="button" class="admin-button" onClick={() => setReason('')}>{COPY.demand}</button>
        </div>
      )}
      {error ? <p class="admin-error" role="alert">{error}</p> : null}
    </section>
  );
}

/** What the database knows of a number or name, so that a person can say whether it is only this boat's. */
function NumberLine({n}: {n: EraseNumber}) {
  return <>{COPY.number(n, n.since ? when(n.since) : '')}{n.other_boat ? ` ${COPY.otherBoat}` : ''}</>;
}

function OwnerText({text}: {text: string}) {
  return <><p class="admin-hint">{COPY.ownerText}</p><blockquote>{text}</blockquote></>;
}

export function Erasures() {
  const [rows, setRows] = useState<FleetErasure[]>([]);
  const {busy, error, run} = useAction();
  const load = async (): Promise<void> => { setRows((await getFleetErasures()).erasures); };
  useEffect(() => { void run(load); }, []);
  if (!rows.length) return error ? <p class="admin-error" role="alert">{error}</p> : null;
  return (
    <section aria-labelledby="fleet-erasures-heading">
      <h2 id="fleet-erasures-heading">{COPY.listHeading}</h2>
      {rows.map(r => (
        <details key={r.id} open={!r.finished_at}>
          <summary>{COPY.line(when(r.requested_at), r.rows, r.finished_at ? when(r.finished_at) : '')}</summary>
          <ul>
            {r.stores.map(s => (
              <li key={s.store}>
                {s.what}: {storeState(s, when)}{' '}
                {s.numbers?.length ? <ul>{s.numbers.map(n => <li key={n.key}><NumberLine n={n} />{' '}{n.other_boat ? null : <button type="button" class="admin-button is-small" disabled={busy} onClick={() => void run(async () => { try { await confirmEraseNumber(r.id, n.key); } finally { await load(); } })}>{COPY.onlyThis}</button>}</li>)}</ul> : null}
                {!s.done_at && (s.who === 'person' || s.undecided) ? <Receipt id={r.id} store={s.store} what={s.what} busy={busy} onDone={removed => run(async () => { await postEraseReceipt(r.id, s.store, removed); await load(); })} /> : null}
              </li>
            ))}
          </ul>
          {r.owner_text ? <OwnerText text={r.owner_text} /> : null}
        </details>
      ))}
      {error ? <p class="admin-error" role="alert">{error}</p> : null}
    </section>
  );
}

function Receipt({id, store, what, busy, onDone}: {id: string; store: string; what: string; busy: boolean; onDone: (removed: number) => Promise<void>}) {
  const [text, setText] = useState('');
  const input = `erase-${id}-${store}`;
  return (
    <form class="admin-actions is-tight" onSubmit={e => { e.preventDefault(); void onDone(Number(text)); }}>
      <label for={input}>{COPY.removed(what)}</label>
      <input id={input} type="number" min="0" step="1" required value={text} onInput={e => setText((e.currentTarget as HTMLInputElement).value)} />
      <button type="submit" class="admin-button is-small" disabled={busy || text === ''}>{COPY.confirmStore}</button>
    </form>
  );
}
