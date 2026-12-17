// Render the supplied Cast Eye masters. No redrawing or network reads.
import {readFile, writeFile, mkdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {chromium} from '@playwright/test';

// Run from the repository root. Pass a local Chromium executable as the
// optional first argument. Current artwork was rendered with build 1255.
// Refresh the embedded contact icon with scripts/advisor/make-contact-icon.mjs.
const masters=resolve('scripts/cast-eye'), out=resolve('dist');
const guest=resolve('release/rebuild-a/client/rebuild-a/9ba2424af790d98fda2a/');
await mkdir(out,{recursive:true});
const data=async(file,type)=>'data:'+type+';base64,'+(await readFile(file)).toString('base64');
const layer=name=>data(join(masters,name+'.svg'),'image/svg+xml');
const save=async(name,uri)=>writeFile(join(out,name),Buffer.from(uri.split(',')[1],'base64'));
const browser=await chromium.launch(process.argv[2] ? {executablePath:process.argv[2]} : {channel:'chromium'});
try{
  const page=await browser.newPage();
  await page.route('http*://**',route=>route.abort());
  for(const [name,id] of [['favicon.svg','q2'],['app-icon.svg','q2'],['cast-eye-dark.svg','q2-dark'],['cast-eye-mono.svg','q2-mono'],['cast-eye-reverse.svg','q2c']]){
    const original=await layer(id);
    await save(name,original);
  }
  for(const [file,size,...art] of [
    ['favicon-16.png',16,'q2'],['favicon-32.png',32,'q2'],['favicon-48.png',48,'q2'],
    ['apple-touch-icon.png',180,'q2'],['app-icon-192.png',192,'q2'],['app-icon-512.png',512,'q2'],
    ['app-icon-maskable-512.png',512,'q2-android-bg','q2-android-fg'],
    ['app-icon-monochrome-512.png',512,'q2-tinted']
  ]){
    const layers=await Promise.all(art.map(layer));
    const uri=await page.evaluate(async({size,layers})=>{
      const canvas=document.createElement('canvas');
      canvas.width=canvas.height=size;
      const ctx=canvas.getContext('2d');
      for(const src of layers){
        const image=new Image();image.src=src;await image.decode();
        ctx.drawImage(image,0,0,size,size);
      }
      return canvas.toDataURL('image/png');
    },{size,layers});
    await save(file,uri);
  }

  // ICO directory followed by three lossless PNG frames.
  const sizes=[16,32,48], directory=Buffer.alloc(6+16*sizes.length);
  directory.writeUInt16LE(1,2);directory.writeUInt16LE(sizes.length,4);
  const frames=[directory];
  let offset=directory.length;
  for(const [i,size] of sizes.entries()){
    const p=6+i*16, frame=await readFile(join(out,'favicon-'+size+'.png'));
    directory[p]=directory[p+1]=size;
    directory.writeUInt16LE(1,p+4);directory.writeUInt16LE(32,p+6);
    directory.writeUInt32LE(frame.length,p+8);directory.writeUInt32LE(offset,p+12);
    frames.push(frame);offset+=frame.length;
  }
  await writeFile(join(out,'favicon.ico'),Buffer.concat(frames));

  const uri=await page.evaluate(async({font,art,mark})=>{
    const face=new FontFace('DM','url('+font+')',{weight:'100 1000'});
    document.fonts.add(await face.load());
    const canvas=document.createElement('canvas');
    canvas.width=1200;canvas.height=630;
    const ctx=canvas.getContext('2d');
    const scene=new Image(),logo=new Image();
    scene.src=art;logo.src=mark;
    await Promise.all([scene.decode(),logo.decode()]);
    ctx.drawImage(scene,0,0,Math.round(scene.naturalWidth*630/scene.naturalHeight),630);
    ctx.save();ctx.beginPath();ctx.roundRect(74,75,96,96,23);ctx.clip();ctx.drawImage(logo,74,75,96,96);ctx.restore();
    ctx.fillStyle='#062f39';ctx.font='800 77px DM';ctx.letterSpacing='-3px';ctx.fillText('SkipperCast',193,148);
    ctx.font='680 63px DM';ctx.letterSpacing='-1.8px';
    ctx.fillText('Plan your next',75,472);
    ctx.fillText('fishing day.',75,542);
    return canvas.toDataURL('image/jpeg',.94);
  },{font:await data(join(guest,'art/dm.woff2'),'font/woff2'),art:await data(join(guest,'art/coasts/pacific.webp'),'image/webp'),mark:await layer('q2')});
  await save('skippercast-preview.jpg',uri);
}finally{await browser.close();}
