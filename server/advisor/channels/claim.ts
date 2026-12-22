// AGE-6621: the limits on one outbound message: its time (advisor_messages.send_until, consumer.ts SEND_MS) and whether the
// person still wants texts. A worker can stall anywhere, so both are checked again right before every provider call, with
// nothing else in between. Once the time has passed, that worker can no longer text anyone, and a STOP confirmation can
// safely go out.
import type {TimeLeft} from '../types.ts';

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/** The provider was not called: the claim had run out, or the person opted out. */
export class SendExpired extends Error {
  constructor() { super('send-expired'); this.name = 'SendExpired'; }
}

/** `fetcher` for one message: refuses a call once no time is left, and ends one still open at that moment. */
export const withinClaim = (fetcher: Fetcher, left?: TimeLeft): Fetcher => !left ? fetcher : async (url, init) => {
  const ms = await left();
  if (ms <= 0) throw new SendExpired();
  const end = AbortSignal.timeout(ms);
  return fetcher(url, {...init, signal: init.signal ? AbortSignal.any([init.signal, end]) : end});
};
