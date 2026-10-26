# Native movie and series playback

Lantern owns playback sessions independently of Jellyfin. A session is bound to a native file, source fingerprint, active profile and device. Title age restrictions and current physical roots are checked again for every manifest, segment, caption and original/remux response. File decoders accept supported media containers and local file/pipe protocols; nested playlists/concat scripts are rejected. A permitted filename does not authorize secondary filesystem references. A changed file or profile requires reopening playback. Sessions expire after 30 minutes without resource activity; each device has four active slots, with 256 per server. Stream URLs contain opaque IDs, never physical paths.

## Modes and preferences

**Auto** converts only requested eight-second segments to aligned H.264/AAC renditions. It preserves source cadence up to 60 fps and creates resolution classes up to the source size; it does not upscale. The lazy HLS.js player measures delivery bandwidth and buffer, lowers its ceiling after stalls or sustained decoder drops, and relaxes that ceiling cautiously after healthy buffering. Native HLS is a fallback. There is no optimistic LAN override. A profile quality cap bounds Auto; it does not lower Original or Remux quality.

**Remux** copies H.264 video and selects/converts the requested audio into progressive fragmented MP4. Its position slider opens a new stream at the actual preceding source keyframe. This uses bounded encoder concurrency without caching a whole-film copy. **Original** retains byte ranges and browser codec/track support. Auto is needed for server-selected audio with non-H.264 video.

Audio language and main/commentary/description role, exact subtitle language and quality cap persist independently per profile. Preferences carry into the next episode. Embedded text captions (SubRip, ASS/SSA, WebVTT, mov_text and text) are extracted as WebVTT; styling may be lost. Bitmap captions are explicitly unavailable until burn-in or an appropriate renderer is implemented. External SRT/VTT remains supported. Generic Portuguese and pt-BR do not satisfy pt-PT preferences. Caption extraction does not verify language, timing or quality and does not invoke Subtitler.

## Resources and configuration

Native sessions require FFprobe; Auto, caption extraction and Remux also require FFmpeg on PATH. Software encoding uses at most two threads per segment. `LANTERN_PLAYBACK_CONCURRENCY` defaults to 2 and is clamped to 1–4, with 16 waiting jobs. Segment conversion times out after 60 seconds; excessive queue, disk or encoder load returns a retryable error. Cancelling all consumers aborts a shared render, while cancelling one does not interrupt other consumers. Server shutdown stops tracked encoders.

`LANTERN_PLAYBACK_CACHE_ROOT` defaults to `.data/playback-cache`. Use a dedicated disk-backed directory, **one server process per cache**, disjoint from every media, demo and download root. Lantern accepts an empty directory or its own ownership marker; it will not adopt a nonempty unowned directory. `LANTERN_PLAYBACK_CACHE_MB` defaults to 2048. Allocated output bytes and concurrent estimates count against this limit. Derived output is evicted by last use, protecting open readers. Oversized output is rejected and removed. On recovery, recent partial output counts against capacity; day-old partials matching Lantern's generated names are reclaimed. No source media, download payloads, audio tracks or personal history are deleted.

The cache bounds derived disk use, not CPU or full process memory. Software 4K/HDR encoding can be too slow on a given server. Active source files must remain readable within configured roots. HTTP range and stream access use the same authorization as availability; a file outside those roots cannot be declared ready.

## Measurements and remaining limits

Private per-session measurements include first decoded-frame delay, stall count, bandwidth estimate, buffer, rendition, dropped frames and position. `GET /api/playback/metrics` returns the current profile's latest 100 measurements from 30 days. These measurements are separate from completion/history and cannot authorize retention. Older metric-row pruning and administrator aggregation remain operational follow-up work.

Real Chromium decoding, generated media, throttled delivery and isolated backend tests establish the web contract. They do not establish Samsung/Tizen, Safari/iOS native HLS, Android/tvOS, hardware acceleration, HDR tone mapping correctness, interlaced/VFR handling, surround/passthrough, all subtitle formats or all source timestamp offsets. The software HDR tone-mapping path still needs reference-media and hardware validation. Source mastering/editions and automatic device capability negotiation remain in the parity tracker.
