// The shared response never contains a visitor's profile. The map already
// resolves the selected profile's own layer choices and defaults on arrival.
import './port.css';
import {HOW_KEY, isHow, profileFor} from '../app/fishing-mode.ts';

const map = document.querySelector<HTMLAnchorElement>('[data-port-map]');
if (map) {
  const href = map.getAttribute('href')!;
  function syncLink(link: HTMLAnchorElement) {
    // A profile in the URL also writes the map's preference. If there is
    // one already (including spear), let the map load it and its layers.
    link.setAttribute('href', href);
    try {
      if (localStorage.getItem('skippercast-profile-v1') !== null) return;
      const how = localStorage.getItem(HOW_KEY);
      if (!isHow(how)) return;
      const url = new URL(link.href);
      url.searchParams.set('profile', profileFor(how));
      link.href = url.href;
    } catch { /* Keep the plain link if storage is unavailable. */ }
  }
  syncLink(map);
  window.addEventListener('pageshow', () => syncLink(map));
  window.addEventListener('storage', () => syncLink(map));
}
