# Samsung watched and unwatched controls

On the Samsung TV app, a profile can mark a film, a single known episode, or a
whole series as watched or unwatched, using the same rules as the web client.
It uses the existing `POST /api/watched/:titleId` route and `GET
/api/titles/:id`. There are no new routes, schema or permissions. The server
still enforces profile ownership, title access, age limits, the
complete-series rule and manual history.

## Where it is

Every film and series the current profile can open has **Watched status** on
its details page, including titles with no files. The button also shows a
short summary, for example _Watched status · In progress · resume at 6:40_ or
_Watched status · 1 of 3 episodes watched_. Nothing on these pages plays,
requests, downloads or loads provider metadata.

## What the status says

- **Film:** _Watched_, _In progress · resume at m:ss_ or _Not marked watched_.
  A film with no file is labelled _No playable file_.
- **Series:** how many known episodes are watched and how many are in
  progress, then every known episode with its full identity (season name, so
  _Specials_ for season 0, episode number and name), its status, and _No
  file_ when it has no file.
- The page says the status belongs to this profile only. It also says that
  _Not marked watched_ is only what Lantern has saved. It does not prove the
  title was never watched, for example somewhere else or before Lantern.

## Changes

Each change is an explicit **Mark watched** or **Mark unwatched** (for a whole
series, **Mark entire series watched** / **Mark entire series unwatched**).
It is never a toggle worked out from a guessed state.

- A change that would do nothing is disabled, and a line on the page says
  why. **Mark unwatched** is offered when an item is watched or has a resume
  point. An item that is in progress can be reset without marking it watched
  first.
- **Episodes:** each known episode row opens a page for that episode,
  including unavailable episodes and Specials. A request names exactly one
  `episodeId`.
- **Entire series:** offered only when every known season's details are
  loaded and every season's episode count is complete. This is the web rule,
  applied in both directions. Otherwise the page lists each incomplete season
  (for example _Season 2: 0 of 2 episodes known_) and says to load its details
  from the title details page first. Individual known episodes stay usable.
  The TV never loads details or invents episodes on its own. A series with so
  many episodes that the reviewed list would exceed the request size limit
  (about 400 typical IDs, at most 1000) is not offered as a whole series on
  the TV. Its individual episodes are.

### Review and confirmation

1. When you press a change, the TV reads the title again. If the item's
   status, the episode identities or the whole-series episode list changed,
   the page shows the latest status and says nothing was changed.
2. The confirmation opens with **Keep current status** focused. It names the
   profile and the exact film, episode identity, or episode count (Specials
   included), and a whole series lists every episode it covers. It explains
   that marking unwatched resets resume points (a whole-series reset starts
   the series from the beginning). It says the change is recorded in the
   profile's viewing history as a change made by hand, not as playback, and
   adds no watch time. It also says that media files, requests, the list,
   favourites, collections, recommendation feedback, earlier viewing history
   and other profiles are not changed.
3. **Keep current status** or Back writes nothing.
4. Confirming removes **Keep current status**, because a sent change cannot
   be cancelled. The TV reads the title again and sends only if it still
   matches what was confirmed. Repeated presses send one request.

A whole-series request sends the reviewed episode IDs as `reviewedEpisodeIds`
(see below), so the server refuses it if episodes were added in the
meantime. It is never widened to cover new episodes.

### Outcomes

- **Saved:** the reply `{ok:true}` is only an acknowledgement. The TV
  reloads the title and draws only that fresh status.
- **Refused** (a 4xx with a message): the page says the change was not
  applied.
- **Unknown:** a transport failure, a 5xx, or an unreadable success reply may
  follow a real save. The page shows the last confirmed status, labelled
  _Last confirmed_, and says the change may or may not have been applied.
  Changes are disabled. It offers **Retry** with the same change and
  **Reload status**. Retry reads the title first. If the status moved, it
  shows the latest status and sends nothing. Otherwise it sends the
  identical body. A refused retry keeps the earlier outcome unconfirmed. The
  server treats a change that is already applied as a no-op, so a retry never
  duplicates manual history.
- **Acknowledged, but the reload failed:** the page says the change was
  accepted, shows the pre-change status as _Last confirmed_ and offers only
  **Reload status**.
- Every load and save is tied to the page and profile that started it.
  Results, failures and messages for a page or profile that is no longer
  shown are discarded. Leaving with Back after sending can still leave the
  original profile's change applied. Nothing is redrawn elsewhere.

## Server contract

`POST /api/watched/:titleId` with JSON
`{ watched: boolean, episodeId?: string, reviewedEpisodeIds?: string[] }`
returns `{ ok: true }`.

- The profile is checked again after the request body arrives
  (`checkedProfile()`). If the profile was switched on that device session,
  disabled, or had its content limit lowered below the title's rating while
  the body was in transit, the request is refused (409, 403 or 404) and
  writes neither progress nor manual history.
- `reviewedEpisodeIds` is optional. Callers that leave it out, including the
  web client, behave as before. When it is present it must hold 1–1000
  unique, non-empty IDs (each up to 200 characters). It applies only to a
  whole series, so it cannot be combined with `episodeId` or used on a film
  (400). Inside the write transaction, the server compares it with the
  series' current episode IDs, in any order. Any missing or extra ID is
  refused with 409 before anything is written. The existing rule still
  applies too: marking a whole series watched needs complete season details.
- Title access, the complete-series check, the scope check and the writes all
  run in one `BEGIN IMMEDIATE` transaction, so a refusal leaves nothing
  partly applied.
- History is unchanged. Each meaningful change adds one `source='manual'`
  row in `viewing_sessions` (watched or unwatched), with no play count or
  watch time. A whole-series reset still works through the episodes in
  reverse, so the series starts from the beginning. Repeating an applied
  change is a no-op. Existing playback rows, imported history and files are
  never deleted.

## Limits

- The reviewed-scope guard covers only the episode list of a whole-series
  change. There is no general revision check. Playback progress saved at the
  same moment (on this or another device) can still change the item between
  the TV's last re-read and the write. The explicit `watched` value is then
  applied as sent.
- The 16 KiB request body limit caps how many episode IDs a whole-series
  change can carry. Larger series are changed per episode on the TV.
- Loading missing season details stays on the title details page.

Tests: `tests/tizen-watched.test.ts`.

Independent API/history review found no verified findings after 23 handler
checks and all eight watched regressions. The reproducible probe and limits are
recorded in the review report referenced by [verification](verification.md).
Final-bundle browser acceptance also passed film, fileless, episode and bulk
controls, safe confirmations and stale-scope refusal. Nine intended manual rows
were added while original playback, peer/saved state and media bytes were
preserved. Its exact environment and tabs were removed. Input was mixed
browser/remote; physical Samsung, AVPlay, decoding and browser timing stress
remain untested.
