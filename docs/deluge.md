# Deluge downloader

Lantern can send reviewed and automatic acquisitions to Deluge instead of qBittorrent or
Transmission. The operator selects exactly one downloader. qBittorrent stays the default.
Lantern never falls back to another backend, never connects the Deluge Web UI to a daemon on
its own, and keeps every job bound to the backend, Web UI endpoint and daemon host that received
it.

## Supported range

- **A Deluge 2.1.x or 2.2.x daemon running libtorrent 2.0.5 or a newer 2.0.x**, reached through
  the Deluge 2.x Web UI JSON-RPC endpoint (`/json`). Before every lookup, file listing and add,
  Lantern reads the daemon version from `web.get_host_status` and the libtorrent version from
  `core.get_libtorrent_version`. Deluge 2.0.x, Deluge 3.x, libtorrent 1.x and libtorrent
  2.0.0–2.0.4 are refused with an actionable message. On libtorrent 2.0.0–2.0.4, Deluge's
  `get_file_progress` works around a libtorrent bug by reporting zero progress for every file,
  so per-file completion could never be proven there.
- **Tested against a real daemon:** Deluge 2.2.0 with libtorrent 2.0.13.0 (Python 3.12), the
  `lscr.io/linuxserver/deluge` image pinned by digest
  `sha256:3e8e2f2b5267e352ccf448e0db6c920d770f04316fbbe5fe95ed151674843d69`. Its installed
  `core.py`, `torrent.py`, `torrentmanager.py`, `filtermanager.py`, `json_api.py`, `auth.py`,
  `hostlist.py` and `common.py` are byte-identical to the upstream `deluge-2.2.0` tag. Deluge
  2.1.x is supported on the strength of the `deluge-2.1.1` sources, which expose the same
  methods, TorrentID rule and status keys. It was not run live.
- **Primary sources:** `github.com/deluge-torrent/deluge` at `deluge-2.2.0`
  (`e9777eaabc8698473a05d8c02624f462bdc5af61`) and `deluge-2.1.1`
  (`0b5f45b486e8e974ba8a0b1d6e8edcd124fca62a`): `deluge/core/core.py`, `core/torrent.py`,
  `core/torrentmanager.py`, `core/filtermanager.py`, `ui/web/json_api.py`, `ui/web/auth.py`,
  `ui/web/server.py`, `ui/hostlist.py`, `ui/client.py` and `common.py`. Also
  `github.com/arvidn/libtorrent` at `v2.0.11` and `v2.0.15` (`src/magnet_uri.cpp`,
  `include/libtorrent/info_hash.hpp`, `src/torrent_handle.cpp`, `src/torrent.cpp`,
  `src/torrent_info.cpp`, `src/file_storage.cpp`) and `v1.2.20` (`src/magnet_uri.cpp`).
  Unreleased `develop` changes after 2.2.0 do not touch these code paths.

## BitTorrent identity

Deluge keys each torrent by `str(handle.info_hash())`, which `Torrent.__init__` fixes once. In
libtorrent 2.0 that deprecated call returns `info_hash_t::get_best()`: the **truncated v2 hash**
when the handle has a v2 hash, otherwise v1. A 40-character Deluge TorrentID is therefore only
an address and never proves a v1 hash.

Full typed identity comes from `core.get_magnet_uri`. That is `lt.make_magnet_uri(handle)`,
which in libtorrent 2.0 writes `xt=urn:btih:<v1>` when the handle has a v1 hash and
`xt=urn:btmh:1220<v2>` when it has a v2 hash. Lantern reads only those exact topics, through the
existing `parseMagnet`. It runs them through the existing `classify`/`matchTorrent` full-hash
rules: conflicts, v1-only/v2-only proofs, release claims and truncation. The magnet's name,
trackers (passkeys) and web seeds are discarded and never stored or returned. Lookups address
every TorrentID that may hold the payload: the truncated v2 hash and the v1 hash, from the
identity and from release claims.

| Artifact                                   | Behaviour                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| v1 `.torrent`                              | Added with `core.add_torrent_file`. TorrentID = v1, proven by `btih`.                                                                                                                                                                                                                                                          |
| hybrid `.torrent`                          | Added. TorrentID = truncated v2. Both full hashes are proven by `btih` + `btmh`. Live-verified.                                                                                                                                                                                                                                |
| v2-only `.torrent`                         | Added (libtorrent 2.0). TorrentID = truncated v2, proven by `btmh`. Live-verified.                                                                                                                                                                                                                                             |
| `btih` magnet                              | Added with `core.add_torrent_magnet` and keyed by v1. No files and no completion until metadata arrives.                                                                                                                                                                                                                       |
| `btmh`-only magnet                         | Refused **before any add**. Deluge's `get_magnet_info` reads only `xt=urn:btih:`; the live daemon answers `invalid magnet info` (code 4).                                                                                                                                                                                      |
| `btih`+`btmh` magnet, or `btih` + v2 claim | Refused **before any add**. Deluge passes libtorrent only the v1 hash. When metadata arrives, libtorrent 2.0 re-keys the hybrid to its truncated v2 (`torrent::set_metadata` → `update_torrent_info_hash`). Deluge's alert handlers then miss it, so metadata, finished state and files never reach the Deluge torrent object. |

A `btih` magnet can still turn out to be hybrid, which nothing before the add can know. Lantern
then learns and records the v2 hash from the typed magnet. The payload stays unimportable: Deluge
reports no files and never marks it finished. A daemon restart does not recover it: the re-keyed
alert handlers saved no metadata/resume file, so Deluge reloads the original v1 magnet without
metadata and the stall repeats if metadata arrives again. Resolving the entry using the release's
original `.torrent` requires operator action in Deluge; Lantern never removes or resubmits it.

The live run also corrected a shared parser defect. libtorrent 2.0 roots multi-file v2
`file tree` paths at the torrent `name` (`extract_files2(…, root_dir = name)`). Lantern's hybrid
consistency check and the shared test builder had nested the name inside the tree, so real
libtorrent-made multi-file hybrids were refused before dispatch on every backend. Both now
follow libtorrent (`tests/hybrid-layout.test.ts`).

## Runtime configuration

| Variable                  | `StoreOptions`   | Meaning                                                                                                                                  |
| ------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `LANTERN_DOWNLOADER`      | `downloader`     | `deluge` selects Deluge. Unset/`qbittorrent` keeps qBittorrent; `transmission` selects Transmission; anything else disables acquisition. |
| `LANTERN_DELUGE_URL`      | `delugeUrl`      | Web UI JSON endpoint, e.g. `https://deluge.internal:8112/json`.                                                                          |
| `LANTERN_DELUGE_PASSWORD` | `delugePassword` | Web UI password. Inject at runtime only.                                                                                                 |
| `LANTERN_DELUGE_HOST_ID`  | `delugeHostId`   | 32-hex Connection Manager host ID of the daemon the Web UI must already be connected to.                                                 |

- The URL must use `https`. Plain `http` is accepted only for a loopback/private service
  address: loopback, RFC 1918, 100.64/10, link-local or ULA literals, single-label names, or
  `.localhost`, `.internal`, `.lan`, `.local` and `.home.arpa` names. The URL may not contain
  user info, a query or a fragment, and its path must end in `json`. Redirects are never
  followed. For a private CA, give Node `NODE_EXTRA_CA_CERTS`.
- The host ID is the first field of the daemon's entry in the Web UI's `hostlist.conf`. It is
  shown by `web.get_hosts`. It is not secret, but Lantern never returns it to clients.
- `acquisitionMissing` lists the three Deluge fields. Status (`AcquisitionContext.downloader`)
  shows only `{ backend: 'deluge', label: 'Deluge', ready }`. `ready` means the configuration
  validates; it never contacts the daemon.
- Each job stores an opaque digest of `deluge` + URL + host ID. Changing the backend, the URL or
  the host ID freezes existing jobs.

### Operator setup

1. Run `deluged` and `deluge-web` on a private network, preferably with Web UI HTTPS.
2. In the Web UI Connection Manager, connect to the daemon Lantern should use. Optionally set it
   as the default daemon so the Web UI reconnects after a restart. Lantern never calls
   `web.connect`/`web.disconnect`. While the Web UI is disconnected, or connected to a different
   host entry, every Lantern call is refused.
3. Configure the four variables above, plus `LANTERN_DOWNLOAD_ROOT` and
   `LANTERN_DOWNLOAD_CLIENT_PATH`. The client path is the daemon's view of the download root.
4. Keep `move_completed` off for Lantern's payloads, or import is refused when the location
   changes. Lantern sets only `download_location` on an add. `add_paused`, seeding/ratio,
   queue, trackers, file priorities and plugins (including Label) keep the daemon's own
   settings. Lantern sends no labels.

## Transport

- Every call is one `POST` of `{method, params, id}` with `Content-Type: application/json`,
  `redirect: manual`, and a 15 s timeout tied to request/background cancellation. Execution is
  checked before and after each await. Bodies are bounded: 4 KiB for login and identity calls,
  64 KiB for status and adds, 256 KiB for magnet URIs, 3 MB for file lists. The response `id`
  must match.
- Allowed methods: `auth.login`, `web.connected`, `web.get_host_status`,
  `core.get_libtorrent_version`, `core.get_torrent_status`, `core.get_magnet_uri`, plus the
  reviewed `core.add_torrent_file` or `core.add_torrent_magnet`. Lantern never pauses, resumes,
  removes, rechecks, moves, renames, re-prioritises, edits trackers or changes any configuration.
- **Session:** `auth.login` sets `_session_id=<64 hex><4-digit checksum>`. The cookie is held
  only in process memory, keyed by a digest of endpoint and credential, at most eight entries
  per store. It is dropped after ten minutes or when Deluge answers code 1 (not authenticated).
  A read call re-authenticates at most once. The standalone `deluge-web` 2.2.0 never starts its
  session cleaner (`Auth._clean_sessions` runs only under `component.start()`, which the Web UI
  does not call), so `session_timeout` alone does not expire sessions there. Code 1 can still
  appear, for example when the Web UI restarts without its saved sessions.
- **Errors:** Deluge error messages and tracebacks can contain paths, magnets and tracker URLs.
  They are never read, logged, stored or returned, and fixed messages are used instead. Torrent
  `message`, `tracker_status` and names are never requested.
- **Daemon identity:** Lantern calls `web.connected` and then `web.get_host_status(hostId)`. The
  status must be `Connected` for exactly the configured host entry, with supported versions. The
  check runs before each lookup, file listing and add attempt, and again after them. Only the
  Web UI's hostlist entry identifies the daemon: Deluge has no daemon UUID, and editing that
  entry to point elsewhere is the operator's responsibility. A switch inside the milliseconds
  between the final check and the add cannot be excluded. It is detected right after the add
  and leaves that dispatch `unknown`.
- After a `web.disconnect`, the live Web UI keeps its remote method list, and `core.*` calls
  never answer. They do not return code 2. Lantern checks `web.connected` first and bounds every
  call, so such an endpoint fails closed with no add.

## Dispatch, outcomes, reconcile and import

Deluge uses the same `dispatchRelease`, `refreshJob`, `downloadDetails`, `importDownload` and
`automaticAcquisition` paths and the backend-neutral `Downloader` interface. The PT-PT, source,
audio, quality, indexer, approval/season scope, episode mapping, numbering/correction, combined
range and policy-signature gates are unchanged.

- **Before mutation:** identity class refusal, daemon identity/versions, policy and approval,
  the lookup by full identity, then `beforeMutation`. That re-checks administrator authority,
  the title, the downloader configuration, approval/scope/policy and the download root and its
  mapping. The job row, identity and binding commit in one transaction before the add.
- **Each add attempt** runs in this order: login if needed, daemon identity, `beforeMutation`,
  then the add. If Deluge answers code 1, the session is checked before any remote method runs,
  so nothing was executed. Lantern re-logs in once and repeats the same sequence, all guards
  included. A second refusal stops with nothing submitted.
- **Outcomes:**
  - Returned TorrentID equal to the expected `get_best()` ID → downloading.
  - Daemon add error (code 4, e.g. `Torrent already in session`, invalid metainfo) → re-checked
    by full identity, adopted only after fresh proof, otherwise failed or unknown.
  - A different TorrentID → failed, with nothing imported.
  - Timeout, dropped connection, malformed or non-hex result, or a Web UI no longer connected to
    the configured host after the add → `unknown`. The job is reconciled by full identity later
    and never resubmitted, including after restarts.
  - A refusal before sending (configuration, sign-in, wrong/disconnected daemon, unsupported
    version or payload class) throws `NotSubmitted`. The job is marked failed with that message
    and never treated as ambiguous.
- **Completion** uses fresh `core.get_torrent_status`, which refreshes libtorrent status. All of
  these must hold: metadata present (`num_pieces` > 0, `total_wanted` > 0), `is_finished`
  (Deluge sets it only after any move-completed finishes), `total_remaining` 0, `progress` 100,
  and state `Seeding`, `Paused` or `Queued`. `Checking`, `Allocating`, `Moving` and
  `Downloading` are never complete, and `Error` fails the job. Shown progress is the byte
  fraction of wanted data.
- **Files:**
  - A fresh status by TorrentID must report the same `download_location`, and that location
    must equal the configured client path.
  - A fresh `get_magnet_uri` must re-prove the same full hashes.
  - Indices are positions in libtorrent's `file_storage`. BEP 47 pad files are listed with
    Deluge's default priority 4 and filtered as non-media.
  - A file's downloaded-block progress must be exactly 1. This counter alone does not prove
    hashes passed: import also requires fresh torrent-level finished/at-rest checks above.
    Priority 0 means not selected.
  - Names go through the existing `..`/absolute/NUL checks, `realpath` containment, the
    symlink-escape check and ffprobe.
  - Authority, the title, the policy, approval/scope and the binding are re-checked before the
    import transaction. Files are imported in place. No media, history, watch/list/favourite
    state or seeding obligation is removed or rewritten.

A race between Lantern's lookup and its add can still mutate an existing torrent. If another
client adds the same `.torrent` in that window, Deluge's own duplicate handling merges that
metainfo's trackers into the existing torrent before refusing the add. Lantern then adopts the
torrent only after full-hash proof.

## Per-job binding and schema migration

`acquisition_downloader_bindings.backend` now accepts `qbittorrent`, `transmission` and
`deluge`. SQLite cannot alter a CHECK constraint, so `ensureDownloaderBindingSchema` rebuilds a
pre-Deluge table. Startup calls it, and so does every lazy use.

- The rebuild follows SQLite's documented procedure in one write transaction: `BEGIN IMMEDIATE`
  with foreign keys briefly off outside it, or a savepoint when the caller already holds a
  transaction. Lantern creates a fresh scratch table, copies every row with its `rowid`,
  backend, endpoint, origin and `updated_at`, drops and renames, recreates any index or
  trigger, and verifies the row count and that no new foreign-key violations appeared.
- The schema is re-checked under the write lock, so concurrent connections migrate once and the
  losing connection leaves `schema_version` unchanged.
- Any failure rolls back completely, including a caller's transaction. A pre-existing scratch
  table, for instance, aborts the rebuild and is never reused. The old schema and rows stay
  intact until a later successful run.
- Legacy rows without a binding still read as qBittorrent. They are pinned only by a
  qBittorrent verification, and Deluge never touches them. Backups made before the migration
  restore and migrate on open; backups made after it keep the Deluge bindings.

Switching backend, Web UI URL or host ID freezes refresh, file listing, import and re-dispatch.
Restoring the configuration resumes them. A Web UI that is disconnected or connected to another
host fails closed and retains the last state. Automatic acquisition moves bound-elsewhere jobs to
review.

## Verification and limits

- `tests/deluge.test.ts` has 15 tests. They drive the production modules and `handleRequest`
  routes over real SQLite against `tests/helpers/deluge.ts`, a local Deluge 2.2.0 Web UI and
  libtorrent 2.0 model grounded in the sources above. Imports use real ffmpeg-generated media.
  qBittorrent and Transmission stubs record any fallback.
  - Payload classes: v1, hybrid and v2-only `.torrent`; `btih` magnets with metadata arrival; the
    hybrid re-key stall persisting across restart; refusal of `btmh`-only and declared-hybrid
    magnets.
  - Identity: typed full-hash conflicts, 40-character truncation and invalid typed magnets.
  - Outcomes: duplicates and adoption; rejected adds and a different returned TorrentID; lost
    and malformed add responses across restarts.
  - Authentication and guards: bounded re-authentication, with authority, root, configuration
    and daemon changes during re-login.
  - Gates and bindings: fresh completion and per-file gates, save-path/identity changes during
    listing, root escapes, binding freezes for backend/URL/host and Web UI switch/disconnect,
    legacy and Transmission rows, automatic acquisition.
  - Transport: redirects, server errors, ID mismatch, oversize bodies, and unsupported Deluge and
    libtorrent versions.
  - Leaks: no secret, cookie, address, host ID, passkey or raw protocol error appears in any DTO,
    error or row.
- `tests/deluge-bindings-migration.test.ts` has 3 tests: populated old schema, rollback inside
  and outside transactions, concurrent connections, and old/new backup and restore.
  `tests/hybrid-layout.test.ts` has 2 tests and `tests/deluge-web.test.tsx` has 2 UI tests.
  Fourteen source mutants of the key guards were each detected by these suites.
- **Live acceptance** (`deluge-real-daemon-acceptance.py` and `.mts` in the 2026-11-09 agent
  reports) passed 10 cases on Deluge 2.2.0 / libtorrent 2.0.13.
  - Isolation: the daemon ran with network `none`, no host ports, a read-only root, UID 1000 and
    all capabilities dropped. The Web UI password was generated in memory. Payloads were
    generated locally and verified by the daemon's hash check, with no tracker or peer traffic.
  - Cases: refusal while disconnected and for a wrong host ID; v1, hybrid and v2-only
    `.torrent` dispatch → real typed-hash proof → in-place import; adoption without an add; real
    duplicate and `btmh` error codes; refusal of declared-v2 magnets; a `btih` magnet awaiting
    metadata; fail-closed disconnect and resume after the operator reconnects.
  - Lantern sent only the allowed methods. Cleanup of containers and scratch was verified.
- **Not live-tested:** Deluge 2.1.x; a hybrid that gains metadata from peers (it is
  source-derived and model-tested); session expiry and re-login (the standalone Web UI does not
  expire sessions); Web UI HTTPS and reverse proxies; the in-daemon WebUi plugin; remote
  deployments.
