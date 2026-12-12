// The chat model can suggest a registration. Bind each proposed value to
// this sender's own introduction. Missing details are collected by the form.
import type {ToolContext} from './tool.ts';
import {exactPort} from '../answers/resolve.ts';
import {parseName} from '../intake/skippers.ts';

const EXPLICIT = /^(?:register (?:my|our) boat|registrar (?:mi|nuestro) barco|i(?:['’]m| am) the (?:captain|skipper) of|soy (?:el capit[aá]n|la capitana) (?:del|de))(?: (.+))?$/iu;
const OPERATOR = /^i (?:run|operate|captain) (.+)$/iu;
const DETAIL = /^(landing|muelle|instagram|booking|reservas?)[: ]+(.+)$/iu;

export function boatRequested(input: Record<string, unknown>, ctx: ToolContext): boolean {
  const {message} = ctx;
  if (ctx.registrationActionTaken || message.direction !== 'in' || message.contact_id !== ctx.contact.id ||
      !message.body || message.body.length > 600 || /[\p{Cc}\p{Cf}]/u.test(message.body)) return false;
  const text = message.body.normalize('NFC').trim().replace(/^(?:hi|hello|hola),? +/iu, '')
    .replace(/\. can i send you my reports\?$/iu, '');
  const [first, ...details] = text.split(/, */u);
  const intro = first!.replace(/[.!]+$/, '');
  const request = EXPLICIT.exec(intro);
  const operator = OPERATOR.exec(intro);
  if (!request && !operator) return false;
  const subject = (request?.[1] ?? operator?.[1] ?? '').replace(/^(?:the|el|la) /iu, '');
  const [vessel, port, extra] = subject.split(/ (?:out of|from|en|desde) /iu);
  if (extra !== undefined || (operator && !port) || /[?!¿]/u.test(subject)) return false;

  const choices = new Map<string, string>();
  if (vessel && !/^a six[- ]pack$/iu.test(vessel)) {
    const name = parseName(vessel);
    if (!name) return false;
    choices.set('name', name);
  }
  if (port !== undefined) {
    const id = exactPort(port);
    if (!id) return false;
    choices.set('port', id);
  }
  for (const detail of details) {
    const match = DETAIL.exec(detail);
    if (!match) return false;
    const label = match[1]!.toLowerCase();
    const field = label === 'instagram' ? 'instagram' : label === 'landing' || label === 'muelle' ? 'landing' : 'booking_url';
    if (choices.has(field)) return false;
    choices.set(field, match[2]!);
  }
  if (choices.size !== Object.keys(input).length) return false;
  for (const [field, value] of choices) if (input[field] !== value) return false;
  return true;
}
