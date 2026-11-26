# BitTorrent v2 and hybrid acquisition

Lantern supports reviewed and automatic acquisition of BitTorrent v1, v2-only and hybrid releases.
It tracks every dispatch by its exact identifiers and never accepts a 40-character prefix as proof of
a full v2 hash.

## Integration contract

The production server initializes the identity schema at startup; isolated stores also initialize it lazily.
Download DTOs expose the shared `TorrentIdentitySummary` type, and tracked downloads show whether full
identity is verified. The contracts below document the module integration.

1. **Schema (optional move).** `src/server/torrent-identity.ts` exports `TORRENT_IDENTITY_SCHEMA`, an
   idempotent `CREATE TABLE IF NOT EXISTS` / `CREATE UNIQUE INDEX IF NOT EXISTS` script. It also exports
   `ensureTorrentIdentitySchema(store)`, which the acquisition modules call lazily, once per `Store`,
   before they read or write identities. To make the table part of the normal migration, append
   `${TORRENT_IDENTITY_SCHEMA}` to the `this.db.exec(...)` block in `Store`'s constructor after
   `download_files`. The lazy call then becomes a no-op. No existing table or column changes.
   `download_jobs.info_hash` keeps its meaning and `UNIQUE(title_id,info_hash)` key: it holds the
   v1 SHA-1 for v1 and hybrid torrents (unchanged from existing rows) and the full 64-hex SHA-256 for
   v2-only torrents.
2. **Types (optional).** `dto()` in `acquisition.ts` returns `DownloadJob & { torrent?: TorrentIdentitySummary }`.
   To make the field visible to clients, add
   `torrent?: import('./torrent').TorrentIdentitySummary` to `DownloadJob` in
   `src/lib/types.ts`, or copy the type:
   `{ version: 'v1' | 'v2' | 'hybrid' | 'v1-or-hybrid' | 'v2-or-hybrid'; v1: string | null; v2: string | null; downloaderId: string | null; confirmed: boolean }`.
   The field is already serialized in JSON responses.
3. **HTTP.** No new routes and no request or response shape changes beyond the optional `torrent` field.
   Identity conflicts surface as the existing 409 responses, and 409 already maps to `review` in
   `jobs.ts`. Malformed artifacts surface as the existing 502 responses.
4. **UI (optional).** `src/components/acquisition.tsx` can show `job.torrent.version` and whether it is
   `confirmed`. Nothing depends on that.
5. **Verification.** The focused acquisition, jobs and v2 suites use synthetic Prowlarr/qBittorrent
   fixtures. Live-provider validation remains open. The older acquisition test's malformed
   metadata fixture is rejected because it is malformed; valid v2-only artifacts have their own
   acceptance tests.

6. **Operations/backups.** The new table is an ordinary SQLite table in the same database, so file or
   `VACUUM INTO` backups include it. If an operations script lists tables explicitly, add
   `acquisition_torrent_identities`. It references `download_jobs(id)`.

Verification:

```sh
node --experimental-strip-types --test tests/bittorrent-v2.test.ts tests/acquisition.test.ts tests/jobs.test.ts
bun run typecheck
```

## Protocol facts relied on (primary sources, checked 2026-11-07)

- **BEP 52** (bittorrent.org/beps/bep_0052.rst):
  - v2 info dictionaries carry `meta version` = 2, a `file tree`, and `piece length` (a power of two,
    at least 16 KiB). The top-level `piece layers` dictionary must hold, for each file larger than one
    piece, the concatenated piece-layer hashes of its SHA-256 Merkle tree. These must match the file's
    `pieces root`.
  - The v2 infohash is SHA-256 over the raw bencoded info dictionary. Implementations must not
    decode-re-encode invalid data.
  - The infohash is truncated to 20 bytes only for some protocol uses, such as tracker requests and
    the handshake.
  - Hybrid torrents also carry v1 `pieces` and `length`/`files`. The two must describe identical
    content, using BEP 47 pad files for alignment.
  - Implementations must check `meta version` first and report newer versions as unsupported.
- **BEP 9**:
  - `magnet:?xt=urn:btih:<40 hex | 32 base32>` is v1.
  - `xt=urn:btmh:<multihash hex>` is v2. SHA-256 multihash is `1220` + 64 hex.
  - `btih` and `btmh` may appear together only when they describe the same hybrid torrent.
- **qBittorrent WebUI API** (wiki for 5.0, source on `master`, API 2.17):
  - `torrents/info` returns `hash` (the TorrentID) plus full `infohash_v1` and `infohash_v2`.
    Absent hashes are empty strings, and older clients omit both fields.
  - TorrentID is libtorrent's `info_hash_t::get_best()`: the truncated v2 hash when a v2 hash exists,
    otherwise the v1 hash. A hybrid is therefore identified by its truncated v2 hash, not its v1.
  - The `hashes=` filter matches only TorrentIDs (`TorrentFilter::matchHash` → `torrent->id()`), with
    40-hex values parsed by `TorrentID::fromString`. A 64-hex value matches nothing.
  - When a hybrid added from a v1 `btih` magnet receives metadata, `SessionImpl::handleTorrentInfoHashChanged`
    re-keys it from the v1 hash to the truncated v2 hash. A `hashes=<v1>` lookup then stops finding it.
  - `torrents/add` returns `Ok.`/`Fails.` on 5.0. On current `master` it returns JSON
    (`success_count`, `failure_count`, `pending_count`, `added_torrent_ids`), or HTTP 409 when nothing
    was added.
  - qBittorrent's own duplicate check (`findTorrent`) also consults the hybrid alternate v1 ID.
  - `app/buildInfo` reports the libtorrent version. libtorrent 1.2 builds cannot download v2-only
    torrents.

## Behaviour

### Artifact validation (`parseTorrent`, `parseMagnet` in `torrent-identity.ts`)

- **Bencode is parsed strictly.** These are rejected:
  - non-canonical integers (`i-0e`, `i03e`) and length prefixes (`04:spam`);
  - truncated data and trailing bytes;
  - duplicate dictionary keys anywhere;
  - unsorted keys inside `info`.
    Key order outside `info` does not affect identity, so it is tolerated. Duplicates there are still
    rejected.
- **The infohash is hashed from the raw `info` byte span.** It is never re-encoded.
- **`meta version` is checked first.** A value above 2 is rejected as an unsupported newer version.
  Any other value except 2 is malformed.
- **v1 structure checks:**
  - `name` and `piece length` are present;
  - `pieces` is a non-empty multiple of 20 bytes;
  - exactly one of `length` or `files` is present;
  - the piece count matches the total length;
  - path elements are not empty, `.`, `..`, or contain NUL or `/`.
- **v2 structure checks:**
  - `piece length` is a power of two and at least 16 KiB;
  - the root of `file tree` is not a file;
  - file nodes have no siblings;
  - `pieces root` is exactly 32 bytes for non-empty files and absent for empty ones;
  - every file larger than one piece has a `piece layers` entry of the correct length whose Merkle
    root, padded with zero-subtree hashes, equals its `pieces root`;
  - `piece layers` has no extra entries.
- **Hybrid checks.** The non-pad v1 file list must match the v2 tree in order, path and length. Each
  non-empty v1 file must start on a piece boundary.
- **Magnet checks.**
  - These are rejected:
    - conflicting `btih` values;
    - conflicting `btmh` values;
    - multihash codes other than SHA-256 (`12`) or with a length other than 32 (`20`);
    - malformed hex or base32;
    - a magnet with no BitTorrent exact topic.
  - `btih` + `btmh` is accepted as a declared hybrid. It is verified against qBittorrent's full
    identifiers once the client reports them.
- **Release claims.** A Prowlarr `infoHash` claim must agree with the artifact:
  - A 64-hex (or `1220`-prefixed) claim must equal the full v2 hash.
  - A 40-hex or base32 claim must equal the v1 hash, or the truncated v2 hash. The truncated case is
    recorded as truncated evidence only.
  - A claim that contradicts a proven identity is rejected before any client mutation.
  - A claim that cannot be verified from a magnet is recorded and enforced when qBittorrent reports
    full identifiers.

### Identity and provenance

`acquisition_torrent_identities` stores the following for each job:

- `v1`, `v2`, and `complete`. `complete` means the hash set was computed from metadata, so a missing
  hash is proven absent.
- Unverified release claims.
- The last confirmed qBittorrent TorrentID.
- A provenance list: `torrent-file`, `magnet`, `prowlarr-release` or `qbittorrent`, each with
  `verified` and a timestamp.

Unique indexes on `(title_id, v1)` and `(title_id, v2)` stop two jobs for one title from sharing an
identifier.

Rows created before this feature have no identity row. They are read as `{ v1: info_hash, complete: false }`.

Identifiers are learned from qBittorrent only after a full-hash match. For example, the v2 hash of a
hybrid added from a `btih` magnet is recorded with `qbittorrent` provenance.

### Locating a payload in qBittorrent (`locateTorrent` in `acquisition.ts`)

1. `torrents/info?hashes=` with every candidate TorrentID: the v1 hash, the truncated v2 hash, and
   the truncated claimed v2 hash.
2. If the identity may lack a v2 hash (a `btih` magnet or a legacy row) and step 1 found nothing,
   page through `torrents/info?sort=added_on&limit=200&offset=…`, up to 25 pages. Results are matched
   only by full `infohash_v1`/`infohash_v2`. Reconcile scans are throttled to one every five minutes
   per job. Dispatch always scans.
3. Each returned torrent is classified:
   - **verified**: a full identifier matches and none conflict. A client without the infohash fields
     reports `hash` = v1.
   - **truncated**: only the 40-character `hash` equals our truncated v2 hash.
   - **conflict**: a full identifier differs from ours or from a recorded claim, or contradicts a proven
     absence.
   - **unrelated**: none of the above.

   Two different verified torrents also count as a conflict.

### Dispatch, retry and restart

- **Pure v2 or `btmh`-only identities check `app/buildInfo` first.** A libtorrent 1.x client is
  refused before anything is written.
- **Prior jobs are found by any identifier.** A match on `info_hash`, `v1` or `v2` means repeated
  dispatches of a v1 hash, a v2 hash, or both for one hybrid reuse the same job and never submit twice.
  A merged identity that contradicts the stored one fails with 409.
- **verified** adopts the existing torrent without mutating it.
- **truncated** records the job as `unknown`, never submits, and blocks import.
- **conflict** fails with 409 and writes nothing.
- **absent** writes the job as `submitting` before `torrents/add`. The response is handled as follows:
  - **`Ok.`, or JSON whose `added_torrent_ids` includes our TorrentID:** the job is `downloading`.
  - **JSON without our ID, or a pending add:** the job is `unknown`.
  - **`Fails.`:** Lantern relocates the torrent. It adopts the torrent if present, otherwise marks the
    job `failed`.
  - **Network errors and HTTP 409:** the job is `unknown`.
- **`unknown` and `submitting` jobs are reconciled, never resubmitted.** After a restart, the identity
  row in SQLite keeps reconciliation and duplicate checks exact.
- **Files and import use the qBittorrent TorrentID that was matched,** not `info_hash`. For v2 and
  hybrid torrents that ID is the truncated v2 hash, and a 64-hex value is not a valid qBittorrent
  `hash` parameter.
  - Import requires a **verified** match.
  - The `file-import` audit records the v1 and v2 identifiers.
  - Source, audio, quality, indexer and approval gates are unchanged.

### Limits

- A job left `unknown` because the client never received the torrent stays `unknown`. Lantern keeps
  no artifact bytes to resubmit safely, and an administrator must review the downloader. This
  matches the existing v1 behaviour.
- The paged scan stops after 5,000 torrents. Beyond that, a `btih`-only hybrid whose TorrentID changed
  can only be found once its v2 hash is known. qBittorrent's own alternate-ID duplicate check still
  prevents a second copy.
- The rules are tested against isolated fixtures that reproduce the documented qBittorrent behaviour.
  They have not been run against a live qBittorrent or Prowlarr.
- Prowlarr's own reporting of v2 `infoHash` values varies by indexer. Lantern treats every claim as
  evidence to check, never as identity.
