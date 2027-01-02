import {resolveSpecies} from './answers/resolve.ts';
import type {ReplyDraft} from './reply-checks.ts';
import {stripMarkdown} from './reply.ts';
import {sendsForHelp} from './safety.ts';
import {nameFish} from './tools/name_fish.ts';
import type {AdvisorTool, ToolContext} from './tools/tool.ts';
import {PROTECTED} from './vision/species.ts';

interface FishWording {reply: string; top: unknown; reason: string | null}
const protectedKeys = new Set(PROTECTED.filter(fish => fish.must_release).map(fish => fish.key));

/** A separate tool instance per photo turn. Neither the tool registry nor the
 * transient contact is changed. The model cannot choose the rules jurisdiction. */
export function photoReply(ctx: ToolContext) {
  const port = ctx.contact.home_port;
  const observe = async (input: Record<string, unknown>) => {
    const out = await nameFish.run({...input, port: port ?? undefined}, ctx);
    return {out, wording: out.result as FishWording};
  };
  let recorded: FishWording | undefined;
  const tool: AdvisorTool = {...nameFish, async run(input) {
    // An empty observation can supply the final wording, but only a fish
    // record locks the turn. This includes low-confidence fish candidates.
    if (recorded?.top) throw Error('Fish observations already recorded for this photo');
    const {out, wording} = await observe(input);
    recorded = wording;
    return out;
  }};

  return {tool, async select<T extends ReplyDraft>(draft: T) {
    if (draft.outcome !== 'ok' || draft.sentForHelp || sendsForHelp(stripMarkdown(draft.text))) {
      return {draft, replaced: false, nameFishWording: false};
    }
    if (recorded && !recorded.top && recorded.reason === 'no_fish' && draft.text.trim()) {
      return {draft, replaced: false, nameFishWording: false};
    }
    // Without observations, don't trust the dropped answer as a fish ID; a
    // recognized protected name only makes the ask-for-a-better-photo safer.
    const key = recorded ? undefined : resolveSpecies(draft.text)?.key;
    const {reply} = recorded ?? (await observe({reason: 'other', needs_better_photo: true,
      candidates: key && protectedKeys.has(key) ? [{species_key: key, confidence: 0.3}] : [],
    })).wording;
    // Only selected name_fish text (including the server-made fallback) gets the marker.
    return {draft: {...draft, text: reply, usableRules: true}, replaced: reply !== draft.text, nameFishWording: true};
  }};
}
