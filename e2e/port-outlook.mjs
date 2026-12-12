// A favorable page from the built Worker, independent of the local R2
// bucket (no forecast) and today's date. Run in a separate Node process so
// the test clock and feed fixtures cannot affect other browser tests.
import worker from '../dist/server/index.js';
import {advisorDatabase} from '../tests/_advisor_d1.mjs';
import {planningWeather} from '../tests/_port_weather.mjs';
import {feedBucket} from '../tests/fixtures/feed-bucket.mjs';

const {db, sql} = advisorDatabase();
try {
  const noon = Date.parse('2026-09-28T19:00:00Z');
  Date.now = () => noon + 17 * 60000;
  const {deps} = planningWeather(noon);
  globalThis.fetch = async url => Response.json(await deps.feeds(url));
  const response = await worker.fetch(new Request('https://skippercast.com/ports/morro-bay'), {
    PUBLIC_PAGES_ENABLED: 'true', DB: db, FEEDS: feedBucket(),
  });
  if (!response.ok) throw Error('Port fixture ' + response.status);
  process.stdout.write(await response.text());
} finally { sql.close(); }
