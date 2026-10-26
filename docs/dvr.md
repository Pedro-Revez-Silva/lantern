# Native live TV recordings

Lantern owns recording schedules, captured media, history and profile progress. Jellyfin and Seerr are not involved. This is the first DVR milestone; it does not complete Live TV parity.

## Configure a private archive

```dotenv
LANTERN_RECORDINGS_ROOT=/absolute/disk-backed/path/lantern-recordings
LANTERN_RECORDINGS_MB=20480
```

Scheduling is disabled until the archive root is configured. Start with an empty directory, separate from library, downloader and movie/live playback caches. Lantern marks its ownership and refuses another database's archive, foreign contents, symlinked storage directories and overlapping configured media/cache roots. Keep the archive private: captured encrypted HLS may include its media decryption keys. Provider credentials and source URLs are not stored in recording metadata or sent to FFmpeg.

Use one running server writer per database/archive. The default allowance is 20 GiB. Writes reserve capacity and check free disk space; published assets are content addressed and shared duplicates count once. The budget is an application guard, not a filesystem quota. Concurrent external writers, manual archive modifications and filesystem failures require operational care. Failed staging data is conservatively retained. There is no archive cleanup, inventory repair or media deletion API.

## Schedule and capture

On a real channel, **Record channel** starts a manual recording for 1–480 minutes. A future programme's **Record programme** action uses its stable guide identity and known start/end. The server accepts windows up to eight hours and seven days ahead, with ten scheduled/active recordings per profile. Current recording permission follows the profile's request permission, bounded by household policy; public demo profiles cannot use configured DVR services.

Schedules persist in SQLite. The production startup worker runs without a browser and rechecks the enabled owner, permissions, source configuration and recording lease before publishing fragments. Expired leases can resume the remaining window after a restart, with an HLS discontinuity. A missed window is reported as failed or partial. A source configuration change cannot silently redirect an old schedule; ordinary signed stream URL rotation is permitted within the configured source.

Recorders share the same channel/tuner pool as live viewers. A raw MPEG-TS channel uses one upstream connection and one native H.264/AAC ladder; leaving the live player does not stop the recorder. Other channels must wait when the configured tuner budget is occupied. Capacity is checked at capture time; advance conflict reservations and priorities are not implemented. Failures and retries retain captured media and history.

The capture worker archives complete HLS fragments, alternate audio/text tracks, initialization maps and supported AES-128 identity keys. Unsupported encryption/DRM is rejected. Byte ranges are preserved, and implicit AES IVs become explicit because archive sequence numbers differ from provider sequences. Provider HLS needs usable media fragments; partial-only low-latency HLS is unsupported. A 30-second no-fragment timeout currently limits unusually long provider segment intervals. Native transport encoding has its existing codec and resource limits.

Timing is segment based. There is no frame-exact trimming, pre/post padding or series recording rule yet. A growing recording can play once every advertised track has a committed fragment. All available ladder variants are archived within the storage budget; storing one canonical capture and deriving alternatives later is future work. A completed capture is not certification of subtitle synchronisation, PT-PT language, semantic programme matching or acquisition quality.

## Shared viewing and personal state

**Live TV → Recordings** lists shared or own schedules and archives. Available recordings are shared according to each profile's content ceiling. The owner, its household manager and a native administrator can stop capture or retry its remaining window. Stopping preserves media and history. There is no removal action.

Each profile has separate position/completion. Home offers **Continue your recordings**, and playback supports seek, adaptive quality with a cap, alternate audio and supported text subtitles. The detail page fetches fresh progress before mounting its player. Completed recordings replay from the beginning; unfinished positions, including those near the end, remain resumable. Exact language matching does not equate generic Portuguese or pt-BR with pt-PT. Native browser HLS fallback, firmware and device behaviour still need testing.

Archive access rechecks the active device/profile, current permission and referenced asset ownership, including after asynchronous reads. Captured programme/channel classifications can only become more restrictive automatically. Unknown programme coverage blocks limited profiles; a later guide/rating correction raises the archive's persisted classification even after guide cache expiry. No historical unknown is inferred safe. Explicit classification review/downgrade is not implemented.

Recording identity, owner, schedule, audit events and private progress survive guide replacement and missing files. Archive assets are independent of the rolling live cache. Back up SQLite and the matching private archive together; a tested operational backup/restore procedure remains outstanding.

## Verification and remaining acceptance

The DVR increment brings the suite to 172 passing tests. Real generated media exercises capture without browser polling, restart/expired-lease recovery, partial/cancelled history, profile/age/request permissions, allocation/deduplication, AES-128 archive decoding, guide corrections and source changes. Production Chromium checks cover scheduling/cancellation, growing playback, quality/audio changes, offline-provider archive playback, persisted resume and child isolation. These are local fixtures, not real IPTV/provider or Samsung acceptance.

Still open: series rules, padding, advance conflict management, separate DVR permission, recording library pagination/metadata editing, storage inventory/repair, operational backups, dedicated live timeshift/catch-up, real provider time alignment and hardware/platform/codec/subtitle validation. Automatic media retention/removal remains disabled. See [the parity tracker](parity.md).
