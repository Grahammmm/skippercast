// AGE-2481 G pick 04 a: the /next Home "Text me when it's good" button (web/app/Next.tsx TextMe). Texting needs a provider
// and a consent decision G has not made, so the button ships switched off: it stays disabled, a forced tap opens no phone
// entry and changes nothing on the page, and nothing is sent or stored. Mounted on a small fake DOM, and every listener in
// it is fired, so turning the button on (or wiring a number sheet to it) fails here before it can reach the site.
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {rendererPlugins} from './helpers/esbuild-url.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const SOURCE = join(ROOT, 'web/app/Next.tsx');
let mod;
async function load() {
  if (mod) return mod;
  const out = join(await mkdtemp(join(tmpdir(), 'next-textme-')), 'next-textme.mjs');
  await build({
    stdin: {resolveDir: ROOT, loader: 'ts', contents: `
      export {TextMe} from './web/app/Next.tsx';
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
const shape = el => el.nodeType === 3 ? el.data : `<${el.localName} ${JSON.stringify(el.attrs)} ${el.disabled ?? ''}>${el.childNodes.map(shape).join('')}</${el.localName}>`;
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

/** Mount TextMe with fetch, beacons and both storages recording every use; restore them all afterwards. */
async function mounted(m, run) {
  const names = ['document', 'fetch', 'localStorage', 'sessionStorage', 'navigator'];
  const old = Object.fromEntries(names.map(n => [n, Object.getOwnPropertyDescriptor(globalThis, n)]));
  const calls = [];
  const storage = name => ({getItem: () => null, setItem: k => calls.push(`${name}.setItem ${k}`), removeItem: k => calls.push(`${name}.removeItem ${k}`), clear: () => calls.push(`${name}.clear`)});
  const root = new El('div');
  const set = (n, value) => Object.defineProperty(globalThis, n, {value, configurable: true, writable: true});
  set('document', {createElement: n => new El(n), createElementNS: (_, n) => new El(n), createTextNode: t => Object.assign(new El('text'), {nodeType: 3, data: String(t)})});
  set('fetch', async url => { calls.push(`fetch ${url}`); throw new Error('no network in this test'); });
  set('localStorage', storage('localStorage'));
  set('sessionStorage', storage('sessionStorage'));
  set('navigator', {sendBeacon: url => { calls.push(`sendBeacon ${url}`); return true; }});
  try {
    m.render(m.h(m.TextMe, {}), root);
    await tick();
    return await run({root, calls});
  } finally {
    m.render(null, root);
    for (const n of names) {
      if (old[n]) Object.defineProperty(globalThis, n, old[n]); else delete globalThis[n];
    }
  }
}

test('next_textme_off: the button is disabled, says why, and a forced tap opens nothing, sends nothing and stores nothing', async () => {
  const m = await load();
  await mounted(m, async ({root, calls}) => {
    const buttons = all(root, el => el.localName === 'button');
    assert.equal(buttons.length, 1, 'one button');
    const [button] = buttons;
    assert.equal(text(button), "Text me when it's good");
    assert.ok(button.disabled === true || 'disabled' in button.attrs, 'the button is disabled');
    const line = all(root, el => el.attrs.id === button.attrs['aria-describedby'])[0];
    assert.ok(line, 'the button is described by a line on the page');
    assert.match(text(line), /^Texts start soon\./, 'the line says texting is not on yet');

    // A disabled button gets no click in a browser; fire every listener anyway, as if the disabled flag were lost.
    const before = shape(root);
    for (const el of all(root, () => true)) {
      for (const [type, fn] of Object.entries(el.listeners)) fn.call(el, {type, currentTarget: el, target: el, preventDefault() {}, stopPropagation() {}});
    }
    await tick(10);
    assert.equal(shape(root), before, 'a tap changes nothing on the page');
    assert.deepEqual(all(root, el => ['input', 'textarea', 'select', 'form', 'dialog'].includes(el.localName)).map(el => el.localName), [],
      'no phone box, form or sheet');
    assert.deepEqual(calls, [], 'nothing fetched, beaconed or stored');
  });
});

test('next_textme_source: Home shows the switched-off TextMe, and nothing in the /next app asks for a phone number', async () => {
  const src = await readFile(SOURCE, 'utf8');
  assert.equal(src.split("Text me when it's good").length - 1, 1, 'the only "Text me" button is TextMe');
  assert.match(src, /<WindowCard [^>]*\/>\s*<TextMe \/>/, 'Home renders TextMe, with no props, under the Next good window');
  for (const phone of [/type=["']tel["']/, /inputMode=["']tel["']/i, /autocomplete=["'][^"']*tel/i, /\bsms:/, /\btel:/]) {
    assert.doesNotMatch(src, phone, `no phone entry or link in web/app/Next.tsx (${phone})`);
  }
});
