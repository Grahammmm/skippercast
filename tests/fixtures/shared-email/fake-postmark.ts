// A small Postmark on this computer. It answers as https://postmarkapp.com/developer says the real one does, and can be told to go wrong.
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface Sent {
  From: string;
  To: string;
  ReplyTo: string;
  Subject: string;
  TextBody: string;
  HtmlBody?: string;
  MessageStream: string;
  Metadata: Record<string, string>;
  Headers: { Name: string; Value: string }[];
  MessageID: string;
}
/** What the next send meets. "taken, no answer" and "lost, no answer" look the same from outside. A number is an answer with that status. */
export type Trouble = "none" | "taken, no answer" | "lost, no answer" | "taken, garbled" | "busy" | "broken" | "inactive address" | "bad request" | number;

const offsetAt = (at: number) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", timeZoneName: "longOffset" }).formatToParts(at).find((part) => part.type === "timeZoneName")!.value.slice(3);

/**
 * The moment Postmark takes a search date for: Eastern time. It doesn't say which one it means in the hour that comes
 * twice in autumn, so this takes the later, which finds less. A time that spring skips is no time at all: -Infinity.
 */
export const takenFor = (date: string) => Math.max(...["-04:00", "-05:00"].map((zone) => ({ zone, at: Date.parse(date + zone) })).filter(({ zone, at }) => offsetAt(at) === zone).map(({ at }) => at));

export async function fakePostmark() {
  const token = randomBytes(12).toString("hex");
  const sent: Sent[] = [];
  const bounces: Record<string, unknown>[] = [];
  const troubles: Trouble[] = [];
  const times = new Map<unknown, number>();
  /** Postmark's own list of addresses it doesn't send to, on the stream that isn't bulk. */
  const suppressed = new Map<string, string>();
  /** A test may set these. `down` is all of it, or one address. */
  const is = { now: () => Date.now(), down: false as boolean | string, slowToShow: 0 };
  let tries = 0;
  let lastId = 692560173;

  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const answer = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (request.headers["x-postmark-server-token"] !== token) return answer(401, { ErrorCode: 10, Message: "No" });
    const { pathname, searchParams } = new URL(request.url!, "http://postmark.test");
    const stream = searchParams.get("messagestream") ?? "outbound";
    if (is.down === true || is.down === pathname) return response.destroy();
    if (pathname === "/messages/outbound" || pathname === "/bounces") {
      const [count, offset] = ["count", "offset"].map((name) => Number(searchParams.get(name) ?? NaN)) as [number, number];
      if (!(count <= 500 && count + offset <= 10_000)) return answer(422, { ErrorCode: 700, Message: "Too many" });
      const date = searchParams.get("fromdate");
      const from = date === null ? 0 : takenFor(date);
      if (!(from >= 0)) return answer(422, { ErrorCode: 700, Message: "No such time" });
      const wanted = searchParams.get("metadata_email");
      const page = <Row extends { MessageStream?: unknown }>(rows: Row[], slow = 0) =>
        rows.filter((row) => row.MessageStream === stream && times.get(row)! >= from && times.get(row)! + slow <= is.now()).slice(offset, offset + count);
      if (pathname === "/bounces") return answer(200, { Bounces: page(bounces) });
      const found = page(sent.filter((email) => wanted === null || email.Metadata.email === wanted), is.slowToShow);
      return answer(200, {
        Messages: found.map((email) => ({
          MessageID: email.MessageID, MessageStream: email.MessageStream, To: [{ Email: email.To, Name: null }], Recipients: [email.To],
          ReceivedAt: new Date(times.get(email)!).toISOString(), Subject: email.Subject, Status: "Sent", Metadata: email.Metadata,
        })),
      });
    }
    if (pathname === "/message-streams/outbound/suppressions/delete") {
      const { Suppressions } = JSON.parse(text) as { Suppressions: { EmailAddress: string }[] };
      return answer(200, {
        Suppressions: Suppressions.map(({ EmailAddress }) => {
          if (suppressed.get(EmailAddress.toLowerCase()) === "SpamComplaint") return { EmailAddress, Status: "Failed", Message: "You do not have the required authority to change this suppression." };
          suppressed.delete(EmailAddress.toLowerCase()); // one that wasn't there is "Deleted" too
          return { EmailAddress, Status: "Deleted", Message: null };
        }),
      });
    }
    tries++;
    return take(JSON.parse(text) as Sent, response, answer);
  });

  function take(email: Sent, response: ServerResponse, answer: (status: number, body: unknown) => unknown) {
    const trouble = troubles.shift();
    if (trouble === "busy") return answer(429, { ErrorCode: 0, Message: "Slow down" });
    if (trouble === "broken") return answer(500, { ErrorCode: 101, Message: "Oops" });
    if (trouble === "inactive address") return answer(422, { ErrorCode: 406, Message: `Inactive: ${email.To}` });
    if (!trouble && email.MessageStream === "outbound" && suppressed.has(email.To.toLowerCase())) return answer(422, { ErrorCode: 406, Message: `Inactive: ${email.To}` });
    if (trouble === "bad request") return answer(422, { ErrorCode: 300, Message: "No" });
    if (typeof trouble === "number") return answer(trouble, { ErrorCode: 1, Message: "No" });
    if (trouble === "lost, no answer") return response.destroy();
    const taken = { ...email, MessageID: randomUUID() };
    sent.push(taken);
    times.set(taken, is.now());
    if (trouble === "taken, garbled") return response.writeHead(200).end("<html>");
    if (trouble === "taken, no answer") return; // The caller gives up waiting.
    return answer(200, { ErrorCode: 0, Message: "OK", MessageID: taken.MessageID, To: email.To });
  }

  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return {
    api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    token,
    /** Every email Postmark took. */
    sent,
    tries: () => tries,
    is,
    suppressed,
    /** The next sends meet these, in order. */
    next: (...trouble: Trouble[]) => void troubles.push(...trouble),
    /** Bounces an email Postmark took, and returns the call it would make to us. */
    bounce(email: Sent, Type = "HardBounce", at = is.now()) {
      const stops = Type === "HardBounce" || Type === "SpamComplaint";
      const event: Record<string, unknown> & { ID: number } = {
        RecordType: Type === "SpamComplaint" ? Type : "Bounce", ID: ++lastId, Type, MessageID: email.MessageID,
        MessageStream: email.MessageStream, Email: email.To, Inactive: stops, BouncedAt: new Date(at).toISOString(), Metadata: email.Metadata,
      };
      if (stops && email.MessageStream === "outbound") suppressed.set(email.To.toLowerCase(), Type);
      // Postmark's list leaves out the metadata that its call has.
      const { Metadata: _, ...listed } = event;
      bounces.push(listed);
      times.set(listed, at);
      return event;
    },
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** A call to /email/status as Postmark makes it, unless told otherwise. */
export const statusCall = (event: unknown, password: string | null, from = "50.31.156.6") => ({
  method: "POST",
  headers: {
    "content-type": "application/json", "cf-connecting-ip": from,
    ...(password !== null && { authorization: `Basic ${Buffer.from(`postmark:${password}`).toString("base64")}` }),
  },
  body: JSON.stringify(event),
});
