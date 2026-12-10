# Inspecting possible recording orphans

The operator command assesses **1–32 exact content hashes** from archive
inspection. It reads metadata and media only. It creates no proposal, policy,
claim, quarantine, deletion or repaired reference; it changes no recording,
history or progress. A `review-candidate` result is evidence for a future
reviewed workflow, never permission to delete a file or replay an effect.

```sh
bun run ops inspect --database /disk/lantern.sqlite --recordings /disk/recordings
bun run ops inspect-orphans --database /disk/lantern.sqlite --recordings /disk/recordings --asset HASH_WITHOUT_BIN_SUFFIX
```

Repeat `--asset` for each selected hash. Duplicates, paths, more than 32 hashes,
unrelated options and additional positional arguments are refused. The result
has `inspectionOnly: true`, an observation time, explicit limits and one
assessment per selected hash. It contains no archive-wide count or pagination
claim. The existing `inspect` command still reports names, missing/damaged
references and staging entries; an unused name alone does not prove an orphan.

## Evidence and outcomes

| State              | Meaning                                                                                                                                                                                            |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `referenced`       | An available or hidden recording uses the hash as payload, initialization data or a key.                                                                                                           |
| `protected`        | A publisher/owner, unresolved old ownership, recent file, restore marker, purged-recording reference or managed lifecycle storage prevents orphan assessment.                                      |
| `unresolved`       | Missing, foreign, changed, oversized or corrupt bytes; unknown metadata/clocks; missing lookup indexes/owner schema; or an exceeded evidence budget. Nothing is inferred from incomplete evidence. |
| `review-candidate` | The selected entry was observed as an old, intact, unreferenced and unowned archive asset. A future action still needs its own review, claims, journal, fresh checks and native no-clobber effect. |

The archive ownership marker and asset directory are held and checked. A shared
archive lock stays held until every read/descriptor closes, positively excluding
reviewed byte removal. Ordinary publishers remain independent. Before and after
streaming each candidate, short read-only WAL snapshots check all three reference
roles and durable ownership. A final common snapshot rechecks every candidate:
a reference published while a later asset is hashed must protect the earlier
asset too. No database transaction spans filesystem I/O or an await.

Checks use the current source's exact device/inode, size, nanosecond timestamps
and single-link identity. Symlinks and hardlinks are unresolved. All birth,
change and modification times must be positive and the latest must be strictly
more than 24 hours old; unsupported or future clocks are unresolved. The exact
archive content id is verified by streaming base64 text into SHA-256, including
short reads that do not align with base64 groups. Neither a filename nor old
modification time alone proves the content or age.

Capture and trim owners protect pending publication even before a fragment row
exists. Exact asset, archive-wide and physical-alias owners remain protective,
including expired rows. The file must also predate the oldest unresolved owner
of the archive. Inspection never retires owners. Raw references of a purged
recording remain in the existing removal/return workflow; this command does not
reinterpret them as orphans. A restore marker or any `lifecycle/` storage also
keeps candidates protected pending the appropriate managed workflow.

## Limits and remaining work

Each call selects at most 32 assets, each at most 24 MiB, with a 96 KiB read
buffer plus small carry data. Indexed reference lookups skip duplicate fragments
of a track and stop at 64 track visits. The owner preflight reads at most 257
resources: more than **256 resources in the database**, even from another
library, returns `claim-budget` instead of an incomplete proof. Missing required
indexes are reported, never built by inspection. These are conservative support
limits, not a claim that a larger archive is unowned.

Cancellation closes the current read before releasing archive exclusion. Linux
`flock`, descriptor-relative `/proc` paths and filesystem birth timestamps are
required. Tests use generated local files; network filesystems and physical
devices have not been accepted. The observation can become stale after its lock
closes, so a future effect must recheck it under its own positive ownership.

This is the read-only recording-asset step of orphan handling. Staging/private
entries, catalogue/offline-library and cache reports, journal-aware orphan
quarantine/recovery/purge, administration controls, scale beyond the explicit
budgets and final image/browser/device acceptance remain required. Existing
media is preserved; do not remove database owners or references to make an
inspection pass.

Code: `src/server/recording-orphan-inventory.ts`, the `inspect-orphans` branch of
`scripts/operations.mts`, and `tests/recording-orphan-inventory.test.ts`.

The internal [staging/return boundary](recording-orphan-effects.md) has a distinct
fsynced journal and native no-clobber moves. Its off-by-default
[reviewed staging, recovery and reconciliation workflow](recording-orphan-workflow.md)
takes exact selections (for example from this command) and re-establishes every
fact itself; this inspection still never authorizes an effect. The web section
can also [browse bounded pages of archive names](recording-orphan-candidates.md)
with metadata-only checks (no content verification); it does not use or relax
this command's managed-lifecycle protection.
