// General charter pages are ordinary, allowlisted documents. The profiles of
// named boats stay out of the build until each owner approves in writing.
import {createHash} from 'node:crypto';
import {applyGuestDiff} from './guest-editions.mjs';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {boatPages,charterPages} from './guest-boats/index.mjs';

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

async function collect(pages,{scope,directory,staticFiles,html},species){
  const icons=html.match(/<link rel="(?:icon|apple-touch-icon)"[^>]+>/g)?.join('\n');
  if(!icons?.includes('cast-eye-touch.png'))throw Error('Missing guest icons');
  const files=new Map();
  await pages(directory.ports,(path,ext,body)=>{
    const key=path.slice(1);
    if(!/^\/boats\/[a-z0-9-]+(?:\.(?:js|css|webp))?$/.test(path) || files.has(key) || staticFiles.includes(key))
      throw Error('Check boat path '+key);
    const page=ext==='.html';
    files.set(key,{filename:key+(page?'.html':''),bytes:page?mount(body,scope,icons):body});
  },species);
  return files;
}

// The withheld profiles, in memory, for tests and private drafts. The build never calls this.
export const draftBoats=(edition,species)=>collect(boatPages,{...edition,staticFiles:[]},species);

export async function addGuestBoats(dist){
  const entry=join(dist,'server/edition.mjs');
  const edition=JSON.parse((await readFile(entry,'utf8')).match(/^export default (.*);\n?$/)[1]);
  const {scope,staticFiles}=edition;
  if(!/^\/rebuild-a\/[0-9a-f]{20}\/$/.test(scope))throw Error('Check guest scope');
  const root=join(dist,'client',scope);
  // Use the active guest range filter for a saved forecast on another port.
  const places=staticFiles.findLast(name=>/^places\.[a-f0-9]{16}\.js$/.test(name));
  if(!places)throw Error('Missing guest target list');
  const {tripCatalog}=await import(pathToFileURL(join(root,places)));
  const {species}=JSON.parse(await readFile(join(root,'data/guide.json'),'utf8'));
  const files=await collect(charterPages,edition,tripCatalog(species,true));
  // A page that arrived just before a release can still request a previous
  // sheet or script. Walk backwards from the current one, checking each
  // retained digest. The earlier fare calculators served only the withheld profiles.
  const own=name=>readFile(new URL('./guest-boats/'+name,import.meta.url),'utf8');
  const previous={'day.css':await own('day.css'),'charters.js':await own('charters.js')};
  for(const [file,id] of [['day.css','6b0abad2473bd4f1'],['day.css','efeb171771e1aeaf'],['charters.js','4acbdd4b56c64ce4'],['charters.js','6bc72c8c3c32d460']]){
    const [stem,ext]=file.split('.');
    applyGuestDiff(previous,await own(stem+'-'+id+'.patch'));
    const key='boats/'+stem+'-'+id+'.'+ext,bytes=previous[file];
    if(createHash('sha256').update(bytes).digest('hex').slice(0,16)!==id || files.has(key) || staticFiles.includes(key))
      throw Error('Check retained boat asset '+key);
    files.set(key,{filename:key,bytes});
  }
  await mkdir(join(root,'boats'));
  for(const [key,{filename,bytes}] of files){
    await writeFile(join(root,filename),bytes,{flag:'wx'});
    staticFiles.push(key);
  }
  await writeFile(entry,'export default '+JSON.stringify(edition)+';\n');
}
