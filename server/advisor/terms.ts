// Reading the reply to "reply YES if you are 18 or older and agree to our terms" (AGE-6621). No model reads a text before that YES,
// so these word rules are all there is. When in doubt it is no yes, and the person is asked again.
import {wordsOf} from './opt-out.ts';

const words = (text: string): string => wordsOf(String(text ?? '')).replace(/ ?,/g, '').trim();

// ---- A yes -------------------------------------------------------------------------------------
// Strict on purpose. A yes it misses costs one more text, which asks for the word YES; a wrong one is no agreement. So a text that says
// or asks anything else is never searched for a yes: no list of doubts, conditions, questions, children and other people is complete.

const YES = /^(?:yes+|yea+h*|yep+|yup+|si|agreed?|accept(?:ed)?|acepto)$/;
/** Words that confirm a yes and cannot turn it around, an age from 18 among them. Not "in", "for", "if", "is", "not", "you", "good" ("yeah I'm good" is a no), "them" ("yep, both of them") or "ya" ("ya, gracias" is "enough"). */
const CONFIRMS = new RegExp(`^(?:${['i im am a an and or to of with the your all both everything it this ok okay sure hi hello hey please pls plz thanks thx ty sir maam',
  'absolutely definitely indeed already terms conditions service use privacy policy policies age legal old older over enough adult plus eighteen years yrs yo 1[89] [2-9][0-9]',
  'claro soy mayor de edad tengo anos y todo los las el la terminos condiciones politica privacidad estoy acuerdo con por favor gracias'].join(' ').replace(/ /g, '|')})$`);
/** Half of what we ask: "yes to over 18", "I agree to the privacy policy". */
const HALF = /\bto (?:the )?(?:\d+|eighteen|age|over|old|policy)\b|^(?!.*\b(?:terms|conditions|all|both|everything|terminos|condiciones|todo)\b).*\b(?:privac|polic)/;
/** The word rules skip a sign and another script, so only these friendly ones may stand beside a yes: not "yes \u274C". */
const FRIENDLY = /[\u{1F44D}\u{1F44C}\u{1F44F}\u{1F44A}\u{1F64C}\u{1F64F}\u{1F91D}\u{1F919}\u{1FAE1}\u{1F4AF}\u{1F600}-\u{1F601}\u{1F603}-\u{1F604}\u{1F60A}\u{1F60E}\u{1F642}\u{1F3A3}\u{1F41F}\u{1F420}\u{1F6A4}\u{1F30A}\u2705\u2611\u2714\u26F5\u2764\u270C]/gu;
const UNREAD = /[?\u00BF\uFF1F]|\p{Extended_Pictographic}|(?!\p{Script=Latin})\p{L}/u;

/**
 * Whether a text agrees: "YES", "Yes, I'm over 18", "I'm 27. Yes to the terms." It holds a yes and nothing but words that confirm it.
 * Not "ok" alone, "yes?", "Yes I am 16", "yes, but ...", "yes what is biting" or "my wife said yes".
 */
export function agrees(text: string): boolean {
  if (UNREAD.test(String(text ?? '').replace(FRIENDLY, ''))) return false;
  const said = words(text).replace(/\bi do\b/g, 'i').replace(/\bthank you\b/g, 'thanks').replace(/\b(?:at least|of course)\b/g, 'ok'), all = said.split(' ');
  return said === 'y' || (all.some(word => YES.test(word)) && all.every(word => YES.test(word) || CONFIRMS.test(word)) && !HALF.test(said));
}
/** Whether they may think they agreed, though it is no yes by the rule above. */
export const nearlyAgrees = (text: string): boolean => {
  const said = words(text);
  return /\b(?:yes+|yea+h*|yep+|yup+|agreed?|accept(?:ed)?|acepto|terms|terminos)\b|^(?:y|ya|si(?: (?:claro|gracias|por favor))?)$/.test(said) && !/\b(?:no|not|dont|wont|never)\b/.test(said);
};

// ---- Under 18 ------------------------------------------------------------------------------------
// Their own age, said outright. A wrong guess erases an adult's texts and ends their answers; somebody it misses still has to say YES to
// "18 or older". So not "im 15 miles out", "my son is 15", "I'm a teenager" or "I'm in high school".

const TEEN = '(?:1[0-7]|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen)', UNDER = `(?:[1-9]|${TEEN})`, EIGHTEEN = '(?:18|eighteen)', YEARS = '(?:(?:years?|yrs?)(?: old)?|yo|y o)';
const LEAD = '(?:(?:yes|yeah|yep|ya|no|hi|hey|hello|ok|but|and|well|sorry|only|just|actually|almost|nearly) )*', IM = '(?:im|i am) (?:(?:only|just|still|like|actually|almost|nearly) )*';
const LATER = '(?:next|soon|tomorrow|in (?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\\w*|(?:\\d+|a|a few|a couple|two|three|six) (?:day|week|month|year)s?))';
/** What may follow an age. Not "and a half miles", "and 2 to go" or "so far". */
const REST = '(?: (?:and(?! (?:a half|\\d))|but|so(?! far)|yet|tho|though|sorry|lol|haha|here|yes|rn|atm|now|right now|going on|turning|almost|until|till?|if|is (?:that|this|it)|can i)\\b.*)?$';
const GRADE = '(?:(?:[1-9]|10|11)(?:st|nd|rd|th)|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh)';
const ES_TEEN = '(?:1[0-7]|diez|once|doce|trece|catorce|quince|dieciseis|diecisiete)', ES_REST = '(?: (?:y(?! medio)|pero|todavia|ahora|apenas|perdon)\\b.*)?$';
/** In any sentence: "I'm 15", "I'm 9 years old". Not "I'm 3 so far". */
const OWN_AGE = new RegExp([
  `^${LEAD}${IM}(?:${TEEN}(?: and a half)?(?: ${YEARS})?|[1-9](?: and a half)? ${YEARS})${REST}`,
  `^${LEAD}${IM}(?:not (?:(?:yet|quite|even|over) )*|almost |nearly |under )${EIGHTEEN}(?: yet)?(?: ${YEARS})?${REST}`,
  `^${LEAD}${IM}(?:under ?age|a (?:minor|kid|child))${REST}`,
  `^${LEAD}(?:(?:ill|i will) (?:be|turn)|i turn|(?:(?:im|i am) )?(?:about to turn|turning)) ${EIGHTEEN}(?! (?:miles?|mi|nm|ft|feet|knots?|fathoms?|degrees?)\\b)\\b`,
  `^${LEAD}${IM}${EIGHTEEN} ${LATER}\\b`,
  `^${LEAD}${IM}(?:(?:in|the|a|an|going into|starting) )*(?:${GRADE} grade(?:r|rs)?|(?:middle|elementary) school|(?:freshman|sophomore) in high school|high school (?:freshman|sophomore))${REST}`,
  `\\b${IM}${TEEN}(?: ${YEARS})?$`,
  `^(?:(?:si|no|hola|pero|solo|perdon) )*(?:tengo (?:${UNDER}|${ES_TEEN}) anos(?: y medio)?|soy menor(?: de edad)?|(?:todavia |aun )?no (?:tengo|cumplo) (?:los )?18(?: anos)?|casi 18)${ES_REST}`,
  '^(?:cumplo|voy a cumplir) (?:los )?18\\b'].join('|'));
/** Without "I'm", or below ten without "years", a number is an age only as the whole text: not "My son, 12, wants to go", "the limit, 10?" or "10 years and still no halibut". */
const ONLY_AGE = new RegExp([
  `^${LEAD}${IM}[1-9]$`,
  `^${LEAD}${UNDER}(?: and a half)? (?:(?:years?|yrs?) old|yo|y o)${REST}`,
  `^${LEAD}${TEEN}(?: and a half)?(?: (?:sorry|lol|haha|here|rn|going on \\w+|(?:almost|turning) ${EIGHTEEN}|(?:but|and) (?:i|im|my|can|yes)\\b.*))?$`,
  `^${LEAD}(?:not (?:(?:yet|quite|even|over) )*|almost |nearly |under )${EIGHTEEN}(?: yet)?(?: ${YEARS})?${REST}`,
  `^${LEAD}is ${TEEN} (?:ok|okay|fine|cool|alright|allowed|(?:old )?enough)$`,
  `^(?:(?:si|no|hola|pero|solo|perdon|todavia) )*tengo ${ES_TEEN}$`].join('|'));
/** "I'm not 18, I'm 45" */
const GROWN = /\b(?:im|i am|tengo) (?:19|[2-9]\d)\b/;
/** A sentence, or the part before a comma, a dash or an emoji. Not "5:30". */
const split = (text: string): string[] => text.split(/(?<=[.!?])\s+|(?<=\.\.)(?=\w)|[,;\n]\s*|:\s+|\s+[-–—]+\s+|(?=\p{Extended_Pictographic})/iu).map(words).filter(Boolean);
/** Whether they say that they are under 18 themselves. A later YES from the same number then agrees to nothing. */
export const saysUnder18 = (text: string): boolean => !GROWN.test(words(text)) && (ONLY_AGE.test(words(text)) || split(String(text ?? '')).some(part => OWN_AGE.test(part)));
