// The staging Worker's entry (docs/staging.md): the built production Worker behind the staging wrapper.
import production from '../../dist/server/candidate.mjs';
import {stagingWorker} from '../../server/staging.ts';

export default stagingWorker(production);
