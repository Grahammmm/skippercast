// Deterministic hooks for the area rules line (tests/test_fish_brain_area_rules_day.mjs): useState and useEffect over
// numbered slots, effects queued until the test runs them. A setter that changes its value marks the line dirty, as Preact
// schedules a redraw; the test redraws only then, so nothing it does can stand in for a redraw the line did not ask for.
// Installed Preact SSR renders; this is not a DOM or a browser.
export const runtime = {slots: [], cursor: 0, effects: [], dirty: false};
export function reset() { Object.assign(runtime, {slots: [], cursor: 0, effects: [], dirty: false}); }
export function useState(initial) {
  const at = runtime.cursor++;
  if (!(at in runtime.slots)) runtime.slots[at] = typeof initial === 'function' ? initial() : initial;
  return [runtime.slots[at], next => {
    const value = typeof next === 'function' ? next(runtime.slots[at]) : next;
    if (!Object.is(value, runtime.slots[at])) runtime.dirty = true;
    runtime.slots[at] = value;
  }];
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
