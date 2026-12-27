// The signed-in person's terms tick (server/terms.ts).
import {Hono} from 'hono';
import {acceptTerms,termsAccepted,termsOn} from '../terms.ts';
import {body,json} from '../http.ts';
import {TRIP_TERMS} from '../../web/trip-page-terms.ts';
import type {AppEnv} from '../env.ts';

export const terms=new Hono<AppEnv>();
// Without final terms there is nothing to read here and nothing to accept.
terms.use('/api/terms',async(c,next)=>termsOn(c.env)?next():json({error:'Not found'},404));
terms.get('/api/terms',async c=>json({accepted:await termsAccepted(c.env,c.var.owner),version:TRIP_TERMS.version}));
terms.post('/api/terms',async c=>{
  const {version,lang}=await body(c.req.raw,1024);
  // An older page shows older words: its tick is not one on these.
  if(version!==TRIP_TERMS.version)return json({error:'The terms have changed. Reload this page to read them.'},409);
  await acceptTerms(c.env,c.var.owner,lang==='es'?'es':'en');
  return json({accepted:true},201);
});
