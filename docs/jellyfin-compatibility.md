# Jellyfin-compatible API

Lantern can answer a documented subset of the Jellyfin HTTP API so that existing Jellyfin
clients and Seerr can browse, play and track movies and series that Lantern already serves.
Every request is handled in process by Lantern's own services (native accounts, profiles,
catalogue, playback, progress and artwork). Nothing is proxied to a Jellyfin server: the
adapter keeps working after upstream Jellyfin is stopped, and `JELLYFIN_URL` sign-in
migration is never consulted by it.

The adapter is **off by default**. Native routes, schemas and clients are unchanged.

## Enabling

| Variable                                   | Meaning                                                                                                                                      |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `LANTERN_JELLYFIN_COMPAT`                  | `on` enables the adapter. Unset/`off` keeps every compatibility path a plain 404. Any other value answers 503.                               |
| `LANTERN_JELLYFIN_COMPAT_SERVER_ID`        | Optional stable 32-digit server GUID. Unset: a random id is generated once and stored in `settings` (`jellyfin-compat:server-id`).           |
| `LANTERN_JELLYFIN_COMPAT_SERVER_NAME`      | Display name (default `Lantern`).                                                                                                            |
| `LANTERN_JELLYFIN_COMPAT_LEGACY_SERVER_ID` | Optional id of a migrated Jellyfin server. Items and users with a proven binding from that server keep their legacy GUIDs (see Identifiers). |
| `LANTERN_JELLYFIN_COMPAT_QUICK_CONNECT`    | `off` disables Quick Connect (default on).                                                                                                   |

`StoreOptions.jellyfinCompat` takes the same fields; `getStore()` fills it from the environment.
A malformed GUID refuses every request with 503 rather than running with guessed identity.

### URLs

- **Base URL (recommended):** `https://<lantern>/jellyfin`. Every supported route is served
  below it. Use this in Seerr (`urlBase` `/jellyfin`) and in clients that accept a server path.
- **Root routes:** `/System/*`, `/Users/*`, `/Items/*`, `/Shows/*`, `/Videos/*`, `/Sessions/*`,
  `/QuickConnect/*`, `/UserViews`, `/UserItems/*`, `/UserFavoriteItems/*`, `/UserPlayedItems/*`,
  `/Auth/*`, `/Branding/*`, `/DisplayPreferences/*`, `/MediaSegments/*`, `/Search/*`, `/Genres/*`,
  `/Localization/*`. These prefixes do not exist natively.
- **`/Library/*` at the root** is served by the packaged launcher only: `scripts/serve.mjs`
  rewrites exact-case `/Library/<rest>` to `/jellyfin/Library/<rest>` before routing, and leaves
  lowercase `/library` (the native library page) untouched. A framework route cannot do this,
  because TanStack matching is case-insensitive and would replace the native page. `vite dev` and
  other front proxies do not have the rewrite; Seerr at the root URL still works there because it
  falls back to `/Users/{id}/Views`.
- **`/Playlists/*`** is served at both addresses; the root registration is
  `src/routes/Playlists.$.ts`, like the other root routes.

### Cutover

What works when a client is pointed at Lantern:

- The base URL and the root routes above, including root `/Library/*` through the packaged launcher.
- Official discovery: `ProductName: "Jellyfin Server"` with API level 10.11.11 is accepted by
  `@jellyfin/sdk` 1.0.2 at both addresses and by clients built on `jellyfin-sdk-kotlin` 1.7.x
  (minimum server 10.10.0) and 1.8.x (minimum server 10.11.0).
- Migrated users, items, media sources and libraries keep their legacy ids when the migration's
  bindings and `LANTERN_JELLYFIN_COMPAT_LEGACY_SERVER_ID` are present (see Identifiers).

What does not carry over:

- **Existing device tokens.** A Jellyfin access token issued by the old server is refused; every
  client signs in again with a password or Quick Connect.
- **Unsupported paths.** Anything outside the supported contract answers 501 (writes and refused
  features) or 404 (unknown reads); see Refused surfaces.

All responses carry `Access-Control-Allow-Origin: *` and allow the request headers official clients
send (authorization headers, `Content-Type`, `Range`, `Accept`, `Cache-Control`, `If-None-Match`,
`If-Modified-Since`), so a web client hosted on another origin works; authentication is by header or query token,
never by an ambient cookie (the single cookie-accepting route is described under Quick Connect).

## Identity and sessions

- Authorization header values (`Client`, `Device`, `DeviceId`, `Version`, `Token`) are URL-decoded,
  with `+` read as a space, as Jellyfin does; Android TV sends `Client="Jellyfin+Android+TV"`.
- A **Jellyfin user is a Lantern profile**. The account is always resolved from the profile.
- **Sign-in** (`POST /Users/AuthenticateByName`) uses Lantern's native `authenticate()` against an
  existing native account. The username is `account` (the household owner profile) or
  `account/Profile name`. Unknown accounts are refused without contacting any upstream server.
- **PIN-protected profiles** cannot sign in with a password; connect them with Quick Connect from a
  session that already passed the PIN.
- Each sign-in creates a **native device grant**: a `devices` row keyed by the SHA-256 digest of a
  new 128-bit token, an `account_sessions` grant labelled `Jellyfin · <client> · <device>`, and
  the bound profile as its active profile. The raw token is returned once and never stored. Native
  household device management therefore lists and revokes Jellyfin sign-ins; disabling an account
  or profile, changing a PIN or a profile ceiling, password changes and expiry all invalidate it on
  the next request.
- A new sign-in for the same profile and `DeviceId` replaces the previous token (Jellyfin's
  per-device token lifecycle). `POST /Sessions/Logout` deletes the grant and stops its playback.
- Session grants keep the native 30-day ceiling. Administrator **API keys** (`/Auth/Keys`) are bound
  to the creating administrator's profile and renew their grant while in use; revoke them with
  `DELETE /Auth/Keys/{key}` or from household devices. A new key's value is shown by `GET /Auth/Keys`
  only to the device that created it, for five minutes, then only its metadata.
- **Tokens issued by another server are refused.** Accepting an existing Jellyfin access token would
  require an explicit, verified migration of that grant, which is not implemented.
- Every route re-resolves the token, the live grant and the active profile. `userId` parameters and
  `/Users/{id}` paths must name the token's own profile, otherwise 403.

### Quick Connect

`POST /QuickConnect/Initiate` returns a 6-digit code and a secret. The code is approved with
`POST /QuickConnect/Authorize?code=` by either a compatible client signed in as the profile, or the
native web session whose active profile — PIN already verified — is bound. The native form needs the
`lantern_device` cookie, `X-Lantern-Request: 1`, a same-origin `Origin`, `X-Lantern-Profile` equal to
the active profile (a stale profile is refused with 409) and `X-Lantern-Quick-Connect`, the binding
returned by the Lantern extension `GET /QuickConnect/Authorize?code=` (native session only; it shows
the pending app and approves nothing). A binding from a request that has since expired and been
reissued to another app is refused with 409. `POST /Users/AuthenticateWithQuickConnect` exchanges the
approved secret once, and the session is issued to the device that exchanges it (its `DeviceId`,
client and device name). The secret is the proof, as in Jellyfin: Android TV 0.19.10 starts Quick
Connect under a one-off device id and exchanges the secret under its own, so the two never match. An
exchange without a `DeviceId` is refused before the secret is spent. Codes expire after ten minutes. The native
screen is **Connect a Jellyfin app** (docs/identity-providers.md).

## Identifiers

- Ids are 32 hexadecimal digits; dashed or braced GUIDs are accepted and normalised.
- When `LEGACY_SERVER_ID` is configured, `external_identities` bindings with
  `source='jellyfin'` and that server id supply the id for a user (profile), movie, series, season,
  episode, library or media source. Only bindings created by an authorised migration count; a client
  supplying an id proves nothing. A route resolves an id only among the kinds it accepts, so a
  migrated item id that Jellyfin also used for that item's own media source (its primary version)
  names the item on item routes. This applies only when each other binding of the id is a media
  source whose file belongs to that item; any other collision (another title's file, a user, a
  series) and an id bound to several of the accepted kinds are refused as ambiguous (409).
- Everything else gets a deterministic alias `sha256("lantern-jellyfin-compat:v1", serverId, kind, nativeId)[0:32]`,
  recorded once in `jellyfin_compat_aliases` so it can be resolved. Native ids never change.
- Seasons use the native id `"<seriesTitleId>:<seasonNumber>"` (`seasonNativeId`).
- **Media sources are native versions.** An item's `MediaSources` are the versions native playback
  offers this profile (`mediaVersions`): whole files, reviewed ranges of a combined file and joined
  multipart episodes, after library scope, claims, readability and the whole-file fence of combined
  files. The version the profile last watched (native `selected`, else the default) comes first and
  its `Id` is the item id, which clients play by default. Every version also has its own stable id: a
  whole file uses its media-source id (the legacy Jellyfin media-source id when a migration binding
  proves it); a range or joined episode uses an alias of its native version key. Clients treat a
  chosen version as its own item, as Jellyfin models alternate versions: `Items/{versionId}` answers
  with that version's id, the owning item's details, that version's own runtime and resume point
  (its own saved position, never another version's), and that version first in `MediaSources`; `Items/{versionId}/PlaybackInfo` opens that version, and its reports and stream
  URLs name it. This holds only while the version is visible to the profile; a version the profile
  cannot see is neither listed, resolved nor opened.
- Playlists, collections, user views of them and people use adapter-only aliases of their native
  private ids. A source box set copied to several recipients is a separate native collection for each
  of them, with its own id; no source id is bound to a private list.
- **Consolidated series.** After a reviewed title consolidation, an old movie or series id (alias or
  migrated binding) resolves to the surviving title (`currentTitleId`), and every check runs on the
  survivor. Absorbed titles are no longer listed. A season id of an absorbed series resolves to the
  same season number of the survivor (`parseSeasonNativeId`, `currentTitleId`, `seasonNativeId`);
  alias rows are not rewritten.

## Supported contract (API level 10.11.11)

`System/Info/Public` reports `LocalAddress` as the origin plus the path prefix the request used
(`https://<lantern>/jellyfin` below the base URL, the bare origin at the root), `ProductName: "Jellyfin Server"`, `Version: "10.11.11"` (the Jellyfin API level
whose movie/series subset below is implemented), `ServerName` (`LANTERN_JELLYFIN_COMPAT_SERVER_NAME`,
default `Lantern`) and the configured server id. `ProductName` is the wire marker official clients
require before they talk to a server (`@jellyfin/sdk` discovery scores any other value as unusable);
it names the protocol this opt-in interface speaks, not Lantern's identity. It is sent only by the
Jellyfin-compatible routes; Lantern's own pages, API and branding are unchanged, `System/Info` keeps
`PackageName: "lantern"`, and Lantern's own version (`package.json`) is separate from the declared
Jellyfin API level. This is not a claim of full Jellyfin compliance: only the routes below are
implemented.

The level was raised from 10.10.7 to 10.11.11 after comparing the official OpenAPI documents of both
releases (the ones `jellyfin-sdk-kotlin` 1.7.1 and 1.8.12 are generated from) for every operation
listed here and every operation Android TV 0.19.10 and 0.20.0 call: none changed its path,
parameters or request body; `Branding/Configuration` now returns `BrandingOptionsDto`, whose fields
Lantern already sends; and the item, media source, stream, person, user and session models only
gained optional fields and enum values. Operations outside the list (Live TV, music, administration,
remote control and the others under Refused surfaces) stay unavailable at either level. Clients
that only enforce a minimum (jellyfin-web 10.10.7, `@jellyfin/sdk`, Seerr, which does not check the
version) are unaffected; Android TV 0.19.10 additionally lists newer HDR range names in its codec
conditions, which Lantern does not evaluate.

| Area          | Routes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discovery     | `GET System/Info/Public`, `GET\|POST System/Ping`, `GET System/Info`, `GET System/Endpoint`, `GET Branding/Configuration`, `GET Branding/Css`                                                                                                                                                                                                                                                                                                                                                  |
| Users         | `POST Users/AuthenticateByName`, `GET Users/Public` (always empty), `GET Users/Me`, `GET Users/{self}`, `GET Users` (administrator: every enabled profile; others: self)                                                                                                                                                                                                                                                                                                                       |
| Quick Connect | `GET QuickConnect/Enabled`, `GET\|POST QuickConnect/Initiate`, `GET QuickConnect/Connect`, `POST QuickConnect/Authorize`, `POST Users/AuthenticateWithQuickConnect`                                                                                                                                                                                                                                                                                                                            |
| Sessions      | `POST Sessions/Logout`, `GET Sessions` (own session only), `POST Sessions/Capabilities[/Full]` (stores the device profile), `POST Sessions/Playing`, `/Progress`, `/Stopped`, `/Ping`, `DELETE Videos/ActiveEncodings`                                                                                                                                                                                                                                                                         |
| API keys      | `GET\|POST Auth/Keys`, `DELETE Auth/Keys/{key}` (native administrator owner profiles only)                                                                                                                                                                                                                                                                                                                                                                                                     |
| Libraries     | `GET Library/MediaFolders` (base URL only; libraries only), `GET UserViews`, `GET Users/{self}/Views` (libraries, then a Playlists and a Collections view when the profile has any), `GET UserViews/GroupingOptions` and `GET Users/{self}/GroupingOptions` (always `[]`)                                                                                                                                                                                                                        |
| Organisation  | `GET Items?ParentId={view}` (the profile's playlists or collections), `GET Items?IncludeItemTypes=BoxSet\|Playlist`, `GET Items/{playlist\|collection}`, `GET Items?ParentId={collection}` (titles in collection order), `GET Items?ParentId={playlist}` and `GET Playlists/{id}/Items` (entries in order, repeats kept, each with its `PlaylistItemId`)                                                                                                                                       |
| Items         | `GET Items` and `GET Users/{self}/Items` (ParentId, IncludeItemTypes, ExcludeItemTypes, Recursive, SearchTerm, SortBy, SortOrder, StartIndex, Limit, Ids, Filters, IsFavorite, IsPlayed, Years, Genres, MediaTypes, Fields=MediaSources), `GET Items/{id}`, `GET Items/Latest`, `GET Items/Counts` (profile-scoped movie, series, episode and collection counts), `GET Items/Filters` and `GET Items/Filters2` (visible genres, ratings, years, deterministic genre/studio ids), `GET Items/{id}/Similar` and `GET Users/{self}/Items/{id}/Similar` (same-kind visible titles sharing genres, default 12, max 100), `GET UserItems/Resume`, `GET Shows/NextUp`, `GET Shows/{id}/Seasons`, `GET Shows/{id}/Episodes` (`SeasonId`, `Season`; `startItemId` lists from that episode on, `adjacentTo` that episode and its neighbours) |
| Search & genres | `GET Search/Hints` (`SearchTerm`, `StartIndex`, `Limit` 0–1000 default 50, `IncludeItemTypes`, `ExcludeItemTypes`, `MediaTypes`, `ParentId`; profile-visible movies, series and episodes with signed artwork tags), `GET Genres` (paged, `ParentId`, `IncludeItemTypes`, `SearchTerm`, `SortBy`, `SortOrder`), `GET Genres/{name}` (case-insensitive among visible genres)                                                                                                                                          |
| Localization  | `GET Localization/Options`, `GET Localization/Countries`, `GET Localization/Cultures`, `GET Localization/ParentalRatings` (minimal valid JSON arrays for English and Portuguese)                                                                                                                                                                                                                                                                                                                |
| User state    | `POST\|DELETE UserFavoriteItems/{id}` (movies and series), `POST\|DELETE UserPlayedItems/{id}` (movie, series, season, episode), legacy `Users/{self}/FavoriteItems                                                                                                                                                                                                                                                                                                                            | PlayedItems/{id}`, `GET\|POST DisplayPreferences/{id}` |
| Artwork       | `GET\|HEAD Items/{id}/Images/Primary\|Backdrop\|Thumb` for owned imported artwork, `Items/{episode}/Images/Primary` for migrated episode stills and `Items/{person}/Images/Primary` for migrated cast photos (`Cross-Origin-Resource-Policy: cross-origin`, so clients on another origin can show the signed images)                                                                                                                                                                           |
| Playback      | `GET\|POST Items/{id}/PlaybackInfo`, `GET\|HEAD Videos/{id}/stream[.ext]`, HLS under `Videos/{id}/lantern/{playSessionId}/…`, `GET Videos/{id}/{mediaSourceId}/Subtitles/{index}[/{ticks}]/Stream.vtt`                                                                                                                                                                                                                                                                                         |
| Empty by fact | `GET Items/{id}/Intros`, `LocalTrailers`, `SpecialFeatures`, `ThemeMedia`, `ThemeSongs`, `ThemeVideos` (and under `/Users/{self}/Items/{id}/…`), `GET MediaSegments/{id}` — Lantern has none of these; theme responses carry the profile's `OwnerId` and empty result sets                                                                                                                                                                                                                    |

Lantern serves video only: `Items`, `Items/Latest` and `UserItems/Resume` asked only for other
`MediaTypes` (Audio, Book, Photo) return an empty list. Lists are SQL projections with batched per-page user data; `Limit` is 0–1000 (400 otherwise), an
absent `Limit` returns at most 20 000 rows, `Ids` accepts at most 200 ids. Library lists show titles
whose present files are in the scan index; playback rechecks the physical file. Owned means a present
`library`/`download` file (plus `demo` files in demo mode). Unknown ids in an `Ids` query are
omitted, as Jellyfin does. Filesystem paths never appear in DTOs or URLs.

### Refused surfaces

Live TV, recordings, channels, music/audio, playlist and collection changes (`POST|DELETE
Playlists/…`, `Collections/…`; native edits stay in Lantern), persons and studios endpoints, SyncPlay, plugins/packages/repositories, scheduled tasks, server configuration, restart,
shutdown, logs, startup wizard, devices administration, library refresh/virtual folders, metadata
editing, image upload/delete, item deletion, downloads, remote search, trickplay,
lyrics and any other write answer **501** (Problem Details JSON). Unknown reads answer 404. There is
no WebSocket (`/socket`) and no remote control: sessions advertise `SupportsRemoteControl: false`.

## Playback

`PlaybackInfo` opens a native playback session for one native version of the item, chosen by
`MediaSourceId`: the item id or no id means the version listed first (the profile's selected
version); a version's own id means that version; any other id answers 400 and opens nothing. The
session is opened with `startVersionPlayback`, so the native title, episode, range, joined-episode
contract, library and ownership checks apply exactly as for Lantern's own apps.

**Reviewed ranges and joined episodes** play in Auto (HLS) only. They are listed with
`SupportsDirectPlay: false`, their `RunTimeTicks` is the episode's own duration, and positions,
captions and progress are episode-relative. A device profile without an acceptable HLS transcoding
profile gets `NoCompatibleStream`; the combined file or a single part is never opened as a direct
stream. A joined episode's audio and caption streams are numbered after its video stream, so stream
indexes stay unique.

**Whole files:**

1. The native session probes the source (`direct` mode) and reports codec, size, audio and
   subtitle tracks.
2. Direct play is chosen when `EnableDirectPlay` is not false, no bitmap subtitle burn-in or
   non-default audio track was requested, and a `DirectPlayProfile` of the posted (or stored
   `Sessions/Capabilities/Full`) device profile matches the container, video and audio codec.
   Without any device profile the source is offered for direct play.
3. Otherwise, when a `TranscodingProfile` with `Protocol: hls`, `Container: ts`, H.264 video and AAC
   audio is acceptable, the direct session is stopped and a native adaptive session (Auto) starts with
   the chosen audio track, an optional bitmap subtitle burn-in, and a height cap derived from
   `MaxStreamingBitrate`. `TranscodingUrl` is
   `/Videos/{id}/lantern/{playSessionId}/master.m3u8?PlaySessionId={playSessionId}`; clients such as
   jellyfin-web read the session id from that query to report progress and stop encodings.
4. Otherwise the response is `ErrorCode: NoCompatibleStream` with no media source and no session.

`PlaySessionId` is the native session id. Stream, HLS and subtitle URLs carrying it work without a
token header, but every request re-checks that the issuing device grant and profile are still valid
and that the session belongs to them; a token in the same request must belong to the same device.
The media source returned by `PlaybackInfo` carries the play session id as its `ETag`. Android TV
builds its own direct-play URL (`/Videos/{id}/stream?static=true&tag={ETag}&mediaSourceId={id}`)
without a token or `PlaySessionId`; a `tag` that names a live play is accepted exactly like its
`PlaySessionId`, with the same grant, profile and session checks, and any other `tag` grants nothing.
Direct streams support byte ranges (seek). Text subtitles — sidecar files and embedded
SubRip/ASS/WebVTT/mov_text — are delivered as external WebVTT (`Stream.vtt`) or, for the same
URL with `Stream.js`, as Jellyfin JSON track events (`{"TrackEvents":[{"Id","Text",
"StartPositionTicks","EndPositionTicks"}]}`), which jellyfin-web requests. JSON captions are read
within 4 MiB (413 otherwise), the grant and session are rechecked after the read, and cue text keeps
only `<i>`, `<b>` and `<u>`; every other tag is dropped and text is HTML-escaped, because clients may
render it as markup. Other formats answer 400. Bitmap subtitles are offered only as
`Encode` (burn-in) through HLS. Language codes are Lantern's normalised codes (for example `pt`).

Progress reports require the live `PlaySessionId` of the same device and profile and must name its
item. A report with an empty or absent `PlaySessionId` (jellyfin-web builds direct-play URLs itself
and reports `""`) names the one live play of its `ItemId` opened by the same device grant and profile.
No such play answers 404; more than one (for example a direct play and a transcode of the same item
on one device) answers 409 and writes nothing. A new `PlaybackInfo` for an item retires that device's
earlier direct plays of the same item, so a client that replays an item does not leave an older
direct session open. Plays whose native session has ended are dropped before counting, and
retired, ended or other devices' plays are never chosen. A report's `MediaSourceId`, when present,
must name the play's version (400 otherwise); with an empty `PlaySessionId` it also narrows the
choice to plays of that version. `Progress` saves native progress (position only) under the
viewing-session key `jellyfin:<playSessionId>` through `saveVersionProgress`, against the version the
play opened: a whole file's per-version position, or a range's or joined episode's own progress with
the grant its native session issued. `Stopped` saves the final position, marks the item played at
≥ 90 % of its duration (a range or joined episode only within its last 3 seconds, as native requires),
stops the native session and releases its claims. Opening `PlaybackInfo` or reporting start writes no
history. After a reviewed upgrade the former and new defaults are separate versions with separate
positions; the item's resume position (`UserData.PlaybackPositionTicks`) is the selected version's.
Lossless remux is not offered through this API.

`GET Playback/BitrateTest?Size=` (authenticated, 1 to 10 485 760 bytes, `Cache-Control: no-store`)
returns random bytes so clients can measure throughput instead of falling back to a fixed low bitrate.
It is served below the base URL and, through the exact root route `/Playback/BitrateTest`, at the
root URL (TanStack matching is case-insensitive, so `/playback/bitratetest` reaches the same
authenticated handler; no native route uses that path).

## Metadata, favourites and organisation

- **Stored metadata.** Movie and series lists carry `CommunityRating` and `CriticRating` from the
  migration's stored facts. `Items/{id}` adds `People` (cast with roles and migrated photos, then
  crew with their Jellyfin person type; at most 50), `Studios` and `Taglines`. Episodes carry the
  migrated name, overview and still. Everything comes from Lantern's own records
  (`migratedTitlePresentation`, `migratedSeasonPresentation`); no request is sent to a metadata
  provider or to the former Jellyfin server, so the data stays after the old server is stopped.
  Titles without migrated facts have no people or ratings.
- **Favourites are native taste.** A title reads as a favourite when it is liked in Lantern (a
  favourite or an older Like). Favouriting is a native Like; unfavouriting clears both, and keeps an
  explicit Not interested or Hide. Other profiles are unaffected.
- **Playlists and collections** are the profile's own native ones, including collections and
  playlists created by a reviewed Jellyfin organisation move. Counts and entries come from native
  `playlistDetails`/`collectionDetails`: entries the profile may not see are left out of both, order
  and repeats are native, and each entry's user data is the profile's own. Another profile's playlist
  or collection id answers 404. Playlists and collections carry user data like every other item. Changes are refused with 501; there is no play-all or auto-advance
  beyond what the client does with the listed entries.

## DTO conformance

Every item, media source, media stream, person, studio and user-data object carries the fields that
`@jellyfin/sdk-kotlin` 1.7.1 (used by Android TV 0.19.10) requires, and enum values are ones that SDK
knows: for example every stream has `IsInterlaced`, `IsForced`, `IsHearingImpaired`, `IsExternal`,
`IsTextSubtitleStream` and `SupportsExternalStream`, every media source has
`TranscodingSubProtocol` (`http` unless it is an HLS transcode) and every studio has an `Id`. Clients
built on that SDK reject a whole response when one of these is missing.

## Restrictions on every route

Profile age ceilings (including the "unrated hidden" rule), disabled accounts/profiles, revoked or
expired grants, PIN binding, title visibility and file readability/claims are enforced by the native
services each route calls (`active`, `titleRow`, `titleDto`, `startPlayback`, `playbackResource`,
`subtitleFile`, `routeArtwork`, `setWatched`, `saveProgress`). Artwork image tags are HMAC-signed per
device grant and item; a tag stops working when the grant is revoked or the artwork changes.

## Client and version matrix

| Client                                                                                                                            | Version tested        | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Seerr (`server/api/jellyfin.ts` verbatim)                                                                                         | 3.5.1 (`696ed1a4`)    | Admin sign-in, API key creation, server name/id, libraries, user import list, availability scan (contents, recently added, provider ids, 4K detection, seasons, episodes with media sources), missing-item check, Quick Connect — base and root URL                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Official `@jellyfin/sdk`                                                                                                          | 1.0.2                 | `createApi` journey: sign-in, views, items, detail, PlaybackInfo, direct ranges, HLS segment, captions, playstate, resume, favourite, seasons/episodes, next up, logout. Discovery: `getRecommendedServerCandidates` + `findBestServer` select the server at the root and `/jellyfin` addresses of the packaged launcher (score GOOD, only issue `VersionOutdated`: API 10.11.11 is below the SDK's generated 12.3.0 and above its 10.10.0 minimum; run against the packaged candidate at 10.11.11). With the former `ProductName: "Lantern"` the same calls returned no server.                                                                                                                                                                                                                 |
| jellyfin-web (official Debian package `jellyfin-web_10.10.7+deb12_all.deb`, hosted on a separate origin with `multiserver: true`) | 10.10.7 (`f4b8aa0ed`) | Real client UI in desktop Chromium 157: manual server entry, sign-in, home rows, posters/backdrops, paged library, movie/series/season/episode details, resume and next up, direct MP4/MKV play, HLS transcode, audio switch, sidecar and embedded captions, seek/pause/resume/stop with native progress, profile age ceiling, native device revocation, migrated legacy ids and migrated-user activation. The first UI run was made while the adapter declared API 10.10.7; the client was run again at 10.11.11 at the root and `/jellyfin` addresses (sign-in, HLS with audio switch, embedded caption and natural end, direct play with sidecar caption, progress, playlist order, profile age ceiling). Details and limits: [jellyfin-client-acceptance.md](jellyfin-client-acceptance.md). |
| Android TV (official release APK, signed by the Jellyfin Team certificate)                                                        | 0.19.10 and 0.20.0    | Real TV UI in a task-owned Android TV 14 emulator: 0.19.10 (`jellyfin-sdk-kotlin` 1.7.1, minimum server 10.10.0), then the signed 0.20.0 release (SDK 1.8.12, minimum 10.11.0) installed over it. Both: root and `/jellyfin` addresses, Quick Connect and password sign-in, home rows, details with cast, direct play and HLS, audio and caption choice, resume and stop with native progress, chosen versions, reviewed ranges and joined parts with their own clocks, the episode queue, playlist and collection entries, profile age and library isolation, migrated-user activation, sign-in with the source stopped and native device revocation. See [jellyfin-client-acceptance.md](jellyfin-client-acceptance.md).                                                                       |
| Swiftfin, Findroid, Kodi, Infuse, other jellyfin-web versions                                                                     | not verified          | Not run. A desktop browser viewport is not TV-app acceptance.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Codecs exercised end to end: direct play of MP4 (H.264/AAC) with byte ranges; HLS transcode of
Matroska HEVC/AAC to MPEG-TS H.264/AAC through native adaptive playback; sidecar WebVTT and embedded
SubRip delivered as WebVTT. Other containers/codecs follow the same negotiation but are untested
here; bitmap burn-in and HDR are not covered by these probes. Multiple audio tracks were
switched in jellyfin-web and both Android TV releases.

## Migration dependencies

- Legacy GUID continuity for Seerr records and existing clients needs reviewed `external_identities`
  bindings from the migration (source `jellyfin`, the source server's System/Info id, normalised
  32-digit GUIDs) and `LANTERN_JELLYFIN_COMPAT_LEGACY_SERVER_ID` set to that id. Seerr also stores the
  server id; keep it by setting `LANTERN_JELLYFIN_COMPAT_SERVER_ID` to the legacy id when replacing
  the server in place.
- Imported users without usable native credentials need the migration's pending-activation state and
  a native first-sign-in hook before they can use this adapter; the adapter never claims accounts by
  name alone. Standalone `lanternd` supports pending-activation first sign-in on
  `POST /Users/AuthenticateByName`: it verifies the credential with the configured source Jellyfin
  server and claims the existing Lantern account, so imported users can sign in without Node.
- Existing Jellyfin device tokens are not portable. Clients sign in again (password or Quick Connect).

## Stored contracts (additive)

- `external_identities(source, server_id, kind, external_id, native_id, created_at)`, primary key
  `(source, server_id, kind, external_id)`; one external user per profile per server.
- `jellyfin_compat_aliases(alias PK, kind, native_id, UNIQUE(kind, native_id))`. Besides the
  migration's kinds, adapter-only kinds `media-version` (native version key), `person`
  (`[titleId, person key]`), `playlist`, `collection` and `view` are stored here; they never consult
  migrated bindings.
- `jellyfin_compat_devices(device_token PK → devices ON DELETE CASCADE, key_id, kind 'session'|'api-key', profile_id, account_id, client, device_name, device_id, app_version, created_at, last_seen_at, capabilities)`.
- `jellyfin_compat_quick_connect(secret_hash PK, code UNIQUE, client, device_name, device_id, app_version, created_at, expires_at, profile_id, account_id, approved_at)`.
- `jellyfin_compat_display_preferences(profile_id, preference_id, client, value, updated_at)`.
- `settings` keys `jellyfin-compat:server-id` and `jellyfin-compat:signing-key`.
- Identity events: `jellyfin-signed-in`, `jellyfin-signed-out`, `jellyfin-api-key-created`,
  `jellyfin-api-key-revoked`, `jellyfin-quick-connect-approved`.

## Tests

`tests/jellyfin-compat-identities.test.ts`, `tests/jellyfin-compat-auth.test.ts`,
`tests/jellyfin-compat-library.test.ts`, `tests/jellyfin-compat-playback.test.ts`,
`tests/jellyfin-compat-clients.test.ts` (search hints, counts, filters, genres, similar items,
theme media, grouping options, localization and profile isolation),
`tests/jellyfin-client-versions.test.ts` (versions, reviewed ranges, joined episodes, reviewed
upgrades, library-scoped versions and report binding) and
`tests/jellyfin-client-library-data.test.ts` (stored people, studios, ratings and photos with the old
server silent, native taste, private playlists and collections, consolidated series ids) use real
FFmpeg media and on-disk SQLite. Route-handler tests are not TV acceptance.
