-- Connect hdtilt: a reader links their hdtilt.com account (OAuth 2.1 + PKCE) and
-- this site mirrors their hdtilt library as playlists. One hdtilt account per
-- reader.
--
-- access_token / refresh_token are hdtilt `ht_*` tokens, sealed under the
-- reader's key vault (AES-256-GCM, packages/auth) exactly like a provider line,
-- because the library behind them carries provider logins. expires_at is the
-- access token's own expiry (ms since epoch) so a refresh happens before a pull.
create table if not exists hdtilt_accounts (
  user_id uuid primary key references users (id) on delete cascade,
  access_token text not null,
  refresh_token text,
  expires_at bigint,
  library_version text,
  connected_at timestamptz not null default now(),
  last_synced_at timestamptz
);
