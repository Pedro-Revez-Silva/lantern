/**
 * Native-administrator controls for explicit permanent media protection
 * (docs/media-protections.md, docs/media-protections-ui.md). A keep is
 * metadata only: nothing here deletes, moves, scans, plays or downloads media,
 * changes viewing history or starts a cleanup.
 *
 * Every request carries the profile captured when the control was shown. Only
 * a validated server answer changes what is displayed; loading, unreadable and
 * failed reads never look like "not protected". A lost or unreadable write is
 * an unknown outcome: the exact keep body or release review is preserved and
 * only an exact retry or an explicit reload is offered until it is resolved.
 * Late answers after unmount or a profile change are ignored.
 */
import { useEffect, useId, useRef, useState, type RefObject } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ShieldCheck } from 'lucide-react'
import { ApiError, api, useApp, useData } from '../lib/client'
import type { Title } from '../lib/types'
import type { MediaVersion, MediaVersionList } from '../lib/media-versions'
import { PARTS_DIRECT_KEEP_NOTICE } from '../lib/episode-parts'
import {
  MEDIA_KEEP_LIMITS,
  type MediaKeepReceipt,
  type MediaKeepReleasePreview,
  type MediaKeepScope,
  type MediaKeepStatus,
} from '../lib/media-keep'
import { Modal } from './ui'

const PATH = 'manage/media-keep'
/** No answer, a server failure or an unreadable answer: the write may or may not have applied. */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
/** A transient reread must not unmount an unresolved protection control. */
export const transientProtectionError = uncertain
const local = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const HEX32 = /^[a-f0-9]{32}$/,
  HEX64 = /^[a-f0-9]{64}$/
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0

export const MEDIA_KEEP_INTRO =
  'A permanent keep records that this media must never be removed by a future, separately reviewed cleanup. It changes no media and no viewing history, and nothing is deleted from here.'

class Unreadable extends Error {
  constructor() {
    super('Lantern returned an answer this page could not read.')
  }
}
/** Accepts only a status for exactly the requested scope. */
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
    throw new Unreadable()
  return s
}
function readReceipt(value: unknown, scope: MediaKeepScope): MediaKeepReceipt {
  const r = value as MediaKeepReceipt | null
  if (
    !r ||
    typeof r !== 'object' ||
    typeof r.changeId !== 'string' ||
    !count(r.appliedRevision) ||
    typeof r.replayed !== 'boolean' ||
    typeof r.superseded !== 'boolean'
  )
    throw new Unreadable()
  return { ...r, status: readKeepStatus(r.status, scope) }
}
function readPreview(value: unknown, scope: MediaKeepScope): MediaKeepReleasePreview {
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
    throw new Unreadable()
  const status = readKeepStatus(p.status, scope)
  if (!status.kept) throw new Unreadable()
  return { ...p, status }
}
/** A new identity for a new positive intent; an unknown outcome resends the same one. */
export function newKeepRequestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('')
}

const SCOPE_NOUN: Record<MediaKeepScope['kind'], string> = {
  title: 'title',
  episode: 'episode',
  file: 'file',
  recording: 'recording',
}
/** Server facts only. Inherited protection is explained generically, never enumerated. */
export function keepStatusLines(status: MediaKeepStatus) {
  const noun = SCOPE_NOUN[status.target.kind]
  const lines: string[] = []
  if (status.kept)
    lines.push(
      `Kept permanently: a keep is set on this ${noun} directly${status.changedByYou ? ' by you' : ' by an administrator'}${status.changedAt ? ` on ${local(status.changedAt)}` : ''}.`,
    )
  else if (status.protectedByAnotherScope)
    lines.push(
      `Protected by another keep. No keep is set on this ${noun} directly; the other protection stays in place and is managed where it was set.`,
    )
  else
    lines.push(
      `Not permanently kept. That is not permission to delete it; no cleanup runs from here.`,
    )
  if (status.kept) lines.push('Other keeps may also apply. They are not changed here.')
  if (status.target.kind === 'title')
    lines.push('A title keep protects all of its current media, including every episode.')
  if (status.target.kind === 'episode')
    lines.push(
      'An episode keep protects its files, including a whole combined file that contains it.',
    )
  if (status.target.kind === 'file')
    lines.push(
      status.target.combined
        ? 'This is a combined file: a keep covers the whole physical file, including every reviewed episode range in it.'
        : 'A file keep covers this whole physical file, including its recorded copies at other paths.',
    )
  if (status.target.kind === 'recording')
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
export const UNKNOWN_KEEP_TEXT =
  'Lantern did not confirm whether this keep was saved. Sending the same keep again is safe: it is applied at most once. You can also reload the current protection.'
export const UNKNOWN_RELEASE_TEXT =
  'Lantern did not confirm whether this keep was removed. Confirming this same review again is safe: it is applied at most once and never undoes a newer keep. You can also reload the current protection.'
const refusedRetry = (message: string) =>
  `That retry was refused: ${message} Lantern still has not confirmed whether the earlier attempt was saved. Reload the current protection.`

/** Native server administrators only; the server refuses everyone else, including the demo household. */
export function useNativeAdmin() {
  const app = useApp(),
    profile = app.profile
  return (
    !!profile?.isManager &&
    profile.accountId !== 'demo-household' &&
    !!app.data?.accounts.find((a) => a.id === profile.accountId)?.isAdmin
  )
}

type KeepBody = {
  scope: MediaKeepScope
  expectedRevision: number
  requestId: string
  note: string
}
type Unknown =
  { kind: 'keep'; body: KeepBody } | { kind: 'release'; review: MediaKeepReleasePreview } | null
type Control = 'keep' | 'remove' | 'read' | 'retry' | 'reload' | 'confirm' | 'again'
type Busy = { kind: 'keep' | 'preview' | 'confirm' | 'reload'; control: Control } | null

/**
 * One scope's status and actions. `onHold` reports while a write, review or
 * unknown outcome is pending, so a parent can lock choices that would unmount it.
 */
export function MediaKeepControl({
  scope,
  label,
  onHold,
}: {
  scope: MediaKeepScope
  label: string
  onHold?: (held: boolean) => void
}) {
  const app = useApp(),
    client = useQueryClient(),
    admin = useNativeAdmin(),
    // The same scope may be shown twice on a page (e.g. a file under its episode and in Version labels).
    id = useId()
  // The profile of this visit, captured once it is known. Requests never
  // follow a later profile change; the control then shows nothing.
  const captured = useRef<string | null>(null)
  if (captured.current === null && app.profile?.id) captured.current = app.profile.id
  const visit = captured.current
  const current = useRef(app.profile?.id ?? null)
  current.current = app.profile?.id ?? null
  const key = ['media-keep', visit, scope.kind, scope.id] as const
  const status = useQuery<MediaKeepStatus | null>({
    queryKey: key,
    queryFn: async () =>
      readKeepStatus(
        await api<unknown>(
          `${PATH}?${new URLSearchParams({ kind: scope.kind, id: scope.id })}`,
          {},
          visit!,
        ),
        scope,
      ),
    enabled: admin && !!visit,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const [busy, setBusy] = useState<Busy>(null)
  const [unknown, setUnknown] = useState<Unknown>(null)
  const [review, setReview] = useState<MediaKeepReleasePreview | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [note, setNote] = useState('')
  const inFlight = useRef(false),
    mounted = useRef(true)
  const focusNext = useRef<Control | 'primary' | null>(null)
  const refs: Record<Control, RefObject<HTMLButtonElement | null>> = {
    keep: useRef(null),
    remove: useRef(null),
    read: useRef(null),
    retry: useRef(null),
    reload: useRef(null),
    confirm: useRef(null),
    again: useRef(null),
  }
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const held = busy !== null || unknown !== null || review !== null
  useEffect(() => {
    onHold?.(held)
  }, [held, onHold])
  useEffect(() => () => onHold?.(false), [onHold])
  // Focus stays on the activated control while it works, then moves to the
  // control that replaced it, or to a surviving one when it disappeared.
  useEffect(() => {
    const want = focusNext.current
    if (!want || busy) return
    const order: Control[] =
      want === 'primary'
        ? ['remove', 'keep', 'read', 'again', 'retry', 'reload']
        : [want, 'again', 'retry', 'reload', 'remove', 'keep', 'read']
    for (const name of order) {
      const element = refs[name].current
      if (element?.isConnected && !element.disabled) {
        element.focus()
        focusNext.current = null
        return
      }
    }
  })
  if (!admin || !visit || current.current !== visit) return null

  const live = () => mounted.current && current.current === visit
  const guard = async (
    kind: NonNullable<Busy>['kind'],
    control: Control,
    work: () => Promise<void>,
  ) => {
    // A press while a request is in flight is ignored, never queued.
    if (inFlight.current || !live()) return
    inFlight.current = true
    focusNext.current = control
    setBusy({ kind, control })
    setError('')
    setNotice('')
    try {
      await work()
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(null)
    }
  }
  /** Shows a validated answer; inherited protection of other scopes is read again. */
  const show = (next: MediaKeepStatus) => {
    client.setQueryData(key, next)
    void client.invalidateQueries({
      predicate: (q) =>
        q.queryKey[0] === 'media-keep' &&
        q.queryKey[1] === visit &&
        !(q.queryKey[2] === scope.kind && q.queryKey[3] === scope.id),
    })
  }
  const refetch = () => void status.refetch().catch(() => {})
  const unconfirm = () => {
    // Cancel a read that began before the write, then remove the pre-write
    // snapshot for every observer of this scope. A remount must read again.
    void client.cancelQueries({ queryKey: key, exact: true }).catch(() => {})
    client.setQueryData<MediaKeepStatus | null>(key, null)
    void client.invalidateQueries({ queryKey: key, exact: true, refetchType: 'none' })
  }
  const sendKeep = (body: KeepBody, retry: boolean) =>
    guard('keep', retry ? 'retry' : 'keep', async () => {
      try {
        const receipt = readReceipt(
          await api<unknown>(`${PATH}/keep`, { method: 'POST', body: JSON.stringify(body) }, visit),
          scope,
        )
        if (!live()) return
        setUnknown(null)
        setNote('')
        show(receipt.status)
        setNotice(keepReceiptText(receipt))
        focusNext.current = 'primary'
      } catch (e) {
        if (!live()) return
        if (uncertain(e)) {
          unconfirm()
          setUnknown({ kind: 'keep', body })
          setError(retry ? 'Lantern still did not confirm this keep.' : '')
          focusNext.current = 'retry'
        } else if (retry) {
          // A refused retry does not prove what happened to the earlier attempt.
          setError(refusedRetry((e as Error).message))
          focusNext.current = 'reload'
        } else {
          setError((e as Error).message)
          focusNext.current = 'keep'
          if ((e as ApiError).status === 409) refetch()
        }
      }
    })
  const keep = (state: MediaKeepStatus) =>
    sendKeep(
      { scope, expectedRevision: state.revision, requestId: newKeepRequestId(), note: note.trim() },
      false,
    )
  const prepare = (state: MediaKeepStatus) =>
    guard('preview', 'remove', async () => {
      try {
        const preview = readPreview(
          await api<unknown>(
            `${PATH}/release-previews`,
            {
              method: 'POST',
              body: JSON.stringify({ scope, expectedRevision: state.revision, note: note.trim() }),
            },
            visit,
          ),
          scope,
        )
        if (!live()) return
        setAcknowledged(false)
        setReview(preview)
        // The review takes focus on its safe choice.
        focusNext.current = null
      } catch (e) {
        if (!live()) return
        setError(
          uncertain(e)
            ? 'Lantern could not prepare the review. The keep is unchanged; try again.'
            : (e as Error).message,
        )
        if (e instanceof ApiError && e.status === 409) refetch()
      }
    })
  const confirm = (preview: MediaKeepReleasePreview, retry: boolean) =>
    guard('confirm', retry ? 'again' : 'confirm', async () => {
      try {
        const receipt = readReceipt(
          await api<unknown>(
            `${PATH}/release-previews/${preview.id}/confirm`,
            { method: 'POST', body: JSON.stringify({ digest: preview.digest, acknowledge: true }) },
            visit,
          ),
          scope,
        )
        if (!live()) return
        setUnknown(null)
        setReview(null)
        setAcknowledged(false)
        setNote('')
        show(receipt.status)
        setNotice(releaseReceiptText(receipt))
        focusNext.current = 'primary'
      } catch (e) {
        if (!live()) return
        if (uncertain(e)) {
          unconfirm()
          setUnknown({ kind: 'release', review: preview })
          setError(retry ? 'Lantern still did not confirm this removal.' : '')
          focusNext.current = 'again'
        } else if (retry) {
          setError(refusedRetry((e as Error).message))
          focusNext.current = 'reload'
        } else {
          // Definite refusal (expired, changed, stale): nothing was removed. The note stays.
          setReview(null)
          setAcknowledged(false)
          setError((e as Error).message)
          focusNext.current = 'primary'
          refetch()
        }
      }
    })
  const reload = (control: Control) =>
    guard('reload', control, async () => {
      const result = await status.refetch()
      if (!live()) return
      if (result.isError || !result.data) {
        setError(
          unknown
            ? 'Lantern could not reload this protection. Whether the earlier change was saved is still unconfirmed.'
            : 'Lantern could not read this protection. Try again.',
        )
        return
      }
      if (unknown)
        setNotice('Current protection reloaded. Check whether it shows the change you sent.')
      setUnknown(null)
      setReview(null)
      setAcknowledged(false)
      focusNext.current = 'primary'
    })
  const closeReview = () => {
    if (busy || unknown) return
    setReview(null)
    setAcknowledged(false)
    focusNext.current = 'remove'
  }
  /** The activated control stays focusable while it works; others are disabled. */
  const lock = (control: Control) => ({
    disabled: busy !== null && busy.control !== control,
    'aria-disabled': busy !== null ? true : undefined,
  })
  // A failed reread is shown as unreadable, never as the older answer.
  const state = unknown || status.isError ? undefined : status.data

  return (
    <div className="setting-row media-keep" role="group" aria-labelledby={id}>
      <div>
        <h3 id={id}>
          <ShieldCheck size={15} aria-hidden="true" /> {label}
        </h3>
        {unknown ? (
          <p role="status">
            Current protection is unconfirmed. Reload it or resend the same change.
          </p>
        ) : status.isPending ? (
          <p role="status">Checking permanent protection…</p>
        ) : !state ? (
          <p role="alert">
            Lantern could not read this protection, so it is not known whether it is kept.{' '}
            {status.error?.message}
          </p>
        ) : (
          <ul aria-label="Current protection">
            {keepStatusLines(state).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
        {notice ? <p role="status">{notice}</p> : null}
        {error && !review ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        {unknown?.kind === 'keep' ? (
          <div role="alert">
            <p>{UNKNOWN_KEEP_TEXT}</p>
            <div className="inbox-actions">
              <button
                ref={refs.retry}
                type="button"
                className="button primary compact"
                {...lock('retry')}
                onClick={() => void sendKeep(unknown.body, true)}
              >
                {busy?.control === 'retry' ? 'Sending…' : 'Send the same keep again'}
              </button>
              <button
                ref={refs.reload}
                type="button"
                className="button secondary compact"
                {...lock('reload')}
                onClick={() => void reload('reload')}
              >
                Reload protection
              </button>
            </div>
          </div>
        ) : null}
        {!unknown && !status.isPending && !state ? (
          <button
            ref={refs.read}
            type="button"
            className="button secondary compact"
            {...lock('read')}
            onClick={() => void reload('read')}
          >
            Read protection again
          </button>
        ) : null}
        {!unknown && state ? (
          <>
            <label>
              Note for the protection record (optional)
              <input
                type="text"
                value={note}
                maxLength={MEDIA_KEEP_LIMITS.note}
                disabled={busy !== null}
                onChange={(e) => setNote(e.target.value)}
              />
            </label>
            <div className="inbox-actions">
              {state.kept ? (
                <button
                  ref={refs.remove}
                  type="button"
                  className="button secondary compact"
                  {...lock('remove')}
                  onClick={() => void prepare(state)}
                >
                  {busy?.control === 'remove' ? 'Preparing review…' : 'Review removing this keep'}
                </button>
              ) : (
                <button
                  ref={refs.keep}
                  type="button"
                  className="button secondary compact"
                  {...lock('keep')}
                  onClick={() => void keep(state)}
                >
                  {busy?.control === 'keep' ? 'Keeping…' : 'Keep permanently'}
                </button>
              )}
            </div>
          </>
        ) : null}
      </div>
      {review ? (
        <ReleaseReview
          label={label}
          review={review}
          note={note.trim()}
          acknowledged={acknowledged}
          busy={busy}
          unknown={unknown?.kind === 'release'}
          error={error}
          refs={refs}
          onAcknowledge={setAcknowledged}
          onConfirm={() => void confirm(review, unknown?.kind === 'release')}
          onReload={() => void reload('reload')}
          // An unconfirmed outcome stays until the exact retry or a reload.
          onClose={closeReview}
          dismissible={busy === null && !unknown}
        />
      ) : null}
    </div>
  )
}

function ReleaseReview({
  label,
  review,
  note,
  acknowledged,
  busy,
  unknown,
  error,
  refs,
  onAcknowledge,
  onConfirm,
  onReload,
  onClose,
  dismissible,
}: {
  label: string
  review: MediaKeepReleasePreview
  note: string
  acknowledged: boolean
  busy: Busy
  unknown: boolean
  error: string
  refs: Record<Control, RefObject<HTMLButtonElement | null>>
  onAcknowledge: (value: boolean) => void
  onConfirm: () => void
  onReload: () => void
  onClose: () => void
  dismissible: boolean
}) {
  const safe = useRef<HTMLButtonElement>(null)
  const noun = SCOPE_NOUN[review.status.target.kind]
  const control = unknown ? 'again' : 'confirm'
  return (
    <Modal
      title="Review removing a permanent keep"
      onClose={dismissible ? onClose : () => {}}
      dismissible={dismissible}
      initialFocusRef={safe}
    >
      <p>
        <strong>{label}</strong>
      </p>
      <p>
        This removes only the keep set directly on this {noun}. {review.explanation}
      </p>
      <ul aria-label="Protection under review">
        {keepStatusLines(review.status).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {note ? <p className="field-hint">Note: {note}</p> : null}
      <p className="field-hint">This review expires at {local(review.expiresAt)}.</p>
      <label className="toggle-row">
        <input
          type="checkbox"
          checked={acknowledged}
          disabled={busy !== null}
          onChange={(e) => onAcknowledge(e.target.checked)}
        />
        I understand that removing this keep may let a future, separately reviewed cleanup act on
        this {noun}.
      </label>
      {unknown ? (
        <div role="alert">
          <p>{UNKNOWN_RELEASE_TEXT}</p>
          <button
            ref={refs.reload}
            type="button"
            className="button secondary compact"
            disabled={busy !== null && busy.control !== 'reload'}
            aria-disabled={busy !== null ? true : undefined}
            onClick={onReload}
          >
            Reload protection
          </button>
        </div>
      ) : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="inbox-actions">
        {unknown ? null : (
          <button
            ref={safe}
            type="button"
            className="button primary compact"
            disabled={busy !== null}
            onClick={onClose}
          >
            Keep current protection
          </button>
        )}
        <button
          ref={refs[control]}
          type="button"
          className="button secondary compact"
          disabled={!acknowledged || (busy !== null && busy.control !== control)}
          aria-disabled={busy !== null ? true : undefined}
          onClick={() => {
            if (!busy && acknowledged) onConfirm()
          }}
        >
          {busy?.control === control
            ? 'Removing…'
            : unknown
              ? 'Confirm this removal again'
              : 'Remove this keep'}
        </button>
      </div>
    </Modal>
  )
}

/** Available files of one movie or episode. A reviewed range resolves to its whole source file. */
function FileProtections({
  titleId,
  episodeId,
  holder,
}: {
  titleId: string
  episodeId: string | null
  holder: (owner: string) => (held: boolean) => void
}) {
  const list = useData<MediaVersionList>(
    'media-versions',
    `media-versions/${encodeURIComponent(titleId)}${episodeId ? `?episode=${encodeURIComponent(episodeId)}` : ''}`,
  )
  if (list.isPending) return <p role="status">Listing files…</p>
  if (list.error && (!list.data || !transientProtectionError(list.error)))
    return list.error instanceof ApiError && list.error.status === 404 ? (
      <p className="field-hint">No available file is catalogued here.</p>
    ) : (
      <p role="alert">Lantern could not list these files. {list.error.message}</p>
    )
  const files = new Map<string, { version: MediaVersion; combined: boolean }>()
  let joined = false
  for (const version of list.data?.versions ?? []) {
    if (version.origin === 'demo') continue
    // A joined episode is not one file: its first member's id must never be
    // offered as if a file keep protected the whole episode.
    if (version.sourceKind === 'parts') {
      joined = true
      continue
    }
    const seen = files.get(version.fileId)
    const combined = version.sourceKind === 'segment' || !!seen?.combined
    files.set(version.fileId, { version: seen?.version ?? version, combined })
  }
  return (
    <>
      {list.error ? <p role="alert">Files could not be refreshed. {list.error.message}</p> : null}
      {[...files].map(([fileId, { version, combined }]) => (
        <MediaKeepControl
          key={fileId}
          scope={{ kind: 'file', id: fileId }}
          label={
            combined
              ? `File · whole combined file (${version.container})`
              : `File · ${version.displayName}`
          }
          onHold={holder(`file:${fileId}`)}
        />
      ))}
      {joined ? <p className="field-hint">{PARTS_DIRECT_KEEP_NOTICE}</p> : null}
      <p className="field-hint">Offline files can be protected from Version labels.</p>
    </>
  )
}

/** Stable per-owner callbacks; `held` while any child has pending work. */
function useHolds() {
  const [holds, setHolds] = useState<Record<string, boolean>>({})
  const [callbacks] = useState(() => new Map<string, (held: boolean) => void>())
  return {
    held: Object.values(holds).some(Boolean),
    for: (owner: string) => {
      let callback = callbacks.get(owner)
      if (!callback) {
        callback = (held: boolean) =>
          setHolds((all) => (!!all[owner] === held ? all : { ...all, [owner]: held }))
        callbacks.set(owner, callback)
      }
      return callback
    },
  }
}

/**
 * Title page section: the title, one chosen known native episode of the shown
 * season and the files of the chosen item. Choosing another episode is locked
 * while a keep is in flight, under review or unconfirmed.
 */
export function MediaProtectionSection({ title, season }: { title: Title; season: number }) {
  const admin = useNativeAdmin()
  const [episodeId, setEpisodeId] = useState<string | null>(null)
  const holder = useHolds()
  if (!admin || title.sample) return null
  const episodes = title.kind === 'series' ? title.episodes.filter((e) => e.season === season) : []
  const chosen = title.episodes.find((e) => e.id === episodeId) ?? null
  const heading = `media-keep-${title.id}`
  return (
    <section className="settings-section" aria-labelledby={heading}>
      <h2 id={heading}>Permanent protection</h2>
      <p className="field-hint">{MEDIA_KEEP_INTRO}</p>
      <MediaKeepControl
        scope={{ kind: 'title', id: title.id }}
        label={`Title · ${title.name}`}
        onHold={holder.for('title')}
      />
      {title.kind === 'series' ? (
        <>
          <div role="group" aria-label={`Episodes of season ${season}`} className="inbox-actions">
            {episodes.length ? (
              episodes.map((ep) => (
                <button
                  key={ep.id}
                  type="button"
                  className="button secondary compact"
                  aria-pressed={ep.id === chosen?.id}
                  disabled={holder.held && ep.id !== chosen?.id}
                  onClick={() => {
                    if (holder.held) return
                    setEpisodeId(ep.id === chosen?.id ? null : ep.id)
                  }}
                >
                  S{ep.season} E{ep.number} · {ep.name}
                </button>
              ))
            ) : (
              <p className="field-hint">No known episodes in this season.</p>
            )}
          </div>
          {chosen ? (
            <div key={chosen.id}>
              <MediaKeepControl
                scope={{ kind: 'episode', id: chosen.id }}
                label={`Episode · S${chosen.season} E${chosen.number} · ${chosen.name}`}
                onHold={holder.for(`episode:${chosen.id}`)}
              />
              <FileProtections titleId={title.id} episodeId={chosen.id} holder={holder.for} />
            </div>
          ) : (
            <p className="field-hint">Choose an episode to see its protection and its files.</p>
          )}
        </>
      ) : (
        <FileProtections titleId={title.id} episodeId={null} holder={holder.for} />
      )}
    </section>
  )
}

/** Recording detail section. It lives outside the refreshing detail so a reload cannot drop recovery. */
export function RecordingProtection({ id }: { id: string }) {
  const admin = useNativeAdmin()
  if (!admin) return null
  return (
    <div className="page-content">
      <section className="settings-section" aria-labelledby={`media-keep-recording-${id}`}>
        <h2 id={`media-keep-recording-${id}`}>Permanent protection</h2>
        <p className="field-hint">{MEDIA_KEEP_INTRO}</p>
        <MediaKeepControl scope={{ kind: 'recording', id }} label="This recording" />
      </section>
    </div>
  )
}
