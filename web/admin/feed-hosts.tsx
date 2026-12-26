// The forecast computers (server/routes/feed-hosts.ts): which one builds, when each was last heard from, how old the live forecast is, and one
// action, to let the other one build.
import {useEffect, useState} from 'preact/hooks';
import {ApiError, getFeedHosts, moveFeedLease, when} from './api.ts';
import type {FeedHosts} from './api.ts';

export const FEED_HOSTS_LABEL = 'Forecast computers';
const COPY = {
  intro: 'Two computers can build the forecasts, one at a time. If it fails, the other one takes over by itself within the hour.',
  loading: 'Loading…', failed: 'Could not load this view. Reload to try again.', refresh: 'Refresh',
  feed: 'Live forecast', age: (minutes: number | null) => minutes === null ? 'Can’t be read' : minutes === 1 ? '1 minute old' : `${minutes} minutes old`,
  builds: 'Builds now', since: (name: string, time: string) => `${name}, since ${time}`, nobody: 'None yet. The first one that reports starts.', waits: 'The change is not finished. No new forecast can go live until it is.',
  heard: 'Last heard from', never: 'Never', silent: (time: string) => `${time}. It has been silent for more than 10 minutes.`,
  doing: 'Doing', building: 'Building a forecast', idle: 'Waiting', move: (name: string) => `Let ${name} build`,
  moved: (name: string) => `Done. ${name} starts a new forecast within 5 minutes.`,
};
const time = (at: number): string => when(new Date(at).toISOString());

export function FeedHostsView() {
  const [data, setData] = useState<FeedHosts | null>(null), [busy, setBusy] = useState(false), [notice, setNotice] = useState(''), [error, setError] = useState('');
  async function load(work: () => Promise<FeedHosts>, done = ''): Promise<void> {
    setBusy(true); setNotice(''); setError('');
    try { setData(await work()); setNotice(done); } catch (e) { setError(e instanceof ApiError && e.status === 409 ? e.message : COPY.failed); } finally { setBusy(false); }
  }
  useEffect(() => { void load(getFeedHosts); }, []);
  const lease = data?.lease;
  return (
    <section class="admin-view" aria-labelledby="feed-hosts-heading">
      <h1 id="feed-hosts-heading" tabIndex={-1}>{FEED_HOSTS_LABEL}</h1>
      <p class="admin-meta">{COPY.intro} <button type="button" class="admin-button" disabled={busy} onClick={() => void load(getFeedHosts)}>{COPY.refresh}</button></p>
      {notice ? <p class="admin-notice" role="status">{notice}</p> : null}
      {error ? <p class="admin-error" role="alert">{error}</p> : null}
      {!data ? (error ? null : <p>{COPY.loading}</p>) : (
        <div class="admin-health">
          <section>
            <dl class="admin-fields">
              <dt>{COPY.feed}</dt><dd class={data.feed_age_minutes === null || data.feed_age_minutes > 90 ? 'is-rough' : 'is-go'}>{COPY.age(data.feed_age_minutes)}</dd>
              <dt>{COPY.builds}</dt><dd>{lease ? COPY.since(lease.holder, time(lease.since)) : COPY.nobody}</dd>
            </dl>
            {lease && !lease.ready ? <p class="admin-error">{COPY.waits}</p> : null}
          </section>
          {data.hosts.map(({host, reported_at, building}) => {
            const silent = reported_at === null || data.now - reported_at > 600000;
            return (
              <section key={host} aria-labelledby={`host-${host}`}>
                <h2 id={`host-${host}`}>{host}</h2>
                <dl class="admin-fields">
                  <dt>{COPY.heard}</dt><dd class={silent ? 'is-rough' : 'is-go'}>{reported_at === null ? COPY.never : silent ? COPY.silent(time(reported_at)) : time(reported_at)}</dd>
                  {silent ? null : <><dt>{COPY.doing}</dt><dd>{building ? COPY.building : COPY.idle}</dd></>}
                </dl>
                {lease && lease.holder !== host && !silent ? (
                  <div class="admin-actions"><button type="button" class="admin-button" disabled={busy} onClick={() => void load(() => moveFeedLease(host, lease.number), COPY.moved(host))}>{COPY.move(host)}</button></div>
                ) : null}
              </section>
            );
          })}
        </div>
      )}
    </section>
  );
}
