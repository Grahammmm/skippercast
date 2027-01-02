import type {Env} from '../env.ts';
import {answerChat, type ChatAnswerInput} from './chat-answer.ts';

interface ChatEnv extends Env {CHAT_ANTHROPIC_KEY?: string}
type EngineInput = Pick<ChatAnswerInput, 'question' | 'photo' | 'history' | 'language' | 'place' | 'trip' | 'signal'> & {env: ChatEnv};

const MODEL = 'claude-haiku-5-5';
const configured = (key: unknown): key is string => typeof key === 'string' && key.length >= 32;
const nonnegativeCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

function completeUsage(usage?: Record<string, unknown>): boolean {
  if (!usage || !nonnegativeCount(usage.input_tokens) || !nonnegativeCount(usage.output_tokens)) return false;
  const cached = [usage.cache_creation_input_tokens, usage.cache_read_input_tokens];
  return cached.every(n => n === undefined || nonnegativeCount(n))
    && (usage.input_tokens > 0 || cached.some(n => nonnegativeCount(n) && n > 0));
}

/** Site-owned entrance. The Chat worker still owns switches, access and budget reservations. */
export const chatEngine = {
  hold: 50_000,
  ready(env: ChatEnv): boolean { return configured(env.CHAT_ANTHROPIC_KEY); },
  async answer({env: {CHAT_ANTHROPIC_KEY: key, ...env}, question, photo, history, language, place, trip, signal}: EngineInput) {
    let unmetered = false;
    const model = configured(key) ? {id: MODEL, key, async fetcher(url: string, init: RequestInit) {
      const response = await fetch(url, init);
      if (!response.ok) { unmetered = true; return response; }
      // The shared loop adds token totals but cannot detect one missing bill in a multi-call turn.
      const data = await response.json<{usage?: Record<string, unknown>}>();
      if (!completeUsage(data?.usage)) unmetered = true;
      return Response.json(data);
    }} : undefined;
    const {text, outcome, modelCalls, inputTokens, outputTokens} = await answerChat({env, question, photo, history, language, place, trip, signal, model});
    // Rates in eighths of a microdollar: charge every input at the cache-write rate,
    // including cache hits, and move the entire answer to the upper tier above 100k.
    const eighths = (inputTokens + 4 * outputTokens) * (inputTokens > 100_000 ? 5 : 1);
    const costMicros = modelCalls === 0 ? 0 : unmetered || outcome === 'error' || outcome === 'budget'
      || inputTokens <= 0 || !Number.isSafeInteger(eighths) ? null : Math.ceil(eighths / 8);
    return {text, outcome, costMicros};
  },
};
