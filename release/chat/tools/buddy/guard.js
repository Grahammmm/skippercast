// Never include the user's text, place or selections in an action request.
export function cleanQuestion(text,maximum=240){
  if(typeof text!=='string' || text.length>maximum)return '';
  const clean=text.normalize('NFKC').replace(/[\p{Cf}]/gu,'')
    .replace(/<[^>]*>?|>/g,' ').replace(/[\s\p{Cc}]+/gu,' ').trim()
    .split(' ').filter(word=>!/(?:[a-z]+:\/\/|www\.|mailto:|tel:|[\p{L}\d-]+\.[\p{L}]{2,}\b)/iu.test(word)).join(' ');
  return clean.length<=maximum?clean:'';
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
