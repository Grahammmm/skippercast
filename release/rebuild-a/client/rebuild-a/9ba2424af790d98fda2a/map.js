import {html, nice, mapName, icon, element as el} from './ui.js';
import {habitats,mapChoices} from './day.js';
import {makeSpots,placePins,pinButtons,spotInfo} from './spots.js';
import {surveyCache,visibleTiles,paintDepth,labelDepth,nearLine,depthLabel,overlap} from './depth.js';

const survey=surveyCache();
const WORLD = 256 * 2 ** 11;
const clamp = (v, min, max) => Math.max(min,Math.min(v,max));
export function project([lon,lat],[x,y]) {
  return [(lon+180)/360*WORLD-x, (1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)*WORLD/2-y];
}


function picture(url) {
  const image = new Image();
  image.src=url;
  return image.decode().then(()=>image);
}
// The region picture is large once decoded. Decode it once, off the main
// thread, so opening the map does not decode it again while drawing.
async function regionPicture(url) {
  if(typeof createImageBitmap!=='function')return picture(url);
  const response=await fetch(url,{credentials:'omit',redirect:'error'});
  if(!response.ok)throw Error('Unavailable picture');
  return createImageBitmap(await response.blob());
}

// A missing cell in this survey stays empty. Keep network and decoding
// failures retryable instead of treating them as part of the coverage.
async function readTile(url,signal) {
  if(typeof createImageBitmap!=='function')return picture(url);
  const response=await fetch(url,{credentials:'omit',redirect:'error',priority:'low',signal});
  if(response.status===204)return null;
  if(!response.ok || response.headers.get('Content-Type')?.split(';')[0]!=='image/png')throw Error('Unavailable tile');
  return createImageBitmap(await response.blob());
}

/** @param {HTMLCanvasElement} node */
function drawing(node) {
  const ctx=node.getContext('2d');
  if (!ctx) throw Error('Canvas unavailable');
  return ctx;
}
function grid(data, w, h, soft) {
  // The layer is drawn once at its published cell spacing, never blurred into unknowns.
  const canvas = document.createElement('canvas');
  canvas.width=w;
  canvas.height=h;
  const g=drawing(canvas);
  for (let k=0;k<data.length;k+=4) {
    const [x,y,count,value]=data.slice(k,k+4);
    if (value===2) {
      g.fillStyle=soft?'#ffea475f':'#ff832a9c';
      g.fillRect(x,y,count*2,2);
    } else {
      g.fillStyle=soft?'#fff16da3':'#ff963f9f';
      for (let col=x;col<x+2*count;col+=2) {
        g.fillRect(col,y+(soft?0:1),1,1);
        g.fillRect(col+1,y+(soft?1:0),1,1);
      }
    }
  }
  return canvas;
}
function coastPath(rings) {
  const coastline=new Path2D();
  for (const line of rings) {
    coastline.moveTo(line[0],line[1]);
    for (let k=2;k<line.length;k+=2) coastline.lineTo(line[k],line[k+1]);
    coastline.closePath();
  }
  return coastline;
}
function label(g, x, y, name, primary,occupied) {
  g.font=(primary?'800 13px':'650 11px')+' DM, sans-serif';
  const w=g.measureText(name).width;
  const left=clamp(x+11,6,g.canvas.clientWidth-w-21);
  const top=primary ? y-31 : y+6;
  const title={x:left,y:top,w:w+15,h:25},pin={x:x-6,y:y-6,w:12,h:12};
  if(occupied.some(r=>overlap(r,title)||overlap(r,pin)))return;
  occupied.push(title,pin);
  g.fillStyle=primary?'#fffdf3':'#083c49e8';
  g.beginPath();
  g.roundRect(left,top,w+15,25,7);
  g.fill();
  g.fillStyle=primary?'#0a3440':'#fffdf3';
  g.fillText(name,left+7,top+17);
  g.fillStyle=primary?'#e8532f':'#0a8887';
  g.strokeStyle='#fffdf3';
  g.lineWidth=2;
  g.beginPath();
  g.arc(x,y,primary?5:4,0,Math.PI*2);
  g.fill();
  g.stroke();
}
function legend(heat,group,note){
  if(!heat)return html`<span class="depth-key">Shallow<i></i>Deep</span>${icon('down',14)}`;
  const names=group.names.map(mapName).join(', ');
  return html`<span class="heat-key ${group.key}"><b><i></i>${habitats[group.key].label} ${icon('down',14)}</b>
    <small>${names}</small>${note && html`<small>${note}</small>`}</span>`;
}

export async function openMap(ctx,load,isCurrent) {
  const id=ctx.area.region;
  const {heat,place}=ctx;
  const {backdrop,depth,tiles}=survey(id,load,regionPicture);
  const [chart,image,habitat]=await backdrop;
  if (!isCurrent()) return;
  const manifest={...chart};
  ctx.mapData=manifest;
  ctx.habitat=habitat;
  const canvas=/** @type {HTMLCanvasElement} */ (el('chart'));
  const g=drawing(canvas);
  const [ox,oy,w,h]=manifest.frame;
  const [px,py]=project(place.xy,manifest.frame);
  const anchor=place.center ? project(place.center,manifest.frame):[px,py];
  const coast=coastPath(manifest.rings);
  let lines=[],shown=[],samples=new Map();
  const group=mapChoices(ctx);
  const boundaries=habitat?.exclusions;
  const protectedWater=boundaries ? coastPath(boundaries.rings) : null;
  const available=heat && boundaries && ['rock','soft'].includes(group.key) && habitat?.[group.key]?.length?[group.key]:[];
  const colors=available.map(key=>grid(habitat[key],w,h,key==='soft'));
  const spots=heat?makeSpots(ctx,group,habitat,manifest.frame,anchor,xy=>project(xy,manifest.frame)):null;
  const pointers=new Map();
  let centerX=(px*2+anchor[0])/3, centerY=(py*2+anchor[1])/3;
  let width=0,height=0,scale=1,fit=0,started=false,frame,disposed=false,dragged=false;
  const detail = el('map-detail');
  const sheet=el('key-panel');
  const holder=el('spots');
  const panels=[sheet,...document.querySelectorAll('#ocean :is(.map-buttons,.north,.scale,.nav-warning,.area-key)')];
  let previous='';
  ctx.pins=[];
  // A named shore beach now has its own action beside the habitat chooser.
  const beach=sheet.querySelector('.beach-access span')?.textContent;
  const note=beach===spots?.note?'':spots?.note;
  el('legend').innerHTML=String(legend(heat,group,note));
  const info=el('map-info');
  if (heat && habitat?.sources.length) {
    const years=habitat.sources.map(s=>s.published);
    info.setAttribute('aria-label','Habitat sources and limits, USGS through '+Math.max(...years));
  }
  const render=()=>{
    if (!frame && !disposed) frame=requestAnimationFrame(draw);
  };
  let closer,minzoom;
  depth.then(data=>{
    if(disposed)return;
    if(data){({lines,samples,closer,minzoom}=data);}
    manifest.depth=data?.notes || null;
    render();
  });
  const activeTiles=visibleTiles(tiles,readTile,render);
  function detailTiles(g,left,top) {
    // Leave the link to the survey while the overview is usable. Even a
    // missing survey (null) must let optional shading start on the next draw.
    if (!manifest.detail || manifest.depth===undefined || scale <= 1.1 || !navigator.onLine){
      activeTiles.keep(new Set());
      return 0;
    }
    const z=clamp(11+Math.round(Math.log2(scale*Math.min(2,devicePixelRatio))),12,manifest.max);
    const unit=256/2**(z-11);
    const startX=Math.floor((ox+Math.max(0,left))/unit), endX=Math.floor((ox+Math.min(w,left+width/scale))/unit);
    const startY=Math.floor((oy+Math.max(0,top))/unit), endY=Math.floor((oy+Math.min(h,top+height/scale))/unit);
    let loaded=0;
    const visible=new Set();
    for (let a=startX;a<=endX;a++) for(let b=startY;b<=endY;b++) {
      const url='/rebuild-a/9ba2424af790d98fda2a/tiles/'+id+'/'+z+'/'+a+'/'+b+'.png';
      visible.add(url);
      const tile=activeTiles.at(url);
      if (tile) {
        const x=a*unit-ox,y=b*unit-oy;
        g.clearRect(x,y,unit,unit);
        g.fillStyle=gap;
        g.fillRect(x,y,unit,unit);
        g.drawImage(tile,x,y,unit,unit);
        loaded++;
      }
    }
    activeTiles.keep(visible);
    return loaded ? z : 0;
  }
  const hatch=document.createElement('canvas');
  hatch.width=hatch.height=12;
  const brush=drawing(hatch);
  brush.fillStyle='#254d63';brush.fillRect(0,0,12,12);
  brush.strokeStyle='#486c80';
  brush.moveTo(0,12);brush.lineTo(12,0);brush.stroke();
  const gap=g.createPattern(hatch,'repeat') || '#254d63';
  let panFrame;
  function background(g,view,dpr,pad) {
    const {left,top}=view;
    g.setTransform(dpr,0,0,dpr,pad*dpr,pad*dpr);
    g.fillStyle='#d1e0dd'; g.fillRect(-pad,-pad,width+pad*2,height+pad*2);
    g.save();
    g.scale(scale,scale);
    g.translate(-left,-top);
    g.beginPath();g.rect(0,0,w,h);g.clip();
    g.fillStyle='#eeeee0';g.fillRect(0,0,w,h);
    g.save();
    g.clip(coast,'evenodd');
    g.fillStyle=gap;g.fillRect(0,0,w,h);
    g.drawImage(image,0,0,w,h);
    const native=detailTiles(g,left,top);
    if (colors.length) {
      g.imageSmoothingEnabled=false;
      for (const color of colors) g.drawImage(color,0,0);
    }
    const area=pad?{...view,left:left-pad/scale,top:top-pad/scale,width:width+2*pad,height:height+2*pad}:view;
    const depths=paintDepth(g,lines,area,!!pad);
    g.restore();
    if (protectedWater) {
      g.save();
      g.fillStyle='#c2355330';
      g.fill(protectedWater,'evenodd');
      g.lineWidth=3/scale;
      g.strokeStyle='#fff7e3cb';
      g.stroke(protectedWater);
      g.lineWidth=1.75/scale;
      g.strokeStyle='#ac2946';
      g.setLineDash([6/scale,3/scale]);
      g.stroke(protectedWater);
      g.restore();
    }
    g.lineWidth=1.15/scale;
    g.strokeStyle='#608277';
    g.stroke(coast);
    g.restore();
    return {depths,native};
  }
  // Only a one-finger drag can translate the previous chart. Draw a little
  // beyond the viewport, using the same survey, clipping and restrictions.
  // Recompute labels, pin collisions and inspection geometry on every frame.
  function paint(view,dpr) {
    const {left,top}=view;
    const margin=96;
    const cols=Math.ceil((width+2*margin)*dpr),rows=Math.ceil((height+2*margin)*dpr);
    // At most one extra surface, bounded to 16 MB of RGBA pixels.
    if(!dragged || pointers.size!==1 || !lines.length || cols*rows>4e6 || Math.max(cols,rows)>4096){
      panFrame=null;
      return background(g,view,dpr,0);
    }
    const pad=margin/scale;
    if(!panFrame || panFrame.lines!==lines || panFrame.scale!==scale || panFrame.dpr!==dpr ||
       panFrame.online!==navigator.onLine || panFrame.surface.width!==cols || panFrame.surface.height!==rows ||
       Math.abs(left-panFrame.left)>pad || Math.abs(top-panFrame.top)>pad){
      const surface=panFrame?.surface||document.createElement('canvas');
      panFrame=null;
      surface.width=cols;surface.height=rows;
      const buffer=surface.getContext('2d');
      if(!buffer)return background(g,view,dpr,0);
      const {native}=background(buffer,view,dpr,margin);
      panFrame={surface,left,top,scale,dpr,lines,native,online:navigator.onLine};
    }
    g.resetTransform();
    const x=((panFrame.left-left)*scale-margin)*dpr,y=((panFrame.top-top)*scale-margin)*dpr;
    g.drawImage(panFrame.surface,Math.round(x),Math.round(y));
    g.setTransform(dpr,0,0,dpr,0,0);
    return {native:panFrame.native,depths:paintDepth(null,lines,view)};
  }
  function draw() {
    frame=null;
    if (disposed || !width || !height) return;
    const dpr=canvas.width/width;
    const left=centerX-width/(2*scale),top=centerY-height/(2*scale);
    const xy=point=>[(point[0]-left)*scale,(point[1]-top)*scale];
    // Measure the new scale label, including any change of units, before
    // reserving space for it on this frame.
    const meters=mpp(centerY)/scale*60;
    const distanceLabel='≈ '+(meters>=1000 ? (meters/1000).toFixed(1)+' km' : Math.round(meters)+' m');
    if(el('scale').textContent!==distanceLabel)el('scale').textContent=distanceLabel;
    const {occupied,key}=measure();
    drawnLayout=key;
    const view={left,top,width,height,scale,occupied,panel:sheet.offsetHeight,wide:matchMedia('(min-width:760px)').matches,
      avoid:[xy(anchor),xy([px,py]),...manifest.points.map(([,a,b])=>xy(project([a,b],manifest.frame)))],
      // The hatch context stays in world coordinates, even on a cached pan.
      water:(a,b)=>brush.isPointInPath(coast,a,b,'evenodd')};
    if(closer && Math.log2(scale)+11.02>=minzoom) {
      closer().then(all=>{
        if(!disposed){lines=all;canvas.dataset.fine='ready';render();}
      }).catch(()=>{if(!disposed){manifest.missingFine=true;canvas.dataset.fine='missing';}});
      closer=null;
    }
    const {depths,native}=paint(view,dpr);
    shown=depths.visible;
    const [ax,ay]=xy(anchor),[sx,sy]=xy([px,py]);
    if (ax>0&&ax<width&&ay>0&&ay<height) label(g,ax,ay,nice(place),true,occupied);
    const pins=placePins(spots,view,holder.clientWidth,holder.clientHeight);
    const signature=pins.map(p=>[p.name,p.cell.x,p.cell.y,p.cell.score,p.sign].join('/')).join('|');
    if(signature!==previous) {
      previous=signature;
      holder.innerHTML=String(pinButtons(pins));
      ctx.pins=pins.map(({cell},i)=>()=>{
        if(!spots?.describe)throw Error('No ranked survey here');
        const item=spots.describe(cell,lines,samples);
        return {number:i+1,content:spotInfo(ctx,item)};
      });
    }
    pins.forEach(({rect},i)=>{
      const style=/** @type {HTMLElement} */ (holder.children[i]).style;
      style.transform='translate('+rect.x+'px,'+rect.y+'px)';
    });
    if(place.center && sx>4 && sx<width-4 && sy>15 && sy<height-32 && Math.hypot(sx-ax,sy-ay)>18)
      label(g,sx,sy,place.station,false,occupied);
    for(const [name,lon,lat] of manifest.points){
      const [x,y]=xy(project([lon,lat],manifest.frame));
      if (x>10 && x<width-10 && y>16 && y<height-30 && name!==place.station && Math.hypot(x-ax,y-ay)>85)
        label(g,x,y,name,false,occupied);
    }
    const labels=labelDepth(g,depths.suggestions,view);
    canvas.dataset.labels=labels.map(l=>l.text).join(',');
    canvas.dataset.contours=manifest.depth===undefined?'loading':manifest.depth?String(shown.length):'missing';
    manifest.native=native;
    canvas.dataset.span=String(Math.round(meters*width/60));
    canvas.dataset.focus=[centerX,centerY].map(n=>n.toFixed(2)).join(',');
    ctx.mapCamera={place:place.id,x:centerX,y:centerY,across:meters*width/60};
    canvas.dataset.tiles=native?'detail':'overview';
  }
  function mpp(y){return 40075016.686/WORLD/Math.cosh(Math.PI*(1-2*(oy+y)/WORLD));}
  function position(x,y) {
    centerX=clamp(x,0,w);
    centerY=clamp(y,0,h);
    render();
  }
  function setScale(factor,x=width/2,y=height/2) {
    const old=scale;
    scale=clamp(scale*factor,fit,2**(manifest.max-10));
    position(centerX+(x-width/2)*(1/old-1/scale),centerY+(y-height/2)*(1/old-1/scale));
  }
  function zoom(key) {
    if(key==='reset'){scale=fit;position(w/2,h/2);}
    else setScale(key==='in'?2:.5);
  }
  function resize() {
    el('ocean').style.setProperty('--key-space',sheet.offsetHeight+24+'px');
    width=canvas.clientWidth;height=canvas.clientHeight;
    if (!width || !height) return;
    const dpr=Math.min(2,devicePixelRatio);
    const cols=Math.round(width*dpr),rows=Math.round(height*dpr);
    // Setting the canvas dimensions clears it, even to the same size. A
    // watched element reporting an unchanged size keeps the drawn chart.
    const kept=started && canvas.width===cols && canvas.height===rows;
    if(!kept){canvas.width=cols;canvas.height=rows;}
    fit=Math.min(width/w,height/h);
    if(!started) {
      started=true;
      // Keep the port and adjacent water in frame. A remote survey must
      // never move the viewer away from their own coast.
      scale=clamp(width*mpp(anchor[1])/6000,fit,2**(manifest.max-10));
      const dx=px-anchor[0],dy=py-anchor[1];
      const distance=Math.hypot(dx,dy) || 1;
      const travel=Math.min(distance*.55,width*.27/scale,height*.24/scale);
      centerX=anchor[0]+dx/distance*travel;
      centerY=anchor[1]+dy/distance*travel;
      if (available.length) {
        let closest=Infinity, east=centerX, south=centerY;
        for (const key of available) {
          const matches=habitat[key];
          for(let k=0;k<matches.length;k+=4) {
            const x=clamp(centerX,matches[k],matches[k]+2*matches[k+2]),y=matches[k+1];
            const d=Math.hypot(x-centerX,y-centerY);
            if (d<closest) {closest=d;east=x;south=y;}
          }
        }
        centerX+=clamp(east-centerX,-width*.1/scale,width*.1/scale);
        centerY+=clamp(south-centerY,-height*.1/scale,height*.1/scale);
      }
      if(width<700) centerY+=height*.08/scale;
      // A straight line from a harbor to its forecast point can cross a peninsula.
      // Favor nearby mapped water while keeping the port in the visible frame.
      if (place.center && !g.isPointInPath(coast,centerX,centerY,'evenodd')) {
        let best=Infinity;
        const preferred=[centerX,centerY];
        const radius=Math.min(width,height)*.13/scale;
        for(let i=-3;i<=3;i++) for(let j=-2;j<=2;j++) {
          const x=anchor[0]+width*i*.13/scale, y=anchor[1]+height*j*.12/scale;
          if (!g.isPointInPath(coast,x,y,'evenodd')) continue;
          const water=[[radius,0],[-radius,0],[0,radius],[0,-radius]]
            .filter(([a,b])=>g.isPointInPath(coast,x+a,y+b,'evenodd')).length;
          const cost=Math.hypot(x-preferred[0],y-preferred[1])-water*radius;
          if (cost<best) {best=cost;centerX=x;centerY=y;}
        }
      }
      if (place.id==='morro-bay') {
        [centerX,centerY]=project([-120.8794,35.371],manifest.frame);
      }
    }
    const remembered=ctx.mapCamera;
    if(remembered?.place===place.id) {
      centerX=remembered.x;centerY=remembered.y;
      scale=clamp(width*mpp(centerY)/remembered.across,fit,2**(manifest.max-10));
    }
    if(heat && ctx.focusGroup){
      ctx.focusGroup=false;
      const best=spots?.cells?.[0];
      if(best){
        centerX=best.x;centerY=best.y;
        scale=clamp(width*mpp(centerY)/6000,fit,2**(manifest.max-10));
        ctx.mapCamera={place:place.id,x:centerX,y:centerY,across:6000};
      }
    }
    // Nothing to redo when the size, camera and panels match the last frame
    // and no frame is waiting.
    if(kept && !frame && measure().key===drawnLayout)return;
    // A kept canvas still starts clean: reset() clears its pixels and
    // drawing state without allocating a new surface.
    if(kept){if(typeof g.reset==='function')g.reset();else{canvas.width=cols;canvas.height=rows;}}
    // Setting the canvas dimensions clears its pixels. Repaint and place
    // the markers now so none can cover the warning until the next frame.
    if(frame)cancelAnimationFrame(frame);
    draw();
  }
  // Labels and pins avoid these panels; the key is the layout and camera a
  // frame was drawn for.
  let drawnLayout='';
  function measure() {
    const bounds=canvas.getBoundingClientRect();
    const occupied=panels.map(node=>{
      const r=node.getBoundingClientRect();
      return {x:r.x-bounds.x,y:r.y-bounds.y,w:r.width,h:r.height};
    });
    const key=JSON.stringify([canvas.width,canvas.height,centerX,centerY,scale,innerWidth,
      sheet.offsetHeight,holder.clientWidth,holder.clientHeight,occupied]);
    return {occupied,key};
  }
  function inspect(x,y) {
    const a=centerX+(x-width/2)/scale, b=centerY+(y-height/2)/scale;
    if (a<0 || a>=w || b<0 || b>=h) {detail.textContent='Outside this region. Switch places for another map.';return;}
    g.save();
    g.resetTransform();
    const restricted = protectedWater && g.isPointInPath(protectedWater,a,b,'evenodd');
    const water = g.isPointInPath(coast,a,b,'evenodd');
    g.restore();
    if (restricted) {detail.textContent='Mapped restriction. Check official boundaries and current rules.';return;}
    if (!water) {detail.textContent='Outside mapped water. Shorelines are approximate.';return;}
    const match=nearLine(shown,a,b,10/scale);
    const text=match?'Nearby contour ≈ '+depthLabel(match.metres)+'. ':'';
    if (!colors.length) {detail.textContent=text+(heat?'No habitat match in this survey.':'Seafloor shading shows relative depth.');return;}
    const notes=[];
    for (const key of available) {
      const matches=habitat[key];
      for (let k=0;k<matches.length;k+=4) {
        const [left,top,n,rank]=matches.slice(k,k+4);
        if (b>=top && b<top+2 && a>=left && a<left+n*2) {
          notes.push((rank===2?'Mostly ':'Some ')+(key==='rock'?'rocky':'soft')+' bottom.');
          break;
        }
      }
    }
    detail.textContent=text+(notes.join(' ') || 'No survey match here. Fish presence is unknown.');
  }
  const distance=()=>{const [a,b]=[...pointers.values()];return Math.hypot(a.x-b.x,a.y-b.y);};
  canvas.onpointerdown=e=>{
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId,{x:e.offsetX,y:e.offsetY});
    dragged=pointers.size>1;
  };
  canvas.onpointermove=e=>{
    const old=pointers.get(e.pointerId);
    if(!old)return;
    const before=pointers.size===2?distance():null;
    const x=e.offsetX,y=e.offsetY;
    if (!dragged && Math.hypot(old.x-x,old.y-y)<4) return;
    dragged=true;
    pointers.set(e.pointerId,{x,y});
    if(before) {
      const [a,b]=[...pointers.values()];
      setScale(distance()/before,(a.x+b.x)/2,(a.y+b.y)/2);
    } else position(centerX+(old.x-x)/scale,centerY+(old.y-y)/scale);
  };
  // Always finish at the exact camera position with the latest detail tiles.
  canvas.onpointercancel=canvas.onlostpointercapture=e=>{
    if(pointers.delete(e.pointerId) && dragged)render();
  };
  canvas.onpointerup=e=>{
    pointers.delete(e.pointerId);
    if (!dragged) inspect(e.offsetX,e.offsetY);
    else render();
  };
  canvas.onwheel=e=>{e.preventDefault();setScale(e.deltaY<0?1.25:.8,e.offsetX,e.offsetY);};
  canvas.onkeydown=e=>{
    const offset={ArrowUp:[0,-1],ArrowDown:[0,1],ArrowLeft:[-1,0],ArrowRight:[1,0]}[e.key];
    if (offset) position(centerX+70*offset[0]/scale,centerY+70*offset[1]/scale);
    else if (['+','=','-','0'].includes(e.key)) zoom(e.key==='0'?'reset':e.key==='-'?'out':'in');
    else return;
    e.preventDefault();
  };
  const observer=new ResizeObserver(resize);
  observer.observe(canvas);
  observer.observe(sheet);
  observer.observe(holder);
  // On a direct map visit the desktop launcher can arrive after the chart.
  const watchLauncher=()=>{
    const opener=document.querySelector('.friend-launch');
    if(!opener)return;
    pending.disconnect();
    panels.push(opener);
    observer.observe(opener);
  };
  const pending=new MutationObserver(watchLauncher);
  pending.observe(document.body,{childList:true});
  watchLauncher();
  resize();
  return {zoom,dispose(){
    disposed=true;observer.disconnect();pending.disconnect();cancelAnimationFrame(frame);
    activeTiles.clear(ctx.view!=='map');
  }};
}
