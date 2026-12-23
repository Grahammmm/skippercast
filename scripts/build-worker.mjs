import {build} from 'esbuild';
import {existsSync,mkdirSync,rmSync} from 'node:fs';
import {mkdir,readdir,readFile,rm,writeFile} from 'node:fs/promises';
import {headersFile} from '../server/security-headers.ts';
import {buildClient,advisorAssetPaths} from './client-build.mjs';
import {fileURLToPath} from 'node:url';
import {readBuildRevision} from './build-revision.mjs';
import {attachGuest,sha256} from '../release/rebuild-a/attach-guest.mjs';
import {addChartNames} from './guest-chart-names.mjs';
import {addGuestEditions} from './guest-editions.mjs';
import {addGuestBrand} from './guest-brand.mjs';
import {addGuestBoats} from './guest-boats.mjs';

// One build at a time in this folder, from the first file to the last. Two would mix their files, also between a check and
// the write after it.
const lock='dist.lock';
try{mkdirSync(lock);}catch(cause){throw Error(`Another build is writing dist. If none is running (one was killed): rmdir ${lock}`,{cause});}
process.on('exit',()=>rmSync(lock,{recursive:true,force:true}));
for(const signal of ['SIGINT','SIGTERM','SIGHUP'])process.once(signal,()=>process.exit(1));

const regions={};const draftRegions=[];
// Coastal regions only: state-level fleet directories (regions/CA/fleet.json) hold no region.json.
for(const id of await readdir('regions')){if(!existsSync(`regions/${id}/region.json`))continue;const region=JSON.parse(await readFile(`regions/${id}/region.json`,'utf8'));if(region.status==='draft')draftRegions.push(region);else regions[id]=region;}
const deployment=JSON.parse(await readFile('deployments/production.json','utf8'));
// Content-addressed front end (P4-01a): Vite bundles the pages, modules and
// stylesheets into hashed assets; scripts/client-build.mjs copies the static
// data, renames pages NAME.<buildId>.html and writes precache.json, the stamped
// sw.js, _headers and .assetsignore. Pages are served by the Worker (no-store)
// from their stable paths via SHELLS.
// S4-48: the checkout's commit, read once here (never by the Worker); separate from the client content hash.
const buildRevision=readBuildRevision(fileURLToPath(new URL('..',import.meta.url)));
const {buildId,shells,manifest,made:client}=await buildClient({root:'dist',out:'dist/client',headers:headersFile()});
// What this build made, for attachGuest: it refuses any other bytes.
const made=Object.fromEntries(Object.entries(client).map(([name,text])=>['client/'+name,sha256(text)]));
// FE-01 and FE-61: the site's shells (dist/landing.html at /, dist/app.html at /map;
// server/routes/assets.ts); a build without them would answer / with a bare 404, so their
// absence fails the build here.
for(const page of ['/landing.html','/app.html'])if(!shells[page])throw Error(`dist${page} is missing from the built pages (SHELLS)`);
// TA-W1: the server-rendered advisor pages link dist/chat.html's hashed stylesheet set (tokens, the chat
// island's and advisor/pages.css) and its entry script (the chat island and the pages' telemetry).
const advisorAssets=advisorAssetPaths(manifest);
// SC1722-05: the page for an unknown page link (web/404.html) is compiled into the Worker (server/routes/assets.ts); a missing source fails the build.
const notFoundHtml=await readFile('web/404.html','utf8');
const publicRules=new Set(Object.values(regions).map(region=>region.assets.regulations));
for(const region of draftRegions){const asset=region.assets.regulations;if(asset&&!publicRules.has(asset))await rm(`dist/client/${asset}`,{force:true});}

// Like dist/client, dist/server contains generated output only. The handoff
// requires a fresh tree and refuses to overwrite files from an earlier build.
await rm('dist/server',{recursive:true,force:true});
const {outputFiles:[worker]}=await build({entryPoints:['server/index.ts'],outfile:'dist/server/index.js',write:false,bundle:true,format:'esm',platform:'browser',target:'es2022',
  define:{REGIONS:JSON.stringify(regions),DEPLOYMENT:JSON.stringify(deployment),SHELLS:JSON.stringify(shells),BUILD_ID:JSON.stringify(buildId),ADVISOR_ASSETS:JSON.stringify(advisorAssets),NOT_FOUND_HTML:JSON.stringify(notFoundHtml),BUILD_REVISION:JSON.stringify(buildRevision)},sourcemap:false});
made['server/index.js']=sha256(worker.contents);
await mkdir('dist/server');await writeFile('dist/server/index.js',worker.contents);
await attachGuest('dist',made);
await addChartNames('dist');
await addGuestEditions('dist');
await addGuestBrand('dist');
await addGuestBoats('dist');
console.log(`Built shared regional Worker and public assets (build ${buildId}).`);

