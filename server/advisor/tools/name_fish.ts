// AGE-11562: deterministic fish ID wording for visual observations from Chat.
// Not in TOOLS; the later Chat wiring will decide when to offer this tool.
import {answerFor} from '../answers/fishid.ts';
import {exactPort, exactSpecies} from '../answers/resolve.ts';
import {portRegion} from '../links.ts';
import {t} from '../strings.ts';
import {ALL_SPECIES_KEYS} from '../vision/species.ts';
import {parseFishId} from '../vision/validate.ts';
import type {AdvisorTool} from './tool.ts';
import {TOOL_RESULT_MAX} from './tool.ts';

const REASONS = ['blurry', 'partial', 'multiple_fish', 'no_fish', 'too_far', 'other'];
// Model observations can reach reply text. Refuse hidden characters and link markup.
const plain = (s: unknown): s is string => typeof s === 'string' && !!s.trim()
  && !/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}{}]/u.test(s);

// answerFor's rule lookup accepts a D1 handle and can read jurisdiction-wide
// rows. Without a harbor give it an empty reader, never the real database.
const noIo = (): never => { throw Error('no database access without a harbor'); };
const emptyRead: D1PreparedStatement = {
  bind: () => emptyRead, first: noIo, run: noIo, raw: noIo,
  all: async () => ({success: true, results: [], meta: {
    duration: 0, size_after: 0, rows_read: 0, rows_written: 0, last_row_id: 0, changed_db: false, changes: 0,
  }}),
};
const noRules: D1Database = {prepare: () => emptyRead, batch: noIo, exec: noIo, withSession: noIo, dump: noIo};
const CDFW_LINK = '{{link:rules}}';

export const nameFish: AdvisorTool = {
  name: 'name_fish',
  description: 'Call before naming any fish from a photo. Pass only your visual observations and the harbor if known; do not guess a harbor. Send reply wording as it is, including any request for a better photo and release warning. Never sound surer than the reply allows. If this tool errors, do not name the fish. Other fishing rules come only from get_rules.',
  input_schema: {type: 'object', additionalProperties: false, required: ['candidates'], properties: {
    candidates: {type: 'array', maxItems: 3, description: 'Possible fish; use an empty list if none is visible', items: {
      type: 'object', additionalProperties: false, required: ['confidence'], anyOf: [{required: ['species_key']}, {required: ['label']}], properties: {
        species_key: {type: 'string', description: 'Known catalog species key'},
        label: {type: 'string', description: 'Fish name, if no catalog key is known'},
        confidence: {type: 'number', minimum: 0, maximum: 1},
        cues: {type: 'array', maxItems: 3, items: {type: 'string'}, description: 'Only short, visible features that distinguish the fish'},
      },
    }},
    needs_better_photo: {type: 'boolean'}, reason: {type: 'string', enum: REASONS},
    port: {type: 'string', description: 'Known harbor name or port ID; omit if unknown'},
  }},
  roles: ['web'],
  intent: 'fishid',
  async run(input, ctx) {
    const {port, candidates, needs_better_photo, reason} = input;
    const region = plain(port) ? portRegion(exactPort(port)) : null;
    if (port !== undefined && !region) throw Error('unknown port');
    if (!Array.isArray(candidates) || candidates.length > 3
      || (needs_better_photo !== undefined && typeof needs_better_photo !== 'boolean')
      || (reason !== undefined && (typeof reason !== 'string' || !REASONS.includes(reason)))) throw Error('invalid fish observations');
    const observations = candidates.map(raw => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('invalid fish candidate');
      const {species_key, label, confidence, cues} = raw as Record<string, unknown>;
      if (species_key !== undefined && (!plain(species_key) || !ALL_SPECIES_KEYS.has(species_key))) throw Error('unknown species key');
      if ((label !== undefined && !plain(label)) || (species_key === undefined && label === undefined)
        || typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1
        || (cues !== undefined && (!Array.isArray(cues) || cues.length > 3 || !cues.every(plain)))) throw Error('invalid fish candidate');
      return {species_key: species_key ?? (typeof label === 'string' ? exactSpecies(label)?.key : undefined), label, confidence, cues};
    });
    const id = parseFishId({candidates: observations, needs_better_photo, reason}, ALL_SPECIES_KEYS,
      {provider: 'hermes', model: 'name_fish', ms: 0}); // Required parser metadata; no vision provider is called.
    const deps = {db: region ? ctx.db : noRules, region: region ?? '', now: ctx.now, language: ctx.language};
    const format = (a: Awaited<ReturnType<typeof answerFor>>) => {
      const rules_link = region && a.top?.species_key ? `{{link:rules:${a.top.species_key}}}` : CDFW_LINK;
      const harbor = ctx.language === 'es' ? 'No sé en qué puerto estás pescando.' : "I don't know which harbor you're fishing from.";
      const reply = region ? a.text : `${harbor} ${a.band === 'ask'
        ? `${a.text} ${t(ctx.language, 'fishid_rules_none', {link: CDFW_LINK})}`
        : a.text.replace(/\{\{link:rules(?::[\w-]+)?\}\}$/, CDFW_LINK)}`;
      return {band: a.band, top: a.top, second: a.second, needs_better_photo: a.needs_better_photo, reason: a.reason,
        must_release: a.protected, rules: a.rules, second_rules: a.second_rules, rules_link, harbor_missing: !region, reply};
    };
    const result = format(await answerFor(id, deps));
    if (JSON.stringify(result).length < TOOL_RESULT_MAX) return {result};
    // If an unusually large rule would get cut mid-JSON, ask instead of quoting
    // incomplete rules. The shared answer still includes any release warning.
    return {result: format(await answerFor({...id, needs_better_photo: true}, deps))};
  },
};
