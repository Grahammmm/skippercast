// Everything the staging app calls outside (docs/staging.md, "Messages that go nowhere"). scripts/staging/entry.mjs puts this in the place of `fetch`, so:
//   - nothing but a read ever leaves: any other method is refused here;
//   - the mail service is played here. The app's own email module sends to Postmark's address; this answers as Postmark does, writes the letter into staging's own
//     database (staging_letters) and lets nothing out. The app gets made-up settings for it, no key of anybody's;
//   - a warning or a bar report can be made up: a row in staging_outside answers for every address that begins with its `url`, until its time is over.
// The three tables are made by scripts/staging/seed.sql, and only a job with the test account's key writes the last two.
const POSTMARK = 'https://api.postmarkapp.com/';
const PRODUCTION_TRIP_LINE = /^(?:https:\/\/)?skippercast\.com(\/t\/[A-Za-z0-9_-]{16})$/gm;
export const isStagingOrigin = (value: unknown): value is string =>
  typeof value === 'string' && /^https:\/\/skippercast-staging\.[a-z0-9-]+\.workers\.dev$/.test(value);
/** Addresses a row may answer for. The forecast has its own switch (server/staging.ts TEST_FEEDS). */
export const MADE_UP_FOR = Object.freeze(['https://api.weather.gov/alerts/active', 'https://www.weather.gov/source/pqr/barcams/AllBars.xml']);

/** The app's settings for email, all made up. With them the real Postmark would refuse every call. */
export const MAIL_SETTINGS = Object.freeze({EMAIL_NOTICE_LIVE: 'true', EMAIL_FROM: 'watch@staging.example.com', EMAIL_REPLY_TO: 'nobody@staging.example.com', POSTMARK_SERVER_TOKEN: 'made-up-no-such-server',
  EMAIL_HASH_KEY: 'made-up-hash-'.repeat(3), EMAIL_LINK_KEY: 'made-up-link-'.repeat(3)});

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
const answer = (body: unknown, status = 200): Response => Response.json(body, {status});

/** Postmark, as far as the app asks it. `deaf`: an address whose letters are refused. */
async function mail(db: D1Database, path: string, method: string, body: string, origin?: string): Promise<Response> {
  if (method === 'GET') return answer({TotalCount: 0, Bounces: [], Messages: []});
  if (path !== 'email') return answer({ErrorCode: 300, Message: 'Not played here'}, 422);
  const {To: to, Subject: subject, TextBody: text} = JSON.parse(body) as Record<string, string>, id = crypto.randomUUID();
  // Only addresses that belong to nobody (RFC 2606). A tester who types his own gets no letter, and it is not kept.
  if (!/^[^\s,;<>@]+@(?:[a-z0-9-]+\.)*example\.com$/.test(to ?? '')) return answer({ErrorCode: 300, Message: 'Staging writes to example.com only'}, 422);
  if (typeof text !== 'string') return answer({ErrorCode: 300, Message: 'Staging needs a plain text letter'}, 422);
  // The app prints the trip link on a line of its own. Rewrite it before capture, so opening the letter never sends its test trip id to production.
  const site = isStagingOrigin(origin) ? origin : null;
  if (!site && text.match(PRODUCTION_TRIP_LINE)) return answer({ErrorCode: 300, Message: 'Staging needs its own trip link origin'}, 422);
  const captured = site ? text.replace(PRODUCTION_TRIP_LINE, site + '$1') : text;
  const kept = await db.prepare('INSERT INTO staging_letters(id,at,address,subject,body) SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM staging_deaf WHERE address=?)').bind(id, Date.now(), to, subject, captured, to).run();
  return kept.meta.changes ? answer({ErrorCode: 0, Message: 'OK', MessageID: id, To: to}) : answer({ErrorCode: 300, Message: 'Made-up refusal'}, 422);
}

export interface StagingMailBindings {DB?: D1Database; STAGING_ORIGIN?: string}

/** Bindings for the current Worker, absent before its first event. */
export function outside(bindings: () => StagingMailBindings | undefined, real: Fetch): Fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : null, url = String(request?.url ?? input), method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    const {DB: own, STAGING_ORIGIN: origin} = bindings() ?? {};
    if (url.startsWith(POSTMARK)) {
      if (!own) throw Error('Staging has no database yet');
      return mail(own, new URL(url).pathname.slice(1), method, String(init?.body ?? await request?.text() ?? ''), origin);
    }
    if (method !== 'GET' && method !== 'HEAD') throw Error(`Staging sends nothing out: ${method} refused`);
    if (own && MADE_UP_FOR.some(one => url.startsWith(one))) {
      const row = await own.prepare('SELECT type,body FROM staging_outside WHERE until>? AND substr(?,1,length(url))=url ORDER BY length(url) DESC LIMIT 1').bind(Date.now(), url).first<{type: string; body: string}>().catch(() => null);
      if (row) return new Response(row.body, {headers: {'Content-Type': row.type, Date: new Date().toUTCString()}});
    }
    return real(input, init);
  };
}
