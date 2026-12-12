// A stored brief can help answer a question. Only the sender's current
// message can request a change to the preferences in that brief.
import {exactMode} from '../answers/audience.ts';
import {DISPLAY_NAME_MAX} from '../display-name.ts';
import {exactPort, exactSpecies} from '../answers/resolve.ts';
import {canonicalSpecies} from '../vision/species.ts';
import type {ToolContext} from './tool.ts';

type Choice = [string, string | string[]];

function preference(text: string): Choice | null {
  // One name, or a quoted full name. Never treat a second sentence as part of it.
  const name = /^(?:call me|my name is|ll[aá]mame|me llamo) (?:"([^"]+)"|“([^”]+)”|(\S+))$/iu.exec(text);
  if (name) {
    const value = name[1] ?? name[2] ?? name[3]!;
    if (Array.from(value).length > DISPLAY_NAME_MAX) return null;
    for (const part of value.split(' ')) {
      if (!/^\p{L}[\p{L}\p{M}]*(?:['’-]\p{L}[\p{L}\p{M}]*)*$/u.test(part)) return null;
      if (/^(?:no|not|never|don['’]t|nunca|llames|call)$/iu.test(part)) return null;
    }
    return ['display_name', value];
  }

  const port = /^(?:(?:my home port is|home port:?|i fish out of|mi puerto es|mi puerto base es) (.+)|(.+) mostly)$/iu.exec(text);
  if (port) {
    const id = exactPort(port[1] ?? port[2]!);
    return id ? ['home_port', id] : null;
  }
  const mode = /^(?:i fish (?:from|on|off)|my fishing mode is|pesco desde) (?:(?:a|the|el|la|un|una) )?(.+)$/iu.exec(text);
  if (mode) {
    const id = exactMode(mode[1]!);
    return id ? ['fishing_mode', id] : null;
  }
  const language = /^(?:reply in |responde en )?(english|spanish|ingl[eé]s|espa[nñ]ol)(?: please| por favor)?$/iu.exec(text);
  if (language) return ['language', /^(?:english|ingl[eé]s)$/iu.test(language[1]!) ? 'en' : 'es'];

  const targets = /^(?:i fish for|i target|my targets are|targets:?|busco|mis especies son) (.+)$/iu.exec(text);
  if (!targets) return null;
  const species: string[] = [];
  for (const word of targets[1]!.split(/, *| (?:and|y) /iu)) {
    if (!word.trim() || species.length === 8) return null;
    // The executor returns unrecognized words for clarification and saves only catalog keys.
    species.push(exactSpecies(word)?.key ?? word.trim().toLowerCase());
  }
  return ['targets', species];
}

function matches(value: unknown, choice: string | string[]): boolean {
  if (typeof choice === 'string') return value === choice;
  return Array.isArray(value) && value.length === choice.length && choice.every((id, i) =>
    typeof value[i] === 'string' && canonicalSpecies(value[i].trim().toLowerCase()) === id);
}

export function profileRequested(args: Record<string, unknown>, ctx: ToolContext): boolean {
  const {message} = ctx;
  if (ctx.profileActionTaken || message.direction !== 'in' || message.contact_id !== ctx.contact.id ||
      !message.body || message.body.length > 400 || /[\p{Cc}\p{Cf}?¿]/u.test(message.body)) return false;
  const text = message.body.normalize('NFC').trim().replace(/ +/g, ' ').replace(/[!.]+$/, '');
  const clauses = text.split(/, (?=(?:my |home port|call me |i fish |i target |reply in |mi |mis |me llamo |ll[aá]mame |pesco |busco |responde en ))/iu);
  const seen = new Set<string>();
  for (const clause of clauses) {
    const field = preference(clause);
    if (!field || seen.has(field[0]) || !matches(args[field[0]], field[1])) return false;
    seen.add(field[0]);
  }
  return seen.size === Object.keys(args).length;
}
