// The admin's incident holds (K-10): what is held, by whom and why; set one on a trip or an account, lift one. While a hold stands no record of
// that trip or account is deleted (server/records.ts). The view never shows what is kept.
import {useEffect, useState} from 'preact/hooks';
import {ADMIN_COPY} from '../advisor/copy.ts';
import {ApiError, getHolds, liftHold, placeHold, when} from './api.ts';
import type {Hold} from './api.ts';

const COPY = ADMIN_COPY.holds;
const REASON = {required: true, maxLength: 500} as const;

export function HoldsView() {
  const [holds, setHolds] = useState<Hold[] | null>(null);
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState(''), [error, setError] = useState('');
  const load = (): Promise<void> => getHolds().then(r => setHolds(r.holds), () => setError(ADMIN_COPY.loadFailed));
  useEffect(() => { void load(); }, []);
  const act = async (run: () => Promise<unknown>, done: string, form: HTMLFormElement): Promise<void> => {
    setBusy(true); setNotice(''); setError('');
    try { await run(); form.reset(); setNotice(done); await load(); }
    catch (e) { setError(e instanceof ApiError ? e.status === 404 ? COPY.notFound : e.message : ADMIN_COPY.loadFailed); }
    finally { setBusy(false); }
  };
  const field = (form: HTMLFormElement, name: string): string => String(new FormData(form).get(name) ?? '').trim();
  return (
    <section class="admin-view" aria-labelledby="holds-heading">
      <h1 id="holds-heading" tabIndex={-1}>{ADMIN_COPY.views.holds}</h1>
      <p class="admin-muted">{COPY.intro}</p>
      <form class="admin-editor" onSubmit={e => {
        e.preventDefault(); const form = e.currentTarget;
        void act(() => placeHold({[field(form, 'kind')]: field(form, 'what'), reason: field(form, 'reason')}), COPY.set, form);
      }}>
        <label>{COPY.kind}<select name="kind"><option value="trip">{COPY.trip}</option><option value="account">{COPY.account}</option></select></label>
        <label>{COPY.what}<input name="what" required maxLength={300} autocomplete="off" /></label>
        <label>{COPY.reason}<input name="reason" {...REASON} autocomplete="off" aria-describedby="holds-reason" /></label>
        <p class="admin-muted" id="holds-reason">{COPY.reasonHelp}</p>
        <button type="submit" class="admin-button" disabled={busy}>{COPY.place}</button>
      </form>
      {notice ? <p class="admin-notice" role="status">{notice}</p> : null}
      {error ? <p class="admin-error" role="alert">{error}</p> : null}
      {!holds ? error ? null : <p>{ADMIN_COPY.loading}</p> : !holds.length ? <p>{COPY.none}</p> : holds.map(h => (
        <article key={h.id}>
          <h2>{h.trip_id ? COPY.onTrip(h.trip_id) : h.account_closed ? COPY.onClosed : COPY.onAccount(h.account ?? '')}</h2>
          <p>{COPY.setBy(h.reason, h.set_by, when(h.set_at))}</p>
          {h.lifted_at ? <p>{COPY.liftedBy(h.lift_reason ?? '', h.lifted_by ?? '', when(h.lifted_at))}</p> : (
            <form class="admin-editor" onSubmit={e => { e.preventDefault(); const form = e.currentTarget; void act(() => liftHold(h.id, field(form, 'reason')), COPY.lifted, form); }}>
              <label>{COPY.liftReason}<input name="reason" {...REASON} autocomplete="off" aria-describedby={`why-${h.id}`} /></label>
              <p class="admin-muted" id={`why-${h.id}`}>{COPY.reasonHelp}</p>
              <button type="submit" class="admin-button" disabled={busy}>{COPY.lift}</button>
            </form>
          )}
        </article>
      ))}
    </section>
  );
}
