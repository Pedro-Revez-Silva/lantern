# Trimmed recording copies

A reviewed trim saves a chosen range of decoded video frames as a **new recording**. The original recording is never edited: its fragments, keys, initialization maps, metadata, events (except one added audit line), quality versions and everyone’s viewing progress stay as they were. Nothing is deleted automatically.

Modules: `src/server/dvr-edits.ts` (schema, analysis, worker, publication, HTTP adapter), `src/lib/dvr-edits.ts` (shared types, limits, time formatting), `src/components/dvr-edits.tsx` (web section and dialog) and the trim pages in `clients/tizen/main.ts`.

## What can be trimmed

- A recording in `complete`, `partial` or `cancelled` state with captured media on every track, no capture lease and a closed recording window (`ends_at` in the past, so a retry cannot add fragments later).
- The requester must be the recording owner, its household manager or a native server administrator (the existing `canManage` rule), must currently pass the recording’s content limit and must have recording permission. The recording owner must still be an enabled profile with recording permission; the copy belongs to the **source owner**, and the requester is kept in provenance.
- Demo profiles cannot trim.

Supported media (checked before any work; refusals say why and leave the original untouched):

| Source                                                                                                                                   | Copy                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Progressive 8-bit 4:2:0 SDR H.264 video up to 3840×2160, ≤120 fps, in TS or fragmented MP4, plain or AES-128 (keys decrypted in process) | Re-encoded H.264 (High profile, CRF 18, `veryfast`, 4 s segments, ≤30 Mbit/s) at the **source’s decoded resolution**, as **one** rung                                                                                                          |
| Alternate audio renditions (AAC, MP3, MP2, AC-3, E-AC-3; 1–6 channels) in the video’s audio group                                        | Each re-encoded separately as AAC with the same channel count. `NAME`, `LANGUAGE`, `CHARACTERISTICS`, `DEFAULT`, `AUTOSELECT`, `GROUP-ID`, `CHANNELS` are copied exactly (generic `pt` stays `pt`, `pt-PT` stays `pt-PT`)                      |
| One muxed audio stream inside the video variant (no alternate audio)                                                                     | Muxed AAC in the single variant                                                                                                                                                                                                                |
| WebVTT subtitle renditions in the video’s subtitle group                                                                                 | Cue text, identifiers, settings, STYLE/REGION blocks kept verbatim; cues retimed to the new start, clipped at the edges, de-duplicated across segments, 5-minute WebVTT segments with an `X-TIMESTAMP-MAP` matching the copy’s first video PTS |
| Lower-quality rungs with identical audio/subtitle groups and audio layout                                                                | Not recreated (explained in the review)                                                                                                                                                                                                        |
| Audio-only fallback variants that are byte-identical to an audio rendition                                                               | Not recreated; the same audio stays available as an audio track                                                                                                                                                                                |
| Timed metadata (ID3/SCTE data streams)                                                                                                   | Not copied (explained in the review)                                                                                                                                                                                                           |

Refused: HDR (PQ/HLG transfer or `VIDEO-RANGE`), 10-bit or non-4:2:0 video, interlaced video, non-H.264 video, declared or embedded closed captions (`CLOSED-CAPTIONS` other than `NONE`, or CEA-608/708 side data), bitmap/teletext subtitle streams, IMSC/TTML or encrypted subtitles, packed audio (raw ADTS/ID3) renditions, several muxed audio streams, muxed audio combined with alternate audio, audio/subtitle tracks outside the video’s groups, audio-only variants that are not duplicates, lower rungs with different audio, declared channel counts that do not match the media, spatial/JOC layouts with more than six channels, initialization changes without a discontinuity, a range crossing a capture break, ranges under one second or over four hours, and ranges that need more than the reconstruction byte limit.

## Timeline and frame boundaries

Times are on the source recording timeline: the archive’s playlist durations decide where each continuous part (between HLS discontinuities or capture runs) starts, and decoded video timestamps decide positions inside a part (`time = partStart + (pts − firstDecodedPts) × timeBase`). Players can display positions that differ by a few hundredths of a second from this timeline.

- **Start** is inclusive: the decoded frame on screen at the requested start.
- **End** is exclusive: the decoded frame on screen at the requested end is the first one left out. Requesting the end of the recording keeps its last frame.
- The review returns the normalised boundary times, the nominal frame number at the source frame rate, the continuous part, the duration and the approximate frame count. The worker counts the exact frames (demux-only packet scan from a keyframe-aligned window) and verifies that the encoded copy has exactly that many frames at the source resolution before publishing.
- Each video fragment window gets one extra fragment of decoder context on each side; boundaries are located by decoding a few fragments around each point (widening when needed) and cut at midpoints between neighbouring frame timestamps, so frame selection does not depend on rounding. Audio is cut on the same clock at the exact boundary times and padded/trimmed to the copy duration.

## Confirmation binding

`POST recording-edits/preview` returns `confirmation`, a SHA-256 digest over: the trim format version; the source revision (recording identity, owner, channel, state, master, effective classification, window end, lease, title/description, all track rows and all fragment rows including asset/key/init/IV and order); a permission snapshot of the requester (profile, account, effective age limit, recording permission, manager flag, can-manage and content-allowed results, source owner); the normalised boundaries (part, start PTS, end PTS, end-of-recording); the copy title; the track plan (kinds, names, languages, roles, actions) and the selected source track ids.

`POST recording-edits` recomputes the full analysis, compares the digest, then rechecks the profile, permissions and source revision inside the write transaction before queuing. The worker recomputes the analysis again before work, checks lease/permissions/source revision at every phase and every 5 s heartbeat, and repeats the check inside the publication transaction. Any change (metadata edit, reclassification, new fragments, permission or profile change, device profile switch between review and confirmation) prevents publication with a readable message.

## Durable work

`dvr_edit_jobs` (lazy schema) is the queue. States: `queued`, `running` (30 s lease, 5 s heartbeat), `retry`, `complete`, `failed`, `cancelled`. Phases: `checking`, `reconstructing`, `verifying`, `encoding`, `publishing`, `done`; encoding reports progress from FFmpeg `-progress`.

- One encoder at a time per server; at most three active trims per requesting profile and twenty server-wide, enforced inside both creation and retry transactions.
- A job whose lease expired (restart or crash) is retried automatically up to three attempts, then fails honestly. Transient encoder/process failures retry with back-off; permission, source-change, unsupported-media and size refusals fail without automatic retry. A full archive fails and can be retried by the user later.
- Cancel kills the encoder and keeps the original. Retry is offered only for retryable failures whose source revision is unchanged.
- A server stopping mid-trim returns the job to the queue.

### Private reconstruction and scratch

Work happens in a private, disk-backed directory: `recordingEditsRoot` (default `.data/recording-edit-work`). It must be empty on first use and gets a `.owner` marker bound to the recording archive’s stored identity; it must not overlap the recording archive, library/download roots or playback/live caches. Each preview and job uses its own `preview-<id>-<token>` / `job-<id>-<token>` directory (mode 0700), removed when the task ends. On worker start, a real directory and bounded regular non-symlink ownership marker must match this archive before cleanup. Only Lantern-named work directories not owned by a live task in this process are removed; other files are left alone. Reconstructed sources are decrypted media, so keep this directory private and on local disk (never `/tmp`/RAM-backed storage on this host).

FFmpeg/FFprobe run with a minimal environment (`PATH` only; no provider or service credentials), `-protocol_whitelist file`, explicit demuxers (`mpegts`/`mov` family) and only private scratch paths as inputs. Provider URLs, credentials and AES keys are never passed to FFmpeg. Reconstruction is bounded by `recordingEditsSourceBytes` (default 8 GiB per trim) and requires free disk space for the source window plus twice the estimated output plus 256 MiB.

## Publication, storage and backups

After verification the worker checks the archive allowance for the whole copy **before** writing any asset, so a full archive leaves no orphaned assets. Segments are written through the existing content-addressed `RecordingStorage.put` (24 MB per asset, quota and free-space checks), then one SQLite transaction inserts:

- a new `dvr_recordings` row: owner = source owner, same channel and `source_key`, `programme_id` NULL (so guide rules never treat the copy as a capture), state `complete`, the source’s effective classification, title `<source> · <start>–<end>`, the source description, `starts_at`/`ends_at` inside the source window and in the past (capture retry is impossible);
- `dvr_tracks`/`dvr_fragments` rows with new ids (no source track indices or positions are inherited) and, when the source fragments had programme dates, derived fragment dates so the existing classification sweep still covers the copy;
- a `dvr_edit_links` provenance row (source, job, range, frame count, source revision, PTS, selected/omitted source tracks, requester);
- audit events on the copy (`trimmed`) and the source (`trim-copy`), and the job completion.

Because the copy is an ordinary recording, existing archive playback (`master.m3u8`/`track`/`asset`), per-profile progress, quality caps, content limits, archive inspection/recovery and the checksummed backup inventory (`dvr_fragments` references) apply without special cases. The copy stores unencrypted media in the same private archive; the archive already holds captured AES keys, so this does not weaken its protection. If an asset write fails part-way (for example, another writer filled the archive between the check and the write), already-written content-addressed assets are retained and reported as `unused` by `bun run ops inspect` (see [operations](operations.md)); there is still no automatic deletion.

## HTTP adapter

`routeDvrEdits(context)` has the same shape as `routeDvrRules`:

| Method | Path                             | Body                                        | Result                                                                                  |
| ------ | -------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------- |
| GET    | `recording-edits?recording=<id>` | —                                           | `DvrEditStatus`: provenance (`derivedFrom`), `canTrim`, `reason`, up to 20 visible jobs |
| POST   | `recording-edits/preview`        | `{ recordingId, start, end }`               | `DvrEditPreview` (no writes)                                                            |
| POST   | `recording-edits`                | `{ recordingId, start, end, confirmation }` | `DvrEditJob`, 201                                                                       |
| GET    | `recording-edits/<job>`          | —                                           | `DvrEditJob`                                                                            |
| POST   | `recording-edits/<job>/cancel`   | `{}`                                        | `DvrEditJob`                                                                            |
| POST   | `recording-edits/<job>/retry`    | `{}`                                        | `DvrEditJob`                                                                            |

Bodies are strict zod schemas (`dvrEditPreviewSchema`, `dvrEditCreateSchema`). Jobs are visible to their requester and to profiles that can manage the source; titles of sources outside a profile’s content limit are shown as “Restricted recording”.

### Server integration

1. **Route** — in `src/server/http.ts`, next to the `dvr-rules` block (after `current`/`checkedProfile` are resolved):

   ```ts
   import { routeDvrEdits } from './dvr-edits.ts'
   // …
   if (path === 'recording-edits' || path.startsWith('recording-edits/')) {
     if (method !== 'GET')
       rateLimit(`recording-edits:${device}`, path.endsWith('/preview') ? 20 : 10)
     const result = await routeDvrEdits({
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

   This adapter is mounted. Trim Node, web and Samsung integration tests use the production `handleRequest`; the temporary route shim was removed.

2. **Startup** — `startBackgroundJobs` (`src/server/jobs.ts`) calls `startDvrEdits(store)` (idempotent; also calls `ensureDvrEditSchema`). Tests that start it call `settleDvrEdits(store)` before closing a store.

3. **Options** — `StoreOptions` and `getStore()` expose:

   ```ts
   /** Private disk-backed trim work directory; default .data/recording-edit-work. */
   recordingEditsRoot?: string
   /** Largest reconstructed source window per trim in bytes; default 8 GiB. */
   recordingEditsSourceBytes?: number
   ```

   The environment reader maps `LANTERN_RECORDING_EDITS_ROOT` and `LANTERN_RECORDING_EDITS_SOURCE_MB`. The image and Compose use `/data/recording-edit-work`, outside the archive root on the private data volume.

4. **Restore safe default** — `restoreBackup` (`src/server/operations.ts`) runs this cancellation alongside the other restore-disable statements:

   ```ts
   if (db.prepare("SELECT name FROM sqlite_master WHERE name='dvr_edit_jobs'").get())
     db.prepare(
       "UPDATE dvr_edit_jobs SET state='cancelled',phase='done',lease_owner=NULL,lease_until=0,message='Restored from backup; review the trim again.',updated_at=? WHERE state IN ('queued','running','retry')",
     ).run(Date.now())
   ```

   Completed copies and their `dvr_edit_links` restore like any recording. Their assets are already in the backup inventory through `dvr_fragments`.

5. **Styles (optional)** — the web dialog uses existing classes; `.trim-review` (the review block inside the dialog) is unstyled and can take the same spacing as `.access-form`.

6. **Parity/verification docs** — trimmed copies are implemented with the limits below; physical-device and real-provider acceptance remain open.

## Clients

**Web** — `RecordingTrims` is mounted on the recording detail page (`src/components/recordings.tsx`). It shows provenance for a copy (with a link to the original when visible), a **Create a trimmed copy** action only when `canTrim`, a reason for managers when trimming is unavailable, and job rows with phase/progress, **Open copy**, **Cancel trim** and **Retry trim**. The dialog takes start/end in `h:mm:ss.mmm` or seconds (or the page player’s current position), reviews the normalised frames, tracks, notes and storage estimate, offers one-frame nudges, focuses **Keep original only** and sends the reviewed values with the confirmation. Editing a field discards the review; slower stale reviews are ignored. Unchanged fields keep their exact reviewed frame timestamp separately from the millisecond display, so editing the other boundary cannot move them. Duration hints share the server’s floating-point tolerance. It says “Trim queued” on confirmation and “Saved as a new recording” only after the job completes.

**Samsung/Tizen** — recording details load the trim status alongside the recording (a server without the route simply shows no trim controls). Profiles that may trim get **Create trimmed copy** → range page (text inputs with remote focus, local validation) → review page with the same facts, **Keep original only** first and focused, **Create trimmed copy**, one-frame nudges and **Change times**. Every awaited request is followed by a synchronous `pageGuard()` check, so a slow review or confirmation never replaces a page reached with Back or another profile’s screen. Active jobs update their status lines in place every 4 s without re-rendering or moving focus, and add **Open copy** when saved. Opening a copy loads fresh details: its own position (none) and the server’s track list; nothing is inherited from the original’s playback.

## Verification

`tests/dvr-edits.test.ts`, `tests/dvr-edits-safety.test.ts`, `tests/dvr-edits-tizen.test.ts` (Node) and `tests/dvr-edits-web.test.tsx` (Bun) use FFmpeg-generated programmes whose frames carry their frame number as a bar code, two alternate AAC tracks at 440/880 Hz and WebVTT cues, captured by the production DVR worker from the local fixture origin. They prove: exact first/last selected frames and count (decoded bar codes through the archive API), inclusive/exclusive and between-frame boundary semantics, end-of-recording, AES-128 TS, fMP4 and muxed-audio archives, capture-break timelines, alternate-audio isolation by pitch and duration, verbatim and retimed captions with a matching timestamp map, exact language/role attributes, one truthful 320×180 rung, unchanged original rows/asset hashes/progress, independent progress, backup inventory and verification of copy assets, refusals (HDR, interlaced, packed audio, closed captions, capture-break crossing), metadata/permission/content-limit changes and cancellation during work, profile switch between review and confirmation, restart recovery with precise scratch cleanup and attempt exhaustion, quota refusal without orphaned assets and later retry, the authorisation matrix, and web/Samsung review, confirmation, stale-navigation and open-copy flows.

HTTP coverage uses the mounted production request handler. Additional review regressions cover content-access changes while media or the final storage check waits, subtitle cues overlapping the 300-second segmentation boundary, and retry admission under both profile/server limits. Ownership regressions preserve foreign markers, another archive’s workspace and symlinked markers. The preview rechecks current permissions and source revision after all awaits before returning details.

## Limits and open work

- One continuous part per copy; multi-part (cross-discontinuity) trims are refused.
- Only one quality rung is produced; there is no adaptive ladder regeneration and no stream-copy fast path (every trim re-encodes).
- HDR, 10-bit, interlaced, HEVC/AV1, closed captions, bitmap/IMSC subtitles and packed audio are not supported.
- Frame numbers in the review are nominal (time × frame rate); variable-frame-rate sources still cut on decoded timestamps, but the nominal number can differ from an exact count.
- No trim deletion, cleanup or retention policy exists; copies count towards the archive allowance like recordings.
- Encoding speed is bounded only by a generous timeout (10 minutes plus 10 s per copy second); there is no priority between trims and captures beyond one encoder.
- Independent production-browser testing decoded a 154-frame copy offline, exercised tracks/retimed captions, confirmed child restrictions and source preservation, and checked 375px bounds. A discovered editable-time rounding defect was fixed and rechecked in a rebuilt browser image. Real providers and physical Samsung hardware/AVPlay remain untested.
