// Where the email sender plugs in (K-09). There is none yet: S-06 brings it, and it may come only together with the new privacy notice.
// Until then emailSender() is null, POST /api/email-link answers that email sign-in isn't available, and no address is stored.
import type {Env} from './env.ts';

export interface EmailMessage {to:string;subject:string;text:string;html:string}
/** Resolves once the mail service has taken the message. An error may name the address: it is never logged or shown. */
export interface EmailSender {send(message:EmailMessage):Promise<void>}

/** The sender of this deployment, or null. */
export const emailSender=(env:Env):EmailSender|null=>typeof env.EMAIL_SENDER?.send==='function'?env.EMAIL_SENDER:null;
