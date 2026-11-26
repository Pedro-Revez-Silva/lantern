# Watch later from Seerr (S3b)

Settings → **Move from Seerr** → **Watch later from Seerr** brings each linked person's Seerr watchlist into their Lantern **Watch later**. It is separate from moving requests: it adds nothing to requests, likes or recommendations' request signal, and it never searches, downloads or notifies.

Code: `src/server/seerr-watchlist.ts` (workflow, plan, ownership, routes), `sourceWatchlistPage` in `seerr-migration-source.ts`, `src/lib/seerr-watchlist.ts`, `src/components/seerr-watchlist.tsx`. Tests: `tests/seerr-watchlist.test.ts`.

## Source

Seerr v3.5.1 `GET /api/v1/user/:id/watchlist?page=N` with the existing API key: 20 per page, `results[].tmdbId` plus `mediaType`. Seerr answers from its stored watchlist and, if that is empty, from Plex using its own stored Plex token. Lantern never sees or keeps that token. A list served from Plex is shown as such; if Plex fails, Seerr answers an error, which Lantern treats as an error, never as an empty list. `/discover/watchlist` is not used, because it is the caller's own list. Lantern never writes to Seerr.

## Who is read

Only Seerr people already linked by a move from Seerr, through the exact link `('seerr', instance, 'user', id) → profile`. That includes households and profiles created by that move. Nothing is matched by name, e-mail or Plex id.

The profile needs no request permission. A person whose profile or household is turned off or in the demo household, or whose link now points elsewhere, is not changed.

## Reading

- Pages are read in order, at most 50 pages (1,000 titles) per person and 200 people per move. A larger list is refused for that person, never cut short.
- Every page must agree on the total, and the titles read plus unreadable and duplicate entries must add up to it. Otherwise that person's list is read again, up to 3 times, and then left unchanged as **unreadable**.
- A Seerr error stops the step without writing anything; running the same step again retries it.
- Unreadable entries and duplicates are counted and shown per person.
- When a person owns entries from an earlier move, their list is read completely twice, and the two reads must agree exactly: totals, counts and every typed entry. Otherwise the list is read again, at most 3 times, before being left unchanged. That is at most 400 page reads per person.

## Plan and review

Each entry is matched by its exact TMDB id and type, so a film and a series with the same number are different titles. Outcomes:

- will be added;
- already on their Watch later, kept as it is;
- brought across earlier and still there;
- their own choice in Lantern is kept;
- Lantern does not have this title;
- several Lantern titles claim it;
- not classified for their age limit;
- outside their libraries.

A title that left their Seerr watchlist is removed from Watch later only if an earlier move added it, nobody changed it in Lantern since, and this person's list was read completely twice in agreement with no unreadable or duplicate entries. Otherwise it is kept and shown as **not found, but the whole list could not be confirmed**.

By default Lantern does not create titles for watchlists. Titles it does not have are listed one by one, and the move then reports that it is not a complete replacement. The option below changes that.

## Adding titles Lantern doesn’t have (optional)

Starting with **Also add details for titles Lantern doesn’t have yet** (`POST …/watchlists {createTitles: true}`) adds a **describe** phase between reading and review. Without it, nothing below happens and the move is exactly as described above.

- Every exact typed title (film or series plus TMDB id) that a readable person's list holds and Lantern does not have is described from Seerr once, with `GET api/v1/movie/:id` or `api/v1/tv/:id`, ten per step and at most 1,000 per move. Titles beyond 1,000 are listed one by one as not added. A title that Lantern gains in the meantime is not read.
- The classification country (`LANTERN_METADATA_COUNTRY`, default `PT`) is fixed when the move starts and shown in the review. If it changes, the move stops.
- The review lists each title that will be created, under **Changes**, and states that their details will be added to Lantern's catalogue. Confirming says so explicitly.
- Applying creates each title once, natively and without any link back to Seerr:
  - the title row, its `title_metadata` (with TMDB as the provider, so later refreshes use the TMDB path), and the seasons of a series without episodes;
  - its IMDb id and, for a series, a valid TVDB id in `titles.external_ids`.
  - The title is put on Watch later for each person it was reviewed for, with ordinary ownership.
  - The title has no file and stays unavailable until a file is indexed. Nothing is requested, held, searched or downloaded.
- Provenance is kept in `seerr_watchlist_creation_events`.
- Precise outcomes when a title is not created:
  - Seerr no longer has it (404);
  - Seerr's description could not be checked (it does not validate, its id differs, or its film title or series name is empty or blank, or a series lists the same season number twice);
  - Seerr marks it adult;
  - another Lantern title already has its IMDb id, or the same TVDB id for a series, or another title in the same move claims the same IMDb or TVDB id (both are then left out);
  - it is not classified for that person's age limit at the fixed country;
  - it is over the 1,000-title limit;
  - an administrator left it out.

  Each keeps the move from being a complete replacement.

- A Seerr error while describing stops the step without writing anything, with the usual message, and running the step again retries it.
  - When the same title fails with a Seerr server error twice in a row, an administrator can **Continue without this title** (`POST …/watchlists/:id/titles/:kind/:tmdbId/leave-out {acknowledge: true, revision}`).
  - The title is then listed as left out. A different kind of failure, or a successful read, resets the count, including a successful read in a step that later fails on another title. If Lantern cannot record a failure, the step still answers with Seerr's error.
- Applying checks each title again in the same transaction:
  - If Lantern has gained the title from anywhere other than this move, the entry is **Changed in Lantern after the review** and Lantern's own title is left untouched.
  - The same applies when the person, their profile facts or the country changed.
  - A title this move already created for one person is reused for the next.

The review digest covers the configuration, the instance, every person's link, profile facts, counts and source, and every entry's outcome and title. Confirming again with the same digest is a duplicate; anything changed means reviewing again.

Applying rechecks each person and title in its own transaction. A change since the review (link, profile, age, libraries, the title, Watch later itself) leaves that entry unchanged, shown as **Changed in Lantern after the review**.

## Ownership

`seerr_watch_later_ownership` records which Watch later entries a move added, for which Seerr person and item, with the sequence number of the moment it took them.

Native changes are recorded by `src/server/watch-later-ledger.ts`, which creates only its own `watch_later_native_events` table. Every change a person makes to Watch later in Lantern, through the title page or the list toggle, is recorded in `watch_later_native_events` and releases any ownership of that title for that profile. That covers adding, removing and saving again something already saved. Ordering uses that sequence, never clock time, so changes in the same millisecond are ordered correctly.

A released title is never added again or removed by a later move. Changes recorded for a series that was later consolidated into another count for the surviving series. A native change before any move also means Lantern leaves that title to the person.

## Consolidated titles

Title consolidation moves this feature's ownership to the surviving series, so a series brought across can still be consolidated. Review records are kept as history. Entries are matched through `title_redirects`, so identities that now point to one surviving title are not reported as conflicts.

An entry brought across before its title was consolidated is never removed by a later move. It is kept and shown as **combined with another title**, because the surviving entry may also hold a person's own choice.

## Completeness

A finished move reports **every listed title is on Watch later, except titles their person changed in Lantern** only when nothing was left out. That means no title missing from Lantern, no conflict, no age or library refusal, no unconfirmed or combined entry, no refused person and no change since the review. Otherwise each entry is listed with its reason. Applying also compares each person's reviewed profile facts (household, age limit, permissions, library scope); any change leaves that person's entries unchanged.

## Effects

Only `watchlist` rows and this feature's own tables change. No interests, request decisions or events, import holds, jobs, downloads, notifications, viewing history or progress are written.

Watch later entries are ordinary Lantern data. They stay visible when Seerr is disconnected, and they travel with backups. Restoring a backup marks an unfinished watchlist move stale.

## Contracts

All additive:

- Routes under `/api/manage/seerr-migration/watchlists` (native administrator only): `GET`, `POST {}`, `GET :id`, `GET :id/items?filter=add|refused|all&offset=`, `POST :id/steps {step}`, `POST :id/confirm {digest, acknowledge: true}`, `POST :id/cancel {}`.
- New tables: `seerr_watchlist_moves`, `seerr_watchlist_steps`, `seerr_watchlist_people`, `seerr_watchlist_items`, `seerr_watch_later_ownership` and `watch_later_native_events`.
- Adding titles (optional): the start body `{createTitles: true}`; the `create_titles` and `country` columns on `seerr_watchlist_moves`; the tables `seerr_watchlist_titles` and `seerr_watchlist_creation_events`; the route `POST :id/titles/:kind/:tmdbId/leave-out`; the outcomes `create`, `created`, `title-missing-in-seerr`, `title-unreadable`, `title-adult`, `title-identity-conflict`, `title-over-limit` and `title-source-error`; and the view fields `createTitles`, `country` and `titles`, present only on such moves. Moves without the option, their views and their digests are unchanged.
- The `seerrGet` allowlist adds `api/v1/user/:id/watchlist`.
- Request moves, their routes and digests are unchanged.
- Shared hook, applied by the root owner: `title-consolidation.ts` moves `seerr_watch_later_ownership.title_id` with the other moved tables and skips `seerr_watchlist_items` as review history.

Shared hooks, applied by the root owner:

- `collections.ts` `setWatchLater` and the `list` toggle in `http.ts` call `recordNativeWatchLater` inside their transactions;
- `operations.ts` restore marks active watchlist moves stale.
