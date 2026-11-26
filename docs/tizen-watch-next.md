# Samsung Watch next

The Samsung TV app has a **Watch next** page with the same three lists as the
web Home shelves: what the profile is part-way through, the next episode of
series it has started, and its requests that are ready. It uses only the
existing `GET /api/feed` (`continuing`, `nextUp` and `ready`). There are no new
routes, schema, permissions or selection rules. The server still decides every
episode, availability, request state, watch history, title access and age
limit. The TV never recomputes them and never calls a metadata provider.

## The page

Choose **Watch next** in the TV menu (after **Library**). The page loads the
feed for the current profile and shows three sections, each as the usual title
cards in the server's order:

| Section               | Feed list    | Card caption                                                                                                                                                                                            |
| --------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Continue watching** | `continuing` | Film: `2026 · Film · Resume · saved at 5:00 of 20:00`. Series: the exact episode the server named in `playEpisodeId`, for example `Season 1 · Episode 1 · Dark one · Resume · saved at 10:00 of 25:00`. |
| **Next episodes**     | `nextUp`     | The exact episode in `playEpisodeId`, for example `Next: Season 1 · Episode 2 · Two`, with its saved position if it has one.                                                                            |
| **Ready requests**    | `ready`      | Film: `2023 · Film · Request ready`. Series: the exact episode in `requestEpisodeId`, for example `Request ready · Specials · Episode 1 · Bonus`.                                                       |

- **Ready requests** leaves out titles already under Continue watching or Next
  episodes, as the web Home does. Nothing else is filtered or reordered.
- An episode is named only when the server gave its ID and that episode, with
  a file, is in the reply. Otherwise the card says `Series · Open details to
choose an episode`. The TV never guesses a playable episode.
- "Saved at" is the last position playback reported. It is not time watched.
  "Request ready" means the requested media is on this server. It does not
  check audio, subtitle or caption languages.
- The page shows what the server returned. It does not page or claim the lists
  are complete.

## Remote use

- Focus starts on the first card. Left/Right move between neighboring cards;
  Up/Down move between rows and sections toward **Reload Watch next**.
- OK on a card opens the normal title details. Watch next itself never plays,
  requests or changes anything; play, resume and episode choice stay on the
  details page. Back from details follows the existing Library behaviour.
- Back on Watch next returns to the Library.

## Loading, empty and failure

- **Loading:** the page says `Loading Watch next…`.
- **Empty:** when all three lists are empty, the page says there is nothing to
  pick up for that profile right now, with **Reload Watch next** focused. When
  only some lists are empty, their sections stay and say so (for example `No
next episodes waiting.`).
- **Failed load:** a network failure, a server error or a body that is not
  JSON shows the server's message (or the transport error), `Lantern could not
load Watch next.`, **Retry** (focused) and **Back**. It is never shown as an
  empty list.
- **Unreadable reply:** a JSON reply without all three lists, or with an entry
  that has no ID, name, kind, episodes or seasons, shows `Lantern could not
read Watch next. Nothing was changed.` with **Retry** and **Back**. One bad
  entry makes the whole reply unreadable, never a shorter list.
- **Reload Watch next** fetches the feed again, so new progress, a finished
  film or a completed request shows up without leaving the page.

## Profiles and late replies

Every feed request names the profile that opened the page. A reply, success or
failure, is shown only while that same page and profile are still on screen.
After Back, another page or a profile switch, a late reply is dropped: it
neither fills the new page nor leaves an error message behind. Age limits are
applied by the server, so a limited profile never sees titles above its limit,
and each profile sees only its own progress and requests.

## Not covered

API-backed happy-dom tests cover timing, malformed replies and state isolation.
Independent browser acceptance used the actual current client compiled for
Chromium 85 against the accepted production API image. Pairing, captions,
deduplication, remote navigation, details, profile/age isolation, empty/reload
and real connection-failure Retry passed. Protected state and all 12 synthetic
media hashes matched each baseline; a deliberate fixture-only progress change
verified Reload. No reproducible defect was found. The assigned environment
and owned tabs were removed. Evidence: `tizen-watch-next-browser-qa.md` under
`/path/to/reports/`.

No physical Samsung TV, AVPlay, KeyManager or decoded playback was exercised.
Desktop Chromium ran a Chromium-85-targeted bundle; this is not proof of a
specific TV engine or firmware.

## Tests

`tests/tizen-watch-next.test.ts` (helper `tests/helpers/tizen-watch-next.ts`)
covers server order, resume, next and ready captions with exact episode IDs,
ready deduplication, reload after progress and request changes, empty, failed
and unreadable replies, missing episode IDs, age limits and profile isolation,
late successes and failures after Back or a profile switch, and that browsing
sends no writes or playback requests and leaves progress, manual and playback
history, files, requests, lists, favourites, feedback, collections and other
profiles unchanged.
