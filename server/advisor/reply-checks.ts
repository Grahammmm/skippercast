import {openBoatLinks} from '../fleet/published.ts';
import type {Env} from '../env.ts';
import {leadsWithAdvisory} from './answers/planning.ts';
import {resolveLinks} from './links.ts';
import {capReply, rulesGuard, stripMarkdown} from './reply.ts';
import {besidesEmergency, claimedAction, emergency, emergencyDuringReview, sendsForHelp} from './safety.ts';
import {chatStrings, noAnswer, t} from './strings.ts';
import type {AdvisorSettings, Language} from './types.ts';

export interface ReplyDraft {
  text: string;
  outcome: 'ok' | 'tool_loop' | 'budget' | 'cut_off' | 'error';
  usableRules: boolean;
  advisory?: {line: string; events: string[]} | null;
  sentForHelp?: boolean;
}

interface ReplyPolicy {
  language: Language;
  channel: string;
  max?: number | 'list';
  review?: {requested: boolean; reason: string | null; canAcknowledge: boolean};
  delegateEmpty?: boolean;
  chat?: {licenseEvidence: boolean; licenseQuestion: boolean; recordedFishWording?: boolean};
  readBoatLinks?: (text: string) => Promise<string>;
}

export const mentionsLicense = (text: string): boolean => /\b(?:licen[cs]es?|licencias?)\b/i.test(text);
const AGE = /\b(?:age[sd]?|años|edad|years? old|and (?:over|older|up)|or (?:over|older|younger)|o m[aá]s|(?:over|under)\s+(?:\d+|sixteen|diecis[eé]is))\b|\d\+/i;
const NUMBER = /\d|\b(?:sixteen|fifteen|seventeen|eighteen|diecis[eé]is|quince|diecisiete|dieciocho)\b/i;
const PRICE = /[$€£]|\b(?:usd|dollars?|d[oó]lares|pesos|free|gratis|gratuit[oa]s?)\b|\b(?:costs?|prices?|fees?|pay|cuesta[n]?|precios?|tarifas?|paga[rs]?)\b.*\d/i;
// A broad wording check, not a verdict parser. Leave every caution intact;
// the Chat prompt still forbids clearances that do not use these words.
const SAFETY_WORDING = /\b(?:safe(?:ly)?|all[-\s]+clear|good\s+to\s+go|clear\s+to|no\s+danger|segur\p{L}*|sin\s+peligro|no\s+hay\s+(?:ning[uú]n\s+)?peligro|luz\s+verde)\b/iu;

function chatGuard(text: string, language: Language, policy: NonNullable<ReplyPolicy['chat']>) {
  const parts = text.split(/(?<=[.!?])\s+|\n+/);
  const license = policy.licenseQuestion || mentionsLicense(text);
  let licenseGuard = false;
  const kept = parts.flatMap(part => {
    const licenseClaim = mentionsLicense(part);
    const launchFee = !licenseClaim && /\b(?:ramp(?:a)?s?|parking|hoists?|estacionamiento|grúa)\b/i.test(part);
    if (license && ((PRICE.test(part) && !launchFee) || (!policy.licenseEvidence && NUMBER.test(part) && (AGE.test(part) || licenseClaim)))) {
      if (licenseGuard) return [];
      licenseGuard = true;
      return [chatStrings.license_cdfw[language]];
    }
    return [part];
  });
  const reply = licenseGuard ? kept.filter(Boolean).join(' ') : text;
  // In selected name_fish wording only, this stock phrase expresses ID uncertainty.
  // Still check other wording: even a recorded ID can contain a model-supplied label.
  const clearanceText = policy.recordedFishWording && language === 'es' ? reply.replace(/\bno estoy seguro\b/gi, '') : reply;
  const clearanceGuard = SAFETY_WORDING.test(clearanceText);
  return {text: clearanceGuard ? `${chatStrings.no_clearance[language]} ${reply}` : reply, licenseGuard, clearanceGuard};
}

/** Shared checks on a model reply. The only external read is page availability;
 * neither SMS actions nor Chat output/usage are written, sent or logged here. */
export async function checkReply(env: Env, settings: AdvisorSettings, draft: ReplyDraft, policy: ReplyPolicy) {
  const {language, channel} = policy;
  const finished = draft.outcome === 'ok';
  let text = stripMarkdown(draft.text);
  const claim = claimedAction(text);
  const reviewing = finished && (claim === 'review' || policy.review?.requested);
  const urgent = claim === 'dispatch' ? emergency[language] : reviewing && (emergencyDuringReview(text, language) ?? (draft.sentForHelp ? emergency[language] : null));
  const findings = {claim, acknowledgeReview: false, incomplete: !finished, empty: false, rulesGuard: false,
    licenseGuard: false, clearanceGuard: false, advisoryBackstop: false, help: false};
  const result = (besides = text, links: string[] = []) => ({text, besides, findings, links});
  if (urgent) text = urgent;
  else if (reviewing) {
    if (policy.review?.canAcknowledge && !draft.advisory) {
      findings.acknowledgeReview = true;
      return result();
    }
    const reason = policy.review?.reason;
    if (reason === 'abuse') text = t(language, 'abuse_stop');
    else if (reason === 'prompt_injection' || reason === 'refused') text = t(language, 'refusal');
    else text = chatStrings.no_receipt[language];
  }
  if (!finished) text = draft.sentForHelp ? '' : policy.chat ? chatStrings.could_not_check[language] : noAnswer(language, 'tool_loop', channel);
  findings.empty = !text;
  if (!text && policy.delegateEmpty) return result();
  if (!text && !draft.sentForHelp) text = noAnswer(language, 'not_understood', channel);
  // Remember safety language before a guard can remove the sentence carrying it.
  const chatHelp = policy.chat && sendsForHelp(text);
  if (policy.chat) {
    const guarded = chatGuard(text, language, policy.chat);
    ({text} = guarded);
    ({licenseGuard: findings.licenseGuard, clearanceGuard: findings.clearanceGuard} = guarded);
  }
  if (!draft.usableRules) {
    const guarded = rulesGuard(text, language);
    ({text, fired: findings.rulesGuard} = guarded);
  }
  if (draft.advisory && (text || policy.chat) && !leadsWithAdvisory(text, draft.advisory.events)) {
    text = [draft.advisory.line, text].filter(Boolean).join(' ');
    findings.advisoryBackstop = true;
  }
  if (policy.chat) text = text.replace(/\bhttps?:\/\/[^\s<>]+/gi, '').trim();
  const whole = text;
  const linked = await (policy.readBoatLinks?.(text) ?? openBoatLinks(env, text));
  const resolved = resolveLinks(linked, settings, 1, policy.chat ? 'chat' : undefined);
  text = policy.max === 'list' ? resolved.text : capReply(resolved.text, resolved.links, policy.max);
  const besides = besidesEmergency(text), opening = text.split(/(?<=[.!?])\s/)[0]!;
  findings.help = Boolean(chatHelp || draft.sentForHelp || besides !== text.trim() || sendsForHelp(opening) || (sendsForHelp(whole) && !sendsForHelp(text)));
  return result(besides, resolved.links);
}
