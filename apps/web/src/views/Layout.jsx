import { config, dataSource } from '@genre/config';
import { footerHtml } from '@profullstack/footer';
import { raw } from 'hono/html';
import { assetUrl } from '../lib/asset-version.js';
import { serialise } from '../lib/jsonld.js';
import { pitFooterHtml } from '../lib/pit-footer.js';

/** @profullstack/footer: the links, copyright and webring row every fleet site ends with. */
const ProfullstackFooter = async () =>
  raw(
    await footerHtml({
      site: 'https://genrewatch.com/',
      links: [
        { label: 'About', href: '/about' },
        { label: 'RSS & calendars', href: '/feeds' },
        { label: 'Public API', href: '/api/v1' },
      ],
    }),
  );

/** The pit.world network footer, last in <body>; nothing when pit.world is unreachable. */
const PitFooter = async () => raw(await pitFooterHtml());

// The first offer is the fallback without JavaScript. app.js picks one per page load.
const PromoBanner = ({ id, dismissKey, href, cta, hidden, children }) => (
  <div class="promo-banner" id={id} data-promo-key={dismissKey} hidden={hidden}>
    <a class="promo-banner-link" href={href} rel="noopener sponsored" target="_blank">
      <span class="promo-banner-text">{children}</span>
      <span class="promo-banner-cta">{cta}</span>
    </a>
    <button
      type="button"
      class="promo-banner-close"
      data-promo-close
      aria-label="Dismiss this offer"
    >
      ×
    </button>
  </div>
);

/**
 * The single HTML shell. Everything renders through here, including the signed-out
 * landing page -- a second shell is how site-wide tags end up missing for exactly
 * the visitors who matter most.
 */
export const Layout = (props) => (
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
      <title>
        {props.title ? `${props.title} · GenreWatch` : 'GenreWatch — never miss a release'}
      </title>
      <meta
        name="description"
        content={
          props.description ?? 'Follow a genre or a name and get told before it drops. Free.'
        }
      />
      {/* Matches the stylesheet's ground so browser chrome and the PWA splash do
          not flash white before a dark page paints. */}
      <meta name="theme-color" content="#12161f" />
      {/* ad.network site verification: it reads this page's raw HTML for the code. */}
      {props.adNetwork ? <meta name="ad.network" content={props.adNetwork} /> : null}
      <link rel="manifest" href="/manifest.webmanifest" />

      {/* Deliberately NOT linking the 1254x1254 /favicon.png the generator emits:
          it is the same 1.4MB source image as the logo, and browsers would fetch it
          on every page to draw a 16px tab icon. The generated sizes are the point. */}
      {/* Versioned like the stylesheet: icons sit behind a week-long cache, so
          redrawing one under its own name reaches nobody who has already visited.
          A new hash is a new URL, which is the only thing a cache respects. */}
      <link rel="icon" type="image/png" sizes="32x32" href={assetUrl('icons/favicon-32.png')} />
      <link rel="icon" type="image/png" sizes="16x16" href={assetUrl('icons/favicon-16.png')} />
      {[180, 152, 144, 120, 76].map((s) => (
        <link
          key={s}
          rel="apple-touch-icon"
          sizes={`${s}x${s}`}
          href={assetUrl(`icons/apple-touch-icon-${s}x${s}.png`)}
        />
      ))}

      <meta name="apple-mobile-web-app-capable" content="yes" />
      <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
      <meta name="apple-mobile-web-app-title" content="GenreWatch" />
      <meta name="mobile-web-app-capable" content="yes" />
      <meta name="msapplication-TileColor" content="#12161f" />
      <meta name="msapplication-config" content="/icons/browserconfig.xml" />
      <meta
        name="msapplication-TileImage"
        content={assetUrl('icons/apple-touch-icon-144x144.png')}
      />

      {/* Autodiscovery: a reader pointed at any page finds the feed without being
          told where it is. props.feedUrl narrows it to the genre or name in view. */}
      <link
        rel="alternate"
        type="application/rss+xml"
        title="GenreWatch — everything"
        href="/feeds/all.xml"
      />
      {props.feedUrl ? (
        <link
          rel="alternate"
          type="application/rss+xml"
          title={props.feedTitle ?? 'Upcoming'}
          href={props.feedUrl}
        />
      ) : null}

      <link rel="stylesheet" href={assetUrl('styles.css')} />
      {props.canonical ? (
        <link rel="canonical" href={`${config.siteUrl}${props.canonical}`} />
      ) : null}
      <meta property="og:title" content={props.title ?? 'GenreWatch'} />
      <meta property="og:type" content="website" />
      <meta property="og:image" content={`${config.siteUrl}/icons/icon-512x512.png`} />
      <meta name="twitter:card" content="summary" />

      {/*
        Traffic counting, when a site id is configured.

        In the head with `async`, not deferred at the end of the body: a page
        view should be counted even if the reader leaves before the rest of the
        document finishes, and async means it never delays first paint. That is
        also why this is not a translation of a framework's "afterInteractive" --
        this is Hono JSX with no <Script> component, and for analytics the
        earlier hook is the right one.

        The id comes from configuration and has NO default. It used to be
        hardcoded, which is how this site spent its first day reporting into the
        sibling site's dashboard: the value came across with the repo when it was
        cloned, and nothing looked wrong. Every page renders through this layout,
        so there is exactly one place to get it right.
      */}
      {/*
        Structured data, carrying whatever the page itself is about.

        These are data blocks, not code: `type="application/ld+json"` is never
        executed, so a strict script-src does not apply to them and they need no
        hash. The raw write is safe because serialise() escapes `<` in every
        value -- a film titled `</script>` would otherwise end the element and
        drop the rest of the page into the document as text.
      */}
      {(props.jsonld ?? []).map((node) => (
        <script
          key={node['@id'] ?? node['@type']}
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: serialise(node) }}
        />
      ))}

      {config.analytics.enabled ? (
        <script
          src="https://crawlproof.com/stats.js"
          data-site={config.analytics.crawlproofSite}
          async
        />
      ) : null}
      {/* WebMCP (@profullstack/webmcp): site_info, open_page and search_site (genres and
          subjects, /api/v1/search) for the AI agent in the visitor's browser. */}
      <script
        type="module"
        data-webmcp=""
        src="https://cdn.jsdelivr.net/npm/@profullstack/webmcp@0/src/embed.js"
        data-search-api="/api/v1/search?q={query}&limit={limit}"
        data-pages='{"genres":"/genres","feeds":"/feeds","live_tv":"/live","my_calendar":"/following","premium":"/premium"}'
      />
    </head>
    {/* Carries the zone the server has on file, so app.js can report a correction
        from any page rather than only from settings -- someone who never opens
        settings would otherwise get every reminder email stamped in UTC. */}
    {/* data-tz is the zone the visitor CHOSE, and wins over the browser's when set:
        a setting that does not change what you see is not a setting. data-known-tz
        is what the server currently has on file, so the client only reports a
        correction when it genuinely differs. */}
    <body
      data-tz={props.user?.timezone ?? null}
      data-known-tz={props.user ? (props.user.timezone ?? 'UTC') : null}
    >
      <a class="skip" href="#main">
        Skip to content
      </a>
      <PromoBanner
        id="promo-4k"
        dismissKey="promo-4kmedia-dismissed"
        href="https://ch4nnels.com/p/4kmedia"
        cta="Get it →"
      >
        Watch everything in 4K — premium IPTV from 4K Media. Use code <strong>GEORGE10</strong>
      </PromoBanner>
      <PromoBanner
        id="promo-necroiptv"
        dismissKey="promo-necroiptv-dismissed"
        href="https://ch4nnels.com/p/necroiptv"
        cta="View plans →"
        hidden
      >
        Watch live TV, sports and movies with <strong>NecroIPTV</strong>.
      </PromoBanner>
      <header class="topbar">
        {/*
          The wordmark where there is room, the square mark where there is not.

          A <picture> rather than two <img>s with CSS display toggling: the browser
          picks ONE source and downloads only that, where a hidden <img> is still
          fetched. It also works with no JavaScript and no layout shift, because
          each source declares its own dimensions -- which matters here since the
          two shapes have different aspect ratios (3:1 and 1:1).

          Both are generated derivatives. The source art is 436KB and 722KB, which
          is fine to keep and absurd to put in a header on a phone.
        */}
        <a class="brand" href="/">
          <picture>
            <source
              media="(max-width: 34rem)"
              srcset={assetUrl('logo-mark.png')}
              width="96"
              height="96"
            />
            <img
              src={assetUrl('logo-wide.png')}
              alt="GenreWatch"
              width="480"
              height="160"
              class="brand-logo"
            />
          </picture>
        </a>

        {/*
          The search box, in the header, on every page.

          A plain GET form pointed at the page that already existed. No script, no
          suggestion dropdown, no fetch on keypress: it works before app.js loads,
          it works with app.js blocked, and the browser's own history gives back
          the last thing typed for free. `type="search"` is what puts the clear
          button in it on iOS.

          `props.q` puts the current query back in the box on the results page, so
          refining a search means editing what you typed rather than retyping it.
        */}
        <search class="topsearch">
          <form class="topsearch-form" method="get" action="/search">
            <label class="visually-hidden" for="topsearch-q">
              Search
            </label>
            <input
              id="topsearch-q"
              type="search"
              name="q"
              value={props.q ?? ''}
              placeholder="Search everything"
              autocomplete="off"
              enterkeyhint="search"
            />
            <button type="submit" class="ghost">
              Go
            </button>
          </form>
        </search>

        <nav>
          <a href="/genres">Genres</a>
          <a href="/feeds">Feeds</a>
          {props.user ? <a href="/following">My calendar</a> : null}
          {/* Only once there is a handle: without one there is no page to link to,
              and an item that 404s is worse than no item. */}
          {props.user?.handle ? <a href={`/u/${props.user.handle}`}>Profile</a> : null}
          {props.user ? (
            <a href="/messages">
              Messages
              {props.user.unread ? (
                <span class="unread-count">
                  {props.user.unread > 99 ? '99+' : props.user.unread}
                </span>
              ) : null}
            </a>
          ) : null}
          {props.user ? <a href="/invite">Invite</a> : null}
          {/* Shown to everybody, member or not. A member needs it to check what
              they have earned, and somebody who is not needs to be able to find
              out what it costs -- a link that disappears once you join is a link
              nobody can use to look at their own balance. */}
          {/* Shown to everybody when passes are on sale: the price has to be
              findable before there is an account to buy it with. */}
          {config.live.enabled ? <a href="/live">Live TV</a> : null}
          <a href="/premium">Premium</a>
          {props.user ? (
            <a href="/settings">Settings</a>
          ) : (
            <a class="cta" rel="nofollow" href="/login">
              Sign in
            </a>
          )}
        </nav>
      </header>

      <main id="main">{props.children}</main>

      <aside class="catalog-attribution muted" aria-label="Catalogue data attribution">
        {/* The providers this catalogue is actually built from. TMDB's terms
            require the disclaimer verbatim. */}
        <p class="muted">
          Catalogue data from{' '}
          <a href="https://www.themoviedb.org" rel="noopener nofollow">
            TMDB
          </a>
          ,{' '}
          <a href="https://www.tvmaze.com" rel="noopener nofollow">
            TVmaze
          </a>
          ,{' '}
          <a href="https://anilist.co" rel="noopener nofollow">
            AniList
          </a>
          ,{' '}
          <a href="https://musicbrainz.org" rel="noopener nofollow">
            MusicBrainz
          </a>
          ,{' '}
          <a href="https://thespacedevs.com" rel="noopener nofollow">
            The Space Devs
          </a>{' '}
          and{' '}
          <a href="https://developer.imdb.com/non-commercial-datasets/" rel="noopener nofollow">
            IMDb
          </a>
          , furnished by <a href={dataSource.url}>{dataSource.name}</a>. This product uses the TMDB
          API but is not endorsed or certified by TMDB.
        </p>
      </aside>
      {/* The links, copyright and webring row; the pit.world footer is last. */}
      <ProfullstackFooter />

      {/* Registers the service worker and wires the push opt-in. Everything on the
          site works without this file -- it only adds notifications. */}
      <script src={assetUrl('vendor-webauthn.js')} defer />
      <script src={assetUrl('app.js')} defer />
      {/* One page needs a script of its own; the rest must not carry it. */}
      {props.script ? <script src={props.script} defer /> : null}

      {/*
        The ad runtime, once, and only where a unit can exist.

        A plain deferred script -- there is no <Script> component here, this is
        not Next, and the generated patch that assumed otherwise would have
        failed the build. Deferred rather than async because ad.js scans the DOM
        once at DOMContentLoaded and does not observe later mutations: it has to
        run after the document is parsed or it finds nothing to fill.
      */}
      {config.ads.enabled ? <script src="https://crawlproof.com/ad.js" defer /> : null}
      <PitFooter />
    </body>
  </html>
);
