// The engine's cheap pre-router (docs/plans/text-advisor/01-architecture.md
// § module layout, 04 § stages 0-1). TA-C6 adds the first piece: the source
// marker a deep link pre-fills (03 § contact card and deep links): the body
// "<message> [via <source>]" says where a first message came from. TA-E1 adds
// the Stage 1 commands table (en and es) and the language detection below.
import {bare, optOutInside, wordsOf} from './opt-out.ts';

/** Sources the /text deep link accepts (`s=`): lowercase letters, digits, ':', '_' and '-', 1 to 32 characters. */
export const SOURCE_PATTERN = /^[a-z0-9:_-]{1,32}$/;
// TA-S7: `ig:<post_id>` may run past 32 characters (a post id is up to 64), so it has its own branch.
// The marker is looked for in the last MARKER_MAX characters only (after the trailing whitespace is cut), so a long
// message costs one pass: a search over the whole text re-read every whitespace run from each of its positions.
const MARKER = /\[via (ig:[\w-]{1,64}|[a-z0-9:_-]{1,32})\]$/;
const MARKER_MAX = '[via ig:]'.length + 64;
const POST_ID = /^[\w-]{1,64}$/;

export interface SourceMarker {
  text: string;                 // the message without the marker (trimmed at the end only)
  source: string | null;        // 'qr', 'ig', 'web', ... (lowercase); null when there is no marker
  postId?: string;              // `[via ig:<post_id>]`: the Instagram post a per-post CTA came from (09 § SP-10)
}

/**
 * Strip a trailing `[via <source>]` marker, exactly as /text writes it (one
 * space after "via", a source matching SOURCE_PATTERN). `[via ig:<post_id>]`
 * gives source 'ig' and the post id. A marker anywhere but the end, or in any
 * other shape, is left in the text (a person typed it).
 */
export function parseSourceMarker(text: string): SourceMarker {
  const value = typeof text === 'string' ? text : '';
  const end = value.trimEnd();
  const tail = end.slice(-MARKER_MAX);
  const match = MARKER.exec(tail);
  if (!match) return {text: value, source: null};
  const raw = match[1]!;
  const rest = end.slice(0, end.length - tail.length + match.index).trimEnd();
  const ig = /^ig:(.+)$/.exec(raw);
  if (ig && POST_ID.test(ig[1]!)) return {text: rest, source: 'ig', postId: ig[1]!};
  return {text: rest, source: raw};
}

// ---- TA-E1: commands and language (04 § stage 1) ---------------------------------

/** The Stage 1 commands. `delete` is only a command right after "forget me" asked for it. */
export type Command = 'stop' | 'start' | 'help' | 'forget' | 'delete' | 'export' | 'upload_link';

/**
 * Exact matches after trimming, lower-casing and dropping trailing punctuation,
 * in either language (04 § stage 1 table). `yes` is START only for a stopped
 * contact; the engine checks that. `borrar` confirms like `delete` (the Spanish
 * forget-me prompt asks for it). `revoke` is one of the seven opt-out words US
 * rules name (47 CFR 64.1200(a)(10)); from a boat's owner it also withdraws the
 * photo consent (engine.ts). Not STOP words: `cancelar` withdraws a pending
 * report (intake/reports.ts), and `baja` is also where someone fishes. An
 * opt-out in other words is STOP too (optOutLanguage below).
 */
export const COMMANDS: Readonly<Record<string, Command>> = Object.freeze({
  stop: 'stop', stopall: 'stop', unsubscribe: 'stop', cancel: 'stop', end: 'stop', quit: 'stop', alto: 'stop', parar: 'stop',
  optout: 'stop', 'opt out': 'stop', 'opt-out': 'stop', revoke: 'stop',
  start: 'start', unstop: 'start', yes: 'start', empezar: 'start',
  help: 'help', info: 'help', ayuda: 'help', '?': 'help',
  'forget me': 'forget', 'delete my data': 'forget', 'olvídame': 'forget', 'olvidame': 'forget', 'borra mis datos': 'forget',
  delete: 'delete', borrar: 'delete',
  'send me my data': 'export', export: 'export', 'mis datos': 'export',
  // 04 § stage 2: the upload-link request.
  'send me a link': 'upload_link', link: 'upload_link', 'mándame un enlace': 'upload_link', 'mandame un enlace': 'upload_link', enlace: 'upload_link',
});

/** The text as commands compare it: trimmed, lower-cased, inner spaces collapsed, trailing . ! removed. */
export const normalizeCommand = (text: string): string => String(text ?? '').normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.!¡]+$/u, '').replace(/^¡/u, '').trim();

/** A plain STOP word with a "please", or said twice. The longer ones count only as the whole message. */
const STOP_WORD = /^(?:(?:please|pls|plz) )*(stop all|stopall|stop|unsubscribe|cancel(?: my subscription)?|end|quit|revoke|opt ?out|(?:dont|do not) text|(?:im )?no longer interested)(?:(?: (?:please|pls|plz))? \1)*(?: (?:please|pls|plz|now|thanks|thank you))*$/;

/** The language of an opt-out in other words than the table's (US rules count any clear one, opt-out.ts), or null. */
export function optOutLanguage(text: string): 'en' | 'es' | null {
  const value = String(text ?? ''), asked = value.includes('?'), words = wordsOf(value).replace(/ ?,/g, '');
  // "Stop?" can only mean one thing here; "cancel?" may be about a trip.
  const word = STOP_WORD.exec(words)?.[1];
  if (word && (!asked || /^(?:stop|unsub|opt)/.test(word))) return 'en';
  const found = bare(words);
  return found && !(asked && found === 'es') ? found : optOutInside(value);   // "¿Alto?" asks how high
}

/** The command this message is, or null. */
export function parseCommand(text: string): Command | null {
  const key = normalizeCommand(text);
  return key && Object.hasOwn(COMMANDS, key) ? COMMANDS[key]! : optOutLanguage(text) ? 'stop' : null;
}

/** The STOP words Twilio answers itself by default: these whole words, English only (03 § Twilio adapter). */
const TWILIO_STOP: ReadonlySet<string> = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'REVOKE', 'OPTOUT']);
/** Whether Twilio has already confirmed this STOP. False for ALTO, PARAR, "opt out" or "Stop.": we confirm those. */
export const twilioConfirmsStop = (text: string): boolean => TWILIO_STOP.has(String(text ?? '').trim().toUpperCase());

// Function words only: frequent, short, and rarely shared between the two
// languages (shared ones such as "a", "no", "me" and "de"... are left out of
// English; "de" is Spanish-only here).
const ES = new Set(['el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'de', 'del', 'que', 'qué', 'y', 'en', 'por', 'para', 'con', 'es', 'está', 'están',
  'hay', 'como', 'cómo', 'pero', 'mi', 'mis', 'tu', 'tus', 'su', 'sus', 'yo', 'tú', 'usted', 'se', 'lo', 'le', 'les', 'al', 'muy', 'más', 'sí', 'cuándo',
  'dónde', 'donde', 'cuál', 'cual', 'este', 'esta', 'esto', 'ese', 'esa', 'hoy', 'mañana', 'ayer', 'también', 'quiero', 'puedo', 'tengo', 'hola', 'gracias', 'buenos', 'buenas', 'o', 'sin', 'sobre']);
const EN = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'on', 'for', 'with', 'is', 'are', 'was', 'what', "what's", 'how', "how's", 'where', 'when', 'which', 'to',
  'it', "it's", 'this', 'that', 'my', 'your', 'you', 'i', "i'm", 'we', 'they', 'do', 'does', 'can', 'will', 'there', 'any', 'at', 'from', 'be', 'have', 'has',
  'today', 'tomorrow', 'yesterday', 'hello', 'hi', 'thanks', 'please', 'or', 'but', 'about', 'out', 'up', 'just']);
/** Spanish function words needed before a message counts as Spanish (04 § stage 1). */
export const ES_MIN_WORDS = 3;

/**
 * 'es' when the text has at least three Spanish function words and more
 * Spanish than English ones, 'en' when it has more English ones, otherwise
 * null (too short or mixed to tell; the caller keeps the stored language).
 */
export function detectLanguage(text: string): 'en' | 'es' | null {
  // NFC first so a decomposed N + U+0303 composes, then lower-cases to ñ for the marker test too.
  const value = String(text ?? '').normalize('NFC').toLowerCase();
  const words = value.match(/[\p{L}']+/gu) ?? [];
  let es = 0, en = 0;
  for (const w of words) { if (ES.has(w)) es++; if (EN.has(w)) en++; }
  if (es >= ES_MIN_WORDS && es > en) return 'es';
  // A couple of strong Spanish markers in a short text ("¿qué pica hoy?") still count, when English has none.
  if (/[¿¡ñ]/u.test(value) && es >= 1 && en === 0) return 'es';
  if (en >= 2 && en > es) return 'en';
  return null;
}

/**
 * The reply language and whether the stored one should change (FC-6): a
 * message detected in the other language is answered in it; the contact's
 * stored language changes only when the previous inbound message was in that
 * language too (two in a row). Undetected text (and a media-only message)
 * keeps the stored language.
 */
export function chooseLanguage(stored: string, current: 'en' | 'es' | null, previous: 'en' | 'es' | null): {reply: 'en' | 'es'; store: 'en' | 'es' | null} {
  const base: 'en' | 'es' = stored === 'es' ? 'es' : 'en';
  if (!current || current === base) return {reply: base, store: null};
  return {reply: current, store: previous === current ? current : null};
}
