import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';

const lint = fileURLToPath(new URL('../scripts/relief/label_lint.py', import.meta.url));
const key = 'savedSpots.card.unnamed';
const en = 'web/strings.en.generated.json';
const es = 'web/strings.es.generated.json';
const finding = {file: es, key, lang: 'es', text: 'Shelf Survey', source_id: 'shelf-atlas'};

function fixture(t, source) {
  const root = mkdtempSync(join(tmpdir(), 'label-lint-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  function put(path, data) {
    const file = join(root, path);
    mkdirSync(dirname(file), {recursive: true});
    writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  }
  put('style/index.json', {layers: {}});
  put('catalog/sources.json', {sources: [{id: 'shelf-atlas', name: 'Shelf Survey'}]});
  put(en, {[key]: {en: 'Unnamed spot'}, credit: {en: 'Shelf Survey'}});
  put(es, {[key]: 'Shelf Survey', credit: 'Shelf Survey'});
  put('web/map/labels.ts', source);
  function run(...args) {
    const result = spawnSync('python3', ['-B', lint, '--root', root, ...args], {encoding: 'utf8'});
    if (result.error) throw result.error;
    return {status: result.status, stdout: result.stdout, stderr: result.stderr};
  }
  return {put, run};
}

const layer = expression => `const layer = {layout: {'text-field': ${expression}}};`;
for (const [name, expression, prefix = ''] of [
  ['a direct translation call', `t('${key}', lang)`],
  ['an interpolated template', "`${t('savedSpots.card.unnamed', lang)}`"],
  ['a nested interpolated template', "`${`${t('savedSpots.card.unnamed', lang)}`}`"],
  ['a typed local and its alias', 'alias', `const label: string = t('${key}', lang); const alias = label;`],
]) {
  test(`rejects a source name in ${name}`, t => {
    const {run} = fixture(t, prefix + layer(expression));
    const {status, stdout, stderr} = run('--strings', '--json');
    assert.equal(status, 1, stderr);
    assert.deepEqual(JSON.parse(stdout), [finding]);
    assert.equal(stderr, '');
  });
}

test('scans the currently drawn GeoJSON fallback, but not an attribution or an undrawn property', t => {
  const {put, run} = fixture(t, `${layer("['get', 'name']")}
    const source = {attribution: t('credit', lang)};
    const f = {type: 'Feature', properties: {name: unnamed ? t('${key}', lang) : name, note: t('credit', lang)}};`);
  put(en, {[key]: {en: 'Shelf Survey'}, credit: {en: 'Shelf Survey'}});
  const {status, stdout, stderr} = run('--strings', '--json');
  assert.equal(status, 1, stderr);
  assert.deepEqual(JSON.parse(stdout), [{...finding, file: en, lang: 'en'}, finding]);
});

test('literal lookalikes and escape sequences are not translation calls', t => {
  const {run} = fixture(t, [
    layer("`t('savedSpots.card.unnamed', lang)`"),
    layer("`\\${t('savedSpots.card.unnamed', lang)}`").replace('const layer', 'const other'),
    `const label = t('credit', lang); const map = label => ({layout: {'text-field': label}});`,
  ].join('\n'));
  assert.deepEqual(run('--strings', '--json'), {status: 0, stdout: '[]\n', stderr: ''});
});

test('missing translations warn without failing, invalid inputs fail the opt-in scan only', t => {
  const {put, run} = fixture(t, layer(`t('${key}', lang)`));
  put(es, {});
  assert.deepEqual(run('--strings'), {status: 0, stdout: `${es}: es key '${key}': missing-key\n`, stderr: ''});
  put(es, '!');
  const bad = run('--strings');
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /strings\.es\.generated\.json.*JSONDecodeError/);
  put('web/map/labels.ts', 'const =');
  const invalidModule = run('--strings');
  assert.equal(invalidModule.status, 2);
  assert.match(invalidModule.stderr, /labels\.ts/);
  assert.deepEqual(run('--json'), {status: 0, stdout: '[]\n', stderr: ''});
});
