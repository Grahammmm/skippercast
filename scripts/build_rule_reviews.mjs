// Only explicitly marked review records enter the public bundle, never the advisor catalog itself.
import {readFileSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {materialize} from './advisor/ocean-rules.mjs';

const catalog = new URL('../catalog/advisor/ocean-rules.json', import.meta.url);
const output = new URL('../web/rule-reviews.generated.json', import.meta.url);
const strings = new URL('../catalog/app/strings.json', import.meta.url);
const day = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

export function ruleReviews() {
  const db = JSON.parse(readFileSync(catalog)), copy = JSON.parse(readFileSync(strings)).strings;
  return db.rules.filter(r => Object.hasOwn(r, 'public_review')).map(r => {
    const {effective_from: from, effective_through: through, species, source_url: source} = materialize(db, r);
    const reason = r.public_review, related = r.related_calendar_species ?? [], url = new URL(source), linkLabel = {
      'www.govinfo.gov': 'rules.link.federalRegister', 'fgc.ca.gov': 'rules.link.stateCommission',
    }[url.hostname];
    if (r.review !== true || !day(from) || !day(through) || from > through || !r.areas.length || !r.areas.every(area => Object.hasOwn(db.areas, area)) ||
        !r.modes?.length || !r.modes.every(mode => ['boat', 'shore', 'pier', 'dive'].includes(mode)) || !species.length || !species.every(id => /^[a-z][a-z0-9-]*$/.test(id)) ||
        !Array.isArray(related) || !related.every(id => /^[a-z][a-z0-9-]*$/.test(id) && !species.includes(id)) ||
        typeof reason !== 'string' || !reason.startsWith('rules.reason.') || !copy[reason]?.en || !copy[reason]?.es ||
        url.protocol !== 'https:' || url.username || url.password || url.port || !linkLabel || !copy[linkLabel]?.en || !copy[linkLabel]?.es) {
      throw Error(`${r.id}: incomplete public rule review`);
    }
    return {id: r.id, areas: r.areas, modes: r.modes, species, from, through, reason, source, linkLabel, ...(related.length ? {
      related, localized: {en: {label: copy['rules.status.unknown'].en, reason: copy[reason].en, linkLabel: copy[linkLabel].en},
        es: {label: copy['rules.status.unknown'].es, reason: copy[reason].es, linkLabel: copy[linkLabel].es}},
    } : {})};
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  writeFileSync(output, JSON.stringify(ruleReviews()) + '\n');
}
