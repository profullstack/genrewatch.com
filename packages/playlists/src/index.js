import { createHash } from 'node:crypto';
import { liveChannels, loginFromM3uUrl } from '@profullstack/stream-providers/xtream';
import { canSealFor, ensurePlaylistKey, open, openOrLocked, seal } from '@genre/auth';
import { matchTerms, normaliseTitle, parseM3uStream, rankChannelsForTitle } from '@genre/catalog';
import { config } from '@genre/config';
import * as q from '@genre/db/queries';
import { readSpill, spillToDisk } from './spill.js';

export { maskPlaylistUrl } from './mask.js';
export { firstLiveChannel, isDeadStatus, probeStream, verdictToStore } from './probe.js';
export { claimStreamSlot, openStream, streamSlotsOpen } from './proxy.js';
export { playlistSource } from './source.js';

/**
 * Importing and reading a reader's own channel list.
 *
 * The whole feature is one person's subscription, used by that person. Nothing
 * here takes an id without a user id beside it, nothing is cached across accounts,
 * and the credentials only ever travel back to the account that supplied them.
 */

/**
 * Fetch the list and store it.
 *
 * The fetch happens once at import rather than per page view: a provider list is
 * most of a megabyte, and re-pulling it on every fixture would hammer the reader's
 * own line -- which is the thing that gets a subscription cut off.
 *
 * Errors are recorded against the row rather than thrown at the reader as a stack
 * trace, because every one of them is something they can act on: a typo in the URL,
 * an expired line, a provider that is down.
 */
/**
 * Turn a raw fetch/DNS error into a line a reader can act on.
 *
 * A provider that is simply gone shows up as `getaddrinfo ENOTFOUND host` -- which
 * is what every one of the dead IPTV hosts in production reads as -- and that is
 * noise to a reader. A non-OK HTTP status is left as-is ("the provider answered
 * 884"): it is already short, and the number is the one fact worth keeping when a
 * panel answers with something non-standard.
 */
function humaniseFetchError(err) {
  const m = String(err?.message ?? err);
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(m)) {
    return "we could not find that address — the provider's domain is not responding";
  }
  if (/ECONNREFUSED/i.test(m)) return 'the provider refused the connection';
  if (/ECONNRESET|EPIPE|socket hang up|other side closed/i.test(m)) {
    return 'the connection to the provider dropped';
  }
  if (/certificate|self-signed|TLS|SSL|unable to verify/i.test(m)) {
    return "the provider's security certificate could not be verified";
  }
  return m;
}

/**
 * A status that means "your IP is not welcome" rather than "this list is wrong".
 *
 * Many IPTV panels refuse a datacenter IP outright: 403/429/451 are the standard
 * forbiddings, and some answer with a vendor-custom code above the real HTTP range
 * -- the one that prompted this is `884` from an nginx panel (`4kmedia.us`), which
 * the same line serves fine to a home connection. Those are worth retrying through
 * the fleet's residential egress. A plain 404 or 401 is the provider answering
 * honestly (wrong address, bad credential) and must NOT trigger a retry, so a typo
 * never drags a whole catalogue over a home uplink.
 */
export const looksIpBlocked = (status) =>
  status === 403 || status === 429 || status === 451 || status > 599;

/**
 * Build an M3U from the Xtream API when the panel forbids the raw get.php.
 *
 * A growing number of panels answer get.php with a forbidding or vendor-custom
 * code (4kmedia's is `884`) while still serving `player_api.php` -- the same
 * channels behind a different door, to push their own app. We walk the API
 * (live categories + streams) and hand the existing M3U parser the list it would
 * have downloaded. The per-channel play URL is the standard `…/live/u/p/<id>.ts`,
 * which the reader's player and our proxy already understand.
 *
 * Returned as a stream so it flows through spillToDisk like any other body. The
 * API's own calls are direct-first, proxy-on-block, same as the get.php fetch.
 */
async function xtreamBodyStream(login) {
  const headers = { 'user-agent': 'curl/8.5.0 (+https://genrewatch.com)' };
  const fetchImpl = async (u) => {
    let r = await fetch(u, { headers, signal: AbortSignal.timeout(60_000) });
    if (!r.ok && looksIpBlocked(r.status) && config.playlists.proxyUrl) {
      r = await fetch(u, {
        headers,
        signal: AbortSignal.timeout(60_000),
        proxy: config.playlists.proxyUrl,
      });
    }
    return r;
  };
  const channels = await liveChannels(login, { fetchImpl });
  if (!channels.length) throw new Error('that line has no live channels');
  const esc = (v) => String(v ?? '').replace(/"/g, '');
  let m3u = '#EXTM3U\n';
  for (const c of channels) {
    const attrs = [
      c.tvgId ? `tvg-id="${esc(c.tvgId)}"` : '',
      c.chno != null ? `tvg-chno="${c.chno}"` : '',
      c.logo ? `tvg-logo="${esc(c.logo)}"` : '',
      `group-title="${esc(c.group)}"`,
    ]
      .filter(Boolean)
      .join(' ');
    m3u += `#EXTINF:-1 ${attrs},${c.name}\n${c.url}\n`;
  }
  return new Response(m3u).body;
}

export async function importPlaylist({ userId, playlistId = null, url, label, knownHash = null }) {
  if (!config.playlists.enabled) throw new Error('playlists are not configured');

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('That does not look like a URL.');
  }
  if (!/^https?:$/.test(parsed.protocol)) {
    throw new Error('The list must be an http:// or https:// address.');
  }

  /*
   * What was stored before this attempt, so a failed one can be undone.
   *
   * The address is written before the fetch, because an error has to be recorded
   * against a row and a first-time add has no row until this runs. The cost was
   * that a typo replaced a working address with a broken one and there was no way
   * to read the old value back -- the credential was sealed, so "paste it again"
   * meant "keep a copy of it somewhere else", which is exactly what sealing it was
   * supposed to make unnecessary.
   */
  /*
   * Which row this import is about, and what it held before.
   *
   * `previous` used to be "the reader's list", because there could only be one.
   * Now it is the list being imported INTO, and only when the caller named one --
   * an add with no id is a brand new provider, which has no previous address to
   * roll back to and must not be compared against somebody's other subscription.
   */
  const previous = playlistId ? await q.getPlaylistFor({ userId, playlistId }) : null;

  const saved = await q.savePlaylist({
    userId,
    playlistId,
    label: label || parsed.hostname,
    sourceUrl: seal(url, userId),
  });
  // Every write below is against THIS row. Without it an import into a reader's
  // second provider would wipe the channels of their first: the channel and status
  // writers fall back to "their first list" when given no id.
  const targetId = saved?.id ?? playlistId ?? null;

  /**
   * Put back the address that was working, and say which one failed.
   *
   * Only when the address actually changed. A refresh, or a save of the same URL,
   * re-submits what is already stored, and rolling that back to itself would be a
   * write for nothing -- and would clear an error the reader is meant to see.
   */
  const restorePrevious = async () => {
    /*
     * An ADD that failed is KEPT, not deleted.
     *
     * Deleting it was meant to spare the reader a broken row they would have to
     * remove by hand -- but it made a far worse bug: a provider that does not
     * answer on the first try (a line that is briefly down, or one typed while the
     * host is flapping) meant the add silently did nothing at all. Reported as
     * "adding a new one doesn't save", which is exactly right. A new add has no
     * earlier working address to protect, so the row stays with its error on it,
     * the settings page shows it, and the poller retries it on a backoff.
     */
    if (!previous) return 'kept';
    // Compared unsealed: seal() carries a random nonce, so two ciphertexts of the
    // same URL never match and a ciphertext comparison would always roll back.
    const before = open(previous.source_url, userId);
    // A refresh, or a re-save of the same address, has nothing to roll back to --
    // and claiming "your previous address is still saved" when it never moved
    // would be a lie. It stays a plain failure.
    if (!before || before === url) return 'same';
    /*
     * The previous line was ALREADY failing, so there is no working credential to
     * put back. Let the reader's new address stand even if it did not answer yet:
     * snapping back to a dead provider they are trying to replace is the other
     * half of "I can't change my list". (The dead IPTV host that prompted this had
     * 1.4M channels stored but its domain no longer resolves at all.)
     */
    if (previous.last_error) return 'kept';
    // A line that WAS working, edited to an address that does not answer: put the
    // working one back untouched, so a typo never costs the reader a sealed
    // credential they cannot read back.
    await q.savePlaylist({
      userId,
      playlistId: targetId,
      label: previous.label,
      sourceUrl: previous.source_url,
    });
    return 'restored';
  };

  /*
   * Downloaded to a file, hashed on the way past, and not parsed yet.
   *
   * This has been through three shapes and the reason is always memory. It was
   * `await res.text()` plus a hash of that string plus a split into an array of
   * every line: three copies of the file, most of a gigabyte on a 300,000-entry
   * catalogue, and doing it beside the HTTP server starved it -- the accept queue
   * filled, the edge reported "connection dial timeout", and the site 502'd every
   * five minutes for as long as it was left alone.
   *
   * Then it streamed, holding no file but every entry, which is what the size
   * ceiling was really protecting: 583MB of provider catalogue is roughly 2.6
   * million entries and that array alone does not fit. Raising the ceiling would
   * have turned a refusal into an out-of-memory kill.
   *
   * So the body goes to disk. Nothing whole is resident at any point, the ceiling
   * is gone, and the unchanged poll below -- the common case, because most polls
   * see a byte-identical file -- now costs a hash rather than a full parse of
   * several million entries that are then thrown away.
   *
   * `spilled` must be discarded on every path out of here, including the throws.
   */
  const hash = createHash('sha256');
  let bytes = 0;
  /** The file the body landed in. Not `parsed` -- that name is the URL, above. */
  let spilled = null;
  try {
    const headers = { 'user-agent': 'curl/8.5.0 (+https://genrewatch.com)' };
    const pull = (proxy) =>
      fetch(url, { signal: AbortSignal.timeout(60_000), headers, ...(proxy ? { proxy } : {}) });

    // Direct first: the common case, and it keeps other people's catalogues off
    // our home uplink. Only when a provider blocks our datacenter IP (see
    // looksIpBlocked -- 403/429/451 or a vendor-custom code like 884) do we retry
    // once through the residential egress, which the line accepts because it is a
    // home IP. A 404/401 is left to stand as the honest answer it is.
    let res = await pull(null);
    if (!res.ok && looksIpBlocked(res.status) && config.playlists.proxyUrl) {
      res.body?.cancel().catch(() => {});
      res = await pull(config.playlists.proxyUrl);
    }

    const cap = config.playlists.maxBytes;

    // What spillToDisk reads: normally the provider's body, but when the panel
    // forbids the raw M3U (a block-like status on an Xtream get.php line) we build
    // the same list from its player_api instead -- the channels behind a different
    // door. Anything that is not an Xtream line keeps the honest status.
    let body;
    const apiLogin = !res.ok && looksIpBlocked(res.status) ? loginFromM3uUrl(url) : null;
    if (apiLogin) {
      res.body?.cancel().catch(() => {});
      body = await xtreamBodyStream(apiLogin);
    } else {
      if (!res.ok) throw new Error(`the provider answered ${res.status}`);
      // Only when an operator has actually set a ceiling. Checked before reading so
      // that a wrong URL pointing at something huge costs one header round trip.
      const len = Number(res.headers.get('content-length') ?? 0);
      if (cap > 0 && len > cap) {
        throw new Error(`that list is ${Math.round(len / 1e6)}MB, which is larger than we store`);
      }
      if (!res.body) throw new Error('the provider sent no body');
      body = res.body;
    }

    spilled = await spillToDisk(body, {
      onChunk: (chunk) => {
        bytes += chunk.byteLength ?? chunk.length;
        // Throwing here abandons the download and removes the file. A provider
        // that lies in its content-length, or sends none at all, is stopped
        // mid-flight rather than after we have already taken the whole thing.
        if (cap > 0 && bytes > cap) {
          throw new Error('that list is larger than we store');
        }
        hash.update(chunk);
      },
    });
  } catch (err) {
    const message =
      err.name === 'TimeoutError' ? 'the provider did not respond' : humaniseFetchError(err);
    const outcome = await restorePrevious();
    await q.markPlaylistError({ userId, playlistId: targetId, error: message });
    if (outcome === 'restored') {
      throw new Error(
        `Could not read that list: ${message}. Your previous address is still saved.`,
      );
    }
    if (outcome === 'kept') {
      // Saved -- the fetch is what failed. Say so, or it reads as "nothing happened".
      throw new Error(
        `Saved your address, but we could not read the list yet: ${message}. We will keep checking — edit or remove it below.`,
      );
    }
    throw new Error(`Could not read that list: ${message}`);
  }

  // The hash of the body, accumulated above as it arrived. The provider offers no
  // conditional request -- no ETag, no Last-Modified, and If-Modified-Since is
  // answered with a full 200 -- so the download cannot be avoided, but the rewrite
  // behind it can. Most polls see a byte-identical file: a provider rewrites the
  // handful of slots that changed and leaves the other several thousand sitting
  // still.
  const contentHash = hash.digest('hex');

  try {
    /*
     * ...unless the rows we already hold predate a column a fresh parse would fill.
     *
     * Skipping on an unchanged hash freezes the SCHEMA those rows were imported
     * under, not just their content. `kind` arrived in 0013 and, for anybody whose
     * provider had not touched their playlist since, never got written -- so their
     * films kept falling back to the sealed-url guess and landing in the generic
     * tier rather than "Available on demand", which is the exact bug 0013 fixed,
     * surviving in the data. One cheap exists() per poll buys the self-heal.
     */
    // Asked about THIS list. Scoped by id because the question is about the rows
    // this import is going to rewrite: a reader whose second provider predates
    // `kind` would otherwise force a full reparse of their first one too, and on a
    // 300,000-entry catalogue that is a minutes-long rewrite bought for nothing.
    const stale = await q.playlistNeedsReparse(userId, { playlistId: targetId });
    if (knownHash && knownHash === contentHash && !stale) {
      await q.markPlaylistFresh({
        userId,
        playlistId: targetId,
        contentHash,
        nextAt: nextRefreshAt(bytes),
      });
      return { channels: null, unchanged: true, playlistId: targetId };
    }

    /*
     * Parsed out of the file and into Postgres in one pass, a batch at a time.
     *
     * `onEntries` hands over what each chunk produced and the parser forgets it;
     * `append` is awaited, so the parse runs at the speed of the inserts and the
     * memory this costs is one batch rather than one catalogue. That is the whole
     * reason a 583MB list is now storable: nothing here scales with its size.
     *
     * It all happens inside one transaction that begins by deleting the old rows,
     * so a failure halfway through -- a torn file, a provider that answered with a
     * login page -- leaves the reader with the channels they already had rather
     * than a partial import.
     */
    let truncated = false;
    let stored = 0;
    try {
      stored = await q.replacePlaylistChannels({
        userId,
        playlistId: targetId,
        fill: async (append) => {
          const list = await parseM3uStream(readSpill(spilled.path), {
            max: config.playlists.maxChannels,
            onEntries: (entries) => append(entries.map((c) => toChannelRow(c, userId))),
          });
          // Only reachable when an operator has set PLAYLIST_MAX_CHANNELS: the
          // parser says so directly, where a length comparison could only infer it.
          truncated = list.truncated;
        },
      });
    } catch (err) {
      /*
       * By name rather than `instanceof`.
       *
       * The class travels through a transaction callback and, in tests, through
       * a mocked module -- two module instances mean two distinct classes and an
       * `instanceof` that is false for the very error it was written to catch.
       * A wrong answer there reports "no channels found" as an unhandled fault.
       */
      if (err?.name !== 'EmptyPlaylistError') throw err;
      // Reached something, but not a playlist. Same rollback as a failed fetch: a
      // URL that answers with a login page is a typo like any other. The delete
      // that opened the transaction went back with it, so the old rows stand.
      const outcome = await restorePrevious();
      await q.markPlaylistError({
        userId,
        playlistId: targetId,
        error: 'no channels found in that file',
      });
      if (outcome === 'restored') {
        throw new Error(
          'No channels found in that file — is it an M3U playlist? Your previous address is still saved.',
        );
      }
      if (outcome === 'kept') {
        throw new Error(
          'Saved your address, but that file had no channels — is it an M3U playlist? We will keep checking; edit or remove it below.',
        );
      }
      throw new Error('No channels found in that file — is it an M3U playlist?');
    }

    await q.markPlaylistFresh({
      userId,
      playlistId: targetId,
      contentHash,
      nextAt: nextRefreshAt(bytes),
    });
    return {
      channels: stored,
      truncated,
      unchanged: false,
      // Which row this landed in. A caller adding one list among several has to be
      // able to act on the row it just created -- marking it managed, say -- rather
      // than looking it up again and guessing which of them was the new one.
      playlistId: targetId,
    };
  } finally {
    // Every path out of here, including the throws above: a temp file nobody
    // deletes is a disk that fills up one import at a time.
    await spilled.discard();
  }
}

/**
 * One parsed entry, as it is stored.
 *
 * At module scope because it runs a few million times on a full catalogue and
 * there is no reason to rebuild the closure for every batch.
 */
function toChannelRow(c, ownerId) {
  return {
    title: c.title,
    // The provider's own group-title, verbatim. This is what makes a reader's own
    // list browsable by genre without any of it leaving their account.
    group: c.group,
    // Sealed individually: each one is the same credential with a channel id on
    // the end, so a leak of any single row is a leak of the line.
    streamUrl: seal(c.url, ownerId),
    normTitle: normaliseTitle(c.title),
    /*
     * Worked out once, here, and stored.
     *
     * It cannot be recomputed at match time: the URL it is read from is sealed at
     * rest, so entryKind would be inspecting an encrypted blob. It did exactly
     * that until 0013, found no "/movie/" in a base64 string, and answered 'live'
     * for every entry on every list -- which is why "Available on demand" never
     * appeared for anyone.
     */
    kind: c.kind ?? null,
  };
}

/**
 * When this list may next be polled.
 *
 * Jittered by up to a quarter of the interval so that a hundred accounts added on
 * the same afternoon do not all fetch on the same tick forever after -- which is
 * the shape of traffic a provider notices.
 */
/**
 * When to poll this list again, scaled by how big it is.
 *
 * The provider supports no conditional request, so every poll downloads the whole
 * file whether or not a byte changed. Five minutes is right for a channel lineup
 * and ruinous for a full VOD catalogue: a 38MB list on a five-minute cycle pulls
 * 11GB a day off the reader's own subscription from a datacenter IP, which is how
 * a line gets flagged.
 *
 * So the interval is the configured minimum or size/rate, whichever is longer. An
 * ordinary list is unaffected; a large one is polled proportionally less often.
 * The jitter stops every list on a deploy waking up in the same second.
 */
function nextRefreshAt(bytes = 0) {
  const floorMs = config.playlists.refreshMinutes * 60_000;
  const scaledMs = (bytes / config.playlists.refreshBytesPerMinute) * 60_000;
  const base = Math.max(floorMs, scaledMs);
  return new Date(Date.now() + base + Math.floor(Math.random() * base * 0.25));
}

/** Re-read the stored URL. Same import path, so the same limits apply. */
export async function refreshPlaylist(userId, { playlistId = null, knownHash = null } = {}) {
  const row = playlistId
    ? await q.getPlaylistFor({ userId, playlistId })
    : await q.getPlaylist(userId);
  if (!row) throw new Error('You have not added a list.');
  const url = open(row.source_url, userId);
  if (!url) throw new Error('That stored list could not be read. Please add it again.');
  /*
   * The id goes through, and it is load-bearing rather than tidy.
   *
   * importPlaylist adds a list when it is given no id. A refresh that omitted it
   * would therefore INSERT a fresh row every time it ran -- so the five-minute
   * poller would have quietly manufactured a duplicate list per cycle, each one
   * re-fetching the same provider, until the account hit the cap.
   */
  return importPlaylist({ userId, playlistId: row.id, url, label: row.label, knownHash });
}

/**
 * Poll every list that is due, one at a time.
 *
 * Sequential rather than fanned out on purpose: these are other people's
 * subscriptions, and several ~800KB pulls at once from one datacenter IP is the
 * traffic pattern that gets a line cut off.
 */
export async function refreshDuePlaylists({ log = console.log, limit = 25 } = {}) {
  const due = await q.playlistsDueForRefresh({ limit });
  if (due.length === 0) {
    /*
     * Say so out loud, rather than returning in silence.
     *
     * A tick that logs nothing when there is nothing due makes an idle poller
     * indistinguishable from one that was never registered -- and that is exactly
     * the question asked of it. "Is the refresh actually running?" cannot be
     * answered from the logs when the healthy state and the broken state both
     * print nothing. The next due time comes with it, so one line answers both
     * "is it alive" and "why has it not fetched".
     */
    const [next] = await q.nextPlaylistRefreshAt();
    log(
      `[playlists] nothing due${next?.next_at ? `, next at ${new Date(next.next_at).toISOString()}` : ' (no lists stored)'}`,
    );
    return { checked: 0, changed: 0, failed: 0 };
  }

  let changed = 0;
  let failed = 0;
  let locked = 0;
  for (const row of due) {
    // The address is sealed with the reader's own vault. A locked reader's list
    // waits for them to unlock; it is not an error and is not backed off.
    if (!(await ensurePlaylistKey(row.user_id))) {
      locked++;
      await q.postponePlaylistRefresh({ userId: row.user_id, playlistId: row.id }).catch(() => {});
      continue;
    }
    try {
      // By id: a reader can have several lists due at once, and refreshing "their
      // list" would poll the first one repeatedly and never touch the others.
      const r = await refreshPlaylist(row.user_id, {
        playlistId: row.id ?? null,
        knownHash: row.content_hash,
      });
      if (!r.unchanged) changed++;
    } catch {
      // markPlaylistError has already recorded it and set the back-off; a provider
      // being down must not stop the other lists being polled.
      failed++;
    }
  }

  log(`[playlists] ${due.length} due, ${changed} changed, ${failed} failed, ${locked} locked`);
  return { checked: due.length, changed, failed, locked };
}

/**
 * Which of this reader's channels is carrying this event.
 *
 * Matched on the SUBJECT's name -- the show, the film -- and never on the event
 * title, which carries season and episode numbering that no provider uses in a
 * channel name. The sports version could require both team names and let the
 * separator between them be anything; with one name there is no such trick, so
 * the match is on a whole run of words rather than a substring. Returns unsealed
 * URLs, so the caller must already have established that the requester owns them.
 */
/**
 * How long a "yes, this is there" verdict is worth trusting.
 *
 * Ten minutes, which is short on purpose. A provider slot that answers at eight
 * o'clock can be an error page by nine -- that is the normal behaviour of these
 * lines, not an edge case -- so a stale yes is exactly the thing being fixed.
 * Long enough that opening the same page twice does not probe twice.
 */
const VERDICT_TTL_MS = 10 * 60 * 1000;

const freshEnough = (at) => Boolean(at) && Date.now() - new Date(at).getTime() < VERDICT_TTL_MS;

export async function ownChannelsFor({ userId, title, genreName = null, categoryName = null }) {
  const none = {
    hasList: false,
    channelCount: 0,
    onDemand: [],
    matches: [],
    genre: [],
    unavailable: [],
  };
  if (!config.playlists.enabled || !userId) return none;

  /*
   * Narrowed in the database, ranked in JavaScript.
   *
   * This used to load the whole list. That was free at seven thousand entries and
   * is not at three hundred thousand -- a provider that exposes its VOD catalogue
   * ships one -- so rows that could not possibly match are dropped by an index
   * before they are ever sent. The ranker below is unchanged and still decides
   * everything; this only decides what it is shown.
   *
   * The count is fetched separately because it is still owed to the page even when
   * nothing matched: "none of your 7,059 entries look like they carry this" is an
   * answer, and it used to come free from having loaded them all.
   */
  const [channelCount, rows] = await Promise.all([
    q.playlistChannelCount(userId),
    q.playlistCandidates(userId, { terms: matchTerms({ title, genreName, categoryName }) }),
  ]);
  if (channelCount === 0) return none;
  /*
   * Locked vault: the entries are there but sealed with the reader's key, which
   * this process does not hold. The page says so and offers the unlock, rather
   * than the whole page failing.
   */
  if (!canSealFor(userId)) {
    return {
      hasList: true,
      channelCount,
      locked: true,
      onDemand: [],
      matches: [],
      genre: [],
      unavailable: [],
    };
  }
  if (rows.length === 0) {
    return { hasList: true, channelCount, onDemand: [], matches: [], genre: [], unavailable: [] };
  }

  const ranked = rankChannelsForTitle(
    rows.map((r) => ({
      // The row id travels with the channel so a probe verdict can be written back
      // against the right one. It is an internal id and never reaches a page.
      id: r.id,
      title: r.title,
      url: r.stream_url,
      /*
       * The stored kind and group, rather than letting the ranker work them out.
       *
       * It cannot: `url` here is the SEALED value, and entryKind reads a URL path.
       * Handing it an encrypted blob is what made every entry look like a live
       * channel and left the on-demand tier permanently empty. Both are columns
       * now (0013), so this is a read rather than a guess.
       */
      kind: r.kind ?? null,
      group: r.group_title ?? null,
    })),
    { title, genreName, categoryName },
  );

  // What we last learned about each slot, so the page does not re-probe something
  // confirmed a moment ago. The ranker only preserves the fields it is handed, so
  // liveness is looked up against the rows rather than carried through it.
  const byId = new Map(rows.map((r) => [r.id, r]));
  /*
   * A recent "dead" verdict. The probe asked the provider and it refused.
   *
   * These used to be filtered out in SQL, which made a consistently-failing
   * title flicker on a thirty-minute cycle -- present, probed, 404, gone for half
   * an hour, back again. Now they are separated out and reported, so the page can
   * say the list HAS this and the provider will not serve it.
   */
  const failing = (m) => {
    const row = byId.get(m.id);
    return row?.is_live === false && freshEnough(row?.checked_at);
  };

  const shape = (m) => ({
    id: m.id,
    title: m.title,
    // The provider's own shelf for this entry, so a row can say what it is.
    group: byId.get(m.id)?.group_title ?? null,
    kind: byId.get(m.id)?.kind ?? null,
    // WHICH of the reader's lines this is on. The matches from every provider are
    // ranked together into one list, so without this a reader with two
    // subscriptions cannot tell which one a row will play from -- and cannot tell
    // why one row works while the one under it says the line is busy, since each
    // provider has its own connection allowance.
    playlistId: byId.get(m.id)?.playlist_id ?? null,
    providerLabel: byId.get(m.id)?.playlist_label ?? null,
    providerManaged: byId.get(m.id)?.playlist_managed === true,
    // openOrLocked: a channel still on the old key mid-migration is skipped, not fatal.
    url: openOrLocked(m.url, userId).value,
    verified: byId.get(m.id)?.is_live === true && freshEnough(byId.get(m.id)?.checked_at),
  });

  const unseal = (list) =>
    list
      .filter((m) => !failing(m))
      .map(shape)
      .filter((m) => m.url)
      .slice(0, 10);

  // Matched, and currently refused by the provider. Never offered as playable --
  // the URL is dropped rather than unsealed, because there is nothing to play.
  const unavailable = [...ranked.onDemand, ...ranked.certain, ...ranked.likely]
    .filter(failing)
    .map((m) => ({ id: m.id, title: m.title, kind: byId.get(m.id)?.kind ?? null }))
    .slice(0, 5);

  /*
   * The count comes back even when nothing matched, and that is the point.
   *
   * Showing nothing at all is indistinguishable from the feature being broken --
   * which is exactly how it read when a list was added and nothing ever lit up.
   * "None of your 7,059 channels look like they have this" is an answer; silence
   * is not.
   */
  return {
    hasList: true,
    channelCount,
    // A file the reader already has access to, whenever they want it -- a
    // different and better answer than a channel that might be showing it.
    onDemand: unseal(ranked.onDemand),
    matches: unseal([...ranked.certain, ...ranked.likely]),
    // Channels for the GENRE rather than this event -- a 24/7 "Horror HD" carries
    // whatever horror is on. Shown separately so the page never claims more than
    // it knows.
    genre: unseal(ranked.genre),
    // On the list, and refused by the provider when we last asked. Reported
    // rather than hidden: "you have this and your line will not serve it" is an
    // answer, and silence was being read as the matcher being broken.
    unavailable,
  };
}

/**
 * The same question, asked from an event page.
 *
 * Matched on the SUBJECT's name, never the event title -- that carries season and
 * episode numbering no provider writes into a channel name.
 */
export async function ownChannelsForEvent({ userId, event }) {
  return ownChannelsFor({
    userId,
    title: event.subject_name,
    // Carried so a 24/7 genre channel has something to match on when nothing
    // matches the thing itself.
    genreName: event.genre_name,
    categoryName: event.category,
  });
}

/**
 * And from a subject page, which is where it was missing.
 *
 * A search result links to a SUBJECT, and until now that page never asked this
 * question at all -- it listed upcoming events and nothing else. For a film from
 * 2022 there are no upcoming events, so the page a reader reached by searching for
 * something they wanted to watch was a title, a poster and "Nothing scheduled."
 * Their own list was never consulted, which reads exactly like a provider that
 * does not carry it.
 */
export async function ownChannelsForSubject({ userId, subject, genreName = null }) {
  return ownChannelsFor({
    userId,
    title: subject.display_name ?? subject.name,
    genreName,
    categoryName: subject.category,
  });
}

/**
 * Which of the SHARED lists is carrying this event.
 *
 * The same matching as ownChannelsForEvent, over other people's rows, and it
 * exists only because the owner of a line asked for one. Everything about this
 * table was built to make it impossible -- see migration 0011 for what the owner
 * is actually agreeing to -- so the differences from the private path are all
 * deliberate:
 *
 *   - The stream URL is NOT unsealed here. A shared entry is playable through the
 *     proxy and nowhere else, because every other route hands the reader the URL
 *     itself, and that URL carries the owner's provider username and password. A
 *     shared list that also handed out credentials would last exactly as long as
 *     it took one person to paste one.
 *   - Each row carries its owner, because the connection ceiling belongs to the
 *     owner's line rather than to whoever is watching.
 *   - Rows are keyed by channel id, so the routes can look one up without a
 *     viewer to scope by.
 *
 * @param {{viewerId: string|null, event: object}} args
 */
export async function sharedChannelsFor({
  viewerId,
  title,
  genreName = null,
  categoryName = null,
}) {
  const none = { channels: [], owners: 0, channelCount: 0 };
  if (!config.playlists.enabled || !viewerId) return none;

  /*
   * Narrowed across the WHOLE shared set, the same way the reader's own page is.
   *
   * This used to take the first 20,000 rows by position and rank those, while
   * ownChannelsFor narrowed by term over everything. On a 300,000-entry VOD
   * catalogue the row carrying a given film sits well past that ceiling, so the
   * owner saw it and everyone they had shared with saw nothing -- which reads as
   * sharing being broken rather than as a limit. The count comes back separately
   * so an empty result can say which kind of empty it is.
   */
  const [channelCount, rows] = await Promise.all([
    q.sharedChannelCount({ viewerId }),
    q.sharedPlaylistCandidates({
      viewerId,
      terms: matchTerms({ title, genreName, categoryName }),
    }),
  ]);
  if (channelCount === 0) return none;
  if (rows.length === 0) return { channels: [], owners: 0, channelCount };

  const ranked = rankChannelsForTitle(
    rows.map((r) => ({
      id: r.id,
      title: r.title,
      url: r.stream_url,
      // Read, not guessed -- `url` is sealed here too. See ownChannelsFor.
      kind: r.kind ?? null,
      group: r.group_title ?? null,
    })),
    { title, genreName, categoryName },
  );

  const byId = new Map(rows.map((r) => [r.id, r]));
  // On demand first, then the ones that look like the thing, then the genre
  // channels -- the same order the reader's own section uses, so the two read
  // the same way.
  const flat = [...ranked.onDemand, ...ranked.certain, ...ranked.likely, ...ranked.genre];

  const channels = flat
    .map((m) => {
      const row = byId.get(m.id);
      if (!row) return null;
      return {
        id: row.id,
        title: row.title,
        group: row.group_title ?? null,
        // Carried for the same reason the reader's own rows carry it: the page
        // has to know whether the thing behind the Play button is a channel or a
        // file, and cannot tell from a proxy route that looks identical for both.
        kind: row.kind ?? null,
        ownerId: row.owner_id,
        ownerLabel: row.owner_label,
        // No `url`. Deliberately, and the absence is the security property: a
        // caller that wants to play this has to go through the proxy route, which
        // looks the row up again and never renders the URL into a page.
      };
    })
    .filter(Boolean)
    .slice(0, 10);

  return { channels, owners: new Set(channels.map((c) => c.ownerId)).size, channelCount };
}

/** From an event page. */
export async function sharedChannelsForEvent({ viewerId, event }) {
  return sharedChannelsFor({
    viewerId,
    title: event.subject_name,
    genreName: event.genre_name,
    categoryName: event.category,
  });
}

/** And from a subject page, for the same reason as ownChannelsForSubject. */
export async function sharedChannelsForSubject({ viewerId, subject, genreName = null }) {
  return sharedChannelsFor({
    viewerId,
    title: subject.display_name ?? subject.name,
    genreName,
    categoryName: subject.category,
  });
}
