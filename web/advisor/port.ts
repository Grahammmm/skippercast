// The response is shared. Reconcile the two device choices here, without
// including either one in a cache key or writing to storage.
import './port.css';
import {HOW_KEY, isHow, profileFor} from '../app/fishing-mode.ts';

const map = document.querySelector<HTMLAnchorElement>('[data-port-map]');
const href = map?.getAttribute('href');
const choice = document.querySelector<HTMLLabelElement>('[data-trip-choice]');
const select = choice?.querySelector('select');
const PROFILE_KEY = 'skippercast-profile-v1';

function planFor(value: string | null, useMapPreference: boolean) {
  const mode = isHow(value) ? value : 'all';
  if (select) select.value = mode;
  for (const item of document.querySelectorAll<HTMLElement>('[data-trip-for]')) {
    item.hidden = !item.dataset.tripFor?.split(' ').includes(mode);
  }
  if (!map || !href) return;
  // Explicit profiles also update the preference when the map opens.
  // Only supply one for an explicit choice or a first map visit.
  map.setAttribute('href', href);
  if (useMapPreference || mode === 'all') return;
  const url = new URL(map.href);
  url.searchParams.set('profile', profileFor(mode));
  map.href = url.href;
}

function restorePlan() {
  try {
    const how = localStorage.getItem(HOW_KEY), profile = localStorage.getItem(PROFILE_KEY);
    // A pier is more specific than its shore profile. A newer choice of
    // boat, kayak or spear on the map supersedes an old onboarding choice.
    const compatible = profile === 'shore' && how === 'pier';
    planFor(profile === null || compatible ? how : profile, profile !== null);
  } catch { planFor(null, true); }
}

restorePlan();
if (choice && select) {
  choice.hidden = false;
  select.addEventListener('change', () => planFor(select.value, false));
}
window.addEventListener('pageshow', event => { if (event.persisted) restorePlan(); });
window.addEventListener('storage', event => {
  if (!event.key || event.key === PROFILE_KEY || event.key === HOW_KEY) restorePlan();
});
