import test from 'node:test';
import assert from 'node:assert/strict';
import {main} from '../dist/widget-page.js';

function picker(t) {
  const elements = new Map();
  let selectionCount = 0, active;
  function field(name) {
    if (!elements.has(name)) {
      const listeners = new Map();
      elements.set(name, {
        style: {},
        addEventListener: (event, fn) => listeners.set(event, fn),
        emit: event => listeners.get(event)(),
        focus: () => { active = name; },
        select: () => { selectionCount++; },
      });
    }
    return elements.get(name);
  }
  const writes = [];
  Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {
    writeText(value) {
      const pending = Promise.withResolvers();
      writes.push({...pending, value});
      return pending.promise;
    },
  }});
  t.after(() => { delete navigator.clipboard; });
  function place(value, name) {
    Object.assign(field('place'), {value, selectedOptions: [{textContent: name, dataset: {region: value}}]});
  }
  function load() {
    field('preview').contentDocument = {querySelector: () => ({href: `https://skippercast.com/ports/${field('place').value}`})};
    field('preview').emit('load');
  }
  place('morro-bay', 'Morro Bay');
  field('size').value = 'compact';
  field('theme').value = 'auto';
  main({getElementById: id => field(id.slice('widget-'.length))});
  load();
  return {
    field, place, change(name) { field(name).focus(); field('form').emit('change'); load(); },
    copy() {
      assert.equal(field('copy').disabled, false);
      const done = field('copy').emit('click');
      return {...writes.at(-1), done};
    },
    get code() { return field('code').value; },
    get status() { return field('status').textContent; },
    get focus() { return active; },
    get selections() { return selectionCount; },
  };
}

for (const name of ['place', 'size', 'theme']) {
  for (const outcome of ['resolve', 'reject']) {
    test(`late copy ${outcome} cannot affect a changed ${name}`, async t => {
      const p = picker(t), old = p.copy();
      if (name === 'place') p.place('monterey', 'Monterey');
      else p.field(name).value = name === 'size' ? 'wide' : 'light';
      p.change(name);
      assert.match(old.value, /widget\/morro-bay\?size=compact&amp;theme=auto/);
      assert.notEqual(p.code, old.value);
      old[outcome]();
      await old.done;
      assert.equal(p.status, '');
      assert.equal(p.focus, name);
      assert.equal(p.selections, 0);
    });
  }
}

test('returning to the original harbor does not revive its old copy', async t => {
  const p = picker(t), old = p.copy();
  p.place('monterey', 'Monterey');
  p.change('place');
  p.place('morro-bay', 'Morro Bay');
  p.change('place');
  assert.equal(p.code, old.value);
  old.resolve();
  await old.done;
  assert.equal(p.status, '');
});

for (const outcome of ['resolve', 'reject']) {
  test(`older ${outcome} cannot overwrite the newer copy result for the same code`, async t => {
    const p = picker(t), old = p.copy(), newer = p.copy();
    const success = outcome === 'reject';
    assert.equal(old.value, newer.value);
    if (success) newer.resolve();
    else newer.reject();
    await newer.done;
    const status = success ? /^Copied\./ : /^Copy the selected code\.$/;
    assert.match(p.status, status);
    assert.equal(p.selections, success ? 0 : 1);
    p.field('theme').focus();
    old[outcome]();
    await old.done;
    assert.match(p.status, status);
    assert.equal(p.selections, success ? 0 : 1);
    assert.equal(p.focus, 'theme');
  });
}

test('current Monterey copy confirms or focuses and selects its own code on failure', async t => {
  const p = picker(t);
  p.place('monterey', 'Monterey');
  p.change('place');
  const success = p.copy();
  assert.equal(success.value, p.code);
  assert.match(success.value, /widget\/monterey\?/);
  success.resolve();
  await success.done;
  assert.match(p.status, /^Copied\./);
  assert.equal(p.focus, 'place');
  assert.equal(p.selections, 0);
  const failure = p.copy();
  failure.reject();
  await failure.done;
  assert.equal(p.status, 'Copy the selected code.');
  assert.equal(p.focus, 'code');
  assert.equal(p.selections, 1);
});
