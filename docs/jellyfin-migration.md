# Jellyfin migration (G10)

Lantern can take over the costly part of an existing Jellyfin setup around the media files both servers already read: which file is which film or episode, curated details and artwork, provider numbers, cast and facts, subtitles Jellyfin knows about, the people who use it and their current watched, resume and favourite state. **No film or episode payload is copied or downloaded.** Media and subtitle sidecars stay where they are.

Settings → **Move from Jellyfin** is shown to unrestricted native server administrators only (not demo, not age-limited, not ordinary managers).

Code: `src/server/jellyfin-migration.ts` (workflow and routes), `jellyfin-migration-source.ts` (read-only source client), `jellyfin-migration-match.ts` (exact file matching, subtitle classification), `jellyfin-migration-apply.ts` (field rules, state rules), `jellyfin-migration-users.ts` (people, accounts, activation claim), `jellyfin-migration-presentation.ts` (migrated facts, episode stills, migrated subtitles), `jellyfin-migration-store.ts` (schema); `src/lib/jellyfin-migration.ts`; `src/components/jellyfin-migration.tsx`. Tests: `tests/jellyfin-migration.test.ts`, fixture `tests/helpers/jellyfin-migration.ts`.

## Source connection

The migration uses the existing read-only Jellyfin import connection (`LANTERN_JELLYFIN_IMPORT_URL`, `LANTERN_JELLYFIN_IMPORT_API_KEY`, `LANTERN_JELLYFIN_IMPORT_LIBRARIES`, optional `LANTERN_JELLYFIN_IMPORT_USER`; see [metadata sources](metadata-sources.md)). It is separate from `JELLYFIN_URL` first-sign-in migration and from any client token. The API key needs administrator read access (users, items, user data, images, subtitles).

Every metadata request is a bounded `GET` built from validated ids, with no redirect, a timeout and a byte limit. The only non-`GET` requests are the first-sign-in credential check described below (`POST /Users/AuthenticateByName` without the API key, then `POST /Sessions/Logout` for the session that check created). Lantern never writes Jellyfin metadata, libraries, users or state.

## Workflow

A migration is a durable, numbered sequence of short steps. Each step does its network and filesystem reads first, then one short `BEGIN IMMEDIATE` transaction that rechecks the administrator, the migration's state, step and cursor, and the configuration revision before writing. Nothing runs at startup, on read or in the background; the page drives the steps and can pause, reload and continue exactly where it stopped.

1. **Start** (`POST /api/manage/jellyfin-migration/migrations {libraries}`) pins the Jellyfin server id (`/System/Info`) and the configuration revision, and snapshots Jellyfin users (`/Users`). One migration can be active at a time.
2. **Read** steps page each chosen library (50 items per page, per type) and then each user's state (200 per page). A page whose total changed restarts that segment (at most three times). Each item is matched now (below) and stored with a fingerprint of everything Lantern uses from it.
3. **Finalize** groups series from their episodes, marks several Jellyfin items for one Lantern item as grouped, and records a season link only when every matched episode of a Jellyfin season is in one Lantern season.
4. **Review** (`GET …/migrations/:id`, `…/items?match=&kind=&offset=`): counts by match state, what will change, people and warnings. Choose people (`POST …/users/:ref {decision}`) and what to bring across (`POST …/options {options}`). The review digest covers the configuration, server, libraries, options, every decision and its checks, every item's match and fingerprint, and the planned counts.
5. **Confirm** (`POST …/confirm {digest, acknowledge: true}`) pins the server id again, re-reads the Jellyfin users and refuses (nothing changed) if any chosen person was removed or changed name, administrator or disabled state, password presence, rating limit or library restriction, and requires the digest computed now to equal the reviewed one. The people step checks the same again and refuses a changed person without creating anything for them. Confirming again with the same digest answers `duplicate: true`.
6. **Apply** steps: people (one step), films and series (25 per step), episodes (25 per step), viewing state (200 per step). Each film/series/episode step re-reads exactly those Jellyfin items by id; an item whose fingerprint changed since the review is reported as **changed in Jellyfin since the review** and skipped. Each matched file's identity is re-verified before and inside the transaction.
7. **Report** (`GET …/report`): coverage, people still waiting for a first sign-in (they depend on Jellyfin until then), people who need a Lantern password, subtitle results and known limits.

`POST …/steps {step}` takes the next step number. The current number again returns the stored result (`duplicate: true`), so a lost reply is resent safely; any other number is `409`. A concurrent step for the same migration is `409`. A failed step leaves the cursor unchanged and shows its message; retrying runs it again. **Cancel** (`POST …/cancel`) stops a migration; a step already running then refuses at its transaction. Everything applied is recorded per item, user and field, so a cancelled or failed migration never leaves untracked effects, and existing media and personal rows are never deleted.

A changed connection, key, user, mapping or library path, or a different Jellyfin server id, makes the migration **stale**; it refuses and a new one must be started.

## What is a match

Only an exact file proof attaches a Jellyfin film or episode: its path maps through the configured library mapping to the exact path of one present catalogued Lantern file of that library, that file is a regular non-symlinked file inside the library whose identity equals the last scan observation (the same check as metadata imports), the Lantern record kind agrees (film or a single episode), and no earlier link from this server points the item or its media source elsewhere. Names, years, numbers and inodes alone never match.

Not attached, and reported instead: a Jellyfin multi-episode item (`IndexNumberEnd`), a Lantern file kept as several episodes, a series whose episodes span several Lantern series, a file outside the chosen libraries, an uncatalogued or changed file, and identity conflicts.

A series whose exactly matched episodes belong to several Lantern series usually means Lantern's scan split one show because its file names differ (a year in some names, a different separator). The review lists, for each of those Lantern series, the episodes Jellyfin and Lantern both hold, with Jellyfin's and Lantern's numbers side by side. The administrator chooses the series that remains and reviews a [consolidation](title-consolidation.md); after it is applied the review is out of date (its confirmation is refused) and a new migration matches the series as one title. Nothing is merged by name or year. Lantern never guesses episode boundaries or alternate episode orders and never renumbers episodes. Jellyfin's own season and episode numbers and display order are kept with the migrated episode facts.

Links are stored in the shared `external_identities` table (`src/server/external-identities.ts`) under `source='jellyfin'` and the Jellyfin server id: `movie`/`series` → title, `episode` → episode, `season` → `<titleId>:<season>`, `media-source` → file, `user` → profile. A profile links to at most one Jellyfin user per server.

## What may change

- **Details**: overview and genres when Lantern's value is empty, the scan placeholder, or the value this migration wrote earlier and nobody changed since; name and year for scan-derived titles under the same rule, when no other title of that kind has them. Titles with an explicit TMDB link (`title_metadata` or `external_ids.tmdb`) or a reviewed attachment keep their details. A field edited in Lantern after a migration is kept on every later migration (per-field provenance in `jellyfin_migration_fields`).
- **Artwork**: poster and backdrop through the existing artwork store when the title has none or shows art from this migration; episode pictures (exact, single-episode matches only) in `jellyfin_migration_episode_art`, served at `/api/jellyfin-migration/episode-art/:episodeId/:version` with the profile's age checks.
- **Cast, crew and facts**: tagline, original name, dates, studios, countries, rating text, community and critic ratings, status, cast and crew names in `jellyfin_migration_title_facts`; episode name, overview, runtime and source numbering in `jellyfin_migration_episode_facts`.
- **Cast photos**: a separate step after films and series copies the Jellyfin photo of the first 20 cast members of each migrated title, at most 40 people per step, once per Jellyfin person and photo version (shared actors are read once), as checked JPEG/PNG/WebP within a 256 MiB total (`jellyfin_migration_person_art`). A photo is served only as `/api/jellyfin-migration/person-art/:titleId/:personId/:version`, only when that title is visible to the profile and lists that person with that photo. Crew photos are not copied.
- **Provider numbers**: TMDB, IMDb and TVDB numbers in `jellyfin_migration_provider_ids` unless they conflict with Lantern's own or another title's. A TMDB number is also recorded as a reviewed identity in `metadata_source_identities` under the same conflict rules as metadata imports. Lantern does not call TMDB for any of this.
- **Subtitles**: sidecars Lantern already lists are left alone. SRT/WebVTT sidecars next to a matched file that Lantern does not list are linked in place (`origin='local'`). SRT/WebVTT subtitles kept in Jellyfin's own storage are copied as validated UTF-8 text (2 MiB limit) into `jellyfin_migration_subtitles` (`origin='copied'`). Image formats such as PGS or VobSub, ASS and others are reported as unsupported. Embedded tracks stay in the media. Portuguese keeps its variant: `pt-PT` and `pt-BR` only when the file name or title says so, otherwise generic `pt`; generic Portuguese never stands in for `pt-PT`. Migrated tracks are listed with each file's captions and served through `/api/subtitles/:id` under the native sidecar rules: the title must be visible to the active profile on every read, files under a work claim, a combined-file range or a joined part are refused, a linked file must still be a readable file inside the library (2 MB limit) and is read through a claimed, request-bound reader that rechecks the profile, the subtitle row and the media file's identity before the text is returned.
- **People** (see below) and **viewing state**: played → watched at the runtime, resume position clamped to the runtime, favourites for films and series (episode favourites are skipped because Lantern keeps favourites per title; a favourite removed in Lantern after a migration imported or confirmed it stays removed on later migrations). Imported state never creates viewing sessions or activity history and uses `activity_order = 0`; `updated_at` is Jellyfin's last-played time when known. Existing different Lantern state is kept unless it was written by an earlier migration and Jellyfin is newer, or the administrator allows replacing older Lantern state with newer Jellyfin state. Partial positions are skipped for reviewed ranges, joined parts and reviewed version upgrades. A title hidden by the target profile's age limit is skipped.
- **Likes and dislikes** (optional, off unless chosen): explicit Jellyfin title likes and dislikes become Lantern likes and dislikes only where the profile has none; see [Jellyfin likes and dislikes](jellyfin-migration-taste.md).

Never changed: files, episodes and their numbering, sidecars on disk, age classifications, TMDB links, history, sessions and devices.

## People

Each Jellyfin user is an independent person. Nothing is claimed by name or e-mail; every person starts as **Don’t bring across** unless an earlier migration linked them. The administrator chooses one of:

- **An existing profile** (enabled; not already linked to another Jellyfin user). Its age, PIN and other settings are not changed. A warning needs acceptance when the profile allows older ages than Jellyfin did.
- **A new profile in a household**: not a manager, no requests or recording, age limit from Jellyfin's parental rating (below) within the household's limit, audio and subtitle preferences from Jellyfin (Portuguese as generic `pt`). Disabled in Jellyfin → created disabled.
- **A new household** with an administrator-chosen, unused Lantern username. It is never an administrator, has requests and recording off, carries the translated Jellyfin rating limit, and is disabled when Jellyfin disabled the user. It has no usable password: it is in **pending activation**.

Jellyfin administrator rights are never copied. Jellyfin's playback, live TV, recording, remote, download and listing limits are read and either kept or disclosed as an explicit decision: see [Jellyfin limits](jellyfin-migration-policy.md).

### Libraries each person may see

Jellyfin's per-person library limits are kept in Lantern's own [library access](library-access.md) model.

- At start Lantern reads Jellyfin's libraries (`GET /Library/VirtualFolders`: id, name, folders). A Jellyfin library is associated with a Lantern library only through the operator's configured mapping: the explicit `jellyfinLibrary` id, or a Jellyfin folder that equals, contains or lies inside the mapped Jellyfin folder. Names and inodes are never used. The review shows every association.
- A person with every library (`EnableAllFolders: true`) gets no limit. Otherwise a Lantern library is granted only when **every** Jellyfin library it holds was allowed for that person; a Lantern library that also holds a library they could not see stays hidden (**narrowed**, shown with the reason). Lantern libraries that Jellyfin never covered are not granted. No allowed library means no library (**deny-all**); folder ids Jellyfin does not list are reported and grant nothing; a policy that does not say which folders are allowed is treated as no library.
- New households get a household limit (all their present and future profiles); new and existing profiles get a profile limit, so other people in the same household are not affected. An administrator household cannot be limited: the review says so, and the administrator can choose **Let them see every library instead**, which needs the existing acceptance. Older requests that only acknowledged warnings keep the person's Jellyfin libraries.
- Repeating a migration replaces only limits it wrote earlier for that Jellyfin user; a limit changed or cleared in Lantern by an administrator is kept (**keeps the limits already set in Lantern**, or **every library, as already set in Lantern**). Letting an already linked person see every library on a repeat needs that person's acceptance again. Each person's outcome is stored (`library_outcome`) and in the household events.
- Confirm and the people step refuse when Jellyfin's libraries, or a chosen person's folder policy, changed since the review.
- Watched, resume and favourite state is not imported for titles the person cannot see.

### Age classifications of titles

Lantern hides unclassified titles from age-limited profiles, and its library scan leaves new titles unclassified. **Age classifications where Lantern has none** lets a migration give a title exactly matched to a Jellyfin film or series its Jellyfin rating as classification, when that rating is an explicit age for Lantern's metadata country (`LANTERN_METADATA_COUNTRY`, default `PT`). It is read with the same rule as Lantern's own TMDB certifications: Jellyfin writes non-US ratings as `PT-M/12` or `PT-12`, which become 12.

- The Settings page asks for it when it starts a migration (`classification: true` in the start request); it can be turned off in the review. A request or a stored migration without the field, including one already applying when Lantern is upgraded, never writes classifications.
- Anything else stays unclassified and is listed in the review with its rating and title count: a rating for another country, and a label that is not an explicit age (`PT-12AP`, `PT-Públicos`, `PT-NR/T`, `R`, `PG`). With country `US`, only `US-` ratings and the US system's own labels (`G`, `PG`, `PG-13`, `R`, `NC-17`, `TV-Y` … `TV-MA`) count; a bare number such as `14` or `M/6` says nothing about its country and stays unclassified. Lantern never guesses an age.
- A classification already in Lantern, an age-locked title, and a title whose details come from TMDB are kept, including a classification an administrator removed.
- A repeat migration follows a changed Jellyfin rating only while the classification is still the one a migration wrote. If Jellyfin's evidence is withdrawn (no rating, another country's, or no explicit age), the review lists those titles and the migration removes that classification; it never infers a replacement.
- The country and both lists are part of the reviewed digest: a changed country refuses the confirmation, and a Jellyfin rating changed after the review leaves that item unapplied (`source-changed`). Episodes take their series' classification. Each applied or removed classification is recorded with the other migrated fields.

### Rating limits

Jellyfin's `MaxParentalRating` is a rating **level** from Jellyfin's per-country rating tables (Jellyfin `master` 2953ed63: `Localization/Ratings/*.json`, `BaseItem.IsParentalAllowed`), not an age. Levels 0–21 are age classes (for example `M/16`=16, `FSK 12`=12, `TV-14`=14), but US `R`=17 while `NC-17`/`TV-MA` are 17 with a sub-level, GB `PG`=8, and 1000/1001 are adult and banned. Jellyfin allows unrated items unless `BlockUnratedItems` names their type, while Lantern hides unclassified titles from age-limited profiles. Lantern therefore translates:

| Jellyfin                                   | Lantern                                                                    | Outcome                                      |
| ------------------------------------------ | -------------------------------------------------------------------------- | -------------------------------------------- |
| no level, no unrated blocking              | no age limit                                                               | equal                                        |
| no level, unrated films and series blocked | age 21 (hides unclassified titles)                                         | equal for classified titles                  |
| no level, only some unrated types blocked  | age 21                                                                     | stricter, shown                              |
| level 0–21                                 | that age                                                                   | equal, unclassified titles hidden (stricter) |
| level 1–21 with `MaxParentalSubRating`     | level − 1                                                                  | stricter, shown                              |
| above 21, negative or unreadable           | refused for new people; an existing profile must already have an age limit | never widened                                |

The first slice wrote the level directly and treated any value outside 0–1000 as no limit; both are fixed.

### First sign-in claim

Jellyfin passwords cannot be exported. A pending household signs in once with its Lantern username and its **Jellyfin password**. Lantern asks the configured Jellyfin server to check that password for the recorded Jellyfin user name, and accepts it only if Jellyfin answers with exactly the recorded user id and server id and the user is not disabled; the check's own Jellyfin session is ended immediately. The password then becomes the Lantern password and the activation is claimed (`identity_events`: `migration-account-created`, `migration-activation-claimed`). Wrong passwords, another Jellyfin user, a different server, a disabled account or an unreachable Jellyfin refuse with nothing changed. An administrator can **Stop waiting** (revoke), or set a password through the existing Access reset, after which Jellyfin is never consulted for that account. A Jellyfin user without a password never gets a Jellyfin-verified claim; the report lists them as needing a Lantern password.

The report lists everyone still waiting: **they depend on Jellyfin until they sign in**, so Jellyfin must stay reachable for them or they need a password set in Access before Jellyfin is switched off.

## Presentation precedence

A title page asks for its presentation (`GET /api/titles/:id/presentation`, `TitlePresentation.source` says `tmdb` or `jellyfin`; older responses without it are TMDB):

- A title with an **explicit TMDB link** (`title_metadata` or `external_ids.tmdb`) keeps the existing provider presentation, read from TMDB. Migrated facts are shown only if TMDB is unavailable.
- Any other title with migrated facts shows them without reading TMDB for cast or facts (`source: 'jellyfin'`; the page says **From Jellyfin**). Overview and genres come from the title itself, so native and TMDB edits stay authoritative under the field rules above. When the title has a reviewed TMDB identity (for example one recorded by the migration) and TMDB is configured, **Suggested** comes from a single TMDB recommendations read (`movie|tv/:id/recommendations`), without credits or details; otherwise Suggested is empty and says so. The TMDB credit is shown only when TMDB data is on the page.
- Seasons of a series with a reviewed provider attachment keep the provider season presentation; other series show migrated episode names, overviews, runtimes and stills when present.

## Backup and restore

Migrated results live in the database and travel with the existing SQLite backup. A restore (`restoreBackup` in `operations.ts`) marks any active migration **stale** (`Lantern was restored from a backup. Start a new migration.`) and deletes the staged per-person state snapshots (`jellyfin_migration_user_items`). Completed migrations, links, field provenance, facts, artwork, cast photos, subtitles, activations, accounts, profiles and imported viewing state are kept.

## Shared hooks (applied by the root owner)

`http.ts` mounts `routeJellyfinMigration` at `manage/jellyfin-migration` and `routeJellyfinMigrationMedia` at `jellyfin-migration/`, and lets `subtitles/:id` serve migrated subtitles first. `domain.ts` lets `authenticate` try `claimPendingActivation` after its disabled check and adds `migrationCaptions` to each file's captions. `title-presentation.ts` applies the presentation precedence above. `types.ts` adds the optional `source` to title and season presentations, and `title-details.tsx` names the facts' origin. `pages.tsx` mounts the Settings section. The restore flow in `operations.ts` runs the same statements as `JELLYFIN_MIGRATION_RESTORE_SQL`.

## Remaining work

- Collections (Jellyfin BoxSets) and playlists are not part of this move. They have their own reviewed move, [Collections and playlists from Jellyfin](jellyfin-organisation.md), which reuses the people and exact identities proved here.
- Crew photos, chapter images and trickplay: not migrated.
- Episode-level favourites and per-file version positions: skipped (Lantern keeps favourites per title; the source does not identify a version).
- Jellyfin library limits are kept per person (above); per-person tag allow/block lists (`AllowedTags`, `BlockedTags`), access schedules, live TV access and remote-only sign-in are not kept, and each is an explicit, reported decision ([Jellyfin limits](jellyfin-migration-policy.md)).
- Series split by file naming: consolidated by reviewed [consolidation](title-consolidation.md). Two Lantern series holding the same season and episode number are refused; correct one file first.
- Multi-episode files and alternate orders: reported for review; no reviewed attach-by-decision flow yet.
- Files Jellyfin knows that Lantern has not catalogued: scan the Lantern library first. Single episodes whose names Lantern cannot number can be [added in checked batches](source-episode-attachment.md), using Jellyfin's numbers as reviewed evidence and Lantern's own file checks and prober; Jellyfin's paths, numbers and codecs never stand in for Lantern's checks, and no series is created.
- Live read-only pilot against the real server, real clients and real device cutover: not run.

## Limits

- Device sign-ins and sessions are not carried over; every device signs in to Lantern again.
- State is a snapshot of Jellyfin's current user data; individual past plays do not exist in Jellyfin and are not created.
- This move does not bring collections or playlists ([their own move](jellyfin-organisation.md)), plugin data, crew photos, chapter images or trickplay.
- Items added and removed in Jellyfin between two pages of the same read with an unchanged total can be missed; the report's counts show coverage, and a later migration picks them up.
- Acceptance against a real Jellyfin server, its real paths and users, and real clients is a separate step.

## Verification

```
node --experimental-strip-types --test tests/jellyfin-migration.test.ts
```

The tests use on-disk SQLite, real scanned synthetic libraries, the production `handleRequest` and a loopback fake Jellyfin that logs every request.
