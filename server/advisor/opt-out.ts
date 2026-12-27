// Opt-outs in a person's own words, inside a longer message (AGE-6621): "I never signed up, take my number off your list".
// US rules count any reply a reasonable person would take for one (47 CFR 64.1200(a)(10)), and our Spanish texts themselves
// say "darte de baja". intents.ts reads the bare stop words; this file finds one clear request anywhere in a message. It works
// when the model is off, capped or slow, and takes effect as the text is stored. What it does not recognise reaches the
// model, which has the stop_texts tool. So a phrase that may be a call for help ("get me out of this") is left to the model.
// A wrong guess costs one text: the confirmation says how to turn the texts back on, and names 911 for a call for help that
// no word list knows.
import {mayBeDanger} from './danger.ts';

type Found = 'en' | 'es' | null;

const POLITE = '(?:please|pls|plz|thanks|thank you|thx|now|por favor|porfa|porfavor|gracias|ya)';
const MSGS = '(?:texts|txts|messages|msgs|sms|notifications|communications)', MSG = `(?:${MSGS}|text|txt|message|msg)`;
const LINE = '(?:my|this) (?:cell |phone )?(?:number|phone|cell|line|mobile)';
const WHO = `(?:me|us|${LINE})`;
/** What the list is called, after "take me off". A crew or a report is not one. */
const LIST = `(?:(?:your|ur|this|the|all|any|every|these|of|entire|whole|future|further) )*(?:(?:text(?:ing)?|sms|mailing|contact|phone|subscriber|distribution|skippercast) )*(?:lists?|system|database|service|contacts|records|skippercast|everything|${MSG})`;
const UNSUB = 'un ?s(?:ub|us)(?:s?c?r?i?be?)?';   // and the usual misspellings
/** The request ends here, or goes on with something that does not narrow it ("stop texting me at night" is not an opt-out). */
const EN_END = `(?= ,|$| (?:${POLITE}|asap|again|any ?more|ever|at all|already|ok|right now|immediately|completely|entirely|totally|permanently|for good|for real|altogether|forever|going forward|or|and|but|even|because|cuz|bc|since|i|im|ive|its|this is|wrong number|here|from (?:you|u|yall|your|this (?:number|service)|skippercast)|(?:to|on|at) (?:${WHO}|it))(?: |$))`;
const EN = [
  `(?:stop|quit|cease) (?:(?:text|txt|messag|msg|contact)ing(?: ${WHO})?|(?:spamming|bothering|harassing|blowing up|reaching out to) ${WHO})`,
  `(?:stop|quit|cease) sending (?:(?:me|us|any|all|more|of|these|those|the|your|ur) )*(?:${MSG}|stuff|updates|anything(?: else)?|these|this)`,
  `(?:stop|quit) (?:getting|receiving) (?:(?:any|all|more|of|these|those|the|your|ur) )*${MSGS}`,
  `stop (?:(?:these|all|your|the) )*${MSG}`,
  `(?:stop|end|cancel|discontinue|cease|halt|terminate|suspend|turn off|shut off|close(?: out)?) (?:(?:all|my|of|these|those|the|your|ur|any|further|future) )*(?:${MSGS}(?: by text)?|(?:text(?:ing)?|sms) (?:subscription|service))`,
  `(?:make|want|need|like) (?:(?:all|these|those|the|your|ur) )*${MSGS} (?:to )?(?:stop|stopped|end|ended|off|gone)`,
  `${MSGS} (?:(?:need|have|has|got) to|gotta|must) (?:stop|end)`,
  `(?:turn|shut) (?:(?:all|my|these|those|the|your|ur) )*${MSGS} off`,
  `(?<!\\b(?:i|we) )(?:dont|do not|never|and not) (?:ever )?(?:text|txt|message|msg|contact|bother) (?:${WHO}|again|any ?more)(?! (?:right )?now)`,
  `(?<!\\b(?:i|we) )(?:dont|do not|never) (?:ever )?send (?:(?:me|us) )?(?:(?:any|another|more|anymore|these) )*(?:${MSG}|anything(?: else)?)`,
  `no (?:further|mas) ${MSGS}|no more ${MSG}|(?<=\\b(?:want|need) )(?:no|zero) ${MSGS}|no ${MSGS} (?:please|pls|plz|at all)`,
  `(?:dont|do not|no longer) (?:want|need|wanna|wish|care) (?:(?:to|get|receive|any|anymore|more|these|your|ur|further) )*${MSG}`,
  '(?:dont|do not|no longer) want to hear from (?:you|u|yall|skippercast)|cease and desist|(?<=^|, |please |pls |just |and )leave (?:me|us) alone',
  `(?:not|no longer) interested in (?:(?:getting|receiving|any|more|these|your|ur) )*${MSGS}`,
  '(?:revoke|revoking|withdraw|withdrawing) (?:my |all )?(?:consent|permission)(?: to (?:be )?(?:text|contact|message)(?:ed)?(?: me)?)?',
  `(?:${UNSUB}|unlist|unenroll) ${WHO}(?: (?:from|of) ${LIST})?|(?:${UNSUB}|opt out) (?:from|of) ${LIST}`,
  `(?:want|like|need|trying|ready) to (?:be )?(?:unsubscribe|opt out|unsubscribed|opted out)(?: (?:of|from) ${LIST})?`,
  `opt ${WHO} out(?: (?:of|from) (?:${LIST}|(?:all )?this))?`,
  `(?:take|get|remove|delete|erase|drop|pull) (?:me|us|(?:my|this|the) (?:cell |phone )?(?:number|phone|cell|contact|name)) (?:off|from|out)(?: of)? ${LIST}`,
  '(?<=^(?:please |pls |just )?(?:stop and )?)(?:remove|unlist) (?:me|us)(?: from this)?(?= [a-z ]*$|$)|(?:remove|delete|erase|lose|drop) my (?:cell |phone )?(?:number|contact)|lose this number',
].map(source => new RegExp(`\\b(?:${source})${EN_END}`, 'g'));

const MENSAJES = '(?:mensajes|mensajitos|msjs|textos|sms|notificaciones)';
const LISTA = `(?:(?:su|sus|tu|tus|la|las|el|los|esta|este|estos|todas|todos|toda) )*(?:lista|listas|sistema|base de datos|servicio|contactos|suscripcion|${MENSAJES})`;
const ES_END = `(?= ,|$| (?:${POLITE}|ahora|mas|nunca mas|jamas|otra vez|de nuevo|aqui|y|o|pero|porque|a este (?:numero|telefono)|a mi (?:numero|telefono|celular)|de (?:ustedes|uds|ti|usted)|definitivamente|para siempre)(?: |$))`;
const ES = [
  `(?:dejen?|deja|paren?|para) de (?:escribir|textear|contactar|molestar)(?:me|nos)`,
  `(?:dejen?|deja|paren?|para) de (?:mandar|enviar)(?:me|nos)? (?:(?:mas|estos|esos|sus|tantos|los|tus) )*(?:${MENSAJES}|cosas)`,
  `(?:dejar|parar) de (?:recibir|mandar|enviar)(?:me|nos)? (?:(?:mas|estos|esos|sus|tantos|los|tus) )*${MENSAJES}|parar (?:(?:todos|los|estos|sus) )*${MENSAJES}`,
  'dej(?:a|e|en)(?:me|nos) en paz',
  '(?:ya )?no (?:me |nos )?vuelv(?:a|an|as) a (?:escribir|textear|contactar|mandar|enviar)(?:me|nos)?(?: nada| mensajes)?',
  `(?:ya )?no (?:me|nos) (?:escrib(?:a|as|an)|texte(?:e|es|en)|contact(?:e|es|en)|molest(?:e|es|en))`,
  `(?:ya )?no (?:me|nos) (?:mand(?:e|es|en)|envi(?:e|es|en)) (?:mas|nada|(?:(?:mas|estos|sus) )*${MENSAJES})`,
  `(?:ya )?(?:no mas|basta de) ${MENSAJES}`,
  `(?:ya )?no (?:quiero|queremos|deseo|recibir) (?:(?:recibir|mas|sus|estos|que me manden|que me envien) )*(?:${MENSAJES}|nada (?:mas )?de (?:ustedes|uds|usted|ti))`,
  '(?:ya )?no quiero que me (?:escriban?|escribas|contacten?|texteen?)',
  `(?:saque|quite|borre|elimine)n? (?:mi|este) (?:numero|telefono|celular)(?: del? ${LISTA})?|(?:saca|quita|borra|elimina|sacar|quitar|borrar|eliminar) mi (?:numero|telefono|celular)(?: del? ${LISTA})?`,
  `(?:(?:saque|quite|borre|elimine)n?|baj(?:a|e|en)|saca|quita|borra|elimina|sacar|quitar|borrar|eliminar)(?:me|nos) del? ${LISTA}`,
  `(?:dar(?:me|nos|se)?|den(?:me|nos)?|deme|dame|damos|doy) de baja(?: del? ${LISTA})?`,
  `(?:cancelen?|cancela|cancelar|suspendan?|suspende|detengan?|paren) (?:definitivamente )?(?:(?:mi suscripcion a|todos|los|estos|sus) )*(?:${MENSAJES}|envios)`,
].map(source => new RegExp(`\\b(?:${source})${ES_END}`, 'g'));

/** Lower case, no accents or apostrophes; a comma or dash stays as " ,". "#" is how people write "number". */
export const wordsOf = (sentence: string): string => sentence.normalize('NFD').replace(/[\p{M}'’]+/gu, '').toLowerCase().replace(/#(?!\d)/g, ' number ')
  .replace(/[,:()—–]+| - /g, ' , ').replace(/[^a-z0-9,]+/g, ' ').replace(/(?: ,)+/g, ' ,').trim();

/** A question about texts, not a request: "how do I stop texts?", "can I turn off the texts at night?". */
const ABOUT = /^(?:how|what|when|where|who|why|which|does|did|is|are|do (?:i|you|u)|(?:will|would) (?!you|u)|should|can i|could i|if (?:i|a|my|he|she|they)|am i|como|que|cuando|donde|quien|cual|puedo|si (?:yo|mi|me doy))\b/;
/**
 * Just before the request: it is refused ("don't stop texting me", "I never asked you to stop texting me") or somebody else's
 * ("my buddy won't stop texting me", "my wife wants you to stop texting me").
 */
const EN_NOT = /\b(?:dont|do not|didnt|did not|not|never|havent|have not|wont|will not|doesnt|cant)(?: (?:ever|even|really|please|just|you|u|that|to|should|want|need|think|mean|say|said|ask|asked|tell|told))* $|\b(?:got|get|getting|gotten|received|he|she|they) $|\b(?:says?|said|told|asked|wants)(?: (?:you|u))?(?: to)?(?: ,)? $|(?<!\b(?:you|u|yall|guys|somebody|someone|want|like|need|trying|please|skippercast)) to $/;
const ES_NOT = /\b(?:no|nunca|jamas) $|\bno (?:quiero|queremos)\b[a-z ]*$|\b(?:dice|dijo|dicen|quiere|quieren|pide|pidio)(?: que)?(?: quiere)?(?: ,)? $|\b(?:quiere|pide) que me $/;
/** These read like the words above and still are requests: "I said stop texting me", "if you don't stop texting me". */
const THEIRS = /(?:\bi (?:said|say|told (?:you|u) to|asked (?:you|u) to)|\bif (?:you|u) (?:dont|do not))(?: ,)? $/;
/** After it, a time or a topic: only part of the texts is unwanted, and the model can ask. */
const PARTLY = /^[^,]*\b(?:about(?! any(?:thing|more))|until|till|unless|except|while|during|before|when|at night|sobre|hasta|mientras|cuando|excepto|menos|salvo)\b| (?:until|till|unless|except|hasta|excepto|salvo|photos?|pics?|pictures?|posting|fotos?) /;
/**
 * Left to the model, whatever else it says: somebody may be in trouble ("Stop! We are taking on water": a stopped person gets
 * no answer), or in Spanish wants to keep some of the texts. The single words are wider than danger.ts, which is asked too: here
 * a wrong guess costs nothing while the model answers.
 */
const NOT_SURE = /\b(?:water|sink\w*|sank|mayday|overboard|(?<!\bfor (?:all )?(?:the|your|ur) )help|911|coast guard|hurt|bleed\w*|drown\w*|rescue|emergency|stuck|strand\w*|rocks?|reef|fire|smoke|fog|swell|leak\w*|injur\w*|breath\w*|capsiz\w*|adrift|chest|chok\w*|swept|fell (?:off|down|from|over)|cliff|bluff|bilge|without (?:him|her|them)|giving out|cant (?:stand|feel|move|see|swim)|agua|hund\w*|ayuda|auxilio|socorro|emergencia|herid\w*|ahog\w*|fuego|incendio|cayo|rocas?|muelle|orilla|corriente|respira\w*|aire|quitarme la vida)\b|\b(?:solo|solamente|nomas) (?:el|la|los|las|alertas|quiero|manden|mandenme)\b|\bpero (?:yo|si|sigan)\b/;

/**
 * Something to keep, anywhere outside the request: a kind of text ("weather alerts are fine"), "keep", "only the ...", or a clause
 * that asks ("but send me the tides"). Naming one is enough, on either side: the words alone cannot tell "your alerts are useless,
 * please stop" from "I love the alerts, please stop", and the model can ask. Not "you keep texting me" or "text me again and I
 * call my lawyer". Nor a limit: "just for tonight", "once a week is plenty".
 */
const TOPIC = 'alerts?|warnings?|advisor(?:y|ies)|forecasts?|reminders?|notices?|updates?|reports?(?! (?:you|u|this|it|them)\\b)|conditions|weather|tides?|closures?|confirmations?|rule changes?|alertas?';
const SEND = '(?:send|tell (?:me|us)|text|txt|message|msg|give|continue|resume|allow|notify|alert|warn|let (?:me|us) know|leave (?:\\w+ ){1,3}on)';
const SPAN = '(?:night|day|morning|weekend|week|month|season|winter|summer|year|trip)';
const WISH = [
  `\\b(?:${TOPIC})\\b`, '\\bkeep(?! (?:texting|messaging|contacting|bothering|spamming|harassing|blowing|getting|receiving|up)\\b)',
  '\\bstill (?:the|my|your|sending|send|them|want|like|coming)\\b', '\\b(?:just|only) (?:the|send|want)\\b',
  `(?:^|, |\\b(?:and|but|then|instead) )(?:(?:please|pls|plz|just|only|also|do|still|you can|u can|feel free to) )*${SEND}\\b(?!(?: me| us)? (?:again|one more|once more|any ?more)\\b)`,
  '(?<!\\b(?:dont|not|never|longer) )\\b(?:want|like|love|prefer|wanna) (?:to )?keep\\b', '(?<!\\benough )\\b(?:is|are|be) (?:enough|plenty|fine|ok|okay|welcome)\\b',
  `\\bfor (?:now|today|tonight|(?:the|this) (?:rest|${SPAN}))\\b`, `\\b(?:just|only|at least) (?:on|at|during|after|before|until|today|tonight|this ${SPAN})\\b`,
].join('|');
/** After the request any "but" is enough too ("stop texting me, but if a storm comes ..."), and "less", "start again", "once a day". */
const WISH_BEFORE = new RegExp(WISH), WISH_AFTER = new RegExp(`${WISH}|\\b(?:but|pero|menos)\\b(?! (?:thanks|thank you|thx|gracias)\\b)`
  + `|\\b(?:less|fewer|weekly|(?:start|try|begin)(?: \\w+)? (?:again|back|tomorrow)|(?:once|twice|one|two)(?: \\w+)? (?:a|per|every) ${SPAN})\\b|^(?:[^,]* , )?(?:just |only |at least |maybe )?for (?!good\\b|real\\b|the l(?:ast|ove)\\b)`);
/** The request waits for something: "after Christmas, please stop", "when I get home stop texting me". Not "if you can, stop". */
const LATER = new RegExp(`(?:^|, |\\b(?:so|and|but) )(?:(?:if|when|whenever|while|once|after|before|until|till|unless|as soon as) (?!again\\b|more\\b|all\\b|possible\\b|i (?:appreciate|block|report|call|sue)\\b|(?:you|u) (?:can|could|would|please|dont mind|(?:get|see|read) this)\\b)`
  + `|from (?!now on\\b)|(?:starting|beginning|during|tonight|tomorrow|next ${SPAN}|on (?:\\w+days?|(?:the )?weekends?)|at night)\\b)[^,]*(?: ,)? $`);

/**
 * The last words of a sentence that says why: "I sold the boat, please stop". Without "please" the reason has to be about the
 * texts ("this is spam, stop"): "twitch, twitch, stop" is how somebody works a lure.
 */
const WHY = '(?:texts?|texting|txts?|messages?|messaging|msgs?|spam\\w*|sign(?:ed)? up|subscribed?|ask(?:ed)? for|interested|wrong (?:number|person|guy)|my mind|annoying|enough|no more|no thanks|reporting)';
const ENDS = new RegExp(`(?<=(?:,| so| and| but) (?:please|pls|plz) |\\b${WHY}\\b[^,]* , )(?:stop|unsubscribe)(?: (?:it|now|this))?$`, 'g');

const asks = (words: string, patterns: readonly RegExp[], notTheirs: RegExp): boolean => patterns.some(pattern => [...words.matchAll(pattern)].some(match => {
  const before = words.slice(0, match.index).replace(/(?:please|pls|plz|por favor) $/, ''), after = words.slice(match.index + match[0].length);
  return (THEIRS.test(before) || !(notTheirs.test(before) || LATER.test(before))) && !PARTLY.test(after) && !WISH_BEFORE.test(before) && !WISH_AFTER.test(after);
}));

/** Nothing but the request: "please stop", "can you stop?", "No thanks, stop", "I asked you to stop", "stop and unsubscribe". */
const BARE_EN = new RegExp(`^(?:(?:${POLITE}|just|and|ok|okay|hey|hi|no|nope|nah|(?:im )?not interested|wrong number|i said|(?:can|could|will|would) (?:you|u)|(?:(?:i|we) (?:want|would like)|id like) to|i (?:need|want|asked|told) (?:you|u) to) )*(?:(?:stop+|stpo)(?: it| this| these| all)?|${UNSUB}|opt out)(?: and (?:stop|${UNSUB}|opt out))?(?: (?:${POLITE}|forever|immediately|asap|right now|already|completely))*$`);
const BARE_ES = new RegExp(`^(?:${POLITE} )*(?:alto|parar)(?: ${POLITE})*$`);
export const bare = (words: string): Found => BARE_EN.test(words) ? 'en' : BARE_ES.test(words) ? 'es' : null;

/** A signature, not part of the message: "Sent from my iPhone", "Get Outlook for iOS", "Thanks, Mike". */
const SIGNED = /^(?:(?:sent (?:from|via|using)|get outlook for|enviado (?:desde|con)) [a-z0-9 ]+|(?:thanks|thank you|thx|gracias)(?: ,)?(?: (?!(?:stop|quit|cancel|end|remove|delete|no|dont|uns[a-z]+)\b)[a-z]+){0,2})$/;
/** A name and a phone number on their own lines at the end. Not in capitals: "STOP", then "DAD FELL", is for the model. */
const NAME = "\\p{Lu}(?:[\\p{L}'’]*\\p{Ll})?\\.?";
const NAMED = new RegExp(`\\n[ \\t]*(?:[-–—]+\\s*)?${NAME}(?: ${NAME}){0,2}\\s*(?:\\n[\\d ()+.-]{7,20})?$`, 'u');

/** The language of a clear request to end the texts anywhere in the message, or null. */
export function optOutInside(text: string): Found {
  const found = request(text);
  return found && !NOT_SURE.test(wordsOf(text)) && !mayBeDanger(text) ? found : null;
}

function request(text: string): Found {
  const sentences = text.trim().replace(NAMED, '').split(/(?<=[.!?;])\s+|\n+/).map(s => s.trim()).filter(s => s && !SIGNED.test(wordsOf(s)));
  // Every way to STOP below looks at the rest of its own sentence (asks) and at the other ones: "Stop texting me. Send me the tides".
  const said = sentences.map(wordsOf), firstWish = said.findIndex(s => WISH_BEFORE.test(s)), lastWish = said.findLastIndex(s => WISH_AFTER.test(s));
  const wishBeside = (i: number): boolean => lastWish > i || (firstWish >= 0 && firstWish < i);
  // "I never signed up. Please stop". Not the first sentence: "Stop! The bite is on".
  const last = text.includes('?') || wishBeside(said.length - 1) ? null : bare((said.at(-1) ?? '').replace(/ ,/g, ''));
  if (last) return last;
  for (const [i, words] of said.entries()) {
    if (wishBeside(i)) continue;
    if (asks(words, [ENDS], EN_NOT)) return 'en';
    if (ABOUT.test(words) || (sentences[i]!.endsWith('?') && /^(?:no|zero) /.test(words))) continue;   // "no more texts?"
    if (asks(words, ES, ES_NOT)) return 'es';
    if (asks(words, EN, EN_NOT)) return 'en';
  }
  return null;
}
