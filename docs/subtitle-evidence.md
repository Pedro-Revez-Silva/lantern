# Subtitle check evidence (read-only Subtitler import)

Lantern can show what an existing Subtitler ownership catalogue records about a sidecar caption that Lantern already plays. This is **read-only evidence display**. It does not generate, repair, translate, transcribe, sync or replace subtitles, and it is not subtitle-ownership parity.

Off by default. Nothing is read until an operator configures a catalogue.

## What a viewer sees

Beside the current subtitle choice, for Lantern sidecar captions of the file that is actually playing:

| State                   | Badge                   | Meaning                                                                                                                 |
| ----------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `sampled`               | Sampled check           | Words and timing matched the audio in a few short samples. Not every line was checked.                                  |
| `timing_only`           | Timing only             | Timing was aligned (speech patterns or another subtitle). Words were not compared.                                      |
| `translated_unverified` | Translation not checked | Translated words were not compared with the audio. Inherited timing is reported as copied, never as proof of the words. |
| `unverified`            | Not checked             | A record exists but makes no supported check claim (including unknown or future owner states).                          |
| `unavailable`           | No check record         | No current evidence: no record, changed file/caption, reported problem, unreadable caption or catalogue unavailable.    |

No state says "verified". Regional variants (for example `pt-PT`) carry an explicit note that regional spelling and vocabulary were not checked: Subtitler's audio comparison works on the base language, and Lantern never treats a filename or language tag as proof of Portugal Portuguese.

Embedded tracks, "Off" and captions without evidence show nothing. Evidence never changes caption selection, exact-language matching, version resume or AVPlay track state, and any failure (including the route being absent) leaves playback exactly as before.

## Configuration

| Variable                      | Meaning                                                                                                                                                   |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LANTERN_SUBTITLER_CATALOGUE` | Absolute path of an existing `ownership.sqlite`. Unset: feature off.                                                                                      |
| `LANTERN_SUBTITLER_PATH_MAP`  | Optional explicit prefix mappings, `owner=local;owner=local` or JSON `[{"owner":"/movies","local":"/srv/media/movies"}]`. Unset: owner paths equal local. |

Mappings are exact prefixes only, resolved against the local filesystem. Nested, relative, unnormalised or offline prefixes, or a malformed value, make evidence `unavailable` (fail closed); they never fall back to identity or to a filename/title lookup.

Lantern needs read access to the catalogue file and its directory. While Subtitler runs, its `-wal`/`-shm` files exist. When it is stopped and the directory is writable, SQLite's read-only connection may create empty `-wal`/`-shm` files; it never writes database pages. A read-only directory without them makes evidence unavailable until the owner runs again.

## What must match

For each Lantern sidecar of the explicit file (same title, episode and version checks as playback, profile age restriction, authorised media roots):

1. the resolved media path maps to one owner path;
2. the owner `media` row and the `captions` row (exact `language`, for example `pt-PT`, never `pt` or `pt-BR`) both carry the current media `device:inode:size:mtime_ns`, compared as 64-bit integers;
3. the record's `data.output` maps back to exactly this caption's resolved path, `data.internal_source` is not set and `data.sha` equals the row's `sha`;
4. SHA-256 of the caption's current raw bytes (at most 2 MB, read once with identity checks before and after) equals the recorded hash;
5. no `rejected` row or unapplied `feedback` row names those bytes.

After the caption reads, the profile (via `checkedProfile`), title visibility, file assignment, sidecar rows, media identity and caption identity are rechecked; any change yields `changed` or the ordinary 404/409. The catalogue is then read synchronously in one read transaction on a `readOnly`, `query_only` connection with a 250 ms busy timeout. Only the named columns of rows addressed by exact path/language are read; `data` over 64 KiB, malformed fingerprints/hashes/JSON, duplicate rows, unknown schemas or a busy/absent/corrupt file are `unavailable`.

Only the projected state leaves the server: caption id, status, timing class and a coarse reason. Paths, filenames, hashes, source/provider identifiers, owner titles, diagnostics and credentials never do.

## Known limits

- **mergerfs/union pools fail closed.** Subtitler fingerprints the backing branch (`user.mergerfs.fullpath`); Lantern stats the pool path it streams and does not read branches outside its authorised roots. Device/inode then differ and evidence is `changed`. A bind mount of the same filesystem in both namespaces works.
- The library scan recognizes the owner's exact `<stem>.subtitler.pt-PT.pt.srt` and `<stem>.subtitler.en.srt` names, alongside ordinary exact-language sidecars. Generic Portuguese and Brazil Portuguese names never become `pt-PT`. Discovery identifies a language label, not its correctness; evidence still needs every identity and hash check above.
- Different device numbering between the owner's container and Lantern (unusual for bind mounts) fails closed.
- Evidence is a snapshot of the owner's record; Lantern does not request rechecks, report problems or follow owner progress.
- Physical Samsung acceptance of the TV display is not done.

## Integrated server, web and TV behavior

- Server: `src/server/subtitle-evidence.ts`
  - `StoreOptions.subtitleEvidence` is populated by `subtitleEvidenceOptionsFromEnv(process.env)` in `getStore()`.
  - The authenticated `GET /api/subtitle-evidence/:titleId?file=:fileId[&episode=:episodeId]` route returns `SubtitleEvidenceList`, with 30 lookups per device per minute. It never accepts a filesystem path.
- Shared contract and wording: `src/lib/subtitle-evidence.ts` (browser-safe).
- Web: the current file's subtitle choices include evidence badges and a note for the selected caption. The query is scoped to profile and exact file, discarded when unused and refreshed when reopened; it does not gate playback.
- TV: the lookup starts after the player opens and controls exist. Choice IDs, order and selection stay unchanged. A late response after Back, a version change or a profile change is discarded; a caption response for an older selection cannot restore its text. The selected caption's note disappears for Off and embedded tracks.

Tests use synthetic catalogues with Subtitler's schema and real file bytes. The HTTP scan test verifies discovery of both canonical languages, changed caption hashes, private responses and content restrictions through the mounted handler. Web and Samsung version-player tests exercise the displayed badges and selected-caption note through real APIs. Physical Samsung and an actual owner's catalogue remain separate acceptance checks.
