// What the watch over the forecast computers gets from outside. Nothing is plugged in yet, so nobody is told and nothing is sent.
import type {Env} from './env.ts';

export interface FeedPlugs {
  /** Called once for each time a computer goes silent, with plain words. If it throws it is called again a quarter hour later. */
  tellGraham: ((env: Env, silence: {/** Epoch ms. */ at: number; words: string}) => Promise<void>) | null;
}
export const feedPlugs: FeedPlugs = {tellGraham: null};
