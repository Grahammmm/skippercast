// Starts the visitor count (K-18, visit.ts) on a page that the server has marked, which takes its setting. The mark is the same for everybody, because a
// port page is a public answer that a cache may share, so Do Not Track and Global Privacy Control are read here: under either the script isn't even loaded, and what was kept goes, on a page without the mark too.
// Erasable syntax only: Node tests import this file by type stripping.
import {optedOut} from './opted-out.ts';
import {VISIT_KEY, type VisitPage} from './visit-codes.ts';

export function startVisit(load: () => Promise<{arrive: (page: VisitPage) => unknown}> = () => import('./visit.ts')): void {
  if (optedOut(navigator, window as {doNotTrack?: string | null})) { try { localStorage.removeItem(VISIT_KEY); } catch { /* storage blocked */ } return; }
  const page = document.querySelector<HTMLMetaElement>('meta[name="skippercast-visit"]')?.content;
  if (page) void load().then(m => m.arrive(page as VisitPage)).catch(() => {});
}
