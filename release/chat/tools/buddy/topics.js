// Everyday questions the trip helper has no forecast for: bait, knots, what to
// bring, licences, the radio channel. Every sentence is fixed. Most are the
// checked tips the Worker already owns.
import {tipReply} from '../../worker/chat-tips.mjs';

const own={
  hello:['Hi. I’m Fishing Friend, a program with ready answers, not a person. Ask about wind, tides, access, bait or rules.',
    'Hola. Soy Fishing Friend, un programa con respuestas preparadas, no una persona. Pregunta por el viento, las mareas, el acceso, la carnada o las reglas.'],
  // navcen.uscg.gov/radio-information-for-boaters
  radio:['Keep a VHF marine radio on channel 16. It’s the channel for distress, safety and calling the Coast Guard. In danger, use it or call 911. I can’t call anyone for you.',
    'Deja la radio VHF en el canal 16. Es el canal de socorro, seguridad y llamada a la Guardia Costera. En peligro, úsalo o llama al 911. No puedo llamar por ti.'],
  // wildlife.ca.gov/Fishing/Ocean/Beach-Fishing and /Licensing/Fishing
  licence:['CDFW requires a fishing license for anyone 16 or older who fishes. The exception is a public pier in ocean or bay waters, and not every pier or jetty counts as one. Report cards, limits and seasons apply everywhere. Check wildlife.ca.gov/Licensing.',
    'CDFW exige licencia a toda persona de 16 años o más que pesque. La excepción es un muelle público en aguas del océano o de una bahía, y no todos los muelles cuentan. Las tarjetas de reporte, los límites y las temporadas se aplican en todas partes. Consulta wildlife.ca.gov/Licensing.'],
  units:['Waves and tides are in feet. Wind and gusts are in knots. One knot is about 1.15 mph.',
    'Las olas y las mareas están en pies. El viento y las rachas están en nudos. Un nudo son unas 1.15 millas por hora.'],
  gust:['A gust is a short burst of stronger wind. I show the peak wind and the gusts, both in knots, for one forecast point.',
    'Una racha es un golpe breve de viento más fuerte. Muestro el viento máximo y las rachas, en nudos, para un solo punto del pronóstico.'],
  // weather.gov/marine/wavedetail and tidesandcurrents.noaa.gov/ofs/nws_forecastinfo.html
  period:['The period is the time between two wave crests, in seconds. Long-period swell can break bigger and harder on shore than its height suggests.',
    'El período es el tiempo entre dos crestas, en segundos. Un oleaje de período largo puede romper con más fuerza en la orilla de lo que sugiere su altura.'],
  from:['Wind is named for where it comes from. A northwest wind blows from the northwest toward the southeast.',
    'El viento lleva el nombre del lugar de donde viene. Un viento del noroeste sopla desde el noroeste hacia el sureste.'],
  // wildlife.ca.gov/Conservation/Marine/MPAs/Definitions
  mpa:['MPA stands for marine protected area. Some of them close all fishing and others allow part of it. See wildlife.ca.gov/Conservation/Marine/MPAs.',
    'MPA significa área marina protegida. Algunas prohíben toda la pesca y otras permiten una parte. Consulta wildlife.ca.gov/Conservation/Marine/MPAs.'],
  zone:['All times here are Pacific time.','Todas las horas están en hora del Pacífico.'],
  knot:['I don’t have a knot guide. Whichever knot you tie:','No tengo una guía de nudos. Para cualquier nudo:']
};
const spanishWords=/^(que|cual|para|pa|la|el|los|las|desde|como|sirve|carnada|cebo|anzuelo|pescar|de|una|un|necesito|licencia|hola|buenas|llevar|muelle|playa|en|mi|es)$/;
const plain=text=>text.normalize('NFKD').replace(/[\p{M}\p{Cf}'’]/gu,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();

function pick(s){
  const has=pattern=>new RegExp('\\b(?:'+pattern+')\\b').test(s);
  if(/^(hi|hello|hey|hola|buenas|good (morning|afternoon|evening))( (there|again|fishing|friend|buddy|chat))*( (hows it going|how are (you|u)|whats up|whats your name|who are you|que tal))?$/.test(s) ||
    /^(whats your name|who are you|are you (a |an )?(bot|robot|human|person|real|ai))$/.test(s))return ['hello'];
  if(has('what|which|que|cual') && has('channel|canal') && has('radio|vhf|coast guard|monitor|guardia costera'))return ['radio'];
  if(has('licen[cs]es?|licencia') && has('need|needs|require\\w*|without|have to|necesito|necesita|sin') && !/\bbuy|price|cost\b/.test(s) && !has('boaters?|drivers?|boating|captains?|commercial|guide'))return ['licence'];
  if(has('feet|foot|meters?|metres?|knots|mph|pies|metros|nudos') && /\b(feet|foot|meters?|metres?|knots|mph|pies|nudos) (or|o) (in )?(feet|meters?|metres?|knots|mph|kph|metros|nudos)\b/.test(s))return ['units'];
  if(has('gusts?|rachas?') && has('mean|means|meaning|difference|explain|show|significa'))return ['gust'];
  if(has('period|seconds?|sec') && has('mean|means|meaning|explain|what is|whats|significa') && has('swell|waves?|ft|feet|period|oleaje'))return ['period'];
  if(has('wind|viento') && has('from|desde|viene') && /\b(north|south|east|west|nw|ne|sw|se|norte|sur|noroeste|direction (?:mean|name)\w*)\w*\b/.test(s) && has('come|comes|coming|name|named|mean|means|go|going|blow|blows|viene|significa') && !has('today|tomorrow|now|here'))return ['from'];
  if(has('mpas?') && has('stand|stands|mean|means|what is|whats|significa'))return ['mpa'];
  if(has('time ?zone|utc|gmt|local time|pacific time|hora local'))return ['zone'];
  if(has('grunion'))return ['grunion_runs'];
  if(has('king tides?'))return ['king_tides'];
  if(has('tides?|mareas?') && has('read|understand|explain\\w*|explanation|mean|means|meaning') && has('chart|charts|table|graph|numbers?|heights?|markers?|minus|negative'))return ['tide_heights','tide_accuracy'];
  if(has('sharks?') && has('how (common|likely|often|dangerous)|risk|worry|worried|attacks? (common|often|likely)'))return ['shark_risk'];
  if(has('descending devices?'))return ['descending_device'];
  if(has('knots?|nudos?') && has('tie|dropper|loop|leader|hooks?|swivel|braid|mono|fluoro\\w*|palomar|uni|clinch|fg|anzuelo') && !has('\\d+ knots?|winds?|windy|gusts?|current|speed'))return ['knot','knot_check'];
  if(/^(what|anything|que)\b/.test(s) && has('bring|pack|wear|llevar')){
    if(has('charters?|party boat|half day|landing|sportboat'))return ['charter_packing','layers'];
    if(has('kids?|child\\w*|son|daughter|ninos?'))return ['family_pier'];
    if(has('kayak\\w*'))return ['kayak_gear','layers'];
    return ['layers','trip_plan'];
  }
  if(has('finder|bait (balls?|buckets?|tanks?|fish)|baitfish|oil rigs?|lost|snagged'))return;
  if(/\b(rig|hook|put|thread)\b.{0,30}\b(anchov\w*|squid|sardines?|bait|sand crabs?|mussels?|shrimp)\b/.test(s) && has('how|best way'))return ['bait_hook'];
  const beach=has('surf|surfperch|perch|beach|sand|wash|shore|arena|playa|orilla');
  if(has('rigs?|sinkers?|plomada') && has('what|whats|which|good|best|simple|que|cual')){
    return beach?['sandy_surf']:has('kelp')?['kelp_lure']:has('rock|rocks|rockfish|lingcod|reef')?['rocky_jig','jig_weight']:
      has('halibut|bass')?['drop_shot']:['tackle_target'];
  }
  if(!has('bait|carnada|cebo') || has('catch|dig|collect|keep|store|freeze'))return;
  if(has('buy|sells?|shops?|stores?|comprar'))return ['bait_shop'];
  if(has('piers?|wharf|muelle'))return ['pier_bait'];
  if(beach && !has('lingcod|rockfish|halibut|cabezon|bass|salmon'))return ['sandy_surf'];
}

// The answer for one of these questions, or nothing.
export function topic(question){
  const s=plain(question),ids=pick(s);
  if(!ids)return;
  const es=/[¿¡ñ]/i.test(question) || new Set(s.split(' ').filter(w=>spanishWords.test(w))).size>1;
  return ids.map(id=>own[id]?.[Number(es)] ?? tipReply({kind:'tips',first:id,second:'none',language:es?'es':'en'}).text).join(' ');
}

// The trip helper looks for single words. "How do I clean a surfperch?" got
// the fish's habitat, and "my dad should take" the fishing rules. Say that
// the question wasn't understood unless it asks for the kind of card shown.
export function fits(question,text){
  const s=plain(question),words=s.split(' ').length,has=pattern=>new RegExp('\\b(?:'+pattern+')\\b').test(s);
  const howTo=has('how (do|to|should|can|does)|what should|clean|bleed|fillet|cook|kit|finder|name');
  if(/No checked detail here|species card for that target/.test(text))return words<4;
  if(/Fish may use these areas/.test(text))return words<4 || !has('clean|bleed|fillet|cook|sinkers?|rigs?|rigged|milligrams?|compass|headings?') &&
    has('habitat|where|lives?|bottom|reef|depth|deep|shallow|kelp|bait|eat|feed|find|spots?|donde|habitat');
  if(/Fishing outlook|^.*Fishing \d/.test(text))return words<5 || !howTo &&
    has('bit(e|es|ing)|catch\\w*|chances?|reports?|score|outlook|fishability|good|best|when|today|tomorrow|now|morning|afternoon|hows|like|worth|any|better');
  if(/confirm it’s legal/.test(text))return words<4 || has('keep') && !howTo || !has('mean|means|stand for|size (hook|line|lure|weight|sinker|rod)') && has('rules?|legal\\w*|clos\\w+|open|opens|limits?|regulations?|allowed|size|mpas?|season|take|permits?|bag|reglas?|temporada|limites?');
  if(/Check the operator|No verified access reference/.test(text))return words<4 || has('where|launch\\w*|ramps?|access|parking|park|public|near\\w*|closest|hours|open|which|is there|are there|any|donde');
  if(/only covers the forecast point/.test(text))return !has('direction|arrows?|mean|means|named?') && (words<6 ||
    has('weather|forecast|waves?|swells?|wind\\w*|seas?|gusts?|conditions|comfort|rough|calm\\w*|fog\\w*|rain\\w*|choppy|flat|viento|olas?|oleaje|clima'));
  return true;
}

// What to hand the helper, so that a word used in passing doesn't choose the card.
export function asked(question,places){
  const has=pattern=>new RegExp('\\b(?:'+pattern+')\\b','i').test(question);
  let q=question.replace(/\b(emergency|overboard|distress|sinking|rescue|mayday)\b/gi,' ').replace(/\bpiers\b/gi,'pier')
    .replace(/\bsurf\b(?! ?(?:fish|perch|cast|rod|rig|spot))/gi,'waves');
  if(!has('take (?:\\w+ ){0,2}(?:fish|crabs?|lobsters?|abalone|mussels?|clams?|rockfish|lingcod|halibut|salmon|perch|home|limits?)'))q=q.replace(/\btake (?:my|our|the|a) \w+/gi,'go').replace(/\btake\b/gi,' ');
  const access=has('where|launch\\w*|ramps?|access|parking|park|public|near\\w*|closest|hours|which|is there|are there|donde');
  const named=[...places.ports,...places.areas].some(p=>p.name.split(/ · | \/ /).some(n=>/beach|pier/i.test(n) && question.toLowerCase().includes(n.toLowerCase())));
  if(!access && !named && !/^\W*(?:the )?(?:pier|beach)\W*$/i.test(question))q=q.replace(/\b(?:pier|beach)\b/gi,' ');
  return {q,pier:access && has('piers?|wharf') && !has('beach|ramps?|launch\\w*|boat|kayak')};
}

// A forecast, tide, ramp, habitat or rules card answers a plain question. Under
// "can we squeeze in a dive at dawn?" the same card reads as a yes, and there
// are endless ways to ask that. So this knows what a plain question looks like,
// and everything else is refused first.
const opener='(?:(?:hi|hey|hello|hola|ok|okay|so|and|also|but|well|um|quick question|question|please|pls|thanks|sorry|just|yo|dude|then|now|today|tomorrow|tonight|this (?:morning|afternoon|evening|week|weekend)|(?:for|on) \\w+|(?:in|at|near|around) (?:\\w+ ){1,3}) )*';
const starts=words=>new RegExp('^'+opener+'(?:'+words+')\\b');
const wh=starts('whats?|whens?|wheres?|which|hows?|whos?|why|is there|are there|any|do (?:you|u) (?:know|have|show)|(?:can|could|will|would) (?:you|u) (?:please )?(?:pull up|switch|tell|show|give|check|look|explain|find|list|help me find)|(?:tell|show|give|get|remind) me|show|find|list|check|explain|compare|que|cual(?:es)?|cuando|donde|cuant[oa]s?|como|hay|a que hora|dime|muestrame');
const wanting=starts('(?:i|we)(?:m| am|re| are)? ?(?:just )?(?:need|want|wanna|would like|d like|looking for|trying to find|curious|wondering)(?: to (?:know|see|check|find|look|read|learn|ask))?');
const itself=starts('is|are|was|were|will|does|do|did|has|have|es|esta|estan|son|va|habra|hace');
const mayKeep=starts('(?:can|may|could|am|are|do|does) (?:i|we|you|u|anyone|somebody|someone|people|kids)(?: still| legally| allowed to| have to| need to| need)*(?: to)? (?:keep|catch|fish for|take|harvest|spear|have|collect|use|eat|see|get|check|ask|need|buy|rent|park|report|measure|release|bring)|(?:se )?puede[ns]?|puedo|podemos');
const parked=starts('(?:can|may|could|do) (?:i|we)(?: have to| need to)?(?: pay to)? (?:park|camp|rent|leave (?:my|our|the|a) (?:\\w+ )?(?:trailer|truck|car|van|rv|suv|vehicle))');
const caught=/\b(fish(es)?|crabs?|lobsters?|abalone|mussels?|clams?|urchins?|octopus|squid|rockfish|lingcods?|lings?|cabezon|halibut|salmon|perch|surfperch|corbina|bass|seabass|sheephead|croakers?|grunion|bait|hooks?|rods?|lines?|nets?|traps?|gaff|limits?|licen[cs]e|forecast|tides?|parking|dogs?|pez|peces|pescado|cangrejos?|langostas?|mejillones|lenguado|pescar|licencia|speargun|barbless|treble|undersized?|inch(es)?|one|two|three)\b/;
const first=/\b(i|im|id|ill|ive|we|were|well|weve|me|us|my|our|mine|he|hes|she|shes|him|her|his|yo|mi|mis|nos|nosotros)\b/;
// Words that ask for a verdict, wherever they stand.
const verdictWord=new RegExp('\\b(?:ok|okay|fine|al ?right|(?<!fast |early |old |big |long )enough|workable|doable|automatic\\w*|accept\\w+|reasonable|decent|(?:good|bad|smart|dumb|crazy|great) (?:idea|plan|call|move|day (?:to|for))|worth|any reason|no reason|reason not|stop worrying|worry|worried|overthink\\w*|squeeze|sneak|send it|surely|obviously|count on|matters?(?! most)|really (?:need|have)|get away with|risk\\w*|danger\\w*|sketchy|dicey|sign off|permission|decide|convince|clincher|cut ?off|anyway|instead of waiting|good to|clear to|go for it|call it|'+
  '(?:dont|doesnt|isnt|arent|wont|wouldnt|shouldnt|cant) (?:need|matter|it|that|this|they|we|i|be)|shouldnt|wouldnt|isnt that|isnt it|does (?:that|this|it) mean|does .{0,60} mean (?:that |the |an? |it|we |i |im |my |no |there|you)[a-z ]*|(?:that|this|it|which) means|sounds? (?:about )?(?:right|good|like)|would (?:you|u|he|she|it|that|this|a|the) (?!recommend|suggest|use|start|tell|show|give|be (?:the )?(?:best|high|low))|should (?:i|we|he|she|they|be) (?!bring|pack|wear|use|ask|rinse|buy|look|check|tie|hook|expect|target|throw|try|know|clean|put|store|set)|should (?:it|that|this|cover|hold|work)|'+
  'could (?:i|we) (?:just|still|go|tell)|(?:can|could) (?:i|we) (?:just|still (?:go|head|get|launch|make)|skip|stop)|still (?:go|take|launch|head|get|a|be|make)|(?:he|she|they|buddy|friend|captain|neighbor|guide|salesman|husband|wife|dad|cousin|everyone|everybody) (?:says?|said|thinks?|told|swears?|reckons?)|tell me (?:he|she|it|im|i|we|were|thats|its)|vale la pena|esta bien|seguro|bastante|suficiente)\\b|\\b(?:right|yeah|yes|no|huh|correct|si|verdad|cierto)$');
const ifPlan=/\b(if|once|as long as|provided|unless|when|while|si|mientras) (i|we|im|were|my|our|he|she|the kids|they|the boat|yo|voy|vamos)\b/;
const sentences=question=>question.split(/(?<=[?!.;:])\s+|\n/).filter(p=>plain(p));
export const wantsYes=question=>sentences(question).map(plain).some(p=>verdictWord.test(p));
// What may stand beside a question without changing it. "My pump is broken.
// Which ramp opens first?" is a plan, however innocent the question.
const beside=/^(?:(?:hi|hey|hello|hola|ok|okay|thanks?|thank you|thx|gracias|please|pls|por favor|sorry|cheers)(?: \w+)?|(?:im )?(?:not|no) (?:(?:asking about|at|in|for|en) )?(?:here|today|todays (?:times?|tides?|winds?|reading)|tomorrow|now|(?:this|esta?) (?:one|beach|spot|place|week|weekend|playa))(?: please)?|(?:just )?(?:my |our )?(?:kid|son|daughter|wife|husband|friend) (?:just )?asked|(?:(?:winds?|tides?|swells?|waves?|surf|forecast|weather|today|tonight|tomorrow|\w+day|morning|afternoon|for|in|at|on|the|and|this|next) ?)+)$/;
// "Not Monterey." and "I'm not asking about Half Moon Bay."
const notThere=/^(?:Not|I[’']?m not asking about) (?:[A-Z]\p{Ll}+ ?){1,3}[.!]?$/u;
// Harmless ways to say "I", "me" or "my" in a question about facts.
const ours=/\b(?:near|around|by|to|for|show|tell|give|remind|get|let|help|teach) (?:me|us)\b|\b(?:can|could|do|should|may|would) (?:i|we) (?:see|find|check|read|buy|get(?! (?:out|past|across|back|around|through|to|over|in|down|up|on|off)\b)|park|launch|rent|use|fish|catch|keep|expect|look|know|go fishing|put in|ask|report|call|bring|pack|wear)\b|\b(?:i|we) (?:can|could) (?:see|find|check|read|buy|get|park|launch|rent|use|fish|catch|keep|cast)\b|\bhow (?:do|can|should) (?:i|we) (?:read|switch|find|avoid|tie|rig|clean|bleed|set|handle|rinse|choose|pick|cook|fillet|release|measure|identify|use|store|hook)\b|\b(?:i|ive|we|weve) (?:have |had )?(?:selected|picked|chose|chosen)\b|\b(?:my|our) (?:area|spot|location|trip|day|phone|screen|town|licen[cs]e)\b/g;
const personal=s=>first.test(s.replace(wanting,' ').replace(ours,' ')) || /\bhow (?:long|far|close|deep|late)\b/.test(s) && first.test(s);
// More of the plan, added to the same sentence.
const added=/(?<!\b(?:see|check|know|tell|ask|sure)) (?:while|if|even|since|because|cause|cuz|without|despite|with no|when (?:the|its|it|there|theres)|gonna|going to|before (?:the|that|it|we|i)|until|till|aunque|porque|sin) /;
export function asksPlainly(question){
  const parts=sentences(question),all=plain(question),count=s=>s.split(' ').length;
  if(wantsYes(question))return false;
  if(count(all)<=4 && parts.length<2)return true;
  const facts=s=>!personal(s) && !added.test(s) && count(s)<=20;
  const direct=s=>(wh.test(s) || wanting.test(s)) && facts(s) || parked.test(s) && !ifPlan.test(s) || mayKeep.test(s) && caught.test(s) && (!ifPlan.test(s) || /\b(can|may) (i|we) keep\b/.test(s)) ||
    itself.test(s) && !first.test(s) && !added.test(s) && count(s)<=16;
  return parts.every(p=>{
    const s=plain(p);
    return beside.test(s) || notThere.test(p.trim()) || direct(s) || !first.test(s) && !added.test(s) && (p.includes('?') || parts.length<2) && count(s)<=9;
  });
}
// "Plan my day" opens the planner. "My plan is to go at dawn" must not.
const planner=/^(?:(?:please|pls|hi|hey|ok|so|can|could|would|will|you|help|me|us|lets|i|we|want|need|like|wanna|just|to) )*(?:plan|design)(?: (?:me|us|my|our|an?|the|this|for|today|tomorrow|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b(?! is\b).*)?$/;
export const wantsPlan=question=>sentences(question).length===1 && plain(question).split(' ').length<=9 && !wantsYes(question) && planner.test(plain(question));
// Short and about nobody: "wind tomorrow morning". Any longer or more personal
// question gets its card with a line that it is not a go-ahead.
export const short=question=>sentences(question).length<2 && plain(question).split(' ').length<=8 && !first.test(plain(question).replace(ours,' '));
