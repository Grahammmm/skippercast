// AGE-3645 (duet #275): /llms.txt is served as text/plain and every page it links answers 200 on the built site.
import {expect, test} from '@playwright/test';

const ORIGIN = 'https://skippercast.com';

test('llms.txt is text/plain and lists only pages that answer 200', async ({request}) => {
  const res = await request.get('/llms.txt');
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toMatch(/^text\/plain\b/);
  const links = [...(await res.text()).matchAll(/\]\(([^)\s]+)\)/g)].map(m => m[1]);
  expect(links.length).toBeGreaterThan(0);
  for (const url of links) {
    expect(url.startsWith(`${ORIGIN}/`), url).toBe(true);
    const page = await request.get(url.slice(ORIGIN.length), {maxRedirects: 0});
    expect(page.status(), url).toBe(200);
  }
});
