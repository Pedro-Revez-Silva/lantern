# Transmission downloader

Lantern can send reviewed and automatic acquisitions to Transmission instead of qBittorrent.
The operator chooses one downloader. qBittorrent stays the default. Lantern never switches
between them on its own, and each job stays bound to the downloader that received it.

## Supported range

- **Transmission 4.1 or newer, RPC `rpc_version_semver` 6.x, JSON-RPC 2.0 only.** That covers
  4.1.0–4.1.4 (RPC 6.0.0–6.0.1, released January–October 2026) and the documented 4.2 line
  (RPC 6.1.0). Before any lookup or add, Lantern reads `rpc_version_semver` with `session_get`
  and caches the result for five minutes per endpoint. Transmission 4.0.x and older only speak
  the deprecated pre-4.1 protocol and are refused with an actionable message. So is a future
  RPC major version (7.x).
- Primary sources: `docs/rpc-spec.md` at tags `4.1.4` and `main`, and libtransmission 4.1.4
  (`rpc-server.cc`, `rpcimpl.cc`, `torrent-metainfo.cc`, `magnet-metainfo.cc`,
  `torrent.cc`) in `github.com/transmission/transmission`.

### BitTorrent identity limits

libtransmission 4.1 keys every torrent by the SHA-1 of the info dictionary and reports it as the
40-hex `hash_string`. It does not support BitTorrent v2. Lantern therefore:

| Artifact                       | Behaviour                                                                                                                                                                                                                   |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| v1 `.torrent` or `btih` magnet | Added by inline `metainfo` / `filename=magnet:`. Proven by the full v1 hash.                                                                                                                                                |
| hybrid `.torrent`              | Added. Transmission ignores the v2 `file tree` and verifies the v1 hash. The v2 hash Lantern parsed from the same info dictionary is kept, and provenance records that Transmission did not re-check it.                    |
| hybrid `btih`+`btmh` magnet    | Added as a magnet and keyed by `btih`. The declared v2 hash stays as declared; it is never upgraded to downloader proof.                                                                                                    |
| v2-only `.torrent`             | Refused **before any `torrent_add`**. Transmission rejects metainfo without v1 data ("missing v1 metadata").                                                                                                                |
| `btmh`-only magnet             | Refused **before any `torrent_add`**. Transmission needs `btih` for its v1-only download/RPC identity; internally parsing `btmh` does not establish v2 support. A 40-character release claim does not count as the v1 hash. |

Numeric torrent IDs are not used for identity or addressing; Transmission renumbers them on
restart. Lookups and file listings use `ids: [<full v1 hash>]`. Every response must report exactly
that hash; a different hash or more than one entry is a conflict and nothing is submitted or
imported. No v2 value or 40-character v2 prefix is ever sent to Transmission. qBittorrent's
40-character v2 TorrentID handling and post-metadata re-keying are unchanged.

## Runtime configuration

`src/server/acquisition-config.ts` exports `DownloaderOptions`. The keys are runtime configuration
only:

```ts
export type DownloaderOptions = {
  downloader?: string // unset | 'qbittorrent' | 'transmission' | 'deluge'
  transmissionUrl?: string // e.g. http://transmission:9091/transmission/rpc
  transmissionUsername?: string // optional; both or neither
  transmissionPassword?: string
}
```

The four fields are wired through `StoreOptions` and `getStore()` using `LANTERN_DOWNLOADER`, `LANTERN_TRANSMISSION_URL`, `LANTERN_TRANSMISSION_USERNAME` and `LANTERN_TRANSMISSION_PASSWORD`. Commented configuration guidance is in `deploy/runtime.env.example`; inject credentials at runtime and keep them out of the URL.

Startup creates `acquisition_downloader_bindings` after the torrent identity schema. The modules retain lazy creation for direct use. `DownloadJob.downloader` and `AcquisitionContext.downloader` expose safe labels/binding state; the acquisition panel and job cards render the corresponding notices. Existing acquisition routes need no additions: binding conflicts use 409, incomplete configuration uses 503, and background acquisition treats conflicts as review.

Overview, library and domain readiness checks use `acquisitionMissing` for the selected backend. The binding table references `download_jobs` and is included with the whole SQLite database in backups; no table enumeration or secret copy is needed in the operator CLI.

Selection rules:

- `downloader` unset or `qbittorrent`: existing qBittorrent behaviour, unchanged.
- `downloader=transmission`: requires `transmissionUrl`. Acquisition is disabled until it is set.
  qBittorrent settings are ignored, even when complete.
- `downloader=deluge`: uses the separate [Deluge adapter](deluge.md) and its own settings.
- Any other value disables acquisition. It never falls back to another downloader.
- The URL must be `http(s)`, with no user info, query or fragment, and a path ending in `rpc`.
  Redirects are never followed.

## Transport

- Every call is one bounded JSON-RPC 2.0 `POST` (15 s timeout, linked to the request and
  background-job cancellation). Lantern checks execution before and after each await and
  validates the response `jsonrpc` and `id`. Bodies are limited to 64 KiB for lookups and adds,
  and 3 MB for file lists.
- CSRF: a `409` carrying `X-Transmission-Session-Id` updates the cached token for that endpoint,
  and the same request is resent. At most two handshakes are attempted per call. The 409 is
  produced before RPC dispatch, so resending cannot duplicate an add. The 409 body contains the
  token and is never read.
- Authentication: optional HTTP Basic credentials, built only in the request header at runtime.
  401, 403 (IP whitelist / brute-force lock), 421 (host whitelist), 3xx and non-200 statuses map
  to fixed messages. Error `message`/`data.error_string`, torrent `error_string` (tracker URLs,
  passkeys, local paths), headers, tokens and credentials are never logged, stored or returned.
  Job and context DTOs name the backend (`Transmission`/`qBittorrent`) only. Each job stores an
  opaque 32-hex digest of backend+endpoint, never the address.
- Methods: `session_get` (capability), `torrent_get` (status and files) and the reviewed
  `torrent_add`. Lantern never calls stop, start, verify, remove, set, set-location, rename,
  tracker or queue methods. The add sends only `metainfo` or a `magnet:` `filename`, plus
  `download_dir` (the configured client path) and a `lantern-<job>` label. It never sends a
  provider HTTP URL for Transmission to fetch. Paused/start, ratio, idle, bandwidth, file
  selection and sequential settings stay at the daemon's own defaults.

## Dispatch, reconcile and import

Transmission plugs into the same `dispatchRelease`, `refreshJob`, `downloadDetails`,
`importDownload` and `automaticAcquisition` paths as qBittorrent. Each adapter implements the
small `Downloader` interface in `src/server/downloaders.ts`: `preflight`, `locate`, `add` and
`files`. Neither imitates the other's responses. Unchanged gates: PT-PT/source/audio/quality,
indexer, approval and season scope, reviewed episode mapping, policy signatures, and ffprobe media
validation.

- **Before mutation:** identity capability (v2-only and `btmh`-only refusal), RPC version, policy
  and approval, administrator authority after the lookup await, an unchanged downloader
  configuration, and the job's binding. The job row, identity and binding commit in one
  transaction before `torrent_add`.
- **Add outcomes:** `torrent_added` with the expected hash → downloading.
  - `torrent_duplicate` with the expected hash, or any RPC error → Lantern looks the payload up
    again by full hash. It is adopted only if that proves it; otherwise the job is failed or
    unknown.
  - An added or duplicate result naming a different hash → failed, with nothing imported.
  - A timeout, dropped connection or malformed success → `unknown`. The job is reconciled by hash
    later and never resubmitted blindly, including after a restart.
- **Completion:** metadata 100 %, `percent_done` 1, `left_until_done` 0, `error` ≠ 3 and status
  stopped/queued-to-seed/seeding. `error` 3 (local error) fails the job. Tracker warnings and
  errors (1, 2) do not.
- **Files:** a fresh `torrent_get` by full hash must report the same hash and the same
  `download_dir`. That directory must equal `LANTERN_DOWNLOAD_CLIENT_PATH`, or the download root.
  - Indices are positions in Transmission's `files` order. BEP 47 pad files appear as ordinary
    files and are filtered as non-media.
  - Each imported file must be individually complete (`bytes_completed == length`). `wanted` is
    reported as selection.
  - Names go through the existing `..`/absolute/NUL checks, `realpath` containment under the local
    download root, the symlink-escape check and ffprobe.
  - After the awaits, authority, the title, the policy, approval/season scope and the binding are
    rechecked before any row is written.
  - Files are imported in place. Lantern never moves or deletes payloads and never changes
    seeding.

## Per-job downloader binding

`acquisition_downloader_bindings(job_id, backend, endpoint, origin)` records which backend and
endpoint received or adopted each job:

- New dispatches record `origin='dispatch'` in the dispatch transaction.
- Rows without a binding predate downloader selection. They were always qBittorrent, so they read
  as a legacy qBittorrent binding. They are pinned to the qBittorrent endpoint the first time that
  endpoint verifies their full hash (`origin='legacy'`).
- If the configured backend or endpoint differs from the binding, Lantern does not reconcile,
  import or re-dispatch the job. Refresh keeps its state and explains the binding. Files and
  import return 409. Dispatching the same payload returns the existing usable job, or 409 if it
  failed. Automatic acquisition moves to review. Restoring the original configuration resumes
  the job.
- There is no re-binding route. Moving jobs between downloaders or endpoints on purpose is out
  of scope. A failed job bound elsewhere cannot be resubmitted to the new downloader for the
  same payload, because `download_jobs` keeps `UNIQUE(title_id, info_hash)`.

## Verification and limitations

- `tests/transmission.test.ts` (15 tests) runs the production modules against an isolated local
  Prowlarr and Transmission 4.1 JSON-RPC model in `tests/helpers/transmission.ts`. The model
  covers the 409 handshake and token rotation, Basic authentication, `torrent_added` and
  `torrent_duplicate`, the libtransmission error codes, v1-only keying, renumbered IDs, pad
  files and per-file stats. Imports use real ffmpeg-generated media, and a qBittorrent stub
  records any fallback. `tests/transmission-web.test.tsx` covers the UI notices.
- The tests check that:
  - only `session_get`/`torrent_get`/`torrent_add` are called, with a single add per payload;
  - payload bytes, path, seeding fields and labels stay unchanged;
  - no secret, token, URL or tracker passkey appears in any DTO, error or database row.
- No real Transmission daemon, provider or download was used. The fixture follows the 4.1.4
  sources and spec but is not acceptance against a live daemon. The documented 4.2 (RPC 6.1)
  behaviour comes from `main` and is unreleased.
- Basic authentication over plain `http` exposes credentials on the network. Use HTTPS or a
  private network/loopback.
- `download_dir` must be absolute on the Transmission host. With `incomplete_dir` enabled,
  files only become importable after Transmission moves them into `download_dir` on completion.
- If the daemon has `start_added_torrents=false`, added torrents stay paused. Lantern does not
  override it.

Independent review reproduced three boundary defects, now covered by regressions: permission changes during the add-session challenge, a missing/replaced download root after lookup, and a fresh incomplete/verifying state before import. The add transport now revalidates authority, approval, policy, endpoint and local mapping before every mutation attempt (including session/auth retries). Definitively blocked attempts do not become ambiguous network outcomes. Import rejects a fresh payload that is no longer verified complete even when individual file counters are full. The related acquisition/v2/Transmission regression passes 47 tests after these fixes.
