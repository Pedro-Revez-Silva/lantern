# Samsung Library search, filters and sort

The Samsung TV **Library** page searches, filters and sorts the catalogue with
the same server fields the web Library uses. It calls only the existing
`GET /api/catalogue` and `GET /api/catalogue/facets`. There are no new routes,
schema, permissions or matching rules: the server does all matching and
ordering, and applies each profile's age limit. The TV never filters, sorts or
recomputes results, never scans a library and never calls a metadata provider.

Code: `library()` and `libraryFilters()` in `clients/tizen/main.ts`, with the
browser-safe helpers in `clients/tizen/library.ts`. Tests:
`tests/tizen-library.test.ts` (helper `tests/helpers/tizen-library.ts`).

## The Library page

- **Default.** With nothing applied, the TV sends the plain `GET catalogue`, as
  before: every title the profile can see, newest release year first, then by
  name.
- **Search your library** and **Search** send `q`. The server matches title
  names and descriptions, ignoring case. The TV trims spaces from the start and
  end and sends at most 200 characters.
- **Filters and sort** opens the filters page (below).
- A status line reads `Showing: …` with the applied criteria, for example
  `Showing: Search “lighthouse” · Films only · Genre: Drama · Title A–Z`.
- **Clear search** (shown when a search is applied) keeps the filters.
  **Clear filters and sort** (shown when a filter or a non-default sort is
  applied) keeps the search. Each sends one request straight away.
- Results are the usual title cards in the server's order, with a title count.
  OK on a card opens the normal title details. Browsing never plays, saves
  progress or history, requests, favourites or changes a list.

## Query contract

Only fields that differ from the default are sent, through `URLSearchParams`.

| TV choice                                    | Query field             | Server meaning                                                              |
| -------------------------------------------- | ----------------------- | --------------------------------------------------------------------------- |
| Search                                       | `q=<text>`              | Name or description contains the text, ignoring case.                       |
| Type · Films only / Series only              | `kind=movie` / `series` | Films and series is the default (`all`, not sent).                          |
| Availability · Media on this server          | `available=true`        | Lantern can read the film's file, or at least one episode file, right now.  |
| Favourites · Favourites only                 | `favorite=true`         | This profile's favourites.                                                  |
| Viewing state · Marked watched               | `watched=watched`       | The film, or every known episode of the series, is recorded as watched.     |
| Viewing state · Not marked watched           | `watched=unwatched`     | Not recorded as fully watched. Includes titles started or partly watched.   |
| Viewing state · In progress                  | `watched=progress`      | A saved position part-way through, not marked watched.                      |
| Genre · `<name>`                             | `genre=<name>`          | From the facets' `genres`.                                                  |
| Release year · `<year>`                      | `year=<year>`           | From the facets' `years`.                                                   |
| Media library · `<name>`                     | `sourceLibrary=<id>`    | The configured library ID from the facets' `libraries`. Present files only. |
| Catalogued files · Has a catalogued file     | `library=true`          | Any catalogued file row, **including files Lantern can no longer find**.    |
| Sort · Oldest release year first / Title A–Z | `sort=oldest` / `name`  | Newest release year first is the default (`newest`, not sent).              |

- **Newest and oldest** follow the release year, not when a title was added.
- **Media on this server** is not a playback check: it does not verify
  decoding, audio or subtitle languages.
- **Has a catalogued file** is not the same as media on this server: a title
  whose only file is missing still matches. The web Library page always sends
  it; the TV offers it as an explicit choice and keeps its default unchanged.
- **Not marked watched** does not mean never watched.
- Media libraries show only their names (and `offline right now` when the
  server reports them offline). IDs are sent; paths and provider settings are
  never shown or sent.

## Filters and sort page

The page lists one button per criterion with the current choice, for example
`Genre · Drama`. OK opens a short list of choices; the current one reads
`· Selected`. Choosing one returns to the list with focus on that criterion.
There are no native select controls, so the remote never gets stuck in one.

- **Drafts.** Choices change nothing until **Apply filters**, which sends one
  request and returns to the Library. **Cancel**, or Back on the remote,
  discards the draft. Back on a choice list returns to the criteria list.
- **Reset choices to defaults** resets the draft (not the search); Apply sends
  it.
- `Applied now: …` and `Your choices: …` show both sets of criteria.
- **Facets.** Genre, release year and media library choices come only from
  `GET catalogue/facets` for this profile. While they load, the page says
  `Loading genres, release years and media libraries…`; the other criteria
  stay usable, and genre, year and library lists offer only "any" and the
  current choice. A failure or an unreadable reply says so with **Retry
  loading choices**. It is never shown as "no genres".
- **No longer listed.** A selected genre, year or library that the latest
  facets do not list stays selected, reads `· no longer listed`, and the page
  says `Some choices are no longer listed for <profile>. They still apply until
you change them.` It is never dropped or widened silently. A media library
  removed from the server makes the catalogue request fail (`Unknown
library.`), shown as a failure with the criteria kept.

## State

- Applied criteria stay for the profile visit: Back from title details, the
  menu **Library** button and Back from other pages keep them.
- Choosing a profile (even the same one again), disconnecting the TV or
  restarting the app starts from the default Library. Facets and drafts are
  never kept between visits to the filters page.

## Loading, failures and late replies

- **Loading** shows `Loading library…`; it is never shown as no matches.
- **Failed load** (network, server error, or a body that is not JSON) shows
  the server's message, `Lantern could not load the library. Your search and
filters are kept.` and **Retry** (focused), which repeats the same criteria.
- **Unreadable reply** (not a list, or any entry without an ID, name, kind or
  year) shows `Lantern could not read the library reply. Your search and
filters are kept.` with **Retry**. One bad entry makes the whole reply
  unreadable, never a shorter list.
- **Empty** says `No titles match this search and these filters for
<profile>.` (or `No titles in the library for <profile> yet.` by default).
- Every request names its profile explicitly and belongs to the page, profile
  and load that sent it. A reply that resolves or rejects after Back, another
  page, a newer search or a profile switch is dropped. A Search or Apply press
  sends one request; its button stays disabled until the reply.

## Not covered

API-backed happy-dom tests cover full query contracts, malformed replies and
late-result isolation. Independent source review and browser acceptance used
the actual current client compiled for Chromium 85 against the accepted
production API image. Every filter dimension, representative combinations,
Apply/Cancel/Clear, details return, stale-choice retention, Child privacy and
real network-error Retry passed, with no verified defect. Protected state,
four media hashes and two missing-file states matched each baseline; the
genre retirement was deliberate fixture setup. Owned tabs and the exact
acceptance environment were removed. Evidence: `tizen-library-browser-qa.md`
under `/path/to/reports/`.

Desktop Chromium ran a Chromium-85-targeted bundle. Physical Samsung, its
Tizen engine, AVPlay, decoded playback and browser timing stress remain
untested.
