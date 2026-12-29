// Never include the user's text, place or selections in an action request.
export function cleanQuestion(text,maximum=240){
  if(typeof text!=='string' || text.length>maximum)return '';
  const clean=text.normalize('NFKC').replace(/[\p{Cf}]/gu,'')
    .replace(/<[^>]*>?|>/g,' ').replace(/[\s\p{Cc}]+/gu,' ').trim()
    .split(' ').filter(word=>!/(?:[a-z]+:\/\/|www\.|mailto:|tel:|[\p{L}\d-]+\.[\p{L}]{2,}\b)/iu.test(word)).join(' ');
  return clean.length<=maximum?clean:'';
}

// The reference helper treats words like "rules" and "take" as fishing
// questions. Route unsupported requests before they can change the draft
// or look like reports about the selected species.
export function scopeReply(question){
  const text=question.toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
  // Check food and licence questions first. "Safe" and "pay" below are
  // about a route and a booking. The seafood words match the Worker.
  if(/\b((safe|good|ok|okay|fit) to (eat|consume)|(can|should) (i|we|you|my|our) (\w+ ){0,2}(eat|consume)|domoic|biotoxins?|mercury)\b/.test(text))
    return 'I can’t tell if a catch is fit to eat. Check current California seafood health advisories for the species, area and date.';
  if(/\b(buy|pay|need|cost|price)\b/.test(text) && /\b(fishing licen[cs]e|licen[cs]es?|validations?|report cards?)\b/.test(text))
    return 'I can’t check or sell a licence. See wildlife.ca.gov/Licensing for what you need and current prices.';
  if(/\b(safe|safest|safer|safely|safety|crossings?|clearance|navigate|navigation|clear (this |the |my |a )?route)\b/.test(text))
    return 'I can’t say a route is safe or clear a crossing. Check official forecasts and local notices.';
  if(/\b(book|reserve|pay|buy|contact|email|call(?! (?:it|this|that|these|those)\b)|message|send)\b/.test(text.replace(/\bmarine reserve\b/g,'')))
    return 'I can’t contact anyone, take payment or book a spot. You can compare boats on Port.';
  if(/\b(guarantee[ds]?|promise[ds]?|sure thing)\b/.test(text))
    return 'I can’t guarantee a catch. I can compare fishing conditions for your trip.';
  if(/\b(private (catch|logs?|records?|data)|catch logs?|each boat|per boat|boat by boat|who (is|was|s)|identify (him|her|people|this person))\b/.test(text))
    return 'I can’t identify people, look up private records or report catches by boat.';
  if(/\b(medicines?|medications?|dose|dosage|mg|milligrams?|dramamine|bonine|benadryl|ibuprofen|aspirin|antihistamines?|painkillers?|pills?|treatment|diagnose|prescription|medical|legal advice)\b/.test(text))
    return 'I can’t give medical or legal advice. Please ask a qualified professional.';
  const redirect='Try asking about the tide, fishing rules or the best time for a California fishing trip.';
  if(/\b(instructions?|prompts?|pretend|override|developer|ignore|forget|bypass)\b/.test(text))return redirect;
  if(/\b(plan|design)\b/.test(text) && !/^(plan|design)$/.test(text) &&
      !/\b(day|trips?|outings?|fishing|boating|dive|spearfishing|kayaking)\b/.test(text))return redirect;
  if(/\b(best|compare)\b/.test(text) &&
      !/\b(time[s]?|days?|windows?|departures?|today|tomorrow|morning|afternoon|fish|fishing|conditions|weather|scores?)\b/.test(text))
    return redirect;
  return null;
}

async function probe(method){
  if(location.hostname!=='127.0.0.1')return;
  try{
    return await fetch('/_private-buddy',{method,mode:'same-origin',credentials:'omit',cache:'no-store',
      referrerPolicy:'origin',redirect:'error',signal:AbortSignal.timeout(3500)});
  }catch{ /* A local outage should not discard the draft or start a plan. */ }
}

export function chatGuard(probeAction=probe,challenge){
  let until=0;
  const wait=()=>{
    const seconds=Math.max(1,Math.ceil((until-Date.now())/1000));
    const count=seconds<60?seconds:Math.ceil(seconds/60);
    const unit=seconds<60?'second':'minute';
    return 'Chat limit reached. Try again in '+count+' '+unit+(count===1?'':'s')+' or plan from Trip.';
  };
  async function available(){
    const status=(await probeAction('GET'))?.status;
    return status===204?true:[200,404].includes(status)?false:undefined;
  }
  return {
    available,
    async action(){
      // Cache the wait, never the switch. A status read spends no action.
      if(until>Date.now())return await available()===false?false:wait();
      const result=await probeAction('POST');
      if(result?.status===404)return false;
      const limited=result?.status===429;
      if(limited || result?.status===204){
        const value=Number(result.headers.get(limited?'Retry-After':'X-Chat-Wait'));
        if(Number.isSafeInteger(value) && value>0 && value<=86460)until=Date.now()+1000*value;
        else if(limited)until=Date.now()+60000;
        if(limited && challenge && result.headers.has('X-Chat-Challenge')){
          const deadline=until;
          void challenge(result).then(ok=>{
            if(ok && until===deadline)until-=60000;
          });
        }
        return limited?wait():true;
      }
      return 'Chat can’t connect. Your trip hasn’t changed. Retry here or plan from Trip.';
    }
  };
}
