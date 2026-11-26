/**
 * Private administrator DTO for browsing published recording-archive asset
 * names (docs/recording-orphan-candidates.md). Browsing is read-only discovery
 * for the existing reviewed staging workflow: a listed item is only something
 * to review. Its metadata was checked; its CONTENT WAS NOT. The staging review
 * independently re-verifies content and every protection and alone decides
 * what can be staged. Paths, devices, inodes, owners, claims and the archive
 * identity never appear here; exact content ids do.
 */
import { RECORDING_ORPHAN_LIMITS, RECORDING_ORPHAN_PATH } from './recording-orphans.ts'

export const RECORDING_ORPHAN_CANDIDATES_PATH = `${RECORDING_ORPHAN_PATH}/candidates`
export const RECORDING_ORPHAN_CANDIDATE_LIMITS = {
  /** Directory names one page examines, valid or not, before it stops. */
  pageNames: 256,
  /** Listed items one page returns before it stops. */
  pageItems: 24,
  /** Open archive browses per profile; starting another closes that profile's oldest. */
  perProfile: 2,
  /** Open archive browses per server Store; more are refused, never evicted. */
  perStore: 8,
  /** A browse not continued within this time closes. */
  idleMs: 2 * 60 * 1000,
  /** No browse outlives this, even when continued. */
  lifetimeMs: 15 * 60 * 1000,
  /** The existing staging review's own selection limit. */
  select: RECORDING_ORPHAN_LIMITS.assets,
  /** The existing staging review's own size limit. */
  assetBytes: 24 * 1048576,
} as const

/** An opaque, server-issued continuation token; meaningless to anyone else. */
export const RECORDING_ORPHAN_CURSOR = /^[A-Za-z0-9_-]{43}$/

export type RecordingOrphanCandidate = {
  hash: string
  /** Bytes of the published file at its last metadata observation. */
  bytes: number
}
export type RecordingOrphanCandidateCounts = {
  /** Directory names this page examined (including the listed ones). */
  examined: number
  /** Names that are not published asset names (never opened or listed). */
  ignored: number
  /** Asset names a recording uses. */
  referenced: number
  /** Asset names a worker, recent change, removal evidence or pending work protects. */
  protected: number
  /** Asset names whose evidence was incomplete, unsupported or changed. */
  unresolved: number
}
export type RecordingOrphanCandidatePage = {
  browseOnly: true
  /** The continuation this page answers; null for a new browse. */
  cursor: string | null
  /** 1-based page of this browse. */
  page: number
  /** This is the cached answer to a repeated continuation; nothing advanced. */
  replayed: boolean
  /** Continue with this; null when the end of the directory was reached. */
  next: string | null
  checkedAt: number
  /** The browse closes if not continued by then. */
  expiresAt: number
  /** Names with no reference or protection in metadata. Content not verified. */
  items: RecordingOrphanCandidate[]
  /** This page only; never an archive total. */
  counts: RecordingOrphanCandidateCounts
}

export const RECORDING_ORPHAN_CANDIDATE_EXPLANATION =
  'Listed files had no recording reference, worker protection or recent change in a metadata check. Their contents were not checked. This is not a complete or stable list of the archive: files can appear, change or disappear at any time. Choosing files only opens the staging review, which checks every file and protection again and decides what can be staged.'
export const RECORDING_ORPHAN_CANDIDATES_UNAVAILABLE =
  'This server cannot list archive media. Enter exact media ids from archive inspection instead.'

const HEX64 = /^[a-f0-9]{64}$/
const COUNTS = ['examined', 'ignored', 'referenced', 'protected', 'unresolved'] as const
const count = (n: unknown, max: number) =>
  Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= max

/**
 * Strict answer shape plus exact provenance: a page must answer the exact
 * continuation that was sent (null starts a browse at page 1) and the page
 * number the caller expects. Anything else is unreadable, never a write.
 */
export function readRecordingOrphanCandidatePage(
  value: unknown,
  expected: { cursor: string | null; page: number },
): RecordingOrphanCandidatePage | null {
  const p = value as RecordingOrphanCandidatePage
  const L = RECORDING_ORPHAN_CANDIDATE_LIMITS
  if (
    !p ||
    typeof p !== 'object' ||
    p.browseOnly !== true ||
    p.cursor !== expected.cursor ||
    p.page !== expected.page ||
    !Number.isSafeInteger(p.page) ||
    p.page < 1 ||
    typeof p.replayed !== 'boolean' ||
    (p.replayed && expected.cursor === null) ||
    !(p.next === null || (typeof p.next === 'string' && RECORDING_ORPHAN_CURSOR.test(p.next))) ||
    (p.next !== null && p.next === p.cursor) ||
    !Number.isSafeInteger(p.checkedAt) ||
    !Number.isSafeInteger(p.expiresAt) ||
    !Array.isArray(p.items) ||
    p.items.length > L.pageItems ||
    !p.counts ||
    typeof p.counts !== 'object' ||
    !COUNTS.every((k) => count(p.counts[k], L.pageNames))
  )
    return null
  const seen = new Set<string>()
  for (const item of p.items)
    if (
      !item ||
      typeof item.hash !== 'string' ||
      !HEX64.test(item.hash) ||
      seen.has(item.hash) ||
      !Number.isSafeInteger(item.bytes) ||
      item.bytes < 1 ||
      item.bytes > L.assetBytes
    )
      return null
    else seen.add(item.hash)
  const c = p.counts
  if (c.ignored + c.referenced + c.protected + c.unresolved + p.items.length > c.examined)
    return null
  return {
    browseOnly: true,
    cursor: p.cursor,
    page: p.page,
    replayed: p.replayed,
    next: p.next,
    checkedAt: p.checkedAt,
    expiresAt: p.expiresAt,
    items: p.items.map((i) => ({ hash: i.hash, bytes: i.bytes })),
    counts: Object.fromEntries(COUNTS.map((k) => [k, c[k]])) as RecordingOrphanCandidateCounts,
  }
}
