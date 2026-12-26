/**
 * One place that reads the environment, so no other module ever touches process.env.
 *
 * Everything is read once at import. A missing *required* variable throws here, at boot,
 * rather than at the moment a customer clicks something -- which is the failure mode we
 * keep hitting when secrets live in scattered `process.env.X ?? fallback` reads.
 */

/** @param {string} name @param {string} [fallback] */
function req(name, fallback) {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') throw new Error(`Missing required env var ${name}`);
  return v;
}

/** @param {string} name @param {string} [fallback] */
const opt = (name, fallback = '') => process.env[name] ?? fallback;

/** @param {string} name @param {number} fallback */
const num = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`env ${name} must be a number, got ${raw}`);
  return n;
};

/** @param {string} name @param {boolean} fallback */
const bool = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === '1' || raw.toLowerCase() === 'true';
};

export { dataSource, network } from './network.js';

export const config = {
  env: opt('NODE_ENV', 'development'),
  isProd: opt('NODE_ENV', 'development') === 'production',

  /** Railway injects PORT. Never hardcode it -- a fixed port makes every request 404
   *  behind the edge proxy while the container still reports healthy. */
  port: num('PORT', 3000),

  /** Public origin. Passkey rpID is derived from this, so changing it invalidates
   *  every credential already registered. */
  siteUrl: opt('SITE_URL', 'http://localhost:3000').replace(/\/$/, ''),

  /**
   * No fallback, deliberately.
   *
   * Giving `req` a default defeats the only thing it does. A service deployed
   * without DATABASE_URL then silently dialled localhost and died several seconds
   * later with `ERR_POSTGRES_CONNECTION_CLOSED` — a Postgres error that says
   * nothing about the actual problem, which is a missing variable. Failing here
   * names it.
   */
  databaseUrl: req('DATABASE_URL'),

  /** Redis genuinely is optional: without it the cache degrades to hitting Postgres. */
  redisUrl: opt('REDIS_URL', 'redis://localhost:6379'),

  /** Which roles this process runs. One Railway service runs "web,worker"; splitting
   *  them later is a variable change, not a code change. */
  roles: opt('ROLES', 'web,worker')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  catalog: {
    /**
     * Which adapters run, by name, in registry order.
     *
     * Named rather than derived so a provider can be taken out of the rotation
     * without a deploy that touches code -- which matters more here than on a
     * single-source site, because these five fail independently and one of them
     * (spacedevs) fails for a whole hour at a time when it fails at all.
     */
    providers: opt('CATALOG_PROVIDERS', 'tvmaze,anilist,tmdb,musicbrainz,spacedevs')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),

    /** The only adapter that needs a key, and it is free. Film is skipped without it. */
    tmdbKey: opt('TMDB_API_KEY'),

    /** How far ahead to keep the calendar populated. */
    horizonDays: num('CATALOG_HORIZON_DAYS', 120),

    /**
     * Artist genre lookups MusicBrainz may be asked for in one pass.
     *
     * At one request per second this is also, near enough, the pass's duration in
     * seconds. 60 fills the backlog over a few days and then costs almost nothing,
     * because the answers -- including the negative ones -- are cached in the
     * database. Raising it does not make music better faster; MusicBrainz simply
     * does not have tags for most of these artists yet.
     */
    musicLookupBudget: num('MUSIC_LOOKUP_BUDGET', 60),

    /**
     * Wall-clock ceiling on one music pass, in milliseconds.
     *
     * MusicBrainz is one request per second with unreliable response times, and
     * the sync walks providers in sequence -- so without a ceiling a bad
     * afternoon there delays every provider behind it. Three minutes is comfortably
     * more than a healthy pass needs and far less than a degraded one will take.
     */
    musicDeadlineMs: num('MUSIC_DEADLINE_MS', 180_000),

    /**
     * How deep to walk TMDB's back catalogue, in pages of twenty.
     *
     * 200 pages is 4,000 films and reaches well past anything a reader would
     * name -- page 20 of this ordering is The Empire Strikes Back and page 250 is
     * already titles nobody searches for. The remaining million are reachable by
     * search falling through to the provider live, so this number is about what
     * is worth holding, not about coverage.
     */
    backCataloguePages: num('BACK_CATALOGUE_PAGES', 200),

    /**
     * How far ahead the "out in the next few hours" list on /genres reaches.
     *
     * Nothing to do with syncing -- purely how much of the front of the calendar
     * that page shows. Four hours is roughly "the rest of an evening": long enough
     * to be worth checking before you settle down, short enough that the list is
     * still a list. Only rows with a real clock time are eligible, which on this
     * site is a minority (see time_known).
     */
    soonWindowHours: num('CATALOG_SOON_WINDOW_HOURS', 4),

    /*
     * The IMDb backfill.
     *
     * A different kind of source from the five adapters above: they answer "what
     * is coming", this answers "what exists". It is what makes a reader's own VOD
     * folder resolvable -- a film released last month is in their folder and, until
     * this ran, in no table here.
     *
     * On by default and free: datasets.imdbws.com needs no key and no account.
     * IMDB_BACKFILL=0 turns it off without a deploy.
     */
    imdbEnabled: opt('IMDB_BACKFILL', '1') !== '0',

    /**
     * How many votes a title needs before its age stops mattering.
     *
     * IMDb has ratings for about 1.5 million titles and the great majority have
     * single-digit vote counts -- student films, local television, things nobody
     * will search for. A hundred is a low bar that still removes the tail. Lower
     * it to hold more; the cost is rows, not requests.
     */
    imdbMinVotes: num('IMDB_MIN_VOTES', 100),

    /**
     * How many years back count as "new", regardless of votes.
     *
     * This is the half of the filter that exists for the actual problem. A film
     * released last month has almost no votes and would fail the threshold above,
     * and it is exactly the film sitting unmatched in somebody's VOD folder. Two
     * years is generous enough to cover a slow rating curve.
     */
    imdbRecentYears: num('IMDB_RECENT_YEARS', 2),

    /**
     * Wall-clock ceiling on one pass, in milliseconds.
     *
     * title.basics is eleven and a half million rows and does not fit in one
     * budget on a small container. A pass stops here and records the tconst it
     * reached; the next resumes from it. Fifteen minutes gets through a large
     * slice without holding a worker for an hour, and the first full walk takes a
     * few days of nightly runs -- after which each pass is a cheap re-read that
     * only writes what changed.
     */
    imdbDeadlineMs: num('IMDB_DEADLINE_MS', 15 * 60_000),

    /*
     * Mirroring nichedb.dev instead of polling the screen providers ourselves.
     *
     * `nichedb` in CATALOG_PROVIDERS is the switch. With it on, film, tv and
     * anime come from nichedb's `screen` collection -- which is TMDB, TVmaze,
     * AniList and the IMDb dumps, fetched once for every site -- and the local
     * tmdb/tvmaze/anilist adapters, the TMDB enrichment passes and the IMDb
     * backfill all stand down for those categories. Music and space are not in
     * nichedb and keep their own adapters. Take `nichedb` back out and the
     * local providers resume exactly where they were: nothing here is deleted.
     */
    nichedb: {
      url: opt('NICHEDB_URL', 'https://nichedb.dev').replace(/\/$/, ''),
      /**
       * Pages of 200 one pass may fetch, across both item kinds.
       *
       * nichedb allows 600 anonymous requests an hour per address and the sync
       * tick is hourly, so this is most of the budget with room for a retry and
       * for anything else this address asks nichedb. At steady state a pass is
       * two requests -- one drained page per kind -- and the ceiling only
       * matters during the first mirror, when the IMDb half of the collection
       * (about 430,000 titles, some 2,200 pages) arrives over a working day.
       */
      pagesPerPass: num('NICHEDB_PAGES_PER_PASS', 250),
      /** Wall-clock ceiling on one pass, in milliseconds. */
      deadlineMs: num('NICHEDB_DEADLINE_MS', 10 * 60_000),
    },
  },

  /**
   * A reader's own channel list.
   *
   * Strictly personal: one list per account, never pooled, never shown to anyone
   * else, and never wired to the resale offers. The playlist URL carries the
   * reader's provider credentials in its path, so it is encrypted at rest -- and
   * without a secret to encrypt it with, the feature turns itself off rather than
   * storing credentials in the clear.
   */
  playlists: {
    /**
     * The OLD key stored playlist URLs were encrypted with (seal v1).
     *
     * Read only by the one-shot migration to each reader's key vault
     * (packages/auth/src/vault.js). It used to fall back to DATABASE_URL, which
     * meant every login was readable by anyone holding the environment; that
     * fallback is gone. LEGACY_KEY_MIGRATION=off is the cutoff, after which this
     * can be removed.
     */
    get secret() {
      return opt('PLAYLIST_SECRET');
    },
    /** Always on: the readers' own vaults hold the keys now. */
    get enabled() {
      return true;
    },
    /**
     * Refuse a list bigger than this, in bytes. 0 -- the default -- accepts any.
     *
     * There is no ceiling any more, and the history of this number is the
     * argument for not having one. It was 8MB, sized for a channel lineup; a real
     * 38MB list was rejected, so it became 100MB; then a real 583MB list was
     * rejected with the same sentence. Every raise was a guess at how big a
     * provider's catalogue can get, and every guess was wrong within months --
     * because the number was never about what we can handle, only about what we
     * had happened to see.
     *
     * What made it necessary is gone. The import used to hold the whole parse in
     * memory, so a byte ceiling was really a heap ceiling wearing a disguise, and
     * it had to be conservative because exceeding it took the site down rather
     * than the import. Entries now spill to disk as they are parsed and reach
     * Postgres in batches, so the memory an import costs is a batch, whether the
     * list is 8MB or 583MB. Bandwidth is bounded separately and better by
     * refreshBytesPerMinute, which puts a 583MB list on a ~5-hour poll rather
     * than refusing it.
     *
     * Kept as a knob because an operator paying for the bandwidth may want one,
     * and because a wrong URL pointing at something enormous is still a real
     * thing to be able to stop. It is just not a default.
     */
    maxBytes: num('PLAYLIST_MAX_BYTES', 0),

    /**
     * Residential egress, used only when a provider blocks our datacenter IP.
     *
     * Many IPTV panels refuse a datacenter address outright (403/429/451, or a
     * vendor-custom code like 884 from 4kmedia's nginx) while serving the same
     * line fine to a home connection. The import retries once through this proxy
     * on a block-like status; a plain 404/401 is the provider answering honestly
     * and is never retried. Empty by default, so the retry is simply skipped.
     *
     * A getter, not a snapshot, so it is a lever an operator can pull without a
     * restart and a test can exercise -- a value read once at import is decided by
     * whichever module imported config first, for the whole process.
     *
     * The sibling sports brand keeps the same route under config.sports.proxyUrl
     * (SPORTS_PROXY_URL); this brand has no sports egress, so it lives with the
     * playlists that use it and reads its own PLAYLIST_PROXY_URL.
     */
    get proxyUrl() {
      return opt('PLAYLIST_PROXY_URL');
    },

    /**
     * Hard ceiling on entries stored from one list. 0 -- the default -- stores all.
     *
     * Was a constant of 20,000 in the parser, which silently truncated: a reader
     * importing a 300,000-entry catalogue got 20,000 rows, no error, and no way to
     * tell which 280,000 were missing. Then it was 300,000, which was the same bug
     * one order of magnitude along -- a 583MB catalogue is roughly 2.6 million
     * entries, and truncating it to 300,000 is a worse answer than refusing it,
     * because the reader gets a list that looks complete and quietly is not.
     *
     * It exists at all for the same reason maxBytes did: entries used to be held
     * in memory. They are not, so there is nothing left for this to protect and
     * the honest default is to store what the reader gave us.
     */
    maxChannels: num('PLAYLIST_MAX_CHANNELS', 0),
    /**
     * How often each list is re-fetched, in minutes.
     *
     * Five, because providers rewrite their numbered event slots close to airtime
     * and a stale title is a missed match. Know what it costs before lowering it
     * further: the measured provider supports no conditional request at all (no
     * ETag, no Last-Modified, If-Modified-Since answered with a full 200), so every
     * poll downloads the whole file. At five minutes that is 288 fetches and
     * roughly 230MB a day PER LIST, pulled from the reader's own subscription by a
     * datacenter IP. Content hashing spares the database but cannot spare the
     * download.
     *
     * Raise it if a provider starts objecting; that is the lever, and it needs no
     * deploy.
     */
    refreshMinutes: num('PLAYLIST_REFRESH_MINUTES', 5),

    /**
     * Bytes per minute of refresh interval, for lists too big to poll every five.
     *
     * The provider offers no conditional request, so every poll downloads the
     * whole file. At five minutes that is 288 fetches a day: fine for an 8MB
     * lineup (~2GB/day, already a lot) and indefensible for a 38MB catalogue,
     * which would pull 11GB a day off the reader's own subscription from a
     * datacenter IP. That is how a line gets flagged.
     *
     * So a big list is polled proportionally less often: interval scales with
     * size, floored at refreshMinutes. 2MB per minute puts a 38MB list on a
     * ~19-minute cycle and leaves an ordinary lineup untouched.
     */
    refreshBytesPerMinute: num('PLAYLIST_REFRESH_BYTES_PER_MINUTE', 2 * 1024 * 1024),

    /**
     * Playing a channel in the page itself, rather than handing it to an app.
     *
     * Ported from the sibling site, which is where the whole player comes from.
     * On by default, because the devices that most need it are the ones with no
     * app to hand a file to: a Fire TV, an Android TV, a desktop browser at work.
     * It has a switch anyway, and the switch is about MONEY rather than
     * correctness -- this is the only route on the site where a request costs
     * bandwidth by the gigabyte. A single 1080p stream runs 4-6 Mbps, so one
     * viewer watching one film moves roughly 2.5GB, and it is billed twice: in
     * from the provider and out to the reader. Everything else here is a byte
     * pipe by design precisely so that this is the only cost it can have.
     *
     * Set STREAM_PROXY=0 to take it away without a deploy; the VLC, Infuse and
     * .m3u buttons keep working, because they never went through us.
     */
    proxy: {
      get enabled() {
        return opt('STREAM_PROXY', '1') !== '0';
      },
      /**
       * Concurrent in-page streams per account.
       *
       * One, matching what a typical line permits. This exists to protect the
       * READER's subscription, not our capacity -- a provider that sees two
       * simultaneous connections from one credential suspends the account.
       *
       * At the ceiling the OLDEST stream is dropped, not the newest: pressing
       * Play on another channel says which channel is wanted now, so it takes the
       * line over. Raising this above 1 only makes sense for a line that really
       * permits more; it does not make the player better behaved.
       */
      maxPerUser: num('STREAM_PROXY_MAX_PER_USER', 1),
    },
  },

  /**
   * Selling access to something, through CoinPay.
   *
   * Shared verbatim with the sibling brand -- @tipoff/payments and @genre/payments
   * are the same file -- so this block is deliberately identical in both configs
   * too. A difference here would be a difference the shared package cannot see.
   */
  payments: {
    /**
     * How long access outlives the thing it was bought for, in hours.
     *
     * There is no perpetual licence to a stream, and an open-ended grant is what
     * turns a small sale into redistribution. The grace exists because a fixture
     * running to extra time, or a premiere starting late, must not cut a paying
     * viewer off mid-way.
     */
    entitlementGraceHours: num('ENTITLEMENT_GRACE_HOURS', 6),

    /**
     * An address to forward the net to INSTEAD of this business's own wallet.
     *
     * Almost always empty, and that is correct. The payee belongs on the business
     * -- import the account-global wallets once and the upstream resolves the
     * right address per chain, refusing the payment outright if none is
     * configured. A single address here could only ever be right for one chain.
     *
     * Set it only for a genuinely third-party payout, where the money is meant to
     * reach somebody who is not this business.
     */
    payoutAddress: opt('COINPAY_PAYOUT_ADDRESS'),

    /**
     * Which chain to settle on. Required by the upstream for a crypto payment.
     *
     * It must be one the payout address above is actually valid for: a BTC address
     * given an ETH payment is an address nobody controls.
     */
    blockchain: opt('COINPAY_BLOCKCHAIN', 'BTC'),
  },

  /**
   * Premium membership: what it costs, how long it lasts, and what an invite earns.
   *
   * Every number here is configuration rather than a constant because each one is a
   * commercial decision that outlives the deploy that shipped it -- a price rise, a
   * promotional term, a change to what an introduction is worth. None of them is a
   * secret; they are all printed on the page that sells the thing.
   *
   * Same names and same defaults as the sibling brand, so the two sites can be
   * reasoned about together and a variable set on one means the same on the other.
   */
  membership: {
    /** $10 a year, in cents, because money is never a float. */
    priceCents: num('MEMBERSHIP_PRICE_CENTS', 1000),
    currency: opt('MEMBERSHIP_CURRENCY', 'USD'),
    /** One term. 365 rather than a calendar year: a term is a length, not a date. */
    termDays: num('MEMBERSHIP_TERM_DAYS', 365),

    /**
     * What an inviter earns on what the people they invited spend, in basis points.
     *
     * 2000 = 20%. Basis points rather than a percentage so the rate is an integer
     * all the way from configuration to the stored ledger row, and a fraction of a
     * percent never becomes a float somewhere in the middle of an amount of money.
     *
     * Changing this does NOT re-rate anything already earned. The rate is copied
     * onto each commission row when it is written, because the deal somebody was
     * offered when they made the introduction is not a setting.
     */
    commissionBps: num('REFERRAL_COMMISSION_BPS', 2000),

    /**
     * How far back a NON-member can read their own direct messages, in days.
     *
     * The premium tier sells full message history, so the free tier has to have a
     * window -- but nothing is ever deleted. This bounds a SELECT and nothing else:
     * the rows stay, and the day somebody joins, the whole thread is there again.
     * That is the only version of this that is honest to sell.
     *
     * Zero turns the limit off entirely, which is what to set if this turns out to
     * be the wrong trade. It is a variable so that undoing it is not a deploy.
     */
    freeMessageHistoryDays: num('FREE_MESSAGE_HISTORY_DAYS', 30),

    /** Nothing can be sold without a way to take the money. */
    get enabled() {
      return Boolean(config.coinpay.enabled);
    },
  },

  /**
   * Live TV passes: a line of our own, sold by the week, month or year.
   *
   * Prices are configuration for the same reason membership's is: each is a
   * commercial decision that outlives the deploy, and none is a secret -- they are
   * printed on the page that sells the thing. The provider's details ARE secrets,
   * and the provider is never named to a reader anywhere; the page sells "live
   * TV", not a brand we resell.
   *
   * Same names and same defaults as the sibling brand, so a price change is one
   * variable set twice rather than two different products.
   */
  live: {
    /** A week for a dollar; a month for ten; a year for the price of four a month. */
    weekCents: num('LIVE_PASS_WEEK_CENTS', 100),
    monthCents: num('LIVE_PASS_MONTH_CENTS', 1000),
    yearCents: num('LIVE_PASS_YEAR_CENTS', 4800),
    currency: opt('LIVE_PASS_CURRENCY', 'USD'),
    /**
     * How many streams a sold line permits at once. One is what a line costs by
     * default; more is bought from the provider per line (additional connections).
     * Changing it affects lines created afterwards only.
     */
    connections: num('LIVE_PASS_CONNECTIONS', 1),
    /**
     * How long after a pass expires the managed list stays before it is taken
     * down. A day: a renewal that settles a few hours late should not cost the
     * reader their channels in between.
     */
    graceHours: num('LIVE_PASS_GRACE_HOURS', 24),

    provider: {
      /* Read on use, like the CoinPay keys, and for the same reason. */
      get apiKey() {
        return opt('IPTV_ARGON_API_KEY');
      },
      /*
       * The distributors host, not api.argontv.nl: that name has no DNS record
       * (checked 2026-10-29; tipoffwatch found the same on 2026-09-06), so every
       * call failed at name resolution, which reads like the provider being down.
       */
      baseUrl: opt('IPTV_ARGON_API_BASE_URL', 'https://distributors.argontv.nl'),
      /** The channel bouquet a new line gets. From the reseller dashboard. */
      get templateId() {
        const v = opt('IPTV_ARGON_TEMPLATE_ID');
        return v ? Number(v) : null;
      },
      /**
       * The provider's package ids for the two line lengths we buy. A weekly pass
       * rides a monthly line -- the provider sells nothing shorter -- and access
       * is gated on the pass, so the extra three weeks are ours, not the buyer's.
       */
      packageMonth: num('IPTV_ARGON_PACKAGE_MONTH', 113653),
      packageYear: num('IPTV_ARGON_PACKAGE_YEAR', 113656),
    },

    /** Money can be taken, a line can be bought, and the player can play it. */
    get enabled() {
      return Boolean(
        config.coinpay.enabled && this.provider.apiKey && config.playlists.proxy.enabled,
      );
    },
  },

  /**
   * Redeemable credit codes and scarce invites (@genre/credits).
   *
   * A code is minted by hand (`bun run credits mint`) and grants days: Live TV
   * pass days by default, or Premium days. An invite is the other thing: a few
   * per account, single use, and when it makes a NEW account (the emailed link
   * spent, which proves the mailbox) both people get a few days.
   *
   * Live TV days are only worth giving while passes can actually be used, so
   * the invite bonus is pass days when Live TV is switched on and Premium days
   * when it is not. Read on use, so a flipped switch needs no redeploy.
   */
  credits: {
    /** Invites each account may hand out. Scarce on purpose. */
    get inviteQuota() {
      return num('INVITE_QUOTA', 3);
    },
    /** Days an unused invite stays good. 0 = never expires. */
    get inviteTtlDays() {
      return num('INVITE_TTL_DAYS', 30);
    },
    /** Live TV days each side gets for an accepted invite (when Live TV is on). */
    get inviteBonusPassDays() {
      return num('INVITE_BONUS_PASS_DAYS', 3);
    },
    /** Premium days each side gets instead, while Live TV is off. 0 = nothing. */
    get inviteBonusPremiumDays() {
      return num('INVITE_BONUS_PREMIUM_DAYS', 7);
    },
  },

  coinpay: {
    /** Must be a MERCHANT api key (cp_live_/cp_test_ + 32 hex). An OAuth client id
     *  (cp_ + 24 hex) authenticates but cannot create payments -- it fails only at
     *  checkout, which is why this is asserted at boot rather than trusted. */
    /* Read on use rather than snapshotted at import. These three are only ever
       touched inside a request, and snapshotting them made the value depend on which
       module imported config first -- which turned the webhook signature tests into a
       coin flip decided by the rest of the suite. */
    get apiKey() {
      return opt('COINPAY_API_KEY');
    },
    get businessId() {
      return opt('COINPAY_BUSINESS_ID');
    },
    get webhookSecret() {
      return opt('COINPAY_WEBHOOK_SECRET');
    },
    /**
     * A SCOPED key (Businesses -> API Keys), separate from `apiKey` above.
     *
     * CoinPay's x402 verify and settle routes resolve the merchant from
     * `business_api_keys` only; the legacy business key that checkout uses is
     * refused there with "Invalid or inactive API key". Same shape, different
     * table, and the failure is only visible at the moment a crawler pays.
     */
    get x402Key() {
      return opt('COINPAY_X402_KEY');
    },
    baseUrl: opt('COINPAY_BASE_URL', 'https://coinpayportal.com'),
    get enabled() {
      return Boolean(this.apiKey && this.businessId && this.webhookSecret);
    },
  },

  push: {
    publicKey: opt('VAPID_PUBLIC_KEY'),
    privateKey: opt('VAPID_PRIVATE_KEY'),
    subject: opt('VAPID_SUBJECT', 'mailto:hello@genrewatch.com'),
    get enabled() {
      return Boolean(this.publicKey && this.privateKey);
    },
  },

  mail: {
    resendKey: opt('RESEND_API_KEY'),
    from: opt('MAIL_FROM', 'GenreWatch <alerts@genrewatch.com>'),
    get enabled() {
      return Boolean(this.resendKey);
    },
  },

  /**
   * Selling crawl access to training crawlers.
   *
   * People and search crawlers read the site free. A training crawler -- one that
   * copies pages into a corpus and sends nobody back -- is answered with 402 and
   * an x402 offer instead, and paying it buys a pass. Both numbers are
   * commercial decisions, so both are configuration. Neither is a secret: the
   * price is printed on the page that sells the thing.
   */
  crawl: {
    /** $1, in cents, because money is never a float. */
    priceCents: num('CRAWL_PRICE_CENTS', 100),
    currency: opt('CRAWL_CURRENCY', 'USD'),
    /** What a payment buys: a day of requests. */
    passMinutes: num('CRAWL_PASS_MINUTES', 1440),
    /**
     * The EVM address the USDC lands in, on Base, Polygon and Ethereum alike.
     *
     * The one payee the business cannot resolve for itself: CoinPay's x402
     * verify holds the proof to whatever address the offer named, and never
     * looks the merchant's wallets up. Read on use, like the CoinPay keys.
     */
    get payTo() {
      return opt('CRAWL_PAY_TO');
    },
    /** Nothing can be sold without a way to take the money. Off still answers
     *  a training crawler with 402, but with an empty offer -- a refusal. */
    get enabled() {
      return Boolean(config.coinpay.x402Key && this.payTo);
    },
  },

  reminders: {
    /** Minutes before a timed event. The product promises 60 and 1. */
    defaultOffsets: opt('REMINDER_OFFSETS', '60,1')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0),
    /*
     * Minutes before an event that only has a DATE.
     *
     * A separate list because the sensible answers differ by two orders of
     * magnitude: an hour before a launch, the morning of an album. 1440 is the
     * day before and 0 is on the day, both measured against the noon-UTC anchor
     * the adapters store for an undated release -- noon rather than midnight so
     * the date lands inside the right calendar day for every reader rather than
     * the previous evening for the Americas.
     *
     * Zero is allowed here and rejected above: "at the moment it is out" is a
     * real choice for a release and a meaningless one for a timed event, which
     * already has its own 1-minute offset.
     */
    dateOffsets: opt('REMINDER_DATE_OFFSETS', '1440,0')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 0),
    /** Subscribers pulled per fan-out page. Queue depth stays proportional to
     *  batches, not to followers -- see packages/queue. */
    batchSize: num('REMINDER_BATCH_SIZE', 500),
    /** A reminder later than this past its due moment is dropped, not sent late.
     *  Telling someone something starts in an hour, 40 minutes after it did, is worse
     *  than saying nothing. */
    maxLatenessSeconds: num('REMINDER_MAX_LATENESS_SECONDS', 300),
  },

  sync: {
    /**
     * Sweep on the next boot whatever the clock says.
     *
     * The escape hatch for the case the staleness check cannot cover: code that
     * reads a NEW field from the provider ships, every league was swept an hour
     * ago, and so nothing is due for another five -- during which the new column
     * is null everywhere and the feature looks broken. Turn it on, deploy, turn it
     * off. Left on, it sweeps once per boot, which is ~354 upstream requests.
     */
    onBoot: bool('SYNC_ON_BOOT', false),
  },

  /**
   * Analytics, if this deployment has any.
   *
   * No default on purpose. A hardcoded site id would mean every deployment of
   * this codebase -- a fork, a staging copy, a sibling brand -- silently
   * reporting its traffic into someone else's dashboard, and the numbers would
   * be wrong in a way nobody would think to check.
   *
   * The id is not a secret; it is served in the HTML to every visitor. It lives
   * in configuration because it identifies the DEPLOYMENT, not because it needs
   * hiding.
   */
  analytics: {
    /* Read on use rather than snapshotted at import, like the playlist secret
       above and for the same reason: a value frozen when the module first loads
       cannot be changed by anything afterwards, which makes it untestable and
       makes the order modules happen to import in part of the behaviour. */
    get crawlproofSite() {
      return opt('CRAWLPROOF_SITE_ID');
    },
    get enabled() {
      return Boolean(this.crawlproofSite);
    },
  },

  /**
   * Network ads, if this deployment sells any.
   *
   * No default, for the reason the analytics id above has none: a hardcoded slot
   * travels with a clone and the wrong site starts earning -- or worse, serving
   * -- against someone else's inventory. Absent means no ad script is loaded at
   * all, not an empty box.
   */
  ads: {
    get slot() {
      return opt('CRAWLPROOF_AD_SLOT');
    },
    get enabled() {
      return Boolean(this.slot);
    },
    /**
     * ad.network unit for the home page: its claim code and its own slot. Same
     * no-default rule as the slot above. ad.network verifies the site by
     * fetching the raw HTML of the home page for the code, so it is rendered
     * into a <meta> as well as onto the unit.
     */
    network: {
      get code() {
        return opt('AD_NETWORK_CODE');
      },
      get slot() {
        return opt('AD_NETWORK_SLOT');
      },
      get enabled() {
        return Boolean(this.code && this.slot);
      },
    },
  },

  cache: {
    /** Schedule pages are identical for every visitor, so they are rendered once and
     *  served from Redis. Personalisation is layered client-side. */
    scheduleTtlSeconds: num('CACHE_SCHEDULE_TTL', 60),
    enabled: bool('CACHE_ENABLED', true),
  },

  session: {
    cookie: 'gw_session',
    ttlDays: num('SESSION_TTL_DAYS', 90),
  },
};

/** Asserted at boot by whichever process is about to depend on it. */
export function assertCoinpayMerchantKey() {
  const k = config.coinpay.apiKey;
  if (!k) return;
  const merchant = /^cp_(live|test)_[0-9a-f]{32}$/.test(k);
  if (!merchant) {
    throw new Error(
      'COINPAY_API_KEY is not a merchant API key. Expected cp_live_/cp_test_ + 32 hex. ' +
        'An OAuth client id (cp_ + 24 hex) grants identity only and cannot create payments.',
    );
  }
}
