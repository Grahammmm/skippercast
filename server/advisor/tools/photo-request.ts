// Match the sender's own request to exactly one attachment. Replies to an
// earlier offer are handled by anglerFlow before any chat tool runs.
import type {ToolContext} from './tool.ts';

const SHARE = /^(?:please )?(?:share|post)(?: it| this| (?:this|my) (?:photo|picture|video))?$/iu;
const COMPARTE = /^(?:(?:comparte|publica)(?: esta foto| este v[ií]deo)|comp[aá]rte(?:la|lo)|publ[ií]ca(?:la|lo)|compartir)$/iu;
const DECLINE = /^(?:no|nope|do not (?:post|share)|don't (?:post|share)|no (?:compartas|publiques))$/iu;
const CAPTION = /^(.{1,64}) (?:with caption|con (?:el )?texto) "([^"\r\n]{1,200})"$/iu;

export function photoRequest(ctx: ToolContext, mediaId: unknown): {consent: boolean; caption?: string} | null {
  const {message} = ctx;
  if (ctx.photoActionTaken || message.direction !== 'in' || message.contact_id !== ctx.contact.id ||
      typeof mediaId !== 'string' || !message.media_json || !message.body) return null;
  let ids: unknown;
  try { ids = JSON.parse(message.media_json); } catch { return null; }
  if (!Array.isArray(ids) || ids.length !== 1 || ids[0] !== mediaId) return null;

  const text = message.body.normalize('NFC').trim().replace(/^¡/u, '').replace(/[.!]+$/u, '').trim();
  if (DECLINE.test(text)) return {consent: false};
  const quoted = CAPTION.exec(text);
  const request = quoted?.[1] ?? text;
  if (!SHARE.test(request) && !COMPARTE.test(request)) return null;
  return {consent: true, caption: quoted?.[2]};
}
