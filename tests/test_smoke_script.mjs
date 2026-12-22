import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {execFile} from 'node:child_process';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

// Runs scripts/smoke_test.sh against a local fake site. The home page is large
// so a "curl | grep -q" pipeline would hit SIGPIPE under pipefail (the bug that
// rolled back every deploy after #26).
// FE-60: `v2` (the default) serves the landing at /, the app at /map and redirects /coast to it; `v1` is
// a rolled-back Worker built before FE-61: / is the v1 shell, /map answers only with ?ui=v2, /coast is its own page.
const revision = '1'.repeat(40);
const pin = '12345678-0000-4000-8000-000000000001';
function site({forgedSignedIn=false, swCache='public, max-age=0, must-revalidate', publicKey='B'.repeat(87), shell='v2', broken='', pinned=false, rollout='123-2', failedDeploy=0, staleDeploy=0, deployReads=[]}={}) {
  const body = shell === 'v2' ? '<body class="landing-body">\n' : '<body class="atlas-app">\n';
  const page = '<!doctype html>\n<html><head><title>SkipperCast</title></head>\n' + body + 'x'.repeat(400000) + '</body></html>';
  const small = title => `<!doctype html><html><head><title>${title}</title></head><body></body></html>`;
  return createServer((req, res) => {
    const json = body => { res.writeHead(200, {'Content-Type': 'application/json'}); res.end(JSON.stringify(body)); };
    if (pinned && req.headers['cloudflare-workers-version-overrides'] !== `skippercast="${pin}"`) { res.writeHead(409); return res.end(); }
    if (req.url === '/api/health') return json({service: 'SkipperCast', version: '0.3.0', build: 'abcdef0123', revision});
    // staleDeploy: the first N reads reach the previous version (its own rollout id), as right after promotion.
    if (req.url.startsWith('/deploy.json?smoke=')) { deployReads.push(req.url); if (deployReads.length <= failedDeploy) { res.writeHead(503); return res.end(); } return json({commit: revision, rollout: deployReads.length <= staleDeploy ? '99-1' : rollout}); }
    if (req.url === '/api/session') return json({signedIn: forgedSignedIn && !!req.headers['oai-authenticated-user-id'], publicKey, signIn: null});
    if (req.url === '/feeds/conditions/latest.json') return json({completed_at: new Date().toISOString()});
    if (req.url === '/sw.js') { res.writeHead(200, {'Content-Type': 'text/javascript', 'Cache-Control': swCache}); return res.end('self.x=1'); }
    const html = text => { res.writeHead(200, {'Content-Type': 'text/html'}); res.end(text); };
    if (req.url.split('?')[0] === broken) { res.writeHead(500); return res.end(); }
    if (shell === 'v2' && req.url === '/map') return html(small('SkipperCast · Map'));
    if (req.url === '/map?ui=v2' || req.url === '/map?presentation=3d') return html(small('SkipperCast · Map'));
    if (req.url === '/coast') {
      if (shell === 'v2') { res.writeHead(302, {Location: '/map?presentation=3d'}); return res.end(); }
      return html(small('Central Coast Explorer · SkipperCast'));
    }
    if (req.url === '/') {
      // Stream like a real edge: the <title> arrives first, the rest later.
      res.writeHead(200, {'Content-Type': 'text/html'});
      res.write(page.slice(0, 80));
      return setTimeout(() => res.end(page.slice(80)), 150);
    }
    res.writeHead(404); res.end();
  });
}
async function smoke(options, {args = ['abcdef0123'], cwd, env = {}} = {}) {
  const server = site(options);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    return await new Promise(resolve => execFile('bash', [fileURLToPath(new URL('../scripts/smoke_test.sh', import.meta.url)), url, ...args], {cwd, env: {...process.env, HTTPS_PROXY: '', https_proxy: '', HTTP_PROXY: '', http_proxy: '', NO_PROXY: '*', ...env}},
      (error, stdout, stderr) => resolve({code: error ? error.code : 0, out: stdout + stderr})));
  } finally { server.close(); }
}

test('smoke test passes a healthy site with a large home page', async () => {
  const {code, out} = await smoke();
  assert.equal(code, 0, out);
  assert.match(out, /Smoke test passed/);
});

test('canary smoke pins every request and rejects a preceding attempt of the same commit', async () => {
  const env = {SMOKE_VERSION: pin, SMOKE_COMMIT: revision, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', SMOKE_RETRY_SLEEP: '0'};
  const pass = await smoke({pinned: true}, {env});
  assert.equal(pass.code, 0, pass.out);
  const deployReads = [];
  const fail = await smoke({pinned: true, rollout: '123-1', deployReads}, {env});
  assert.notEqual(fail.code, 0);
  assert.match(fail.out, /deploy.json did not confirm .*\(12 tries\): served \{"commit":"1{40}","rollout":"123-1"\}/);
  assert.equal(deployReads.length, 12, 'a candidate that never confirms still fails');
});

// A location that has not received the 90/10 deployment yet ignores the override and serves the previous
// version, even right after /api/health answered from the candidate.
test('canary smoke reads deploy.json again while a location still ignores the override (runs 49555222192, 50925974467, 51120303895)', async () => {
  const deployReads = [];
  const env = {SMOKE_VERSION: pin, SMOKE_COMMIT: revision, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', SMOKE_RETRY_SLEEP: '0'};
  const pass = await smoke({pinned: true, failedDeploy: 1, staleDeploy: 2, deployReads}, {env});
  assert.equal(pass.code, 0, pass.out);
  assert.equal(deployReads.length, 3);
  assert.match(pass.out, /\(try 1\): served no valid receipt/);
  assert.match(pass.out, /Waiting for deploy.json to confirm rollout 123-2 \(try 2\): served .*"rollout":"99-1"/);
});

test('promoted smoke reads deploy.json again while the previous version still answers (runs 48533084770, 48596120847)', async () => {
  const deployReads = [];
  const env = {SMOKE_COMMIT: revision, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', SMOKE_RETRY_SLEEP: '0'};
  const pass = await smoke({staleDeploy: 2, deployReads}, {env});
  assert.equal(pass.code, 0, pass.out);
  assert.equal(deployReads.length, 3);
  assert.equal(new Set(deployReads).size, 3, 'each read has its own query so no cache answers it');
  assert.match(pass.out, /Waiting for deploy.json to confirm rollout 123-2 \(try 2\)/);
});

test('promoted smoke still fails after 12 reads of a previous rollout', async () => {
  const deployReads = [];
  const env = {SMOKE_COMMIT: revision, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', SMOKE_RETRY_SLEEP: '0'};
  const fail = await smoke({rollout: '123-1', deployReads}, {env});
  assert.notEqual(fail.code, 0);
  assert.match(fail.out, /deploy.json did not confirm the expected commit and rollout attempt \(12 tries\)/);
  assert.equal(deployReads.length, 12);
});

test('smoke test fails when forged identity headers are accepted', async () => {
  const {code, out} = await smoke({forgedSignedIn: true});
  assert.notEqual(code, 0);
  assert.match(out, /forged identity header was accepted/);
});

test('smoke test fails when the Web Push public key is not deployed', async () => {
  const {code, out} = await smoke({publicKey: null});
  assert.notEqual(code, 0);
  assert.match(out, /no Web Push public key/);
});

test('smoke test fails when the service worker is cached', async () => {
  const {code, out} = await smoke({swCache: 'public, max-age=14400'});
  assert.notEqual(code, 0);
  assert.match(out, /sw\.js must be revalidated/);
});

test('smoke test checks /map and /coast with the v2 shell on (FE-60): /coast follows its redirect to the app', async () => {
  const {code, out} = await smoke();
  assert.equal(code, 0, out);
  assert.match(out, /map page ok \(\/map\)/);
  assert.match(out, /coast page ok/);
});

test('smoke test still passes after a rollback to a Worker that serves the v1 shell: /map is checked through ?ui=v2', async () => {
  const {code, out} = await smoke({shell: 'v1'});
  assert.equal(code, 0, out);
  assert.match(out, /map page ok \(\/map\?ui=v2\)/);
});

for (const broken of ['/map', '/coast']) test(`smoke test fails when ${broken} is not served`, async () => {
  const {code, out} = await smoke({broken});
  assert.notEqual(code, 0);
  assert.match(out, new RegExp(`${broken}.* not served`));
});

test('the smoke test tells the shells apart by the landing body class, which only dist/landing.html carries', async () => {
  const {readFileSync} = await import('node:fs');
  assert.match(readFileSync('dist/landing.html', 'utf8'), /<body class="landing-body">/);
  for (const page of ['dist/app.html']) assert.doesNotMatch(readFileSync(page, 'utf8'), /class="landing-body"/, page);
});

// FE-61 removed index.html: the default build id comes from any stamped page, and no dist/client
// must not abort the script (the ls-under-pipefail exit 2 that failed the dabb9c24 deploy).
test('smoke test reads the build id from a stamped page when none is passed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'smoke-'));
  mkdirSync(join(dir, 'dist/client'), {recursive: true});
  writeFileSync(join(dir, 'dist/client/app.abcdef0123.html'), '');
  writeFileSync(join(dir, 'dist/client/landing.abcdef0123.html'), '');
  try {
    const {code, out} = await smoke({}, {args: [], cwd: dir});
    assert.equal(code, 0, out);
    assert.match(out, /health ok \(build abcdef0123\)/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('smoke test without a build id or dist/client skips the build match instead of exiting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'smoke-'));
  try {
    const {code, out} = await smoke({}, {args: [], cwd: dir});
    assert.equal(code, 0, out);
    assert.match(out, /Smoke test passed/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
