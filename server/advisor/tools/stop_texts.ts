// An opt-out the word lists did not recognise (AGE-6621, 47 CFR 64.1200(a)(10)): the model reads it and this ends the texts
// as STOP does. engine.ts ends the turn at this call and sends the STOP confirmation, so nothing the model writes goes out.
import type {AdvisorTool} from './tool.ts';

export const stopTexts: AdvisorTool = {
  name: 'stop_texts',
  description: 'End every text to this person, exactly as if they had sent STOP. Call it as soon as their current message asks, in any words or language, for the texts to end, for their number to come off the list, or not to be written to again. Not for ending one thing: a photo post, a report, a trip, long answers. The app sends the confirmation, so write nothing.',
  input_schema: {type: 'object', additionalProperties: false, properties: {}},
  roles: ['angler', 'skipper', 'crew'],
  intent: 'stop',
  async run() { return {result: {stopped: true}, actions: [{type: 'set_status', status: 'stopped'}]}; },
};
