// The SkipperCast admin app (docs/plans/text-advisor/08-website.md § Admin;
// TA-W2), mounted by dist/admin.html, which the Worker serves to admins only.
// Hash-routed views: #queue and #health (TA-W2), #skippers and
// #contact/<id> (TA-W3, a contact opens by id only, from a review or a boat);
// #funnel (TA-W4); #rules and #rules?jurisdiction=<id> (TA-A4); #posts
// (TA-S1, the social drafts). The relay-down banner shows on every view: health is fetched on load
// and every minute. Every string is in web/advisor/copy.ts (ADMIN_COPY).
//
// The charter fleet's views (charter-fleet design § 13) dispatch through FLEET_PAGES,
// one line per route, and show only while the fleet API answers (FLEET_ENABLED); the
// advisor's views show only while its Health API answers (the admin opens with either
// feature on, CF-01). The incident holds (K-10) show whatever is on: with both
// off their own API says whether this is an admin. Fleet strings live in the fleet views' own copy modules.
import {render} from 'preact';
import type {JSX} from 'preact';
import {useEffect, useState} from 'preact/hooks';
import {ADMIN_COPY as COPY} from '../advisor/copy.ts';
import type {AdminView} from '../advisor/copy.ts';
import {ApiError, getFeedHosts, getFleetEnabled, getHealth, getHolds, when} from './api.ts';
import type {Health} from './api.ts';
import {Queue} from './queue.tsx';
import {HealthView} from './health.tsx';
import {Skippers} from './skippers.tsx';
import {ContactView} from './contact.tsx';
import {FunnelView} from './funnel.tsx';
import {RulesView} from './rules.tsx';
import {PostsView} from './posts.tsx';
import {HoldsView} from './holds.tsx';   // K-10
import {FLEET_COPY} from './fleet-copy.ts';
import {FleetReviewView} from './fleet-review.tsx';
import {FleetVessels, FleetVesselView} from './fleet-vessels.tsx';
import {FleetOperatorsView, FleetOperatorView, OPERATORS_LABEL} from './fleet-operators.tsx';   // CF-32
import {FleetRequestsView, REQUESTS_LABEL} from './fleet-requests.tsx';   // K-26
import {FLEET_COVERAGE_COPY} from './fleet-coverage-copy.ts';   // CF-35
import {FleetCoverageView} from './fleet-coverage.tsx';
import {FleetAisView} from './fleet-ais.tsx';
import {FleetLabelsView, FleetTripView, LABELS_LABEL} from './fleet-trip.tsx';   // CF-48
import {SafetyView, SAFETY_COPY} from './safety.tsx';   // K-20
import {SalesView, SALES_COPY} from './sales.tsx';   // K-06
import {FEED_HOSTS_LABEL, FeedHostsView} from './feed-hosts.tsx';
import {isSiteView, navOf, routeOf, shownRoute, visibleViews} from './route.ts';
import type {AdminFlags, FleetDetail, FleetView, Route, RouteView, SiteView} from './route.ts';

/** The fleet's routes: the nav (and title) label and the view; arg is the ?region= of a list view or a detail's id. */
const FLEET_PAGES: Record<FleetView | FleetDetail, {label: string; render: (arg: string) => JSX.Element}> = {
  'fleet-review': {label: FLEET_COPY.views['fleet-review'], render: region => <FleetReviewView region={region} />},   // CF-31
  'fleet-vessels': {label: FLEET_COPY.views['fleet-vessels'], render: region => <FleetVessels region={region} />},   // CF-31
  'fleet-vessel': {label: FLEET_COPY.views['fleet-vessels'], render: id => <FleetVesselView key={id} id={id} />},   // CF-31
  'fleet-operators': {label: OPERATORS_LABEL, render: region => <FleetOperatorsView region={region} />},   // CF-32
  'fleet-operator': {label: OPERATORS_LABEL, render: id => <FleetOperatorView key={id} id={id} />},   // CF-32
  'fleet-requests': {label: REQUESTS_LABEL, render: () => <FleetRequestsView />},   // K-26
  'fleet-coverage': {label: FLEET_COVERAGE_COPY.views['fleet-coverage'], render: region => <FleetCoverageView region={region} />},   // CF-35
  'fleet-ais': {label: FLEET_COVERAGE_COPY.views['fleet-ais'], render: region => <FleetAisView region={region} />},   // CF-35
  'fleet-labels': {label: LABELS_LABEL, render: region => <FleetLabelsView region={region} />},   // CF-48
  'fleet-trip': {label: LABELS_LABEL, render: id => <FleetTripView key={id} id={id} />},   // CF-48
};
const fleetPage = (view: RouteView) => (Object.hasOwn(FLEET_PAGES, view) ? FLEET_PAGES[view as FleetView | FleetDetail] : undefined);
const labelOf = (view: ReturnType<typeof navOf>): string =>
  view === 'feed-hosts' ? FEED_HOSTS_LABEL : view === 'sales' ? SALES_COPY.view :
    view === 'safety' ? SAFETY_COPY.view : fleetPage(view)?.label ?? COPY.views[view as AdminView];
const denied = (e: unknown): boolean => e instanceof ApiError && (e.status === 401 || e.status === 403);

export const HEALTH_EVERY_MS = 60000;
const PRIVATE_PAGES = '/api/admin/private/';   // server/routes/admin.ts
export function App() {
  const [route, setRoute] = useState<Route>(() => routeOf(location.hash));
  const [health, setHealth] = useState<Health | null>(null);
  const [healthFailed, setHealthFailed] = useState(false);
  const [advisor, setAdvisor] = useState<boolean | null>(null);   // null until the first Health answer
  const [fleet, setFleet] = useState<boolean | null>(null);       // null until the fleet API answers
  const [feed, setFeed] = useState<boolean | null>(null);         // null until the forecast hosts API answers
  const [holds, setHolds] = useState<boolean | null>(null);       // asked only when both are off; null until it answers
  const [signedOut, setSignedOut] = useState(false);
  const [privatePages, setPrivatePages] = useState(false);        // true when they answer

  async function refresh(): Promise<void> {
    try { setHealth(await getHealth()); setHealthFailed(false); setAdvisor(true); }
    catch (e) {
      setHealthFailed(true);
      if (denied(e)) setSignedOut(true);
      // A transient refresh failure can leave an already confirmed view up, but never opens one.
      setAdvisor(was => e instanceof ApiError && e.status === 404 ? false : was ?? false);
    }
  }
  useEffect(() => {
    const onHash = (): void => setRoute(routeOf(location.hash));
    addEventListener('hashchange', onHash);
    void refresh();
    getFleetEnabled().then(setFleet, e => {
      if (denied(e)) setSignedOut(true);
      setFleet(false);
    });
    fetch(PRIVATE_PAGES).then(r => setPrivatePages(r.ok), () => {});
    getFeedHosts().then(() => setFeed(true), () => setFeed(false));
    const timer = setInterval(() => void refresh(), HEALTH_EVERY_MS);
    return () => { removeEventListener('hashchange', onHash); clearInterval(timer); };
  }, []);

  const off = advisor === false && fleet === false;
  useEffect(() => {
    if (off && holds === null) getHolds().then(() => setHolds(true), e => { if (denied(e)) setSignedOut(true); setHolds(false); });
  }, [off]);

  const flags: AdminFlags = {advisor: advisor === true, fleet: fleet === true, holds: off && holds === true, feed: feed === true};
  // Wait for the requested feature, not the unrelated one. A disabled route can fall back
  // to a confirmed feature, but a pending route must not mount its data-fetching view.
  const requested = route.view === 'feed-hosts' ? feed : route.view === 'holds' ? advisor || fleet || (off ? holds : null) :
    isSiteView(route.view) ? advisor || fleet || (off ? false : null) : fleetPage(route.view) ? fleet : advisor;
  const noAccess = signedOut || off && holds === false && feed === false;
  const shown = signedOut || requested === null ? null : shownRoute(route, flags);
  const view = shown?.view ?? route.view, nav = navOf(view);
  useEffect(() => { document.title = `${view === 'contact' ? COPY.contactHeading : labelOf(nav)} · ${COPY.pageTitle}`; }, [view, nav]);
  const page = shown ? fleetPage(shown.view) : undefined;

  return (
    <>
      <header class="admin-top">
        <p class="admin-brand"><a href="/">⌁ {COPY.brand}</a></p>
        <nav aria-label={COPY.navLabel}>
          <ul>
            {(signedOut ? [] : visibleViews(flags)).map(v => <li key={v}><a href={`#${v}`} aria-current={v === nav ? 'page' : undefined}>{labelOf(v)}</a></li>)}
            {privatePages ? <li><a href={PRIVATE_PAGES}>{COPY.privatePages}</a></li> : null}
          </ul>
        </nav>
      </header>
      {!signedOut && advisor && health?.relay?.state === 'down' ? <p class="admin-banner" role="alert">{COPY.relayDown(when(health.relay.last_ok_at) || COPY.relayNever)}</p> : null}
      <main class="admin-main">
        {noAccess ? <p class="admin-error" role="alert">{COPY.signedOut}</p>
          : !shown ? <p>{COPY.loading}</p>
          : shown.view === 'feed-hosts' ? <FeedHostsView />
          : page ? page.render(shown.arg)
          : shown.view === 'safety' ? <SafetyView />
          : shown.view === 'sales' ? <SalesView />
          : shown.view === 'queue' ? <Queue />
          : shown.view === 'health' ? <HealthView health={health} failed={healthFailed} onRefresh={() => void refresh()} />
          : shown.view === 'skippers' ? <Skippers />
          : shown.view === 'contact' ? <ContactView id={shown.arg} />
          : shown.view === 'funnel' ? <FunnelView />
          : shown.view === 'holds' ? <HoldsView />
          : shown.view === 'rules' ? <RulesView jurisdiction={shown.arg} />
          : <PostsView />}
      </main>
    </>
  );
}

const host = typeof document === 'undefined' ? null : document.getElementById('admin-app');
if (host) { host.replaceChildren(); render(<App />, host); }
