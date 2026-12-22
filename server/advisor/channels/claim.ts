// AGE-6621: the limits on one outbound message: its time (advisor_messages.send_until, consumer.ts SEND_MS) and whether the
// person still wants texts. A worker can stall anywhere, so both are checked again right before every provider call, with
// nothing else in between. Once the time has passed, that worker can no longer text anyone, and a STOP confirmation can
// safely go out.
//
// That last look and the call to the provider cannot be one step, so a STOP could be stored between them. The look is
// therefore a write (MARK_HANDOFF): it marks the text as being handed over, and only while the person's status is still the
// one the sender read. A STOP is not stored while such a mark is live (HANDOFF_LIVE, inbound.ts). So a STOP is stored either
// before the look, which then refuses the text, or after the call has begun. The sender starts the call within HANDOFF_MS of
// asking for the mark or not at all, and a mark lives a second longer than that, so a worker that dies holds a STOP up for
// three seconds at most. The database dates the mark and judges its age; no two clocks are compared.
//
// A STOP that has to wait says so in the same write (stopWaitKey), and from then on no text to that person is marked. So the
// marks it waits for are all older than that write, however many texts are on their way, and the wait ends. The row goes with
// the write that stores the STOP. If the webhook dies first it counts for 15 seconds, the time Twilio takes to send the STOP again.
import type {TimeLeft} from '../types.ts';

export const HANDOFF_MS = 2000;
/** job_state: this opt-out waits for a text to this contact. One row per waiting text, so one that is stored ends only its own. */
export const stopWaitKey = (contactId: string, providerId: string): string => `advisor.stopwait.${contactId}.${providerId}`;
/** Binds: the message id, its claim (send_until), the contact id, the status the sender read. No change: do not send. */
export const MARK_HANDOFF = `UPDATE advisor_messages SET sent_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND send_until=?
  AND EXISTS (SELECT 1 FROM advisor_contacts c WHERE c.id=? AND c.status=? AND NOT EXISTS (SELECT 1 FROM job_state
    WHERE key>'advisor.stopwait.'||c.id||'.' AND key<'advisor.stopwait.'||c.id||'/' AND updated_at>strftime('%Y-%m-%dT%H:%M:%fZ','now','-15 seconds')))`;
/** Binds: the contact id. The sender clears send_until when it is done, whatever a delivery report does to the status meanwhile. */
export const HANDOFF_LIVE = `EXISTS (SELECT 1 FROM advisor_messages WHERE contact_id=? AND send_until IS NOT NULL
  AND sent_at>strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 seconds'))`;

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
