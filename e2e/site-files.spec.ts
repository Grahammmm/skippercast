// AGE-3645: root files that outside services fetch, on the built site under Wrangler's
// real asset routing (tests/test_sca_095.mjs covers the packaged bytes and the Worker's route).
import {readFileSync} from 'node:fs';
import {expect, test} from '@playwright/test';

// A retained trace would hold the response body.
test.use({trace: 'off'});

test('the Bing verification file is served as XML at the exact root URL', async ({request}) => {
  const response = await request.get('/BingSiteAuth.xml', {maxRedirects: 0});
  expect(response.status()).toBe(200);
  expect(response.headers()['content-type']).toMatch(/^(?:application|text)\/xml\b/);
  // A boolean, so a failure never prints the verification value.
  expect((await response.body()).equals(readFileSync('dist/BingSiteAuth.xml'))).toBe(true);
});
