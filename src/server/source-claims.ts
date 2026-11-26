/**
 * Source ownership for the reviewed catalogue operations (file-binding
 * correction, combined-range registration and existing-file range conversion).
 *
 * The scope is derived only from server state: the native catalogue file id
 * (or, for a never-catalogued registration candidate, the deterministic id
 * its registration would create), the parent library and the observed
 * device/inode. Physical keys stay in the claim tables and never reach a
 * client. A claim is a lifecycle fence, never authorization: every caller keeps
 * its own fresh actor, source, revision and provenance checks.
 */
import { acquireMediaClaim, type MediaClaim, type MediaClaimResource } from './media-claims.ts'
import { Store, fail } from './store.ts'

export type ClaimedSource = {
  fileId: string
  libraryId: string | null
  device: string
  inode: string
}

export const LOST_SOURCE =
  'This media has a conflicting operation or changed ownership. Nothing was changed; review it again.'

export const sourceScope = (source: ClaimedSource): MediaClaimResource[] => [
  {
    kind: 'file',
    id: source.fileId,
    ...(source.libraryId ? { libraryId: source.libraryId } : {}),
    device: source.device,
    inode: source.inode,
  },
]

/** The claimed scope still names this exact file, parent and physical identity. */
export function requireClaimed(
  claimed: ClaimedSource,
  actual: { fileId: string; libraryId: string | null; device: string; inode: string },
) {
  if (
    claimed.fileId !== actual.fileId ||
    claimed.libraryId !== actual.libraryId ||
    claimed.device !== actual.device ||
    claimed.inode !== actual.inode
  )
    fail(409, LOST_SOURCE)
}

/**
 * Synchronous owner for one review or confirmation. The claim is acquired in
 * its own short transaction BEFORE the caller's write transaction; the caller
 * rechecks its actor and source after that (possibly lock-waiting) acquisition
 * and calls `claim.check()` inside its write transaction before writing.
 * `source` is null when a confirmation can only be a replay or a refusal: those
 * never need new ownership. The claim is released after the commit or
 * refusal; the synchronous work under it reads metadata only, never bytes.
 */
export function withSourceClaimSync<T>(
  store: Store,
  source: ClaimedSource | null,
  commit: (owner: { claim: MediaClaim; source: ClaimedSource } | null) => T,
): T {
  if (!source) return commit(null)
  const claim = acquireMediaClaim(store, 'conversion', sourceScope(source))
  try {
    return commit({ claim, source })
  } finally {
    // A failed release leaves a protective row (media-claims.ts).
    claim.release()
  }
}
