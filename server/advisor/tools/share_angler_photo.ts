// share_angler_photo (docs/plans/text-advisor/04-advisor-engine.md § Tools, 06 §
// Angler photos; AC-1): an angler agrees (or declines) to SkipperCast sharing
// one of their photos with credit. Yes queues the photo for the team's review
// (publish_state 'queued', a media review with reason angler_photo) and asks
// once how to credit them ("anonymous" is fine); the system sends that question
// itself. Nothing is posted until the team approves it (TA-S1 drafts the post).
// While social posting is off (ADVISOR_SOCIAL_ENABLED) a yes records nothing: the
// person is told sharing is not open yet (AGE-6621).
import type {AdvisorTool} from './tool.ts';
import {photoRequest} from './photo-request.ts';
import {shareActions} from '../intake/anglers.ts';

const CLOSED = {shared: false, note: 'Sharing photos is not open yet, so nothing is shared. Say that, and thank them.'};

export const shareAnglerPhoto: AdvisorTool = {
  name: 'share_angler_photo',
  description: "Record whether an angler agrees to SkipperCast sharing their photo with credit. For a single attachment with an explicit share request in the current message. Consent false records an explicit no. With yes the system queues it for the team's review and asks how to credit them by itself: add nothing but a short thanks.",
  input_schema: {type: 'object', additionalProperties: false, required: ['media_id', 'consent'], properties: {media_id: {type: 'string'}, consent: {type: 'boolean'}}},
  roles: ['angler'],
  intent: 'photo.share',
  async run(input, ctx) {
    const choice = photoRequest(ctx, input.media_id);
    if (!choice || choice.consent !== input.consent || choice.caption !== undefined) {
      if (!ctx.settings.socialEnabled) return {result: CLOSED};
      return {result: {error: 'No action taken. Ask for one attachment with “Share this photo” or “Comparte esta foto”.'}};
    }
    const mediaId = String(input.media_id);
    const row = /^[\w-]{1,64}$/.test(mediaId) ? await ctx.db.prepare("SELECT id,publish_state FROM advisor_media WHERE id=? AND contact_id=? AND boat_id IS NULL AND kind IN ('image','video')")
      .bind(mediaId, ctx.contact.id).first<{id: string; publish_state: string}>() : null;
    if (!row) return {result: {error: 'no such photo from this person'}};
    if (!choice.consent) {
      ctx.photoActionTaken = true;
      return {result: {shared: false, note: 'Nothing is shared. Say that is fine.'}, actions: [{type: 'share_state', state: null}]};
    }
    if (row.publish_state !== 'private') return {result: {shared: true, already: row.publish_state, note: 'Already with the team. Say thanks.'}};
    if (!ctx.settings.socialEnabled) {
      ctx.photoActionTaken = true;
      return {result: CLOSED};
    }
    const {actions, credit, asked} = await shareActions({db: ctx.db, settings: ctx.settings, contact: ctx.contact, mediaId: row.id, language: ctx.language, now: ctx.now});
    ctx.photoActionTaken = true;
    return {result: {shared: true, credit, credit_question_sent: asked, note: 'The confirmation (and the credit question) went out as its own message: add nothing, or one short thanks.'}, actions};
  },
};
