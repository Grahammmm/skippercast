// The Sales page (#sales; K-06): whether we may sell now, the message about it, the tap that starts sales, and the last two weeks of the daily
// truth check. GET /api/admin/sales and POST /api/admin/sales/start (server/truth-check.ts). It shows in the admin whichever feature opened it.
import {useEffect, useState} from 'preact/hooks';
import {ADMIN_COPY} from '../advisor/copy.ts';
import {ApiError, getSales, startSales, when} from './api.ts';
import type {SalesReport} from './api.ts';
import {duration} from './fleet-coverage-copy.ts';

export const SALES_COPY = {
  view: 'Sales', heading: 'Sales', open: 'Sales are on', stopped: 'Sales are stopped',
  start: 'Start sales', startNote: (day: string): string => `This accepts the check of ${day}. The next red or missing morning stops sales again.`,
  noStart: 'A tap can start sales again after a green morning.',
  about: 'Every morning at 5 we ask the trip check about a fixed set of made-up trips. Under 95% answered, a species without any answer, or no result by 5:30 stops sales.',
  message: 'The last message', days: 'The last two weeks', none: 'The check has not run yet.',
  day: 'Morning', result: 'Result', answered: 'Answered', at: 'Finished', tapped: 'Your tap', green: 'Green', red: 'Red', missing: 'No result',
  why: (day: string): string => `Without an answer on ${day}`, ages: 'How long ago, at that check',
  age: {feed: 'Forecast built', rules: 'State pages checked', queue: 'Saved trips queued for a check', waiting: 'Oldest message still waiting', receipt: 'Last message accepted'} as Record<string, string>, nothing: 'none',
} as const;

/** "Dec 22" for a Pacific day. */
const short = (day: string): string => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', {month: 'short', day: 'numeric', timeZone: 'UTC'});

export function SalesView() {
  const [report, setReport] = useState<SalesReport | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  async function run(ask: () => Promise<SalesReport>): Promise<void> {
    setBusy(true); setError('');
    try { setReport(await ask()); } catch (e) { setError(e instanceof ApiError && e.status === 409 ? e.message : ADMIN_COPY.loadFailed); } finally { setBusy(false); }
  }
  useEffect(() => { void run(getSales); }, []);
  const last = report?.days[0], day = report?.start;
  return (
    <section class="admin-view" aria-labelledby="sales-heading">
      <h1 id="sales-heading" tabIndex={-1}>{SALES_COPY.heading}</h1>
      <p class="admin-hint">{SALES_COPY.about}</p>
      {error ? <p class="admin-error" role="alert">{error}</p> : null}
      {!report ? error ? null : <p>{ADMIN_COPY.loading}</p> : (
        <>
          <p role="status"><strong class={report.open ? 'is-go' : 'is-rough'}>{report.open ? SALES_COPY.open : SALES_COPY.stopped}</strong>{report.why ? `. ${report.why}` : ''}</p>
          {report.open ? null : <p class="admin-hint">{day ? SALES_COPY.startNote(short(day)) : SALES_COPY.noStart}</p>}
          <div class="admin-actions">
            {day ? <button type="button" class="admin-button is-primary" disabled={busy} onClick={() => void run(() => startSales(day))}>{SALES_COPY.start}</button> : null}
            <button type="button" class="admin-button" disabled={busy} onClick={() => void run(getSales)}>{ADMIN_COPY.refresh}</button>
          </div>
          {last?.message ? <><h2>{SALES_COPY.message}</h2>{last.message.split('\n').map(line => <p key={line}>{line}</p>)}</> : null}
          <h2 id="sales-days">{SALES_COPY.days}</h2>
          {!last ? <p>{SALES_COPY.none}</p> : (
            <div class="admin-scroll" role="region" aria-labelledby="sales-days" tabIndex={0}>
              <table class="admin-counts">
                <thead><tr>{[SALES_COPY.day, SALES_COPY.result, SALES_COPY.answered, SALES_COPY.at, SALES_COPY.tapped].map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
                <tbody>{report.days.map(d => (
                  <tr key={d.day}><th scope="row">{short(d.day)}</th><td class={d.green ? 'is-go' : 'is-rough'}>{d.green === null ? SALES_COPY.missing : d.green ? SALES_COPY.green : SALES_COPY.red}</td>
                    <td>{d.share === null ? '—' : `${d.share}, ${d.answered} of ${d.total}`}</td><td>{when(d.finished_at) || '—'}</td><td>{when(d.opened_at) || '—'}</td></tr>
                ))}</tbody>
              </table>
            </div>
          )}
          {report.days.filter(d => d.summary.length).slice(0, 3).map(d => <section key={d.day}><h2>{SALES_COPY.why(short(d.day))}</h2><ul>{d.summary.map(line => <li key={line}>{line}</li>)}</ul></section>)}
          {last?.ages ? <><h2>{SALES_COPY.ages}</h2><dl class="admin-fields">{Object.entries(last.ages).flatMap(([k, v]) => [<dt key={k}>{SALES_COPY.age[k]}</dt>, <dd key={k + ':'}>{v === null ? SALES_COPY.nothing : duration(v * 60)}</dd>])}</dl></> : null}
        </>
      )}
    </section>
  );
}
