import type {Env} from '../env.ts';
import {photoBytes} from '../../release/chat/worker/chat-jpeg.mjs';
import {openBoatLinks} from '../fleet/published.ts';
import {localDate, realDate} from './answers/time.ts';
import {mayBeDanger} from './danger.ts';
import {regionConfig} from './data/regions.ts';
import {abortable, modelTurn, TURN_BUDGET_MS} from './engine.ts';
import {PORT_IDS, portName, portRegion} from './links.ts';
import {photoReply} from './photo-reply.ts';
import {CHAT_PHOTO_QUESTION, CHAT_REPLY_MAX, chatSystemPrompt} from './prompts/system.ts';
import {capReply} from './reply.ts';
import {checkReply, mentionsLicense} from './reply-checks.ts';
import {emergencyFor, protectiveAction} from './safety.ts';
import {advisorSettings} from './settings.ts';
import {chatStrings} from './strings.ts';
import {TOOL_BY_NAME, type AdvisorTool, type ToolContext} from './tools/index.ts';
import type {AdvisorContactRow, AdvisorMessageRow, EngineDeps, Language} from './types.ts';

const CHAT_TOOL_NAMES = ['get_conditions', 'get_tides', 'get_access', 'get_rules', 'get_species', 'get_strategy', 'get_port_report', 'get_trips'] as const;
const HISTORY_MAX = 6, HISTORY_CHARS = 500;

interface ChatMessage {role: 'user' | 'assistant'; text: string}
const TRIP_MODES = ['Boat', 'Kayak', 'Shore', 'Spearfishing', 'Charter'] as const;
interface ChatPlace {id: string; region: string}
interface ChatTrip {day: string; hour: number; mode: typeof TRIP_MODES[number]; target: string}
export interface ChatAnswerInput {
  env: Env;
  question: string;
  /** One base64 JPEG from Chat's photoBytes, not a data URL or stored photo ID. */
  photo?: string;
  history?: readonly ChatMessage[];
  language: Language;
  port?: string | null;
  place?: ChatPlace | null;
  trip?: ChatTrip | null;
  model?: {id: string; key: string; fetcher: NonNullable<EngineDeps['fetcher']>};
  signal?: AbortSignal;
  now?: number;
  deps?: Pick<EngineDeps, 'fetcher' | 'clock' | 'sleep' | 'feeds'>;
}

type Findings = Awaited<ReturnType<typeof checkReply>>['findings'];
export interface ChatAnswer {
  text: string;
  outcome: 'safety' | 'ok' | 'tool_loop' | 'budget' | 'cut_off' | 'error';
  findings: Findings;
  photoReplyReplaced: boolean;
  inputTokens: number;
  outputTokens: number;
  modelCalls: number;
}

function boundedHistory(rows: readonly ChatMessage[]): ChatMessage[] {
  return rows.slice(-HISTORY_MAX).flatMap(row => {
    if (row?.role !== 'user' && row?.role !== 'assistant' || typeof row.text !== 'string') return [];
    const text = row.text.slice(0, HISTORY_CHARS).replace(/[\uD800-\uDBFF]$/, '').trim();
    return text ? [{role: row.role, text}] : [];
  });
}

const portTools = new Set(['get_conditions', 'get_tides', 'get_port_report', 'get_trips']);
const regionTools = new Set(['get_rules', 'get_strategy']);
function chatPlace(place?: ChatPlace | null): ChatPlace | null {
  if (!place || typeof place.id !== 'string' || typeof place.region !== 'string') return null;
  const {id, region} = place;
  const harborRegion = portRegion(id);
  if (harborRegion) return {id, region: regionConfig(region) ? region : harborRegion};
  return id === `area-${region}` && regionConfig(region) ? {id, region} : null;
}

function chatTrip(trip?: ChatTrip | null): ChatTrip | undefined {
  if (!trip) return undefined;
  const {day, hour, mode, target} = trip;
  if (realDate(day) && Number.isInteger(hour) && hour >= 0 && hour <= 23 && TRIP_MODES.includes(mode)
      && typeof target === 'string' && target.length > 0 && target.length <= 40 && !/[^a-z0-9-]/.test(target)) {
    return {day, hour, mode, target};
  }
  return undefined;
}

function chatTools(coast: string | null): readonly AdvisorTool[] {
  return CHAT_TOOL_NAMES.map(name => {
    const tool = TOOL_BY_NAME.get(name)!;
    return {...tool, async run(input, ctx) {
      if (regionTools.has(name)) {
        const region = coast ?? portRegion(ctx.contact.home_port);
        if (!region) throw Error(chatStrings.choose_port[ctx.language]);
        // The page's selection, not the model's region or an earlier message.
        input = {...input, region};
      }
      if (portTools.has(name)) {
        const port = input.port ?? ctx.contact.home_port;
        if (coast || typeof port !== 'string' || !PORT_IDS.has(port)) throw Error(chatStrings.choose_port[ctx.language]);
        input = {...input, port};
      }
      return tool.run(input, ctx);
    }};
  });
}

/** Give the existing data tools a read-only D1 view. Strategy's first-time
 * check has no stored conversation in Chat, so don't query the message table. */
function chatDb(db: D1Database | undefined): D1Database {
  const view: Pick<D1Database, 'prepare'> = {prepare(query) {
    if (query === "SELECT 1 AS x FROM advisor_messages WHERE contact_id=? AND direction='in' AND intent='strategy' AND id<>? LIMIT 1") {
      const noHistory = {bind: () => noHistory, first: async () => null};
      return noHistory as unknown as D1PreparedStatement;
    }
    if (!db || !/^\s*SELECT\b/i.test(query)) throw Error('Chat tools can only read public facts');
    const reader = (stmt: D1PreparedStatement): D1PreparedStatement => ({
      bind: (...args: unknown[]) => reader(stmt.bind(...args)),
      first: stmt.first.bind(stmt), all: stmt.all.bind(stmt),
    } as D1PreparedStatement);
    return reader(db.prepare(query));
  }};
  return view as D1Database;
}

/** No route calls this yet. The caller owns access and rate limits; this does not
 * keep a conversation, apply actions, record analytics, or log input/output. */
export async function answerChat({env, question, photo, history = [], language, port, place, trip, model,
  signal, now = Date.now(), deps = {}}: ChatAnswerInput): Promise<ChatAnswer> {
  const text = question.trim();
  const protective = protectiveAction(text, language);
  const danger = protective ?? (mayBeDanger(text) ? emergencyFor(text, language) : null);
  if (danger) return {text: danger, outcome: 'safety', photoReplyReplaced: false, inputTokens: 0, outputTokens: 0, modelCalls: 0,
    findings: {claim: null, acknowledgeReview: false, incomplete: false, empty: false, rulesGuard: false,
      licenseGuard: false, clearanceGuard: false, advisoryBackstop: false, help: danger.includes('911')}};

  const chosen = chatPlace(place), harbor = chosen?.id ?? port;
  const home_port = harbor && PORT_IDS.has(harbor) ? harbor : null;
  const coast = chosen && !home_port ? chosen.region : null;
  const db = chatDb(env.DB), readEnv = {...env, DB: db};
  const settings = advisorSettings(env);
  if (model) settings.model = model.id;
  // This is a transient adapter for the tools' existing input types, not a record or identity.
  const contact: AdvisorContactRow = {id: '', phone_hash: null, phone_enc: null, web_session: null,
    channel: 'web', role: 'angler', boat_id: null, display_name: null, language, home_port, targets_json: null,
    source: null, status: 'active', messages_today: 0, messages_day: null, last_seen_at: '', last_error_notice_at: null, created_at: '', updated_at: ''};
  const message: AdvisorMessageRow = {id: '', contact_id: '', direction: 'in', channel: 'web', provider_id: null,
    body: null, media_json: null, intent: null, status: 'processing', error: null, in_reply_to: null,
    tokens_in: null, tokens_out: null, created_by: null, created_at: new Date(now).toISOString(), sent_at: null};
  const ctx: ToolContext = {env: readEnv, db, contact, message, deps, language, settings, now};
  const jpeg = photoBytes(photo);
  const picture = jpeg ? photoReply(ctx) : null;
  const earlier = boundedHistory(history);
  const pageContext = Boolean(model || place || trip);
  const brief = JSON.stringify({date: localDate(now), harbor: home_port ? {id: home_port, name: portName(home_port)} : null,
    ...(pageContext ? {place: chosen, trip: chatTrip(trip)} : {}), earlier});
  const deadline = AbortSignal.timeout(TURN_BUDGET_MS);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const usage = {model: settings.model, input_tokens: 0, output_tokens: 0, turns: 0};
  const tools = chatTools(coast);
  const turn = (photo === undefined ? Boolean(text) : Boolean(jpeg)) && (deps.fetcher || model)
    ? await modelTurn({env: {ANTHROPIC_API_KEY: model?.key}, settings, ctx, tools: picture ? [...tools, picture.tool] : tools,
      deps: model ? {...deps, fetcher: model.fetcher} : deps, signal: stop, usage, chat: true,
      system: [{type: 'text', text: chatSystemPrompt(language, Boolean(picture), pageContext), cache_control: {type: 'ephemeral'}}],
      messages: [{role: 'user', content: [{type: 'text', text: brief},
        ...(jpeg ? [{type: 'image', source: {type: 'base64', media_type: 'image/jpeg', data: jpeg}}] : []),
        {type: 'text', text: text || CHAT_PHOTO_QUESTION[language]}]}],
    }) : {text: '', usableRules: false, usableLicense: false, outcome: text || photo !== undefined ? 'error' as const : 'ok' as const};
  const {draft, replaced, nameFishWording} = picture ? await picture.select(turn)
    : {draft: turn, replaced: false, nameFishWording: false};
  const policy = {language, channel: 'web', max: CHAT_REPLY_MAX,
    chat: {licenseEvidence: Boolean(turn.usableLicense), licenseQuestion: mentionsLicense(text) || earlier.some(row => mentionsLicense(row.text)),
      nameFishWording},
    async readBoatLinks(reply: string) {
      try { return await abortable(stop, () => openBoatLinks(readEnv, reply, db)); }
      catch { return reply.replace(/\{\{\s*link:boat:[a-z0-9-]{1,80}\s*\}\}/gi, '{{link:none}}'); }
    },
  };
  const checked = await checkReply(readEnv, settings, draft, policy);
  const alarm = emergencyFor(text, language);
  // The same 911 text SMS would send separately must fit in the single Chat reply.
  // Cap the remaining text with room reserved; keep any resolved link whole.
  const reply = !checked.findings.help ? checked.text : checked.besides
    ? `${alarm} ${capReply(checked.besides, checked.links, CHAT_REPLY_MAX - alarm.length - 1)}` : alarm;
  return {text: reply, findings: checked.findings, outcome: turn.outcome, photoReplyReplaced: replaced,
    inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, modelCalls: usage.turns};
}
