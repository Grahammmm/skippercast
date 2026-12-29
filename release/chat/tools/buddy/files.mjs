// Chat's browser files, for the private edition and the public build alike.
// The caller hands over the reviewed sources and the guest's own modules, and
// gets back files for one folder. No guest file changes, and nothing is read
// or written here.
import {posix} from 'node:path';

export const sources={
  'tools/buddy/start.js':'start.js','tools/buddy/site.js':'site.js','tools/buddy/buddy.js':'buddy.js',
  'tools/buddy/buddy.css':'buddy.css','tools/buddy/model.mjs':'model.js','tools/buddy/guard.js':'guard.js',
  'tools/buddy/answers.js':'answers.js','tools/buddy/catch.js':'catch.js','worker/chat-policy.mjs':'urgent.js','worker/chat-danger.mjs':'danger.js','worker/chat-words.mjs':'words.js',
  'tools/buddy/topics.js':'topics.js','worker/chat-tips.mjs':'tips.js',
  'worker/chat-jpeg.mjs':'photo.js','worker/chat-permission.mjs':'permission.js','public/friend.js':'questions.js'
};
const names={...sources,'tools/buddy/questions.js':'questions.js','tools/buddy/facts.js':'facts.js'};

function once(text,from,to){
  if(text.split(from).length!==2)throw Error('Check Chat source for '+from);
  return text.replace(from,()=>to);
}
// The guest's published modules can be minified, with either kind of quote.
const imported=/\b(?:import|export)\b[^'"()]*?\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]|\bimport\s*['"](\.{1,2}\/[^'"]+)['"]/g;

// read(path): one of the sources above. guest(path): a file of this guest.
// module(path): the address this guest gives one of its modules.
// loaded: modules the first page has already fetched.
// art: the start of this guest's small coast picture names.
export function chatFiles({folder,read,guest,module,loaded,species,art=''}){
  const files=new Map();
  for(const [path,name] of Object.entries(sources)){
    files.set(name,read(path).replace(/(\bfrom\s*|\bimport\s*\(?\s*)(['"])(\.{1,2}\/[^'"]+)\2/g,(_,lead,quote,ref)=>{
      const target=posix.join(posix.dirname(path),ref);
      if(names[target])return lead+quote+'./'+names[target]+quote;
      if(!target.startsWith('public/'))throw Error('Check Chat import '+target);
      return lead+quote+'../'+module(target.slice(7))+quote;
    }));
  }
  const edit=(name,from,to)=>files.set(name,once(files.get(name),from,to));
  edit('buddy.js',"'./art/coasts/small/'","'../art/coasts/small/"+art+"'");
  // Keep the guest's intent order for regulations, tides, access and
  // species. Only intercept the two branches which rate or rank a trip.
  const jump="const jump=(response,slot,view='trip')=>";
  edit('questions.js',jump,"if(fishing && ctx.coastScore)return ctx.coastScore({day,slot,target});\n  "+jump);
  const compare='const open = slots.map(h => outlook(';
  edit('questions.js',compare,"if(ctx.coastScore)return ctx.coastScore({day,slot,target});\n    "+compare);
  files.set('questions.js',files.get('questions.js')+'\nexport {requestedWindow};\n');
  // The public species facts from the port guide, for the Habitat button.
  files.set('facts.js','export const facts='+JSON.stringify(Object.fromEntries(
    species.map(({id,habitat,depth,bait})=>[id,{habitat,depth,bait}])))+';\n');
  // Every module Chat needs that the first page hasn't already loaded.
  const needed=[],seen=new Set(loaded);
  (function need(path){
    if(seen.has(path))return;
    seen.add(path);
    const own=posix.dirname(path)===folder,text=own?files.get(posix.basename(path)):guest(path);
    if(text===undefined)throw Error('Missing Chat import '+path);
    needed.push(posix.relative(folder,path));
    for(const [,from,bare] of text.matchAll(imported))need(posix.join(posix.dirname(path),from??bare));
  })(folder+'/site.js');
  edit('start.js',"['site.js','buddy.css']",JSON.stringify([...needed,'buddy.css']));
  return files;
}
