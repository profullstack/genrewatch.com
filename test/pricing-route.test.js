import { beforeAll, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';

/**
 * /pricing is the address people and agents try first when they want to know
 * what something costs. Here the answer lives on /premium, so /pricing has to
 * lead there instead of answering 404 -- signed out, because nobody has an
 * account yet when they ask what it costs.
 */
let app;
beforeAll(async () => {
  const env = { DATABASE_URL: 'postgres://localhost/genrewatch_unused' };
  const saved = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] ||= v;
  }
  try {
    ({ app } = await import('../apps/web/src/app.js'));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

// No cookie on any of these: the caller is signed out.
const get = (path) => app.request(path, { headers: { 'x-real-ip': '198.51.100.47' } });

test('signed out, /pricing redirects to the Premium page', async () => {
  const res = await get('/pricing');
  expect(res.status).toBe(302);
  expect(res.headers.get('location')).toBe('/premium');
});

test('and so does the spelling with a trailing slash', async () => {
  const res = await get('/pricing/');
  expect(res.status).toBe(302);
  expect(res.headers.get('location')).toBe('/premium');
});

test('the page it points at is a route this app serves', async () => {
  // A redirect to a path nobody registered is a slower 404.
  const src = await readFile(new URL('../apps/web/src/app.js', import.meta.url).pathname, 'utf8');
  expect(src).toContain("app.get('/premium'");
});
