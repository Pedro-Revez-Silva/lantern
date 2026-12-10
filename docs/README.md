# Lantern documentation

New here? Start with [deployment](deployment.md), then [household access](access.md) and [media libraries](libraries.md). To work on the code, read [architecture](architecture.md) and the [contributing guide](../CONTRIBUTING.md).

Many of these pages are detailed contracts. They record exact behaviour, limits and what has not been tested.

## Set up and run

- [Deployment](deployment.md): Docker, HTTPS proxy, the standalone Go image, upgrades and rollback
- [Backups, restore and recording storage](operations.md)
- [Hardware encoding (VAAPI)](hardware-encoding.md)
- [Operational metrics](operational-metrics.md)
- [Live-cache ownership and crash recovery](cache-recovery.md)

## Accounts and sign-in

- [Household access and recovery](access.md)
- [Library access](library-access.md): which households see which libraries
- [Single sign-on (OpenID Connect)](identity-providers.md)
- [Setup links for moved households](account-setup.md)
- [Legacy Jellyfin first sign-in](legacy-sign-in.md)

## Library and metadata

- [Media libraries and scanning](libraries.md) and the [scan budget](library-scan-budget.md)
- [Catalogue browsing](catalogue-browsing.md)
- [Metadata sources: TMDB and Jellyfin](metadata-sources.md)
- [Alternate files and editions](media-versions.md)
- [Correcting a file's title or episode](file-bindings.md)
- [Series source matching](series-matching.md) and [absolute-number and air-date aliases](source-coordinate-aliases.md)
- [Attaching provider metadata to a local series](metadata-attachment.md) and [extending it](metadata-attachment-extensions.md)
- [Adding uncatalogued episodes from a Jellyfin review](source-episode-attachment.md)
- [Series consolidation](title-consolidation.md)
- [Several episodes in one file](combined-episode-segments.md), [converting existing files](existing-file-range-conversion.md) and [one episode in several files](episode-parts.md)

## Playback

- [Movie and series playback](playback.md) and [web playback quality](playback-quality.md)
- [Device capability checks](playback-capabilities.md)
- [Progress ordering](playback-progress.md), [source ownership](playback-ownership.md) and [personal series playback](series-progress.md)
- [Whole-file Auto clock](whole-file-vod-clock.md) and [audio seams](vod-hls-seams.md)
- [Playlists](playlists.md)
- Viewing history: [import](history-import.md), [export](history-export.md) and [activity paging](activity-paging.md)

### Captions

- [PGS](pgs-captions.md), [forced PGS](pgs-forced-captions.md) and [PGS on episode ranges](range-pgs-captions.md)
- [DVD](dvd-bitmap-captions.md) and [DVB](dvb-bitmap-captions.md)
- [Subtitle check evidence](subtitle-evidence.md), [owner requests](subtitle-owner.md) and the [owner container](subtitle-owner-container.md)

## Live TV

- [Live TV sessions and processing](tv-playback.md) and [copy mode](tv-remux.md)
- [Guide mapping and programme access](tv-guide.md) and [programme search](programme-search.md)
- [Choosing a programme from a multiplex](tv-program-selection.md)
- [Tuner groups](tuner-groups.md)
- [Pause and rewind](live-timeshift.md)
- [Provider catch-up](provider-catchup.md)
- Provider HLS: [pause and rewind](provider-hls-timeshift.md), [read sharing](provider-hls-pooling.md), [variants](provider-hls-ladder.md), [external audio](provider-hls-audio.md), [AES-128](provider-hls-aes.md), [fragmented MP4](provider-fmp4-timeshift.md) and [B-frames](provider-bframes.md)

## Recording (DVR)

- [Recordings](dvr.md), [recurring rules](dvr-rules.md) and [trimmed copies](dvr-edits.md)
- [Conflicts and priorities](dvr-planning.md) and [tuner policy](dvr-tuner-policy.md)
- [Guide evidence and new-broadcast rules](dvr-guide-evidence.md) and [episode links](dvr-episode-identity.md)
- [Recording viewers](recording-viewers.md)
- [Hide and recovery](recording-lifecycle.md) and [retention](recording-retention.md)
- [Permanent removal](recording-purge.md) and [returning staged media](recording-purge-return.md)
- [Backup references](recording-media-backups.md)
- Orphaned recordings: [inspection](recording-orphans.md), [candidates](recording-orphan-candidates.md), [staging and recovery](recording-orphan-workflow.md), [staging boundary](recording-orphan-effects.md) and [removal](recording-orphan-purge.md)

## Requests and downloads

- [Radarr and Sonarr](arr-acquisition.md)
- Download clients: [Transmission](transmission.md), [Deluge](deluge.md) and [BitTorrent v2](bittorrent-v2.md)
- [Background jobs](background-jobs.md), [event retention](job-retention.md) and [event export](job-event-export.md)
- [Quality and edition upgrades](acquisition-upgrades.md)
- [Reviewing a combined download](combined-download-review.md)

## Moving from Jellyfin or Seerr

- [Jellyfin migration](jellyfin-migration.md), [limits](jellyfin-migration-policy.md), [likes and dislikes](jellyfin-migration-taste.md) and [collections and playlists](jellyfin-organisation.md)
- [Seerr requests](seerr-migration.md) and [watch later](seerr-watchlist.md)

## Notifications

- [Signed webhook](notification-delivery.md) and [ntfy](notification-ntfy.md)

## Protecting and removing media

Every removal policy is off by default.

- [Permanent protections](media-protections.md), their [controls](media-protections-ui.md) and [foundation](media-keep.md)
- [Library retention](library-retention.md), [quarantine](library-quarantine.md) and [permanent removal](library-purge.md)
- [Media work claims](media-work-claims.md), the [lifecycle journal](media-lifecycle-journal.md) and the [filesystem helper](media-filesystem.md)

## Clients

- [Android and Android TV](android.md)
- [iPhone, iPad and Apple TV](apple.md) and their [playback lifetimes](apple-playback-lifetimes.md)
- [Jellyfin apps](jellyfin-compatibility.md) and [which ones were tested](jellyfin-client-acceptance.md)
- [Samsung TV](tizen.md): [library](tizen-library.md), [watch next](tizen-watch-next.md), [collections](tizen-collections.md), [recommendations](tizen-recommendations.md), [requests](tizen-requests.md), [watched status](tizen-watched.md), [activity](tizen-activity.md), [problem reports](tizen-reporting.md), [recording rules](tizen-rules.md), [quality and recording edits](tizen-quality.md) and [recording media](recording-retention-samsung.md)

## Project

- [Architecture](architecture.md)
- [Third-party credits](attribution.md)
