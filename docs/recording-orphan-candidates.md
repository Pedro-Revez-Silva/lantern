# Browsing recording-orphan candidates

Unrestricted native server administrators can browse bounded pages of
**published recording-archive asset names** in **Automation → Recording
orphans**, choose 1–8 exact items and open the existing
[staging review](recording-orphan-workflow.md). Browsing is read-only discovery:
nothing is preselected, moved, enabled or written, and a listed item is never
permission to stage it.

API: `GET manage/recording-orphans/candidates[?cursor=…]` on the existing private
orphan router (rate limited with its reads). Code:
`src/server/recording-orphan-candidates.ts`, `src/lib/recording-orphan-candidates.ts`,
`src/components/recording-orphan-candidates.tsx`; the staging review's own
metadata fence is reused through a read-only island in
`src/server/recording-orphan-workflow.ts`.

## What a listed item means

A listed name had no recording reference (payload, initialization or key, including
hidden, trimmed and permanently removed recordings), no worker/reader/capture/trim,
unknown, expired or physical-alias owner, no removal evidence, no pending or
private orphan copy and no change within 24 hours **in a metadata check**. Its
**content was not read or verified**. Choosing it only opens the staging review,
which re-verifies content, identity and every protection under the archive's
exclusive lock and alone decides what can be staged. Staging still needs its
active policy, strict viewer cutover and a fresh review; browsing works while
everything is off and never changes that.

Each page reports only page-local counts (names examined, other entries, used by
recordings, protected, could not be checked). It is **not** an archive count or a
stable snapshot: names can appear, change or disappear at any time, and a name
added during a browse may not be seen until the administrator starts again.

Missing lookup indexes, owner schema, unsupported clocks or exceeded evidence
budgets classify a name as "could not be checked"; nothing is inferred from
omission and browsing never builds an index or table or retires an owner. (A
database that has recording-removal history but no orphan staging yet lacks the
removal-evidence index staging creates; until a staging review creates it, such
names cannot be checked. Likewise, if the pending-orphan-work hash index were ever
missing, names are not checked rather than scanning that history once per name.)

## Bounds and the cursor

- Query input is only an opaque, server-issued `cursor`; no path, purpose, owner,
  device, size or search root. Every other orphan endpoint still takes no query.
- Authority is checked before the query is parsed, after every wait and in the
  page's final database snapshot. Other profiles have no control and send no
  request.
- A browse is an in-memory directory cursor bound to the exact profile, account,
  Store, configured root, archive identity, ownership marker and `assets/`
  directory inode. Each page takes the archive's **shared** lock only while it
  reads, re-binds every identity, examines at most **256 names** (valid or not)
  and lists at most **24**. No lock, claim or transaction outlives a request.
  It never sorts, recurses, follows a link, hashes bytes or rescans earlier names.
- Each listed classification is rechecked in one fresh synchronous SQLite read
  snapshot after all filesystem I/O.
- Repeating the immediately preceding continuation returns the same cached page
  (`replayed`), never the next one. An older, foreign, expired, restarted or
  invalidated continuation is refused (`410`) and the browse must start again.
  A page that fails after reading names closes the browse rather than skip them.
- At most 2 browses per profile (starting another closes that profile's oldest)
  and 8 per server; more are refused. A browse closes after 2 idle minutes or
  15 minutes in total, at its end, on error, when its archive changes and when
  the Store closes. Maintenance holding the archive exclusively refuses a page
  without advancing it.

## Web behaviour

Nothing is requested until **Browse archive media** is pressed. The selection is
explicit, visible across pages and capped at 8; the manual exact-id field is kept.
Every request carries the original profile; answers must match the exact cursor
and page requested. Newer browses, a reset, leaving the page or switching
profiles make late answers and late errors irrelevant. A lost page reply offers
**Retry this page**, which resends the same continuation. A malformed answer
never starts a write. A server without this endpoint keeps the manual path with
an explanation. Browsing neither settles nor hides an unconfirmed staging
confirmation, and the selection cannot open a new review until it is resolved.

## Limits and remaining work

Linux `/proc` descriptor paths, `flock` and filesystem birth times are required.
Tests use generated archives, on-disk SQLite, a second OS process, the real
native helper and FFmpeg decoding of a generated captured recording; happy-dom
web tests are not browser acceptance. Image, browser, network-filesystem,
physical-device and real-archive acceptance are not claimed.
