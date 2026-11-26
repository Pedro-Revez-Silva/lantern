/**
 * Reviewed library quarantine and recovery for unrestricted native server
 * administrators (docs/library-quarantine.md). Web only. Every request carries
 * the profile captured when the section mounted; late answers after unmount
 * or a profile change are ignored. A lost or unreadable write keeps its exact
 * request: only that exact retry or a truthful re-read is offered, and an
 * unresolved confirmation cannot be dismissed. The only deletion is a
 * separately reviewed, acknowledged permanent removal of one retained
 * operation (docs/library-purge.md); its result is shown exactly as reported.
 */
import { useEffect, useRef, useState, type RefObject } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, api, useApp } from '../lib/client'
import {
  LIFECYCLE_PATH as PATH,
  PURGE_DEFAULT_DWELL_DAYS,
  PURGE_DWELL_DAYS,
  QUARANTINE_LIMITS,
  type LifecycleLibrary,
  type LifecyclePolicyReceipt,
  type LifecyclePolicyReview,
  type LifecycleStatus,
  type PurgePolicyReceipt,
  type PurgePolicyReview,
  type PurgeReview,
  type QuarantineCandidate,
  type QuarantineCandidatePage,
  type QuarantineOperation,
  type QuarantineOperationPage,
  type QuarantineReceipt,
  type QuarantineReview,
  type QuarantineState,
  type ReconciliationReceipt,
  type ReconciliationReview,
} from '../lib/media-quarantine'
import { useNativeAdmin } from './media-keep'
import { Modal } from './ui'

/** No answer, a server failure or an unreadable answer: the write may or may not have applied. */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const HEX32 = /^[a-f0-9]{32}$/,
  HEX64 = /^[a-f0-9]{64}$/
const local = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const size = (bytes: number | null) =>
  bytes === null
    ? 'size unknown'
    : bytes >= 1073741824
      ? `${(bytes / 1073741824).toFixed(1)} GB`
      : bytes >= 1048576
        ? `${(bytes / 1048576).toFixed(1)} MB`
        : `${Math.max(1, Math.round(bytes / 1024))} KB`
const STATE_TEXT: Record<QuarantineState, string> = {
  claimed: 'Preparing',
  moving: 'Moving now',
  quarantined: 'Retained in recovery storage',
  recovered: 'Recovered',
  purged: 'Permanently deleted',
  'not-moved': 'Nothing moved',
  partial: 'Partly moved',
  conflict: 'Location occupied',
  unknown: 'Unconfirmed — protected',
  interrupted: 'Interrupted',
}
const LIBRARY_TEXT: Record<LifecycleLibrary['state'], string> = {
  ready: 'Ready',
  'read-only': 'Read-only for Lantern',
  unavailable: 'Unavailable',
  reconcile: 'Needs reconciliation',
  busy: 'Action in progress',
}

class Unreadable extends Error {
  constructor() {
    super('Lantern returned an answer this page could not read.')
  }
}
function read<T>(value: unknown, valid: (v: T) => boolean): T {
  if (!value || typeof value !== 'object' || !valid(value as T)) throw new Unreadable()
  return value as T
}
const validReview = (r: { id: unknown; digest: unknown; expiresAt: unknown }) =>
  typeof r.id === 'string' &&
  HEX32.test(r.id) &&
  typeof r.digest === 'string' &&
  HEX64.test(r.digest) &&
  Number.isFinite(r.expiresAt)

type Review =
  | { kind: 'policy'; review: LifecyclePolicyReview }
  | { kind: 'quarantine' | 'recover'; review: QuarantineReview }
  | { kind: 'reconcile'; review: ReconciliationReview }
  | { kind: 'purge-policy'; review: PurgePolicyReview }
  | { kind: 'purge'; review: PurgeReview }
type Control =
  | 'policy'
  | 'purge-policy'
  | 'purge'
  | 'quarantine'
  | 'recover'
  | 'reconcile'
  | 'confirm'
  | 'again'
  | 'reread'
  | 'cancel'
  | 'refresh'
  | 'more'
type Busy = Control | null

/** Mounted beside, not inside, the polled automation list so a refresh never unmounts a review. */
export function LibraryRecoverySection() {
  const app = useApp(),
    admin = useNativeAdmin()
  const visit = useRef<string | null>(null)
  if (visit.current === null && app.profile?.id) visit.current = app.profile.id
  const eligible = admin && app.profile?.ageLimit === null && !app.needsPicker
  if (!eligible || !visit.current || app.profile?.id !== visit.current) return null
  return <RecoveryControls visit={visit.current} />
}

function RecoveryControls({ visit }: { visit: string }) {
  const app = useApp(),
    client = useQueryClient()
  const current = useRef(app.profile?.id ?? null)
  current.current = app.profile?.id ?? null
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const live = () => mounted.current && current.current === visit
  const call = <T,>(path: string, body?: unknown) =>
    api<T>(
      `${PATH}/${path}`,
      body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) },
      visit,
    )

  const [library, setLibrary] = useState<string>('')
  const [dwell, setDwell] = useState(String(PURGE_DEFAULT_DWELL_DAYS))
  const [selected, setSelected] = useState<string[]>([])
  const [review, setReview] = useState<Review | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  /** The exact confirmation whose outcome is unknown; only it may be resent. */
  const [unknown, setUnknown] = useState<Review | null>(null)
  const [busy, setBusy] = useState<Busy>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const inFlight = useRef(false)
  const safe = useRef<HTMLButtonElement>(null)
  const refs: Record<'again' | 'reread', RefObject<HTMLButtonElement | null>> = {
    again: useRef(null),
    reread: useRef(null),
  }

  const status = useQuery({
    queryKey: ['media-lifecycle', visit, 'status'],
    queryFn: async () =>
      read<LifecycleStatus>(
        await call<unknown>('status'),
        (s) => !!s.policy && Array.isArray(s.libraries),
      ),
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: (query) => {
      const data = query.state.data
      return data &&
        (data.policy.state === 'draining' || data.libraries.some((l) => l.state === 'busy'))
        ? 5000
        : false
    },
  })
  const libraries = status.data?.libraries ?? []
  const chosen =
    libraries.find((l) => l.id === library) ?? libraries.find((l) => l.state !== 'read-only')
  const libraryId = chosen?.id ?? ''
  const [cursor, setCursor] = useState<{ library: string; pages: string[] }>({
    library: '',
    pages: [''],
  })
  const pages = cursor.library === libraryId ? cursor.pages : ['']
  const candidates = useQuery({
    queryKey: ['media-lifecycle', visit, 'candidates', libraryId, pages],
    queryFn: async () => {
      const items: QuarantineCandidate[] = []
      let next: string | null = null
      for (const page of pages) {
        const query = new URLSearchParams({ library: libraryId, ...(page ? { cursor: page } : {}) })
        const value = read<QuarantineCandidatePage>(
          await call<unknown>(`candidates?${query}`),
          (p) => p.libraryId === libraryId && Array.isArray(p.items),
        )
        items.push(...value.items)
        next = value.nextCursor
      }
      return { items, next }
    },
    enabled: !!libraryId && chosen?.state !== 'read-only' && chosen?.state !== 'unavailable',
    retry: false,
    refetchOnWindowFocus: false,
  })
  const operations = useQuery({
    queryKey: ['media-lifecycle', visit, 'operations', libraryId],
    queryFn: async () =>
      read<QuarantineOperationPage>(
        await call<unknown>(`operations?${new URLSearchParams({ library: libraryId })}`),
        (p) => p.libraryId === libraryId && Array.isArray(p.items),
      ),
    enabled: !!libraryId && chosen?.state !== 'read-only',
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: (query) =>
      query.state.data?.items.some((op) => op.inProgress) ? 5000 : false,
  })

  const held = busy !== null || review !== null || unknown !== null
  const refresh = () => {
    void status.refetch().catch(() => {})
    void candidates.refetch().catch(() => {})
    void operations.refetch().catch(() => {})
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
  const open = (next: Review) => {
    setAcknowledged(false)
    setReview(next)
  }
  const prepare = (control: Control, work: () => Promise<Review>) =>
    guard(control, async () => {
      try {
        const next = await work()
        if (!live()) return
        open(next)
      } catch (e) {
        if (!live()) return
        // A preview writes nothing that matters; a failed one is simply not shown.
        setError(
          uncertain(e)
            ? 'Lantern could not prepare that review. Nothing changed; try again.'
            : (e as Error).message,
        )
        if (e instanceof ApiError && e.status === 409) refresh()
      }
    })
  const reviewPolicy = (action: 'enable' | 'disable') =>
    prepare('policy', async () => ({
      kind: 'policy',
      review: read<LifecyclePolicyReview>(
        await call<unknown>('policy-previews', {
          action,
          expectedRevision: status.data!.policy.revision,
        }),
        (r) => validReview(r) && r.action === action,
      ),
    }))
  const reviewQuarantine = () =>
    prepare('quarantine', async () => ({
      kind: 'quarantine',
      review: read<QuarantineReview>(
        await call<unknown>('quarantine-previews', { fileIds: selected }),
        (r) => validReview(r) && r.action === 'quarantine' && Array.isArray(r.files),
      ),
    }))
  const reviewRecovery = (operation: QuarantineOperation) =>
    prepare('recover', async () => ({
      kind: 'recover',
      review: read<QuarantineReview>(
        await call<unknown>('recovery-previews', { operationId: operation.id }),
        (r) => validReview(r) && r.action === 'recover' && r.operationId === operation.id,
      ),
    }))
  const reviewPurgePolicy = (action: 'enable' | 'disable') =>
    prepare('purge-policy', async () => {
      const days = Number(dwell)
      if (
        action === 'enable' &&
        (!Number.isInteger(days) || days < PURGE_DWELL_DAYS.min || days > PURGE_DWELL_DAYS.max)
      )
        throw new Error(
          `Choose a recovery window of ${PURGE_DWELL_DAYS.min} to ${PURGE_DWELL_DAYS.max} whole days.`,
        )
      return {
        kind: 'purge-policy',
        review: read<PurgePolicyReview>(
          await call<unknown>('purge-policy-previews', {
            action,
            expectedRevision: status.data!.purge!.revision,
            ...(action === 'enable' ? { dwellDays: days } : {}),
          }),
          (r) => validReview(r) && r.action === action && Number.isInteger(r.dwellDays),
        ),
      }
    })
  const reviewPurge = (operation: QuarantineOperation) =>
    prepare('purge', async () => ({
      kind: 'purge',
      review: read<PurgeReview>(
        await call<unknown>('purge-previews', { operationId: operation.id }),
        (r) =>
          validReview(r) &&
          r.action === 'purge' &&
          r.operationId === operation.id &&
          Array.isArray(r.files),
      ),
    }))
  const reviewReconciliation = () =>
    prepare('reconcile', async () => ({
      kind: 'reconcile',
      review: read<ReconciliationReview>(
        await call<unknown>('reconciliation-previews', { libraryId }),
        (r) => validReview(r) && r.libraryId === libraryId && Array.isArray(r.items),
      ),
    }))
  const confirmPath = (value: Review) =>
    `${CONFIRM_PREFIX[value.kind]}-previews/${value.review.id}/confirm`
  const confirm = (value: Review, retry: boolean) =>
    guard(retry ? 'again' : 'confirm', async () => {
      try {
        const answer = await call<unknown>(confirmPath(value), {
          digest: value.review.digest,
          acknowledge: true,
        })
        if (!live()) return
        if (value.kind === 'policy') {
          // A validated receipt is the current policy; show it without waiting for a re-read.
          const receipt = read<LifecyclePolicyReceipt>(
            answer,
            (r) => !!r.policy && typeof r.policy.state === 'string',
          )
          client.setQueryData<LifecycleStatus>(['media-lifecycle', visit, 'status'], (old) =>
            old ? { ...old, policy: receipt.policy } : old,
          )
        }
        if (value.kind === 'purge-policy') {
          const receipt = read<PurgePolicyReceipt>(
            answer,
            (r) => !!r.purge && typeof r.purge.state === 'string',
          )
          client.setQueryData<LifecycleStatus>(['media-lifecycle', visit, 'status'], (old) =>
            old ? { ...old, purge: receipt.purge } : old,
          )
        }
        if (value.kind === 'purge')
          // Shown exactly as reported; an unreadable receipt stays unconfirmed.
          read<QuarantineReceipt>(
            answer,
            (r) =>
              !!r.operation && r.operation.action === 'purge' && typeof r.currentState === 'string',
          )
        setNotice(describe(value, answer))
        setUnknown(null)
        setReview(null)
        setAcknowledged(false)
        if (value.kind === 'quarantine') setSelected([])
        refresh()
      } catch (e) {
        if (!live()) return
        if (uncertain(e)) {
          // Keep the exact request; nothing is resent automatically.
          setUnknown(value)
          setError(retry ? 'Lantern still did not confirm this action.' : '')
        } else if (retry) {
          setError(
            `That retry was refused: ${(e as Error).message} Whether the earlier attempt applied is still unconfirmed. Read the current status.`,
          )
        } else {
          // A definite refusal applied nothing.
          setReview(null)
          setAcknowledged(false)
          setError((e as Error).message)
          refresh()
        }
      }
    })
  /** A truthful re-read: the durable status decides, never the lost reply. */
  const reread = () =>
    guard('reread', async () => {
      const results = await Promise.all([status.refetch(), operations.refetch()])
      if (!live()) return
      if (results.some((r) => r.isError)) {
        setError(
          'Lantern could not read the current status. The earlier outcome is still unconfirmed.',
        )
        return
      }
      setUnknown(null)
      setReview(null)
      setAcknowledged(false)
      void candidates.refetch().catch(() => {})
      setNotice('Current status reloaded. Check the operations below for the action you sent.')
    })
  const cancel = () => {
    if (busy || unknown) return
    setReview(null)
    setAcknowledged(false)
  }
  const toggle = (fileId: string, on: boolean) =>
    setSelected((list) =>
      on
        ? list.includes(fileId) || list.length >= QUARANTINE_LIMITS.files
          ? list
          : [...list, fileId]
        : list.filter((x) => x !== fileId),
    )

  const policy = status.data?.policy
  const purgePolicy = status.data?.purge
  const purgeOn = purgePolicy?.state === 'active'
  const on = policy?.state === 'active' || policy?.state === 'draining'
  const choices = new Set(selected)
  return (
    <section
      className="automation-panel library-recovery"
      aria-labelledby="library-recovery-heading"
    >
      <h2 id="library-recovery-heading">Library recovery storage</h2>
      <p>
        Move exactly reviewed library files into private recovery storage, and return them to their
        exact original locations later. Moving never deletes anything; files are permanently deleted
        only by a separately reviewed permanent removal, which is off unless you turn it on. These
        controls are available on the web only; Samsung and other players simply refuse files that
        are in recovery storage or deleted.
      </p>
      {status.isPending ? (
        <p role="status">Checking library recovery…</p>
      ) : !status.data ? (
        <div role="alert">
          <p>Lantern could not read library recovery. {status.error?.message}</p>
          <button
            type="button"
            className="button secondary compact"
            disabled={busy !== null}
            onClick={() => void status.refetch().catch(() => {})}
          >
            Read library recovery again
          </button>
        </div>
      ) : (
        <>
          <PolicySummary status={status.data} />
          <div className="inbox-actions">
            <button
              type="button"
              className="button secondary compact"
              disabled={held}
              onClick={() => void reviewPolicy(on ? 'disable' : 'enable')}
            >
              {busy === 'policy'
                ? 'Preparing review…'
                : on
                  ? 'Review turning library recovery actions off'
                  : 'Review turning library recovery actions on'}
            </button>
          </div>
          {purgePolicy ? (
            <PurgeSummary
              purge={purgePolicy}
              dwell={dwell}
              held={held}
              busy={busy === 'purge-policy'}
              lifecycleActive={policy?.state === 'active'}
              onDwell={setDwell}
              onReview={() => void reviewPurgePolicy(purgeOn ? 'disable' : 'enable')}
            />
          ) : null}
          <div className="inline-fields">
            <label>
              Library
              <select
                value={libraryId}
                disabled={held}
                onChange={(e) => {
                  setLibrary(e.target.value)
                  setSelected([])
                }}
              >
                {libraries.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name} · {LIBRARY_TEXT[l.state]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {chosen ? (
            <p className="field-hint">
              {chosen.message}
              {chosen.retained ? ` ${chosen.retained} file(s) are currently unavailable.` : ''}
            </p>
          ) : null}
          {chosen?.state === 'reconcile' ? (
            <div className="inbox-actions">
              <button
                type="button"
                className="button primary compact"
                disabled={held}
                onClick={() => void reviewReconciliation()}
              >
                {busy === 'reconcile' ? 'Preparing review…' : 'Review reconciliation'}
              </button>
            </div>
          ) : null}
        </>
      )}
      {notice ? <p role="status">{notice}</p> : null}
      {error && !review ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {chosen && chosen.state !== 'read-only' && chosen.state !== 'unavailable' ? (
        <>
          <h3>Choose files to move</h3>
          {policy?.state !== 'active' ? (
            <p className="field-hint">Turn library recovery actions on before reviewing a move.</p>
          ) : null}
          {candidates.isPending ? (
            <p role="status">Loading library files…</p>
          ) : !candidates.data ? (
            <p role="alert">Lantern could not read these files. {candidates.error?.message}</p>
          ) : (
            <div className="automation-jobs">
              {candidates.data.items.map((file) => (
                <label className="collection-choice" key={file.id}>
                  <input
                    type="checkbox"
                    checked={choices.has(file.id)}
                    disabled={
                      held ||
                      file.kept ||
                      (!choices.has(file.id) && selected.length >= QUARANTINE_LIMITS.files)
                    }
                    onChange={(e) => toggle(file.id, e.target.checked)}
                  />
                  <span>
                    {file.title}
                    {file.episode ? ` · ${file.episode}` : ''} · {size(file.bytes)}
                    {file.aliases > 1 ? ` · ${file.aliases} linked names` : ''}
                    {file.captions ? ` · ${file.captions} caption file(s)` : ''}
                    {file.kept ? ' · Permanently kept' : ''}
                  </span>
                </label>
              ))}
              {candidates.data.next ? (
                <button
                  type="button"
                  className="button secondary compact"
                  disabled={held || candidates.isFetching}
                  onClick={() =>
                    setCursor({ library: libraryId, pages: [...pages, candidates.data!.next!] })
                  }
                >
                  Show more files
                </button>
              ) : null}
            </div>
          )}
          <div className="inbox-actions">
            <button
              type="button"
              className="button secondary compact"
              disabled={held || !selected.length || policy?.state !== 'active'}
              onClick={() => void reviewQuarantine()}
            >
              {busy === 'quarantine'
                ? 'Preparing review…'
                : `Review moving ${selected.length} selected file(s)`}
            </button>
          </div>
          <h3>Operations</h3>
          {operations.isPending ? (
            <p role="status">Loading operations…</p>
          ) : !operations.data ? (
            <p role="alert">Lantern could not read operations. {operations.error?.message}</p>
          ) : operations.data.items.length ? (
            <div className="automation-jobs">
              {operations.data.items.map((op) => (
                <OperationRow
                  key={op.id}
                  operation={op}
                  disabled={held}
                  busy={busy === 'recover'}
                  purging={busy === 'purge'}
                  onRecover={() => void reviewRecovery(op)}
                  onPurge={() => void reviewPurge(op)}
                />
              ))}
            </div>
          ) : (
            <p className="field-hint">No library recovery operations yet.</p>
          )}
          <button
            type="button"
            className="button secondary compact"
            disabled={busy !== null}
            onClick={() => guard('refresh', async () => refresh())}
          >
            Check status again
          </button>
        </>
      ) : null}
      {review ? (
        <ReviewDialog
          review={review}
          acknowledged={acknowledged}
          busy={busy}
          unknown={unknown !== null}
          error={error}
          safe={safe}
          refs={refs}
          onAcknowledge={setAcknowledged}
          onConfirm={() => void confirm(review, unknown !== null)}
          onReread={() => void reread()}
          onCancel={cancel}
        />
      ) : null}
    </section>
  )
}

const CONFIRM_PREFIX: Record<Review['kind'], string> = {
  policy: 'policy',
  'purge-policy': 'purge-policy',
  purge: 'purge',
  quarantine: 'quarantine',
  recover: 'recovery',
  reconcile: 'reconciliation',
}

function describe(value: Review, answer: unknown) {
  if (value.kind === 'purge-policy') {
    const receipt = answer as PurgePolicyReceipt
    if (receipt?.superseded)
      return 'A newer permanent removal decision is in effect; this one was not applied again.'
    return receipt?.purge?.state === 'active'
      ? `Reviewed permanent removal is on, after a ${receipt.purge.dwellDays}-day recovery window.`
      : 'Reviewed permanent removal is off. Retained files stay recoverable.'
  }
  if (value.kind === 'purge') {
    const receipt = answer as QuarantineReceipt
    const entries = receipt.operation.entries
    return `${STATE_TEXT[receipt.currentState] ?? receipt.currentState}. ${receipt.operation.message} ${entries.removed ?? 0} entr${entries.removed === 1 ? 'y' : 'ies'} deleted, ${entries.retained ?? 0} still retained${entries.unknown ? `, ${entries.unknown} unconfirmed` : ''}.`
  }
  if (value.kind === 'policy') {
    const receipt = answer as LifecyclePolicyReceipt
    if (receipt?.superseded)
      return 'A newer settings decision is in effect; this one was not applied again.'
    return receipt?.policy?.state === 'draining'
      ? 'Library recovery actions are turning on. Older players are being stopped.'
      : receipt?.policy?.state === 'active'
        ? 'Library recovery actions are on.'
        : 'Library recovery actions are off. Older players stay refused until this server restarts.'
  }
  if (value.kind === 'reconcile') {
    const receipt = answer as ReconciliationReceipt
    return `Reconciliation recorded ${receipt?.items?.length ?? 0} observed operation(s). Nothing was moved.`
  }
  const receipt = answer as QuarantineReceipt
  const state = receipt?.currentState
  return state
    ? `${STATE_TEXT[state] ?? state}. ${receipt.operation?.message ?? ''}`
    : 'Status updated.'
}

function PolicySummary({ status }: { status: LifecycleStatus }) {
  const { policy } = status
  return (
    <div className="setting-row">
      <div>
        <h3>Library recovery actions</h3>
        <p role="status">
          {policy.state === 'active'
            ? 'On.'
            : policy.state === 'draining'
              ? 'Turning on: older players are being stopped.'
              : policy.state === 'paused'
                ? 'Paused because the administrator who turned them on changed. Review turning them on again.'
                : 'Off.'}{' '}
          {policy.changedAt ? `Changed ${local(policy.changedAt)}.` : ''}
        </p>
        {policy.strictAdmission ? (
          <p className="field-hint">
            This server refuses older or untracked players until it restarts.
          </p>
        ) : null}
      </div>
    </div>
  )
}

function PurgeSummary({
  purge,
  dwell,
  held,
  busy,
  lifecycleActive,
  onDwell,
  onReview,
}: {
  purge: NonNullable<LifecycleStatus['purge']>
  dwell: string
  held: boolean
  busy: boolean
  lifecycleActive: boolean
  onDwell: (value: string) => void
  onReview: () => void
}) {
  const on = purge.state === 'active'
  return (
    <div className="setting-row">
      <div>
        <h3>Permanent removal</h3>
        <p role="status">
          {on
            ? `On. Each removal needs its own review after a ${purge.dwellDays}-day recovery window.`
            : purge.state === 'paused'
              ? 'Paused because the administrator who turned it on changed. Review turning it on again.'
              : 'Off. Nothing is ever deleted.'}{' '}
          {purge.changedAt ? `Changed ${local(purge.changedAt)}.` : ''}
        </p>
        {on ? null : (
          <label>
            Recovery window (days)
            <input
              type="number"
              inputMode="numeric"
              min={PURGE_DWELL_DAYS.min}
              max={PURGE_DWELL_DAYS.max}
              step={1}
              value={dwell}
              disabled={held}
              onChange={(e) => onDwell(e.target.value)}
            />
          </label>
        )}
        {!on && !lifecycleActive ? (
          <p className="field-hint">Turn library recovery actions on first.</p>
        ) : null}
      </div>
      <div className="inbox-actions">
        <button
          type="button"
          className="button secondary compact"
          disabled={held || (!on && !lifecycleActive)}
          onClick={onReview}
        >
          {busy
            ? 'Preparing review…'
            : on
              ? 'Review turning permanent removal off'
              : 'Review turning permanent removal on'}
        </button>
      </div>
    </div>
  )
}

/** A quarantine whose files a later recovery returned keeps its own historical outcome. */
const returned = (operation: QuarantineOperation) =>
  operation.action === 'quarantine' &&
  operation.files.length > 0 &&
  operation.files.every((file) => file.state === 'available') &&
  operation.state !== 'not-moved'

const ACTION_TEXT: Record<QuarantineOperation['action'], string> = {
  quarantine: 'Move to recovery storage',
  recover: 'Recovery',
  purge: 'Permanent removal',
}

function OperationRow({
  operation,
  disabled,
  busy,
  purging,
  onRecover,
  onPurge,
}: {
  operation: QuarantineOperation
  disabled: boolean
  busy: boolean
  purging: boolean
  onRecover: () => void
  onPurge: () => void
}) {
  const windowEnds =
    operation.action === 'quarantine' &&
    !operation.purgeable &&
    operation.purgeEligibleAt &&
    operation.purgeEligibleAt > Date.now() &&
    operation.state === 'quarantined'
      ? operation.purgeEligibleAt
      : null
  return (
    <article>
      <div>
        <h3>
          {ACTION_TEXT[operation.action] ?? operation.action} ·{' '}
          {STATE_TEXT[operation.state] ?? operation.state}
          {returned(operation) ? ' · files returned by a later recovery' : ''}
        </h3>
        <p>{operation.message}</p>
        <ul aria-label="Files in this operation">
          {operation.files.map((file) => (
            <li key={file.id}>
              {file.title}
              {file.episode ? ` · ${file.episode}` : ''} · {file.state}
            </li>
          ))}
          {operation.unmapped ? <li>Journal evidence the database cannot map exactly.</li> : null}
        </ul>
        <small>
          {local(operation.createdAt)} · {operation.entries.total} file entr
          {operation.entries.total === 1 ? 'y' : 'ies'}
          {operation.action === 'purge'
            ? ` · ${operation.entries.removed ?? 0} deleted · ${operation.entries.retained ?? 0} still retained`
            : ''}
          {operation.entries.unknown ? ` · ${operation.entries.unknown} unconfirmed` : ''}
          {operation.inProgress ? ' · in progress' : ''}
          {windowEnds ? ` · recovery window ends ${local(windowEnds)}` : ''}
        </small>
      </div>
      {operation.purgeable ? (
        <button
          type="button"
          className="button secondary compact"
          disabled={disabled}
          onClick={onPurge}
        >
          {purging ? 'Preparing review…' : 'Review permanent removal'}
        </button>
      ) : null}
      {operation.recoverable ? (
        <button
          type="button"
          className="button secondary compact"
          disabled={disabled}
          onClick={onRecover}
        >
          {busy ? 'Preparing review…' : 'Review recovery'}
        </button>
      ) : null}
    </article>
  )
}

function ReviewDialog({
  review,
  acknowledged,
  busy,
  unknown,
  error,
  safe,
  refs,
  onAcknowledge,
  onConfirm,
  onReread,
  onCancel,
}: {
  review: Review
  acknowledged: boolean
  busy: Busy
  unknown: boolean
  error: string
  safe: RefObject<HTMLButtonElement | null>
  refs: Record<'again' | 'reread', RefObject<HTMLButtonElement | null>>
  onAcknowledge: (value: boolean) => void
  onConfirm: () => void
  onReread: () => void
  onCancel: () => void
}) {
  const dismissible = busy === null && !unknown
  const control = unknown ? 'again' : 'confirm'
  const title =
    review.kind === 'purge'
      ? 'Review permanently deleting retained files'
      : review.kind === 'purge-policy'
        ? review.review.action === 'enable'
          ? 'Review turning permanent removal on'
          : 'Review turning permanent removal off'
        : review.kind === 'policy'
          ? review.review.action === 'enable'
            ? 'Review turning library recovery actions on'
            : 'Review turning library recovery actions off'
          : review.kind === 'reconcile'
            ? 'Review reconciliation'
            : review.kind === 'recover'
              ? 'Review recovery'
              : 'Review moving files to recovery storage'
  const verb =
    review.kind === 'purge'
      ? 'Permanently delete these files'
      : review.kind === 'purge-policy'
        ? review.review.action === 'enable'
          ? 'Turn on permanent removal'
          : 'Turn off permanent removal'
        : review.kind === 'policy'
          ? review.review.action === 'enable'
            ? 'Turn on'
            : 'Turn off'
          : review.kind === 'reconcile'
            ? 'Record these observations'
            : review.kind === 'recover'
              ? 'Return these files'
              : 'Move these files'
  return (
    <Modal
      title={title}
      wide
      // An unconfirmed outcome stays until the exact retry or a re-read.
      onClose={dismissible ? onCancel : () => {}}
      dismissible={dismissible}
      initialFocusRef={unknown ? refs.again : safe}
    >
      <p>{review.review.explanation}</p>
      {review.kind === 'quarantine' || review.kind === 'recover' ? (
        <>
          <ul aria-label="Files under review">
            {review.review.files.map((file) => (
              <li key={file.id}>
                {file.title}
                {file.episode ? ` · ${file.episode}` : ''} · {size(file.bytes)}
                {file.aliases > 1 ? ` · ${file.aliases} linked names` : ''}
                {file.captions ? ` · ${file.captions} caption file(s)` : ''}
              </li>
            ))}
          </ul>
          <p>
            Totals: {review.review.entries} file entr{review.review.entries === 1 ? 'y' : 'ies'},{' '}
            {review.review.aliases} linked name(s), {review.review.captions} caption file(s),{' '}
            {size(review.review.bytes)}.
          </p>
        </>
      ) : null}
      {review.kind === 'purge-policy' && review.review.action === 'enable' ? (
        <p>
          Recovery window: files must stay in recovery storage for at least{' '}
          {review.review.dwellDays} day(s) before a removal can be reviewed.
        </p>
      ) : null}
      {review.kind === 'purge' ? (
        <>
          <ul aria-label="Files to delete permanently">
            {review.review.files.map((file) => (
              <li key={file.id}>
                {file.title}
                {file.episode ? ` · ${file.episode}` : ''} · {size(file.bytes)}
                {file.aliases > 1 ? ` · ${file.aliases} linked names` : ''}
                {file.captions ? ` · ${file.captions} caption file(s)` : ''}
              </li>
            ))}
          </ul>
          <p>
            Deletes {review.review.entries} entr{review.review.entries === 1 ? 'y' : 'ies'}:{' '}
            {review.review.media} media file(s), {review.review.aliases} linked name(s),{' '}
            {review.review.captions} caption file(s)
            {review.review.alreadyRemoved
              ? `; ${review.review.alreadyRemoved} were already deleted by an earlier removal`
              : ''}
            . Up to {size(review.review.bytes)} may be freed.
          </p>
          <p>
            Retained since {local(review.review.retainedSince)}; the {review.review.dwellDays}
            -day recovery window ended {local(review.review.eligibleAt)}. The window is not evidence
            that nobody wants these files.
          </p>
        </>
      ) : null}
      {review.kind === 'reconcile' ? (
        <ul aria-label="Observed operations">
          {review.review.items.map((item) => (
            <li key={item.operationId}>
              {item.action === 'recover'
                ? 'Recovery'
                : item.action === 'purge'
                  ? 'Permanent removal'
                  : 'Move'}
              : {item.recorded ? STATE_TEXT[item.recorded] : 'not recorded'} → observed{' '}
              {STATE_TEXT[item.observed]}
              {item.files.length ? ` · ${item.files.map((f) => f.title).join(', ')}` : ''}
              {item.mapped ? '' : ' · cannot be mapped exactly; stays protected'}
              {item.retiresOwner ? ' · retires its lapsed owner' : ''}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="field-hint">This review expires at {local(review.review.expiresAt)}.</p>
      <label className="toggle-row">
        <input
          type="checkbox"
          checked={acknowledged}
          disabled={busy !== null || unknown}
          onChange={(e) => onAcknowledge(e.target.checked)}
        />
        {review.kind === 'purge'
          ? 'I understand these files will be permanently deleted and cannot be recovered.'
          : 'I reviewed exactly this and understand what it changes.'}
      </label>
      {unknown ? (
        <div role="alert">
          <p>
            Lantern did not confirm whether this was applied. Sending this same confirmation again
            is safe: it is applied at most once. You can also read the current status.
          </p>
          <button
            ref={refs.reread}
            type="button"
            className="button secondary compact"
            disabled={busy !== null && busy !== 'reread'}
            onClick={onReread}
          >
            {busy === 'reread' ? 'Reading…' : 'Read the current status'}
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
            onClick={onCancel}
          >
            Cancel
          </button>
        )}
        <button
          ref={unknown ? refs.again : undefined}
          type="button"
          className="button secondary compact"
          disabled={!acknowledged || (busy !== null && busy !== control)}
          aria-disabled={busy !== null ? true : undefined}
          onClick={() => {
            if (!busy && acknowledged) onConfirm()
          }}
        >
          {busy === control ? 'Working…' : unknown ? 'Send the same confirmation again' : verb}
        </button>
      </div>
    </Modal>
  )
}
