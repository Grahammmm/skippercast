// The Safety page (#safety; K-20): the safety stop, what was seen, the staged tests, the restart with its cause, and the day we stop judging limits for
// good. GET /api/admin/safety and POST /api/admin/safety/{tests,restart,end} (server/trip-safety.ts), which decides everything shown here.
import {useEffect, useState} from 'preact/hooks';
import {ADMIN_COPY} from '../advisor/copy.ts';
import {ApiError, getSafety, postSafety, when} from './api.ts';
import type {SafetyReport} from './api.ts';

export const SAFETY_COPY = {
  view: 'Safety', heading: 'Safety stop', running: 'No stop', stopped: 'Stopped', ended: 'Limits are no longer judged',
  about: 'When a message to a member was wrong or never came, nobody is told "within" or "close" and nothing is sold until you start again. Warnings still go out.',
  aboutEnd: 'Nobody is told "within" or "close" any more, and nothing is sold. Official warnings still go out. This can\'t be started again here.',
  trip: 'Trip', none: 'Nothing has failed.',
  tests: 'Staged tests', testsAbout: 'Run each one on a real phone after the stop, then write down when its message arrived. One you leave empty counts as not arrived.', save: 'Keep this run',
  lastRun: (at: string, passed: boolean): string => `Last run kept ${at}: ${passed ? 'all arrived' : 'not all arrived'}.`, noRun: 'No run has been kept yet.',
  restart: 'Start again', cause: 'What was the cause, and what fixed it?', notYet: 'You can start again once every staged test has arrived after the stop.',
  failures: 'What the checks found', state: {failed: 'Failed', cannot: 'Could not be made'} as Record<string, string>, unread: (what: string): string => `What could not be checked: ${what}.`,
  history: 'Earlier stops', restarted: 'Started again', never: 'It was never started again.',
  end: 'Stop judging limits for good', endAbout: 'Members are told the same day that we no longer check limits. Official warnings still go out. There is no way back here.', reason: 'Reason', confirm: 'Type END to confirm',
} as const;

const shown = (at: number): string => when(new Date(at).toISOString());

export function SafetyView() {
  const [report, setReport] = useState<SafetyReport | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [arrived, setArrived] = useState<Record<string, string>>({}), [cause, setCause] = useState(''), [reason, setReason] = useState(''), [confirm, setConfirm] = useState('');
  async function run(ask: () => Promise<SafetyReport>): Promise<void> {
    setBusy(true); setError('');
    try { setReport(await ask()); } catch (e) { setError(e instanceof ApiError && e.status === 409 ? e.message : ADMIN_COPY.loadFailed); } finally { setBusy(false); }
  }
  useEffect(() => { void run(getSafety); }, []);
  // The time is this computer's own; it is sent as an instant.
  const times = (): Record<string, string> => Object.fromEntries(Object.entries(arrived).filter(([, v]) => v).map(([k, v]) => [k, new Date(v).toISOString()]));
  const stop = report?.stop, earlier = report?.stops.filter(s => s.id !== stop?.id) ?? [];
  return (
    <section class="admin-view" aria-labelledby="safety-heading">
      <h1 id="safety-heading" tabIndex={-1}>{SAFETY_COPY.heading}</h1>
      <p class="admin-hint">{stop?.kind === 'ended' ? SAFETY_COPY.aboutEnd : SAFETY_COPY.about}</p>
      {error ? <p class="admin-error" role="alert">{error}</p> : null}
      {!report ? error ? null : <p>{ADMIN_COPY.loading}</p> : (
        <div class="admin-funnel">
          <section>
          <p role="status"><strong class={stop ? 'is-rough' : 'is-go'}>{!stop ? SAFETY_COPY.running : stop.kind === 'ended' ? SAFETY_COPY.ended : SAFETY_COPY.stopped}</strong>{stop ? `, ${shown(stop.at)}. ${stop.seen}` : ''}</p>
          <div class="admin-actions"><button type="button" class="admin-button" disabled={busy} onClick={() => void run(getSafety)}>{ADMIN_COPY.refresh}</button></div>
          </section>
          {stop?.kind === 'stopped' ? (
            <>
              <section>
              <h2>{SAFETY_COPY.tests}</h2>
              <p class="admin-hint">{SAFETY_COPY.testsAbout}</p>
              <p>{report.test ? SAFETY_COPY.lastRun(shown(report.test.at), report.test.passed) : SAFETY_COPY.noRun}</p>
              <form class="admin-editor" onSubmit={e => { e.preventDefault(); void run(() => postSafety('tests', {arrived: times()})); }}>
                {Object.entries(report.staged).map(([id, name]) => <label key={id} for={`safety-${id}`}>{name}<input id={`safety-${id}`} type="datetime-local" value={arrived[id] ?? ''} onInput={e => setArrived({...arrived, [id]: e.currentTarget.value})} /></label>)}
                <div class="admin-actions"><button type="submit" class="admin-button" disabled={busy}>{SAFETY_COPY.save}</button></div>
              </form>
              </section>
              <section>
              <h2>{SAFETY_COPY.restart}</h2>
              {report.may_restart ? (
                <form class="admin-editor" onSubmit={e => { e.preventDefault(); void run(() => postSafety('restart', {id: stop.id, cause})); }}>
                  <label for="safety-cause">{SAFETY_COPY.cause}<textarea id="safety-cause" rows={3} required minLength={10} maxLength={1000} value={cause} onInput={e => setCause(e.currentTarget.value)} /></label>
                  <div class="admin-actions"><button type="submit" class="admin-button is-primary" disabled={busy}>{SAFETY_COPY.restart}</button></div>
                </form>
              ) : <p class="admin-hint">{SAFETY_COPY.notYet}</p>}
              </section>
            </>
          ) : null}
          <section>
          <h2 id="safety-found">{SAFETY_COPY.failures}</h2>
          {!report.checks.length ? <p>{SAFETY_COPY.none}</p> : <ul aria-labelledby="safety-found">{report.checks.map(c => (
            <li key={c.trip_id + c.which + c.at}><strong>{SAFETY_COPY.state[c.state]}</strong>, {shown(c.at)}. {c.state === 'cannot' ? SAFETY_COPY.unread(c.seen) : c.seen} {SAFETY_COPY.trip}: <code>{c.trip_id}</code></li>
          ))}</ul>}
          </section>
          {earlier.length ? <section><h2>{SAFETY_COPY.history}</h2><ul>{earlier.map(s => <li key={s.id}>{shown(s.at)}. {s.seen} {s.restarted_at === null ? SAFETY_COPY.never : `${SAFETY_COPY.restarted} ${shown(s.restarted_at)}: ${s.cause}`}</li>)}</ul></section> : null}
          {stop?.kind === 'ended' ? null : (
            <section>
            <details class="admin-new-rule">
              <summary>{SAFETY_COPY.end}</summary>
              <p class="admin-hint">{SAFETY_COPY.endAbout}</p>
              <form class="admin-editor" onSubmit={e => { e.preventDefault(); void run(() => postSafety('end', {reason, confirm})); }}>
                <label for="safety-reason">{SAFETY_COPY.reason}<textarea id="safety-reason" rows={3} required minLength={10} maxLength={1000} value={reason} onInput={e => setReason(e.currentTarget.value)} /></label>
                <label for="safety-confirm">{SAFETY_COPY.confirm}<input id="safety-confirm" type="text" required autocomplete="off" value={confirm} onInput={e => setConfirm(e.currentTarget.value)} /></label>
                <div class="admin-actions"><button type="submit" class="admin-button is-danger" disabled={busy}>{SAFETY_COPY.end}</button></div>
              </form>
            </details>
            </section>
          )}
        </div>
      )}
    </section>
  );
}
