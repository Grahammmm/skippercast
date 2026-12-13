// Deterministic hooks for the area rules line (tests/test_fish_brain_area_rules_day.mjs): useState and useEffect over
// numbered slots, effects queued until the test runs them. Installed Preact SSR renders; this is not a DOM or a browser.
export const runtime = {slots: [], cursor: 0, effects: []};
export function reset() { Object.assign(runtime, {slots: [], cursor: 0, effects: []}); }
export function useState(initial) {
  const at = runtime.cursor++;
  if (!(at in runtime.slots)) runtime.slots[at] = typeof initial === 'function' ? initial() : initial;
  return [runtime.slots[at], next => { runtime.slots[at] = typeof next === 'function' ? next(runtime.slots[at]) : next; }];
}
export function useEffect(callback, dependencies) {
  const at = runtime.cursor++, previous = runtime.slots[at];
  if (!previous || dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]))) {
    runtime.effects.push(() => {
      previous?.cleanup?.();
      runtime.slots[at] = {dependencies, cleanup: callback()};
    });
  }
}
export function cleanup() { for (const slot of runtime.slots) slot?.cleanup?.(); }
