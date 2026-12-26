/**
 * Connect a reader's hdtilt.com account and pull their library as playlists.
 *
 * hdtilt is the house IPTV player; a reader keeps their provider lines there and
 * every streaming site mirrors them, so a line is managed once. This is the
 * client half of that: OAuth 2.1 authorization code + PKCE (S256) + state,
 * PUBLIC client (no secret), exact redirect https://<site>/oauth/hdtilt/callback.
 * The site is registered as `genrewatch-web` in hdtilt's PARTNER_CLIENTS.
 *
 * The resulting `ht_at_` access token reads GET /api/library; it is never written
 * back. Pulling imports each library entry's `source` through the normal playlist
 * pipeline (sealed under the reader's vault), so it requires an unlocked vault
 * exactly as adding a line by hand does.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const CALLBACK_PATH = '/oauth/hdtilt/callback';
export const CONNECT_PATH = '/api/hdtilt/connect';
export const OAUTH_COOKIE = 'tw_ht_oauth';
export const OAUTH_COOKIE_PATH = '/'; // connect starts at /api, callback lands at /oauth
export const OAUTH_COOKIE_MAX_AGE = 600;
export const SETTINGS_PATH = '/settings';
const DEFAULT_ISSUER = 'https://hdtilt.com';

/**
 * Null when not configured (feature off). clientId defaults to the id this site
 * is registered under in hdtilt; no secret, because a public PKCE client proves
 * itself with the verifier and a redirect locked to its own domain.
 */
export function hdtiltConfig(env = process.env) {
  if ((env.HDTILT_CONNECT ?? '1') === '0') return null;
  const issuer = (env.HDTILT_URL || DEFAULT_ISSUER).replace(/\/+$/, '');
  const clientId = (env.HDTILT_CLIENT_ID || 'genrewatch-web').trim();
  const siteUrl = (env.SITE_URL || 'https://genrewatch.com').replace(/\/+$/, '');
  if (!clientId) return null;
  return { issuer, clientId, siteUrl };
}

export const redirectUri = (cfg) => cfg.siteUrl + CALLBACK_PATH;

const b64url = (buf) => buf.toString('base64url');
const randomToken = (n = 24) => b64url(randomBytes(n));

/** PKCE S256: verifier is kept in the cookie, challenge travels to hdtilt. */
export function pkce() {
  const verifier = randomToken(32);
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

const hasControlChar = (v) =>
  [...v].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);

/** Same-site paths only; anything else falls back to settings. */
export function safeNext(next) {
  if (typeof next !== 'string' || !next.startsWith('/') || next.length > 500) return SETTINGS_PATH;
  if (/^\/[\\/]/.test(next) || next.includes('\\') || hasControlChar(next)) return SETTINGS_PATH;
  return next;
}

export function newPendingAuth(next) {
  const { verifier, challenge } = pkce();
  return { state: randomToken(24), verifier, next: safeNext(next), challenge };
}

export function encodePending(p) {
  return Buffer.from(JSON.stringify({ s: p.state, v: p.verifier, r: p.next })).toString(
    'base64url',
  );
}

export function decodePending(raw) {
  if (!raw) return null;
  try {
    const o = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!o || typeof o.s !== 'string' || typeof o.v !== 'string') return null;
    return { state: o.s, verifier: o.v, next: safeNext(o.r) };
  } catch {
    return null;
  }
}

export function stateMatches(expected, got) {
  if (typeof expected !== 'string' || typeof got !== 'string' || expected.length !== got.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(expected), Buffer.from(got));
}

export function authorizeUrl(cfg, p) {
  const u = new URL(`${cfg.issuer}/oauth/authorize`);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', cfg.clientId);
  u.searchParams.set('redirect_uri', redirectUri(cfg));
  u.searchParams.set('state', p.state);
  u.searchParams.set('code_challenge', p.challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  // No scope param: hdtilt defines no scopes (it rejects an unknown one with
  // "unknown scope"), and the token grants the owner their own /api/library
  // regardless -- same as the hdtilt CLI, which sends none.
  return u.toString();
}

const UA = { 'user-agent': 'tipoffwatch (+https://tipoffwatch.com)' };

/** Exchange the authorization code for tokens (public client: no secret). */
export async function exchangeCode(cfg, code, verifier) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(cfg),
    client_id: cfg.clientId,
    code_verifier: verifier,
  });
  const r = await fetch(`${cfg.issuer}/oauth/token`, {
    method: 'POST',
    headers: {
      ...UA,
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`hdtilt token exchange failed (${r.status})`);
  return r.json();
}

/** Trade a refresh token for a fresh access token when the old one lapses. */
export async function refreshAccess(cfg, refreshToken) {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: cfg.clientId,
  });
  const r = await fetch(`${cfg.issuer}/oauth/token`, {
    method: 'POST',
    headers: {
      ...UA,
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`hdtilt token refresh failed (${r.status})`);
  return r.json();
}

/** The reader's library: { version, data: { playlists:[{id,name,source}], ... } }. */
export async function fetchLibrary(cfg, accessToken) {
  const r = await fetch(`${cfg.issuer}/api/library`, {
    headers: { ...UA, authorization: `Bearer ${accessToken}`, accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (r.status === 401)
    throw Object.assign(new Error('hdtilt session expired'), { code: 'expired' });
  if (!r.ok) throw new Error(`hdtilt library read failed (${r.status})`);
  return r.json();
}

/** Revoke the stored access token at hdtilt (best effort). */
export async function revoke(cfg, token) {
  if (!token) return;
  await fetch(`${cfg.issuer}/oauth/revoke`, {
    method: 'POST',
    headers: { ...UA, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token, client_id: cfg.clientId }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {});
}

/** Seconds-since-epoch expiry from an `expires_in`, with a small safety margin. */
export const expiryFrom = (expiresIn) =>
  Number.isFinite(Number(expiresIn)) ? Date.now() + (Number(expiresIn) - 60) * 1000 : null;
