// update_profile (04 § Tools, FC-2): what the person told us about
// themselves, as a contact_update action. Only known ports and species keys
// are kept; anything else is reported back so the model can ask again.
import type {AdvisorTool} from './tool.ts';
import {PORT_IDS} from '../links.ts';
import {ALL_SPECIES_KEYS, canonicalSpecies} from '../vision/species.ts';
import type {ContactFields} from '../types.ts';
import {cleanDisplayName} from '../display-name.ts';
import {MODE_IDS} from '../answers/audience.ts';

export const updateProfile: AdvisorTool = {
  name: 'update_profile',
  description: "Save only an explicit preference in this message, such as “Call me Sol”, “My home port is …” or “I fish for …”. For a name with spaces, ask the sender to put the name in quotes. Include exactly their choices for the name they want to be called, their home port, the species they fish for, how they fish, or the language they want. After answering their first real question, ask naturally for home port and targets once. Don't ask again once saved. Use port ids for home_port, species keys for targets and the fishing_mode for how they fish (charter, private_boat, kayak, shore, pier or spear). If unknown_targets is returned, ask what they meant by those.",
  input_schema: {type: 'object', additionalProperties: false, properties: {
    display_name: {type: 'string', maxLength: 60},
    home_port: {type: 'string', enum: [...PORT_IDS]},
    targets: {type: 'array', items: {type: 'string'}, maxItems: 8},
    language: {type: 'string', enum: ['en', 'es']},
    fishing_mode: {type: 'string', enum: [...MODE_IDS]},
  }},
  roles: ['angler', 'skipper', 'crew'],
  intent: 'profile',
  async run(input) {
    const fields: ContactFields = {}, rejected: string[] = [], unknown = new Set<string>();
    if (typeof input.display_name === 'string') {
      const name = cleanDisplayName(input.display_name);
      if (name) fields.display_name = name; else rejected.push('display_name');
    }
    if (input.home_port !== undefined) {
      if (typeof input.home_port === 'string' && PORT_IDS.has(input.home_port)) fields.home_port = input.home_port; else rejected.push('home_port');
    }
    if (input.targets !== undefined) {
      const known = new Set<string>();
      // RF1300-5: unknown entries are named back (cleaned, input order) so the model can ask what they meant.
      for (const k of Array.isArray(input.targets) ? input.targets : []) {
        if (typeof k !== 'string') { unknown.add('(not text)'); continue; }
        const raw = k.trim().toLowerCase(), key = canonicalSpecies(raw);
        if (ALL_SPECIES_KEYS.has(key)) known.add(key);
        else unknown.add([...raw.replace(/[\u0000-\u001f\u007f-\u009f]/gu, '')].slice(0, 40).join('') || '(blank)');
      }
      const keys = [...known].slice(0, 8);
      if (keys.length) fields.targets_json = JSON.stringify(keys); else rejected.push('targets');
    }
    if (input.language === 'en' || input.language === 'es') fields.language = input.language;
    else if (input.language !== undefined) rejected.push('language');
    // Spec 012 check 2: how they fish, one audience-playbook mode id, so the Friend asks once.
    if (typeof input.fishing_mode === 'string' && MODE_IDS.includes(input.fishing_mode)) fields.fishing_mode = input.fishing_mode;
    else if (input.fishing_mode !== undefined) rejected.push('fishing_mode');
    const saved = Object.keys(fields).map(k => k === 'targets_json' ? 'targets' : k);
    const result = unknown.size ? {saved, rejected, unknown_targets: [...unknown].slice(0, 8)} : {saved, rejected};
    return {result, actions: saved.length ? [{type: 'contact_update', fields}] : []};
  },
};
