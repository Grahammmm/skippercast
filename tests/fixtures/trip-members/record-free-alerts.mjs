// Writes free-alerts.json. Only when the free alerts are meant to change: see free-story.mjs.
import {writeFileSync} from 'node:fs';
import test from 'node:test';
import {freeStory} from './free-story.mjs';

test('record the free alerts', async t => { const {got} = await freeStory(t); writeFileSync(new URL('free-alerts.json', import.meta.url), JSON.stringify(got, null, 1) + '\n'); });
