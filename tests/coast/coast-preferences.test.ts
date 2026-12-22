import test from 'node:test';
import assert from 'node:assert/strict';
import {browserPreferences,saveBrowserPreferences,readPreferences,preferenceHeader,forgetPreferenceHeader,homeURL,type HomePreferences} from '../../packages/coast/src/coast3d/preferences.ts';
const home:HomePreferences={v:1,place:'avila',mode:'spear'};
test('preference cookie is bounded to known sites and methods; malformed and obsolete cookies restart setup',()=>{
 assert.equal(readPreferences(''),null);
 const header=preferenceHeader(home,true);assert.deepEqual(readPreferences('other=keep; '+header),home);
 assert.match(header,/Path=\/; Max-Age=31536000; SameSite=Lax; Secure$/);
 assert.doesNotMatch(preferenceHeader(home,false),/Secure/);
 for(const value of [null,{...home,v:2},{...home,place:'unknown'},{...home,mode:'commercial'},{...home,place:'<script>'}])assert.equal(readPreferences('skippercast_home='+encodeURIComponent(JSON.stringify(value))),null);
 assert.equal(readPreferences('skippercast_home=%FF'),null);assert.match(forgetPreferenceHeader(true),/Max-Age=0/);
 assert.throws(()=>preferenceHeader({...home,place:'unknown'},true));
 const extra={...home,email:'not-kept',location:'not-kept'};assert.deepEqual(readPreferences('skippercast_home='+encodeURIComponent(JSON.stringify(extra))),home);assert.doesNotMatch(preferenceHeader(extra,true),/email|location/);
});
test('bare return visits use saved home; shared links override this visit without mutating saved preferences',()=>{
 const url=homeURL(new URL('https://example.com/'),home);assert.equal(url.search,'?place=avila&profile=spear');assert.deepEqual(home,{v:1,place:'avila',mode:'spear'});
 const shared=homeURL(new URL('https://example.com/?place=carmel&profile=boat&species=lingcod&perspective=2d'),home);assert.equal(shared.search,'?place=carmel&profile=boat&species=lingcod&perspective=2d');
 assert.equal(homeURL(new URL('https://example.com/?area=north'),home).search,'?area=north&profile=spear');
 const reset=homeURL(new URL('https://example.com/?day=2020-01-01&hour=old&species=lingcod#old'),home,true);assert.equal(reset.search,'?place=avila&profile=spear');assert.equal(reset.hash,'');
});
test('blocked or throwing browser cookie storage permits session use and never falsely claims persistence',()=>{
 const blocked={get cookie(){return '';},set cookie(_:string){}};assert.equal(saveBrowserPreferences(blocked,home,true),false);assert.equal(browserPreferences(blocked),null);
 const denied={get cookie():string{throw Error('blocked');},set cookie(_:string){throw Error('blocked');}};assert.equal(saveBrowserPreferences(denied,home,true),false);assert.equal(browserPreferences(denied),null);
 const available={cookie:''};assert.equal(saveBrowserPreferences(available,home,true),true);assert.deepEqual(browserPreferences(available),home);
});
