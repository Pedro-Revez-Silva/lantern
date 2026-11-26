# Reviewed filesystem move primitive

`src/server/media-filesystem.ts` and `src/native/media-fs.c` provide an internal Linux-only, same-mount move for future reviewed library quarantine and recovery. They are not a cleanup engine: no API, startup job, retention policy or automatic media action calls them. The [journal](media-lifecycle-journal.md) and [durable work claims](media-work-claims.md) remain separate prerequisites.

## Caller contract

The server caller must hold maintenance ownership of the file, physical aliases and library until this operation settles. It must commit a durable journal intent before starting, recheck an unrestricted native administrator, exact review, permanent protections, source ownership and eligibility, then project the observed outcome with an audit record. A missing keep or expired viewer alone never establishes eligibility. Download-client-owned files remain excluded.

The plan contains server-derived absolute root paths with reviewed device/inode identities, root-relative source/destination coordinates, and the file's device, inode, size, nanosecond modification time and link count. This is a filesystem identity, not a content hash or proof of historical inactivity. The destination's private parent directories must already exist. No client path is accepted by a route because no route exists.

The wrapper requires an explicit trusted executable path, abort signal and synchronous fresh-check callback. It validates and snapshots the plan, checks the executable, and sends arguments without a shell or inherited credentials/dynamic-loader overrides. The helper first opens and checks both roots, parents and source. It announces readiness; only after another fresh check does the wrapper send permission to move. Cancellation before that permission causes no move. The caller must keep its claim until actual process and output closure, including inherited descriptors in a fault case.

## Atomic effect and uncertainty

Root and parent traversal uses Linux `openat2` with symlink refusal; parent traversal stays beneath its opened root and refuses nested mount crossings. The final source is held with `O_PATH | O_NOFOLLOW`, so it is never read and an unchanged write-only file is not mislabelled as changed. It must be a regular file matching every reviewed field. The held parent mount IDs are compared with `statx(STATX_MNT_ID)` before readiness, including separate bind mounts of the same device. Roots, parent names and the source are checked again after readiness.

The only effect is `renameat2(..., RENAME_NOREPLACE)`. An occupied destination is never overwritten. There is no copy, unlink, directory creation or compatibility fallback. After the syscall, the helper checks the held source and destination identities and parent namespaces, then syncs both directory descriptors before reporting completion. See the Linux [rename contract](https://www.man7.org/linux/man-pages/man2/rename.2.html), [path-resolution protections](https://docs.kernel.org/filesystems/path-lookup.html) and [directory sync requirements](https://man7.org/linux/man-pages/man2/fsync.2.html).

Outcomes are deliberately conservative:

- `refused`, `attempted: false`: the helper did not attempt the rename.
- `moved`, `attempted: true`: identity checks and directory syncs completed.
- `uncertain`, `attempted: true`: the syscall returned an error, a post-effect identity changed or a sync failed. In particular, an error on a network filesystem does not establish that nothing moved.
- `ReviewedMoveError.effect: unconfirmed`: permission was sent but the wrapper could not confirm the result, including a lost reply, cancellation or failed final fresh check. Never retry automatically; reconcile the existing intent and both locations first.

A process changing the source name in the final check-to-syscall interval can cause the replacement to move. Post-effect identity checks then report uncertainty; the helper never deletes either the replacement or the reviewed original. Recovery must inspect the evidence and preserve conflicting occupants. This primitive does not stop another process from subsequently moving directories, changing files or controlling both evidence domains.

Malformed, unknown, duplicate, oversized and non-ASCII protocol replies refuse. The helper emits fixed reason codes only, never file paths, subprocess output or file contents. A timeout requests termination; settlement still waits for actual closure. Unsupported Linux kernels/filesystems and known cross-mount layouts refuse before permission to rename, without a copy fallback. Both `openat2` and `statx` mount IDs must be available (Linux 5.8 or newer), and the filesystem must implement no-replace rename. A namespace change or syscall error after the attempt remains uncertain. Mount IDs are described in the [Linux statx contract](https://man7.org/linux/man-pages/man2/statx.2.html).

## Crash lifetime

A lifecycle caller must pass `lifetime: await journal.effectLease(check)` to the wrapper. The wrapper validates the private guard descriptor and explicitly duplicates that same open-file-description into child fd 3. This preserves the journal flock after a server crash until the helper actually exits. The helper never closes inherited fd 3 itself or unlocks it; all descriptors it opens remain close-on-exec. Ordinary encoder/cache children still inherit no lock. Never issue `LOCK_UN` on a shared guard.

A failed parent or a timeout is not proof that a helper stuck on filesystem I/O has exited. New ownership remains refused while that descriptor is live; the consumer must expose that held state and wait for explicit recovery, not retry a move. Even after the helper exits, its lost reply requires reconciliation of the durable intent and both locations. A bare move invocation without the journal lifetime remains useful for standalone tests, but is insufficient for a crash-safe lifecycle consumer.

## Build and verification

For local development, `bun run media-fs:build` compiles into the ignored disk-backed `.data/tools/media-fs` directory. Pass one output directory to build elsewhere. Compilation uses a private temporary subdirectory, strict warnings and atomic binary publication. It never runs inside a request. The Dockerfile has a separate compiler stage and copies only the executable to `/usr/local/libexec/lantern-media-fs`; the final runtime has no compiler dependency from this change. Availability does not activate an action.

`tests/media-filesystem.test.ts` compiles the real helper and uses generated files. Checks cover moving and recovering with unchanged inode/bytes/negative timestamps, occupied destinations before and after readiness, competing helpers, root/parent/source replacements, symlinks, invalid coordinates, fresh-check loss, cancellation/draining and strict protocol handling. A private syscall shim injects a replacement in the last interval, EXDEV, fsync failure and SIGKILL immediately after a successful real rename. The EXDEV case is fault injection, not a mounted cross-device acceptance test. The tests enable no product lifecycle consumer and do not establish real-library, network-filesystem, browser, device or complete cleanup acceptance.

Independent review finds no corruption/clobber/false confirmation in 1,500 actual source-exchange races, and reproduces the bind-mount and write-only diagnostics. Root adds failing-before regressions and fixes both. Current focused tests pass 13/13, including actual private bind mounts. The separate journal/wrapper/native-helper crash test passes with a no-inheritance control; removing fd inheritance makes that test fail. Five original guard mutations are also caught on the updated code. The revised Debian compiler stage and wrapper pass eight isolated Node24 checks; the cross-crash proof runs on the host, not Node24 or a physical/network filesystem. No lifecycle action consumer is mounted.
