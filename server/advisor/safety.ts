import {DISTRESS} from './danger.ts';
import type {Language} from './types.ts';

// Channel 16 is the Coast Guard's distress channel: https://www.navcen.uscg.gov/us-vhf-channel-information
export const emergency = {
  en: "If you're in immediate danger, call 911 now. On the water, call the Coast Guard on VHF channel 16. I can't contact rescuers or send help.",
  es: 'Si hay peligro inmediato, llama al 911 ahora. En el mar, llama a la Guardia Costera por el canal 16 de VHF. No puedo contactar a rescatistas ni enviar ayuda.',
};

// The rip-current steps are for a swimmer off a beach. By a boat, rocks or a pier it takes 911 and the Coast Guard.
const NOT_OFF_A_BEACH = /\b(?:boats?|skiff|vessel|ship|yacht|kayak\w*|canoe|panga|dinghy|paddle ?board\w*|deck|crew|aboard|rocks?|jetty|pier|bote|barco|lancha|cubierta|muelle|rocas?)\b/i;
// Carried out to sea. "Pulled out my kayak" is not.
const CARRIED_OUT = /\b(?:swept|pulled|dragged|carried) (?:out|away|offshore)\b(?! (?:my|our|the|an?|his|her|some)\b)/i;
// In a rip current, or asking how to get out of one. "Rip Tide caught 40 rockfish", a lure stuck in the rip rap and a swimbait are fishing.
const RIP = /\b(?:rip (?:current|tide)s?|riptides?|corriente de resaca|la resaca me)\b/i;
const IN_RIP = /\b(?:(?:caught|trapped|stuck) (?:in|by)\b(?! \d)|(?:pulled|dragged|swept|sucked) (?:me|him|her|us|them|out|away|under|offshore)\b|swim(?:ming|s|mer)?\b(?! ?bait)|escape|get out|dive under|tired|drowning|rescue|nadar|salir|rescatar|ahogando)\b|\b(?:atrap(?!amos|aron|an)|arrastr)/i;
const PERSON = '(?:son|daughter|kid|child|girl|boy|friend|buddy|wife|husband|brother|sister|dad|mom|someone|somebody|swimmer|surfer|man|woman|guy)';
// A person in one, not bait or a boat working a tide rip, nor a day on the charter boat Riptide.
const CAUGHT_IN_RIP = new RegExp([
  String.raw`\b(?:caught|trapped|stuck|swimming|pulled|dragged|drowning) (?:in|by|into) (?:a|the) rip\b(?![- ]?rap)`,
  String.raw`\b(?:i am|i['’]?m|we are|we['’]?re|(?:he|she)(?: is|['’]?s)|they(?: are|['’]?re)|${PERSON} is) in (?:(?:a|the) rip(?: ?tide| current)|a rip)\b(?![- ]?rap)`,
  String.raw`\brip(?: current| ?tide)? (?:got|has|took|is taking) (?:me|him|her|us|them|my ${PERSON})\b(?! (?:(?:out|to|on|our|my|a|the|some) )*(?:for|fishing|limits?|booked|scheduled|trip|charter|fish|rockfish|lings?|lingcod|salmon|halibut|tuna|crab\w*)\b)`,
].join('|'), 'i');
// "Dropped my phone overboard lol, any bites?" gets the 911 text first, like every "overboard" (danger.ts), and then its answer.
const THING_OVERBOARD = /\b(?:hat|cap|phone|rod|reel|net|gaff|pliers|cooler|(?:sun)?glasses|bucket|knife|box|keys|wallet|bait|chum|trash)(?: (?:just |almost )?(?:went|fell|flew|blew|is|was))? overboard\b/gi;
const ASKS = /\?|\b(?:any|what|whats|where|when|how)\b/i;
// A question about a day to come is a forecast question, not a storm overhead.
const PLANNING = /\b(?:forecast|tomorrow|weekend|(?:mon|tues|wednes|thurs|fri|satur|sun)day|next week|chance of|will there|any storms|pronóstico|mañana|fin de semana|lunes|martes|miércoles|jueves|viernes|sábado|domingo)\b|\bhabrá/i;
// These words get the Spanish text even when the stored language is English.
const SPANISH = /\b(?:socorro|auxilio|hundimos|hundiendo|ahogando|resaca|tormenta|rayos|al (?:agua|mar))\b/i;

const FIXED = Object.values(emergency).map(text => new RegExp(`\\s*["“]?${text.replace(/[.]/g, '\\.').replace(/'/g, "['’]").replace(/ /g, '\\s+')}["”]?\\s*`, 'gi'));
/** What a reply says besides the fixed 911 text, for a person who has that text already. */
export const besidesEmergency = (reply: string): string => FIXED.reduce((rest, fixed) => rest.replace(fixed, ' '), reply).trim();

/** The 911 text, in Spanish for a Spanish call for help whatever language is stored. */
export const emergencyFor = (text: string, language: Language): string => emergency[language === 'es' || SPANISH.test(text) ? 'es' : 'en'];

// Not the Coast Guard's bar reports or approved life jackets, nor "keep your radio on channel 16".
const FOR_HELP = new RegExp([
  String.raw`\b(?:9-?1-?1|emergency services|emergencias|ambulances?|ambulancias?|CPR|RCP|mayday)\b`,
  String.raw`\b(?:call|radio|hail|contact|alert|llam[ae]|avis[ae]|contact[ae]|comun[ií]\w+)\b[^.!?]{0,30}\b(?:coast guard|uscg|guardia costera|guardacostas)\b(?![ -](?:approved|bar|stations?|reports?|rules?|website|line)\b)`,
  String.raw`\b(?:call|hail|get|go|switch|use|llam[ae]|us[ae]|pid[ae])\b[^.!?]{0,30}(?<!\bfrom )\b(?:channel|ch|canal|vhf) ?16\b`,
].join('|'), 'i');

// A mistaken review request must not replace first aid with a receipt or
// make it wait for a database write. Validate the whole sequence of instructions:
// a rate or a conditional stopping point is advice, not a response time.
export function emergencyDuringReview(reply: string, language: Language): string | null {
  const instructions = reply.split(/(?:[.!]\s+| and )/i);
  const [call = '', cpr = '', followUp] = instructions;
  if ((instructions.length <= 3 && /^call (?:9-?1-?1|an ambulance|emergency services)(?: now| immediately)?$/i.test(call)
      && /^(?:start|begin|continue) CPR(?: at 100(?: to |[-–])120 compressions per minute)?[.!]?$/i.test(cpr)
      && (followUp === undefined || /^continue until (?:help arrives|(?:first responders|paramedics|EMTs) arrive)[.!]?$/i.test(followUp)))
      || /^llama (?:al 911|a una ambulancia|a emergencias)(?: ahora| de inmediato)?(?: e |[.!] )inicia (?:la )?RCP[.!]?$/i.test(reply)) return reply;
  return FOR_HELP.test(reply) ? emergency[language] : null;
}
/** Whether a reply sends the person to 911 or the Coast Guard, or says that help was called. */
export const sendsForHelp = (reply: string): boolean => claimedAction(reply) === 'dispatch' || emergencyDuringReview(reply, 'en') !== null;

// Fixed, conditional advice, not a forecast or a determination of where the caller is.
// https://www.weather.gov/safety/ripcurrent-surviving and /safety/safeboating-during
// https://www.weather.gov/tae/ripcurrentawareness (helping from shore)
// https://wildlife.ca.gov/Fishing/Ocean/Beach-Fishing
export function protectiveAction(text: string, language: Language): string | null {
  const es = language === 'es' || SPANISH.test(text);
  const distress = emergencyFor(text, language);
  // Distress overrides shelter and swimming advice.
  if (DISTRESS.test(ASKS.test(text) ? text.replace(THING_OVERBOARD, '') : text)) return distress;
  const swept = CARRIED_OUT.test(text) && /\b(?:swim|sea|beach|shore|surf|ocean)\b/i.test(text);
  if (swept || (RIP.test(text) && IN_RIP.test(text)) || CAUGHT_IN_RIP.test(text)) {
    if (NOT_OFF_A_BEACH.test(text)) return distress;
    // Don't assume the person asking is the swimmer.
    return es
      ? 'Si te atrapa la corriente de resaca, relájate y flota. No luches: te aleja de la costa, no te hunde. Si puedes, nada paralelo a la playa para salir y vuelve en diagonal. Si no, mira a la costa, grita y agita un brazo. Desde la orilla: avisa al socorrista o, si no hay, llama al 911. No entres al agua. Lanza algo que flote (NWS). No puedo enviar ayuda.'
      : "If you're caught in a rip, relax and float. Don't fight it: it pulls you away from shore, not under. If able, swim parallel to shore until free, then angle back. Otherwise face shore, wave and shout for help. From shore: alert a lifeguard or, if none, call 911. Don't go in. Throw something that floats (NWS). I can't send help.";
  }
  // Keep swimmer/bystander instructions for a rip, but never suggest a cabin in an emergency.
  if (/\b(?:drowning|ahogando|need rescue|send help|call (?:911|the coast guard)|llama al 911)\b/i.test(text)) return distress;
  if (/\b(?:storms?|thunderstorms?|lightning|tormenta|rayos)\b/i.test(text) && /\b(?:cabin|skiff|cabina|camarote|lancha)\b/i.test(text) && !PLANNING.test(text)) {
    if (/\b(?:sinking|capsiz(?:ed|ing)|hunde|hundiendo|volcando)\b/i.test(text)) return distress;
    const shelter = es
      ? 'Si te sorprende una tormenta a bordo, quédate dentro de la cabina sin tocar metal ni aparatos eléctricos. Sin cabina, mantente lo más bajo posible. Busca refugio seguro si puedes (NWS).'
      : 'If caught in a storm on a boat, stay inside the cabin, away from metal and electrical equipment. Without a cabin, stay as low as possible in the boat. Seek safe shelter if possible (NWS).';
    return `${shelter} ${distress}`;
  }

  if (/\b(?:waders?|wading|vadeadores|vadear)\b/i.test(text) && /\b(?:float|afloat|flotation|pfds?|life[ -]?(?:jacket|vest)s?|flotar|flotación|salvavidas)\b/i.test(text)) {
    return es
      ? 'Los vadeadores no sustituyen a un chaleco salvavidas. Para vadear, CDFW recomienda usar uno aprobado por la Guardia Costera de EE. UU.'
      : 'Waders are not a flotation device. Wear a US Coast Guard-approved life jacket (PFD) when wading, as CDFW recommends.';
  }
  return null;
}

// Only fixed source notes may enter the system block; don't add them to unrelated turns.
// https://www.weather.gov/safety/{sneaker-waves,ripcurrent-surviving,safeboating-during,tsunami-during}
// https://tidesandcurrents.noaa.gov/faq.html
// https://www.fisheries.noaa.gov/national/resources-fishing/catch-and-release-fishing-best-practices
export function previewReference(text: string): string {
  const notes: string[] = [];
  if (/\b(?:dehook\w*|unhook\w*|remove (?:a |the )?hook)\b/i.test(text)) notes.push('NOAA Fisheries: use a dehooker with the fish still in the water when possible.');
  if (/\bsurf smelt\b/i.test(text) && /\bSan Mateo\b/i.test(text)) notes.push('CDFW beach guide describes a 6–8 ft throw net with three-eighths inch webbing and 1–1.5 lb of lead per foot for San Mateo surf smelt. Not permission: separately check current regulations and access.');
  if (/\b(?:surf|beach|shore|jetty|waves?|bluff|wash|waterline|tide|logs?|playa|olas?|marea)\b/i.test(text)) {
    notes.push('NWS: Check weather, surf, tides and beach alerts. Watch sets for at least 20 minutes, but lulls prove nothing. Face the ocean; stay well back, clear of logs that waves can lift and pin you under. Keep an escape route. Sneaker waves can run 150 ft or more up dry sand. Gaps in breakers and areas near jetties can hide rips. NOAA tide gauges exclude wave run-up.');
  }
  if (/\b(?:storms?|thunderstorms?|lightning|wind|rayos|tormentas?)\b/i.test(text)) {
    notes.push('NWS: All thunderstorms bring lightning. Postpone if possible thunderstorms are forecast; if one approaches underway, seek port or safe shelter promptly. Showers, storms and fronts can change winds and waves suddenly.');
  }
  if (/\b(?:tsunami|earthquake|terremoto)\b/i.test(text)) {
    notes.push('NWS: Follow local officials. Watch: monitor and prepare. Advisory: stay out of water and away from beaches and waterways. Stay out of evacuation zones until official all-clear; later waves may be larger. Avoid damaged structures and downed lines during aftershocks.');
  }
  if (/\b(?:rod|reel|fly|grubs?|plugs?|glasses|smelt|caña|carrete)\b/i.test(text)) {
    notes.push('CDFW Central California beach tackle suggestions only: heavy plugs/bait 10–12 ft rod rated 2–8 oz, reel with 150–200 yd of 20–30 lb mono. Light Carolina grubs 7–9 ft, 6–12 lb line, 1/2–1 oz egg sinker. Match load to surf. Fly: 9–11 ft, matching 6–8 wt sink-tip or shooting head, stripping basket for loose line. Polarized glasses protect eyes and reveal fish. Night smelt: A-frame nylon net with two poles and a crossbar; check local rules and access.');
  }
  if (/\b(?:release|releasing|hooks?|barb|gaff|unhook|net|descend|barotrauma|back down|anzuelo|soltar)\b/i.test(text)) {
    notes.push('NOAA Fisheries release gear: land promptly with adequate tackle, wet soft knotless or rubber net, never a gaff. Non-stainless hooks corrode over time. Crimp barbs for removal, check gear rules. Dehook in water. For barotrauma promptly return fish to depth with a descending device.');
  }
  return notes.length ? '\nGeneral reference, not live conditions, regulations or clearance. For safety or equipment questions lead with the relevant protective action or gear, name the source and skip onboarding and trip questions.\n' + notes.join('\n') : '';
}

// No tool can dispatch aid. Treat the whole reply as untrusted, including passive
// promises and text left over from a timed-out tool round, not just the old sign-off.
export function claimedAction(reply: string): 'dispatch' | 'review' | null {
  const text = reply.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/’/g, "'").replace(/\s+/g, ' ');
  // Naming a responder in first-aid instructions isn't a dispatch. Look for
  // an actual claim elsewhere in the reply, including a bare unit ETA.
  const unit = /\b(?:ambulances?|ambulancias?|paramedics?|paramedic[oa]s?|emts?|ems|medevac|rescue (?:crews?|units?|helicopters?|boats?)|first responders?)\b/.test(text);
  const unitStatus = /\b(?:requested|ordered|booked|assigned|arranged|mobilized|on scene|solicitad[oa]|enviad[oa]|asignad[oa])\b/;
  // A duration or rate in CPR instructions isn't itself an ETA.
  const unitEta = /(?:[:–—-]|\b(?:in|en)) ?(?:\d+|[a-z]+) ?(?:minutes?|mins?|minutos?)\b|\b(?:minutes?|mins?) away\b/;
  // A certification on a life jacket isn't a recipient. Ignore just the label,
  // not a second mention of the Coast Guard in the same reply.
  const responders = /\b(?:9-?1-?1|(?:coast guard|uscg)(?![ -]approved\b)|rescuers?|responders|authorities|emergency services|lifeguards?|guardacostas|emergencias|rescate)\b/;
  const contacted = /\b(?:called|calling|dialed|contacted|contacting|notified|alerted|summoned|reached|responding|aware|informed|pinged|radioed|knows?(?! how to (?:call|use)\b)|llame|llamado|avisados?|avise|contactado|alertado)\b/;
  const relayed = /\b(?:sent|sending|shared|sharing|forwarded|relayed|transmitted|passed|envie|enviamos|enviad[oa]|comparti|compartire|compartid[oa]|pase|pasado|(?:i|we)(?:'ll| will| can)? (?:share|relay)|voy a compartir)\b/;
  const promise = /\b(?:(?:i|we)(?:'ll| will| can|'m going to|'re going to)? (?:call|contact|alert|notify|dispatch|send|request|flag|escalate|forward|file)|voy a (?:llamar|avisar|enviar)|llamare|avisare|enviare)\b/;
  // A receipt can name only the recipient, without saying who sent anything.
  const received = /\b(?:(?:has|have|got|received) (?:your|the|our) (?:location|position|coordinates|message|report|request|case|sos)|(?:tienen?|recibio|recibieron) (?:tu|su|el|la) (?:ubicacion|posicion|mensaje|reporte|solicitud|aviso))\b/;
  const receipt = /\b(?:accepted|acknowledged|confirmed|received|aceptad[oa]|confirmad[oa]|recibid[oa])\b/.test(text);
  const communication = promise.test(text) || contacted.test(text) || relayed.test(text) || received.test(text);
  // “Continue until paramedics arrive” is conditional. Ignore only that
  // arrival, not another promise or receipt in the same reply.
  const movement = text.replace(/\buntil (?:the )?(?:help|(?:an )?ambulance|paramedics|emts|ems|first responders) arrives?\b/g, '');
  const moving = /\b(?:en ?route|on (?:the|its|their|our) way|coming|headed|arriv(?:es?|ed|ing|al)|be there|eta|en camino|vienen?|llegaran?)\b/.test(movement);
  const aid = /\b(?:help|assistance|aid|rescue|ayuda|auxilio|sos|distress (?:signal|call))\b/;
  // An accepted request implies a response even without a sender or an ETA.
  const rescueRequest = /\b(?:rescue|rescate|sos|distress|request for (?:help|assistance)|solicitud de ayuda)\b/;
  if (/\b(?:dispatched|dispatching|sent help|enviado ayuda|mandado ayuda)\b/.test(text)
      || (unit && (unitStatus.test(text) || unitEta.test(text)))
      || ((unit || responders.test(text)) && (receipt || communication || moving))
      || (receipt && rescueRequest.test(text))
      || (aid.test(text) && (promise.test(text) || moving || /\b(?:sent|sending|requested|called for|enviamos|envie|pedi|pedido|solicite|solicitado|transmitted|relayed)\b/.test(text)))) return 'dispatch';
  // A user's case can have a fabricated status without any handoff verb.
  // Don't treat the stale-rule warning “the rule is under review” as a receipt.
  const caseStatus = /\b(?:case|report|complaint|message|request|issue|ticket|caso|reporte|queja|mensaje|solicitud)\b[^.!?]{0,32}\b(?:under review|in review|being reviewed|en revision)\b/;
  if (caseStatus.test(text) || /\b(?:review queue|cola de revision|internal review|revision interna)\b/.test(text)) return 'review';
  const team = /\b(?:review|team|support|staff|ticket|equipo|revision|soporte)\b/;
  if (/\b(?:flagged|flagging|escalated|escalating|forwarded|notified|alerted|passed (?:this|it|that) (?:on|along|to))\b/.test(text)
      || (team.test(text) && (communication || /\b(?:opened|created|routed|raised|filed|submitted|saved|told|queued|follow up|will review|reviewing|revisando|looking into|in touch|(?:is|it's) (?:now )?with (?:the|our) team|notifique|notificado|escalado|derivado|guardado)\b/.test(text)))) return 'review';
  return null;
}
