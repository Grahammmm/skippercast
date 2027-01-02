// The staging Worker's entry (docs/staging.md): the built production Worker behind the staging wrapper.
import production, {boxReceipts, listForJobs, registry} from '../../dist/server/candidate.mjs';
import {stagingWorker} from '../../server/staging.ts';

const {outside, ...worker} = stagingWorker(production, undefined, {boxReceipts, listForJobs, registry}), real = globalThis.fetch;
// Before any run: whatever the app asks of the outside goes through server/staging-outside.ts.
globalThis.fetch = outside((input, init) => real(input, init));
export default worker;
