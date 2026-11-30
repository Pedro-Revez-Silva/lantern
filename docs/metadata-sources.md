# Metadata sources: TMDB and reviewed Jellyfin import

Lantern can describe catalogued titles from two **independent** sources. Either
can be used alone; neither is required.

| Source          | What it is                                                                                                           | Configuration                             |
| --------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| TMDB            | The existing direct connection: discovery, **Link metadata** and refresh on a title page (`src/server/metadata.ts`). | `LANTERN_TMDB_TOKEN` (+ language/country) |
| Jellyfin import | Reviewed batch imports of names, years, overviews, genres, posters and backdrops for titles **already in Lantern**.  | `LANTERN_JELLYFIN_IMPORT_*`               |

Both are shown in **Settings → Metadata sources**, to unrestricted native
server administrators only (not demo, not age-limited, not ordinary
managers). Nothing in this section runs on its own: there is no startup,
background, restore-time or on-read import, refresh or health check.

Code: `src/server/metadata-sources.ts` (status, reviews, confirmation, routes),
`src/server/jellyfin-source.ts` (configuration and read-only client),
`src/server/artwork-store.ts` (image checks, storage, serving),
`src/lib/metadata-sources.ts` (shared types), `src/components/metadata-sources.tsx`
(UI). Tests: `tests/metadata-sources.test.ts`,
`tests/metadata-sources-web.test.tsx`, fixture `tests/helpers/metadata-sources.ts`.

## TMDB

Unchanged behaviour; this section only makes its state visible.

- **Configured / Not configured** reflects whether `LANTERN_TMDB_TOKEN` is set.
  The token must be a TMDB **API Read Access Token** (sent as a Bearer token;
  a v3 API key does not work). `LANTERN_METADATA_LANGUAGE` (default `en`) and
  `LANTERN_METADATA_COUNTRY` (default `PT`) are shown.
- **Check connection** calls TMDB `configuration` through the existing client
  (same timeout, size limit and no-redirect rules). A success may come from
  that client's five-minute cache; a failure is always live. Results are kept
  in memory only.
- Discovery, **Link metadata**/**Refresh metadata** and reviewed series
  attachment keep their existing rules. A wrongly named film (for example a
  file parsed as "Blade Runner", 2049) can be fixed with **Link metadata**
  using its TMDB id alone; it keeps its native id, files and history.

## Jellyfin import

Separate from `JELLYFIN_URL`. `JELLYFIN_URL` is the first sign-in account
migration; the import configuration never enables Jellyfin sign-in, account
migration, history import, user listing or any Jellyfin write.

### Configuration (operator environment, restart to apply)

```
LANTERN_JELLYFIN_IMPORT_URL=http://jellyfin:8096          # http(s), optional base path, no credentials/query
LANTERN_JELLYFIN_IMPORT_API_KEY=<Jellyfin API key>          # Dashboard → API Keys; server-side only
LANTERN_JELLYFIN_IMPORT_LIBRARIES=[{"library":"films","path":"/mnt/media/Torrents/Movies"},
                                   {"library":"series","path":"/mnt/media/Torrents/Videos"}]
LANTERN_JELLYFIN_IMPORT_USER=<optional Jellyfin user id>    # only if the server needs a user context for /Items
```

- `library` is a Lantern library id from `LANTERN_LIBRARIES`. `path` is the
  folder **as Jellyfin reports it** for the same media. A Jellyfin file path
  under `path` maps to the same relative path under that Lantern library's
  real folder. Optional `jellyfinLibrary` (32-hex Jellyfin library id) scopes
  listing to that Jellyfin library (`ParentId`).
- At most 16 mappings, one per Lantern library; Jellyfin paths may not
  contain one another. Any problem shows **Needs attention** with a message
  that never echoes the URL, key or paths, and the import refuses.
- The key needs read access to items and images (an administrator API key);
  Lantern only sends `GET` requests.

### What is a match

A Jellyfin item is matched to a Lantern title only when **all** hold:

1. Its `Path` lies under the mapped Jellyfin folder (otherwise **No matching
   Lantern file: outside**).
2. The mapped local path is exactly the path of one **present, catalogued
   library file** of that Lantern library (`files.path`). Lantern never
   matches by name, year, provider id or inode alone: a hard link to a
   catalogued file at another path is not that file, and a file Lantern has
   not scanned is **not catalogued**.
3. That path is a regular, non-symlinked file whose real path is itself,
   readable through the same authorised-library checks as playback, and its
   current device/inode/size/mtime equal the **last scan observation**
   (`library_probes`). Device and inode are compared as unsigned 64-bit values,
   so a union filesystem's (mergerfs) top-bit inode recorded as negative is
   the same file. Anything else is **changed since the last scan** (scan, then
   review again).
4. Films: the file is a film (not an episode). Series: the Jellyfin series'
   episodes (its own `SeriesId`, at most 2,000, read in pages of 500) whose
   files map to catalogued Lantern episode files must all belong to **one**
   Lantern series; up to 8 of them are identity-checked as in 3. Episode
   numbers in Jellyfin are never read as Lantern numbering, and episodes Lantern
   has not catalogued are only counted.
5. No conflict: one Lantern title per Jellyfin item and one Jellyfin item per
   Lantern title (within a batch and against earlier imports from the same
   server); Jellyfin's TMDB id, when present, equals Lantern's TMDB identity
   when Lantern has one. Conflicts are refused, never merged or rebound.

### What may change

For a matched, ready item, a confirmed review may write:

- **Details** (when chosen): overview and genres when Jellyfin has them; name
  and year only for scan-derived titles (`library-…` ids, whose future files
  are matched by filename-derived id) and only when no other Lantern title of
  that kind already has that name and year. For titles with a TMDB identity
  or a reviewed episode attachment, a new Jellyfin review can replace only
  the detail fields a previous Jellyfin review applied. Automatic TMDB
  refreshes retain each detail field and artwork slot applied by a confirmed
  Jellyfin review.
- **Artwork** (when chosen): the poster (`Primary`) and first backdrop, as
  JPEG/PNG/WebP up to 4 MiB, 16–8192 px a side and 40 MP. SVG, GIF, AVIF and
  anything whose bytes do not match its declared type are refused.
- **TMDB identity** (only when chosen, off by default): the same-kind TMDB id
  that Jellyfin reports for the exactly matched item. It is recorded in the
  append-only `metadata_source_identities` table: source, server, item, kind,
  provider and id, the Lantern title, the review, the change, the actor and the
  time. The table refuses UPDATE and DELETE. The review shows each item's TMDB
  film or series id and one state:
  - **Will be recorded.**
  - **Already recorded from this Jellyfin item.**
  - **Already linked to this TMDB title in Lantern**: the explicit link is
    equal, and nothing is added.
  - **Jellyfin reports no TMDB id**: nothing is recorded and nothing is
    guessed.

  An item is refused as a conflict, and nothing is merged, when:
  - its id differs from an explicit TMDB link on the title (the existing rule);
  - this Jellyfin item was recorded earlier with another id or title;
  - the title was already matched to another id;
  - another Lantern title of the same kind already has this id, explicitly or
    by provenance;
  - several items in the batch report the same id.

  Movie and series ids never collide. Confirmation rechecks these conflicts
  inside its write transaction and refuses with nothing changed if anything
  moved since the review.

- Provenance: `metadata_source_links` (source server and item → title) and an
  append-only `metadata_source_changes` audit with before/after values. Both
  refuse UPDATE and DELETE. An identity-only review writes no title field.
  Its audit row lists `identity`, with before and after values equal.

Never changed: title, episode and file ids; episode seasons, numbers and
names; files and bindings; TMDB identities (`title_metadata`,
`external_ids`); age classification and its lock (no child gains access);
progress, history, requests, lists, favourites, profiles and accounts.

### Review and confirmation

1. **Review batch** for one library and kind reads one page: 50 films or 20
   series, ordered by Jellyfin's sort name. It pins the server identity
   (`/System/Info`), matches as above, and downloads only images that would
   change (four at a time). It writes one expiring review (15 minutes) with
   the staged images; one pending review per profile (a new one supersedes
   it). **Browse** (`GET …/jellyfin/items`) is the same page without images or
   filesystem checks and writes nothing.
2. The review shows every item: Ready, Already current, or why not matched,
   with field before/after values and current/new artwork thumbnails (staged
   images are visible only to that administrator). **Keep current metadata**
   is first and focused; **Apply N reviewed changes** needs the
   acknowledgement.
3. Confirmation repeats the administrator check after the body, pins the same
   Jellyfin server again (one request; no image download), re-verifies every
   reviewed file identity, then inside one write transaction rechecks the
   administrator, configuration revision, review digest and expiry, every
   title's native facts and provenance, name uniqueness and the 2 GiB storage
   bound, and applies everything or nothing. No network or filesystem wait
   happens inside the transaction.
4. Confirming an already confirmed review with its digest returns the same
   receipt with `duplicate: true` and writes nothing.

A review is bound to the profile and household, the configuration revision
(URL, a digest of the key, user, mappings and local library paths), the
server id, library, kind, page and every planned value and image hash.
Changing the key, URL, user, mappings or server makes it stale (409). A
profile switch (409), demotion, age limit or disabled account (403) after any
wait refuses with no writes.

A Jellyfin image that is missing, unreadable or refused is shown as such and
the current artwork is kept; other changes for the item still apply.

### TMDB identity for Discover

Discover uses recorded identities read-only, for the current profile's visible
titles only, and only for titles without an explicit TMDB link (an explicit
link always wins). Browsing never contacts Jellyfin.

To refresh exact matches without touching artwork or details, review a batch
with only **TMDB identity reported by Jellyfin** selected. Old review requests,
without the `identity` field, keep their exact stored fields, digest and
effects.

Earlier confirmed reviews did not record identities and are never backfilled:
run identity reviews again to cover those titles.

Some titles stay unmatched, and Discover counts them and labels the results
"Unmatched" instead of "Not in library":

- a native title Jellyfin has no item for;
- an item without a TMDB id;
- a conflict;
- one Jellyfin series whose files span several native titles. This is refused
  as a conflict; numbering is never guessed and titles are never merged.

### Batches across a large library

Each library row shows the confirmed batches under the current configuration
(start, size, time). After a batch, the next batch number is offered; nothing
advances on its own. A page that shifted in Jellyfin between batches is still
safe: each review is attested independently, and already-applied items show
as **Already current**.

### Lost replies

The browser records a confirmation in a versioned tab record
(`sessionStorage`) **before** sending it. A lost, failed or unreadable reply
(including a receipt for another review) stays **Outcome unknown** across
navigation, profile switches and reloads. Status refreshes never clear it.
Only **Check this review** (the exact review's state) or an identical retry
(**Confirm this same review again**, applied at most once) settles it.

### Artwork storage and serving

Imported images are stored inside Lantern's SQLite database:
content-addressed `artwork_blobs` (SHA-256) and the current `title_artwork`
per title and slot. Replaced images no title uses are released in the same
transaction. Total imported artwork is bounded to 2 GiB.

The title's `poster`/`backdrop` becomes `/api/artwork/<title>/<slot>/<version>`.
That route requires a signed-in profile that may see the title (age limits on
every request; responses are `private, no-cache` with an ETag), serves only the
version the title currently shows, and sends `nosniff` and a sandboxing CSP.
No credential, Jellyfin address or path appears in any URL or response. It is
not an image proxy: Lantern never fetches an address supplied by a client.

The Android and Apple clients load artwork without credentials and refuse
`/api/` paths, and the Tizen client sends no cookie, so they show their text
fallback for Jellyfin-imported artwork; TMDB artwork is unchanged for them.

### Backup and restore

Because images live in the database, the existing SQLite online backup carries
them and a restore brings them back with the catalogue; there are no separate
files to publish or copy. The restore contract (`METADATA_SOURCES_RESTORE_SQL`,
island in `operations.ts`) marks pending reviews `restored` and deletes their
staged images; confirmed imports, provenance and receipts stay.

## Verification

```
node --experimental-strip-types --test tests/metadata-sources.test.ts
bun test --timeout 60000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/metadata-sources-web.test.tsx
```

The tests use synthetic files and loopback fake Jellyfin/TMDB servers only.
Acceptance against a real Jellyfin server, its real paths and library, real
TMDB, browsers and TV clients is a separate, manual step.
