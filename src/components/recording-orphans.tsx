/**
 * Reviewed staging and recovery of unreferenced recording archive media for
 * unrestricted native server administrators (docs/recording-orphan-workflow.md).
 * Web only; mounted in Automation beside, not inside, the polled job list, so
 * a list refresh never drops an open review or an unknown result.
 *
 * Every request carries the profile captured when the section mounted; late
 * answers after unmount or a profile change are ignored. Only a validated
 * server answer changes what is shown. A lost or unreadable confirmation is an
 * unknown outcome: the exact review is kept for this tab and profile (also
 * across unmount and profile switches) and only that same confirmation or an
 * explicit status reload is offered without discarding the exact retry. The
 * safe choice is first and focused; confirming requires an acknowledgement.
 * Paths, devices, owners and journals never appear here; asset ids do.
 */
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Archive } from 'lucide-react'
import { ApiError, api, useApp } from '../lib/client'
import {
  RECORDING_ORPHAN_LIMITS as LIMITS,
  RECORDING_ORPHAN_PATH as PATH,
  recordingOrphanAssetReasonText,
  recordingOrphanReasonText,
  recordingOrphanReconcileText,
  recordingOrphanStateText,
  type RecordingOrphanOperation,
  type RecordingOrphanOperations,
  type RecordingOrphanPolicyReceipt,
  type RecordingOrphanPolicyReview,
  type RecordingOrphanReceipt,
  type RecordingOrphanReview,
  type RecordingOrphanStatus,
} from '../lib/recording-orphans'
import { useNativeAdmin } from './media-keep'
import { Modal } from './ui'
// candidate-browser island import (docs/recording-orphan-candidates.md)
import { OrphanCandidateBrowser } from './recording-orphan-candidates'
import type { RecordingOrphanCandidate } from '../lib/recording-orphan-candidates'

const HEX32 = /^[a-f0-9]{32}$/,
  HEX64 = /^[a-f0-9]{64}$/
const POLICY = ['off', 'active', 'paused']
const OPERATION = ['running', 'complete', 'partial', 'not-moved', 'unknown', 'interrupted']
const COUNTS = [
  'items',
  'staged',
  'returned',
  'matching',
  'notMoved',
  'conflict',
  'unknown',
  'missing',
  'removed',
  'privateBytes',
] as const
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
function readStatus(value: unknown): RecordingOrphanStatus {
  const s = value as RecordingOrphanStatus
  check(
    !!s &&
      !!s.policy &&
      POLICY.includes(s.policy.state) &&
      Number.isSafeInteger(s.policy.revision) &&
      typeof s.lifecycleActive === 'boolean' &&
      typeof s.configured === 'boolean' &&
      Array.isArray(s.reasons) &&
      s.reasons.every((r) => r in recordingOrphanReasonText) &&
      !!s.reconcile &&
      typeof s.reconcile.required === 'boolean' &&
      Array.isArray(s.reconcile.reasons) &&
      s.reconcile.reasons.every((r) => r in recordingOrphanReconcileText),
  )
  return s
}
function readOperation(value: unknown): RecordingOrphanOperation {
  const o = value as RecordingOrphanOperation
  check(
    !!o &&
      HEX32.test(o.id) &&
      ['stage', 'recover'].includes(o.action) &&
      OPERATION.includes(o.state) &&
      typeof o.active === 'boolean' &&
      typeof o.canRecover === 'boolean' &&
      Array.isArray(o.items) &&
      o.items.every(
        (i) =>
          HEX64.test(i.hash) &&
          typeof i.recoverable === 'boolean' &&
          typeof i.removed === 'boolean',
      ) &&
      !!o.counts &&
      COUNTS.every((k) => Number.isSafeInteger(o.counts[k])),
  )
  return o
}
function readOperations(value: unknown): RecordingOrphanOperations {
  const page = value as RecordingOrphanOperations
  check(!!page && Array.isArray(page.operations) && typeof page.more === 'boolean')
  page.operations.forEach(readOperation)
  return page
}
function readReview(
  value: unknown,
  action: RecordingOrphanReview['action'],
): RecordingOrphanReview {
  const r = value as RecordingOrphanReview
  check(
    !!r &&
      r.action === action &&
      HEX32.test(r.id) &&
      HEX64.test(r.digest) &&
      Number.isSafeInteger(r.expiresAt) &&
      Array.isArray(r.items) &&
      r.items.every((i) => HEX64.test(i.hash) && Number.isSafeInteger(i.bytes)) &&
      Array.isArray(r.skipped) &&
      r.skipped.every((i) => HEX64.test(i.hash) && i.reason in recordingOrphanAssetReasonText) &&
      Array.isArray(r.findings) &&
      typeof r.more === 'boolean',
  )
  return r
}
function readPolicyReview(value: unknown): RecordingOrphanPolicyReview {
  const r = value as RecordingOrphanPolicyReview
  check(!!r && HEX32.test(r.id) && HEX64.test(r.digest) && ['enable', 'disable'].includes(r.action))
  return r
}
function readReceipt(value: unknown): RecordingOrphanReceipt {
  const r = value as RecordingOrphanReceipt
  check(!!r && typeof r.replayed === 'boolean')
  if (r.operation !== null) readOperation(r.operation)
  return r
}
function readPolicyReceipt(value: unknown): RecordingOrphanPolicyReceipt {
  const r = value as RecordingOrphanPolicyReceipt
  check(!!r && typeof r.replayed === 'boolean' && !!r.policy && POLICY.includes(r.policy.state))
  return r
}

export function orphanStatusLines(s: RecordingOrphanStatus) {
  const p = s.policy
  const lines = [
    p.state === 'active'
      ? 'Orphan staging is on.'
      : p.state === 'paused'
        ? recordingOrphanReasonText['policy-paused']
        : 'Orphan staging is off.',
  ]
  for (const reason of s.reasons)
    if (reason !== 'policy-off' && reason !== 'policy-paused')
      lines.push(recordingOrphanReasonText[reason])
  if (s.reconcile.required)
    for (const reason of s.reconcile.reasons) lines.push(recordingOrphanReconcileText[reason])
  return lines
}
export function orphanOperationLines(o: RecordingOrphanOperation) {
  const c = o.counts
  const lines = [recordingOrphanStateText[o.state]]
  if (o.adopted) lines.push('Recorded from the archive during reconciliation.')
  if (o.active) lines.push('In progress on this server.')
  if (c.staged) lines.push(`${plural(c.staged, 'file')} moved to private storage.`)
  if (c.returned) lines.push(`${plural(c.returned, 'file')} returned unchanged.`)
  if (c.matching)
    lines.push(
      `${plural(c.matching, 'file')} already had an identical published copy; the private copy stays.`,
    )
  if (c.notMoved) lines.push(`${plural(c.notMoved, 'file')} not moved.`)
  if (c.conflict)
    lines.push(
      `${plural(c.conflict, 'file')} not returned because a different file uses its name; everything was preserved.`,
    )
  if (c.unknown)
    lines.push(
      `${plural(c.unknown, 'file')} could not be confirmed and stay preserved; they are never retried.`,
    )
  if (c.missing) lines.push(`${plural(c.missing, 'file')} could not be found in the archive.`)
  if (c.removed)
    lines.push(`${plural(c.removed, 'private file')} permanently removed after a separate review.`)
  if (c.privateBytes) lines.push(`${size(c.privateBytes)} still in private storage.`)
  return lines
}
export function orphanReceiptText(r: RecordingOrphanReceipt) {
  if (!r.operation)
    return r.replayed
      ? 'This reconciliation was already recorded; nothing was applied again.'
      : `Reconciliation recorded${r.reconciled ? ` for ${plural(r.reconciled, 'earlier operation')}` : ''}. Nothing was moved, deleted or retried.`
  const base = r.replayed
    ? 'This confirmation was already applied; nothing was applied again.'
    : r.operation.action === 'stage'
      ? 'Staging confirmed.'
      : 'Recovery confirmed.'
  return `${base} ${orphanOperationLines(r.operation).join(' ')}`
}
function policyReceiptText(r: RecordingOrphanPolicyReceipt) {
  const base = r.replayed
    ? 'This settings change was already applied; nothing was applied again.'
    : r.action === 'enable'
      ? 'Orphan staging is on.'
      : 'Orphan staging is off. Staged files stay private and can still be returned.'
  return r.superseded ? `${base} A newer settings decision has since replaced it.` : base
}
export const UNKNOWN_ORPHAN_TEXT =
  'Lantern did not confirm whether this was applied. Confirming this same review again is safe: it is applied at most once and returns what actually happened. Reloading the current status does not resolve this confirmation.'

type Open =
  | { kind: 'policy'; review: RecordingOrphanPolicyReview }
  | {
      kind: 'stage' | 'recovery' | 'reconcile'
      review: RecordingOrphanReview
      /** Stage reviews opened from the browsed selection, not the typed ids. */
      from?: 'selection'
    }
type Pending = { open: Open; unknown: boolean; inFlight?: boolean }
/** Exact confirmations for this tab and profile, retained before the first write. */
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
/** Test hook: forget remembered unknown outcomes. */
export const resetRecordingOrphanMemory = () => {
  unresolved.clear()
  subscribers.forEach((listener) => listener())
}
type Control = 'policy' | 'stage' | 'recovery' | 'reconcile' | 'reload' | 'confirm'

export function RecordingOrphanSection() {
  const admin = useNativeAdmin(),
    app = useApp()
  // No controls and no requests for anyone else.
  if (!admin || app.profile?.ageLimit !== null) return null
  return <RecordingOrphanControl />
}

function parseIds(text: string) {
  const ids = text
    .split(/[\s,]+/)
    .map((s) =>
      s
        .trim()
        .toLowerCase()
        .replace(/\.bin$/, ''),
    )
    .filter(Boolean)
  if (
    !ids.length ||
    ids.length > LIMITS.assets ||
    new Set(ids).size !== ids.length ||
    ids.some((h) => !HEX64.test(h))
  )
    return null
  return ids
}

function RecordingOrphanControl() {
  const app = useApp(),
    heading = useId(),
    idsField = useId()
  // The profile of this visit, captured once. Requests never follow a later profile.
  const [visit] = useState(() => app.profile?.id ?? null)
  const profileNow = app.profile?.id ?? null
  const current = useRef(profileNow)
  const memory = `orphans:${visit}`
  const status = useQuery({
    queryKey: ['recording-orphan-status', visit],
    queryFn: async () => readStatus(await api<unknown>(`${PATH}/status`, {}, visit!)),
    enabled: !!visit,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const operations = useQuery({
    queryKey: ['recording-orphan-operations', visit],
    queryFn: async () => readOperations(await api<unknown>(`${PATH}/operations`, {}, visit!)),
    enabled: !!visit,
    retry: false,
    refetchOnWindowFocus: false,
    // Follow running work; polling never touches an open review or unknown outcome.
    refetchInterval: (q) =>
      q.state.data?.operations.some((o) => o.state === 'running') ? 2000 : false,
  })
  const remembered = useSyncExternalStore(
    subscribe,
    () => unresolved.get(memory) ?? null,
    () => null,
  )
  const [draft, setPending] = useState<Pending | null>(null)
  const pending = remembered ?? draft
  const [localBusy, setBusy] = useState<Control | null>(null)
  const busy = remembered?.inFlight ? 'confirm' : localBusy
  const [acknowledged, setAcknowledged] = useState(false)
  const [ids, setIds] = useState('')
  // Explicit browsed selection (hash → bytes); never preselected, at most the staging limit.
  const [selected, setSelected] = useState<ReadonlyMap<string, number>>(() => new Map())
  const [browseEpoch, setBrowseEpoch] = useState(0)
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
    }
  }, [remembered, visit, profileNow, status.refetch, operations.refetch])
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
  }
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
  const reviewPolicy = (s: RecordingOrphanStatus) =>
    prepare('policy', async () => ({
      kind: 'policy',
      review: readPolicyReview(
        await send('policy-previews', {
          action: s.policy.state === 'active' ? 'disable' : 'enable',
          expectedRevision: s.policy.revision,
        }),
      ),
    }))
  const reviewStage = (chosen?: readonly string[]) =>
    prepare('stage', async () => {
      // The browsed selection goes to the same unchanged review as typed ids.
      const hashes = chosen
        ? chosen.length >= 1 &&
          chosen.length <= LIMITS.assets &&
          new Set(chosen).size === chosen.length &&
          chosen.every((h) => HEX64.test(h))
          ? [...chosen]
          : null
        : parseIds(ids)
      if (!hashes)
        throw new ApiError(
          chosen
            ? 'Choose 1 to 8 different listed media files.'
            : 'Enter 1 to 8 different media ids (64 hexadecimal characters each) from archive inspection.',
          400,
        )
      return {
        kind: 'stage',
        review: readReview(await send('stage-previews', { hashes }), 'stage'),
        ...(chosen ? { from: 'selection' as const } : {}),
      }
    })
  const toggle = (item: RecordingOrphanCandidate) =>
    setSelected((previous) => {
      const next = new Map(previous)
      if (next.has(item.hash)) next.delete(item.hash)
      else if (next.size < LIMITS.assets) next.set(item.hash, item.bytes)
      return next
    })
  const reviewRecovery = (o: RecordingOrphanOperation) =>
    prepare('recovery', async () => ({
      kind: 'recovery',
      review: readReview(
        await send('recovery-previews', {
          operationId: o.id,
          hashes: o.items.filter((i) => i.recoverable).map((i) => i.hash),
        }),
        'recover',
      ),
    }))
  const reviewReconcile = () =>
    prepare('reconcile', async () => ({
      kind: 'reconcile',
      review: readReview(await send('reconcile-previews', {}), 'reconcile'),
    }))
  const confirm = (open: Open, retry: boolean) =>
    guard('confirm', async () => {
      const attempt: Pending = { open, unknown: retry, inFlight: true }
      if (!remember(memory, attempt)) {
        setError('Resolve an earlier orphan confirmation in this tab before sending another.')
        return
      }
      setPending(null)
      try {
        const answer = await send(`${open.kind}-previews/${open.review.id}/confirm`, {
          digest: open.review.digest,
          acknowledge: true,
        })
        const text =
          open.kind === 'policy'
            ? policyReceiptText(readPolicyReceipt(answer))
            : orphanReceiptText(readReceipt(answer))
        if (unresolved.get(memory) !== attempt) return
        remember(memory, null)
        if (!live()) return
        setPending(null)
        setAcknowledged(false)
        setNotice(text)
        if (open.kind === 'stage' && open.from === 'selection') {
          setSelected(new Map())
          setBrowseEpoch((n) => n + 1)
        } else if (open.kind === 'stage') setIds('')
        reread()
      } catch (e) {
        if (unresolved.get(memory) !== attempt) return
        if (uncertain(e) || retry) {
          // Notify every visit before considering whether this one still exists.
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
          remember(memory, null)
          if (!live()) return
          setPending(null)
          setAcknowledged(false)
          setError((e as Error).message)
          reread()
        }
      }
    })
  const reload = () =>
    guard('reload', async () => {
      const [s, o] = await Promise.all([status.refetch(), operations.refetch()])
      if (!live()) return
      if (s.isError || o.isError || !s.data || !o.data) {
        setError(
          pending?.unknown
            ? 'Lantern could not reload the status. Whether the earlier change was applied is still unconfirmed.'
            : 'Lantern could not read the orphan media status. Try again.',
        )
        return
      }
      if (pending?.unknown)
        setNotice(
          'Current status reloaded. The earlier confirmation remains unconfirmed; confirm the same review again to check its exact receipt.',
        )
      else {
        setPending(null)
        setAcknowledged(false)
      }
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
  const page = operations.isError ? undefined : operations.data
  const unknown = !!pending?.unknown
  const canEnable =
    !!s &&
    s.policy.state !== 'active' &&
    s.reasons.every((r) => r === 'policy-off' || r === 'policy-paused')

  return (
    <section className="settings-section" aria-labelledby={heading}>
      <h2 id={heading}>
        <Archive size={16} aria-hidden="true" /> Recording orphans
      </h2>
      <p className="field-hint">
        Move exact unreferenced recording media into private archive storage after review, and
        return it unchanged. Nothing is deleted.
      </p>
      <div className="settings-card">
        <div className="setting-row" role="group" aria-label="Recording orphan status">
          <div>
            {status.isPending || operations.isPending ? (
              <p role="status">Checking orphan media status…</p>
            ) : !s || !page ? (
              <p role="alert">
                Lantern could not read the orphan media status.{' '}
                {(status.error ?? operations.error)?.message}
              </p>
            ) : (
              <ul aria-label="Current orphan media status">
                {orphanStatusLines(s).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            )}
            {unknown ? (
              <p role="status">The outcome of your last confirmation is unconfirmed.</p>
            ) : pending?.inFlight ? (
              <p role="status">Your confirmation is still in progress.</p>
            ) : null}
            {notice ? <p role="status">{notice}</p> : null}
            {error && !pending ? (
              <p className="form-error" role="alert">
                {error}
              </p>
            ) : null}
            {s && page && !unknown ? (
              <>
                <div className="inbox-actions">
                  {s.reconcile.required ? (
                    <button
                      type="button"
                      className="button secondary compact"
                      {...lock('reconcile')}
                      onClick={() => void reviewReconcile()}
                    >
                      {busy === 'reconcile' ? 'Preparing review…' : 'Review orphan reconciliation'}
                    </button>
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
                          ? 'Review turning off orphan staging'
                          : 'Review turning on orphan staging'}
                    </button>
                  ) : null}
                </div>
                {s.policy.state === 'active' && !s.reasons.length ? (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault()
                      void reviewStage()
                    }}
                  >
                    <label htmlFor={idsField}>
                      Media ids to stage (up to {LIMITS.assets}, from archive inspection)
                    </label>
                    <textarea
                      id={idsField}
                      rows={3}
                      spellCheck={false}
                      value={ids}
                      disabled={busy !== null}
                      onChange={(e) => setIds(e.target.value)}
                    />
                    <button className="button secondary compact" {...lock('stage')}>
                      {busy === 'stage' ? 'Preparing review…' : 'Review staging'}
                    </button>
                  </form>
                ) : null}
              </>
            ) : null}
            {s && page ? (
              <OrphanCandidateBrowser
                key={browseEpoch}
                visit={visit}
                live={live}
                selected={selected}
                onToggle={toggle}
                onClear={() => setSelected(new Map())}
                canReview={
                  !unknown && busy === null && s.policy.state === 'active' && !s.reasons.length
                }
                reviewHint={
                  unknown
                    ? 'Resolve the unconfirmed confirmation before opening another review.'
                    : s.policy.state === 'active' && !s.reasons.length
                      ? null
                      : 'Browsing works while staging is off. Staging must be on, with nothing above preventing it, to review the selected files.'
                }
                reviewing={busy === 'stage'}
                onReview={(hashes) => void reviewStage(hashes)}
              />
            ) : null}
            {page && page.operations.length ? (
              <div aria-label="Orphan operations">
                <h3>Recent operations</h3>
                {page.more ? (
                  <p className="field-hint">
                    Only the {LIMITS.operations} most recent operations are listed.
                  </p>
                ) : null}
                {page.operations.map((o) => (
                  <article
                    key={o.id}
                    aria-label={`${o.action === 'stage' ? 'Staging' : 'Recovery'} ${local(o.createdAt)}`}
                  >
                    <p>
                      <strong>{o.action === 'stage' ? 'Staging' : 'Recovery'}</strong> ·{' '}
                      {local(o.createdAt)}
                    </p>
                    <ul>
                      {orphanOperationLines(o).map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                    <details>
                      <summary>{plural(o.items.length, 'file')}</summary>
                      <ul>
                        {o.items.map((i) => (
                          <li key={i.hash} title={i.hash}>
                            <code>{short(i.hash)}</code> · {i.outcome} ·{' '}
                            {i.removed ? 'permanently removed' : i.location}
                          </li>
                        ))}
                      </ul>
                    </details>
                    {o.canRecover && !unknown ? (
                      <button
                        type="button"
                        className="button secondary compact"
                        {...lock('recovery')}
                        onClick={() => void reviewRecovery(o)}
                      >
                        {busy === 'recovery' ? 'Preparing review…' : 'Review returning these files'}
                      </button>
                    ) : null}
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
        <OrphanReview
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

const SAFE = {
  policy: 'Keep current setting',
  stage: 'Leave files in place',
  recovery: 'Keep files private',
  reconcile: 'Cancel',
}
const TITLE = {
  stage: 'Review staging orphan media',
  recovery: 'Review returning orphan media',
  reconcile: 'Review orphan reconciliation',
}
const ACK = {
  policy: 'I understand what this setting changes on this server.',
  stage:
    'I understand that these files move into private storage, stay on disk and can be returned.',
  recovery:
    'I understand that these files return to their published names and nothing is overwritten.',
  reconcile: 'I understand that this only records what the archive shows and retries nothing.',
}
const LABEL = {
  stage: 'Stage these files',
  recovery: 'Return these files',
  reconcile: 'Record reconciliation',
}
function OrphanReview({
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
      ? `Review turning ${open.review.action === 'enable' ? 'on' : 'off'} orphan staging`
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
      {open.kind === 'stage' || open.kind === 'recovery' ? (
        <>
          <ul aria-label="Files in this review">
            {open.review.items.map((i) => (
              <li key={i.hash} title={i.hash}>
                <code>{short(i.hash)}</code> ({size(i.bytes)})
                {i.destination === 'matching'
                  ? ' — an identical file is already published; the private copy stays.'
                  : ''}
              </li>
            ))}
          </ul>
          {open.review.skipped.length ? (
            <ul aria-label="Files left alone">
              {open.review.skipped.map((i) => (
                <li key={i.hash} title={i.hash}>
                  <code>{short(i.hash)}</code> is left alone:{' '}
                  {recordingOrphanAssetReasonText[i.reason]}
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
          <p>{UNKNOWN_ORPHAN_TEXT}</p>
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
