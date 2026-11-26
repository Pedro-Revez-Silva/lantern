# Capability-aware movie and episode playback

Movie and episode **Auto** playback ([playback](playback.md)) now checks what the viewer's device reports about the exact Auto output before media opens. The device's report can only narrow the ladder the server is already authorized to serve. It never raises a quality cap, widens access, changes the viewer's mode (Auto, Original, Remux), the encoder backend ([hardware encoding](hardware-encoding.md)), the file, version, episode range, captions, audio or resume position. These are observations reported by the browser or AVPlay. They do not promise smooth playback or prove hardware acceptance.

## Contract (`lantern-vod-capabilities-1`)

1. **Offer.** `POST playback` and `POST media-versions/:titleId/playback` return a `capabilities` object in the `PlaybackSession`. For Auto it lists every rung of the authorized ladder. A cap supplied in the start request is applied; if the field is omitted, the server uses the saved profile preference. Explicit `null` requests an unbounded initial ladder. A volatile opaque `binding` scopes TV observations to this profile, exact file/source, selected tracks/range, and encoder output; it contains no media path and is not persisted. The facts are the values the master playlist and encoder use. VAAPI profile/constraint bytes are read from the successful hardware availability encode rather than assumed equal to libx264:
   - `width`×`videoHeight` (`RESOLUTION`), `frameRate` (`FRAME-RATE`), target `bitrate` (`-b:v`) and `bandwidth` (`BANDWIDTH`).
   - `videoCodec`, the exact `CODECS` video value (`avc1.6400xx`, H.264 High at the rung's level).
   - The MPEG-TS container. When an audio track is chosen, AAC-LC `mp4a.40.2` at 48 kHz, stereo, 128 kbit/s.
   - Original and Remux return `state: "not-checked"`, `reason: "codec-string-unknown"`. Lantern does not establish the exact RFC 6381 string of copied video (for example H.264 constraint flags or HEVC compatibility flags), so it does not invent one, and an unknown result is never treated as unsupported.
2. **Evidence.** Before attaching media, the client sends `POST playback/:id/capabilities`. The body is strict and bounded: `contract`, `source`, an optional `reason`, and one `{ id, decode, smooth }` per offered rung (1–8). Every offered id must appear exactly once. Unknown keys, unknown sources and inconsistent combinations return **400**. The accepted sources are:

   | `source`             | Evidence                                                                  | Can report                                                                       |
   | -------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
   | `media-capabilities` | `MediaCapabilities.decodingInfo({ type: "media-source" })` per rung       | `supported` (with `smooth`), `unsupported`, `unknown`                            |
   | `media-source`       | `MediaSource.isTypeSupported` only                                        | `unsupported` or `unknown` (a codec check says nothing about size or frame rate) |
   | `avplay-observed`    | An AVPlay refusal recorded earlier in this TV visit                       | `unsupported` or `unknown`, with at least one `unsupported`                      |
   | `not-checked`        | Nothing observed; `reason` is `native-hls`, `no-api` or `avplay-no-query` | `unknown` only                                                                   |

3. **Decision.** The decision records which rungs remain unchecked, so partial answers never imply full support. It is deterministic and shared by the server and both clients (`src/lib/playback-capabilities.ts`):
   - Rungs reported `unsupported` are removed.
   - If some remaining rungs are reported not smooth and a smooth or unknown rung remains, Auto stays at or below the highest such rung.
   - `unknown` rungs are always kept.
   - When rungs are removed, the server narrows the session to the subset. Its master playlist then lists only those rungs, and their child playlists and segments return 404.
   - The response repeats the session with `state: "negotiated"`, the unchanged offered facts and `decision { source, reason, state: unknown|unchanged|bounded, allowed, removed, bound, unchecked }`.
   - If every rung is unsupported, the server ends the session and returns **422**. Nothing is opened and no viewing state is written.
   - A session accepts evidence once (a repeat returns **409**). Original and Remux sessions return **409**.
   - The request uses the same device, active-profile and source checks as every playback resource: another device gets **404**, and a profile switch gets **409**.
4. **Client verification.** Before media opens, each client checks the answer (`negotiatedProblem`):
   - The session id, file, mode, URL, start time, duration, audio, burned-in caption track, range id and version key are unchanged.
   - The offered facts are unchanged.
   - The decision equals the one the client computed itself.
   - The served levels are exactly the allowed subset of the offered levels.

   Any mismatch stops the session and shows "The server’s device check did not match this playback. Reopen playback."

Nothing about a device is persisted: no fingerprint, user agent, model or capability record. Rate limit: 30 checks per device per minute.

### Older servers and clients

- **Older clients** ignore the new field. Their sessions keep the full authorized ladder, as before.
- **Older servers** return no `capabilities`. The clients then send no check and make no decoder query (without exact server facts there is nothing exact to ask). Playback continues as before, with the explicit status "This Lantern server did not check device decoding for this playback." It is never described as negotiated.

## Web

`VodVideo` loads HLS.js before deciding how to check:

- **HLS.js (MSE) playback.** HLS.js transmuxes the server's MPEG-TS into fragmented MP4 and gives MSE the master playlist's codecs. So each rung is queried with `video/mp4; codecs="<videoCodec>"`, the encoded width and height, the target bitrate and the frame rate, plus the AAC audio configuration ([Media Capabilities](https://www.w3.org/TR/media-capabilities/), [MDN `decodingInfo`](https://developer.mozilla.org/docs/Web/API/MediaCapabilities/decodingInfo)).
  - A rejected query (`TypeError`) or one taking more than 4 seconds is `unknown`.
  - Without Media Capabilities, `MediaSource.isTypeSupported` can only prove the codec unsupported.
- **Native HLS** (no MSE) has no exact per-rung query and reports `not-checked`/`native-hls`.

The check runs before the media URL is attached. A late result after Back, a version switch, a profile switch (the player remounts per profile) or an unmount is discarded and its session stopped, and nothing is saved, because a session that never opened has no position.

In the player:

- **Bounded:** the status line explains "Auto stays at or below 240p: this browser reported it cannot decode 360p (H.264 avc1.64001f, 640×360, 12 fps)." The Quality cap menu offers only the remaining rungs.
- **Refused:** an alert says nothing was opened. It offers **Try Original (not checked)**, unless burned-in captions or an episode range make Original unavailable, and **Back to title**. Lantern never switches to Original by itself.
- **Every session:** Playback details show the device-check result. That includes "Original is not checked against this browser…" for Original and Remux.

## Samsung TV (AVPlay)

The [AVPlay API](https://developer.samsung.com/smarttv/develop/api-references/samsung-product-api-references/avplay-api.html) documents no decoder query before `open`/`prepare`. The TV therefore starts each visit with `not-checked`/`avplay-no-query` and keeps the full authorized ladder. It does not infer AVPlay decoding from the TV's HTML video/MSE engine, the user agent, the panel resolution or a published model specification.

The only evidence recorded is the structured `onerrormsg` decoder-format error documented in the AVPlay reference (available since Tizen 6.0):

- Both the event and JSON `error_code` must be `PLAYER_ERROR_NOT_SUPPORTED_FORMAT`, with `codec: "h264"` and `detail_info: "decoder error"`.
- The detailed resolution must match the unique current VIDEO stream's exact encoded width/height and one served rung; its frame rate must match that rung too.
- `PLAYER_ERROR_NOT_SUPPORTED_FILE` means a file-type failure, so it records nothing. A format event without matching structured details, malformed/oversized details, other errors, missing or ambiguous stream information, live channels and recordings record nothing. If a generic format event arrives first, the adapter allows 100 ms for its detailed callback; a missing or later detail remains an ordinary playback error.

A matching decoder error is an observation about this file and output, not proof that the TV cannot decode that resolution on other media. The server's opaque binding plus codec, size, frame rate, bitrate and audio facts scope it to this profile, file/source and encoder; it cannot cross to another title/version or between VAAPI and software. Observations live only in memory for this app run (at most 128 per profile). Without a binding from an older server, nothing is learned. Diagnostic JSON, which may contain network details, is never displayed, logged or retained.

On the next Auto open for that same output, the affected rung is reported `unsupported` and AVPlay receives the server-filtered manifest. The controls explain the decoder-format observation and offer **Clear this visit’s TV decoder observations** even when only one rung was removed. Clearing changes the next Auto open; it never silently widens an active playback.

If every authorized rung was observed failing, **Auto unavailable on this TV** offers **Use Original file (not checked)** (when allowed), **Retry Auto without this visit’s TV observations** and **Back to title**. AVPlay is not opened. Back or another page during the check discards the answer and stops the session before AVPlay opens.

The web client explicitly requests an unbounded initial ladder and applies its selected quality cap in HLS.js (or its native-HLS URL), so a cap can change in place without reopening. The Samsung client sends its cap at session start and reopens when it changes. Device-rejected rungs are removed by the server in either case; a local cap change cannot restore them.

During a new audio/mode/caption attempt the player clears the previous verified session and loaded state. Queued events from a removed source cannot report a reset DOM clock as viewing progress, and an abandoned decoder check cannot open over a later mode choice. Disposal still saves the last verified playback's own position.

## Evidence

The decoder evidence in these tests comes from fakes, not real decoders. Fakes stand in for `navigator.mediaCapabilities`, HLS.js and AVPlay; the media files are real FFmpeg fixtures served by the production handler.

- `tests/playback-capabilities.test.ts` (Node): production `handleRequest` and SQLite. It covers:
  - Offered facts that match the served master playlist exactly; the full ladder for legacy clients; Original/Remux not checked.
  - Unsupported rungs removed, with the master, child playlists and segments enforced. A real segment of a remaining rung still renders.
  - Once-only negotiation; unknown kept; codec-only evidence that cannot claim support.
  - Cap intersection, rejection of evidence for a rung above the cap, and smoothness bounding.
  - All-unsupported refusal (422), with every table unchanged and the session removed.
  - Malformed bodies, another device, and profile switches.
  - Client verification against tampered answers.
- `tests/playback-capabilities-web.test.tsx` (Bun): the real `PlayerPage`/`VodVideo` with the production handler. It covers:
  - Exact query facts, with the check before the master URL and the bounded master/quality menu/status.
  - A version switch with a pending check (late result discarded, session stopped).
  - Full refusal with manual Original; no media, no progress.
  - Older server (no check, explicit status); mismatched answer (session stopped, no media).
  - Unmount during the check; a rejected query reported as unknown.
- `tests/playback-capabilities-tizen.test.ts` (Node): the packaged client with the production handler. It covers:
  - Not checked before playback; unrelated and unattributed errors record nothing.
  - An attributed structured `NOT_SUPPORTED_FORMAT` decoder error bounds the same file/output’s next open, with a filtered manifest given to AVPlay and an explicit Original choice.
  - Observations isolated per profile.
  - Full refusal without opening AVPlay, and manual retry.
  - Back during the check; older-server status; mismatched answer stopped; stream-size parsing.

## Limits

- No real browser decoder, Samsung firmware or physical TV has been run with this code. Whether real firmware supplies the documented structured decoder-format error together with matching current stream facts is unverified. Firmware without those details remains unchecked.
- Media Capabilities `supported`/`smooth` are the browser's own estimates. A rung reported supported can still stall or drop frames; the existing HLS.js stall/drop-frame ceiling still applies.
- Original and Remux are not checked, because their exact codec strings are not established. The viewer's choice stays manual, and a playback failure shows the existing recovery options.
- Native HLS (Safari/iOS) is not checked per rung.
- HDR, burned-in PGS captions and reviewed episode ranges keep their software encoder. The check bounds only the H.264 SDR Auto ladder Lantern produces. HDR display capability is not queried, because Auto output is tone-mapped SDR.
