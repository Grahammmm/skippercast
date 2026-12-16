import legacy from './index.js';
export * from './index.js';
import edition from './edition.mjs';
import {frontDoor} from './worker/front-door.mjs';
export default frontDoor(legacy,edition,'candidate');
