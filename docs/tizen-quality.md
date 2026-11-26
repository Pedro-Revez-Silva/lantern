# Samsung TV: live/recording quality caps and recording editing

This covers two additions to the packaged Samsung client (`clients/tizen/`): quality caps for live channels and recordings, and editing a recording's title and description on the TV. Film/series caps are unchanged and still use the playback session's own ladder (`qualityCap`).

## Quality caps

### Preferences

Each profile has two separate caps next to the existing film/series `qualityCap`:

| Field                 | Applies to                                              | Values                                  |
| --------------------- | ------------------------------------------------------- | --------------------------------------- |
| `liveQualityCap`      | Live channels (provider HLS and Lantern-encoded raw TS) | integer 1–2160, or `null`/absent = Auto |
| `recordingQualityCap` | Recording playback                                      | integer 1–2160, or `null`/absent = Auto |

A cap is a maximum **video height** in pixels, the same meaning as the film/series cap and the web live player's `liveQualityCap()` helper. Live and recording caps are kept separate from the film cap because provider ladders have no relationship to Lantern's own VOD ladder.

**Playback settings** on the TV offers **Live TV quality** and **Recording quality** alongside the existing film/series option. The TV only sends a live or recording cap when it changed, so saving unrelated settings is unaffected on a server that predates these fields. The in-player **Quality** control saves the matching cap for the current profile and reopens playback with it.

If the server accepts a save but drops the field (the preferences endpoint strips unknown keys), the TV keeps the cap in memory for that profile visit and says so ("…applies on this TV until you switch profile or restart: this Lantern server cannot save it yet."). It never says the cap was saved when it was not. Saved caps are matched by height, not by variant position, so a reordered or changed ladder after restart still gets the right versions.

### Server enforcement

The cap is applied on the server by filtering the authenticated HLS manifest. The TV appends `cap=<height>` to the media URL it gives AVPlay. `src/server/hls-quality.ts` handles it as follows:

- `cap` must be a single integer 1–2160 with no leading zero. Anything else returns **400**. With no `cap`, the output is exactly what it was before.
- In a multivariant playlist, an `EXT-X-STREAM-INF` variant is kept only when its `RESOLUTION` declares a height at or below the cap. A variant with a missing, zero or malformed `RESOLUTION` is dropped, because its height is unknown. A variant whose `CODECS` are all audio codecs (and that has no `RESOLUTION`) is kept, since it has no picture.
- An `EXT-X-I-FRAME-STREAM-INF` playlist is kept only when its declared height is within the cap.
- `EXT-X-MEDIA` audio, subtitle and closed-caption renditions are always kept. Video renditions are kept only for groups that a remaining variant references. `EXT-X-SESSION-KEY`, `EXT-X-KEY`, `EXT-X-INDEPENDENT-SEGMENTS`, `EXT-X-DEFINE`, steering and every other tag are left byte-for-byte. Media playlists are never changed, so segment encryption keys and maps are untouched.
- Nothing is transcoded, relabelled or added. If no variant with a declared height fits the cap, the request returns **422** with the lowest available height, or says the stream does not declare its resolution. A top-level single media playlist, or a single non-HLS file, cannot be shown to stay within a cap, so it also returns **422** instead of being served at an unknown size.

Where it is applied:

- **Provider HLS live** (`streamChannel`): the manifest is filtered before URIs are rewritten. Removed variants never get a sealed resource token, so a capped player has no way to fetch them. Rewritten links carry `&cap=`, so a nested multivariant playlist is filtered too.
- **Lantern-encoded live** (raw MPEG-TS → FFmpeg ladder, `nativeTvResource`): the master is filtered. Child playlists `streamN.m3u8` and segments `segN-*.ts` requested with a cap are checked against the capped master. A rung above the cap returns **403**, even if its name is guessed.
- **Recordings** (`recordingResource`): the stored captured master is filtered. Track links carry `&cap=`, and asking for a larger `track/<id>` with a cap returns **403**. Recordings captured from a single media playlist have no declared resolution, so a capped request returns **422**.

Caps change nothing about authentication or authorization. Every path runs the existing device and profile checks, content limits, live-session ownership, source-revision checks and tuner leases before or around the filter. The cap can only remove variants; it can never expose a resource the viewer could not already get.

### TV behaviour

1. **Manifest pre-check.** Before opening AVPlay with a cap, the TV fetches the capped manifest with its normal authenticated API request. AVPlay cannot read the server's error, so this is how the TV gets a usable explanation. If the server returns 422, the TV releases the live tuner lease and shows **Quality unavailable** with the server's message and these options:
   - **Watch at source quality this time**: plays uncapped once and leaves the saved cap unchanged. The player shows "Source quality for this playback only. Saved: Up to Np."
   - **Change live TV quality** or **Change recording quality**: opens Playback settings.
   - **Back**.
2. **Decoder backstop.** After AVPlay starts, and on every 10-second heartbeat, the TV reads the VIDEO entry from `getCurrentStreamInfo()` (`extra_info` `Width`/`Height`). If the reported height is above the cap, the TV stops playback, releases the lease and shows **Quality unavailable**. A missing or malformed value is ignored, and the server filter remains the authoritative control.
3. **In-player change.** The **Quality** select saves the cap for the profile, then reopens the stream:
   - Live opens a fresh tuner lease after releasing the old one.
   - A recording reopens at the current position, with its state reloaded.
   - Audio and subtitles are matched again from saved preferences by exact language and role (`pt-PT` is not `pt-BR` or generic `pt`).
   - A choice for an unlabelled track that applied only to this playback is not carried across the reopen.
   - If the save fails, the select reverts and the current playback continues.
4. **Stale and cancelled calls.** If the viewer presses Back or opens something else while the pre-check is in flight, the late result is ignored. The live lease is deleted and AVPlay is never opened. Preference saves resolve only into the profile and credential that started them.

Demo channels play a file, not an HLS ladder, so no cap or Quality control applies to them.

## Recording title and description editing

On a recording's details page, profiles that can manage the recording (`canManage`: the owner, a household manager or a server administrator) see **Edit title and description**, unless the recording is restricted for that profile. The flow uses the existing `POST /api/recordings/:id/metadata` endpoint and its server permission and content-limit checks:

1. The edit page has a single-line title (maximum 200 characters) and a multi-line description (maximum 4000), with text saying that the change is visible to everyone who can see the recording. Captured media, content limits and viewing history are unchanged.
2. **Review changes** trims both fields and checks them on the TV:
   - "Enter a recording title."
   - "Use a title up to 200 characters."
   - "Use a description up to 4000 characters."
   - "No changes to save."
3. A confirmation page shows the new title and description. **Keep editing** returns to the form with the draft intact. **Cancel** discards the draft.
4. **Save changes** first reloads the recording for review:
   - If another viewer changed it in the meantime, the TV returns to the editor with the latest details and the draft, and says so.
   - If management rights were lost or the recording became restricted, the TV refuses to save.
   - Otherwise it saves and shows "Recording details saved." The server records a `metadata-updated` event.

To make the description usable with a remote, Up/Down now leave a single-line text field. In a textarea they move between lines and leave only from the first or last caret position. Left/Right always stay in the field. Select and checkbox behaviour is unchanged.

## Evidence

Automated checks (no real TV and no Lantern server started; upstream providers are the existing in-process loopback test fixture):

- `tests/hls-quality.test.ts`:
  - Filter unit cases: boundary heights, undeclared and malformed `RESOLUTION`, audio-only variants, I-frames, video groups, quoted commas, duplicate attributes, cap parsing.
  - Provider HLS live through `handleRequest`: rewritten links carry the cap, removed variants are never fetched upstream, audio, subtitle, closed-caption and session-key tags are kept, 422/400, and cross-profile and anonymous requests are refused.
  - Single-version live channels.
  - Recording capture and capped master/track access.
  - Lantern-encoded FFmpeg ladder: capped master, a larger child playlist or segment returns 403.
- `tests/tizen-quality.test.ts`: the packaged client in happy-dom against the real API and SQLite, with a simulated AVPlay boundary:
  - Settings save. AVPlay receives the capped URL and only the issued device cookie. The manifest fetched with that cookie contains only allowed heights.
  - In-player change, Auto, and restart persistence.
  - Exact pt-PT audio and subtitles after reordered native tracks.
  - Unavailable cap → lease released, no AVPlay open, then a one-off source-quality override.
  - Decoder backstop.
  - Back during the pre-check.
  - Recording cap with position kept on reopen.
  - Recording editing: validation, confirmation, draft kept, concurrent edit, non-manager profile, server 403.
  - Remote navigation for text fields.
- The persistence assertions run in both server states: with the current schema (visit-only fallback and notice), and with `liveQualityCap`/`recordingQualityCap` added to the preferences schema (simulated in an isolated copy). The parent integration now accepts both cap fields, so the persistence test runs without a skip.

## Hardware limitations still open

- **Actual decoded resolution on Samsung firmware is not verified.** Filtering guarantees the manifest AVPlay receives. The decoder backstop depends on AVPlay reporting `Height` in the VIDEO `extra_info`, which follows Samsung's documented format but has not been observed on a real TV. Firmware that omits it falls back to the manifest guarantee alone.
- AVPlay's own `ADAPTIVE_INFO`/bitrate hints are not used as a cap and do not replace server filtering.
- Heights are compared strictly. A 1088-line encode is above a 1080p cap, and a portrait stream is compared by its height.
- Provider ladders that do not declare `RESOLUTION`, single-version channels and recordings captured from them cannot be capped. The TV asks before playing them at source quality.
- Alternate video renditions (`EXT-X-MEDIA TYPE=VIDEO`) are assumed to match their variant's declared resolution.
- The pre-check costs one extra manifest request per capped open. For provider HLS that is one extra upstream manifest fetch. For Lantern-encoded live, the encoder starts on the pre-check.
- Changing quality on live re-tunes through a new lease. With a single tuner and a Lantern-encoded channel, this restarts the encoder and takes a few seconds.
- On-screen keyboard entry, textarea caret behaviour and D-pad focus on the edit page need checking on a real TV. Nothing here has been signed, installed or run on Samsung hardware.

The integrated web and TV editors also submit a metadata revision derived from the recording identity, title and description. The server compares it in the same transaction as the edit, rejecting a change made after the TV reload or while the web form was open. Legacy callers may omit this optional revision for compatibility. Restricted DTOs do not reveal the hidden metadata revision.
