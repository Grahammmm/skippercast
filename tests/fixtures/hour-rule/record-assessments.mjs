// Writes assessments.json: what assessTrip and alertMessage return for each made-up trip, without the hour-by-hour call and the entrance.
// First run on the code as it was before the call existed. Run it again only when an older field or a text is meant to change:
//   node tests/fixtures/hour-rule/record-assessments.mjs
import {writeFileSync} from 'node:fs';
import * as policy from '../../../server/alert-policy.ts';
import {CASES, assess, region} from './trips.mjs';

const rows = Object.entries(CASES).map(([name, input]) => {
  const {call, entrance, ...old} = assess(policy, input);
  return [name, {assessment: JSON.stringify(old), message: policy.alertMessage(input[0], region, old, 'initial')}];
});
writeFileSync(new URL('assessments.json', import.meta.url), JSON.stringify(Object.fromEntries(rows), null, 1) + '\n');
