/**
 * Does a failed import put the previous address back?
 *
 * Run as a CHILD PROCESS by playlist-rollback.test.js, and that is the whole
 * reason this file exists separately. Answering the question needs the database
 * module replaced, and `mock.module` is registered process-wide rather than per
 * file -- doing it inline took twenty-two unrelated tests down with it, because
 * every other file that imports `@genre/db/queries` got this fake instead. A
 * child process is the isolation bun:test does not give.
 *
 * It prints one JSON object and exits. The assertions live in the test file.
 */

process.env.DATABASE_URL = 'postgres://localhost:5432/unused';
process.env.PLAYLIST_SECRET = 'test-secret-for-sealing-values';

const { mock } = await import('bun:test');

const ROOT = new URL('../../', import.meta.url).pathname;
const { open: openFor, seal: sealFor } = await import(`${ROOT}packages/auth/src/secretbox.js`);
const { unlockStore } = await import(`${ROOT}packages/auth/src/vault.js`);
// The reader's vault is unlocked for the length of the probe (packages/auth/src/vault.js).
unlockStore().unlock('u1', new Uint8Array(32).fill(7), 3600);
const open = (v) => openFor(v, 'u1');
const seal = (v) => sealFor(v, 'u1');

/** The one row this feature stores, held in memory. */
let row = null;

/*
 * The row has an id now, because a reader can hold several lists and every write
 * names the one it is about. `getPlaylistFor` is what importPlaylist asks when it
 * is EDITING a list, which is the case this probe is about: correcting the address
 * on a subscription that already exists.
 */
const ROW_ID = 1;

mock.module('@genre/db/queries', () => ({
  getPlaylist: async () => row,
  getPlaylistFor: async ({ playlistId }) => (playlistId === ROW_ID ? row : null),
  savePlaylist: async ({ userId, label, sourceUrl }) => {
    row = {
      ...(row ?? {}),
      id: ROW_ID,
      user_id: userId,
      label,
      source_url: sourceUrl,
      last_error: null,
    };
    return row;
  },
  markPlaylistError: async ({ error }) => {
    if (row) row.last_error = error;
  },
  markPlaylistFresh: async () => {},
  // Nothing in importPlaylist deletes on failure any more (#156) -- a failed add
  // is kept so it can be seen and retried. This stays a faithful stub in case
  // that changes: if a regression starts deleting again, the add assertions catch it.
  deletePlaylist: async () => {
    row = null;
  },
  // genrewatch re-parses when the stored rows predate a column a fresh parse
  // would fill; nothing here is old, so nothing is stale.
  playlistNeedsReparse: async () => false,
  EmptyPlaylistError: class EmptyPlaylistError extends Error {
    constructor() {
      super('no channels found in that file');
      this.name = 'EmptyPlaylistError';
    }
  },
  /*
   * Faithful to the real contract, not a no-op.
   *
   * It takes a producer rather than an array now, and "the file parsed to
   * nothing" is signalled by throwing from in here so the transaction rolls
   * back. A stub that swallowed both would report a login page as a successful
   * import -- which is exactly the case two of these assertions are about.
   */
  replacePlaylistChannels: async ({ fill }) => {
    let stored = 0;
    await fill(async (rows) => {
      stored += rows.length;
    });
    if (stored === 0) {
      const err = new Error('no channels found in that file');
      err.name = 'EmptyPlaylistError';
      throw err;
    }
    return stored;
  },
}));

const { importPlaylist } = await import(`${ROOT}packages/playlists/src/index.js`);

const GOOD = 'http://line.example.test/playlist/me/secret/m3u';
const BAD = 'http://line.example.test/playlist/typo/secret/m3u';
const M3U = '#EXTM3U\n#EXTINF:-1 group-title="Movies",Blade Runner 2049\nhttp://x.test/a/b/1\n';

/** Answers only for GOOD, so BAD is a 404 the way a typo really is. */
const serveOnly = (url) => {
  globalThis.fetch = async (asked) =>
    String(asked) === url
      ? new Response(M3U, { status: 200 })
      : new Response('no', { status: 404 });
};

const attempt = async (url, label = 'My line') => {
  try {
    await importPlaylist({ userId: 'u1', playlistId: ROW_ID, url, label });
    return null;
  } catch (err) {
    return err.message;
  }
};

// An ADD (no id), the way the add form posts it. A failing one must keep the row.
const attemptAdd = async (url, label = 'New line') => {
  try {
    await importPlaylist({ userId: 'u1', url, label });
    return null;
  } catch (err) {
    return err.message;
  }
};

const out = {};

// A good first import, which everything below is measured against.
serveOnly(GOOD);
await importPlaylist({ userId: 'u1', url: GOOD, label: 'My line' });
out.storedAfterGoodImport = open(row.source_url);
out.labelAfterGoodImport = row.label;

// A typo: fails, and must not take the working address with it.
out.typoMessage = await attempt(BAD);
out.storedAfterTypo = open(row.source_url);
out.labelAfterTypo = row.label;
out.errorRecorded = row.last_error;

// A line that has expired often serves an HTML login page with a 200.
row = { id: ROW_ID, user_id: 'u1', label: 'My line', source_url: seal(GOOD), last_error: null };
globalThis.fetch = async () => new Response('<html>login</html>', { status: 200 });
out.notAPlaylistMessage = await attempt(BAD);
out.storedAfterNotAPlaylist = open(row.source_url);

// A failing refresh re-submits the address already stored. Nothing changed, so
// there is nothing to restore -- and saying otherwise would tell somebody their
// address was put back when it never moved.
row = { id: ROW_ID, user_id: 'u1', label: 'My line', source_url: seal(GOOD), last_error: null };
globalThis.fetch = async () => new Response('down', { status: 500 });
out.sameUrlMessage = await attempt(GOOD);
out.storedAfterSameUrl = open(row.source_url);

// A brand-new add whose provider does not answer is KEPT, not deleted: the whole
// point of #156. "Adding a new one doesn't save" was this row vanishing.
row = null;
const NEW = 'http://new.example.test/playlist/me/secret/m3u';
globalThis.fetch = async () => new Response('nope', { status: 503 });
out.addFailureMessage = await attemptAdd(NEW, 'New line');
out.rowAfterFailedAdd = row ? open(row.source_url) : null;
out.errorAfterFailedAdd = row?.last_error ?? null;

// A line that is ALREADY failing (a dead provider) can be pointed at a new
// address even if the new one does not answer on the first try: there is no
// working credential to protect, so the new address stands.
const DEAD = 'http://dead.example.test/playlist/me/secret/m3u';
const REPLACEMENT = 'http://replacement.example.test/playlist/me/secret/m3u';
row = {
  id: ROW_ID,
  user_id: 'u1',
  label: 'Dead line',
  source_url: seal(DEAD),
  last_error: 'the provider answered 884',
};
globalThis.fetch = async () => new Response('nope', { status: 502 });
out.replaceDeadMessage = await attempt(REPLACEMENT, 'Dead line');
out.storedAfterReplaceDead = open(row.source_url);

console.log(JSON.stringify(out));
