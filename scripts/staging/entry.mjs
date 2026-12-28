// The staging Worker's entry (docs/staging.md): the built production Worker behind the staging wrapper.
import production from '../../dist/server/candidate.mjs';
import {stagingWorker} from '../../server/staging.ts';

const {outside, ...worker} = stagingWorker(production), real = globalThis.fetch;
// Before any run: whatever the app asks of the outside goes through server/staging-outside.ts.
globalThis.fetch = outside((input, init) => real(input, init));
export default worker;
