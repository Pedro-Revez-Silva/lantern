# Bounded catalogue browsing

The web Library and Discover screens request at most 48 cards per page. Filters start at the first page; Previous page and Next page navigate within the filtered result. A failed page has an explicit retry. A response from an older search never replaces the current search. If the catalogue shrinks past the current offset, First page returns to the current results.

`GET /api/catalogue/page` uses the existing signed-in profile and content restrictions. It accepts the catalogue filters `q`, `kind`, `available`, `genre`, `favorite`, `watched`, `sort`, `year`, `library`, `sourceLibrary`, plus `offset` and `limit`. Offset defaults to 0 (maximum 1000000). Limit defaults to 48 and accepts 1–60. Page numbers must be canonical nonnegative decimal integers. Duplicate or unknown parameters are refused with 400. Requests cannot supply file paths.

The response is `{items, total, offset, limit}`. Items are `CatalogueCard` objects: `id`, `name`, `kind`, `year`, `genres`, `poster`, `backdrop`, `available`, `requested`, and `resumeProgress`. Resume progress is a fraction or null when there is no resumable selection. Cards link to the existing title-detail route, which still returns complete episode, subtitle and playback-selection details. Cards carry no media grant or playback permission.

Each page reads current filesystem availability through the existing whole-file, reviewed-range and multipart guards. Age restrictions and profile-specific progress, favourites and watchlists are checked for the current request. No catalogue response is cached across requests on the server. Catalogue changes between requests can change totals and page membership.

`GET /api/catalogue` retains its existing full-title array and filters for existing consumers. `GET /api/catalogue/facets` retains its response fields, computed from visible catalogue metadata without probing every episode. `GET /api/list` retains complete titles, resolving details only for titles on the current profile's watchlist.

## Web browsing flow and the viewer's place

Library (`/browse`) and Discover (`/discover`) keep their browsing state in the address. The optional search parameters are `q` (at most 200 characters), `kind` (`movie` or `series`), `genre`, `year`, `source` (a configured library id), `available` and `favorite` (`true`), `watched` (`unwatched`, `progress` or `watched`), `sort` (`oldest` or `name`) and `page` (from 2). Defaults are left out of the address, and unknown or invalid values are ignored rather than refused, so old links such as `/discover?q=…` keep working. The page turns the state into exactly the `GET /api/catalogue/page` request it made before, with `offset = (page − 1) × 48`. Typing in search, choosing a type, sort or filter replaces the current history entry and returns to the first page.

The toolbar shows search, the content type (All, Films, Series) and sort. Ready to watch, Favourites, viewing status, genre, release year and media library are in a Filters dialog, which opens as a bottom sheet on narrow screens. Each active filter is shown as a removable chip with Clear filters beside it. While the next page or filter result loads, the previous results stay visible, dimmed and marked busy, and paging is disabled. They are never kept across a profile, age-limit or account change, and an error replaces them with a Retry.

Cards opened from Home, Library, Discover or My list add `from` (`home`, `browse`, `discover` or `list`) to the title address. Only those four values are accepted. Anything else, including a full address, falls back to Library. The title page's Back link is named after that origin ("Back to Library"). If the viewer came straight from that screen in this tab, Back returns through browser history. Otherwise it opens the origin's last remembered address, or the origin's plain page for a deep link. Returning by this link or by the browser's Back restores the address (search, type, filters, sort and page), the scroll position and keyboard focus on the exact card that was opened. Restoring happens only on arrival back at the same browser history entry the card was opened from, once per visit to the title page. An ordinary later visit to the same address, or a new history branch at the same position, does not move focus. A search typed but not yet applied is kept when another filter changes. These places are kept in memory only, per profile, at most 24 at a time, and are never written to browser storage.

Home leads with a compact spotlight of the server's featured title: its real Resume, Play or Continue series action, the time left or next episode when known, and a progress bar for resumable titles. No video plays automatically. Continue watching, Next episodes, requests that are ready, recommendations and family rows follow, with selection unchanged. Artwork falls back in a fixed order. A poster card shows the poster, then the backdrop above the title, then a titled tile. A landscape card shows the backdrop, then the poster beside a tint, then a titled tile. An image that fails to load moves to the next step. A missing year, genre or overview is left out rather than replaced with filler.

The Content type control and the viewing-status control in the Filters dialog are radio groups from `@ui-sdk/react` (pinned at 0.1.0-beta.1). Left and Right change the choice. Up and Down leave the row for spatial keyboard and remote navigation instead of changing the selection. Spatial navigation skips keys the SDK has already handled, stays inside an open SDK dialog and returns to the last-focused card when moving back into a row. The SDK is used only by the web client. Native and Tizen clients are unchanged.

## Discover: watching versus requesting

Discover separates what the viewer can already watch from what they can request.

**Default view.** With an empty or whitespace-only search, Discover shows only titles that are **not in the library**:

- The provider grid ("Not in your library yet", TMDB trending) comes first.
- Below it come Lantern titles that have no library file, such as requested titles and catalogue-only metadata.
- Type, genre, year and other filters keep this missing-only rule. A filter on its own is not a search.

**Search.** A real search shows library and missing titles together:

- "In Lantern" lists local matches, each with its true status: In library, Partly in library, Not playable now, Requested or Request.
- "More to request" lists provider matches that are not already shown.

Clearing the search returns to the missing-only default at page 1. Previous search results are never kept on screen while the default view loads.

### Library membership

A title is in the library when it has at least one file row. This is the same rule as the native Library (`library=true`).

| Situation                      | Library state                                                                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Offline or missing file        | Still in the library, shown as "Not playable now"                                                                                                                              |
| Some episode files in a series | `partial`. A series is `complete` only when every catalogued episode has a file and every announced season (above 0) has at least its announced number of episodes with files. |
| Catalogue-only metadata        | `none`                                                                                                                                                                         |
| Requested but missing          | `none` with request status                                                                                                                                                     |

### Provider identity

A TMDB result is matched to a Lantern title only by exact identity of the same
kind:

- `title_metadata(kind, provider_id)`;
- `titles.external_ids.tmdb` on a title of that kind;
- for titles with no explicit link, a reviewed Jellyfin identity in
  `metadata_source_identities`. See `docs/metadata-sources.md`.

No name, year, filename or inode matching is used. Remakes stay separate, and
a movie and a series with the same numeric id stay separate.

Only titles visible to the current profile take part. A restricted profile
never sees, counts or borrows the status of a hidden title.

When several titles carry the same identity, the result opens the same title
as the catalogue card: the one in the library, else the one the profile
requested.

Discover builds an index of these links once per request, so each result is a
direct lookup, and it never contacts Jellyfin.

A provider result with no match is shown in one of two ways:

- **Not in library**, when every visible library title of that kind is matched.
- **Unmatched**, in its own group, "Not matched to your library yet", while
  some library titles of that kind are unmatched. Discover shows how many, and
  never claims these results are missing.

### API additions (all optional; existing requests behave as before)

- `GET /api/catalogue/page?library=missing` returns titles with no file row. It filters before paging, so `total` counts missing titles only. Discover's search uses `library=any`, which returns library and missing titles together. Both values show one card per exact identity, so visible titles sharing a same-kind TMDB identity become one card. That card is the title in the library, else the one the profile requested, else the newest, then by name and id. A missing title whose identity is owned by a visible library title is therefore not listed as missing. The existing values `true`, `false` and an absent parameter are unchanged and never merge.
- `CatalogueCard.library`: `none`, `partial` or `complete`.
- `Title.library`: the same three values.
- `GET /api/discovery?scope=missing` leaves out provider results proven to be in the library. Without `scope` every result is returned, as before.
- Each discovery result adds `library` (`null` when no visible title is linked) and `requested`. `titleId` remains the linked visible title.
- The discovery response adds `unlinkedLibrary`: the number of visible library titles of the requested kind with no explicit or recorded TMDB identity. An unmatched result has `library: null`; a result proven absent has `library: 'none'`.

Provider pages stay bounded. One provider page is fetched per view, and filtered pages can hold fewer than 20 results.

## Title details

**Header.** A full-width backdrop with left and bottom shading and no poster column. Over it:

- the back link and a status line (In your library, Partly in your library, Not playable right now, Requested or Not in your library);
- the title as text, and one line of facts: age classification, resolution, year, runtime or season count, and up to two genres;
- a short synopsis, clamped to three lines (four on phones). The scan placeholder text is never shown. When the stored overview is the placeholder, the provider overview is shown instead, without changing stored metadata;
- one labelled primary action (Play with the time left when resuming, Continue series, Choose an episode, Request or Track request), and the season request for series;
- four round icon actions beside it: **Watch later** (bookmark), **Like** (heart), **Watched** (check; for a series it opens the existing whole-series confirmation) and **More**. Each has an accessible name, `aria-pressed` for toggles, a 48 px target, a tooltip on hover or keyboard focus, and a short caption under the icon on touch screens. A short notice confirms each change.
- **More** opens a menu (a bottom sheet on phones) with Add to collection, Report a problem, Less like this and Hide from recommendations. Arrow keys, Home and End move through it. Escape or a tap on the backdrop closes it without activating anything underneath, and focus returns to More. Its dialogs belong to the action row, not the menu, so they stay open after the menu closes, and Escape closes only the dialog.

There is no profile privacy card and no playback or acquisition explanation on the viewer surface.

**Tabs.** A keyboard-accessible tab list (arrow keys, Home and End) with **Episodes** (series only), **Suggested** and **Details**. Inactive panels stay mounted but hidden.

- Series open on Episodes. Films open on Suggested, or on Details when there is nothing to suggest.
- **Episodes** has a season picker and a grid of landscape episode cards, which become compact rows on phones. Each card shows the native episode number and name, its runtime, watched or progress state, and the watched toggle. A provider still and synopsis appear only for native episodes linked by a reviewed metadata attachment of the same TMDB series. Every other episode shows a numbered placeholder; native numbering is never matched to provider numbering.
- **Suggested** shows TMDB recommendations for the title's exact identity, as landscape cards with honest status: In library, Partly in library, Requested, Not in library or Unmatched. They are matched with the same rules as Discover: exact same-kind identity, visible titles only, and no external results for restricted profiles. The current title is never suggested. An owned or catalogued suggestion opens its native title with no write. An unmatched one goes through the existing explicit metadata import only when chosen. After any number of suggestions, Back to the origin returns to the exact entry the first title was opened from, with its search, provider page and focus. Each suggestion's history entry records that origin entry, so repeated titles and long chains resolve exactly.
- **Details** shows the synopsis and tagline, the director, writers or creators, and the cast with photos (initials when there is no photo). Facts follow. Lantern's own facts are labelled separately from provider facts:
  - Lantern's own: runtime from the local file, age classification, library state and subtitles;
  - from the provider: provider rating, release and air dates, original title and language, spoken languages, countries, studios or networks, status, and listed seasons and episodes.

  Viewer versions and the TMDB credit are also in Details.

**Management.** One **Manage title** disclosure below the tabs, closed by default. For series it starts with the profile's episode recording rules, and non-administrators see it as **Recording rules**. Administrators also get:

- version labels, file binding corrections, the subtitle owner and combined episodes;
- permanent protection;
- acquisition upgrades and acquisition;
- metadata and age classification.

The disclosure is a native `<details>` element, so its tools stay mounted while closed. A review or request already in progress keeps its exact state, retry and receipt when the section is collapsed and reopened. Permissions and component keys are unchanged.

### Provider presentation (read-only)

`GET /api/titles/:id/presentation` and `GET /api/titles/:id/presentation/seasons/:number` are new. The title page loads them after the native title, so a slow or failed provider never blocks the title, playback or progress.

- **Identity.** Only the title's exact TMDB identity is used: an explicit link (`title_metadata` or `external_ids.tmdb`), or, without one, a single reviewed Jellyfin identity in `metadata_source_identities`. Several identities, or none, give `state: "unidentified"` with no provider request. Names and years are never matched.
- **Response.** `state` (`ready`, `unidentified` or `unavailable`), `identity` (`provider`, `kind`, `providerId`, `source`: `linked` or `reviewed`), `message`, `facts`, `cast`, `crew` and `related`. Related items are Discover items with an optional `backdrop`.
- **Seasons.** `state` (`ready`, `unmapped`, `unidentified` or `unavailable`) and `episodes` (`episodeId`, `name`, `overview`, `still`, `runtime`). Only native episodes linked by a reviewed attachment of the same TMDB series are returned; everything else is `unmapped`.
- **Bounds.** One TMDB request per title, of `movie/:id` or `tv/:id` with credits, recommendations and ratings, and at most three provider seasons per season request. Requests share the existing provider cache, timeout and size limit. At most four run at once per server, with up to 24 waiting. A failure pauses that request for 30 seconds. Each device may make 120 presentation requests a minute.
- **Rechecks.** After the provider answers, the profile, the title's visibility and the identity are read again. A reply for a changed identity is discarded.
- **Suggestions.** Matching uses an identity index that is rebuilt only after a database write, so no per-card catalogue scan happens.
- **No writes.** Reading a presentation writes nothing: no metadata, identity, title field, episode, history or progress.
- **Unavailable.** Without a provider token, or when the provider fails, the response is `unavailable` with a short message, and the native title still renders.

## Like and Watch later

Lantern has two independent positive signals for a profile:

- **Like** (heart) is taste.
- **Watch later** (bookmark) is viewing intent. It does not mean watched or liked.

Neither changes progress, history, requests or acquisition. Watching a title never removes it from Watch later.

**Storage and legacy data.**

- Like is not a new table. A title is liked when the profile has a `favorites` row for it, or `recommendation_feedback.signal = 'like'`, or both.
- Older favourites and older Like feedback therefore show as one pressed heart. Reading titles, the feed, lists or the catalogue never rewrites these rows.
- Title DTOs keep `favorite` (the favourites row) and `inList` (the Watch later row) unchanged. They add `liked` (the effective like) and `recommendationSignal` (the raw feedback signal).
- Mixed older states (for example a favourite that also has Less like this) are shown as they are. Only the viewer's next explicit choice resolves them.

**Explicit, idempotent writes.**

- `POST /api/titles/:id/taste` takes `{ "taste": "like" | "dislike" | "hide" | "none" }` and returns `{ liked, recommendationSignal }`:
  - `like` keeps one favourites row and the `like` signal. It replaces Less like this or Hide.
  - `dislike` or `hide` removes the favourites row and stores that signal.
  - `none` removes both.

  The heart sends `like` or `none`, so one tap really clears an older favourite and an older Like together.

- `POST /api/titles/:id/watch-later` takes `{ "saved": true | false }` and returns `{ saved }`.

Both send the state the viewer asked for, not a toggle, so a retried or repeated request cannot undo it. A repeated request with the same state writes nothing. Both read the body, then check the active profile again (a different profile gets 409) and the title's visibility for that profile (404), all inside the write transaction.

The older endpoints stay as they were for existing clients:

- `POST /api/favorites/:id`;
- the `POST /api/list/:id` toggle;
- `GET` and `POST /api/recommendations/:id/feedback`;
- `GET /api/list`;
- the catalogue `favorite=true` filter.

The catalogue adds `liked=true` for the effective like. The web Library filter is now **Liked** and uses it.

**Recommendations.**

- Each interest title adds genre weight once:
  - liked 4;
  - requested 3;
  - Watch later 2;
  - otherwise 1.

  A favourite with an older Like no longer counts twice. Less like this still subtracts 2 from its genres.

- A disliked or hidden title is excluded from recommendations and adds no positive weight, even if it is liked or saved.
- An unwatched, not-started title on Watch later gets an explicit +8 and the reason "Saved to watch later". A liked one gets +4.

  This works when genres are empty, as they are for most imported library titles. Playable titles still come before unavailable ones, so a saved title that can't be played leads only the unavailable part, with an honest status.

- No provider data is fetched for the feed.

**Finding them again.**

- The navigation, page and Back label "My list" are now **Watch later** (same `/list` route and `GET /api/list`). The page links to **Titles you liked**, which is the Library's Liked filter.
- The feed adds `watchLater`: up to 12 saved, unwatched titles, most recently saved first. Home shows them as a Watch later shelf. A title stays on the shelf even if it is hidden from recommendations.
