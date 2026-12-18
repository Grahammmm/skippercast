// These profiles are ordinary, allowlisted documents. Boat images and the
// calculator load only from boat pages, never on the forecast or map path.
import {createHash} from 'node:crypto';
import {applyGuestDiff} from './guest-editions.mjs';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {boatPages} from './guest-boats/index.mjs';

function mount(page,scope,icons){
  const mark='<link rel="icon" href="/art/mark.svg">';
  if(page.split(mark).length!==2)throw Error('Check boat brand');
  const text=page.replace(mark,()=>icons)
    .replaceAll('src="/art/coasts/','src="/art/coasts/ivory-')
    .replaceAll('src="/art/mark.svg"','src="'+scope+'art/cast-eye-reverse.svg"')
    .replace(/(href|src|content)="\/(?=boats\/|\?|"|art\/coasts\/)/g,'$1="'+scope);
  const image=text.match(/<meta property="og:image" content="([^"]+)">/);
  if(!image || !image[1].startsWith(scope+'boats/'))throw Error('Check boat preview');
  const url='https://skippercast.com'+image[1];
  return text.replace(image[0],'<meta property="og:image" content="'+url+'">\n    <meta name="twitter:image" content="'+url+'">');
}

export async function addGuestBoats(dist){
  const entry=join(dist,'server/edition.mjs');
  const edition=JSON.parse((await readFile(entry,'utf8')).match(/^export default (.*);\n?$/)[1]);
  const {scope,directory,staticFiles}=edition;
  if(!/^\/rebuild-a\/[0-9a-f]{20}\/$/.test(scope))throw Error('Check guest scope');
  const root=join(dist,'client',scope);
  const icons=edition.html.match(/<link rel="(?:icon|apple-touch-icon)"[^>]+>/g)?.join('\n');
  if(!icons?.includes('cast-eye-touch.png'))throw Error('Missing guest icons');
  const files=new Map();
  await boatPages(directory.ports,(path,ext,body)=>{
    const key=path.slice(1);
    if(!/^\/boats\/[a-z0-9-]+(?:\.(?:js|css|webp))?$/.test(path) || files.has(key) || staticFiles.includes(key))
      throw Error('Check boat path '+key);
    const page=ext==='.html';
    files.set(key,{filename:key+(page?'.html':''),bytes:page?mount(body,scope,icons):body});
  });
  // Preserve the exact calculator referenced by a profile opened before
  // the update. Reconstruct only known editions and check every digest.
  let script=await readFile(new URL('./guest-boats/day.js',import.meta.url),'utf8');
  for(const id of ['6521150abbcbbcc3','f875782734a3d9db']){
    const previous={'day.js':script};
    const reverse=await readFile(new URL('./guest-boats/day-'+id+'.patch',import.meta.url),'utf8');
    applyGuestDiff(previous,reverse);
    script=previous['day.js'];
    const key='boats/day-'+id+'.js';
    if(createHash('sha256').update(script).digest('hex').slice(0,16)!==id || files.has(key) || staticFiles.includes(key))
      throw Error('Check retained calculator '+key);
    files.set(key,{filename:key,bytes:script});
  }
  await mkdir(join(root,'boats'));
  for(const [key,{filename,bytes}] of files){
    await writeFile(join(root,filename),bytes,{flag:'wx'});
    staticFiles.push(key);
  }
  await writeFile(entry,'export default '+JSON.stringify(edition)+';\n');
}
