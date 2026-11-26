/**
 * Samsung text and answer validation for permanent media protection
 * (docs/media-protections.md, docs/media-protections-ui.md). Pure,
 * browser-safe helpers: the packaged TvApp owns pages, focus and requests.
 * A keep is metadata only; nothing here deletes media or changes history.
 */
import type {
  MediaKeepReceipt,
  MediaKeepReleasePreview,
  MediaKeepScope,
  MediaKeepStatus,
} from '../../src/lib/media-keep.ts'
import type { MediaVersionList } from '../../src/lib/media-versions.ts'
import type { Episode } from '../../src/lib/types.ts'

export const KEEP_PATH = 'manage/media-keep'
/** Episodes listed per remote page; never one giant list. */
export const KEEP_EPISODES_PER_PAGE = 8
export const KEEP_INTRO =
  'A permanent keep records that media must never be removed by a future, separately reviewed cleanup. It changes no media and no viewing history, and nothing is deleted from here.'
export const KEEP_UNKNOWN_KEEP =
  'Lantern did not confirm whether this keep was saved. Sending the same keep again is safe: it is applied at most once. You can also reload the current protection.'
export const KEEP_UNKNOWN_RELEASE =
  'Lantern did not confirm whether this keep was removed. Confirming this same review again is safe: it is applied at most once and never undoes a newer keep. You can also reload the current protection.'
export const KEEP_BACK_BLOCKED =
  'The outcome is not confirmed yet. Send it again, reload the current protection, or choose Leave to go back without resolving it.'
export const KEEP_RELOADED =
  'Current protection reloaded. Check whether it shows the change you sent.'
export const KEEP_RELOAD_FAILED =
  'Lantern could not reload this protection. Whether the earlier change was saved is still unconfirmed.'
export const keepRefusedRetry = (message: string) =>
  `That retry was refused: ${message} Lantern still has not confirmed whether the earlier attempt was saved. Reload the current protection.`

export type KeepBody = {
  scope: MediaKeepScope
  expectedRevision: number
  requestId: string
  note: string
}
/** An unconfirmed write the administrator may retry exactly. */
export type KeepUnknown =
  { kind: 'keep'; body: KeepBody } | { kind: 'release'; review: MediaKeepReleasePreview }

export const keepStatusPath = (scope: MediaKeepScope) =>
  `${KEEP_PATH}?${new URLSearchParams({ kind: scope.kind, id: scope.id })}`

/** No answer, a server failure or an unreadable answer: the write may or may not have applied. */
export const uncertainKeepOutcome = (error: unknown) => {
  const status = (error as { status?: number }).status
  return status === undefined || status >= 500
}
/** Thrown for an answer that does not match the request; it carries no HTTP status. */
export class UnreadableKeepAnswer extends Error {
  constructor() {
    super('Lantern returned an answer this TV could not read.')
  }
}
const HEX32 = /^[a-f0-9]{32}$/,
  HEX64 = /^[a-f0-9]{64}$/
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0

export function readKeepStatus(value: unknown, scope: MediaKeepScope): MediaKeepStatus {
  const s = value as MediaKeepStatus | null
  if (
    !s ||
    typeof s !== 'object' ||
    !s.target ||
    s.target.kind !== scope.kind ||
    s.target.id !== scope.id ||
    typeof s.target.name !== 'string' ||
    typeof s.target.combined !== 'boolean' ||
    typeof s.kept !== 'boolean' ||
    typeof s.effectiveKept !== 'boolean' ||
    typeof s.protectedByAnotherScope !== 'boolean' ||
    typeof s.changedByYou !== 'boolean' ||
    !count(s.revision) ||
    (s.kept && !s.effectiveKept) ||
    s.protectedByAnotherScope !== (!s.kept && s.effectiveKept)
  )
    throw new UnreadableKeepAnswer()
  return s
}
export function readKeepReceipt(value: unknown, scope: MediaKeepScope): MediaKeepReceipt {
  const r = value as MediaKeepReceipt | null
  if (
    !r ||
    typeof r !== 'object' ||
    typeof r.changeId !== 'string' ||
    !count(r.appliedRevision) ||
    typeof r.replayed !== 'boolean' ||
    typeof r.superseded !== 'boolean'
  )
    throw new UnreadableKeepAnswer()
  return { ...r, status: readKeepStatus(r.status, scope) }
}
export function readKeepPreview(value: unknown, scope: MediaKeepScope): MediaKeepReleasePreview {
  const p = value as MediaKeepReleasePreview | null
  if (
    !p ||
    typeof p !== 'object' ||
    !HEX32.test(String(p.id)) ||
    !HEX64.test(String(p.digest)) ||
    !Number.isFinite(p.expiresAt) ||
    !count(p.baseRevision) ||
    typeof p.explanation !== 'string'
  )
    throw new UnreadableKeepAnswer()
  const status = readKeepStatus(p.status, scope)
  if (!status.kept) throw new UnreadableKeepAnswer()
  return { ...p, status }
}
/** A new identity for a new positive intent; an unknown outcome resends the same body. */
export function newKeepRequestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('')
}

const time = (at: number) => new Date(at).toLocaleString()
/** Server facts only. Inherited protection is explained generically, never enumerated. */
export function keepStatusLines(status: MediaKeepStatus) {
  const noun = status.target.kind
  const lines: string[] = []
  if (status.kept)
    lines.push(
      `Kept permanently: a keep is set on this ${noun} directly${status.changedByYou ? ' by you' : ' by an administrator'}${status.changedAt ? ` on ${time(status.changedAt)}` : ''}.`,
    )
  else if (status.protectedByAnotherScope)
    lines.push(
      `Protected by another keep. No keep is set on this ${noun} directly; the other protection stays in place and is managed where it was set.`,
    )
  else
    lines.push(
      'Not permanently kept. That is not permission to delete it; no cleanup runs from here.',
    )
  if (status.kept) lines.push('Other keeps may also apply. They are not changed here.')
  if (noun === 'title')
    lines.push('A title keep protects all of its current media, including every episode.')
  if (noun === 'episode')
    lines.push(
      'An episode keep protects its files, including a whole combined file that contains it.',
    )
  if (noun === 'file')
    lines.push(
      status.target.combined
        ? 'This is a combined file: a keep covers the whole physical file, including every reviewed episode range in it.'
        : 'A file keep covers this whole physical file, including its recorded copies at other paths.',
    )
  if (noun === 'recording')
    lines.push(
      'Trimmed copies inherit this recording’s protection. Keeping a trimmed copy never keeps the recording it came from.',
    )
  return lines
}
export function keepReceiptText(receipt: MediaKeepReceipt) {
  if (receipt.superseded)
    return 'This keep was already saved, and a later change has replaced it. The current protection is shown.'
  if (receipt.replayed) return 'This keep was already saved. The current protection is shown.'
  return 'Kept permanently. Only the protection record changed; no media or viewing history changed.'
}
export function releaseReceiptText(receipt: MediaKeepReceipt) {
  if (receipt.superseded)
    return 'This removal was already confirmed, but a later change has replaced it. The current protection is shown.'
  if (receipt.replayed)
    return 'This removal was already confirmed. The current protection is shown.'
  return receipt.status.effectiveKept
    ? 'The direct keep was removed. Another keep still protects it. Nothing was deleted.'
    : 'The direct keep was removed. Nothing was deleted, moved or forgotten, and no cleanup was started.'
}
/** The control to focus when the activated one is gone. */
export const keepPrimaryLabel = (status: MediaKeepStatus) =>
  status.kept ? 'Review removing this keep' : 'Keep permanently'

/** One bounded page of known native episodes, in catalogue order. */
export function keepEpisodePage(episodes: Episode[], start: number) {
  const size = KEEP_EPISODES_PER_PAGE
  const first = Math.max(0, Math.min(start, Math.max(0, episodes.length - 1)))
  const from = first - (first % size)
  return {
    items: episodes.slice(from, from + size),
    previous: from > 0 ? from - size : null,
    next: from + size < episodes.length ? from + size : null,
    from,
  }
}
/**
 * Available files of one item, by their physical catalogue file. A reviewed
 * range resolves to its whole combined source, never a range or version key.
 */
export function keepFileChoices(list: MediaVersionList | null) {
  const files = new Map<string, { fileId: string; label: string; combined: boolean }>()
  for (const version of list?.versions ?? []) {
    if (version.origin === 'demo') continue
    // A joined episode is not one file (docs/episode-parts.md): never offered as a file keep.
    if (version.sourceKind === 'parts') continue
    const seen = files.get(version.fileId)
    const combined = version.sourceKind === 'segment' || !!seen?.combined
    files.set(version.fileId, {
      fileId: version.fileId,
      combined,
      label: combined
        ? `File · whole combined file (${version.container})`
        : (seen?.label ?? `File · ${version.displayName}`),
    })
  }
  return [...files.values()]
}
