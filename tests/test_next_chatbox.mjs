// AGE-2481 G pick 03 B: the /next Home chat box (web/app/Next.tsx ChatBox). The three starter questions are buttons;
// a tap puts that question in the disabled box and presses only that button. When the spot or the style changes, a
// question that no longer belongs to them is cleared from the box. Mounted on a small fake DOM and clicked through
// the real listeners, so the wiring is covered, not only the wording (next_prompts in tests/test_next_preview.mjs).
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {rendererPlugins} from './helpers/esbuild-url.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
let mod;
async function load() {
  if (mod) return mod;
  const out = join(await mkdtemp(join(tmpdir(), 'next-chatbox-')), 'next-chatbox.mjs');
  await build({
    stdin: {resolveDir: ROOT, loader: 'ts', contents: `
      export {ChatBox} from './web/app/Next.tsx';
      export {suggestedPrompts} from './web/app/next-home.ts';
      export {h, render} from 'preact';`},
    bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact',
    plugins: rendererPlugins,
  });
  mod = await import(pathToFileURL(out).href);
  return mod;
}

class El {
  constructor(name) { Object.assign(this, {nodeType: 1, nodeName: name.toUpperCase(), localName: name, childNodes: [], parentNode: null, style: {}, attrs: {}, listeners: {}}); }
  get firstChild() { return this.childNodes[0] ?? null; }
  get nextSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null; }
  remove() { this.parentNode?.removeChild(this); }
  removeChild(c) { this.childNodes.splice(this.childNodes.indexOf(c), 1); c.parentNode = null; return c; }
  insertBefore(c, ref) { c.parentNode?.removeChild(c); const i = ref ? this.childNodes.indexOf(ref) : -1; this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, c); c.parentNode = this; return c; }
  appendChild(c) { return this.insertBefore(c, null); }
  setAttribute(n, v) { this.attrs[n] = String(v); }
  removeAttribute(n) { delete this.attrs[n]; }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  removeEventListener(type) { delete this.listeners[type]; }
  focus() {}
}
const all = (el, keep) => el.nodeType !== 1 ? [] : [...(keep(el) ? [el] : []), ...el.childNodes.flatMap(c => all(c, keep))];
const text = el => el.nodeType === 3 ? el.data : el.childNodes.map(text).join('');
const cls = el => el.attrs.class ?? el.className ?? '';
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

/** Mount ChatBox on a fake DOM; `run` gets the current view, a click on a starter by its text, and a re-render with new props. */
async function mounted(m, props, run) {
  const oldDocument = globalThis.document;
  const root = new El('div');
  globalThis.document = {createElement: n => new El(n), createElementNS: (_, n) => new El(n), createTextNode: t => Object.assign(new El('text'), {nodeType: 3, data: String(t)})};
  const view = () => {
    const starters = all(root, el => el.localName === 'button' && cls(el).includes('next-chat__prompt'));
    const box = all(root, el => el.localName === 'textarea')[0];
    return {
      starters: starters.map(el => text(el)),
      pressed: starters.filter(el => el.attrs['aria-pressed'] === 'true').map(el => text(el)),
      box: box.value ?? box.attrs.value ?? '',
      disabled: box.disabled === true || 'disabled' in box.attrs,
    };
  };
  const tap = async question => {
    const button = all(root, el => el.localName === 'button' && text(el) === question)[0];
    assert.ok(button, `a starter button reads "${question}"`);
    const click = button.listeners.click;
    assert.equal(typeof click, 'function', 'the starter has a click listener');
    click.call(button, {type: 'click', currentTarget: button, target: button, preventDefault() {}});
    await tick();
  };
  const rerender = async next => { m.render(m.h(m.ChatBox, next), root); await tick(); };
  try {
    m.render(m.h(m.ChatBox, props), root);
    await tick();
    return await run({view, tap, rerender});
  } finally {
    m.render(null, root);
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
  }
}

test('next_chatbox_tap: a starter fills the disabled box and is the only pressed button; another tap moves both', async () => {
  const m = await load();
  const prompts = m.suggestedPrompts('shore', 'Morro Bay');
  await mounted(m, {how: 'shore', spot: 'Morro Bay'}, async ({view, tap}) => {
    let v = view();
    assert.deepEqual(v.starters, [...prompts], 'the three starters, in order');
    assert.deepEqual([v.box, v.pressed, v.disabled], ['', [], true], 'nothing asked yet; the box stays off');
    await tap(prompts[2]);
    v = view();
    assert.deepEqual([v.box, v.pressed], [prompts[2], [prompts[2]]]);
    await tap(prompts[0]);
    v = view();
    assert.deepEqual([v.box, v.pressed, v.disabled], [prompts[0], [prompts[0]], true]);
  });
});

test('next_chatbox_spot_change: a question naming the old spot is cleared when the spot changes', async () => {
  const m = await load();
  const asked = m.suggestedPrompts('shore', 'Morro Bay')[2];
  assert.ok(asked.includes('Morro Bay'));
  await mounted(m, {how: 'shore', spot: 'Morro Bay'}, async ({view, tap, rerender}) => {
    await tap(asked);
    assert.equal(view().box, asked);
    await rerender({how: 'shore', spot: 'Port San Luis'});
    const v = view();
    assert.deepEqual(v.starters, [...m.suggestedPrompts('shore', 'Port San Luis')]);
    assert.deepEqual([v.box, v.pressed], ['', []], 'no Morro Bay question left in the box or pressed');
  });
});

test('next_chatbox_style_change: any change of style drops the question, even one the new style shares; going back does not revive it', async () => {
  const m = await load();
  const shore = m.suggestedPrompts('shore', 'Morro Bay');
  const boat = m.suggestedPrompts('boat', 'Morro Bay');
  await mounted(m, {how: 'shore', spot: 'Morro Bay'}, async ({view, tap, rerender}) => {
    assert.ok(!boat.includes(shore[0]), 'the first shore starter is not a boat starter');
    await tap(shore[0]);
    await rerender({how: 'boat', spot: 'Morro Bay'});
    let v = view();
    assert.deepEqual(v.starters, [...boat]);
    assert.deepEqual([v.box, v.pressed], ['', []], 'the shore question is gone after switching to Boat');
    // The water question has the same words for every style; it is still dropped, so the box never holds a question
    // the user asked for a different style.
    assert.ok(m.suggestedPrompts('kayak', 'Morro Bay').includes(boat[2]));
    await tap(boat[2]);
    assert.equal(view().box, boat[2]);
    await rerender({how: 'kayak', spot: 'Morro Bay'});
    v = view();
    assert.deepEqual([v.box, v.pressed], ['', []], 'shared words, new style: dropped');
    // Going back to the style and spot it was asked for does not bring it back.
    await rerender({how: 'boat', spot: 'Morro Bay'});
    v = view();
    assert.deepEqual([v.box, v.pressed], ['', []], 'an old question never comes back');
  });
});
