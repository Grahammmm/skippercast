import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveReportBinding,type ManagedReportContext} from '../../packages/coast/src/state/report-binding.ts';
import {nearshoreAt,nearshoreSampleLabel,clock} from '../../packages/coast/src/presentation.ts';
import {slo} from '../../packages/coast/src/counties.ts';
const now=new Date(),start=Math.floor(now.getTime()/3600000)*3600000;
function context(patch:Partial<ManagedReportContext>={}):ManagedReportContext{return {regionId:'morro-bay',point:{latitude:35.35,longitude:-120.9},localAreas:[{id:'estero-bay',bounds:[-121.05,35.32,-120.78,35.47]},{id:'avila',bounds:[-120.85,35.05,-120.67,35.21]}],localId:'estero-bay',profile:'boat',target:'lingcod',at:new Date(start),...patch};}
test('local report binding requires the canonical package and original containing local bounds',()=>{
 assert.deepEqual(resolveReportBinding(context()),{areaId:'central',localAreaId:'estero-bay'});
 assert.deepEqual(resolveReportBinding(context({point:{latitude:35.16,longitude:-120.76},localId:'avila'})),{areaId:'south',localAreaId:'avila'});
 assert.deepEqual(resolveReportBinding(context({regionId:'cambria-san-simeon',point:{latitude:35.6,longitude:-121.1},localId:'san-simeon',localAreas:[{id:'san-simeon',bounds:[-121.5,35.49,-120.92,35.75]}]})),{areaId:'north',localAreaId:'san-simeon'});
 for(const patch of [{regionId:'monterey-point-sur'},{regionId:'constructor'},{localId:'avila'},{localId:'missing'},{localId:''},{localAreas:[]},{point:{latitude:36,longitude:-121}},{localAreas:[{id:'estero-bay',bounds:[-200,0,200,90]}]}])assert.equal(resolveReportBinding(context(patch)),null);
});
test('without explicit local identity, overlap uses the smallest reviewed containing area',()=>{
 const c=context({localId:null,localAreas:[{id:'cayucos',bounds:[-121.2,35,-120.6,35.6]},{id:'estero-bay',bounds:[-121,35.3,-120.8,35.4]}]});assert.equal(resolveReportBinding(c)?.localAreaId,'estero-bay');assert.equal(c.localAreas[0].id,'cayucos');
});
test('nearshore sampling never extends before first or after last valid model frame',()=>{
 const site={id:'fixture-cdip',name:'Fixture CDIP point',areaId:'central',lat:35.35,lon:-120.9,sourceId:'cdip',issuedAt:now.toISOString(),fetchedAt:now.toISOString(),hours:[{at:new Date(start+3*3600000).toISOString(),waveFt:1.2,periodS:11,directionDeg:300,qualityFlag:null,secondaryFlag:null},{at:new Date(start+6*3600000).toISOString(),waveFt:1.4,periodS:12,directionDeg:300,qualityFlag:null,secondaryFlag:null}],url:'https://example.com/cdip',kind:'forecast' as const,availability:'available' as const,freshness:'current' as const,temporalResolutionMinutes:180,waterDepthM:null,depthDatum:'nominal',directionConvention:'from degrees true' as const,modelInputCycleAt:null,validThrough:new Date(start+6*3600000).toISOString()};
 assert.equal(nearshoreAt(site,new Date(start+2*3600000).toISOString()),undefined);assert.equal(nearshoreAt(site,new Date(start+7*3600000).toISOString()),undefined);assert.equal(nearshoreAt(site,new Date(start+3*3600000).toISOString()),site.hours[0]);assert.equal(nearshoreAt(site,new Date(start+6*3600000).toISOString()),site.hours[1]);
 const sample=nearshoreAt(site,new Date(start+4*3600000).toISOString());assert.equal(sample,site.hours[0]);assert.equal(sample?.at,site.hours[0].at);assert.equal(nearshoreAt({...site,validThrough:new Date(start+4*3600000).toISOString()},new Date(start+5*3600000).toISOString()),undefined);assert.equal(nearshoreAt({...site,hours:[]},now.toISOString()),undefined);
 const label=nearshoreSampleLabel(site,sample,slo.timezone);assert.match(label,/3h model sampling/);assert.ok(label.includes(clock(site.hours[0].at,slo.timezone,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'})));
});
