import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {getRegion,setRegion} from '../dist/region.js';
import {regulationState,validRegulations} from '../web/regs.ts';

const region=JSON.parse(readFileSync(new URL('../regions/fort-bragg-point-arena/region.json',import.meta.url)));
const reviewed=JSON.parse(readFileSync(new URL('../dist/data/regulations-mendocino.json',import.meta.url)));
const now=Date.parse('2026-09-24T18:00:00Z');

function matchedFixture(){
  const data=structuredClone(reviewed);
  data.reviewed_at=new Date(now-3600000).toISOString();
  data.rules_review_status='reviewed';
  for(const [id,source] of Object.entries(data.sources)){
    source.approved_content_sha256='a'.repeat(64);
    data.checks[id]={url:source.url,normalization:source.normalization,status:'unchanged',
      source_status:'ok',content_sha256:'a'.repeat(64),data_retrieved_at:new Date(now).toISOString()};
  }
  return data;
}

test('Mendocino 2026 seasons and regional limits stay distinct from Northern and San Francisco',()=>{
  const previous=getRegion();
  try{
    setRegion(region);
    const data=matchedFixture();
    assert.ok(validRegulations(data,region));
    assert.equal(regulationState(data,'reef',region,now,'2026-09-24').status,'open');
    assert.match(data.species.rockfish.details[0],/2 vermilion\/sunset/);
    assert.equal(regulationState(data,'salmon',region,now,'2026-09-24').status,'closed');
    assert.equal(regulationState(data,'dungeness',region,now,'2026-09-24').status,'closed');
    // CDFW Dec 14, 2026: Cape Mendocino to Ten Mile SMR opened that day, so the whole area is open from then, traps barred until Jan 2.
    assert.equal(regulationState(data,'dungeness',region,now,'2026-11-08').status,'closed');
    assert.equal(regulationState(data,'dungeness',region,now,'2026-12-14').status,'restricted');
    assert.match(regulationState(data,'dungeness',region,now,'2027-01-01').reason,/may not be set or fished until 8:01 a\.m\. on Jan 2, 2027/);
    assert.equal(regulationState(data,'pacific-halibut',region,now,'2026-11-16').status,'closed');
    assert.equal(regulationState(data,'halibut',region,now,'2026-09-24').status,'open');
    assert.match(data.species.halibut.details.join(' '),/south of Point Arena/);
    data.checks['rules-mendocino'].status='changed';
    assert.equal(regulationState(data,'reef',region,now,'2026-09-24').status,'unknown');
  }finally{setRegion(previous);}
});

test('loss of Mendocino legal approval withholds an opening',()=>{
  const previous=getRegion();
  try{
    setRegion(region);
    const unreviewed=structuredClone(reviewed);
    unreviewed.rules_review_status='content-needs-review';
    assert.equal(regulationState(unreviewed,'reef',region,now,'2026-09-24').status,'unknown');
  }finally{setRegion(previous);}
});
