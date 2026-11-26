# Source-quality live remux (copy mode)

Raw HTTP MPEG-TS channels can now use either of two operator-selected video modes:

- `adaptive` (default, unchanged): the existing software H.264/AAC transcode ladder with up to three renditions. It accepts HEVC, MPEG-2, interlaced and non-AAC sources.
- `copy`: a source-quality remux. FFmpeg copies the source H.264 video and every AAC-LC audio track into one HLS rung, packet for packet. There is no decoding, scaling, deinterlacing, frame-rate conversion or re-encoding, and no lower rungs are invented.

The mode applies to every raw TS channel on the server. Provider HLS channels are still proxied unchanged in both modes.

## Integration contract

The production Store option, raw environment value, shared tuner types and administrator status UI are wired. The helper retains a compatible structural type for isolated stores. The snippets below document the integration.

1. **`src/server/store.ts` – `StoreOptions`.** Add:

   ```ts
   /** Raw TS live video mode: 'adaptive' (default) or 'copy'. Unset/empty means adaptive; other values fail playback. */
   iptvVideoMode?: string
   ```

   After that, `LiveRemuxOptions` and its cast in `tv-remux.ts` are redundant. Removing them is optional.

2. **`src/server/http.ts` – environment.** Next to the other IPTV options, add:

   ```ts
   iptvVideoMode: process.env.LANTERN_IPTV_VIDEO_MODE,
   ```

   Pass the raw string. Do not default, lowercase or coerce it here. `liveVideoMode()` treats unset, empty or whitespace as `adaptive`, accepts `adaptive` or `copy` after trimming, and rejects everything else (including `COPY`).

3. **`src/lib/types.ts` – `TvTuners` DTO.** `liveManager(store).stats()` already returns these fields, typed as `RemuxTuners` in `tv-remux.ts`. To expose them through the shared type, add:

   ```ts
   export type TvTuners = {
     // …existing fields…
     /** Configured raw TS video mode, or 'invalid' when LANTERN_IPTV_VIDEO_MODE is unsupported. */
     videoMode: 'adaptive' | 'copy' | 'invalid'
     /** Operator-facing explanation when videoMode is 'invalid'; otherwise null. */
     videoModeError: string | null
     channels: {
       // …existing fields…
       /** Mode the running native pipeline was built with; null for provider or not-yet-started channels. */
       videoMode: 'adaptive' | 'copy' | null
     }[]
   }
   ```

   Once that is in place, `RemuxTuners` can become `export type RemuxTuners = TvTuners`, or `stats()` can return `TvTuners` directly. No new playback DTO field is needed: `TvPlayback` and the stream URLs are unchanged.

4. **Operations, deployment, parity and verification docs, plus compose/deploy examples.** Document `LANTERN_IPTV_VIDEO_MODE=adaptive|copy`. For the parity tracker, this delivers the "codec-compatible live remux" item from [tv-playback.md](tv-playback.md). Physical-device acceptance is still open (see Limits).

5. **Optional UI (no redesign needed).** `tv-settings.tsx` could show `c.videoMode === 'copy' ? 'Source quality (copy)' : 'Adaptive'` beside "Lantern live stream", and show `tuners.videoModeError` when it is set. The existing player and Samsung controls already handle a one-rung ladder.

6. **DVR metadata.** The archive allowlist now retains `CHANNELS` and `CHARACTERISTICS`, including the audio-description role. Quoted-string attributes stay quoted even when their value is numeric, as required by [HLS rendition attributes](https://www.rfc-editor.org/rfc/rfc8216.html#section-4.3.4.1). The real recording test verifies those tags alongside source-identical packets.

No change is needed in `clients/tizen/main.ts`, `playback.ts` or the DVR modules for copy mode to work.

## What copy mode accepts

The supported set is deliberately strict. If any check fails, playback stops with HTTP 502 and a readable message ("This channel cannot be played in source-quality copy mode: … Ask the server operator to use adaptive mode for this source."). Lantern never silently switches to a transcode or drops tracks.

| Property     | Accepted                                                                                                                |
| ------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Programme    | Single programme, or the operator-selected programme of a multiplex ([selection](tv-program-selection.md)); one video   |
| Video codec  | H.264: Constrained Baseline, Main, High (also reported as Progressive/Constrained High), level ≤ 5.1                    |
| Pixel format | `yuv420p` (8-bit 4:2:0, limited range). 10-bit, 4:2:2/4:4:4 and full-range `yuvj420p` are rejected                      |
| Scan         | `field_order` must be `progressive`. Interlaced is rejected, and unknown or missing scan type is rejected as ambiguous  |
| Colour       | SDR only: transfer/primaries/matrix absent or BT.709/BT.601/BT.470. PQ, HLG and BT.2020 are rejected                    |
| Geometry     | 32×32 to 4096×2304, square pixels (SAR 1:1 or unspecified). Anamorphic is rejected                                      |
| Frame rate   | Constant 1–60 fps (`avg_frame_rate` within 1% of `r_frame_rate`)                                                        |
| Parameters   | The SPS must be readable from the probe's codec extradata (used for `CODECS`)                                           |
| Audio        | 0–8 tracks, every one AAC-LC at 16/22.05/24/32/44.1/48 kHz with 1–8 channels. MP2, AC-3, E-AC-3 and HE-AAC are rejected |
| Keyframes    | Source keyframe interval ≤ 10 s (checked on the produced segments at startup and while playing)                         |

HEVC, MPEG-2, interlaced, HDR, high-bit-depth and MP2/AC-3 channels keep working when the operator selects `adaptive`. That fallback happens only through that explicit choice.

The validator rejects HDR/interlaced/high-bit-depth signalling it knows about. It does not promise that every device decodes every accepted stream.

## HLS output

Lantern writes the copy-mode multivariant playlist itself. FFmpeg writes only the media playlists.

```
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_audio",NAME="audio_1",DEFAULT=YES,AUTOSELECT=YES,LANGUAGE="en",CHANNELS="1",URI="stream1.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_audio",NAME="audio_2",DEFAULT=NO,AUTOSELECT=YES,LANGUAGE="pt",CHANNELS="1",URI="stream2.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_audio",NAME="Portuguese · audio description",DEFAULT=NO,AUTOSELECT=NO,LANGUAGE="pt",CHANNELS="2",CHARACTERISTICS="public.accessibility.describes-video",URI="stream3.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,FRAME-RATE=24.000,CODECS="avc1.64001f,mp4a.40.2",AUDIO="group_audio"
stream0.m3u8
```

- **One rung.** `RESOLUTION` is the actual coded size. `FRAME-RATE` is the probed constant rate. `CODECS` comes from the actual SPS bytes (`avc1.PPCCLL`, RFC 6381) plus `mp4a.40.2`.
- **`BANDWIDTH`** is measured, not assumed. It is the peak bitrate of the completed startup segment(s) (video plus the largest audio rendition, TS overhead included), rounded up to a fixed step so small fluctuations do not change the declared ladder. It is published once, so the DVR sees a stable master. It is a startup measurement, not a guarantee for later content.
- **Audio identity.** Tracks keep source order: track `i` is `stream{i+1}.m3u8`, and nothing is merged, downmixed or dropped. Languages use the existing normaliser: MPEG-TS `por` becomes generic `pt`, never `pt-PT`. Main tracks keep FFmpeg's generic `audio_N` names, so existing players label them by language. Role tracks (ISO 639 audio type and FFmpeg disposition) get a descriptive name. Visual-impaired tracks also get `CHARACTERISTICS="public.accessibility.describes-video"`, and hearing-impaired tracks get `…enhances-speech-intelligibility`. The default is the first main track, and role tracks are `AUTOSELECT=NO`. FFmpeg's HLS muxer does not carry dispositions into its segments, so the role is signalled only in the playlist.
- **No `EXT-X-INDEPENDENT-SEGMENTS`.** An open-GOP source can start a segment at a recovery-point I-frame whose leading pictures reference the previous segment. Lantern cannot verify independence for future live content, so it does not claim it. Adaptive mode still declares it, because there Lantern forces closed GOPs.

## Keyframes, timing and startup

- Video is cut only at source keyframes. `-hls_time 2` is a minimum target, so segment length follows the source cadence: a 3 s GOP yields 3 s segments, and Lantern never invents boundaries. Without `-copyinkf`, FFmpeg discards non-keyframes before the first source keyframe, so the first segment starts decodable. Audio segments are cut by time.
- Timestamps come from the source (`+genpts+discardcorrupt`, as in adaptive mode). No `-r` or `-vsync` is applied.
- Startup follows the existing bounds: 10 s for provider headers, 12 s for an input stall, a 1 MB / 1.2 s probe prefix and a 5 s probe. The master is published once the first complete keyframe interval exists for video and every audio track, within the same 25 s output deadline. If no complete interval arrives in time, the error says so. A keyframe interval above 10 s fails as soon as FFmpeg reports it, and the same check runs while playing.

## Bindings, mode changes and sharing

- The mode is part of the channel source key used for live session identity, tuner slot keys, provider resource tokens, `recordingSourceKey` and `recordingConfigurationKey`. Adaptive (or unset) adds nothing, so existing DVR rules, schedules and live leases keep their historical keys.
- Switching to `copy`, or to an invalid value, changes those keys:
  - Existing leases fail their one-second recheck and are released, and their pipeline is closed.
  - In-flight stream requests fail with 403/409.
  - Resource tokens stop validating.
  - Scheduled recordings and recurring DVR rules report "The channel source changed… Review the rule and enable it again", using the existing DVR flow.
- The transport records the mode it was built with. It re-reads the configured mode after the provider connects and after the probe, and fails with 409 "The live video mode changed" rather than starting FFmpeg for the wrong mode. `tv-sessions` also refuses to hand a slot's transport to a request whose current mode differs.
- An invalid configured mode fails with HTTP 503 ("LANTERN_IPTV_VIDEO_MODE has an unsupported value…") before any provider request for `.ts` channels. Extensionless TS sources fail right after content-type detection, and the provider response is closed. Tuner status reports `videoMode: 'invalid'`.
- Tuner sharing, the tuner budget, permission and guide-rating rechecks after async waits, device/profile isolation and last-viewer cleanup are unchanged, because copy mode runs on the same `LiveManager` / `TransportOutput` / `LiveCache` path.

## Quality caps

The existing cap semantics apply to the one truthful rung:

- A cap at or above the source height plays the source rung.
- A cap below the source height returns the existing 422 "No version of this channel fits within Np. The lowest available is 720p…". That is the Samsung quality-unavailable flow, which offers to play at source quality.
- A capped request for the rung's playlist or segments directly also gets 422.
- Lantern never reports a smaller resolution than it serves.

## Cache and processes

Copy output goes to the same owned, locked, allowlisted live cache directory. Lantern cannot know the source bitrate before FFmpeg starts, so the reservation assumes an upper bound by height: 8 Mbps up to 576p, 12 Mbps up to 720p, 25 Mbps up to 1080p and 60 Mbps above. It also budgets 512 kbps per audio track and covers about 40 s at 1.5×, with a 16 MB minimum (about 95 MB for 720p and 190 MB for 1080p with one audio track). A source that exceeds its reservation stops with the existing cache-allowance error. A 4K copy channel may need a larger `LANTERN_IPTV_CACHE_MB`. Process kill, directory cleanup and tuner release on the last lease are unchanged.

## Verification

`tests/tv-remux.test.ts` (13 tests) uses production `handleRequest`, real FFmpeg/FFprobe and SQLite, plus a test-owned local HTTP provider with controllable header/stream timing. It covers:

- **Copy proof.** A nontrivial 1280×720 High-profile source with B-frames, temporal noise and a 3 s GOP, with three AAC-LC tracks (English, generic Portuguese, Portuguese audio description in stereo). The per-packet MD5 of every video packet in the served segments, with AUDs removed, is a contiguous in-order run of the source's packets. Each audio rendition's packets match only their own source track. Decoded profile and dimensions match the source, segments start with a keyframe and decode cleanly, and EXTINF follows the 3 s GOP.
- **Contrast with transcode.** The same packet proof against the existing adaptive path finds zero matching video packets, alongside its three-rung ladder.
- **Truthful rung.** One `EXT-X-STREAM-INF` with the actual `RESOLUTION`, `FRAME-RATE`, SPS-derived `CODECS` and a stepped measured `BANDWIDTH`, no lower rungs and no `INDEPENDENT-SEGMENTS`. Languages are `en`/`pt`/`pt` with no `pt-PT`, and the description characteristic is present.
- **Caps.** A 360p cap returns 422 with "lowest available is 720p", and a direct capped rung request returns 422. 720p and 1080p caps play.
- **Sharing and cleanup.** Two leases share one provider request. The last release stops ingest and empties the cache.
- **Rejections.** HEVC, interlaced H.264, MP2 audio, HDR-signalled H.264, and 12 s keyframe intervals (stopped within the startup bound) each get a readable 502 with no provider connection left behind. HEVC then plays after the operator selects `adaptive`.
- **Invalid modes.** 503 for `.ts` channels before any provider request. Extensionless sources are closed after detection. Status reports `invalid`.
- **Mode changes.** A change during the provider header wait gives 409, and the old lease cannot be revived. A change during probe-prefix collection fails the transport before any copy plan or FFmpeg process exists. A change during playback releases the lease and frees the single tuner for an adaptive retune.
- **Fingerprints.** Adaptive keeps the historical DVR configuration key formula, while copy changes both keys.
- **DVR.** A scheduled recording in copy mode archives a one-rung 1280×720 master with three audio tracks, and its fragments' video packets are byte-identical to the source.

The existing `tests/tv-transport.test.ts` adaptive tests pass unchanged.

## Limits and open acceptance

- **No physical-device acceptance.** No Samsung TV, browser matrix, real provider or constrained-hardware run was performed. Copy mode's value depends on each device decoding the source profile and level. Accepted High-profile level 5.1 or 4K sources may still exceed some decoders, and copy mode carries no ladder for weak networks.
- **Live provider effects not exercised.** Real broadcast timing quirks are untested with copy: PCR/PTS discontinuities, SPS changes mid-stream, open-GOP recovery points, and audio tracks appearing or disappearing.
- **Startup measurement only.** `BANDWIDTH` is a startup measurement.
- **Strict audio set.** Audio is AAC-LC only. MP2/AC-3/E-AC-3/HE-AAC channels need adaptive mode, and partial audio transcoding is intentionally not offered. Subtitles, teletext and data streams are not carried in either mode.
- **One server-wide mode.** There is no per-channel mode selection.
