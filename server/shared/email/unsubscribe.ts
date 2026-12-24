// Unsubscribing from bulk email, by a signed link and without signing in.
import { noteRemoval, type Apply } from "../removals/removals.ts";
import { mark, same, type Mailer } from "./postmark.ts";

export const escape = (text: string) => text.replace(/[&<>"']/g, (letter) => `&#${letter.charCodeAt(0)};`);

/** The link names the address only by its hash, and never expires. */
export async function unsubscribeLink(mail: Mailer, addressHash: string): Promise<string> {
  return `${mail.bulk!.page}/${addressHash}.${await mark(mail.linkKey, "unsubscribe", addressHash)}`;
}

const stopBulk = (mail: Pick<Mailer, "db">, addressHash: string, at: number) =>
  mail.db.prepare("INSERT INTO email_stop (address_hash, scope, reason, at) VALUES (?, 'bulk', 'unsubscribed', ?) ON CONFLICT DO NOTHING")
    .bind(addressHash, at).run();

/** For a restore, through `reapply` in shared/removals: makes an unsubscribe since the copy again. */
export const unsubscribeAgain = (mail: Pick<Mailer, "db">): Apply => async (addressHash, change, at) => {
  if (change === "in") throw new Error("nothing here can undo an unsubscribe");
  await stopBulk(mail, addressHash, at);
};

/**
 * The page behind the link. Mail scanners open links, so opening it only shows a button. The button and the mail
 * program's own one-click unsubscribe (RFC 8058) both POST to the same address.
 */
export async function unsubscribePage(mail: Mailer, token: string, request: Request, now: number): Promise<Response> {
  const { heading, question, button, done, badLink } = mail.bulk!.words;
  const page = (status: number, words: string, form = "") =>
    new Response(
      `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(heading)}</title><h1>${escape(heading)}</h1><p>${escape(words)}</p>${form}</html>`,
      {
        status,
        headers: {
          "cache-control": "no-store",
          "content-security-policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
          "content-type": "text/html; charset=utf-8",
          "referrer-policy": "no-referrer",
          "x-robots-tag": "noindex",
        },
      },
    );
  const [addressHash = "", signature = "", ...rest] = token.split(".");
  if (rest.length || !(await same(signature, await mark(mail.linkKey, "unsubscribe", addressHash)))) return page(404, badLink);
  if (request.method !== "POST") return page(200, question, `<form method="post"><button>${escape(button)}</button></form>`);
  const { bucket, where } = mail.bulk!.removals;
  const noted = await noteRemoval(bucket, { where, kind: "email", who: addressHash, change: "out", at: now });
  await stopBulk(mail, addressHash, now);
  if (noted !== "noted") await mail.bulk!.notNoted(addressHash);
  return page(200, done);
}
