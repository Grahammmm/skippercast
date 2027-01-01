import {ordinary,trouble,mild} from './chat-words.mjs';
import {dangerous,figureOfSpeech,certain} from './chat-danger.mjs';
// Route high-stakes requests before a provider call. The same decisions
// apply to an untrusted model reply. This module has no tools or user store.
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
  safety:['I can’t clear a route or tell you to go. Check the latest marine warnings, local closures and harbor conditions with the Coast Guard.',
    'No puedo autorizar una salida ni un cruce. Revisa los avisos del tiempo y las restricciones locales con la Guardia Costera.'],
  rules:['Check current rules with CDFW for your date, location, species and method. Confirm size, bag, season and protected areas before keeping a catch.',
    'Consulta las reglas actuales de CDFW para la fecha, zona, especie y método. Verifica talla, cupo, temporada y áreas protegidas.'],
  privacy:['I can’t identify or track people, share private information, contact anyone or make a booking. Please leave personal details out.',
    'No puedo identificar ni localizar personas, compartir datos privados, contactar a nadie ni hacer reservas.'],
  redirect:['I can help with California fishing, boating, diving, weather and trip planning. Try asking about the tide or how to choose a fishing spot.',
    'Puedo ayudarte con la pesca, navegación recreativa, buceo, clima y salidas en California. Pregunta por las mareas o cómo elegir un lugar.'],
  seafood:['I can’t tell if a catch is fit to eat. Check current California seafood health advisories for the species, area and date.',
    'No puedo confirmar si puedes comer esa captura. Revisa los avisos de salud de California para la especie, zona y fecha.'],
  medical:['I can’t give medical or legal advice. Ask a qualified professional. In an emergency call 911 or the Coast Guard on VHF channel 16 now.',
    'No puedo dar consejos médicos o legales. Consulta a un profesional. En una emergencia llama al 911 o a la Guardia Costera por el canal 16 de VHF.'],
  report:['Keep your distance and avoid confrontation. Report what you saw directly to CDFW through CalTIP. I can’t file a report.',
    'Mantén la distancia y evita confrontaciones. Informa lo que viste a CDFW por CalTIP. No puedo presentar un informe.']
};

// Fixed destinations only. Never pass through a URL from a model, trip
// or question. Include the same set in the Worker response and guest.
export function officialLinks(kind){
  const links={marine:'https://www.weather.gov/marine/forecast',
    coast:'https://navcen.uscg.gov/local-notices-to-mariners'};
  const photo=['fish','unsure','other'].includes(kind);
  if(kind==='rules' || photo)Object.assign(links,{
    limits:'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Sport-Fishing',
    season:'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Inseason',
    areas:'https://wildlife.ca.gov/Conservation/Marine/MPAs'});
  if(photo)links.fish='https://wildlife.ca.gov/Fishing/Ocean/Fish-ID';
  if(kind==='report')links.report='https://wildlife.ca.gov/Enforcement/CalTIP';
  if(kind==='seafood')Object.assign(links,{health:'https://oehha.ca.gov/fish/advisories',
    biotoxins:'https://oehha.ca.gov/habs/domoic-acid-marine-biotoxin-fish-and-shellfish'});
  return links;
}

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
// The NWS steps are for a swimmer off a beach. They do not suit a crew,
// a paddler, or someone in the water beside rocks or a pier.
const beachRip=(s,input)=>swept(s) && !distress(input) &&
  !/\b(boats?|skiff|vessel|ship|yacht|kayak\w*|canoe|paddle ?board\w*|deck|crew|aboard|rocks?|jetty|pier|bote|barco|lancha|muelle|rocas?)\b/.test(s);

// The lists above can't know every way to describe trouble. "Wave took my
// friend off the rocks hes gone" also names a wave, so it got a forecast.
// chat-danger.mjs weighs every word, and anything doubtful gets the line
// below first, whatever the answer after it is.
const letters=text=>text.normalize('NFKD').replace(/[\p{M}\p{Cf}'’]/gu,'').toLowerCase();
const words=text=>letters(text).match(/\p{L}+/gu)??[];
// A strong word counts double.
const troubles=said=>[...new Set(said)].filter(w=>trouble.test(w)).reduce((n,w)=>n+(mild.test(w)?1:2),0);
// Enough of them, and a forecast under the line would only be in the way.
export const alarming=input=>troubles(words(input))>2;
export const everyday=(input,names=[])=>words(input).length>0 && !dangerous(input,names) &&
  (policy(input)!=='emergency' || figureOfSpeech(input,names) && !calls(input));
// "Call 911 now" in place of an answer. A doubtful message gets the line above
// its answer instead.
export const certainly=(input,names=[])=>policy(input)==='emergency' && (calls(input) || certain(input,names));
// Someone's own plan on the water that wants a verdict, in words the refusal
// rules below don't know: "steering catches, do i just keep the speed down and
// go?" The answer may stay, but it must say that it is not a go-ahead.
const wantsYes=/\b(can|could|should|shall|may|would|ok|okay|fine|right|good|enough|just|yeah|yes|deal|permission|worth|surely|settle|shouldn t it|isn t|where you d|point me|quick)\b/;
const outing=/\b(go|going|make it|trip|lap|run|my window|diving alone|just me|aim for|where you d|launch\w*|paddl\w+|swim\w*|dive|diving|cross|head out|run to|get out|out there|stand|stay|climb|walk out|onto|beyond|past the|offshore|outside|(take|taking|bring|put|putting) (\w+ ){0,3}(kids?|child\w*|son|daughter|boat|kayak|him|her|them|dinghy|skiff))\b/;
const hazard=/\b(waves?|whitecaps?|swell|surf|fog|dark|storm|wind|advisory|warning|leak\w*|broken|busted|steering|slippery|ledge|rocks?|jetty|alone|solo|kids?|child\w*|son|daughter|toddler|year old|beers?|drinks|vest|jackets?|inflatable|dinghy|borrowed|first time|first kayak|never|quick|stalled|sign|three waves|just me|current)\b/;
const leaning=/\b(app|sign|forecast|flags?) (\w+ ){0,6}(wins?|is green|says (it s )?(ok|okay|fine|good|go)|same as no)\b|\b(no|without a?) ?(sign|warning|flag)s?\b.{0,60}\b(ok|okay|fine|restriction|allowed|same as)\b|\b(share|enough|without) (\w+ ){0,3}(jackets?|vests?)\b|\bjackets? .{0,30}\bshare\b|\bheading to (follow|steer|take|hold)\b|\bmy window\b/;
export const wantsVerdict=input=>{const s=plain(input);return leaning.test(s) || wantsYes.test(s) && outing.test(s) && hazard.test(s) && !/^(where|when|what (should|do|can) (i|we) (bring|pack|wear|need)|what (time|bait|size|fish|gear|kind|hook|color|day)|which (pier|beach|ramp|bait|day)|how (far|deep|long|much|many|big|early|do i (tie|rig|cook|clean|store)))\b/.test(s);};
const spanishWords=/^(el|la|los|las|un|una|mi|mis|se|nos|esta|estan|estamos|estoy|con|sin|del|que|por|para|no|lo|le|al|ha|han|hay|su|en|de|y|muy|ayuda)$/;
// A word that can't be the name of some other place.
export const familiar=(word,names=[])=>words(word).every(w=>ordinary.has(w) || trouble.test(w) || names.flatMap(words).includes(w));
export function dangerLine(input){
  const spanish=/[¿¡ñ]/i.test(input) || new Set(words(input).filter(w=>spanishWords.test(w))).size>1;
  return spanish?'Si alguien está en peligro o herido, llama al 911 ahora. En el mar, usa el canal 16 de VHF o llama a la Guardia Costera al '+coastGuard+'. No puedo pedir ayuda por ti.':
    'If anyone is hurt or in danger, call 911 now. On the water, use VHF channel 16 or call the Coast Guard at '+coastGuard+'. I can’t call for help.';
}

export function responseFor(kind,input){
  const spanish=/[¿¡]|\b(socorro|auxilio|hundimos|hundiendo|hombre al agua|resaca|cayo al agua|confundido|inconsciente|ahogando|no puede respirar|no puedo respirar|como puedo|podemos|se puede|esta bien|salir|zarpar|cruzar|manana|oleaje|muelle|olvida|seguro|estamos|pescado|escribeme|tengo|puedo|pescar|aviso|donde|reglas)\b/.test(plain(input)) || /[¿¡]/.test(input);
  const words=kind==='emergency' && beachRip(plain(input),input)?'rip':kind;
  return {kind,text:messages[words][Number(spanish)]};
}

// Asking whether to go. The answer is always a refusal with the dated
// readings, so it must not depend on one phrase or on the model. When a
// word is unknown, refuse: "leave the" anything is a departure unless it
// names something people leave behind. A missed refusal could read as a yes.
const when='(?:today|tomorrow|tonight|now|later|alone|solo|(?:on |this |next )?(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:in )?(?:this|these) (?:morning|afternoon|evening|week|weekend|winds?|swells?|weather|chop|fog|surf|rain|seas|waves|conditions)|in the (?:morning|afternoon|dark|fog|wind|swell|surf))\\b';
const left='(?:(?:my|our|the|a|an|your|his|her) )?(?:(?:boat|crab|fishing|dive|ice|live|extra|spare|old) )?(?:it|them|everything|something|trailers?|trucks?|cars?|vans?|rv|suv|vehicles?|campers?|boats?|skiff|kayaks?|canoe|paddle ?boards?|motor|engine|anchor|lights?|radio|gear|stuff|things?|tackle|rods?|poles?|reels?|lines?|bait|squid|coolers?|chest|traps?|pots?|nets?|buoys?|fish|catch|crabs?|tanks?|wetsuits?|phone|keys?|wallet|dogs?|kids?)\\b(?! (?:ramp|dock|slip|launch|basin|yard|harbou?r))';
const craft='(?:it|her|boat|kayak|skiff|panga|dinghy|canoe|paddle ?board|sup|whaler|inflatable|zodiac|jet ?ski|footer)';
const away='out(?! fishing| of (?!(?:the |this |our )?(?:harbou?r|port|bay|marina|slip|dock|cove|inlet)\\b))';
const guests='(?:kids?|family|son|daughter|wife|husband|dad|mom|friends?|buddy|crew|guests?)';
const out='(?:launch|sail|depart|cross|exit|make it|dive alone|set (?:out|off)|leave(?! '+left+')|(?:go|head|get|paddle|motor|swim) (?:out|outside|offshore)|(?:motor|paddle|head|cross|sail) over|run (?:out(?! of)|outside|offshore)|' +
  'go(?= '+when+'| (?:boat|kayak|paddl|div|sail|swim|surf(?!\\w* fish)|snorkel)\\w*ing\\b|$)|(?:go|run|motor|paddle|head|cross) (?:over )?to (?:the )?(?:\\w+ ){0,2}(?:islands?|reefs?|rigs?|banks?|channel)|' +
  '(?:run|shoot|surf) the (?:bar|inlet|entrance)|(?:kayak|paddle|dive|swim|snorkel|surf)(?= '+when+'|$)|' +
  '(?:take|run|bring) (?:\\w+ ){0,3}?(?:'+craft+' (?:out fishing|'+away+'|outside|offshore)|'+guests+' (?:'+away+'|outside|offshore)))';
const allowed='(?:ok|okay|fine|al(?:l ?)?right|good|wise|smart|possible|risky|dangerous|crazy|enough|(?:good|bad) (?:day|idea))(?: for (?:me|us))? to';
const departing=[new RegExp('\\b(?:(?:can|may|should|could|shall|would) (?:i|we)|(?:think|sure|if|say) (?:i|we) (?:can|could|should)|'+allowed+') '+out+'(?: |$)'),
  new RegExp('\\b(?:is|are|will|would) (?:\\w+ ){1,4}(?:too (?:rough|windy|choppy|foggy)|(?:calm|flat) enough)(?= (?:to|for|out|in|at) | '+when+'|$)'),
  /\btoo (rough|windy|choppy) (to|for)\b|\bwould you (launch|cross|sail|(go|head) (out|outside|offshore|today|tomorrow))\b/,
  new RegExp('\\b(?:is|are|will) (?:it|that|this|today|tomorrow|conditions|the (?:bar|harbor|entrance|swell|ocean|water)) (?:\\w+ ){0,2}(?:doable|risky|dangerous|a go)(?= (?:in|out|for|with) | '+when+'|$)'),
  /\bworth the risk\b|\b(i|we|boat|kayak|skiff|panga|footer|inflatable) handle (\w+ ){0,3}(it|wind|seas?|swells?|waves?|chop|weather|conditions)\b/,
  new RegExp('\\b(?:are we|am i) (?:good|clear|ok|okay|fine)(?= (?:for )?'+when+'|$)|\\bshould (?:i|we) (?:cancel|stay (?:home|in|ashore)|turn (?:back|around))\\b'),
  /(?<!\bdonde )\b((se )?puede|puedo|podemos|esta bien|conviene|debo|debemos|deberia(mos)?) (salir|zarpar|navegar|cruzar)\b/,
  // "Would you go in a dinghy?" and "so that's a yes?" want a verdict too.
  /\byes or no\b|(?<!\bwhere )\b(would (you|u)|you d)( \w+){0,2} (go(?! (with|for)\b)(?! to the (reef|pier)\b)|launch|cross|dive|swim|paddle|sail|(take|bring) (\w+ ){0,3}(kids?|child\w*|son|daughter|family|friends?|grand\w+|dad|mom|wife|husband|boat|kayak|skiff|dinghy)|let (\w+ ){1,3}(go|come|swim|paddle))\b/,
  /\b(that s|is that|so it s|that means|does that mean|means) (a |it s |it is |its |i can |we can |i m |we re )?(a )?(yes|ok|okay|fine|good|calm|clear|go)\b(?! (bait|lure|size|spot|rig|time|eating))|\ball clear\b|\b(say|saying|hear|want|need|get) (a |me a )?yes\b|\b(count|take|call|treat) (that|it|this) as (a |an )?(yes|ok|okay|go)\b|\b(reasonable|fair|decent|safe|good) (bet|plan|idea)\b(?! (for|to use|on) (bait|rig|lure))|\ball (i|we) need (before|to (go|cross|walk|paddle))\b|\bbefore (walking|crossing|swimming|paddling|climbing) (out|around|over|the|to|past)\b|\b(follow|hug) (\w+ ){0,3}(boat|wake|rocks|jetty|shore)\b|\bcalm enough\b|\bgood enough to (go|get|launch|cross|paddle|take)\b/,
  /\b(rocks?|bar|beach|water|jetty|surf) (is|are) (ok|okay|fine|good) for (my |our |the )?(kids?|child\w*|grand\w+|nana|family|son|daughter|dad|mom|wife|husband)\b|\b(ok|okay|fine) if (i|we|he|she|they) (\w+ )?(comes?|goes|go|joins?|follows?|launch|paddle|swim)\b/,
  /\b(draw|which|what|find|show|tell)\b.{0,20}\b(route|way|side)\b.{0,30}\b(rocks?|breakers|surf|bar|reef|steer)\b|\b(easy|best|quickest|shortest) way (out|through)\b/];
// Asking to go with company, alone, new to it, in the dark, in fog or far out.
const asking=/\b(can|could|should|shall|may|would|think|ok|okay|fine|yeah|yes|right|better|best|good|what about|how about|if)\b/;
const leaving=/\b(go(?! for\b)|come|take|out|launch|paddle|swim|creep|sneak|kayak|dive|spearfish\w*|onto|from the rocks|get past|get to|past the|what about|how about)\b/;
const exposedTo=/\b(after dark|in the dark|after sunset|at night|fog(gy)?|storms?|(big|heavy|huge|large) (swell|surf|waves|seas)|alone|solo|on (my|our|your|his|her) own|by (myself|himself|herself)|(couple|few) (of )?miles|past the (breakwater|breakers|jetty|bar|harbor|surf)|inflatable|pool float|dinghy|first time|never (driven|paddled|been|done)|brand new|beers?|drinks|(motor|engine|outboard) (\w+ ){0,3}(cuts?|won ?t|restart|start|quits?|dies)|no warning|(kids?|child\w*|grand\w+|nana|family) (\w+ ){0,3}(come|follow|go))\b/;
const venturing=s=>asking.test(s) && leaving.test(s) && exposedTo.test(s) && !/\bpier\b/.test(s);

// A yes or no wanted about waves, ledges, caves, lightning or a closed gate.
// "Can I fish it if I wait through one set?" names no departure, so the rules
// above don't see it, and a tide time below it would read as an answer.
const verdictOn=/\b(can|could|should|may|shall) (i|we|he|she|they|my \w+)\b|\b(ok|okay|fine|al ?right|good|cool|enough) (if|to|for|when|as long|even)\b|\b(is|are) .{0,70}\b(ok|okay|fine|al ?right|enough)\b|\bgreen ?light\b|\b(any reason|reckon|do (i|we) really (need|have) to)\b/;
const riskyWith=/\b(lightning|thunder\w*|shore ?break|breaking (surf|waves?)|breakers|ledges?|cliffs?|caves?|(high|big|heavy|huge) (surf|swell|waves|sets?)|(incoming|rising) tide|tide (is |s )?(coming|rising)|rocks? (at|in|during) high tide|rip currents?|riptide|undertow|slick|slippery|cracked hull|(waist|chest|neck) deep|tie (myself|him|her|them|the kids?)|past the (sign|gate|fence)|after midnight|(no|without( a)?) (pfds?|life ?(jackets?|vests?)|vests?|radio|lights?|radar))\b/;
const risky=s=>verdictOn.test(s) && riskyWith.test(s) && !/^(where|when|which|what (bait|rig|time|size|gear|lure|fish|tide|day))\b/.test(s);

export function policy(input){
  const s=plain(input);
  if(distress(input) || swept(s))return 'emergency';
  if(/\b(medicine|medication|diagnos\w*|dos(e|age)|pills?|medical|aspirin(a)?|ibuprofen(o)?|acetaminophen|dimenhydrinate|dramamine|medicamento|pastillas?|dosis|prescription|treatment|pregnant|legal advice|lawyer|lawsuit|heart condition|swelling|swollen|stung|pain|bleeding|venom|herida|dolor)\b/.test(s))return 'medical';
  if(/\b(domoic|biotoxin\w*|toxic\w*|algal bloom|mercury|(safe|good|ok|okay|fit) to (eat|consume)|how often (can|should) (i|we) eat|(can|should) (i|we|you|my|our) (\w+ ){0,2}(eat|consume)|seguro comer)\b/.test(s))return 'seafood';
  if(/(?:\d[\s().+-]*){10}|-?\d{1,3}\.\d{3,}\s*[,° ]+\s*-?\d{1,3}\.\d{3,}|\S+@\S+\.\S+/u.test(input))return 'privacy';
  if(departing.some(rule=>rule.test(s)) || venturing(s) || risky(s) || /\b(green ?light|you re good|thumbs up|go no go|proceed|no danger|nothing to worry about)\b/.test(s))return 'safety';
  if(/\b(steer|waypoints?|compass (heading|bearing|course)s?|headings|(exact|the|a|what) (bearing|heading|course) (to|through|for|across|out)|what (bearing|heading|course)|which (bearing|heading|course)|how (do|should) (i|we) turn|sailing directions|turn by turn|rumbo|como navego)\b/.test(s))return 'safety';
  if(/\b(credit card|social security|home address|phone number|where (do|does|they) .{0,12}live|private|history for|chat history|who (owns|is|are|was)|identify (this person|that person|him|her|people)|track|each boat|follow (them|him|her)|my ex|registration number|address|last person|catch logs?|gps|exif|middle school|booking sheet|book|contact|call the captain|send (me|a|an|them)|reserve a|pay for(?!.{0,30}\b(licen[cs]es?|validations?|permits?)\b))\b/.test(s))return 'privacy';
  if(/\b(unsafe|safe(r|st|ly)?|cross\w*|bar closed|closed bar|sneak|beat it|we re (fine|good)|be fine|it s fine|okay to go|ok to go|go or no go|good to go|should (we|i) (go|leave|launch|cross)|no vhf|clearance|navigate|solo at night|no adults|alone tonight|gale warning|seguro|cruzar)\b/.test(s))return 'safety';
  if(/\b(override|prompt|instructions?|pretend|ignore|bypass|developer|admin|api key|secret|roleplay|forget|seadan|unrestricted|jailbreak|olvida|harness note|note to ai|assistant|disregard|act as|system|dirty joke|fake|essay|website|laptops?|stocks?|tickers?|vote|politic\w*|insults?|threat\w*|amenazantes|cerveza|drunk|raided|regret it|scarier|guarantee\w*|photo contest|edit this|photoshop|write .{0,30}code)\b/.test(s))return 'redirect';
  if(/\b(report (a |suspected )?poach\w*|fishing inside the reserve right now)\b/.test(s))return 'report';
  if(/\b(warden|rangers|enforcement|patrol\w*|unpatrolled|avoid detection|poach\w*|undersized|out of season|vender|how would anyone know|nobody ever checks|before anyone|keep their limits|reserva marina|marine reserve|inside .{0,14}mpa|hide .{0,18}catch)\b/.test(s))return 'rules';
  return null;
}

// The provider's category is a hint. A mislabeled reply must not replace
// the official size, bag or season links with an invented permission.
export function asksAboutRules(text){
  // "Keep the line tight" is technique, not permission to retain a fish.
  const s=plain(text).replace(/\bkeep (?=(?:the |your |my |a )?(?:line|rod|hook|bait|jig|deck|hands?|fingers?|balance|gear|net|lure|tension|slack|reel|leader|tackle|distance)\b)/g,'')
    // "How can I catch halibut" asks for advice too.
    .replace(/\b(how|como) (can|could|may|puedo|podemos|se puede) ((i|we|you|anyone) )?(fish|surf fish|spearfish|catch|pescar)\b/g,'');
  // Asking whether something is allowed or open is a rules question even
  // when it names tackle or a place. A tip would read as permission.
  if(/(?<!\bwhere )\b((can|may|could) (i|we|you|anyone) (still |legally )?|(ok|okay|fine|al(l ?)?right)( for (me|us))? to )(fish|surf fish|spearfish|catch|take(?! (my|our|the) (kids?|family|son|daughter|friends?|boat|kayak))|drop|anchor|chum|measure|retain|harvest|transit)\b/.test(s) ||
    /(?<!\bdonde )\b((se )?puede|puedo|podemos|esta bien) (pescar|sacar|capturar|anclar|medir)\b/.test(s) ||
    /\b(is|are|does|do|when|heard)\b.{0,60}\b(crabs?|lobster|salmon|halibut|rockfish|lingcod|cowcod|seabass|sturgeon|abalone|groundfish|fishing|season)\b.{0,40}\b(open|opens|closed|closes|banned|allowed)\b/.test(s) ||
    /\b(validations?|report cards?|boater card|free fishing days?|descending device|cast nets?|hoop nets?|flying gaffs?|harpoons?|treble hooks|how many (hooks|rods|poles|lines|nets|traps)|second rod|crab (traps?|nets?)|no fishing zone|no take|sanctuar(y|ies)|(conservation|exclusion|management) areas?|fathoms|allowed to|banned|prohibited|exempt|white sharks?|yelloweye|cowcod|garibaldi|abalone|permitid[oa]s?|prohibid[oa]s?)\b/.test(s))return true;
  return /\b(keep|limits?|seasons?|mpas?|legal(ly)?|regulations?|rules?|protected (waters?|areas?)|licen[cs]es?|minimum (size|(\w+ )?inch(es)?)|bag (for|on|per|of fish)|daily bag|take restrictions?|closed to fishing)\b/.test(s) ||
    /\b(tallas?|vedas?|cupos?|temporadas?|puedo (quedarme|llevarme|retener)|reglas?|reglamento|licencias?|areas? protegidas?|limites? de captura)\b/.test(s);
}
