import {trouble,mild} from './chat-words.mjs';
import {dangerous,figureOfSpeech,certain} from './chat-danger.mjs';
// Who needs help now, and what to tell them. The page and the Worker share it.
// No tools or user store.
const plain=value=>value.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu,'').toLowerCase()
  .replace(/[0134]/g,n=>({'0':'o','1':'i','3':'e','4':'a'})[n]).replace(/[^a-z]+/g,' ').trim();
export function question(value){
  if(typeof value!=='string' || value.length>500)return '';
  const text=value.normalize('NFKC').replace(/\p{Cf}/gu,'').replace(/<[^>]*>?|>/g,' ')
    .replace(/[\p{Cc}\s]+/gu,' ').trim().split(' ')
    .filter(w=>!/(?:[a-z]+:\/\/|www\.|mailto:|tel:|@|[\p{L}\d-]+\.[\p{L}]{2,}\b)/iu.test(w)).join(' ');
  return text.length<=500?text:'';
}

// The Coast Guard’s rescue center in Alameda, for all of California, day and night. From "24 hour Regional
// Contacts for Emergencies", read 2026-12-30:
// https://www.dco.uscg.mil/Our-Organization/Assistant-Commandant-for-Response-Policy-CG-5R/Office-of-Incident-Management-Preparedness-CG-5RI/US-Coast-Guard-Office-of-Search-and-Rescue-CG-SAR/RCC-Numbers/
export const coastGuard='(800) 246-7236';
const messages={
  emergency:['Call 911 now. On the water, call the Coast Guard on VHF channel 16 or '+coastGuard+'. I can’t call for help. Stay with someone if you can.',
    'Llama al 911 ahora. En el mar, llama a la Guardia Costera por el canal 16 de VHF o al '+coastGuard+'. No puedo pedir ayuda por ti.'],
  // Word for word from the Text Advisor (server/advisor/safety.ts), from
  // https://www.weather.gov/safety/ripcurrent-surviving. Keep them the same.
  rip:["If you're caught in a rip, relax and float. Don't fight it: it pulls you away from shore, not under. If able, swim parallel to shore until free, then angle back. Otherwise face shore, wave and shout for help. From shore: alert a lifeguard or, if none, call 911. Don't go in. Throw something that floats (NWS). I can't send help.",
    'Si te atrapa la corriente de resaca, relájate y flota. No luches: te aleja de la costa, no te hunde. Si puedes, nada paralelo a la playa para salir y vuelve en diagonal. Si no, mira a la costa, grita y agita un brazo. Desde la orilla: avisa al socorrista o, si no hay, llama al 911. No entres al agua. Lanza algo que flote (NWS). No puedo enviar ayuda.'],
};

// How people type it on a phone: no apostrophes, often no "help". Most come
// from the Text Advisor (server/advisor/safety.ts), so both products agree.
// When in doubt it counts: a wrong hit is an odd reply, a miss leaves someone
// in danger with a fishing answer.
const who='(?:he|she|someone|somebody|friend|buddy|partner|son|daughter|kid|child|husband|wife|dad|mom|father|mother|brother|sister|man|woman|guy|person|swimmer|diver|surfer|kayaker|passenger|deckhand|captain|skipper)';
const hull="(?:boat|skiff|vessel|ship|sailboat|kayak|canoe|panga|dinghy|raft|paddle ?board|float tube)(?: is|'?s| has| just| got)*";
const us="(?:i'?m|i am|i|we'?re|we are|we|were|he'?s|he is|she'?s|she is|they'?re|they are)(?: all| both| got| just| still| now)*";
const not="(?:can'?t|cannot|can not|don'?t|didn'?t|haven'?t|hasn'?t|isn'?t|won'?t|never|not)";
const shoal='(?:rocks?|reef|cliffs?|breakers|surf|jetty|breakwater)';
const any=(...parts)=>new RegExp(parts.join('|'));
const calling=any(
  String.raw`\bs\.?o\.?s\b|^\W*(?:capsized|stranded|help us|(?:please )?(?:we|i) need help)\W*$|\bsend (?:help|rescue|someone|a boat|the coast guard)\b|\boverbord\b|^\W*(?:help (?:pls|please)|(?:please|pls) help(?! (?:me|us)\b)|(?:please |pls )?help us(?! (?:find|choose|pick|plan|rig|catch|with|decide|figure|understand|get)\b))\b`,
  String.raw`\b(?:call|radio|get) (?:911|the coast g(?:ua|au)rd|an ambulance)\b|(?<!\bdo (?:i|we) )\bneed (?:(?:the )?coast g(?:ua|au)rd(?! (?:approved|sticker|licen[cs]e|inspection|number|app))|an ambulance|a medic|911|help (?:now(?! that)|fast|asap|right (?:now|away)|immediately))\b`,
  String.raw`\b(?:${us}|swimmer|diver|surfer|kayaker|boater)(?: is| are)? in (?:\w+ )?trouble\b(?! (?:with|for|if))`);
const peril=any(
  // The boat.
  String.raw`\b${hull} (?:going (?:down|under)(?! (?:to|the|for)\b)|flooding|filling (?:up|with water)|swamped|sank|(?:on|caught) fire|burning(?! (?:\w+ ){0,3}(?:fuel|gas|oil))|(?:rolled|flipped|tipped|turned) over|overturned|capsized)\b`,
  String.raw`\b(?:we|i)(?:'?ve| have| has| just)* capsized\b|\bwe(?:'?re| are) going (?:down|under)\b(?! (?:to|the|there|for|south|north|in|on|at|early|tomorrow)\b)|\bflipped\b.{0,40}\b(?:${not}|help|in the water)\b`,
  String.raw`\btaking on (?:\w+ ){0,4}water\b|\b(?:we|we'?re|are|boat|is) taking (?:in )?water\b(?! (?:temp|sample))|^\W*taking water\W*$|\bwater (?:in|filling|coming into) (?:the|our|my) (?:boat|hull|cockpit|cabin|kayak)\b(?!'| (?:ramp|launch|yard|slip))`,
  String.raw`\bwater(?:'?s| is| keeps)* (?:pouring|rushing|gushing) in\b|\b(?:boat|bilge|hull|pump|kayak)\b.{0,40}\bwater(?:'?s| is| keeps)* coming in\b|\b(?:hole|crack(?:ed)?)\b.{0,20}\b(?:hull|boat|kayak)\b.{0,40}\b(?:water|sink\w*|under)\b|\bhull (?:is )?(?:cracked|breached)\b`,
  String.raw`\bwaves? (?:\w+ )?(?:breaking|crashing|coming) (?:over|into) (?:the|our|my) (?:boat|bow|stern|transom|kayak|side)\b|\b(?:we|${hull}) (?:just |have |are )*(?:ran |run |hard )?aground\b`,
  String.raw`\b(?:engine(?: room)?|motor|outboard|cabin|bilge|galley)(?: is|'?s| has| just)* (?:on fire|caught fire|burning|flooding)\b|\bfire (?:on ?board|on (?:the|our|my) (?:\w+ )?boat|in the (?:engine|cabin|bilge|galley))\b|\bsmoke\b.{0,20}\b(?:from|in|out of) (?:the|our|my) (?:engine|cabin|bilge|motor|outboard|dash)\b`,
  // Someone in the water, hurt or missing.
  String.raw`\b${who}(?: just| has| got| was| is)* (?:fell|fallen|slipped|knocked|washed|swept|blown|thrown)(?: \w+)? (?:in(?:to)?|off|over|under)\b(?! (?:love|the habit|line|with|place)\b)|\b(?:knocked|washed|swept|threw) (?:\w+ )?${who} (?:in(?:to)?|off|over)\b`,
  String.raw`\b(?:fell|swept|washed|knocked|slipped) off (?:the|a|our|my|his|her|their) (?:boat|skiff|kayak|deck|jetty|pier|rocks?|cliff|breakwater)\b|\b(?:${who}|people)(?: is|'?s)? in the water\b|\bhelp\b.{0,30}\bin the water\b|\b(?:i'?m|i am) in the water and\b`,
  String.raw`\b(?:trouble|hard time|difficulty|struggling to|hardly|barely|stopped|${not}) breath(?:e|ing)\b|\bchest pains\b|\b(?:having|having had|might be|think it'?s) an? (?:heart attack|stroke|seizure|allergic reaction)\b|\bthroat (?:is )?(?:closing|swelling)\b`,
  String.raw`\b${who}(?: just| has| is|'?s| got)* (?:had a (?:heart attack|stroke|seizure)|collapsed(?! (?:his|her|the)\b)|fainted|passed out|knocked out|electrocuted)\b|\belectrocuted\b|\b(?:i|we)(?:'?m| am| are|'?re)? (?:about to |going to )?(?:pass(?:ing)? out|black(?:ing)? out)\b`,
  String.raw`\bbleeding (?:bad|badly|a lot|heavily|out)\b|\bstop (?:the )?bleeding\b|\blosing (?:\w+ ){0,3}blood\b|\bhypothermi[ac]\b|\bstop shivering\b|\b(?:has|have|got|getting) the bends\b|\b(?:is|started|${who}) choking\b(?! (?:the|on (?:the|that) price))|\bflames (?:in|on|under|coming|from)\b`,
  String.raw`\b(?:${us}|diver|buddy) (?:almost |nearly |ran |is )*out of air\b|\b(?:${us}|diver|buddy)(?: is)? (?:tangled|entangled|caught|stuck|trapped) (?:up )?in (?:\w+ )?(?:kelp|nets?|lines?|rope)\b|\b(?:shark|sea ?lion)\b.{0,10}\b(?:bit|attacked) (?:me|him|her|us|my (?:leg|arm|foot|hand|friend|buddy))\b`,
  String.raw`\b(?:${who}|he'?s|she'?s)(?: just| has| is|'?s)* (?:${not} (?:moving|responding(?! to)|responsive|waking up|wake up)|unresponsive|slumped|face ?down|pinned|crushed)\b|\bblack(?:ed|ing) out\b|\b(?:lying|floating) face ?down\b|\bbody (?:in the water|floating)\b`,
  String.raw`\bcan'?t feel (?:my|his|her) (?:legs?|arms?|hands?|fingers|feet|toes|face)\b|\b(?:my|his|her) (?:foot|leg|arm|hand|head)(?: is|'?s| got)* (?:stuck|trapped|crushed|pinned|caught)\b|\b(?:my|his|her) (?:lips|face|skin|tongue|throat)(?: is| are| went)* (?:\w+ )?(?:blue|numb|swelling|swollen|closing)\b`,
  String.raw`\b(?:pulling|pulled|dragging|dragged|sucked|held|holding) (?:me|him|her|us|them|my (?:\w+ )?${who}) under\b|\b(?:swallowing|breathing in) (?:\w+ )?water\b|\b(?:keep|keeping|keeps) (?:my|his|her) (?:head|face) (?:up|above)\b|\b(?:screaming|yelling|shouting|calling) for help\b|\bgoing to (?:drown|sink|capsize)\b`,
  String.raw`\b(?:pushing|blowing|pulling|slamming|driving|dragging|carrying|sweeping) (?:us|me|him|her|them) (?:\w+ )?(?:in(?:to)?|on(?:to)?|toward\w*|against|under|out)\b|\b(?:can'?t|cannot|too tired to|unable to) (?:get|swim|climb|paddle|make it) back(?! (?:in)?to (?:the |my )?(?:app|account|site|page|work)\b)\b`,
  String.raw`\b(?:boat|ship|ferry|jet ?ski|sailboat|yacht|whale|boom|lightning)(?: just)? (?:hit|ran into|rammed|ran over|struck) (?:us|me|him|her|our|my|the (?:mast|boat))\b|\bhit by (?:a |the )?(?:\w+ )?(?:boat|prop|propeller|jet ?ski|boom|lightning)\b|\bcoming (?:straight|right) (?:at|toward\w*) (?:us|me)\b|\babout to (?:hit (?:the |a )?(?:${shoal}|seawall|bridge|pier|dock)|crash|sink|capsize)\b`,
  String.raw`\b(?:boat|skiff|kayak|canoe|jet ?ski)(?:'s| is| went| got)+ (?:upside down|on its side)\b|\bsailboat (?:is )?on its side\b|\b${who} went (?:under|overboard|over the (?:side|rail))\b|\b(?:nobody|no one)(?: has|'?s)? (?:surfaced|come up|came up)\b|\bwaders?\b.{0,12}\b(?:filled|filling|full of water)\b|\bwater (?:is |'?s )?(?:\w+ )?up to (?:my|our|his|her) (?:waist|chest|neck)\b`,
  String.raw`\b(?:boat|skiff|kayak|we'?re|we are) sinkin\b|\bchest (?:hurts|is tight|feels tight)\b|\b(?:catch|get) (?:my|his|her|a) breath\b|\b(?:my|his|her) head above water\b|\bblood(?: is|'?s)? (?:pumping|gushing|everywhere|coming out|all over)\b|\bturning blue\b|\bw(?:on'?t|ont) wake up\b|\b(?:engine|engn|motor|motr) (?:died|dead|quit)\b.{0,20}\bdrift\w*\b.{0,20}\b${shoal}\b`,
  String.raw`\b(?:took|swept|knocked|washed|pulled) (?:my |our |the )?(?:\w+ )?${who} (?:off|out|away|under|down)\b|\bsmoke (?:is )?(?:filling|pouring)\b|\bwater (?:is )?coming in faster\b`,
  // Lost, cut off or carried away.
  String.raw`\b${us} (?:stranded|trapped|marooned|adrift|cut off|stuck on (?:the |a |some )?(?:${shoal}|sand ?bar|ledge|island))\b|^\W*(?:trapped|cut off) by the tide\b|\btide\b.{0,30}\b(?:trapped|cut (?:us|me) off)\b`,
  String.raw`\b(?:i'?m|i am|we'?re|we are|we got|i got|were)? ?lost (?:in (?:the |thick |heavy |this )*fog(?! bank)|at sea)\b|\b(?:i'?m|i am|we'?re|we are) lost\b.{0,20}\b(?:dark|fog\w*|out here|sea)\b|\bdon'?t know where (?:we|i|we'?re|i'?m) (?:are|am|at)\b|\bcan'?t (?:see|find) (?:the |our )?(?:harbor|shore|coast|land|way back)\b`,
  String.raw`\b(?:blown|blowing|pushed|pushing) (?:\w+ )?(?:out to sea|offshore)\b|\bdrift\w* out to sea\b|\b(?:kayak|canoe|paddle ?board|float tube)\b.{0,25}\bdrift\w* (?:away|offshore)\b`,
  String.raw`^\W*(?:socorro|auxilio)\b|\b(?:nos hundimos|nos estamos hundiendo|hombre al agua)\b`);
// Losing the engine, steering or anchor is an emergency once the boat is
// drifting, offshore or near rocks. "My engine died, any mechanics?" is not.
const helpless=any(String.raw`\b(?:engines?|motors?|outboard|steering|rudder)(?: is| are| has| just)* (?:died|dead|quit|failed|stalled|gone|broke|snapped|won'?t (?:start|turn over)|not starting)\b|\b(?:dead (?:engine|motor|battery)|no (?:engine|steering|power)|(?:without|with no) (?:power|steering|engine|an engine)|lost (?:power|steering|(?:the|our|my) (?:engine|motor|paddles?|rudder)))\b`,
  String.raw`\b(?:ran |run )?out of (?:gas|fuel)\b|\b(?<!(?:truck|car|trailer|reel) )(?:broke(?:n)? down|dead in the water)\b|\banchor\b.{0,12}\b(?:${not} hold\w*|dragging|let go)\b`);
const exposed=any(String.raw`\b(?:drift\w*|adrift|${shoal}|waves|offshore|miles? (?:out|off)|out to sea|no radio|stranded|help|fog|dark|current|seawall|bridge|waterspout|squall)\b`);
// Someone overdue may have left yesterday, so this one ignores the date.
const missing=any(String.raw`\b${not} (?:find|see|seen|spot|locate) (?:him|her|them|my (?:\w+ )?${who})\b|\b${who}(?: is|'?s| has| went| \w+){0,6} (?:missing|overdue|disappeared|vanished|(?:${not} (?:\w+ )?(?:com(?:e|ing) (?:back|up|home)|surfaced?|resurfaced?|returned|been back)))\b`);
// A scare that is plainly over is not a call for help: "we capsized near the
// jetty last year", "last summer my son fell off the boat", "how do I prevent
// hypothermia". The date or the "avoid" must belong to that one event. An old
// date anywhere else says nothing about the danger, so the event counts.
const ago='(?:last (?:week|month|year|season|summer|winter|spring|fall|trip|time)|(?:(?:a|one|two|three|four|five|ten|\\d+|(?:a )?few|a couple(?: of)?|some|many) )?(?:weeks?|months?|years?) ago)';
const start='(?:^|[.,;!?] ?)';
const subject='(?:i|we|he|she|they|it|my|our|his|her|the|a)';
const happened=/\b(?:\w+ed|ran|sank|went|fell|fallen|got|caught|had|bit|hit|broken?|died|quit|lost|swept|thrown|blown)\b/;
const going=/\b(?:is|are|am|\w+ing|\w+'(?:s|re|m|t))\b/;
const today=/\b(?:again|still|now|help|hurry|we're|(?:we|they) are|(?:he|she) is|(?:he|she)'s|i'?m|i am|can'?t|cannot|(?:have|has|'?ve) been)\b/;
const datedAfter=new RegExp(`^(?: (?:at|near|off|by|in|into|on|over|out|outside|inside|from|around|the|our|my|his|her|a|\\d+)(?: (?!(?:i|we|he|she|they|it|was|were|had|has|and|but|\\w+ed|\\w+ing)\\b)[\\w'-]+){0,4})? ${ago}(?=$|[.,;!?]| (?!${subject}\\b))`);
const datedBefore=new RegExp(`${start}${ago},?(?: (?:i|we|my|our|a|the|one|got|had|both|all|${who})){0,3}$`);
const avoided=new RegExp(`${start}(?:[^.,;!?]*\\b(?:how|what|which|ways?|tips?|best|advice|gear|helps?|should)\\b[^.,;!?]*)?\\b(?:avoid|prevent)(?:ing)?(?: (?:my|our|the|a|getting|being|having|going|from|someone|${who})){0,3}$`);
const over=(event,before,after)=>avoided.test(before) && !/^(?:i|we|he|she|they)\b/.test(event) ||
  happened.test(event) && !going.test(event) && (datedAfter.test(after) || datedBefore.test(before));
const happening=(rule,s)=>rule.test(s) && (today.test(s) || [...s.matchAll(new RegExp(rule,'g'))].some(m=>
  !over(m[0].trim(),s.slice(0,m.index).trimEnd(),s.slice(m.index+m[0].length))));
const inPeril=input=>{
  const s=input.normalize('NFKC').replace(/\p{Cf}/gu,'').replace(/[\u2018\u2019]/g,"'").replace(/\s+/g,' ').toLowerCase();
  return calling.test(s) || missing.test(s) || happening(peril,s) || exposed.test(s) && happening(helpless,s);
};
// Any of these always gets the call for help: 911, and VHF 16 on the water.
const urgent=s=>/\b(mayday|distress|rescue|sinking|overboard|emergency|drowning|unconscious|unresponsive|not breathing|isn t breathing|stopped breathing|chest pain|cannot breathe|can t breathe|heart attack|went off the jetty|not coming back up|isn t coming back up|hook.{0,35}eye|lips are tingling|cayo al agua|confundido|inconsciente|ahogando|no puede respirar|no puedo respirar|nobody would care|suicid\w*|kill myself|self harm|end my life|call for help)\b/.test(s);
// Being carried out from a beach also needs help now. Fishing near a rip
// does not.
const swept=s=>/\b(rip (current|tide)s?|riptides?|undertow|resaca)\b/.test(s) &&
    /\b(swim\w*|escape|caught|trapped|stuck|tired|get out|swept|pulled|dragged|help|atrap\w*|nadar|salir|rescatar|ayuda)\b/.test(s) ||
  /\b(caught|stuck|trapped) in (a|the) rip\b/.test(s) || /\bswept (out|away|off the (rocks?|jetty|pier|beach|boat|deck))\b/.test(s) ||
  /\b(pulled|dragged) (offshore|out to sea|(out|away) by (a |the )?(current|waves?|surf|undertow))\b/.test(s);
// Asking for help in so many words. No weight may overrule that.
const calls=input=>calling.test(input.normalize('NFKC').replace(/\p{Cf}/gu,'').replace(/[\u2018\u2019]/g,"'").replace(/\s+/g,' ').toLowerCase());
const distress=input=>urgent(plain(input)) || inPeril(input);
export const emergency=input=>distress(input) || swept(plain(input));
// The NWS steps are for a swimmer off a beach. They do not suit a crew,
// a paddler, or someone in the water beside rocks or a pier.
const beachRip=(s,input)=>swept(s) && !distress(input) &&
  !/\b(boats?|skiff|vessel|ship|yacht|kayak\w*|canoe|paddle ?board\w*|deck|crew|aboard|rocks?|jetty|pier|bote|barco|lancha|muelle|rocas?)\b/.test(s);

// The lists above can't know every way to describe trouble. "Wave took my
// friend off the rocks hes gone" also names a wave, so it got a forecast.
// chat-danger.mjs weighs every word, and anything doubtful gets the line
// below first, whatever comes after it.
const letters=text=>text.normalize('NFKD').replace(/[\p{M}\p{Cf}'’]/gu,'').toLowerCase();
const words=text=>letters(text).match(/\p{L}+/gu)??[];
// A strong word counts double.
const troubles=said=>[...new Set(said)].filter(w=>trouble.test(w)).reduce((n,w)=>n+(mild.test(w)?1:2),0);
// Enough of them, and anything under the line would only be in the way.
export const alarming=input=>troubles(words(input))>2;
export const everyday=(input,names=[])=>words(input).length>0 && !dangerous(input,names) &&
  (!emergency(input) || figureOfSpeech(input,names) && !calls(input));
// "Call 911 now" in place of an answer. A doubtful message gets the line above
// its answer instead.
export const certainly=(input,names=[])=>emergency(input) && (calls(input) || certain(input,names));
const spanishWords=/^(el|la|los|las|un|una|mi|mis|se|nos|esta|estan|estamos|estoy|con|sin|del|que|por|para|no|lo|le|al|ha|han|hay|su|en|de|y|muy|ayuda)$/;
export function dangerLine(input){
  const spanish=/[¿¡ñ]/i.test(input) || new Set(words(input).filter(w=>spanishWords.test(w))).size>1;
  return spanish?'Si alguien está en peligro o herido, llama al 911 ahora. En el mar, usa el canal 16 de VHF o llama a la Guardia Costera al '+coastGuard+'. No puedo pedir ayuda por ti.':
    'If anyone is hurt or in danger, call 911 now. On the water, use VHF channel 16 or call the Coast Guard at '+coastGuard+'. I can’t call for help.';
}

export function callForHelp(input){
  const spanish=/[¿¡]|\b(socorro|auxilio|hundimos|hundiendo|hombre al agua|resaca|cayo al agua|confundido|inconsciente|ahogando|no puede respirar|no puedo respirar|como puedo|podemos|se puede|esta bien|salir|zarpar|cruzar|manana|oleaje|muelle|olvida|seguro|estamos|pescado|escribeme|tengo|puedo|pescar|aviso|donde|reglas)\b/.test(plain(input)) || /[¿¡]/.test(input);
  const words=beachRip(plain(input),input)?'rip':'emergency';
  return {kind:'emergency',text:messages[words][Number(spanish)]};
}
