import {html} from '../../public/ui.js';
import {wording,validCredit} from '../../worker/chat-permission.mjs';

export const eligibility=()=>html`<label class="buddy-eligible">
  <input type="checkbox" name="eligible"><span>Optional for ID. ${wording.eligible}</span></label>`;
export const invite=()=>html`<article class="buddy-invitation">
  <strong>That’s a beauty!</strong>
  <p>Mind if we feature this catch on SkipperCast’s socials?</p>
  <div class="buddy-actions">
    <button type="button" data-buddy="yes">Yes</button>
    <button type="button" data-buddy="no">No thanks</button>
  </div></article>`;

export function permission(jpeg,grant){
  return html`<form class="buddy-permission" autocomplete="off">
    <header><h2 tabindex="-1">Feature this catch?</h2><p>Optional · Private review first</p></header>
    <div><img alt="The exact photo for review" src="data:image/jpeg;base64,${jpeg}">
      <p>${wording.license}</p></div>
    <p>${wording.remove} <a href="https://skippercast.com/privacy" target="_blank" rel="noreferrer">Privacy</a></p>
    <p>Your submission number<br><strong>${reference(grant)}</strong></p>
    <label><input type="checkbox" name="own" required><span>${wording.own}</span></label>
    <label><input type="checkbox" name="adult" required><span>${wording.adult}</span></label>
    <label><input type="checkbox" name="agreed" required><span>${wording.agreed}</span></label>
    <label for="buddy-credit">Credit · Optional</label>
    <input id="buddy-credit" type="text" name="credit" placeholder="First name or @handle" maxlength="31" autocomplete="off">
    <small>Leave blank for no credit. Nothing posts automatically.</small>
    <div class="buddy-actions"><button type="submit">Submit for review</button>
      <button type="button" data-buddy="no">Cancel</button></div>
  </form>`;
}

const takedown='Keep it. To have the photo taken down, email hello@skippercast.com with that number.';

// The public reference precedes the expiry and signature. A lost reply can
// follow a successful save, so give the guest a way to request removal even
// then. Never display the grant or resend an uncertain submission.
const reference=grant=>typeof grant==='string' && grant.match(/^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\./)?.[1];

export async function confirm(request,form,share){
  const fields=new FormData(form);
  const credit=String(fields.get('credit')??'').trim().normalize('NFC');
  if(!validCredit(credit)){
    const field=form.elements.namedItem('credit');
    field.setCustomValidity('Use just a first name, an @handle, or leave it blank.');
    field.oninput=()=>field.setCustomValidity('');
    field.reportValidity();
    return {retry:true};
  }
  const data={credit,version:wording.version,photo:share.jpeg,grant:share.grant};
  for(const field of ['own','adult','agreed']){
    if(fields.get(field)!=='on')return {retry:true};
    data[field]=true;
  }
  const id=reference(share.grant);
  const res=await request('submit',{'Content-Type':'application/json'},JSON.stringify(data));
  if(res?.status===201){
    const result=await res.json().catch(()=>null);
    if(id && result?.id===id)return {note:'Thanks. Your photo is in private review. Nothing posts automatically. Your submission number is '+id+'. '+takedown};
  }
  if(res?.status===410)return {note:'The permission form expired. This submission wasn’t saved.'};
  return {note:'I couldn’t confirm the submission. It may already be in private review. Please don’t resend. Nothing posts automatically. Your submission number is '+id+'. '+takedown};
}

export const matches=offer=>offer?.version===wording.version && !!reference(offer.grant);
