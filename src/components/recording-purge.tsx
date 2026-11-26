/**
 * Native-administrator permanent removal of a hidden recording's generated
 * media, on recording details (docs/recording-purge.md). Mounted beside, not
 * inside, the 5-second polled detail, so a refresh never drops an open review
 * or an unknown result.
 *
 * Only a validated server answer changes what is shown. A lost or unreadable
 * confirmation is an unknown outcome: the exact review is kept for this tab and
 * profile (also across unmount, navigation and polling) and only the same
 * confirmation or a reload is offered. Cancel is first and focused; confirming
 * requires acknowledging that deletion cannot be undone. Paths, hashes, claims
 * and raw diagnostics are never shown.
 *
 * The reviewed return of staged media (docs/recording-purge-return.md) uses the
 * same flow. A definite refusal keeps that review open with the refusal and no
 * confirmation, so nothing stale is offered and nothing is silently dropped.
 */
import { useEffect, useId, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Trash2 } from 'lucide-react'
import { ApiError, api, useApp } from '../lib/client'
import {
  RECORDING_PURGE_LIMITS,
  RECORDING_PURGE_PATH as PATH,
  RECORDING_PURGE_PAUSED_EXPLANATION,
  recordingPurgeReasonText,
  recordingPurgeReconcileText,
  recordingPurgeStateText,
  type RecordingPurgeOperation,
  type RecordingPurgePolicyReceipt,
  type RecordingPurgePolicyReview,
  type RecordingPurgeReceipt,
  type RecordingPurgeRecording,
  type RecordingPurgeReview,
  type RecordingPurgeStatus,
} from '../lib/recording-purge'
import {
  recordingPurgeReturnReasonText,
  recordingPurgeReturnStateText,
  type RecordingPurgeReturn,
  type RecordingPurgeReturnAvailability,
  type RecordingPurgeReturnReceipt,
  type RecordingPurgeReturnReview,
} from '../lib/recording-purge-return'
import { useNativeAdmin } from './media-keep'
import { Modal } from './ui'

const HEX32 = /^[a-f0-9]{32}$/,
  HEX64 = /^[a-f0-9]{64}$/
const STATES = ['available', 'hidden', 'purged']
const POLICY = ['off', 'active', 'paused']
const OPERATION = ['running', 'purged', 'partial', 'not-moved', 'unknown', 'interrupted']
const RETURN = ['running', 'returned', 'not-returned', 'unknown', 'interrupted']
const RETURN_COUNTS = [
  'items',
  'returned',
  'matching',
  'inPlace',
  'staged',
  'inUse',
  'conflict',
  'unknown',
  'stillPrivate',
  'privateBytes',
] as const
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const local = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const size = (bytes: number) =>
  bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(1)} GB`
    : bytes >= 1024 ** 2
      ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
      : `${Math.ceil(bytes / 1024)} KB`
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

class Unreadable extends Error {
  constructor() {
    super('Lantern returned an answer this page could not read.')
  }
}
const check = (ok: boolean) => {
  if (!ok) throw new Unreadable()
}
const counted = (o: RecordingPurgeOperation['counts']) =>
  !!o &&
  [
    'candidates',
    'removed',
    'shared',
    'inUse',
    'retained',
    'staged',
    'unknown',
    'missing',
    'removedBytes',
    'chargedBytes',
  ].every((k) => Number.isSafeInteger(o[k as keyof typeof o]))
function readOperation(value: unknown): RecordingPurgeOperation {
  const o = value as RecordingPurgeOperation
  check(
    !!o &&
      HEX32.test(o.id) &&
      OPERATION.includes(o.state) &&
      typeof o.active === 'boolean' &&
      typeof o.canContinue === 'boolean' &&
      counted(o.counts) &&
      Array.isArray(o.items),
  )
  return o
}
export function readPurgeStatus(value: unknown): RecordingPurgeStatus {
  const s = value as RecordingPurgeStatus
  check(
    !!s &&
      !!s.policy &&
      POLICY.includes(s.policy.state) &&
      Number.isSafeInteger(s.policy.revision) &&
      Number.isSafeInteger(s.policy.dwellDays) &&
      typeof s.lifecycleActive === 'boolean' &&
      !!s.reconcile &&
      typeof s.reconcile.required === 'boolean' &&
      Array.isArray(s.reconcile.reasons),
  )
  return s
}
function readReturn(value: unknown): RecordingPurgeReturn {
  const o = value as RecordingPurgeReturn
  check(
    !!o &&
      HEX32.test(o.id) &&
      HEX32.test(o.operationId) &&
      RETURN.includes(o.state) &&
      typeof o.active === 'boolean' &&
      Array.isArray(o.recordings) &&
      !!o.counts &&
      RETURN_COUNTS.every((k) => Number.isSafeInteger(o.counts[k])),
  )
  return o
}
function readReturnAvailability(value: unknown): RecordingPurgeReturnAvailability | null {
  if (value === null) return null
  const a = value as RecordingPurgeReturnAvailability
  check(
    !!a &&
      typeof a.canReview === 'boolean' &&
      Array.isArray(a.reasons) &&
      a.reasons.every((r) => r in recordingPurgeReturnReasonText),
  )
  if (a.latest !== null) readReturn(a.latest)
  return a
}
function readReturnReview(value: unknown): RecordingPurgeReturnReview {
  const r = value as RecordingPurgeReturnReview
  check(
    !!r &&
      HEX32.test(r.id) &&
      HEX32.test(r.operationId) &&
      HEX64.test(r.digest) &&
      Array.isArray(r.items) &&
      !!r.counts &&
      ['move', 'matching', 'inPlace', 'required'].every((k) =>
        Number.isSafeInteger(r.counts[k as keyof typeof r.counts]),
      ) &&
      Number.isSafeInteger(r.expiresAt),
  )
  return r
}
function readReturnReceipt(value: unknown): RecordingPurgeReturnReceipt {
  const r = value as RecordingPurgeReturnReceipt
  check(!!r && typeof r.replayed === 'boolean')
  readReturn(r.return)
  return r
}
export function readPurgeRecording(value: unknown, id: string): RecordingPurgeRecording {
  const r = value as RecordingPurgeRecording
  check(
    !!r &&
      r.recordingId === id &&
      STATES.includes(r.state) &&
      Number.isSafeInteger(r.revision) &&
      (r.operationId === null || HEX32.test(r.operationId)) &&
      typeof r.canPurge === 'boolean' &&
      Array.isArray(r.reasons),
  )
  if (r.purge !== null) readOperation(r.purge)
  // Older servers omit the return offer; treat that as none.
  r.return = r.return === undefined ? null : readReturnAvailability(r.return)
  return r
}
function readReview(value: unknown, action: RecordingPurgeReview['action']): RecordingPurgeReview {
  const r = value as RecordingPurgeReview
  check(
    !!r &&
      r.action === action &&
      HEX32.test(r.id) &&
      HEX64.test(r.digest) &&
      Array.isArray(r.items) &&
      Array.isArray(r.findings) &&
      !!r.counts &&
      Number.isSafeInteger(r.expiresAt),
  )
  return r
}
function readPolicyReview(value: unknown): RecordingPurgePolicyReview {
  const r = value as RecordingPurgePolicyReview
  check(
    !!r &&
      HEX32.test(r.id) &&
      HEX64.test(r.digest) &&
      ['enable', 'disable'].includes(r.action) &&
      Number.isSafeInteger(r.dwellDays),
  )
  return r
}
function readReceipt(value: unknown): RecordingPurgeReceipt {
  const r = value as RecordingPurgeReceipt
  check(
    !!r &&
      typeof r.replayed === 'boolean' &&
      (r.operation === null || !!readOperation(r.operation)),
  )
  return r
}
function readPolicyReceipt(value: unknown): RecordingPurgePolicyReceipt {
  const r = value as RecordingPurgePolicyReceipt
  check(!!r && typeof r.replayed === 'boolean' && !!r.policy && POLICY.includes(r.policy.state))
  return r
}

export function purgePolicyLines(s: RecordingPurgeStatus) {
  const p = s.policy
  const lines = [
    p.state === 'active'
      ? `Permanent removal is on. Media must stay hidden for at least ${plural(p.dwellDays, 'day')} first.`
      : p.state === 'paused'
        ? RECORDING_PURGE_PAUSED_EXPLANATION
        : 'Permanent removal is off.',
  ]
  if (!s.lifecycleActive)
    lines.push('Recording media actions must be on before permanent removal can be used.')
  if (s.reconcile.required) {
    lines.push('The recording archive needs reconciliation before further removal.')
    for (const reason of s.reconcile.reasons) lines.push(recordingPurgeReconcileText[reason])
  }
  return lines
}
export function operationLines(o: RecordingPurgeOperation) {
  const c = o.counts
  const lines = [recordingPurgeStateText[o.state]]
  if (o.active) lines.push('Removal is in progress on this server.')
  if (c.removed) lines.push(`${plural(c.removed, 'media item')} removed (${size(c.removedBytes)}).`)
  if (c.shared)
    lines.push(`${plural(c.shared, 'media item')} kept because other recordings use them.`)
  const kept = c.inUse + c.retained + c.staged
  if (kept)
    lines.push(
      `${plural(kept, 'media item')} kept for now (${size(c.chargedBytes)} still on disk).`,
    )
  if (c.unknown)
    lines.push(
      `${plural(c.unknown, 'media item')} could not be confirmed and stay preserved; they are never retried.`,
    )
  if (c.missing) lines.push(`${plural(c.missing, 'media item')} were already missing.`)
  return lines
}
export function returnLines(o: RecordingPurgeReturn) {
  const c = o.counts
  const lines = [recordingPurgeReturnStateText[o.state]]
  if (o.active) lines.push('The return is in progress on this server.')
  if (c.returned) lines.push(`${plural(c.returned, 'media item')} put back unchanged.`)
  if (c.matching)
    lines.push(
      `${plural(c.matching, 'media item')} already had an identical published copy; nothing was overwritten.`,
    )
  if (c.stillPrivate)
    lines.push(
      `${plural(c.stillPrivate, 'media item')} still in private removal storage (${size(c.privateBytes)}).`,
    )
  if (c.conflict)
    lines.push(
      `${plural(c.conflict, 'media item')} could not be put back because a different file uses its place; everything was preserved.`,
    )
  if (c.inUse) lines.push(`${plural(c.inUse, 'media item')} were in use and were not touched.`)
  if (c.unknown)
    lines.push(
      `${plural(c.unknown, 'media item')} could not be confirmed and stay preserved; they are never retried.`,
    )
  return lines
}
export function returnReceiptText(receipt: RecordingPurgeReturnReceipt) {
  const base = receipt.replayed
    ? 'This return was already applied; nothing was applied again.'
    : 'Return confirmed.'
  return `${base} ${returnLines(receipt.return).join(' ')}`
}
export function purgeMediaLines(r: RecordingPurgeRecording) {
  const lines: string[] = []
  if (r.state === 'purged')
    lines.push('Media: permanently removed. Recording details and history are kept.')
  else if (r.state === 'hidden') {
    lines.push('Media: hidden.')
    if (r.eligibleAt !== null && r.reasons.includes('dwell'))
      lines.push(`Permanent removal can be reviewed after ${local(r.eligibleAt)}.`)
  }
  if (r.kept) lines.push('A permanent keep protects this recording; it cannot be removed.')
  if (r.state === 'hidden' && !r.canPurge)
    for (const reason of new Set(r.reasons))
      if (reason !== 'dwell' && reason !== 'policy-off')
        lines.push(`Cannot remove now: ${recordingPurgeReasonText[reason]}`)
  if (r.purge) lines.push(...operationLines(r.purge))
  const offer = r.return
  if (offer?.latest && (r.state !== 'available' || offer.latest.state !== 'returned'))
    lines.push(...returnLines(offer.latest))
  if (r.state === 'purged' && offer?.canReview)
    lines.push('None of this media was removed. It can be returned to its earlier hidden state.')
  else if (r.state === 'purged' && offer && r.purge && r.purge.counts.removed === 0)
    for (const reason of new Set(offer.reasons))
      if (reason !== 'not-purged')
        lines.push(`Cannot return now: ${recordingPurgeReturnReasonText[reason]}`)
  return lines
}
export function purgeReceiptText(receipt: RecordingPurgeReceipt) {
  if (!receipt.operation)
    return receipt.replayed
      ? 'This reconciliation was already recorded; nothing was applied again.'
      : `Reconciliation recorded${receipt.reconciled ? ` for ${plural(receipt.reconciled, 'earlier removal')}` : ''}. Nothing was deleted, moved or restored.`
  const base = receipt.replayed
    ? 'This confirmation was already applied; nothing was applied again.'
    : 'Permanent removal confirmed.'
  return `${base} ${operationLines(receipt.operation).join(' ')}`
}
export function purgePolicyReceiptText(receipt: RecordingPurgePolicyReceipt) {
  const base = receipt.replayed
    ? 'This settings change was already applied; nothing was applied again.'
    : receipt.action === 'enable'
      ? 'Permanent removal is on.'
      : 'Permanent removal is off. Hidden recordings stay hidden.'
  return receipt.superseded ? `${base} A newer settings decision has since replaced it.` : base
}
export const UNKNOWN_PURGE_TEXT =
  'Lantern did not confirm whether this was applied. Confirming this same review again is safe: it is applied at most once and returns what actually happened. You can also reload the current status.'

type Open =
  | { kind: 'policy'; review: RecordingPurgePolicyReview }
  | { kind: 'purge' | 'continue' | 'reconcile'; review: RecordingPurgeReview }
  | { kind: 'return'; review: RecordingPurgeReturnReview }
/** `refused`: a definite refusal of this exact review, kept visible with no confirmation. */
type Pending = { open: Open; unknown: boolean; refused?: string }
/** Unknown outcomes for this tab, keyed by profile visit and recording. Bounded; never persisted. */
const unresolved = new Map<string, Pending>()
const remember = (key: string, value: Pending | null) => {
  unresolved.delete(key)
  if (value) {
    unresolved.set(key, value)
    if (unresolved.size > 32) unresolved.delete(unresolved.keys().next().value!)
  }
}
/** Test hook: forget remembered unknown outcomes. */
export const resetRecordingPurgeMemory = () => unresolved.clear()
type Control = 'policy' | 'purge' | 'continue' | 'reconcile' | 'return' | 'reload' | 'confirm'

export function RecordingPurgeSection({ id }: { id: string }) {
  const admin = useNativeAdmin()
  if (!admin) return null
  return (
    <div className="page-content">
      <RecordingPurgeControl id={id} />
    </div>
  )
}

function RecordingPurgeControl({ id }: { id: string }) {
  const app = useApp(),
    client = useQueryClient(),
    heading = useId()
  // The profile of this visit, captured once. Requests never follow a later profile.
  const [visit] = useState(() => app.profile?.id ?? null)
  const profileNow = app.profile?.id ?? null
  const current = useRef(profileNow)
  const memory = `${visit}:${id}`
  const status = useQuery({
    queryKey: ['recording-purge-status', visit],
    queryFn: async () => readPurgeStatus(await api<unknown>(`${PATH}/status`, {}, visit!)),
    enabled: !!visit,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const recording = useQuery({
    queryKey: ['recording-purge', visit, id],
    queryFn: async () =>
      readPurgeRecording(await api<unknown>(`${PATH}/recordings/${id}`, {}, visit!), id),
    enabled: !!visit,
    retry: false,
    refetchOnWindowFocus: false,
    // Follow a running removal or return; polling never touches an open review or unknown outcome.
    refetchInterval: (q) =>
      q.state.data?.purge?.state === 'running' || q.state.data?.return?.latest?.state === 'running'
        ? 2000
        : false,
  })
  const [pending, setPendingState] = useState<Pending | null>(() => unresolved.get(memory) ?? null)
  const [busy, setBusy] = useState<Control | null>(null)
  const [acknowledged, setAcknowledged] = useState(() => !!unresolved.get(memory)?.unknown)
  const [dwell, setDwell] = useState(String(RECORDING_PURGE_LIMITS.dwellDays.default))
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const inFlight = useRef(false),
    mounted = useRef(true)
  useEffect(() => {
    current.current = profileNow
  }, [profileNow])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  if (!visit || profileNow !== visit) return null

  const live = () => mounted.current && current.current === visit
  const setPending = (value: Pending | null) => {
    remember(memory, value?.unknown ? value : null)
    setPendingState(value)
  }
  const guard = async (control: Control, work: () => Promise<void>) => {
    if (inFlight.current || !live()) return
    inFlight.current = true
    setBusy(control)
    setError('')
    setNotice('')
    try {
      await work()
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(null)
    }
  }
  const reread = () => {
    void status.refetch().catch(() => {})
    void recording.refetch().catch(() => {})
  }
  const refreshDetails = () =>
    void client.invalidateQueries({
      predicate: (q) =>
        ['recording', 'recordings', 'recording-lifecycle', 'recording-lifecycle-status'].includes(
          String(q.queryKey[0]),
        ) && q.queryKey[1] === visit,
    })
  const send = (path: string, body: unknown) =>
    api<unknown>(`${PATH}/${path}`, { method: 'POST', body: JSON.stringify(body) }, visit)
  const prepare = (control: Exclude<Control, 'reload' | 'confirm'>, work: () => Promise<Open>) =>
    guard(control, async () => {
      try {
        const open = await work()
        if (!live()) return
        setAcknowledged(false)
        setPending({ open, unknown: false })
      } catch (e) {
        if (!live()) return
        setError(
          uncertain(e)
            ? 'Lantern could not prepare the review. Nothing was changed; try again.'
            : (e as Error).message,
        )
        if (e instanceof ApiError && e.status === 409) reread()
      }
    })
  const reviewPolicy = (s: RecordingPurgeStatus) =>
    prepare('policy', async () => {
      const enable = s.policy.state !== 'active'
      const days = Number(dwell)
      if (
        enable &&
        (!Number.isInteger(days) ||
          days < RECORDING_PURGE_LIMITS.dwellDays.minimum ||
          days > RECORDING_PURGE_LIMITS.dwellDays.maximum)
      )
        throw new ApiError('Choose a minimum hidden time of 1 to 365 whole days.', 400)
      return {
        kind: 'policy',
        review: readPolicyReview(
          await send(
            'policy-previews',
            enable
              ? { action: 'enable', expectedRevision: s.policy.revision, dwellDays: days }
              : { action: 'disable', expectedRevision: s.policy.revision },
          ),
        ),
      }
    })
  const reviewPurge = (r: RecordingPurgeRecording) =>
    prepare('purge', async () => ({
      kind: 'purge',
      review: readReview(
        await send('purge-previews', {
          items: [{ id, revision: r.revision, operationId: r.operationId }],
        }),
        'purge',
      ),
    }))
  const reviewContinue = (o: RecordingPurgeOperation) =>
    prepare('continue', async () => ({
      kind: 'continue',
      review: readReview(await send('continue-previews', { operationId: o.id }), 'continue'),
    }))
  const reviewReturn = (o: RecordingPurgeOperation) =>
    prepare('return', async () => ({
      kind: 'return',
      review: readReturnReview(await send('return-previews', { operationId: o.id })),
    }))
  const reviewReconcile = () =>
    prepare('reconcile', async () => ({
      kind: 'reconcile',
      review: readReview(await send('reconcile-previews', {}), 'reconcile'),
    }))
  const confirm = (open: Open, retry: boolean) =>
    guard('confirm', async () => {
      try {
        const answer = await send(`${open.kind}-previews/${open.review.id}/confirm`, {
          digest: open.review.digest,
          acknowledge: true,
        })
        const text =
          open.kind === 'policy'
            ? purgePolicyReceiptText(readPolicyReceipt(answer))
            : open.kind === 'return'
              ? returnReceiptText(readReturnReceipt(answer))
              : purgeReceiptText(readReceipt(answer))
        if (!live()) return
        setPending(null)
        setAcknowledged(false)
        setNotice(text)
        reread()
        refreshDetails()
      } catch (e) {
        if (uncertain(e)) {
          remember(memory, { open, unknown: true })
          if (!live()) return
          setPending({ open, unknown: true })
          setError(retry ? 'Lantern still did not confirm this.' : '')
        } else if (!live()) return
        else if (retry)
          setError(
            `That retry was refused: ${(e as Error).message} Lantern still has not confirmed whether the earlier attempt was applied. Reload the current status.`,
          )
        else if (open.kind === 'return') {
          // Keep this exact review visible with its refusal; it can no longer be confirmed.
          setPending({ open, unknown: false, refused: (e as Error).message })
          setAcknowledged(false)
          reread()
        } else {
          setPending(null)
          setAcknowledged(false)
          setError((e as Error).message)
          reread()
        }
      }
    })
  const reload = () =>
    guard('reload', async () => {
      const [s, r] = await Promise.all([status.refetch(), recording.refetch()])
      if (!live()) return
      if (s.isError || r.isError || !s.data || !r.data) {
        setError(
          pending?.unknown
            ? 'Lantern could not reload the status. Whether the earlier change was applied is still unconfirmed.'
            : 'Lantern could not read the permanent removal status. Try again.',
        )
        return
      }
      if (pending?.unknown)
        setNotice('Current status reloaded. Check whether it shows the change you sent.')
      setPending(null)
      setAcknowledged(false)
    })
  const close = () => {
    if (busy || pending?.unknown) return
    setPending(null)
    setAcknowledged(false)
  }
  const lock = (control: Control) => ({
    disabled: busy !== null && busy !== control,
    'aria-disabled': busy !== null ? true : undefined,
  })
  const s = status.isError ? undefined : status.data
  const r = recording.isError ? undefined : recording.data
  const unknown = !!pending?.unknown
  // Nothing to manage for media that was never hidden, unless the archive needs reconciliation.
  if (s && r && r.state === 'available' && !s.reconcile.required && !pending) return null

  return (
    <section className="settings-section" aria-labelledby={heading}>
      <h2 id={heading}>
        <Trash2 size={16} aria-hidden="true" /> Permanent removal
      </h2>
      <p className="field-hint">
        Permanent removal deletes only media no other recording uses. It is reviewed every time and
        cannot be undone.
      </p>
      <div className="settings-card">
        <div className="setting-row" role="group" aria-label="Permanent removal status">
          <div>
            {status.isPending || recording.isPending ? (
              <p role="status">Checking permanent removal status…</p>
            ) : !s || !r ? (
              <p role="alert">
                Lantern could not read the permanent removal status.{' '}
                {(status.error ?? recording.error)?.message}
              </p>
            ) : (
              <ul aria-label="Current permanent removal status">
                {[...purgePolicyLines(s), ...purgeMediaLines(r)].map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            )}
            {unknown ? (
              <p role="status">The outcome of your last confirmation is unconfirmed.</p>
            ) : null}
            {notice ? <p role="status">{notice}</p> : null}
            {error && !pending ? (
              <p className="form-error" role="alert">
                {error}
              </p>
            ) : null}
            {s && r && !unknown ? (
              <div className="inbox-actions">
                {s.reconcile.required ? (
                  <button
                    type="button"
                    className="button secondary compact"
                    {...lock('reconcile')}
                    onClick={() => void reviewReconcile()}
                  >
                    {busy === 'reconcile' ? 'Preparing review…' : 'Review archive reconciliation'}
                  </button>
                ) : null}
                {r.canPurge ? (
                  <button
                    type="button"
                    className="button secondary compact"
                    {...lock('purge')}
                    onClick={() => void reviewPurge(r)}
                  >
                    {busy === 'purge' ? 'Preparing review…' : 'Review permanent removal'}
                  </button>
                ) : null}
                {r.state === 'purged' && r.purge && r.return?.canReview ? (
                  <button
                    type="button"
                    className="button secondary compact"
                    {...lock('return')}
                    onClick={() => void reviewReturn(r.purge!)}
                  >
                    {busy === 'return' ? 'Preparing review…' : 'Review returning kept media'}
                  </button>
                ) : null}
                {r.purge?.canContinue && s.policy.state === 'active' ? (
                  <button
                    type="button"
                    className="button secondary compact"
                    {...lock('continue')}
                    onClick={() => void reviewContinue(r.purge!)}
                  >
                    {busy === 'continue' ? 'Preparing review…' : 'Review removing what remains'}
                  </button>
                ) : null}
                {s.policy.state !== 'active' && s.lifecycleActive ? (
                  <label>
                    Minimum hidden time (days)
                    <input
                      type="number"
                      inputMode="numeric"
                      min={RECORDING_PURGE_LIMITS.dwellDays.minimum}
                      max={RECORDING_PURGE_LIMITS.dwellDays.maximum}
                      step={1}
                      value={dwell}
                      disabled={busy !== null}
                      onChange={(e) => setDwell(e.target.value)}
                    />
                  </label>
                ) : null}
                {s.policy.state === 'active' || s.lifecycleActive ? (
                  <button
                    type="button"
                    className="button secondary compact"
                    {...lock('policy')}
                    onClick={() => void reviewPolicy(s)}
                  >
                    {busy === 'policy'
                      ? 'Preparing review…'
                      : s.policy.state === 'active'
                        ? 'Review turning off permanent removal'
                        : 'Review turning on permanent removal'}
                  </button>
                ) : null}
              </div>
            ) : null}
            <div className="inbox-actions">
              <button
                type="button"
                className="button secondary compact"
                {...lock('reload')}
                onClick={() => void reload()}
              >
                {busy === 'reload' ? 'Reloading…' : 'Reload status'}
              </button>
            </div>
          </div>
        </div>
      </div>
      {pending ? (
        <PurgeReview
          open={pending.open}
          unknown={unknown}
          acknowledged={acknowledged}
          refused={pending.refused ?? null}
          busy={busy}
          error={error}
          onAcknowledge={setAcknowledged}
          onConfirm={() => void confirm(pending.open, unknown)}
          onReload={() => void reload()}
          onClose={close}
        />
      ) : null}
    </section>
  )
}

const SAFE = {
  policy: 'Keep current setting',
  purge: 'Keep hidden media',
  continue: 'Keep remaining media',
  reconcile: 'Cancel',
  return: 'Keep media private',
}
const TITLE = {
  purge: 'Review permanent removal',
  continue: 'Review removing what remains',
  reconcile: 'Review archive reconciliation',
  return: 'Review returning kept media',
}
const ACK = {
  policy: 'I understand what this setting changes on this server.',
  purge: 'I understand that this permanently deletes this media and cannot be undone.',
  continue: 'I understand that this permanently deletes the remaining media and cannot be undone.',
  reconcile: 'I understand that this records what happened and brings no deleted media back.',
  return:
    'I understand that the recordings stay hidden until I recover them separately, and that nothing is removed.',
}
const LABEL = {
  purge: 'Permanently remove media',
  continue: 'Remove what remains',
  reconcile: 'Record reconciliation',
  return: 'Return kept media',
}
function ReturnScope({ review }: { review: RecordingPurgeReturnReview }) {
  const c = review.counts
  return (
    <>
      <ul aria-label="Recordings in this review">
        {review.items.map((item) => (
          <li key={item.recordingId}>{item.title}</li>
        ))}
      </ul>
      <ul aria-label="What this return does">
        <li>{plural(c.move, 'media item')} will be moved back unchanged.</li>
        {c.matching ? (
          <li>
            {plural(c.matching, 'media item')} will have an identical published copy after this
            return. Nothing is overwritten and the extra copies stay in private storage.
          </li>
        ) : null}
        {c.inPlace ? <li>{plural(c.inPlace, 'media item')} are already in place.</li> : null}
        <li>All {plural(c.required, 'media item')} these recordings need were checked.</li>
      </ul>
    </>
  )
}
function PurgeReview({
  open,
  unknown,
  acknowledged,
  refused,
  busy,
  error,
  onAcknowledge,
  onConfirm,
  onReload,
  onClose,
}: {
  open: Open
  unknown: boolean
  acknowledged: boolean
  refused: string | null
  busy: Control | null
  error: string
  onAcknowledge: (value: boolean) => void
  onConfirm: () => void
  onReload: () => void
  onClose: () => void
}) {
  const safe = useRef<HTMLButtonElement>(null),
    retry = useRef<HTMLButtonElement>(null)
  const dismissible = busy === null && !unknown
  const title =
    open.kind === 'policy'
      ? `Review turning ${open.review.action === 'enable' ? 'on' : 'off'} permanent removal`
      : TITLE[open.kind]
  const label =
    open.kind === 'policy'
      ? open.review.action === 'enable'
        ? 'Turn on'
        : 'Turn off'
      : LABEL[open.kind]
  return (
    <Modal
      title={title}
      onClose={dismissible ? onClose : () => {}}
      dismissible={dismissible}
      initialFocusRef={unknown ? retry : safe}
    >
      <p>{open.review.explanation}</p>
      {open.kind === 'policy' && open.review.action === 'enable' ? (
        <p>Minimum hidden time: {plural(open.review.dwellDays, 'day')}.</p>
      ) : null}
      {open.kind === 'purge' ? (
        <ul aria-label="Recordings in this review">
          {open.review.items.map((item) => (
            <li key={item.recordingId}>{item.title}</li>
          ))}
        </ul>
      ) : null}
      {open.kind === 'purge' || open.kind === 'continue' ? (
        <p>
          Up to {plural(open.review.counts.removable, 'media item')} (
          {size(open.review.counts.bytes)}) can be deleted.
          {open.review.counts.shared
            ? ` ${plural(open.review.counts.shared, 'media item')} shared with other recordings stay.`
            : ''}{' '}
          Freed space is not promised.
        </p>
      ) : null}
      {open.kind === 'return' ? <ReturnScope review={open.review} /> : null}
      {open.kind === 'reconcile' ? (
        <ul aria-label="Reconciliation findings">
          {open.review.findings.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : null}
      <p className="field-hint">This review expires at {local(open.review.expiresAt)}.</p>
      <label className="toggle-row">
        <input
          type="checkbox"
          checked={acknowledged}
          disabled={busy !== null || unknown || !!refused}
          onChange={(e) => onAcknowledge(e.target.checked)}
        />
        {ACK[open.kind]}
      </label>
      {unknown ? (
        <div role="alert">
          <p>{UNKNOWN_PURGE_TEXT}</p>
          <button
            type="button"
            className="button secondary compact"
            disabled={busy !== null && busy !== 'reload'}
            aria-disabled={busy !== null ? true : undefined}
            onClick={onReload}
          >
            Reload status
          </button>
        </div>
      ) : null}
      {refused ? (
        <p className="form-error" role="alert">
          {refused} This review can no longer be confirmed; review the current state again.
        </p>
      ) : error ? (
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
            {SAFE[open.kind]}
          </button>
        )}
        <button
          ref={retry}
          type="button"
          className={
            open.kind === 'purge' || open.kind === 'continue'
              ? 'button secondary compact danger-button'
              : 'button secondary compact'
          }
          disabled={!!refused || !acknowledged || (busy !== null && busy !== 'confirm')}
          aria-disabled={busy !== null || refused ? true : undefined}
          onClick={() => {
            if (!busy && acknowledged && !refused) onConfirm()
          }}
        >
          {busy === 'confirm' ? 'Confirming…' : unknown ? 'Confirm this same review again' : label}
        </button>
      </div>
    </Modal>
  )
}
