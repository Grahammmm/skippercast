// Every user-facing string the advisor sends without the model
// (docs/plans/text-advisor/04-advisor-engine.md), keyed, in English and
// Spanish, from catalog/advisor/strings.json. TA-A6: the engine, the flows,
// the answers, the tools' reply lines and the consumer's own texts all come
// from here; tests/test_advisor_strings.mjs scans server/advisor/ for a
// hard-coded sentence at a send. `{name}` is a variable;
// `{{link:...}}` placeholders are left for links.ts to resolve.
// tests/test_advisor_strings.mjs checks that every key has both languages
// with the same variables.
import catalog from '../../catalog/advisor/strings.json' with {type: 'json'};
import type {Language} from './types.ts';

export type StringKey = keyof typeof catalog.strings;
export const STRINGS: Readonly<Record<StringKey, Record<Language, string>>> = catalog.strings;
export const LANGUAGES: readonly Language[] = ['en', 'es'];

/** The string for `key` in `language` (English when the language is unknown), with `{name}` variables filled in. */
export function t(language: string | null | undefined, key: StringKey, vars: Record<string, string | number> = {}): string {
  const entry = STRINGS[key];
  if (!entry) throw Error(`unknown string ${String(key)}`);
  const text = entry[language === 'es' ? 'es' : 'en'];
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => Object.hasOwn(vars, name) ? String(vars[name]) : whole);
}

/**
 * A reply that is not an answer (a limit, a failure). The text it replies to may have asked to opt out in words only the model
 * could read, so it says how to (AGE-6621). Not on the web, where no texts are sent, nor in public.
 */
export const noAnswer = (language: string | null | undefined, key: StringKey, channel: string, vars: Record<string, string | number> = {}): string =>
  t(language, key, vars) + (channel === 'web' || channel === 'instagram_comment' ? '' : ` ${t(language, 'stop_line')}`);

/** Both languages' text of `key` (no variables filled): for recognising a fixed reply. */
export const both = (key: StringKey): string[] => LANGUAGES.map(l => STRINGS[key][l]);

/** The `{name}` variables a string uses, sorted (the strings test compares en and es). */
export const variablesOf = (text: string): string[] => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]!))].sort();

// These lines are returned to the page, not sent or written to a contact.
export const chatStrings = {
  no_receipt: {en: "I can't confirm an internal review.", es: 'No puedo confirmar una revisión interna.'},
  could_not_check: {en: "I couldn't check that just now. Try asking again.", es: 'No pude comprobarlo ahora. Intenta preguntar de nuevo.'},
  fishing_only: {en: 'I only answer questions about fishing, boats and the coast.', es: 'Solo respondo preguntas sobre pesca, embarcaciones y la costa.'},
  choose_port: {en: 'Which harbor are you fishing from?', es: '¿Desde qué puerto vas a pescar?'},
  license_cdfw: {en: 'Check CDFW for current sport fishing license requirements and fees.', es: 'Consulta a CDFW para conocer los requisitos y costos actuales de la licencia de pesca deportiva.'},
  no_clearance: {en: "I can't clear a trip. Check current official conditions and leave the decision to the captain.", es: 'No puedo dar luz verde a una salida. Consulta las condiciones oficiales actuales y deja la decisión al capitán.'},
} satisfies Record<string, Record<Language, string>>;
