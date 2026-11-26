/**
 * Native-administrator recording media hide/recovery on recording details
 * (docs/recording-lifecycle.md). Mounted beside, not inside, the 5-second
 * polled detail so a refresh never drops an open review or an unknown result.
 *
 * Only a validated server answer changes what is shown; loading or unreadable
 * status never looks like "available". A lost or unreadable confirmation is an
 * unknown outcome: the exact review is kept (also across unmount/navigation in
 * this tab) and only the same confirmation or an explicit reload is offered.
 * Late answers after unmount or a profile change are ignored. Nothing here
 * deletes, moves or purges media.
 */
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { EyeOff } from 'lucide-react'
import { ApiError, api, useApp } from '../lib/client'
import {
  RECORDING_LIFECYCLE_PATH as PATH,
  RECORDING_LIFECYCLE_PAUSED_EXPLANATION,
  RECORDING_LIFECYCLE_STRICT_NOTE,
  recordingLifecycleReasonText,
  type RecordingLifecyclePolicyReceipt,
  type RecordingLifecyclePolicyReview,
  type RecordingLifecycleReceipt,
  type RecordingLifecycleRecording,
  type RecordingLifecycleReview,
  type RecordingLifecycleStatus,
} from '../lib/recording-lifecycle'
import { useNativeAdmin } from './media-keep'
import { Modal } from './ui'

const HEX32 = /^[a-f0-9]{32}$/,
  HEX64 = /^[a-f0-9]{64}$/
const STATES = ['available', 'hidden', 'purged']
const POLICY = ['off', 'draining', 'active', 'paused']
/** No answer, a server failure or an unreadable answer: the write may or may not have applied. */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const local = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

class Unreadable extends Error {
  constructor() {
    super('Lantern returned an answer this page could not read.')
  }
}
const check = (ok: boolean) => {
  if (!ok) throw new Unreadable()
}
export function readLifecycleStatus(value: unknown): RecordingLifecycleStatus {
  const s = value as RecordingLifecycleStatus
  check(
    !!s &&
      !!s.policy &&
      POLICY.includes(s.policy.state) &&
      Number.isSafeInteger(s.policy.revision) &&
      typeof s.policy.strictAdmission === 'boolean' &&
      typeof s.configured === 'boolean',
  )
  return s
}
export function readLifecycleRecording(value: unknown, id: string): RecordingLifecycleRecording {
  const r = value as RecordingLifecycleRecording
  check(
    !!r &&
      r.recordingId === id &&
      STATES.includes(r.state) &&
      Number.isSafeInteger(r.revision) &&
      (r.operationId === null || HEX32.test(r.operationId)) &&
      typeof r.canHide === 'boolean' &&
      typeof r.canRecover === 'boolean' &&
      Array.isArray(r.hideReasons) &&
      Array.isArray(r.recoverReasons),
  )
  return r
}
function readReview(value: unknown, action: 'hide' | 'recover'): RecordingLifecycleReview {
  const r = value as RecordingLifecycleReview
  check(
    !!r &&
      r.action === action &&
      HEX32.test(r.id) &&
      HEX64.test(r.digest) &&
      Array.isArray(r.items) &&
      r.items.length > 0 &&
      Number.isSafeInteger(r.expiresAt),
  )
  return r
}
function readPolicyReview(value: unknown): RecordingLifecyclePolicyReview {
  const r = value as RecordingLifecyclePolicyReview
  check(!!r && HEX32.test(r.id) && HEX64.test(r.digest) && ['enable', 'disable'].includes(r.action))
  return r
}
function readReceipt(value: unknown): RecordingLifecycleReceipt {
  const r = value as RecordingLifecycleReceipt
  check(
    !!r &&
      typeof r.replayed === 'boolean' &&
      !!r.operation &&
      HEX32.test(r.operation.id) &&
      Array.isArray(r.operation.items),
  )
  return r
}
function readPolicyReceipt(value: unknown): RecordingLifecyclePolicyReceipt {
  const r = value as RecordingLifecyclePolicyReceipt
  check(!!r && typeof r.replayed === 'boolean' && !!r.policy && POLICY.includes(r.policy.state))
  return r
}

export function policyLines(status: RecordingLifecycleStatus) {
  const p = status.policy
  const lines = [
    p.state === 'active'
      ? 'Recording media actions are on.'
      : p.state === 'draining'
        ? 'Recording media actions are turning on: older recording players are still stopping.'
        : p.state === 'paused'
          ? RECORDING_LIFECYCLE_PAUSED_EXPLANATION
          : 'Recording media actions are off.',
  ]
  if (p.strictAdmission) lines.push(RECORDING_LIFECYCLE_STRICT_NOTE)
  if (!status.configured) lines.push('Recording storage is not configured on this server.')
  return lines
}
export function mediaLines(r: RecordingLifecycleRecording) {
  const lines = [
    r.state === 'available'
      ? 'Media: available.'
      : r.state === 'hidden'
        ? `Media: hidden by a reviewed operation${r.changedAt ? ` on ${local(r.changedAt)}` : ''}. Nothing was deleted.`
        : 'Media: permanently removed. Its history is kept.',
  ]
  if (r.kept) lines.push('A permanent keep protects this recording.')
  if (r.state === 'available' && !r.canHide)
    for (const reason of new Set(r.hideReasons))
      lines.push(`Cannot hide now: ${recordingLifecycleReasonText[reason]}`)
  if (r.state === 'hidden' && !r.canRecover)
    for (const reason of new Set(r.recoverReasons))
      lines.push(`Cannot recover now: ${recordingLifecycleReasonText[reason]}`)
  return lines
}
export function receiptText(receipt: RecordingLifecycleReceipt) {
  const op = receipt.operation
  const verb = op.action === 'hide' ? 'hidden' : 'made available again'
  const base = receipt.replayed
    ? `This confirmation was already applied; nothing was applied again. Its media was ${verb}.`
    : `Media ${verb}. Nothing was deleted and history is unchanged.`
  return op.superseded
    ? `${base} A later decision has since changed ${op.items.filter((i) => i.superseded).length === op.items.length ? 'it' : 'part of it'}; the current state is shown.`
    : base
}
export const UNKNOWN_CONFIRM_TEXT =
  'Lantern did not confirm whether this was applied. Confirming this same review again is safe: it is applied at most once and never undoes a later decision. You can also reload the current status.'
const refusedRetry = (message: string) =>
  `That retry was refused: ${message} Lantern still has not confirmed whether the earlier attempt was applied. Reload the current status.`

type Open =
  | { kind: 'policy'; review: RecordingLifecyclePolicyReview }
  | { kind: 'hide' | 'recover'; review: RecordingLifecycleReview }
type Pending = { open: Open; unknown: boolean }
/**
 * Unknown outcomes for this tab, keyed by profile visit and recording. They
 * outlive an unmount (navigation, Back, a detail refetch) so the exact retry
 * is still offered on return. Bounded; never persisted beyond the tab.
 */
const unresolved = new Map<string, Pending>()
const remember = (key: string, value: Pending | null) => {
  unresolved.delete(key)
  if (value) {
    unresolved.set(key, value)
    if (unresolved.size > 32) unresolved.delete(unresolved.keys().next().value!)
  }
}
/** Test hook: forget remembered unknown outcomes. */
export const resetRecordingLifecycleMemory = () => unresolved.clear()

type Control = 'policy' | 'hide' | 'recover' | 'reload' | 'confirm' | 'hold'

/**
 * Page-local player hold. The detail page's own player is a real tracked
 * viewer and therefore (correctly) blocks a hide. An administrator may stop
 * this page's player explicitly; the server still decides from actual owners.
 */
const holds = new Set<string>()
const holders = new Set<() => void>()
const setHold = (key: string, on: boolean) => {
  if (holds.has(key) === on) return
  if (on) holds.add(key)
  else holds.delete(key)
  for (const notify of holders) notify()
}
const subscribe = (notify: () => void) => {
  holders.add(notify)
  return () => {
    holders.delete(notify)
  }
}
/** True while the lifecycle section asked this page's recording player to stay closed. */
export function useRecordingPlayerHold(id: string) {
  const key = `${useApp().profile?.id ?? null}:${id}`
  return useSyncExternalStore(
    subscribe,
    () => holds.has(key),
    () => false,
  )
}

export function RecordingLifecycleSection({ id }: { id: string }) {
  const admin = useNativeAdmin()
  if (!admin) return null
  return (
    <div className="page-content">
      <RecordingLifecycleControl id={id} />
    </div>
  )
}

function RecordingLifecycleControl({ id }: { id: string }) {
  const app = useApp(),
    client = useQueryClient(),
    heading = useId()
  // The profile of this visit, captured once. Requests never follow a later profile.
  const [visit] = useState(() => app.profile?.id ?? null)
  const profileNow = app.profile?.id ?? null
  const current = useRef(profileNow)
  const memory = `${visit}:${id}`
  const statusKey = ['recording-lifecycle-status', visit] as const
  const recordingKey = ['recording-lifecycle', visit, id] as const
  const status = useQuery({
    queryKey: statusKey,
    queryFn: async () => readLifecycleStatus(await api<unknown>(`${PATH}/status`, {}, visit!)),
    enabled: !!visit,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const recording = useQuery({
    queryKey: recordingKey,
    queryFn: async () =>
      readLifecycleRecording(await api<unknown>(`${PATH}/recordings/${id}`, {}, visit!), id),
    enabled: !!visit,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const [pending, setPendingState] = useState<Pending | null>(() => unresolved.get(memory) ?? null)
  const [busy, setBusy] = useState<Control | null>(null)
  const [acknowledged, setAcknowledged] = useState(() => !!unresolved.get(memory)?.unknown)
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
      setHold(memory, false)
    }
  }, [memory])
  const held = useRecordingPlayerHold(id)
  if (!visit || profileNow !== visit) return null

  const live = () => mounted.current && current.current === visit
  const setPending = (value: Pending | null) => {
    remember(memory, value?.unknown ? value : null)
    setPendingState(value)
  }
  const guard = async (control: Control, work: () => Promise<void>) => {
    // A press while a request is in flight is ignored, never queued.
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
  /** The polled detail and lists read again so their availability follows the decision. */
  const refreshDetails = () =>
    void client.invalidateQueries({
      predicate: (q) =>
        (q.queryKey[0] === 'recording' || q.queryKey[0] === 'recordings') &&
        q.queryKey[1] === visit,
    })
  const send = <T,>(path: string, body: unknown) =>
    api<unknown>(
      `${PATH}/${path}`,
      { method: 'POST', body: JSON.stringify(body) },
      visit,
    ) as Promise<T>

  const prepare = (control: 'policy' | 'hide' | 'recover', work: () => Promise<Open>) =>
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
  const reviewPolicy = (s: RecordingLifecycleStatus) =>
    prepare('policy', async () => ({
      kind: 'policy',
      review: readPolicyReview(
        await send('policy-previews', {
          action: s.policy.state === 'off' || s.policy.state === 'paused' ? 'enable' : 'disable',
          expectedRevision: s.policy.revision,
        }),
      ),
    }))
  const reviewMedia = (r: RecordingLifecycleRecording, action: 'hide' | 'recover') =>
    prepare(action, async () => ({
      kind: action,
      review: readReview(
        await send(
          action === 'hide' ? 'hide-previews' : 'recovery-previews',
          action === 'hide'
            ? { items: [{ id, revision: r.revision }] }
            : { operationId: r.operationId, items: [{ id, revision: r.revision }] },
        ),
        action,
      ),
    }))
  const confirm = (open: Open, retry: boolean) =>
    guard('confirm', async () => {
      const path =
        open.kind === 'policy'
          ? 'policy-previews'
          : open.kind === 'hide'
            ? 'hide-previews'
            : 'recovery-previews'
      try {
        const answer = await send<unknown>(`${path}/${open.review.id}/confirm`, {
          digest: open.review.digest,
          acknowledge: true,
        })
        const text =
          open.kind === 'policy'
            ? policyReceiptText(readPolicyReceipt(answer))
            : receiptText(readReceipt(answer))
        if (!live()) return
        setPending(null)
        setAcknowledged(false)
        setNotice(text)
        setHold(memory, false)
        reread()
        refreshDetails()
      } catch (e) {
        if (uncertain(e)) {
          remember(memory, { open, unknown: true })
          if (!live()) return
          setPending({ open, unknown: true })
          setError(retry ? 'Lantern still did not confirm this.' : '')
        } else if (!live()) return
        else if (retry) {
          // A refused retry does not prove what happened to the earlier attempt.
          setError(refusedRetry((e as Error).message))
        } else {
          // Definite refusal (expired, changed, stale or busy): nothing was applied.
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
            : 'Lantern could not read the recording media status. Try again.',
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
    setHold(memory, false)
  }
  /** Stops only this page's player, then reads again until the server sees it closed. */
  const holdPlayer = () =>
    guard('hold', async () => {
      setHold(memory, true)
      for (let attempt = 0; attempt < 15; attempt++) {
        await new Promise((r) => setTimeout(r, 200))
        if (!live()) return
        const next = await recording.refetch()
        if (!live()) return
        if (next.data && !next.data.hideReasons.includes('in-use')) return
      }
      if (live())
        setError(
          'Another player, capture, trim or unresolved media owner still uses this recording. Try again after it stops.',
        )
    })
  const lock = (control: Control) => ({
    disabled: busy !== null && busy !== control,
    'aria-disabled': busy !== null ? true : undefined,
  })
  // A failed reread is shown as unreadable, never as the older answer.
  const s = status.isError ? undefined : status.data
  const r = recording.isError ? undefined : recording.data
  const unknown = !!pending?.unknown

  return (
    <section className="settings-section" aria-labelledby={heading}>
      <h2 id={heading}>
        <EyeOff size={16} aria-hidden="true" /> Recording media availability
      </h2>
      <p className="field-hint">
        Hiding is reviewed and reversible. It refuses playback, trims and retries for this recording
        only; no file is moved or deleted and history is kept.
      </p>
      <div className="settings-card">
        <div className="setting-row" role="group" aria-label="Recording media status">
          <div>
            {status.isPending || recording.isPending ? (
              <p role="status">Checking recording media status…</p>
            ) : !s || !r ? (
              <p role="alert">
                Lantern could not read this recording’s media status, so it is not known whether it
                is available. {(status.error ?? recording.error)?.message}
              </p>
            ) : (
              <ul aria-label="Current recording media status">
                {[...policyLines(s), ...mediaLines(r)].map((line) => (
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
            <div className="inbox-actions">
              {s && r && !unknown ? (
                <>
                  {r.state === 'available' && r.hideReasons.includes('in-use') && !held ? (
                    <button
                      type="button"
                      className="button secondary compact"
                      {...lock('hold')}
                      onClick={() => void holdPlayer()}
                    >
                      Stop this page’s player to review hiding
                    </button>
                  ) : null}
                  {held && !pending ? (
                    <button
                      type="button"
                      className="button secondary compact"
                      {...lock('hold')}
                      onClick={() => setHold(memory, false)}
                    >
                      {busy === 'hold'
                        ? 'Stopping this page’s player…'
                        : 'Resume this page’s player'}
                    </button>
                  ) : null}
                  {r.canHide ? (
                    <button
                      type="button"
                      className="button secondary compact"
                      {...lock('hide')}
                      onClick={() => void reviewMedia(r, 'hide')}
                    >
                      {busy === 'hide' ? 'Preparing review…' : 'Review hiding this media'}
                    </button>
                  ) : null}
                  {r.canRecover ? (
                    <button
                      type="button"
                      className="button secondary compact"
                      {...lock('recover')}
                      onClick={() => void reviewMedia(r, 'recover')}
                    >
                      {busy === 'recover' ? 'Preparing review…' : 'Review recovering this media'}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="button secondary compact"
                    {...lock('policy')}
                    onClick={() => void reviewPolicy(s)}
                  >
                    {busy === 'policy'
                      ? 'Preparing review…'
                      : s.policy.state === 'off' || s.policy.state === 'paused'
                        ? 'Review turning on recording media actions'
                        : 'Review turning off recording media actions'}
                  </button>
                </>
              ) : null}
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
        <LifecycleReview
          open={pending.open}
          unknown={unknown}
          acknowledged={acknowledged}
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

export function policyReceiptText(receipt: RecordingLifecyclePolicyReceipt) {
  const on = receipt.action === 'enable'
  const base = receipt.replayed
    ? 'This settings change was already applied; nothing was applied again.'
    : on
      ? receipt.policy.state === 'active'
        ? 'Recording media actions are on.'
        : 'Recording media actions are turning on. Older recording players are still stopping; actions wait until they have.'
      : 'Recording media actions are off. Hidden recordings stay hidden and can be recovered.'
  return receipt.superseded ? `${base} A newer settings decision has since replaced it.` : base
}

const SAFE = {
  policy: 'Keep current setting',
  hide: 'Keep media available',
  recover: 'Keep media hidden',
}
const ACTION = {
  policy: { enable: 'Turn on', disable: 'Turn off' },
  hide: 'Hide media',
  recover: 'Recover media',
}
function LifecycleReview({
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
  const label =
    open.kind === 'policy'
      ? ACTION.policy[open.review.action]
      : open.kind === 'hide'
        ? ACTION.hide
        : ACTION.recover
  const title =
    open.kind === 'policy'
      ? `Review turning ${open.review.action === 'enable' ? 'on' : 'off'} recording media actions`
      : open.kind === 'hide'
        ? 'Review hiding recording media'
        : 'Review recovering recording media'
  return (
    <Modal
      title={title}
      onClose={dismissible ? onClose : () => {}}
      dismissible={dismissible}
      // Safe choice first; an unknown result focuses the exact retry instead.
      initialFocusRef={unknown ? retry : safe}
    >
      <p>{open.review.explanation}</p>
      {open.kind !== 'policy' ? (
        <ul aria-label="Recordings in this review">
          {open.review.items.map((item) => (
            <li key={item.recordingId}>{item.title}</li>
          ))}
        </ul>
      ) : null}
      <p className="field-hint">This review expires at {local(open.review.expiresAt)}.</p>
      <label className="toggle-row">
        <input
          type="checkbox"
          checked={acknowledged}
          disabled={busy !== null || unknown}
          onChange={(e) => onAcknowledge(e.target.checked)}
        />
        {open.kind === 'hide'
          ? 'I understand that everyone loses playback of this media until a separate recovery review.'
          : open.kind === 'recover'
            ? 'I understand that this media becomes playable again for everyone allowed to see it.'
            : 'I understand what this setting changes on this server.'}
      </label>
      {unknown ? (
        <div role="alert">
          <p>{UNKNOWN_CONFIRM_TEXT}</p>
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
          disabled={!acknowledged || (busy !== null && busy !== 'confirm')}
          aria-disabled={busy !== null ? true : undefined}
          onClick={() => {
            if (!busy && acknowledged) onConfirm()
          }}
        >
          {busy === 'confirm' ? 'Confirming…' : unknown ? 'Confirm this same review again' : label}
        </button>
      </div>
    </Modal>
  )
}
