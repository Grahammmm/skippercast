// get_approach (spec 012 check 2, AgentOrange AGE-937): how to answer this person for the way they fish, from
// the reviewed audience playbook and species driver cards (answers/audience.ts). The mode is the one the model
// passes (from what they said), else the contact's saved fishing_mode; with neither it returns need_mode and the
// one short question, so the Friend asks once and saves the answer with update_profile. The region is the named
// port's, else the home port's, else ADVISOR_REGION_DEFAULT. Guidance only: conditions, rules and reports still
// come from get_conditions, get_rules and get_port_report. Offered only in the private preview (tools/index.ts).
import {echoText, TOOL_RESULT_MAX, type AdvisorTool} from './tool.ts';
import {approachFor, MODE_IDS, modeFrom} from '../answers/audience.ts';
import {contactRegion, findPort} from '../answers/resolve.ts';
import {portRegion} from '../links.ts';

export const APPROACH_NOTE = 'How to answer for the way they fish, not facts to quote. Check in check_first order with the tool in from; a check with no_feed has no SkipperCast data: use its say, never a guess. Lead in answer_order. Drivers: name the ones you use with their confidence words; for a missing one, say what is missing. Rules only from get_rules, for the rules_topics.';

export const getApproach: AdvisorTool = {
  name: 'get_approach',
  description: "How to answer for the way this person fishes (charter, own boat, kayak, shore, pier or spearfishing) where they fish: which conditions to check first, the safety gate, the rule topics, the order to answer in, and for a species what drives it (season, depth, habitat, water temperature, tide, light, bait, spawning) with how sure. Call it before where, when or is-it-worth-going advice.",
  input_schema: {type: 'object', additionalProperties: false, properties: {
    mode: {type: 'string', enum: [...MODE_IDS], description: "How they fish, when they said so; leave it out to use their saved one"},
    port: {type: 'string', description: 'The harbor or area they fish from, when named'},
    species_key: {type: 'string'},
  }},
  roles: ['angler', 'skipper', 'crew'],
  intent: 'approach',
  async run(input, ctx) {
    const asked = typeof input.mode === 'string' ? modeFrom(input.mode) : null;
    const saved = modeFrom(ctx.contact.fishing_mode ?? null);
    const port = typeof input.port === 'string' ? findPort(input.port) : null;
    const region = portRegion(port) ?? contactRegion(ctx.contact, ctx.settings);
    const species = typeof input.species_key === 'string' && input.species_key.trim() ? input.species_key : null;
    const {result} = approachFor(asked ?? saved, region, species, TOOL_RESULT_MAX - 600);
    return {result: {
      ...result,
      mode_from: asked ? 'asked' : saved ? 'saved' : null,
      ...(asked && asked !== saved ? {save_mode: `Save it with update_profile fishing_mode ${asked}.`} : {}),
      ...(typeof input.port === 'string' && !port ? {port_unknown: echoText(input.port)} : {}),
      note: APPROACH_NOTE,
    }};
  },
};
