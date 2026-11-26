/**
 * Reviewed permanent removal of staged recording orphan media for unrestricted
 * native server administrators (docs/recording-orphan-purge.md). Web only;
 * mounted in Automation beside (not inside) the polled job list and the orphan
 * staging section, so polling never drops an open review or an unknown result.
 *
 * Every request carries the profile captured when the section mounted; late
 * answers after unmount or a profile change only settle their own remembered
 * entry. A confirmation is remembered BEFORE it is sent, in a per-profile tab
 * registry observable by every later visit: while pending it locks conflicting
 * controls; a lost or unreadable answer is an unknown outcome that only the
 * same confirmation (an exact receipt) can settle. Status, list and candidate
 * reloads never settle it, and nothing is resent automatically. The safe choice
 * is first and focused; removal requires an explicit irreversible acknowledgement
 * and no media is ever preselected. Paths, devices, owners and journals never
 * appear here; asset ids do.
 */
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Trash2 } from 'lucide-react'
import { ApiError, api, useApp } from '../lib/client'
import {
  RECORDING_ORPHAN_PURGE_LIMITS as LIMITS,
  RECORDING_ORPHAN_PURGE_PATH as PATH,
  recordingOrphanPurgeItemReasonText,
  recordingOrphanPurgeReasonText,
  recordingOrphanPurgeReconcileText,
  recordingOrphanPurgeStateText,
  type RecordingOrphanPurgeCandidates,
  type RecordingOrphanPurgeOperation,
  type RecordingOrphanPurgeOperations,
  type RecordingOrphanPurgePolicyReceipt,
  type RecordingOrphanPurgePolicyReview,
  type RecordingOrphanPurgeReceipt,
  type RecordingOrphanPurgeReview,
  type RecordingOrphanPurgeStatus,
} from '../lib/recording-orphan-purge'
import { useNativeAdmin } from './media-keep'
import { Modal } from './ui'

const HEX32 = /^[a-f0-9]{32}$/,
  HEX64 = /^[a-f0-9]{64}$/
const POLICY = ['off', 'active', 'paused']
const STATES = ['running', 'complete', 'partial', 'not-removed', 'unknown', 'interrupted']
const OUTCOMES = ['pending', 'removed', 'retained', 'unknown']
const COUNTS = ['items', 'removed', 'retained', 'unknown', 'removedBytes', 'keptBytes'] as const
/** No answer, a server failure or an unreadable answer: the write may or may not have applied. */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const local = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const size = (bytes: number) =>
  bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const short = (hash: string) => `${hash.slice(0, 12)}…`

class Unreadable extends Error {
  constructor() {
    super('Lantern returned an answer this page could not read.')
  }
}
const check = (ok: boolean) => {
  if (!ok) throw new Unreadable()
}
const safeInt = (n: unknown) => Number.isSafeInteger(n)
function readStatus(value: unknown): RecordingOrphanPurgeStatus {
  const s = value as RecordingOrphanPurgeStatus
  check(
    !!s &&
      !!s.policy &&
      POLICY.includes(s.policy.state) &&
      safeInt(s.policy.revision) &&
      safeInt(s.policy.windowDays) &&
      typeof s.stagingActive === 'boolean' &&
      typeof s.lifecycleActive === 'boolean' &&
      typeof s.configured === 'boolean' &&
      Array.isArray(s.reasons) &&
      s.reasons.every((r) => r in recordingOrphanPurgeReasonText) &&
      !!s.reconcile &&
      typeof s.reconcile.required === 'boolean' &&
      Array.isArray(s.reconcile.reasons) &&
      s.reconcile.reasons.every((r) => r in recordingOrphanPurgeReconcileText),
  )
  return s
}
function readOperation(value: unknown): RecordingOrphanPurgeOperation {
  const o = value as RecordingOrphanPurgeOperation
  check(
    !!o &&
      HEX32.test(o.id) &&
      HEX32.test(o.stageOperationId) &&
      STATES.includes(o.state) &&
      typeof o.active === 'boolean' &&
      typeof o.adopted === 'boolean' &&
      typeof o.canRecover === 'boolean' &&
      safeInt(o.createdAt) &&
      Array.isArray(o.items) &&
      o.items.every(
        (i) =>
          HEX64.test(i.hash) &&
          OUTCOMES.includes(i.outcome) &&
          safeInt(i.bytes) &&
          typeof i.recoverable === 'boolean',
      ) &&
      !!o.counts &&
      COUNTS.every((k) => safeInt(o.counts[k])),
  )
  return o
}
function readOperations(value: unknown): RecordingOrphanPurgeOperations {
  const page = value as RecordingOrphanPurgeOperations
  check(!!page && Array.isArray(page.operations) && typeof page.more === 'boolean')
  page.operations.forEach(readOperation)
  return page
}
function readCandidates(value: unknown): RecordingOrphanPurgeCandidates {
  const c = value as RecordingOrphanPurgeCandidates
  check(
    !!c &&
      typeof c.more === 'boolean' &&
      Array.isArray(c.stagings) &&
      c.stagings.every(
        (s) =>
          HEX32.test(s.operationId) &&
          safeInt(s.createdAt) &&
          Array.isArray(s.items) &&
          s.items.length <= LIMITS.assets &&
          s.items.every(
            (i) =>
              HEX64.test(i.hash) &&
              safeInt(i.bytes) &&
              safeInt(i.stagedAt) &&
              (i.eligibleAt === null || safeInt(i.eligibleAt)),
          ),
      ),
  )
  return c
}
function readReview(
  value: unknown,
  action: RecordingOrphanPurgeReview['action'],
): RecordingOrphanPurgeReview {
  const r = value as RecordingOrphanPurgeReview
  check(
    !!r &&
      r.action === action &&
      HEX32.test(r.id) &&
      HEX64.test(r.digest) &&
      safeInt(r.expiresAt) &&
      safeInt(r.totalBytes) &&
      Array.isArray(r.items) &&
      r.items.every(
        (i) => HEX64.test(i.hash) && safeInt(i.bytes) && typeof i.publishedCopy === 'boolean',
      ) &&
      Array.isArray(r.skipped) &&
      r.skipped.every(
        (i) => HEX64.test(i.hash) && i.reason in recordingOrphanPurgeItemReasonText,
      ) &&
      Array.isArray(r.findings) &&
      r.findings.every((l) => typeof l === 'string') &&
      typeof r.more === 'boolean' &&
      (action !== 'purge' || (HEX32.test(r.operationId ?? '') && r.items.length > 0)),
  )
  return r
}
function readPolicyReview(value: unknown): RecordingOrphanPurgePolicyReview {
  const r = value as RecordingOrphanPurgePolicyReview
  check(
    !!r &&
      HEX32.test(r.id) &&
      HEX64.test(r.digest) &&
      ['enable', 'disable'].includes(r.action) &&
      safeInt(r.windowDays) &&
      safeInt(r.revision) &&
      r.revision >= 0 &&
      safeInt(r.expiresAt),
  )
  return r
}
function readReceipt(
  value: unknown,
  review: RecordingOrphanPurgeReview,
): RecordingOrphanPurgeReceipt {
  const r = value as RecordingOrphanPurgeReceipt
  check(!!r && typeof r.replayed === 'boolean')
  if (review.action === 'reconcile') {
    check(r.operation === null && safeInt(r.reconciled) && r.reconciled! >= 0)
  } else {
    check(r.operation !== null && r.operation !== undefined && r.reconciled === null)
    const operation = readOperation(r.operation)
    check(
      operation.stageOperationId === review.operationId &&
        operation.items.length === review.items.length &&
        new Set(operation.items.map((item) => item.hash)).size === operation.items.length &&
        operation.items.every((item) =>
          review.items.some(
            (expected) => expected.hash === item.hash && expected.bytes === item.bytes,
          ),
        ),
    )
    // Pending and unknown entries are both charged as unknown until settled.
    const removed = operation.items.filter((item) => item.outcome === 'removed')
    const retained = operation.items.filter((item) => item.outcome === 'retained')
    const counts = operation.counts
    check(
      counts.items === operation.items.length &&
        counts.removed === removed.length &&
        counts.retained === retained.length &&
        counts.unknown === counts.items - removed.length - retained.length &&
        counts.removedBytes === removed.reduce((sum, item) => sum + item.bytes, 0) &&
        counts.keptBytes ===
          operation.items.reduce((sum, item) => sum + item.bytes, 0) - counts.removedBytes,
    )
  }
  return r
}
function readPolicyReceipt(
  value: unknown,
  review: RecordingOrphanPurgePolicyReview,
): RecordingOrphanPurgePolicyReceipt {
  const r = value as RecordingOrphanPurgePolicyReceipt
  check(
    !!r &&
      r.action === review.action &&
      typeof r.replayed === 'boolean' &&
      typeof r.superseded === 'boolean' &&
      safeInt(r.appliedRevision) &&
      r.appliedRevision === review.revision + 1 &&
      !!r.policy &&
      POLICY.includes(r.policy.state) &&
      safeInt(r.policy.revision) &&
      r.policy.revision >= r.appliedRevision &&
      r.superseded === (r.policy.revision !== r.appliedRevision) &&
      safeInt(r.policy.windowDays) &&
      r.policy.windowDays >= LIMITS.windowDays.minimum &&
      r.policy.windowDays <= LIMITS.windowDays.maximum &&
      (r.superseded ||
        (r.policy.windowDays === review.windowDays &&
          r.policy.state === (review.action === 'enable' ? 'active' : 'off'))),
  )
  return r
}

export function purgeStatusLines(s: RecordingOrphanPurgeStatus) {
  const p = s.policy
  const lines = [
    p.state === 'active'
      ? `Permanent removal is on. Recovery window: ${plural(p.windowDays, 'day')} after staging.`
      : p.state === 'paused'
        ? recordingOrphanPurgeReasonText['policy-paused']
        : 'Permanent removal of staged orphan media is off.',
  ]
  for (const reason of s.reasons)
    if (reason !== 'policy-off' && reason !== 'policy-paused')
      lines.push(recordingOrphanPurgeReasonText[reason])
  if (s.reconcile.required)
    for (const reason of s.reconcile.reasons) lines.push(recordingOrphanPurgeReconcileText[reason])
  return lines
}
export function purgeOperationLines(o: RecordingOrphanPurgeOperation) {
  const c = o.counts
  const lines = [recordingOrphanPurgeStateText[o.state]]
  if (o.adopted) lines.push('Recorded from the archive during reconciliation.')
  if (o.active) lines.push('In progress on this server.')
  if (c.removed)
    lines.push(`${plural(c.removed, 'file')} permanently removed (${size(c.removedBytes)}).`)
  if (c.retained) lines.push(`${plural(c.retained, 'file')} kept in private storage.`)
  if (c.unknown)
    lines.push(
      `${plural(c.unknown, 'file')} could not be confirmed and stay preserved; they are never retried.`,
    )
  if (c.keptBytes) lines.push(`${size(c.keptBytes)} still charged in private storage.`)
  if (o.canRecover)
    lines.push(
      'Kept files can be returned through their staging in Recording orphans (Review returning these files).',
    )
  else if (o.state === 'interrupted')
    lines.push('Review removal reconciliation to record what happened.')
  return lines
}
export function purgeReceiptText(r: RecordingOrphanPurgeReceipt) {
  if (!r.operation)
    return r.replayed
      ? 'This reconciliation was already recorded; nothing was applied again.'
      : `Reconciliation recorded${r.reconciled ? ` for ${plural(r.reconciled, 'earlier operation')}` : ''}. Nothing was deleted, moved or retried.`
  const base = r.replayed
    ? 'This confirmation was already applied; nothing was applied again.'
    : 'Removal confirmed.'
  return `${base} ${purgeOperationLines(r.operation).join(' ')}`
}
function policyReceiptText(r: RecordingOrphanPurgePolicyReceipt) {
  const base = r.replayed
    ? 'This settings change was already applied; nothing was applied again.'
    : r.action === 'enable'
      ? 'Permanent removal is on.'
      : 'Permanent removal is off. Private files stay and can still be returned.'
  return r.superseded ? `${base} A newer settings decision has since replaced it.` : base
}
export const UNKNOWN_PURGE_TEXT =
  'Lantern did not confirm whether this was applied. Confirming this same review again is safe: it is applied at most once and returns what actually happened. Reloading the current status does not resolve this confirmation.'

type Open =
  | { kind: 'policy'; review: RecordingOrphanPurgePolicyReview }
  | { kind: 'purge' | 'reconcile'; review: RecordingOrphanPurgeReview }
type Pending = { open: Open; unknown: boolean; inFlight?: boolean }
/** Exact confirmations for this tab, per profile, retained before the first write. */
const unresolved = new Map<string, Pending>()
const subscribers = new Set<() => void>()
const subscribe = (listener: () => void) => {
  subscribers.add(listener)
  return () => subscribers.delete(listener)
}
const remember = (key: string, value: Pending | null) => {
  // Refuse a new write before sending it rather than evict an unresolved one.
  if (value && !unresolved.has(key) && unresolved.size >= 16) return false
  if (value) unresolved.set(key, value)
  else unresolved.delete(key)
  subscribers.forEach((listener) => listener())
  return true
}
/** Test hook: forget remembered confirmations. */
export const resetRecordingOrphanPurgeMemory = () => {
  unresolved.clear()
  subscribers.forEach((listener) => listener())
}
type Control = 'policy' | 'purge' | 'reconcile' | 'reload' | 'confirm'

export function RecordingOrphanPurgeSection() {
  const admin = useNativeAdmin(),
    app = useApp()
  // No controls and no requests for anyone else (limited, demo, viewers).
  if (!admin || app.profile?.ageLimit !== null) return null
  return <RecordingOrphanPurgeControl />
}

function RecordingOrphanPurgeControl() {
  const app = useApp(),
    heading = useId(),
    windowField = useId()
  // The profile of this visit, captured once. Requests never follow a later profile.
  const [visit] = useState(() => app.profile?.id ?? null)
  const profileNow = app.profile?.id ?? null
  const current = useRef(profileNow)
  const memory = `orphan-purge:${visit}`
  const status = useQuery({
    queryKey: ['recording-orphan-purge-status', visit],
    queryFn: async () => readStatus(await api<unknown>(`${PATH}/status`, {}, visit!)),
    enabled: !!visit,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const operations = useQuery({
    queryKey: ['recording-orphan-purge-operations', visit],
    queryFn: async () => readOperations(await api<unknown>(`${PATH}/operations`, {}, visit!)),
    enabled: !!visit,
    retry: false,
    refetchOnWindowFocus: false,
    // Follow running work; polling never touches an open review or unknown outcome.
    refetchInterval: (q) =>
      q.state.data?.operations.some((o) => o.state === 'running') ? 2000 : false,
  })
  const candidates = useQuery({
    queryKey: ['recording-orphan-purge-candidates', visit],
    queryFn: async () => readCandidates(await api<unknown>(`${PATH}/candidates`, {}, visit!)),
    enabled: !!visit,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const remembered = useSyncExternalStore(
    subscribe,
    () => unresolved.get(memory) ?? null,
    () => null,
  )
  const [draft, setDraft] = useState<Pending | null>(null)
  const pending = remembered ?? draft
  const [localBusy, setBusy] = useState<Control | null>(null)
  const busy = remembered?.inFlight ? 'confirm' : localBusy
  const [acknowledged, setAcknowledged] = useState(false)
  // Nothing is preselected: an explicit choice per staging.
  const [selected, setSelected] = useState<{ stage: string; hashes: string[] } | null>(null)
  const [windowDays, setWindowDays] = useState(String(LIMITS.windowDays.default))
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
  const previousRemembered = useRef(remembered)
  useEffect(() => {
    const previous = previousRemembered.current
    previousRemembered.current = remembered
    if (previous && !remembered && visit && profileNow === visit) {
      void status.refetch().catch(() => {})
      void operations.refetch().catch(() => {})
      void candidates.refetch().catch(() => {})
    }
  }, [remembered, visit, profileNow, status.refetch, operations.refetch, candidates.refetch])
  if (!visit || profileNow !== visit) return null

  const live = () => mounted.current && current.current === visit
  const guard = async (control: Control, work: () => Promise<void>) => {
    const shared = unresolved.get(memory)
    if (
      inFlight.current ||
      shared?.inFlight ||
      (shared?.unknown && control !== 'confirm' && control !== 'reload') ||
      !live()
    )
      return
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
    void operations.refetch().catch(() => {})
    void candidates.refetch().catch(() => {})
  }
  const send = (path: string, body: unknown) =>
    api<unknown>(`${PATH}/${path}`, { method: 'POST', body: JSON.stringify(body) }, visit)
  const prepare = (control: 'policy' | 'purge' | 'reconcile', work: () => Promise<Open>) =>
    guard(control, async () => {
      try {
        const open = await work()
        if (!live()) return
        setAcknowledged(false)
        setDraft({ open, unknown: false })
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
  const reviewPolicy = (s: RecordingOrphanPurgeStatus) =>
    prepare('policy', async () => {
      const enable = s.policy.state !== 'active'
      const days = Number(windowDays)
      if (
        enable &&
        (!Number.isInteger(days) ||
          days < LIMITS.windowDays.minimum ||
          days > LIMITS.windowDays.maximum)
      )
        throw new ApiError('Choose a recovery window of 1 to 365 whole days.', 400)
      return {
        kind: 'policy',
        review: readPolicyReview(
          await send('policy-previews', {
            action: enable ? 'enable' : 'disable',
            expectedRevision: s.policy.revision,
            ...(enable ? { windowDays: days } : {}),
          }),
        ),
      }
    })
  const reviewPurge = () =>
    prepare('purge', async () => {
      if (!selected || !selected.hashes.length)
        throw new ApiError('Choose 1 to 8 private files of one staging first.', 400)
      return {
        kind: 'purge',
        review: readReview(
          await send('purge-previews', { operationId: selected.stage, hashes: selected.hashes }),
          'purge',
        ),
      }
    })
  const reviewReconcile = () =>
    prepare('reconcile', async () => ({
      kind: 'reconcile',
      review: readReview(await send('reconcile-previews', {}), 'reconcile'),
    }))
  const confirm = (open: Open, retry: boolean) =>
    guard('confirm', async () => {
      const attempt: Pending = { open, unknown: retry, inFlight: true }
      // Remembered before sending: visible to every later visit of this profile.
      if (!remember(memory, attempt)) {
        setError('Resolve an earlier removal confirmation in this tab before sending another.')
        return
      }
      setDraft(null)
      try {
        const answer = await send(`${open.kind}-previews/${open.review.id}/confirm`, {
          digest: open.review.digest,
          acknowledge: true,
        })
        const text =
          open.kind === 'policy'
            ? policyReceiptText(readPolicyReceipt(answer, open.review))
            : purgeReceiptText(readReceipt(answer, open.review))
        // Only this exact remembered attempt is settled by its own receipt.
        if (unresolved.get(memory) !== attempt) return
        remember(memory, null)
        if (!live()) return
        setAcknowledged(false)
        setNotice(text)
        if (open.kind === 'purge') setSelected(null)
        reread()
      } catch (e) {
        if (unresolved.get(memory) !== attempt) return
        if (uncertain(e) || retry) {
          // Every visit learns the outcome is unknown before this one decides anything.
          remember(memory, { open, unknown: true })
          if (!live()) return
          setError(
            uncertain(e)
              ? retry
                ? 'Lantern still did not confirm this.'
                : ''
              : `That retry was refused: ${(e as Error).message} The earlier outcome remains unconfirmed.`,
          )
        } else {
          // A definite refusal: nothing applied; the selection (draft) is kept.
          remember(memory, null)
          if (!live()) return
          setAcknowledged(false)
          setError((e as Error).message)
          reread()
        }
      }
    })
  const reload = () =>
    guard('reload', async () => {
      const [s, o, c] = await Promise.all([
        status.refetch(),
        operations.refetch(),
        candidates.refetch(),
      ])
      if (!live()) return
      if (s.isError || o.isError || c.isError || !s.data || !o.data || !c.data) {
        setError(
          pending?.unknown
            ? 'Lantern could not reload the status. Whether the earlier change was applied is still unconfirmed.'
            : 'Lantern could not read the removal status. Try again.',
        )
        return
      }
      if (pending?.unknown)
        setNotice(
          'Current status reloaded. The earlier confirmation remains unconfirmed; confirm the same review again to check its exact receipt.',
        )
      else {
        setDraft(null)
        setAcknowledged(false)
      }
    })
  const close = () => {
    if (busy || pending?.unknown || pending?.inFlight) return
    setDraft(null)
    setAcknowledged(false)
  }
  const lock = (control: Control) => ({
    disabled: busy !== null && busy !== control,
    'aria-disabled': busy !== null ? true : undefined,
  })
  const toggle = (stage: string, hash: string, on: boolean) =>
    setSelected((prev) => {
      const base = prev && prev.stage === stage ? prev.hashes : []
      const hashes = on
        ? base.includes(hash) || base.length >= LIMITS.assets
          ? base
          : [...base, hash]
        : base.filter((h) => h !== hash)
      return hashes.length ? { stage, hashes } : null
    })
  const s = status.isError ? undefined : status.data
  const page = operations.isError ? undefined : operations.data
  const choices = candidates.isError ? undefined : candidates.data
  const unknown = !!pending?.unknown
  const locked = unknown || !!pending?.inFlight
  const canEnable =
    !!s &&
    s.policy.state !== 'active' &&
    s.reasons.every((r) => r === 'policy-off' || r === 'policy-paused')
  const canRemove = !!s && s.policy.state === 'active' && !s.reasons.length

  return (
    <section className="settings-section" aria-labelledby={heading}>
      <h2 id={heading}>
        <Trash2 size={16} aria-hidden="true" /> Permanent removal of staged orphans
      </h2>
      <p className="field-hint">
        Permanently delete exact private files that a reviewed orphan staging already moved out of
        the archive, after their recovery window. Removed files cannot be recovered.
      </p>
      <div className="settings-card">
        <div className="setting-row" role="group" aria-label="Orphan removal status">
          <div>
            {status.isPending || operations.isPending ? (
              <p role="status">Checking removal status…</p>
            ) : !s || !page ? (
              <p role="alert">
                Lantern could not read the removal status.{' '}
                {(status.error ?? operations.error)?.message}
              </p>
            ) : (
              <ul aria-label="Current removal status">
                {purgeStatusLines(s).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            )}
            {unknown ? (
              <p role="status">The outcome of your last removal confirmation is unconfirmed.</p>
            ) : pending?.inFlight ? (
              <p role="status">Your removal confirmation is still in progress.</p>
            ) : null}
            {notice ? <p role="status">{notice}</p> : null}
            {error && !pending ? (
              <p className="form-error" role="alert">
                {error}
              </p>
            ) : null}
            {s && page && !locked ? (
              <>
                <div className="inbox-actions">
                  {s.reconcile.required ? (
                    <button
                      type="button"
                      className="button secondary compact"
                      {...lock('reconcile')}
                      onClick={() => void reviewReconcile()}
                    >
                      {busy === 'reconcile' ? 'Preparing review…' : 'Review removal reconciliation'}
                    </button>
                  ) : null}
                  {canEnable ? (
                    <label htmlFor={windowField}>
                      Recovery window (days)
                      <input
                        id={windowField}
                        type="number"
                        inputMode="numeric"
                        min={LIMITS.windowDays.minimum}
                        max={LIMITS.windowDays.maximum}
                        step={1}
                        value={windowDays}
                        disabled={busy !== null}
                        onChange={(e) => setWindowDays(e.target.value)}
                      />
                    </label>
                  ) : null}
                  {s.policy.state === 'active' || canEnable ? (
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
                {canRemove && choices ? (
                  <div aria-label="Staged private files">
                    <h3>Staged private files</h3>
                    {choices.stagings.length ? null : (
                      <p className="field-hint">No staging has private files now.</p>
                    )}
                    {choices.more ? (
                      <p className="field-hint">
                        Only the {LIMITS.candidates} most recent stagings are listed.
                      </p>
                    ) : null}
                    {choices.stagings.map((staging) => (
                      <fieldset key={staging.operationId}>
                        <legend>Staging · {local(staging.createdAt)}</legend>
                        {staging.items.map((i) => (
                          <label key={i.hash} className="toggle-row" title={i.hash}>
                            <input
                              type="checkbox"
                              checked={
                                selected?.stage === staging.operationId &&
                                selected.hashes.includes(i.hash)
                              }
                              disabled={busy !== null}
                              onChange={(e) =>
                                toggle(staging.operationId, i.hash, e.target.checked)
                              }
                            />
                            <code>{short(i.hash)}</code> ({size(i.bytes)})
                            {i.eligibleAt !== null && i.eligibleAt > Date.now()
                              ? ` · recovery window until ${local(i.eligibleAt)}`
                              : ''}
                          </label>
                        ))}
                      </fieldset>
                    ))}
                    {choices.stagings.length ? (
                      <button
                        type="button"
                        className="button secondary compact"
                        {...lock('purge')}
                        disabled={(busy !== null && busy !== 'purge') || !selected}
                        onClick={() => void reviewPurge()}
                      >
                        {busy === 'purge' ? 'Preparing review…' : 'Review permanent removal'}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </>
            ) : null}
            {page && page.operations.length ? (
              <div aria-label="Removal operations">
                <h3>Recent removals</h3>
                {page.more ? (
                  <p className="field-hint">
                    Only the {LIMITS.operations} most recent removals are listed.
                  </p>
                ) : null}
                {page.operations.map((o) => (
                  <article key={o.id} aria-label={`Removal ${local(o.createdAt)}`}>
                    <p>
                      <strong>Removal</strong> · {local(o.createdAt)}
                    </p>
                    <ul>
                      {purgeOperationLines(o).map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                    <details>
                      <summary>{plural(o.items.length, 'file')}</summary>
                      <ul>
                        {o.items.map((i) => (
                          <li key={i.hash} title={i.hash}>
                            <code>{short(i.hash)}</code> · {i.outcome}
                          </li>
                        ))}
                      </ul>
                    </details>
                  </article>
                ))}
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
          acknowledged={acknowledged || !!pending.inFlight}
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

const SAFE = { policy: 'Keep current setting', purge: 'Keep these files', reconcile: 'Cancel' }
const ACK = {
  policy: 'I understand what this setting changes on this server.',
  purge:
    'I understand that these files are deleted permanently and can never be recovered, also not from a backup.',
  reconcile: 'I understand that this only records what the archive shows and retries nothing.',
}
function PurgeReview({
  open,
  unknown,
  acknowledged,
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
      : open.kind === 'purge'
        ? 'Review permanently removing staged files'
        : 'Review removal reconciliation'
  const label =
    open.kind === 'policy'
      ? open.review.action === 'enable'
        ? 'Turn on'
        : 'Turn off'
      : open.kind === 'purge'
        ? 'Remove permanently'
        : 'Record reconciliation'
  return (
    <Modal
      title={title}
      onClose={dismissible ? onClose : () => {}}
      dismissible={dismissible}
      initialFocusRef={unknown ? retry : safe}
    >
      <p>{open.review.explanation}</p>
      {open.kind === 'purge' ? (
        <>
          <p>
            <strong>
              {plural(open.review.items.length, 'file')} ({size(open.review.totalBytes)}) will be
              deleted permanently. This cannot be undone.
            </strong>
          </p>
          <ul aria-label="Files in this review">
            {open.review.items.map((i) => (
              <li key={i.hash} title={i.hash}>
                <code>{i.hash}</code> ({size(i.bytes)}, staged {local(i.stagedAt)})
                {i.publishedCopy ? ' — an identical published file exists and is not touched.' : ''}
              </li>
            ))}
          </ul>
          {open.review.skipped.length ? (
            <ul aria-label="Files left alone">
              {open.review.skipped.map((i) => (
                <li key={i.hash} title={i.hash}>
                  <code>{short(i.hash)}</code> is left alone:{' '}
                  {recordingOrphanPurgeItemReasonText[i.reason]}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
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
          checked={acknowledged || unknown}
          disabled={busy !== null || unknown}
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
            {SAFE[open.kind]}
          </button>
        )}
        <button
          ref={retry}
          type="button"
          className="button secondary compact"
          disabled={!(acknowledged || unknown) || (busy !== null && busy !== 'confirm')}
          aria-disabled={busy !== null ? true : undefined}
          onClick={() => {
            if (!busy && (acknowledged || unknown)) onConfirm()
          }}
        >
          {busy === 'confirm' ? 'Confirming…' : unknown ? 'Confirm this same review again' : label}
        </button>
      </div>
    </Modal>
  )
}
