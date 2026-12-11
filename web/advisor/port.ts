// The shared response never contains a visitor's profile. The map already
// resolves the selected profile's own layer choices and defaults on arrival.
import './port.css';
import {HOW_KEY, isHow, profileFor, type How} from '../app/fishing-mode.ts';

function savedMode(): How | null {
  try {
    for (const key of [HOW_KEY, 'skippercast-profile-v1']) {
      const saved = localStorage.getItem(key);
      if (isHow(saved)) return saved;
    }
  } catch { /* Storage can be unavailable. Keep the general plan. */ }
  return null;
}

const mode = savedMode();
if (mode) {
  const map = document.querySelector<HTMLAnchorElement>('[data-port-map]');
  if (map) {
    const url = new URL(map.href);
    url.searchParams.set('profile', profileFor(mode));
    map.href = url.href;
  }
}
