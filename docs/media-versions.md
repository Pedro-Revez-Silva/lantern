# Alternate files and editions (media versions)

A movie, or one episode, can have more than one catalogue file: a theatrical
and an extended cut, a remaster, a second encode. Lantern calls each such file
a **version**. Viewers choose a version explicitly on the web and on the
Samsung TV client. Each version keeps its own resume position, and Lantern never
carries a playback position from one version to another.

Lantern does not infer versions or editions from filenames. A version is
just a present `files` row of that title (movie) or that episode. It only gets a
name when a server administrator has reviewed the file and saved a label. Until
then it shows as `Version 1`, `Version 2`, … in stable catalogue order
(`files.rowid`).

## Integration contract

The production HTTP routes, startup schema and title-page panels are mounted.
The contracts below describe that integration, with lazy schema creation also
available for isolated stores. The clients detect a missing route (`404`) and fall back to the
existing single-file flow, so these steps can land in any order. All imports
come from `src/server/media-versions.ts` unless stated otherwise.

1. **HTTP adapter (`src/server/http.ts`).** Mount it next to `routeDvrRules`,
   after `current`, the `X-Lantern-Profile` check and `checkedProfile` exist:

   ```ts
   import { routeMediaVersions } from './media-versions.ts'
   // …
   if (path.startsWith('media-versions/')) {
     if (method === 'POST') {
       if (path.endsWith('/playback'))
         rateLimit(`playback:${device}`, 30) // shares the legacy bucket
       else if (path.includes('/labels/')) rateLimit(`manage:${device}`)
     }
     const result = await routeMediaVersions({
       store,
       current,
       fresh: checkedProfile,
       device,
       method,
       path,
       query: url.searchParams,
       parse: (schema) => body(request, schema),
     })
     if (result) return json(result.body, result.status)
   }
   ```

   The global CSRF check (`X-Lantern-Request`, same origin or a native bearer)
   already covers these POSTs. CORS for the TV comes from `handleRequest` as
   usual. Progress saves need no rate limit, the same as the legacy
   `progress/:id`. `tests/helpers/media-versions.ts#versionedHandler` mounts the
   adapter the same way for fixtures. Once the adapter is mounted in http.ts it
   passes requests straight through.

2. **Schema (optional, `getStore` or the `Store` constructor).** Call
   `ensureMediaVersionsSchema(store)`. It is idempotent and every entry point
   calls it lazily. It also calls `ensureLibrarySchema` (for `files.library_id`).
   It creates:

   ```sql
   CREATE TABLE IF NOT EXISTS media_version_labels (
     file_id TEXT PRIMARY KEY REFERENCES files(id), label TEXT, edition TEXT, note TEXT,
     revision INTEGER NOT NULL, actor_id TEXT NOT NULL REFERENCES profiles(id), updated_at INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS media_version_events (
     id TEXT PRIMARY KEY, file_id TEXT NOT NULL REFERENCES files(id), title_id TEXT NOT NULL REFERENCES titles(id),
     episode_id TEXT, actor_id TEXT NOT NULL REFERENCES profiles(id),
     action TEXT NOT NULL CHECK(action IN ('label','clear')), before TEXT NOT NULL, after TEXT NOT NULL, at INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS media_version_events_file ON media_version_events(file_id,at);
   CREATE TABLE IF NOT EXISTS media_version_progress (
     profile_id TEXT NOT NULL REFERENCES profiles(id), file_id TEXT NOT NULL REFERENCES files(id),
     title_id TEXT NOT NULL REFERENCES titles(id), item_id TEXT NOT NULL, position REAL NOT NULL,
     duration REAL NOT NULL, completed INTEGER NOT NULL, progress_order INTEGER NOT NULL, updated_at INTEGER NOT NULL,
     PRIMARY KEY(profile_id,file_id));
   CREATE INDEX IF NOT EXISTS media_version_progress_item ON media_version_progress(profile_id,item_id,progress_order);
   ```

   Nothing alters or rewrites `files`, `episodes`, `progress`,
   `viewing_sessions`, `file_episode_sources` or `download_files`.

3. **Types (optional, `src/lib/types.ts`).** The DTOs live in
   `src/lib/media-versions.ts`. Re-export them if you want one import site:
   `export type { MediaVersion, MediaVersionList, MediaVersionAdmin } from './media-versions'`.

4. **UI mounting (`src/components/pages.tsx`, title page).**
   - Read-only list for viewers, inside `.detail-body`, for example after the
     episodes section:
     `<MediaVersionsPanel titleId={t.id} episodeId={t.kind === 'series' ? t.playEpisodeId : null} />`
     (from `./media-versions`). It renders nothing when there are fewer than
     two versions or when the route is missing.
   - Admin label editor, next to `MetadataManager`, only for server
     administrators who are not using the demo household:
     `{app.data?.accounts.some((a) => a.isAdmin && a.id === app.profile?.accountId) && <MediaVersionLabels titleId={t.id} />}`.
     The server enforces `requireManager(…, admin = true)` either way.
   - No routing change is needed. The player (`src/components/player.tsx`) and
     the TV client already call the routes.

5. **Legacy routes (no change required).** `POST playback` and
   `POST progress/:id` keep working. If you want the legacy start to be checked
   against an item as well, accept optional `titleId`/`episodeId` there and
   pass `expect: { titleId, episodeId: episodeId ?? null }` to `startPlayback`.

6. **Tests and scripts.** Node runs `tests/media-versions.test.ts` and
   `tests/media-versions-tizen.test.ts` through the normal `tests/*.test.ts`
   glob. The web player test is TSX and needs Bun. You could add
   `"test:web": "bun test --timeout 60000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/media-versions-web.test.tsx"`
   to `package.json`. The preload maps Vite `?url` imports to an empty string.

7. **Docs.** Suggested parity/verification line: “Alternate files per
   movie/episode: explicit web and TV selection, operator-reviewed labels,
   per-version resume with confirmed switching; never inferred from filenames.”

## Route contract

All routes need a signed-in device with an active profile. They honour
`X-Lantern-Profile` / `?profile=`, and a mismatch gives `409`. POST bodies are
strict JSON (unknown keys give `400`). `:titleId` and `:fileId` are URL path
segments.

| Method | Path                                     | Body / query                                                                                                                   | Response                                    |
| ------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| GET    | `media-versions/:titleId`                | `?episode=:episodeId` (required for series, forbidden for movies)                                                              | `MediaVersionList`                          |
| POST   | `media-versions/:titleId/playback`       | `{ episodeId: string \| null, fileId, mode?: 'auto'\|'direct'\|'remux', audioTrack?, startTime?, cap?, burnInSubtitleTrack? }` | `PlaybackSession` (same as `POST playback`) |
| POST   | `media-versions/:titleId/progress`       | `{ itemId, fileId, position, duration, completed, sessionKey? }`                                                               | `{ ok: true }`                              |
| GET    | `media-versions/:titleId/manage`         | —                                                                                                                              | `MediaVersionAdmin` (server administrators) |
| POST   | `media-versions/:titleId/labels/:fileId` | `{ label: string \| null, edition: MediaEdition \| null, note?: string \| null, expectedRevision }`                            | `MediaVersionAdmin` (server administrators) |

Errors: `400` for a missing or invalid episode or body, `403` for a non-admin on
the admin routes, `404` when the title is hidden for this profile, when the
version does not belong to this title and episode, or when the file is absent
or unreadable (the message is the same whichever title owns the file), `409`
for a profile switch, a stale `expectedRevision` or a source change during
playback start.

`MediaVersion` fields (see `src/lib/media-versions.ts`): `fileId`, `ordinal`,
`label`, `edition`, `note`, `reviewed`, `displayName`, `isDefault`, `selected`,
`duration`, `resolution`, `container` (from the stored MIME type, e.g. `MP4`),
`sizeBytes`, `origin` (`library | download | demo | other`), `libraryName`
(the operator's library name, never its folder), `subtitles` (readable sidecars
of this file only) and `resume { position, duration, completed, basis }`. No DTO
contains a path, a filename, a library folder or a provider setting. The
fields come from the existing catalogue (library probe duration and height,
MIME) and need no codec probing.

## Rules

**Which files are versions.** Present rows with `title_id = :titleId` and
`episode_id IS :episodeId` (NULL for movies) whose path still passes
`mediaPath` (configured, online library root, not a cache, live buffer or
recording root). The **default** is the first such file. That is exactly the
file `titleDto` puts in `Title.fileId` / `Episode.fileId`, so version-unaware
clients keep playing it.

**Playback checks.** `startVersionPlayback` → `startPlayback(…, { expect })`.
`source()` in `playback.ts` verifies `file.title_id`, `file.episode_id`, that
the episode belongs to the title and that the title kind matches. It checks
before probing, after probing (together with the active-profile and
fingerprint checks) and on every playback resource request. A rescan that
reassigns the file, an age-rating change, a media-root change or a profile
switch during the async probe fails closed, and an open session stops serving.

**Progress and resume.** `saveVersionProgress` calls the ordinary
`saveProgress`, so history, Continue Watching, completion and next-episode
selection are unchanged. It then records `(profile, file)` in
`media_version_progress` with the `progress.activity_order` it produced. For
one profile and item:

- `selected` is the file of the newest version row, or the default when that
  file is no longer available (`selectionUnavailable: true`).
- `resume.basis = 'version'`: the position saved while that exact file played.
- `resume.basis = 'legacy'`: if the ordinary `progress` row is newer than every
  version row, the last write came from a version-unaware path (an older
  client, which only plays the default file, or a manual watched toggle). That
  position is then reported for the default file only. Other versions' older
  positions count as superseded (`none`), because Lantern cannot tell whether
  the household meant to reset them.
- `resume.basis = 'none'`: start from the beginning.
- Completed versions replay from zero (same rule as ordinary resume).

Saving accepts a file that became unavailable mid-playback, because the
position still describes what was watched. It rejects a file that belongs to
another title or episode, and in that case writes nothing.

**Switching.** Web and TV both show the same explicit prompt
(`versionSwitchPrompt`): the timing notice, the fact that the current version's
place stays saved, and then _Resume <target> at <its own position>_ (only when
the target has one), _Start <target> from the beginning_, or _Keep watching
<current>_. On confirmation the clients:

- save the current file's position against the current file;
- open the new file with no audio index (the server picks it from the
  profile's language and role preferences), no caption selection (sidecars and
  embedded tracks come from the new file; the profile's subtitle language picks
  the default), no carried seek target, and `remux` reset to `auto`
  (remux is codec specific);
- start a new viewing-session key, so each version gets its own history entry
  and earlier entries are not overwritten.

Quality caps and audio/subtitle language preferences are profile settings and
apply as usual. Audio, quality and mode changes inside one version reopen the
same file.

**Labels.** Only server administrators (`requireManager(admin)`, no demo
bypass) can label present, authorized files of a title they can see. Labels
are plain text (no control characters, at most 60 characters), with an
optional edition (`theatrical | extended | directors-cut | unrated |
remastered | special | other`) and a note of at most 200 characters.
`expectedRevision` prevents silent overwrites (`409`). Every change, including
clearing a label, is appended to `media_version_events`. The admin view also
lists unavailable files (read-only) so that labels and history stay visible.

## Clients

- **Web.** `PlayerPage` loads `media-versions/:titleId[?episode]` once, and
  opens the selected version at its own resume point. It shows a _Version_
  picker when there are two or more versions, and confirms a switch with
  `VersionSwitchDialog`. Progress goes to `media-versions/:titleId/progress`
  with the playing `fileId`. Sidecar `<track>`s come from the active version.
  If the route returns `404`, the legacy flow runs unchanged.
- **TV (`clients/tizen/main.ts`).** _Resume/Play_ opens the remembered version.
  _Choose version_ on the title page lists the versions with their own
  positions. While playing, a _Version_ control leads to a confirmation page
  with the same three choices. Remote Back, the heartbeat and end-of-stream
  saves are attributed to the playing file. Next episode opens that episode's
  own remembered version, or its default.
- **Fix included.** `VodVideo` now keeps the intended start position when it is
  disposed before media metadata loads. Before, a quick audio, mode or retry
  re-open could save position 0 over the real resume point.

## Tests

- `tests/media-versions.test.ts`: real SQLite and real ffmpeg fixtures. Covers
  path-free version lists, sidecar and embedded subtitle isolation, wrong
  title, wrong episode, movie/series mismatch, absent, deleted and
  outside-root files, reassignment, profile switch and media-root change during
  the async probe, open sessions dying after reassignment, per-version and
  legacy resume, profile isolation, the fallback when a remembered version
  disappears, label revisioning, audit, admin-only access, and strict bodies.
  It also tests the HTTP contract through `versionedHandler`: cookie auth,
  profile header, CSRF, a range stream of the chosen version, and rejection of
  `path` keys.
- `tests/media-versions-tizen.test.ts`: the packaged TV app with fake AVPlay.
  Covers pairing, Resume opening the remembered version at its own position,
  subtitle isolation, an audio change staying on the same file, the switch
  confirmation (no carried audio index, start at 0, saved per file), switching
  back with the target's own resume offered, Back saving against the playing
  file, and the _Choose version_ page.
- `tests/media-versions-web.test.tsx` (Bun): the real `PlayerPage` against the
  real handler. Covers opening the remembered version, `<track>` isolation
  including embedded tracks, no playback before confirmation, no carried audio
  index, per-file progress, separate session keys, the pre-metadata dispose
  regression, and the legacy fallback when the route is missing.

## Limitations

- File ids for library files derive from the path. A renamed or moved file
  becomes a new id, so its label and per-version positions do not follow it.
  The old row stays (absent) with its label history in the admin view.
  Re-label after reviewing. Lantern deliberately does not guess the
  correspondence.
- A version-unaware client (an older TV build) still plays `Title.fileId` at
  `Title.position`. If the household last watched another version on a newer
  client, `Title.position` is that version's position. Only clients that
  predate this change are affected. Both shipped clients are version-aware.
- There is no `?version=` deep link for `/watch/$id` (it would need a route
  change). Versions are chosen in the player, or from the TV _Choose version_
  page.
- Edition choice does not carry across episodes. Each episode remembers its
  own last-watched version, because a label on one file says nothing about
  another.
- Verified with happy-dom, fake AVPlay and real ffmpeg fixtures. Not yet
  exercised in a real browser or on a Samsung TV. The independent test server
  runs without the HTTP adapter until the parent mounts it, so both clients
  show the legacy flow there.

The native integration also delays a real progress save while remote Back navigates away, then verifies that neither a version confirmation nor an audio reopen can replace the newer screen or restart obsolete playback. The navigation guard is shared by film, live/archive and library navigation.
