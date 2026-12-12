// A model can select a tool. Only the contact can supply its operation and number.
import {e164} from '../contacts.ts';
import type {ToolContext} from './tool.ts';

const FOLLOW_UP_MS = 10 * 60_000;
// Match a short instruction in full. A number mentioned in ordinary conversation
// does not tell the service which operation, if any, the person wants.
const INVITE = /^(?:please )?(?:add|invite) (?:my |a )?(?:crew(?: member)?|deckhand)(?:,? (?:his|her|their) number is| at)?$/;
const INVITE_ES = /^(?:agrega|a[nñ]ade|invita) (?:a la tripulaci[oó]n|al marinero)(?: al)?$/;
const REMOVE = /^(?:please )?remove (?:my )?(?:crew(?: member)?|deckhand)$/;
const REMOVE_ES = /^(?:quita|elimina) de la tripulaci[oó]n al$/;
const FROM_CREW = /^(?:off|from) (?:the |my )?crew(?:, (?:he|she|they) (?:left|moved boats|retired|quit))?$/;
const TEXT_REQUEST = /^(?:(?:please |can you )?text me(?: the [\p{L} -]{1,50} (?:info|report))?|(?:m[aá]ndame|env[ií]ame) un mensaje)$/u;

function line(value: string | null): string {
  if (!value || value.length > 200 || /[\r\n]/.test(value)) return '';
  return value.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ').replace(/^[¿¡]/, '').replace(/[?!.]+$/, '');
}

// Web linking is a two-turn conversation. A bare number answers a recent explicit
// request from this visitor. The assistant's own question cannot opt anyone in.
async function requestedText(ctx: ToolContext): Promise<boolean> {
  const at = Date.parse(ctx.message.created_at);
  if (!Number.isFinite(at) || at > ctx.now || at < ctx.now - FOLLOW_UP_MS) return false;
  const previous = (await ctx.db.prepare(
    "SELECT body,channel,status,created_at FROM advisor_messages WHERE contact_id=? AND direction='in' AND id<>? " +
    "AND created_at>=? AND created_at<=? ORDER BY created_at DESC LIMIT 2"
  ).bind(ctx.contact.id, ctx.message.id, new Date(ctx.now - FOLLOW_UP_MS).toISOString(), ctx.message.created_at)
    .all<{body: string | null; channel: string; status: string; created_at: string}>()).results;
  const last = previous[0];
  return !!last && last.channel === 'web' && last.status === 'done' && last.created_at < ctx.message.created_at &&
    last.created_at !== previous[1]?.created_at && TEXT_REQUEST.test(line(last.body));
}

export const PHONE_TOOLS: ReadonlySet<string> = new Set(['add_crew', 'remove_crew', 'offer_text_link']);

export async function phoneRequested(name: string, phone: unknown, ctx: ToolContext): Promise<boolean> {
  const {message, contact} = ctx;
  if (ctx.phoneActionTaken || message.direction !== 'in' || message.contact_id !== contact.id) return false;
  const body = line(message.body);
  const target = e164(phone);
  const number = /\+?\(?\d[\d(). -]{8,30}\d/.exec(body);
  if (!target || !number || e164(number[0]) !== target) return false;
  const before = body.slice(0, number.index).trim();
  const after = body.slice(number.index + number[0].length).trim();
  if (name === 'add_crew') return !after && (INVITE.test(before) || INVITE_ES.test(before));
  if (name === 'remove_crew') {
    if (before === 'take' || before === 'remove') return FROM_CREW.test(after);
    return !after && (REMOVE.test(before) || REMOVE_ES.test(before));
  }
  if (name !== 'offer_text_link' || message.channel !== 'web' || after) return false;
  return before ? TEXT_REQUEST.test(before.replace(/ (?:at|al)$/, '')) : requestedText(ctx);
}
