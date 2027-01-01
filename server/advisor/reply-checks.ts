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
  chat?: {licenseEvidence: boolean; licenseQuestion: boolean};
  readBoatLinks?: (text: string) => Promise<string>;
}

export const mentionsLicense = (text: string): boolean => /\b(?:licen[cs]es?|licencias?)\b/i.test(text);
const AGE = /\b(?:age[sd]?|años|edad|years? old|and (?:over|older|up)|or (?:over|older|younger)|o m[aá]s|(?:over|under)\s+(?:\d+|sixteen|diecis[eé]is))\b|\d\+/i;
const NUMBER = /\d|\b(?:sixteen|fifteen|seventeen|eighteen|diecis[eé]is|quince|diecisiete|dieciocho)\b/i;
const PRICE = /[$€£]|\b(?:usd|dollars?|d[oó]lares|pesos|free|gratis|gratuit[oa]s?)\b|\b(?:costs?|prices?|fees?|pay|cuesta[n]?|precios?|tarifas?|paga[rs]?)\b.*\d/i;
// Match a positive verdict, not a list of places/activities or any use of "safe".
// This keeps advice such as "wear a life jacket to stay safe" intact.
const EN_CLEARANCE = /(?:\b(?:is|are|be|was|were|look(?:s|ed)?|seem(?:s|ed)?|appear(?:s|ed)?)\b|['’](?:s|re))\s+(?:(?:very|quite|pretty|perfectly|completely|totally|generally|probably|mostly|reasonably|still|now)\s+)*(?:safe|good to go|all[- ]clear|clear to)\b|\b(?:can|could)\s+safely\b|\bno danger\b/i;
const ES_CLEARANCE = /\b(?:es|son|est[aá]n?|ser[ií]a|parecen?)\s+(?:(?:muy|bastante|probablemente|perfectamente|completamente|totalmente|ya)\s+)*(?:segur[oa]s?|sin peligro)\b|\b(?:hay luz verde|no hay (?:ning[uú]n )?peligro|puedes? (?:ir|salir|cruzar|navegar) sin peligro)\b/i;
const BARE_CLEARANCE = /^\s*(?:(?:yes|s[ií])[, ]+)?(?:all[- ]clear|good to go|safe(?:\s+to\b.*)?|segur[oa](?:\s+para\b.*)?)(?:\s+(?:today|now|hoy|ahora))?\s*[.!]*\s*$/i;
const NEGATED_VERDICT = /\bno\s+(?:es|son|est[aá]n?|ser[ií]a|parecen?)\s+(?:(?:muy|del todo|completamente|totalmente)\s+)*segur[oa]s?\b|\bno hay luz verde\b/gi;
const WITHHOLDING_CUE = /\b(?:never|cannot|can['’]t|don['’]t|do not|must not|should not|shouldn['’]t)\s+(?:assume|presume|say|guarantee|confirm|promise|conclude)\b|\b(?:no|nunca|jam[aá]s)\s+(?:pued(?:o|es?|en)\s+)?(?:asum(?:as?|an|ir)|supong(?:as?|an)|suponer|dig(?:as?|an)|decir|garantiz(?:ar|o|as?)|confirm(?:ar|o|es?)|promet(?:er|o|as?))\b/i;

const CLEARANCE_VERDICTS = new RegExp(`${EN_CLEARANCE.source}|${ES_CLEARANCE.source}`, 'gi');

function assertsClearance(part: string): boolean {
  // A cue withholds at most the next verdict, never the whole tail of the
  // answer. Strong boundaries also reset the cue if no verdict consumed it.
  const clauses = part.split(/[;–—]|\s+-\s+|,\s*(?:and|or|y|o)\b|,?\s+(?:but|however|pero|sin embargo)\b\s*,?\s*/i);
  return clauses.some(clause => {
    const claim = clause.replace(NEGATED_VERDICT, ' ');
    if (BARE_CLEARANCE.test(claim)) return true;
    let from = 0;
    for (const verdict of claim.matchAll(CLEARANCE_VERDICTS)) {
      if (!WITHHOLDING_CUE.test(claim.slice(from, verdict.index))) return true;
      from = verdict.index + verdict[0].length;
    }
    return false;
  });
}

function chatGuard(text: string, language: Language, policy: NonNullable<ReplyPolicy['chat']>) {
  const parts = text.split(/(?<=[.!?])\s+|\n+/);
  const license = policy.licenseQuestion || mentionsLicense(text);
  let licenseGuard = false, clearanceGuard = false;
  const kept = parts.flatMap(part => {
    const licenseClaim = mentionsLicense(part);
    const launchFee = !licenseClaim && /\b(?:ramp(?:a)?s?|parking|hoists?|estacionamiento|grúa)\b/i.test(part);
    if (license && ((PRICE.test(part) && !launchFee) || (!policy.licenseEvidence && NUMBER.test(part) && (AGE.test(part) || licenseClaim)))) {
      if (licenseGuard) return [];
      licenseGuard = true;
      return [chatStrings.license_cdfw[language]];
    }
    if (assertsClearance(part)) {
      if (clearanceGuard) return [];
      clearanceGuard = true;
      return [chatStrings.no_clearance[language]];
    }
    return [part];
  });
  return {text: licenseGuard || clearanceGuard ? kept.filter(Boolean).join(' ') : text, licenseGuard, clearanceGuard};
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
