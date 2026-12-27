-- Tag each playlist mirrored from an hdtilt library with the hdtilt playlist id it
-- came from, so a re-sync matches the same row by a stable id rather than by label.
--
-- Matching by label alone meant a reader who renamed an hdtilt-pulled line, or a
-- library whose entry was renamed upstream, got a duplicate on the next pull instead
-- of an update. The id is stable across renames; the label is not. bittorrented
-- already tags its rows this way -- this brings genrewatch in line.
--
-- Nullable on purpose: a manually-added line has no hdtilt id and stays null, which
-- is also what tells the two apart in the UI. The partial index covers the lookup
-- "this reader's row for this hdtilt id" and skips the manual rows entirely.
alter table user_playlists add column if not exists hdtilt_id text;

create index if not exists idx_user_playlists_hdtilt
  on user_playlists (user_id, hdtilt_id)
  where hdtilt_id is not null;
