// The reader accepts only this region's pre-projected, estimated contour parts.
// Distinct input parts never join. Source metres or feet stay attached to each.
const order=(a,b)=>Number(b.index)-Number(a.index) || a.minzoom-b.minzoom || b.points.length-a.points.length;
export function decodeDepth(pack,manifest) {
  if (!pack || pack.id!==manifest.id || !pack.frame?.every((v,i)=>v===manifest.frame[i]) ||
      pack.frame.length!==4 || !['ft-v3','m-v1'].includes(pack.set) ||
      pack.units!==(pack.set==='m-v1'?'m':'ft') || !pack.strokes?.length || !Array.isArray(pack.sources) ||
      !/^[a-f0-9]{64}$/.test(pack.sourceSHA) || (pack.set==='m-v1')!==(pack.id==='morro-bay') ||
      pack.sources.some(s=>!s.credit || !s.id || !s.datum || !s.url?.startsWith('https://'))) throw Error('Wrong depth layer');
  const parts=[];
  for (const [value,minzoom,index,source,encoded] of pack.strokes) {
    if (!Number.isInteger(value)||value<1||!Number.isInteger(minzoom)||minzoom<8||minzoom>manifest.max+1 ||
        !Number.isInteger(source)||!pack.sources[source]||![0,1].includes(index)||!encoded ||
        pack.units==='m' && (value>90 || value>10 && value%5!==0)) throw Error('Unknown level');
    const data=atob(encoded);
    let pos=0,x=0,y=0;
    const read=()=>{
      let n=0;
      for (let s=0;s<=28;s+=7) {
        const byte=data.charCodeAt(pos++);
        if (!Number.isFinite(byte))break;
        n|=(byte&127)<<s;
        if (byte<128)return n;
      }
      throw Error('Truncated line');
    };
    const change=()=>{const n=read();return (n>>>1)^-(n&1);};
    while (pos<data.length) {
      const n=read();
      if (n<2 || n*2>data.length-pos)throw Error('Invalid line length');
      const points=new Float32Array(n*2);
      let west=Infinity,east=-Infinity,north=Infinity,south=-Infinity;
      for (let j=0;j<points.length;j+=2) {
        const a=(x+=change())/128, b=(y+=change())/128;
        if(a< -5||a>pack.frame[2]+5||b< -5||b>pack.frame[3]+5) throw Error('Unregistered depths');
        points[j]=a;points[j+1]=b;
        west=Math.min(west,a);east=Math.max(east,a);north=Math.min(north,b);south=Math.max(south,b);
      }
      const metres=pack.units==='m'?value:value*.3048;
      parts.push({points,west,east,north,south,minzoom,index:!!index,metric:pack.units==='m',metres,source});
    }
  }
  return parts.sort(order);
}

export function depthLabel(metres) {
  return Math.round(metres/.3048)+' ft';
}

// Labels share the same geometry as the visible line. Keep them clear of
// land, port pins, the mobile key and the zoom controls.
function safe(x,y,view) {
  const {width,height,avoid,panel,wide}=view;
  if(x<48 || x>width-48 || y<54 || y>height-(wide?56:panel+62))return false;
  if(wide && x<466 && y>height-panel-78)return false;
  if(y<188 && x>width-100)return false;
  return avoid.every(([u,v])=>Math.abs(u-x)>115 || Math.abs(v-y)>42);
}

// A normal draw does both jobs. For a drag, first stroke the padded area
// alone. A null drawing context then collects only the current on-screen
// labels and the original survey parts used to inspect the chart.
export function paintDepth(g,lines,view,pathsOnly=false) {
  const {scale,left,top,width,height,water}=view;
  const right=left+width/scale, bottom=top+height/scale, zoom=Math.log2(scale)+11;
  const visible=[],suggestions=new Map();
  const major=g && new Path2D(),minor=g && new Path2D();
  const spacing=Math.max(3,Math.min(18,3*2**(12-zoom)));
  for(const part of lines) {
    const {points:p,metres,west,east,north,south,minzoom}=part;
    // Across a bay, keep index labels 10 m apart. Keep the source's major
    // intervals for native feet. At harbor scale label every 5 m.
    const step=zoom<11.5?20:zoom<12.5?10:5;
    const metric=part.metric;
    const index=part.index && (!metric || metres%step===0);
    if(metric && zoom<12.5 && !index)continue;
    if (east<left || west>right || south<top || north>bottom || Math.floor(zoom+.02)<minzoom ||
        Math.hypot(east-west,south-north)*scale<spacing) continue;
    const trace=index?major:minor;
    let count=0,run=0;
    trace?.moveTo(p[0],p[1]);
    for(let i=2;i<p.length;i+=2) {
      trace?.lineTo(p[i],p[i+1]);
      if(pathsOnly)continue;
      const x=(p[i]-left)*scale,y=(p[i+1]-top)*scale;
      if (x<0 || x>=width || y<0 || y>=height){run=0;continue;}
      run+=Math.hypot(p[i]-p[i-2],p[i+1]-p[i-1])*scale;
      count++;
      if (!index || run<3.5 || !safe(x,y,view) || !water(p[i],p[i+1]))continue;
      const options=suggestions.get(metres) || [];
      const j=Math.max(0,i-6),k=Math.min(p.length-2,i+6);options.push({x,y,metres,angle:Math.atan2(p[k+1]-p[j+1],p[k]-p[j])});
      suggestions.set(metres,options);
      run=0;
    }
    if(count) visible.push(part);
  }
  if(!g)return {visible,suggestions};
  g.save();g.lineJoin='round';g.lineCap='round';
  for(const [path,bold] of [[minor,false],[major,true]]){
    g.lineWidth=(bold?2.4:1.5)/scale;
    g.strokeStyle=bold?'#f0ffffa6':'#f0ffff70';
    g.stroke(path);
    g.lineWidth=(bold?1.13:.68)/scale;
    g.strokeStyle=bold?'#083951c9':'#12446294';
    g.stroke(path);
  }
  g.restore();
  return {visible,suggestions};
}

export const overlap=(a,b,gap=4)=>a.x<b.x+b.w+gap && b.x<a.x+a.w+gap && a.y<b.y+b.h+gap && b.y<a.y+a.h+gap;

export function labelDepth(g,suggestions,view) {
  const labels=[];
  g.save();
  g.font='750 11.5px DM, sans-serif';g.textBaseline='middle';g.textAlign='center';
  g.lineJoin='round';g.lineWidth=3.8;
  // Space labels along the chart. A quiet halo cuts a short break through the
  // line without another floating card. Use the full rotated collision box.
  const interval=10;
  const groups=[...suggestions.entries()].sort(([a],[b])=>Number(a%interval!==0)-Number(b%interval!==0) || a-b);
  for (const [depth,group] of groups) {
    const text=depthLabel(depth);
    const length=g.measureText(text).width+8;
    let best=null,score=Infinity;
    for (const {x,y,angle,metres} of group) {
      if (labels.some(b=>Math.hypot(b.x-x,b.y-y)<85 || Math.abs(b.metres-depth)<6))continue;
      const a=Math.abs(Math.cos(angle)),b=Math.abs(Math.sin(angle));
      const w=a*length+b*18,h=b*length+a*18;
      const rect={x:x-w/2,y:y-h/2,w,h};
      if (view.occupied.some(r=>overlap(rect,r,9)))continue;
      const band=(Math.round(depth/10)*3)%5;
      const effort=Math.abs(y-view.height*(.18+band*.125))+Math.abs(x-view.width*.44)*.24;
      if (effort<score){best={x,y,angle,metres,rect,text};score=effort;}
    }
    if (!best)continue;
    labels.push(best);
    view.occupied.push(best.rect);
    g.save();g.translate(best.x,best.y);
    g.rotate(Math.abs(best.angle)>Math.PI/2?best.angle+Math.PI:best.angle);
    g.strokeStyle='#e8faf2ea';g.strokeText(text,0,0);
    g.fillStyle='#0b3952';g.fillText(text,0,0);
    g.restore();
    if(labels.length===(view.wide?8:5))break;
  }
  g.restore();
  return labels;
}

export function nearLine(visible,x,y,tolerance) {
  let best=null;
  for (const line of visible) {
    if(x<line.west-tolerance || x>line.east+tolerance || y<line.north-tolerance || y>line.south+tolerance) continue;
    const p=line.points;
    for(let i=2;i<p.length;i+=2) {
      const dx=p[i]-p[i-2],dy=p[i+1]-p[i-1];
      const a=x-p[i-2],b=y-p[i-1];
      const t=Math.max(0,Math.min(1,(a*dx+b*dy)/(dx*dx+dy*dy || 1)));
      const distance=Math.hypot(a-t*dx,b-t*dy);
      if (distance<tolerance){best=line;tolerance=distance;}
    }
  }
  return best;
}

export function sampledDepths(pack) {
  const samples=new Map();
  if(!pack.samples)return samples;
  const src=pack.sources[pack.samples.source];
  const raw=atob(pack.samples.cells);
  if(pack.id!=='morro-bay'||src?.id!=='usgs-coned-ca-8657'||raw.length%4)throw Error('Bad sample source');
  for(let i=0;i<raw.length;i+=4) {
    const value=raw.charCodeAt(i)+raw.charCodeAt(i+1)*256+raw.charCodeAt(i+2)*65536+raw.charCodeAt(i+3)*16777216;
    const ft=value&511,cell=value>>>9;
    if(ft<1||ft>295||cell>=pack.frame[2]*pack.frame[3]||samples.has(cell))throw Error('Misaligned depth');
    samples.set(cell,ft);
  }
  return samples;
}

// Keep only the current public survey. Changing species or time can happen
// before a service worker takes over. Reuse pending reads as well as results.
// A failed read can recover on the next visit, including after reconnecting.
function closeLines(pack,extra,manifest) {
  if(extra.id!==pack.id || extra.sourceSHA!==pack.sourceSHA || extra.window!==pack.window.digest ||
    extra.strokes?.length!==pack.more.count || !extra.strokes.every(row=>row[1]>=pack.more.minzoom))
    throw Error('Wrong close-up contours');
  return decodeDepth({...pack,strokes:extra.strokes},manifest);
}
export function surveyCache() {
  let current;
  return (id,load,picture)=>{
    if(!current || current.id!==id)current={id,reads:new Map(),tiles:new Map()};
    const {reads,tiles}=current;
    const once=(path,fn)=>{
      if(!reads.has(path))reads.set(path,fn().catch(err=>{reads.delete(path);throw err;}));
      return reads.get(path);
    };
    const read=path=>once(path,async()=>{
      const data=await load(path);
      if(data?.id!==id)throw Error('Mismatched area');
      return data;
    });
    const base='/rebuild-a/9ba2424af790d98fda2a/maps/'+id, chart=read(base+'.json');
    const depth=once('contours',async()=>{
      const [data,manifest]=await Promise.all([load('/rebuild-a/9ba2424af790d98fda2a/depth/'+id+'.json'),chart]);
      const lines=decodeDepth(data,manifest);
      const closer=data.more?()=>once('close',async()=>{
        const extra=closeLines(data,await load('/rebuild-a/9ba2424af790d98fda2a/depth/'+id+'-fine.json'),manifest);
        // Keep the original hit-test order when the two sets overlap.
        return lines.concat(extra).sort(order);
      }):null;
      return {lines,samples:sampledDepths(data),
        closer,minzoom:data.more?.minzoom,notes:{units:data.units,sources:data.sources,set:data.set,harbor:data.window?.count}};
    }).catch(()=>null);
    const backdrop=Promise.all([chart,once('art',()=>picture(base+'.webp')),read(base+'.habitat.json').catch(()=>null)]);
    return {backdrop,depth,tiles};
  };
}

// Retain decoded tiles for the current region, bounded independently of
// viewport size. Pending reads can outlive a switch between fishing groups.
const downloading=new WeakMap();
export function visibleTiles(tiles,picture,render) {
  const active=new Map();
  function release(url,cancel){
    const {pending}=active.get(url);
    active.delete(url);
    const job=downloading.get(pending);
    if(!job)return;
    job.readers.delete(active);
    // Let a completed read (or a new reader in this draw) win the race.
    if(cancel && !job.readers.size)queueMicrotask(()=>{
      if(!downloading.has(pending) || job.readers.size)return;
      if(tiles.get(url)===pending)tiles.delete(url);
      job.controller.abort();
    });
  }
  return {
    at(url){
      if(!active.has(url)) {
        if(!tiles.has(url)) {
          if(tiles.size>=100)tiles.delete(tiles.keys().next().value);
          const controller=new AbortController();
          const pending=picture(url,controller.signal);
          downloading.set(pending,{controller,readers:new Set()});
          tiles.set(url,pending);
        }
        const pending=tiles.get(url);
        const cell={pending,image:null};
        active.set(url,cell);
        downloading.get(pending)?.readers.add(active);
        pending.then(img=>{
          downloading.delete(pending);
          if(img && active.get(url)===cell){cell.image=img;render();}
        }).catch(()=>{
          downloading.delete(pending);
          if(tiles.get(url)===pending)tiles.delete(url);
        });
      }
      return active.get(url).image;
    },
    // Panning or zooming abandons cells. A layer change instead hands
    // pending images to the next view at the same position.
    keep(visible){for(const url of active.keys())if(!visible.has(url))release(url,true);},
    clear(leaving=false){for(const url of active.keys())release(url,leaving);}
  };
}
