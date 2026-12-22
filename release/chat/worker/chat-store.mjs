// Chat's storage in a Worker of its own, with no public address. The site
// only points at these classes, so a site release or rollback never has to
// add, move or drop them. See tools/buddy/store-config.mjs.
export {ChatRoom} from './chat-room.mjs';
export {ChatInbox} from './chat-inbox.mjs';
export {ChatConsent} from './chat-consent.mjs';

// Wrangler needs a handler. Nothing routes here, and nothing would answer.
export default {fetch:()=>new Response(null,{status:404})};
