import './coast/coast-embedded.test.ts';
import './coast/coast-embed.test.ts';
import './coast/coast3d.test.ts';
import './coast/coast-regional.test.ts';
import './coast/coast-habitat-display.test.ts';
import './coast/coast-preferences.test.ts';
import './coast/surface-field.test.ts';
import './coast/habitat-lifecycle.test.ts';
import './coast/coast-streaming-seams.test.ts';
import './coast/coast-shading.test.ts';
import './coast/coast-habitat-event.test.ts';
import './coast/coast3d-grid-origin.test.ts';
import './coast/shore-review.test.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {coastPath} from '../packages/coast/src/transport.ts';
globalThis.REGIONS={};globalThis.DEPLOYMENT={};
const {shellFor}=await import('../server/routes/assets.ts');
test('coast transport maps only relative public reads to the isolated same-origin bridge',()=>{
 assert.equal(coastPath('/api/report'),'/api/coast/report');
 assert.equal(coastPath('/api/habitat/tiles?region=morro-bay&release='+'a'.repeat(64)),'/api/coast/habitat/tiles?region=morro-bay&release='+'a'.repeat(64));
 assert.equal(coastPath('/data/coast-wide/manifest.json'),'/coast-data/data/coast-wide/manifest.json');
 for(const path of ['https://evil.example/data/a','//evil.example/data/a','/private/a','/api/account','/data/%2e%2e/private','/data/../private'])assert.throws(()=>coastPath(path));
});
// FE-61: the standalone coast shell is gone; /coast redirects to the app (FE-78), so it is not a shell path.
test('the coast opens in the v2 app: /coast is no shell, / the landing and /map the app',()=>{
 assert.equal(shellFor('/coast',new URLSearchParams()),undefined);assert.equal(shellFor('/',new URLSearchParams()),'/landing.html');assert.equal(shellFor('/map',new URLSearchParams()),'/app.html');
});
import './coast/coast-palette.test.ts';
import './coast/coast-overlays.test.ts';
import './coast/units.test.ts';
