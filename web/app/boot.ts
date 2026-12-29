// SCB-12: this entry has no static app imports. Start the Chart's existing
// Vite-managed library graph while the shell graph is still downloading.
// A conservative hint only: the store remains authoritative for saved homes,
// legacy links and terrain fallbacks; main.tsx warms those after URL resolution.
export function opensChart(href: string, storedPresentation: () => string | null): boolean {
  const url = new URL(href);
  if (url.pathname !== '/map' || !/^[a-z][a-z0-9-]*$/.test(url.searchParams.get('region') ?? '') || url.searchParams.has('coast')) return false;
  let mode = url.searchParams.get('presentation');
  if (mode !== 'chart' && mode !== '2d' && mode !== '3d') {
    try { mode = storedPresentation(); } catch { /* Storage can be denied. The store also defaults to Chart. */ }
  }
  return mode !== '2d' && mode !== '3d';
}

export function boot(href: string, storedPresentation: () => string | null, loadChart: () => Promise<unknown>, loadApp: () => Promise<unknown>,
  page?: {location: Pick<Location, 'href' | 'replace'>; status: Pick<HTMLElement, 'textContent'> | null}): void {
  const status = page?.status;
  // Leave the static links in place until the shell takes over. A slow import
  // should not tell a visitor who is running JavaScript that they need it.
  if (status) status.textContent = 'Opening the map. This may take a moment.';
  // Never await the hint: a failed library must not prevent the shell loading.
  // createChart owns the normal user-visible failure and retry panel.
  if (opensChart(href, storedPresentation)) void loadChart().catch(() => {});
  async function start() {
    // The public return link only needs the existing home resolver. Do not
    // download the whole app just to send a visitor to the map picker.
    if (page && href === new URL('/map#return-map', href).href) {
      const {savedHomeURL} = await import('../ports.ts');
      const next = await savedHomeURL(href);
      if (page.location.href === href) return page.location.replace(next);
    }
    return loadApp();
  }
  void start().catch(error => {
    if (!status) throw error;
    status.textContent = 'The map could not open. Check your connection and reload, or use the links below.';
  });
}

if (typeof location !== 'undefined') boot(location.href, () => localStorage.getItem('skippercast-presentation-v1'),
  () => import('../map/maplibre.js'), () => import('./main.tsx'), {location, status: document.getElementById('map-start')});
