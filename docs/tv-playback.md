# Native live TV sessions and transport processing

Lantern now plays raw HTTP MPEG transport streams through its own live pipeline. The library, profiles, permissions and playback state remain native. Jellyfin is not involved.

## Sessions, sharing and limits

The web player creates an authenticated live session, refreshes its lease every 15 seconds and releases it on navigation, Stop, fatal playback failure or source end. Separate tabs/devices receive separate leases. Closing one viewer does not interrupt another. An abandoned lease expires after 45 seconds; a one-second sweep also removes revoked/disabled viewers, changed profiles, disallowed programmes and changed source configurations.

`LANTERN_IPTV_TUNERS` sets the maximum number of distinct active channels across the configured playlist (default 2, clamped to 1–16). Viewers of the same channel/source share a slot. A different channel receives a clear busy response when all slots are occupied. **Stop channel** frees a viewer, **Resume live TV** retunes, and **Retry stream** retries after a provider/decoder failure. Native administrators see live channel/viewer counts under **Live TV → Guide settings**. There are at most 256 viewer leases.

Raw TS viewers share one actual upstream HTTP response, probe, FFmpeg process and output ladder. Provider HLS continues to proxy the provider’s own variants, keys and media. [Provider HLS read sharing](provider-hls-pooling.md) coalesces overlapping eligible raw reads for the same channel/source while keeping each viewer’s access checks, quality cap and URL rewriting independent. Later reads always fetch fresh upstream data; private, unbounded, oversized and saturated cases keep direct fetches. This does not infer a provider’s contractual/session-counting rules. Set the budget to the configured subscription allowance. [Provider-specific tuner groups](tuner-groups.md) now apply independent logical-channel budgets to exact original source origins, with live/DVR sharing and the global limit retained. Redirect/CDN resources keep the original assignment. The pool holds at most 64 entries, 256 subscribers and 64 MiB of reserved body bytes. Shared reads have a 30-second deadline and bounded replay lifetime; this is no HTTP/TCP connection cap or live timeshift buffer.

The existing stream endpoint also creates bounded implicit leases for legacy root requests, so it cannot bypass the tuner budget. Explicit sessions, native resources and provider resources require the active authenticated device/profile/source. A copied session URL cannot be used on another signed-in device. The [programme access rules](tv-guide.md) apply to every viewer independently; an unrestricted adult can keep watching when a child’s lease becomes disallowed.

Sessions and derived outputs are ephemeral. A server restart requires retuning; it does not remove catalogue, request, profile or viewing history.

## Transport and playback contract

A `.ts` channel or an extensionless root response with MPEG-TS content type enters the native pipeline. Lantern’s HTTP fetcher validates configured origins, redirects and Basic authentication. Source addresses/credentials stay in server memory. FFprobe/FFmpeg receive bounded probe bytes or a pipe; they receive no provider URL, cookie, token or network protocol access.

The source is probed for video dimensions/frame rate and up to eight audio tracks. The pipeline transcodes to H.264/yuv420p and stereo AAC, deinterlacing flagged interlaced frames. It builds up to three aligned renditions: original source height, then lower candidates 720/360/180 as applicable. It does not upscale. Examples: 1080/720/360, 720/360/180 or 360/180. All available renditions run continuously while a viewer needs the channel. Explicit keyframes and HLS segment settings are based on the [official FFmpeg HLS muxer contract](https://ffmpeg.org/ffmpeg-formats.html#hls).

HLS.js selects among actual generated variants using its throughput/buffer logic. A user cap limits the allowed rung; a reconnect remaps the saved height rather than reusing an old array index. If no available rendition fits that cap, playback stops for a new choice. This is not a server-capacity benchmark: hardware acceleration, adaptive encoder-ladder sizing and real network/decoder acceptance remain open.

Audio is exposed as alternate HLS tracks. Language aliases are normalised without inventing a region: MPEG-TS `por` stays generic `pt`, never `pt-PT`. User-selected tracks match their exact name/language on an in-page reconnect. The player listens for later audio/subtitle-list updates as well as the initial manifest. Original source files and audio tracks are never edited or removed.

Multi-programme transport streams are rejected unless an operator explicitly selects one programme for that channel ([programme selection](tv-program-selection.md)), preventing another channel’s audio from being mixed into playback. Current raw input limits: video height 32–4320, width up to 8192, frame rate 1–60, and eight audio tracks. A bounded initial probe and startup deadline reject unusable sources. FFmpeg/FFprobe must be installed. Native DVB/teletext/image subtitles, HDR tone mapping, hardware encoding, audio-only TS channels and non-HTTP tuners/UDP sources remain unsupported. Provider HLS subtitle/audio tracks continue through the existing proxy. The default is the software transcode path. Operators can instead select the strict, source-quality [copy remux mode](tv-remux.md); it serves one truthful rung and rejects incompatible sources.

## Rolling cache and worker lifecycle

Configure a separate disk-backed cache:

```sh
LANTERN_IPTV_TUNERS=2
LANTERN_IPTV_CACHE_ROOT=/absolute/path/lantern-live-cache
LANTERN_IPTV_CACHE_MB=512
```

The default is `.data/iptv-cache`, 512 MB; the minimum configurable allowance is 8 MB. Reservations based on the complete ladder bitrate/window prevent overbooking; even low-resolution ladders reserve at least 16 MB. A too-small budget produces a capacity error rather than evicting another active viewer’s output.

The cache must be empty or carry Lantern’s ownership marker, and cannot overlap media roots, acquisition payloads or the movie playback cache. A [crash-released kernel lease](cache-recovery.md) admits one server per directory, including across container PID namespaces. Restart cleanup only removes marked, recognised stale generated directories after exclusive admission; foreign data and symlinks are refused. Legacy PID-only locks require stopping older servers and configuring a new empty cache; they are never admitted from a namespace-local PID lookup. Resource names are allowlisted and reads reject final symlinks. Credentials and raw source media are not written into the cache.

HLS keeps six approximately two-second entries and a small deletion tail, using temporary/atomic playlist publication. Allocated output bytes are monitored every 500 ms, including temporary files. Workers stop if their reservation/global allowance is reached or output stops advancing for 25 seconds. A sampling guard can overshoot between checks; the budget is an operational bound, not an OS disk quota. Input headers/stalls and initial output also have deadlines. Output reads are limited to 24 MB per resource.

The last lease aborts the source, kills the worker, waits for process exit and deletes only that generated directory. The tuner is not reused until cleanup completes. Shutdown closes workers and releases ownership. Failed/ended workers are replaced on an explicit retry; no unattended endless reconnection loop is enabled.

The rolling live window is temporary output. [Native DVR](dvr.md) now archives scheduled/manual captures separately and shares this tuner/transport pool. Opt-in [live pause and rewind](live-timeshift.md) (`LANTERN_IPTV_TIMESHIFT_MINUTES`, off by default) keeps a bounded, indexed, ephemeral window for native raw-TS pipelines and, through a slot-owned sampler, for [supported single-variant provider HLS](provider-hls-timeshift.md), including [AES-128 identity-key media](provider-hls-aes.md),, for profiles without content limits; ordinary viewers and DVR keep this short window and the provider's current head. Provider catch-up and media retention remain separate work.

## Verification and remaining acceptance

`tests/tv-transport.test.ts` generates a real 720p MPEG-TS source with two audio tracks. It verifies shared ingest and separate tab leases, three decodable HLS variants, language metadata, HEAD, last-viewer expiry/cleanup, device/profile isolation, channel limits including legacy requests, cache-budget/ownership protections, redirected provider HLS bases and quality-cap remapping.

Production-browser verification used a generated 640×360 HEVC TS source, two audio tracks, native adult/child profiles and a one-tuner budget. Both viewers decoded Lantern’s H.264/AAC output using one provider ingest. A 180p cap changed decoded dimensions to 320×180, and the alternate audio menu was exercised. A different channel was blocked until a slot was free; retry then decoded successfully. Stopping one viewer kept the other playing; the last Stop closed ingest and cleared output. The rolling cache remained approximately 3.2 MB across more than a minute of playback.

This is generated-source evidence, not acceptance of a live provider, programme/broadcast alignment, audio quality, HDR, constrained server hardware, Samsung packaging/remote interaction or the full network/codec matrix. Those remain in the [parity tracker](parity.md).
