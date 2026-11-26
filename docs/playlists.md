# Playlists

A playlist is an ordered list of films and single episodes that belongs to one profile. It is
private: no other profile, household or administrator view lists it, and every read is filtered by
the profile's current age and library limits.

## What a playlist holds

- Entries are films or single episodes. A whole series is never an entry, and an episode must belong
  to the title it is filed under.
- The same film or episode can appear more than once; each occurrence is its own entry with its own
  identifier.
- Order is explicit. Moving an entry places it before another visible entry or at the end; hidden
  entries keep their relative place.
- An entry the profile cannot see (age limit, library limit, or an episode whose files are all
  outside the profile's libraries) is left out of the list, the count and the positions. It cannot be
  addressed by its identifier, so nothing about it leaks.
- Limits: 200 playlists per profile, 1000 entries per playlist, names up to 100 characters and
  descriptions up to 1000.

## Playing

Each entry has a Play control that opens the ordinary player for that one film or episode. Lantern
does not play a playlist through: there is no Play all, shuffle, queue or continue-to-next-entry. The player's
own series behaviour (offering the next episode of the same series) is unchanged and is not a
playlist feature.

## API (active profile; same-origin request headers as the rest of the native API)

| Method and path                                   | Body                                  | Result              |
| ------------------------------------------------- | ------------------------------------- | ------------------- |
| `GET /api/playlists`                              |                                       | `PlaylistSummary[]` |
| `POST /api/playlists`                             | `{name, description?}`                | `201 Playlist`      |
| `GET /api/playlists/:id`                          |                                       | `Playlist`          |
| `POST /api/playlists/:id`                         | `{name, description, revision}`       | `Playlist` (rename) |
| `POST /api/playlists/:id/delete`                  | `{revision}`                          | `{deleted: true}`   |
| `POST /api/playlists/:id/entries`                 | `{titleId, episodeId?, revision}`     | `Playlist` (append) |
| `POST /api/playlists/:id/entries/:entryId/remove` | `{revision}`                          | `Playlist`          |
| `POST /api/playlists/:id/entries/:entryId/move`   | `{before: entryId \| null, revision}` | `Playlist`          |

`PlaylistSummary` is `{id, name, description, count, revision, updatedAt}`. `Playlist` adds
`entries: [{id, position, title, episode}]`, where:

- `title` is `{id, name, kind, year, ageRating, poster, backdrop, available}`;
- `episode` is `{id, name, season, number, available}`, or `null` for a film.

An entry never carries the full title record: no sibling episodes, seasons or next-episode state. A
profile therefore cannot learn about episodes its limits hide through a visible episode of the same
series. For an episode entry, `available` describes that episode.

Every change needs the current `revision` and answers `409` when the playlist changed since it was
read. Another profile's playlist, a hidden entry and an unknown identifier all answer `404`. Other
methods answer `405`; malformed bodies `400`.

## Storage

New tables `playlists` and `playlist_entries`, created on first use and carried by backup and
restore like the rest of the database. No existing table, column or API changes.

## Web

"Your playlists" appears under Watch later when the profile has at least one playlist: open a
playlist, play an entry, move entries up or down, remove one, rename or delete the playlist. Adding
entries from a title page is not part of this slice; the API supports it.
