# Media libraries and incremental scanning

Lantern catalogues files from one or more operator-configured media libraries.
Each library has a stable id, a display name, a kind and a folder. Folders are
server configuration only: HTTP never accepts a path, and no DTO returns one.

## Integration contract

The feature works today through lazy schema creation and the existing
`scanLibrary(store)` / `libraryStatus(store)` exports. Configuration, HTTP, source-library filtering and the web status/scan panel are now integrated. The contract below documents those connections. All imports are from
`src/server/library-sources.ts` unless stated.

1. **Configuration (`src/server/http.ts`, `getStore`).** Pass the raw variable;
   validation happens server-side and fails closed:

   ```ts
   libraries: process.env.LANTERN_LIBRARIES,
   ```

   Either add `libraries?: LibraryDescriptor[] | string` to `StoreOptions` in
   `store.ts`, or cast the options object to `LibraryStoreOptions`.
   `LANTERN_MEDIA_ROOT` keeps working as the legacy library `media`.

2. **Schema (`store.ts` constructor or right after `new Store` in `getStore`).**
   Call `ensureLibrarySchema(store)`. It is idempotent and is also called lazily
   by every library entry point, so existing databases migrate on first use. It
   creates:

   ```sql
   CREATE TABLE IF NOT EXISTS library_sources (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL,
     message TEXT NOT NULL DEFAULT '', scanned_at TEXT, succeeded_at TEXT,
     discovered INTEGER NOT NULL DEFAULT 0, probed INTEGER NOT NULL DEFAULT 0,
     reused INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0,
     missing INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE IF NOT EXISTS library_probes (
     path TEXT PRIMARY KEY, library_id TEXT NOT NULL, device TEXT NOT NULL, inode TEXT NOT NULL,
     size TEXT NOT NULL, mtime TEXT NOT NULL, ok INTEGER NOT NULL, duration REAL NOT NULL DEFAULT 0,
     resolution TEXT, probed_at INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS library_probes_identity ON library_probes(device,inode,size,mtime);
   ALTER TABLE files ADD COLUMN library_id TEXT;      -- only when missing
   CREATE INDEX IF NOT EXISTS files_library ON files(library_id,present);
   ```

   `files.library_id` is library membership only. File ids, title ids, episode
   ids, progress, requests and history are not keyed on it. Leave it `NULL` for
   `download` and `demo` rows.

3. **Scan endpoint (`POST library/scan`).** Parse the body with
   `libraryScanRequest` (strict zod: `{}` or `{ "library": "<id>" }`, so `path`
   or other keys are rejected) and call
   `scanLibrary(store, { libraryId: input.library })`. Keep the manager check.
   `scanLibrary` has its own per-store lock (`409 A library scan is already
running.`), so it also covers overlap between HTTP and the scheduled job. The
   HTTP-level `scanning` flag can stay or go.

4. **Status endpoint (`GET library/status`).** No routing change.
   `libraryStatus(store)` now returns `LibraryStatus & LibrarySourcesStatus`.
   Extend `LibraryStatus` in `src/lib/types.ts` with:

   ```ts
   libraries: LibrarySource[]
   configurationError: string | null
   unassignedFiles: number
   ```

   (types from `src/lib/library-sources.ts`). `mediaRootConfigured` now means
   "at least one library is configured" (legacy or explicit). The scan button
   can keep using it.

5. **Catalogue filter (optional, `domain.ts` catalogue/browse).** For
   `?sourceLibrary=<id>`, call `libraryTitleIds(store, id)`. It validates the id
   against configuration (`400 Choose a configured library.` /
   `404 Unknown library.`) and returns the title ids with at least one present
   file in that library. Then intersect with the existing profile-filtered
   rows. `titleLibraries(store, titleId)` returns
   `{ id, name, kind, available }[]` for a title DTO field if one is wanted.

6. **Server overview (`overview.ts`).** Replace `!!store.options.mediaRoot` with
   `librariesConfigured(store)`.

7. **UI (`pages.tsx`, Media library card).** Mount
   `<LibrarySources status={status.data} admin={admin} busy={busy} onScan={(id) => …} />`
   from `src/components/library-sources.tsx`. `onScan` posts
   `{ "library": id }`. The existing "Scan library" button posts `{}` and scans
   every library. The "no media folder" note should mention `LANTERN_LIBRARIES`.

8. **Jobs (`jobs.ts`).** No change is required. The scheduled `library` job calls
   `scanLibrary(store)`. If any library fails, the job fails after the
   successful libraries have committed (see "Scan results and errors").

## Configuration

```sh
LANTERN_LIBRARIES='[
  {"id":"films","name":"Films","path":"/srv/media/films","kind":"movies"},
  {"id":"shows","name":"Shows","path":"/srv/media/shows","kind":"series"},
  {"id":"family","name":"Family videos","path":"/mnt/nas/family","kind":"mixed"}
]'
```

| Field  | Rule                                                                                 |
| ------ | ------------------------------------------------------------------------------------ |
| `id`   | `^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$`, unique. Stable: membership is keyed on it. |
| `name` | 1–60 characters, unique (case-insensitive). Shown in the UI.                         |
| `path` | Absolute. May be a symlink; its real path is what gets authorised.                   |
| `kind` | `movies`, `series` or `mixed` (default).                                             |

The limit is 32 libraries. Unknown keys are rejected.

- **Fail closed.** Malformed JSON, a bad field, a duplicate id or name, or the id
  `media` while `LANTERN_MEDIA_ROOT` is set all disable every
  `LANTERN_LIBRARIES` entry. Status then reports `configurationError`. The
  message never contains a path. The legacy root keeps working.
- **Legacy root.** `LANTERN_MEDIA_ROOT` becomes library `media` ("Media
  library", kind `mixed`). It keeps its old behaviour: a download root or cache
  inside it is skipped rather than rejected. It can sit alongside explicit
  libraries as long as their folders do not overlap.

### Disjoint physical roots

Lantern compares the real paths of configured folders, or the lexical path when
a folder is offline. These conditions disable a library (state `invalid`, scan
returns `409`, and its files are not authorised for playback):

- It overlaps another library: equal, nested inside it, or containing it. Both
  libraries are disabled.
- It overlaps the download root, the playback cache, the live cache, the
  recordings archive or the demo media. The default `.data/playback-cache` and
  `.data/iptv-cache` count even when not configured.
- Its configured folder is a symlink into any of those.

Cache, live-buffer and recording folders separately refuse to sit inside any
configured library folder, including offline or invalid ones (`mediaRoots`).
Paths from a malformed `LANTERN_LIBRARIES` are protected too.

## Path authorisation

The scanner, `streamFile`, `subtitleFile`, catalogue readiness
(`readableMedia`) and playback probing all go through `mediaPath`:

- The real path must be a readable regular file inside an **online, valid**
  library, the download root or the demo root.
- Anything inside the playback cache, the live cache or the recordings archive
  is denied. This holds even when a legacy library contains one of them.
- An offline or invalid library grants nothing. Its files show as unavailable
  without being marked missing.
- The scanner skips hidden entries and every symlink (files and folders). Each
  candidate and subtitle sidecar must also resolve inside the library being
  scanned. Sidecars must be regular files, so a sidecar symlink into another
  library is ignored.

## Scanning

`scanLibrary(store, { libraryId? })` scans every configured library in
configuration order, or one library. Each library is discovered, probed,
classified and committed **in its own transaction**.

New files with combined or ambiguous episode markers (such as `S01E02E03`)
are skipped before probing. Other single episodes still scan normally. The scan
reports how many files need review; each needs an explicit episode-boundary
review before it can be added. No episode, playable file or probe is created for
these skipped files. Already catalogued ambiguous identities still refuse the
scan and preserve that library unchanged until reviewed.

An ordinary episode title after the one marker is not a second episode:
`S01E01 - Echoes`, `S01E01 - Episode 1`, `S01E01 - Endgame` and `S01E01 - E.T.`
are single episodes. A following `E` with a number, however many spaces or
punctuation marks separate them (`E02`, `E 02`, `E [  02`, `[E02]`), a dash of
any kind followed by a number (`S01E01-02`, `S01E01 - 24 Hours`) or another
season marker anywhere in the name (`S02-S03`, `Season 2`) still needs review. A new episode file is named
after the text before its marker, without a trailing dash that is separated by
a space, so Sonarr’s default `Pioneers - S01E01 - Pilot` belongs to the
existing series “Pioneers”, while a hyphen attached to a name (`Signal-`) is
kept. A series that a library scanned earlier already holds under the literal
spelling (“Pioneers -”) keeps receiving such files until it is consolidated;
only when no unconsolidated title has the literal spelling does the trimmed
one apply. Two titles with the selected spelling still refuse the library as
ambiguous; the scan never falls through to the other spelling. Files already
catalogued keep their title and episode; a rescan never rebinds or merges
them, and consolidated titles are followed to the series that remains.

### What never marks files missing

A library only marks files missing when its own scan finished cleanly. Even
then it only touches files whose membership is that library. Nothing is
committed for that library when:

- **It is offline.** The folder does not resolve to a directory. State
  `offline`, `503`.
- **It looks unmounted.** The root has no entries at all while catalogued files
  belong to it. State `offline`, `503`, with "as if its drive were not mounted".
  A root that still has any entry (for example only subtitles) is scanned
  normally, and missing videos are marked missing.
- **It changed mid-scan.** Before commit, the folder no longer resolves to the
  same real path on the same device. State `offline`.
- **Classification failed.** An ambiguous catalogue identity, a path mapped to
  several identities, an already catalogued combined episode, or a series needing
  source-numbering review. The same holds for an unreadable folder, a file
  outside the library, or more than the configured per-library video-file limit. State `failed`. The
  existing messages are kept.
- **It was interrupted.** Server shutdown, background lease loss or any
  execution checkpoint. State `interrupted`. The original error is rethrown
  immediately, so later libraries are not scanned. Libraries that already
  committed stay committed.

Library rows with no membership (`library_id IS NULL`, written before this
feature) or with an id that is no longer configured are **adopted** by the
library whose real folder contains them, inside that library's commit. File ids
(`file-<sha256(real path)>`), title ids and episode bindings do not change.
Files outside every configured library are left untouched. They are not
authorised for playback, so they show as unavailable.

### Scan results and errors

A successful scan returns `LibraryScanResult`:

```ts
{ files, titles, libraries: LibraryScanOutcome[] }
// outcome: { id, name, state, message, files, titles, probed, reused, unprobed, skipped, missing }
```

- **All requested libraries succeed:** the scan returns the result above.
- **A single requested library fails:** its original error is rethrown with its
  status, so older callers and regexes keep working.
- **Several were requested and any failed:** the successful libraries commit
  first. Then a single error is thrown: `503` if every failure was offline,
  otherwise `409`. Its message is `"<Name>: <message> …"`, followed by "The
  other libraries were scanned." when some succeeded.
- **Every outcome is persisted** in `library_sources` and shown by status.

### Library kinds

The kind only constrains **new** discoveries:

- In `movies`, files with an episode marker are skipped.
- In `series`, files without one are skipped, except a new file named by one
  absolute number or air date that a [reviewed source-coordinate alias](source-coordinate-aliases.md)
  maps to an existing episode.
- `mixed` uses filename classification as before, but a new file named by an
  absolute number or air date binds only through such an alias and is
  otherwise skipped rather than catalogued as a film.

Skipped files are counted in `skipped` and are not catalogued. A file that
already has a catalogue binding is never reclassified or reassigned.

### Incremental probing

ffprobe runs only when needed:

- **Probe cache.** Each catalogued file has a `library_probes` row: real path,
  device, inode, size, `mtimeNs` and the probe result. It persists in SQLite
  across restarts.
- **Reuse.** If the path's device, inode, size and mtime are unchanged and the
  previous probe succeeded, its duration and height are reused (`reused`).
  Otherwise the file is probed again (`probed`). Overwriting a file changes its
  size or mtime, so it is re-probed and its row gets the new duration and
  resolution under the same file id.
- **Failures are not cached.** A file ffprobe cannot read (`ok = 0`) is probed
  again on every scan. It stays catalogued by filename semantics with
  duration 0, as before, and shows up as `unprobed`. `probed` means only that
  ffprobe parsed the container. It is not a codec, decode or playback
  validation, and readiness is not claimed beyond that.
- **Everything else re-runs.** Probe reuse is the only shortcut. Every scan
  still revalidates every path (real path, containment, readability), reapplies
  reviewed series sources and episode aliases to unbound files, keeps existing
  file bindings, and rediscovers subtitle sidecars.
- **Pruning.** Probe rows for paths inside the library that were not discovered
  are removed at commit.

### Moves and renames

A file that is new at its path is matched against the probe cache by physical
identity: device, inode, size and mtime, in any library. The match counts only
when the old path no longer exists, exactly one cached path matches, and only
one candidate in this scan has that identity. Hard links and copies are
therefore never merged.

- **Same filename, new folder** (for example moved into `Season 1/`, or from
  the legacy root into a new library). The probe is reused. The previous title
  and episode binding is carried over, with its reviewed `file_episode_sources`
  provenance. The new path gets a new file id, and the old row is marked
  missing when its library scans. Progress and history are keyed on title and
  episode ids, so they carry over.
- **Changed filename.** Only the probe is reused. The file is classified afresh,
  because the rename may be a deliberate numbering correction.

## Status

`librarySourcesStatus(store)`, included in `libraryStatus(store)`, returns
`LibrarySourcesStatus`. It is read-only and contains no paths or provider
settings:

- `libraries[]`: `id`, `name`, `kind`, `legacy`, `available`, `state`,
  `message`, `lastScan`, `lastSuccess`, `files`, `titles`, `probed`,
  `unprobed` and `skipped`.
  - `available` is live: the library is valid and its folder resolves now.
  - `state` is the outcome of the last scan: `never-scanned`, `ready`,
    `offline`, `failed` or `interrupted`. `invalid` means a configuration
    problem.
  - `unconfigured` lists ids that still own present files but are no longer
    configured.
  - When a library is offline right now, `message` says so even if the last
    scan was `ready`.
- `configurationError` is set for a malformed `LANTERN_LIBRARIES`.
- `unassignedFiles` counts present library files with no membership yet. They
  are assigned on the next scan.

## Limits

- **500 video files per library per scan** by default, with recursion depth 12.
  An operator can set `LANTERN_SCAN_MAX_FILES` (1 to 50000). A library over its
  budget is refused with nothing changed. See
  [library-scan-budget.md](library-scan-budget.md).
- **No filesystem watching.** Scans are manual or scheduled. Incremental scans
  still walk and `stat` every file, and only skip ffprobe.
- **Empty-root detection is a heuristic.** A drive that unmounts but leaves
  entries in the mount point (for example a placeholder file) is scanned as
  mounted. Its missing files are then marked missing. They come back with the
  same ids when the drive returns and is rescanned.
- **Library membership follows the real path.** Re-pointing a library id at a
  different folder marks the old folder's files missing on the next scan. Files
  found at the new location get new file ids. Title and episode identities are
  reused through the normal name and episode matching.
- **No hashing.** Physical identity is device, inode, size and mtime (ns).
  Content hashes are not computed.
- **Interruption stops the scan.** An interrupted multi-library scan stops at
  the interrupted library. Earlier libraries stay committed and later ones are
  not attempted.

Tests: `tests/library-sources.test.ts`. It uses real ffmpeg-generated H.264
media, plus deliberately unreadable fixtures.

The integrated catalogue uses `sourceLibrary=<id>` because the existing `library=true` flag continues to mean the personal library view. Catalogue facets list only libraries containing titles visible to the active profile. Detailed per-library health/counts are returned only to native administrators; normal profiles retain the existing aggregate status and do not receive operator diagnostics.

## Reviewed file identity corrections

[Single-file binding correction](file-bindings.md) lets native administrators review and confirm an existing file’s correct film or exact known episode. The file ID and bytes stay fixed; native progress/history and original source evidence remain attached to their existing identities. Reviewed bindings survive rescans even when the filename describes the old item. An overlapping scan whose binding basis changed refuses to commit that library and asks for another scan. Same-name moves inside a library carry the reviewed binding to the new file entry. Combined-file and absolute/date inference remain unsupported; single absolute/date files use [reviewed aliases](source-coordinate-aliases.md).

Eligible whole-episode files already catalogued by an ordinary scan can use a separate [reviewed range conversion](existing-file-range-conversion.md). This preserves the source row, bytes and original provenance while registering 2–8 explicit native episode ranges. History, progress, imported state, open/pending playback, ambiguous physical claims and moved/replaced sources refuse conversion. Never-catalogued registration retains its separate stricter provenance contract; neither flow guesses combined episode identities from filenames.
