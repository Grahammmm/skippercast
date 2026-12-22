// These profiles are ordinary, allowlisted documents. Boat images and the
// calculator load only from boat pages, never on the forecast or map path.
import {createHash} from 'node:crypto';
import {applyGuestDiff} from './guest-editions.mjs';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {boatPages} from './guest-boats/index.mjs';

function mount(page,scope,icons){
  const mark='<link rel="icon" href="/art/mark.svg">';
  if(page.split(mark).length!==2)throw Error('Check boat brand');
  const text=page.replace(mark,()=>icons)
    .replaceAll('="/art/coasts/','="/art/coasts/ivory-')
    .replaceAll('src="/art/mark.svg"','src="'+scope+'art/cast-eye-reverse.svg"')
    .replace(/(href|src|content)="\/(?=boats\/|\?|"|art\/coasts\/)/g,'$1="'+scope);
  const image=text.match(/<meta property="og:image" content="([^"]+)">/);
  if(!image || !(image[1].startsWith(scope+'boats/') || image[1].startsWith(scope+'art/coasts/ivory-')))throw Error('Check boat preview');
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
  // Use the active guest range filter for a saved forecast on a second boat.
  const places=staticFiles.findLast(name=>/^places\.[a-f0-9]{16}\.js$/.test(name));
  if(!places)throw Error('Missing guest target list');
  const {tripCatalog}=await import(pathToFileURL(join(root,places)));
  const {species}=JSON.parse(await readFile(join(root,'data/guide.json'),'utf8'));
  // The charter update and the public date labels changed the same
  // calculator. Layer just the labels onto the reviewed guest source
  // before deriving link rules, page URLs and previous asset versions.
  const dated={'day.js':await readFile(new URL('./guest-boats/day.js',import.meta.url),'utf8')};
  applyGuestDiff(dated,await readFile(new URL('./guest-boats/day-55e31ff92f6cff66.patch',import.meta.url),'utf8'));
  const calculator=Buffer.from(dated['day.js']);
  if(!createHash('sha256').update(calculator).digest('hex').startsWith('55e31ff92f6cff66'))
    throw Error('Check dated boat calculator');
  const files=new Map();
  await boatPages(directory.ports,(path,ext,body)=>{
    const key=path.slice(1);
    if(!/^\/boats\/[a-z0-9-]+(?:\.(?:js|css|webp))?$/.test(path) || files.has(key) || staticFiles.includes(key))
      throw Error('Check boat path '+key);
    const page=ext==='.html';
    files.set(key,{filename:key+(page?'.html':''),bytes:page?mount(body,scope,icons):body});
  },tripCatalog(species,true),calculator);
  // Open profiles can still request a previous script or sheet. Walk
  // backwards from the current asset, checking each retained digest.
  const retained={
    js:['e38c32dcfb9e3eab','345ce6fda7ae989d','f2b16d5b2b91958d','d8f19c48aa8d888b','61e98c835b7bfaef','7fd35ca06e4a8318','c0e1dfc66245583c','6521150abbcbbcc3','f875782734a3d9db'],
    css:['6b0abad2473bd4f1','efeb171771e1aeaf']
  };
  for(const [ext,ids] of Object.entries(retained)){
    const name='day.'+ext;
    const previous=ext==='js'?{...dated}:{[name]:await readFile(new URL('./guest-boats/'+name,import.meta.url),'utf8')};
    for(const id of ids){
      const reverse=await readFile(new URL('./guest-boats/day-'+id+'.patch',import.meta.url),'utf8');
      applyGuestDiff(previous,reverse);
      const key='boats/day-'+id+'.'+ext,bytes=previous[name];
      if(createHash('sha256').update(bytes).digest('hex').slice(0,16)!==id || files.has(key) || staticFiles.includes(key))
        throw Error('Check retained boat asset '+key);
      files.set(key,{filename:key,bytes});
    }
  }
  await mkdir(join(root,'boats'));
  for(const [key,{filename,bytes}] of files){
    await writeFile(join(root,filename),bytes,{flag:'wx'});
    staticFiles.push(key);
  }
  await writeFile(entry,'export default '+JSON.stringify(edition)+';\n');
}
