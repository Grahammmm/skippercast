// The response is shared. Reconcile the two device choices here, without
// including either one in a cache key or changing the saved fishing style.
import './port.css';
import {HOW_KEY, isHow, profileFor} from '../app/fishing-mode.ts';
import {storedCruise} from '../cruise.ts';
import {CRUISE_KEY, areaRun} from './port-run.ts';

// K-18: the visitor count loads only where the server has marked the page, which takes its setting.
if (document.querySelector('meta[name="skippercast-visit"]')) void import('../visit.ts').then(m => m.arrive('port'), () => {});

const map = document.querySelector<HTMLAnchorElement>('[data-port-map]');
const href = map?.getAttribute('href');
const choice = document.querySelector<HTMLLabelElement>('[data-trip-choice]');
const select = choice?.querySelector('select');
const PROFILE_KEY = 'skippercast-profile-v1';
const chart = document.querySelector<HTMLElement>('[data-chart]');
const scrub = chart?.querySelector('input');
const run = document.querySelector<HTMLElement>('[data-port-run]');
const needSpeed = run?.textContent ?? '';
const runIdea = document.querySelector<HTMLElement>('[data-run-idea]');
const runSlow = document.querySelector<HTMLElement>('[data-run-slow]');

function showRun() {
  const line = run?.parentElement;
  if (!run?.isConnected || !line) return;
  run.textContent = needSpeed;
  if (runIdea && runSlow) { runIdea.hidden = false; runSlow.hidden = true; }
  if (line.hidden) return;
  let speed: number | null;
  try { speed = storedCruise(localStorage.getItem(CRUISE_KEY)); }
  catch { run.textContent = run.dataset.blocked!; return; }
  if (speed === null) return;
  const [near, far] = run.dataset.portRun!.split(',').map(Number);
  const estimate = areaRun(near!, far!, speed, Number(run.dataset.block));
  if (!estimate) return;
  const {from, to} = estimate;
  const time = from === to ? String(from) : from + '–' + to;
  const knots = new Intl.NumberFormat(document.documentElement.lang).format(speed);
  run.textContent = run.dataset.minutes!.replace('{time}', time).replace('{speed}', knots);
  if (estimate.tooLong) {
    run.textContent += ' ' + run.dataset.long;
    if (runIdea && runSlow) { runIdea.hidden = true; runSlow.hidden = false; }
  }
}

function showHour() {
  if (!chart || !scrub) return;
  const i = scrub.valueAsNumber, clock = chart.dataset.hours!.split('|');
  const label = clock[i]!;
  const put = (field: string, series: string) => {
    const output = chart.querySelector<HTMLElement>(field);
    if (!output) return;
    const raw = chart.querySelector<HTMLElement>(series)?.dataset.points?.split(',')[i];
    output.textContent = raw ? raw + '/10' : scrub.dataset.missing!;
  };
  put('[data-fish]', '[data-trip-for]:not([hidden]) [data-points]');
  put('[data-comfort]', '.adv-comfort-line [data-points]');
  chart.querySelector('[data-hour]')!.textContent = label;
  const tick = chart.querySelector('.adv-cursor line')!;
  const x = String(264 * i / (clock.length - 1));
  tick.setAttribute('x1', x);
  tick.setAttribute('x2', x);
  const readings = [...chart.querySelectorAll('.adv-legend span')].map(n => n.textContent);
  scrub.setAttribute('aria-valuetext', [label, ...readings].join(', '));
}
if (scrub) {
  scrub.hidden = false;
  chart?.querySelector('[data-scrub-help]')?.removeAttribute('hidden');
  scrub.addEventListener('input', showHour);
}

function planFor(value: string | null, useMapPreference: boolean) {
  const mode = isHow(value) ? value : 'all';
  if (select) select.value = mode;
  for (const item of document.querySelectorAll<HTMLElement>('[data-trip-for]')) {
    item.hidden = !item.dataset.tripFor?.split(' ').includes(mode);
  }
  showHour();
  showRun();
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
// The native target inside details works without script. Open it explicitly
// for browsers that only scroll to the currently visible summary.
document.querySelector('a[href="#score-basis"]')?.addEventListener('click', () => {
  const details = document.querySelector<HTMLDetailsElement>('.adv-evidence');
  if (details) details.open = true;
});
if (choice && select) {
  choice.hidden = false;
  select.addEventListener('change', () => planFor(select.value, false));
}
window.addEventListener('pageshow', event => { if (event.persisted) restorePlan(); });
window.addEventListener('storage', event => {
  if (!event.key || event.key === PROFILE_KEY || event.key === HOW_KEY) restorePlan();
  else if (event.key === CRUISE_KEY) showRun();
});

// A per-port opt-in on this device only. No polling or subscriptions.
const watch = document.querySelector<HTMLElement>('[data-port-watch]');
const result = document.querySelector<HTMLElement>('[data-watch-result]');
const expired = document.querySelector<HTMLElement>('[data-port-expired]');
const checkbox = watch?.querySelector('input'), status = watch?.querySelector<HTMLElement>('[role="status"]');
if (watch && checkbox && result && status) {
  const key = 'skippercast-port-watch-v1.' + watch.dataset.portWatch;
  const outlook = result.textContent, copy = watch.dataset;
  let enabled = false;
  let expiry: number | undefined;
  const show = (message = '') => {
    window.clearTimeout(expiry);
    checkbox.checked = enabled;
    result.hidden = !enabled;
    // Even without weather or a reminder, the tide and bite hint can expire.
    const display = (current: boolean) => {
      const text = current ? outlook : result.dataset.reload!;
      result.textContent = text;
      status.textContent = enabled ? `${message} ${text}` : message;
      if (current) return;
      if (expired?.hidden) {
        if (expired.dataset.portExpired === 'replace') {
          expired.closest('section')?.classList.add('adv-verdict-unknown');
          expired.previousElementSibling?.setAttribute('hidden', '');
        }
        expired.hidden = false;
      }
      // Missing forecasts have a link instead of a replacement notice.
      // Keep it, local cautions and the mode picker when the clock runs out.
      if (choice?.closest('.adv-trip')) document.querySelector('.adv-spots-head')?.append(choice);
      for (const item of document.querySelectorAll('[data-port-forecast]')) item.remove();
      // An old tab can cross midnight. Keep the fish links and review notices,
      // but don't describe the previous day's season as open or closed today.
      const rules = document.querySelector<HTMLElement>('[data-rule-recheck]');
      if (rules) for (const badge of rules.querySelectorAll('.adv-state-open, .adv-state-closed')) {
        badge.textContent = rules.dataset.ruleRecheck!;
        badge.className = 'adv-state adv-state-unknown';
      }
    };
    const left = Number(result.dataset.until) - Date.now();
    display(left > 0);
    if (left > 0) expiry = window.setTimeout(() => display(false), left);
  };
  const sync = () => {
    try {
      enabled = localStorage.getItem(key) === '1';
      show(enabled ? copy.on : '');
    } catch { show(copy.error); }
  };
  checkbox.addEventListener('change', () => {
    try {
      if (checkbox.checked) localStorage.setItem(key, '1');
      else localStorage.removeItem(key);
      enabled = checkbox.checked;
      show(enabled ? copy.on : copy.off);
    } catch { show(copy.error); }
  });
  sync();
  watch.hidden = false;
  window.addEventListener('pageshow', sync);
  window.addEventListener('storage', event => { if (!event.key || event.key === key) sync(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
}
