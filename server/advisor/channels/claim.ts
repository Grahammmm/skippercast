// AGE-6621: the time limit on one outbound message (advisor_messages.send_until, consumer.ts SEND_MS). A worker can stall
// anywhere, even after its last check that the person still wants texts, so the limit is checked again right before every
// provider call. Once it has passed, that worker can no longer text anyone, and a STOP confirmation can safely go out.
import type {TimeLeft} from '../types.ts';

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/** The provider was not called: the claim had run out. */
export class SendExpired extends Error {
  constructor() { super('send-expired'); this.name = 'SendExpired'; }
}

/** `fetcher` for one message: refuses a call once no time is left, and ends one still open at that moment. */
export const withinClaim = (fetcher: Fetcher, left?: TimeLeft): Fetcher => !left ? fetcher : (url, init) => {
  const ms = left();
  if (ms <= 0) return Promise.reject(new SendExpired());
  const end = AbortSignal.timeout(ms);
  return fetcher(url, {...init, signal: init.signal ? AbortSignal.any([init.signal, end]) : end});
};
