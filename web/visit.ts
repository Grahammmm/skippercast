// The browser's part of the visitor count (K-18; the server's is server/visits.ts). It loads only on a page that the server has marked with
// <meta name="skippercast-visit" content="<page family>">, and the server marks none unless the count is switched on.
//
// The browser keeps one value and no number: the short code of the first link it came by, which is also the mark that it was counted. ` sent` stands behind it
// until the server has said that it counted, and ` way` once it was counted how he goes. Without that yes it is never said how he goes, so no way is counted
// without its visit. The order of the steps makes a browser count once at most: the server says that it would count, the mark is written, the count goes
// out. An answer that is lost after that costs a visit, or its way, and never adds one. Blocked storage, or no Web Locks (Safari before 15.4): not counted.
// Under Do Not Track or Global Privacy Control nothing is asked, sent or kept, and what was kept before goes. He may opt out at any moment, so it is
// looked at again after every wait: for the lock, and for each answer.
// Erasable syntax only: Node tests import this file by type stripping.
import {optedOut} from './opted-out.ts';
import {LINKS, VISIT_KEY, type Code, type Phone, type VisitPage, type Way} from './visit-codes.ts';

export const VISIT_PATH = '/api/visit';
const SEARCH = /(^|\.)(google|bing|duckduckgo|yahoo|ecosia)\.[a-z.]{2,6}$|^search\.brave\.com$/;

/** The code he came by; '' when this arrival isn't one we count: no link of ours, and no search that led past the home page. */
export function arrivedBy(page: VisitPage, href: string, referrer: string): Code | '' {
  const s = new URL(href).searchParams.get('s');
  if (s !== null) return (LINKS as readonly string[]).includes(s) ? s as Code : 'other';
  try { return page !== 'home' && SEARCH.test(new URL(referrer).hostname) ? 'search' : ''; } catch { return ''; }
}
export const phoneOf = (agent: string): Phone => /iPhone|iPod/.test(agent) ? 'iphone' : /Android/.test(agent) ? 'android' : 'other';

/** He asks not to be counted: then nothing stays here either. */
const refused = (): boolean => {
  if (!optedOut(navigator, window as {doNotTrack?: string | null})) return false;
  try { localStorage.removeItem(VISIT_KEY); } catch { /* storage blocked */ }
  return true;
};
/** Sends it at once, then writes down what became of it: `yes` once the server has counted it, `no` when it said that it didn't. No answer, or a failure of
 * the server, may have been counted: the value stays as it was written before the sending. */
async function say(what: object, yes: string, no: string | null): Promise<void> {
  let status = 0;
  try { status = (await fetch(VISIT_PATH, {method: 'POST', keepalive: true, body: JSON.stringify(what)})).status; } catch { /* no answer */ }
  if (refused() || !status || status > 499) return;
  // 410: the count has been switched off since, so nothing of it stays here.
  const now = status < 400 ? yes : status === 410 ? null : no;
  if (now === null) localStorage.removeItem(VISIT_KEY); else localStorage.setItem(VISIT_KEY, now);
}

/** The first arrival of this browser, once. */
export async function arrive(page: VisitPage): Promise<void> {
  try {
    if (refused() || !navigator.locks) return;
    const code = arrivedBy(page, location.href, document.referrer);
    if (!code) return;
    const count = async () => {
      if (refused() || localStorage.getItem(VISIT_KEY) !== null || (await (await fetch(VISIT_PATH)).json()).count !== true || refused() || localStorage.getItem(VISIT_KEY) !== null) return;
      localStorage.setItem(VISIT_KEY, code + ' sent');
      await say({page, code, phone: phoneOf(navigator.userAgent)}, code, null);
    };
    // Two tabs opened at once: the second one waits, and finds the mark. Without a lock both could count.
    await navigator.locks.request(VISIT_KEY, count);
  } catch { /* storage blocked, no network: not counted */ }
}

/** A counted browser says how he goes, for the first time. The page may be left at once, so the request goes out in this same step. */
export function sayWay(mode: string): void {
  try {
    if (refused()) return;
    const kept = localStorage.getItem(VISIT_KEY);
    if (!kept || kept.includes(' ')) return;
    const way: Way = mode === 'boat' || mode === 'kayak' || mode === 'shore' ? mode : 'other';
    localStorage.setItem(VISIT_KEY, kept + ' way');
    say({code: kept, way}, kept + ' way', kept).catch(() => {});
  } catch { /* storage blocked */ }
}
