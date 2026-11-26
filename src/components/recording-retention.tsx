/**
 * Reviewed recording retention for unrestricted native server administrators
 * (docs/recording-retention.md). Web only; mounted in Automation beside, not
 * inside, the polled job list, so a list refresh never drops an open review
 * or an unknown result.
 *
 * Every request carries the profile captured when the section mounted; late
 * answers after unmount or a profile change are ignored. Only a validated
 * server answer changes what is shown, and an unreadable status never looks
 * like "off". A lost or unreadable write keeps its EXACT request for this tab
 * and profile, also across unmount: only that exact retry or an explicit
 * check is offered, nothing is replayed automatically, and a refused retry or
 * failed check leaves the outcome unknown. Retention never deletes media.
 */
import { useEffect, useId, useRef, useState } from 'react'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Archive } from 'lucide-react'
import { ApiError, api, useApp } from '../lib/client'
import {
  RECORDING_RETENTION_LIMITS as LIMITS,
  RECORDING_RETENTION_PATH as PATH,
  recordingRetentionPolicyReasonText,
  recordingRetentionPrerequisiteText,
  recordingRetentionReasonText,
  type RecordingRetentionBasis,
  type RecordingRetentionDismissal,
  type RecordingRetentionItem,
  type RecordingRetentionMode,
  type RecordingRetentionOwnerPage,
  type RecordingRetentionPolicyReceipt,
  type RecordingRetentionPolicyReview,
  type RecordingRetentionPolicyReviewState,
  type RecordingRetentionProposal,
  type RecordingRetentionProposalDetail,
  type RecordingRetentionProposalPage,
  type RecordingRetentionReceipt,
  type RecordingRetentionReview,
  type RecordingRetentionReviewState,
  type RecordingRetentionStatus,
} from '../lib/recording-retention'
import { useNativeAdmin } from './media-keep'
import { Modal } from './ui'

const HEX32 = /^[a-f0-9]{32}$/,
  HEX64 = /^[a-f0-9]{64}$/
const STATES = ['off', 'active', 'paused']
/** No answer, a server failure or an unreadable answer: the write may or may not have applied. */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const local = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { dateStyle: 'medium' })

class Unreadable extends Error {
  constructor() {
    super('Lantern returned an answer this page could not read.')
  }
}
const check = (ok: boolean) => {
  if (!ok) throw new Unreadable()
}
export function readRetentionStatus(value: unknown): RecordingRetentionStatus {
  const s = value as RecordingRetentionStatus
  check(
    !!s &&
      !!s.policy &&
      STATES.includes(s.policy.state) &&
      Number.isSafeInteger(s.policy.revision) &&
      Array.isArray(s.policy.owners) &&
      Array.isArray(s.prerequisites) &&
      !!s.pending &&
      Number.isSafeInteger(s.pending.items),
  )
  return s
}
function readPolicyReview(value: unknown): RecordingRetentionPolicyReview {
  const r = value as RecordingRetentionPolicyReview
  check(
    !!r &&
      HEX32.test(r.id) &&
      HEX64.test(r.digest) &&
      ['configure', 'disable'].includes(r.action) &&
      Array.isArray(r.lines) &&
      !!r.requires,
  )
  return r
}
function readPolicyReceipt(value: unknown): RecordingRetentionPolicyReceipt {
  const r = value as RecordingRetentionPolicyReceipt
  check(!!r && typeof r.replayed === 'boolean' && !!r.policy && STATES.includes(r.policy.state))
  return r
}
function readReview(value: unknown): RecordingRetentionReview {
  const r = value as RecordingRetentionReview
  check(
    !!r &&
      HEX32.test(r.id) &&
      HEX64.test(r.digest) &&
      Array.isArray(r.items) &&
      r.items.length > 0 &&
      Number.isSafeInteger(r.expiresAt),
  )
  return r
}
function readReceipt(value: unknown): RecordingRetentionReceipt {
  const r = value as RecordingRetentionReceipt
  check(
    !!r &&
      typeof r.replayed === 'boolean' &&
      !!r.operation &&
      HEX32.test(r.operation.id) &&
      Array.isArray(r.operation.items),
  )
  return r
}
function readDismissal(value: unknown): RecordingRetentionDismissal {
  const r = value as RecordingRetentionDismissal
  check(!!r && !!r.proposal && HEX32.test(r.proposal.id) && Number.isSafeInteger(r.dismissed))
  return r
}
function readOwners(value: unknown): RecordingRetentionOwnerPage {
  const r = value as RecordingRetentionOwnerPage
  check(!!r && Array.isArray(r.owners))
  return r
}
function readProposals(value: unknown): RecordingRetentionProposalPage {
  const r = value as RecordingRetentionProposalPage
  check(!!r && Array.isArray(r.proposals))
  return r
}
function readDetail(value: unknown, proposal: string): RecordingRetentionProposalDetail {
  const r = value as RecordingRetentionProposalDetail
  check(!!r && !!r.proposal && r.proposal.id === proposal && Array.isArray(r.items))
  return r
}

const BASIS_TEXT: Record<RecordingRetentionBasis, string> = {
  completion: 'Completed by its owner',
  age: 'Older than the period (includes unwatched)',
}
export function statusLines(s: RecordingRetentionStatus) {
  const p = s.policy
  const lines: string[] = []
  if (p.state === 'off') lines.push('Recording retention is off.')
  else {
    lines.push(
      `${p.state === 'active' ? 'Recording retention is on' : 'Recording retention is paused'}: ${
        p.basis === 'age'
          ? `recordings that ended more than ${p.days} days ago, including unwatched ones`
          : `recordings their owner completed more than ${p.days} days ago`
      }, for ${p.owners.map((o) => o.name).join(', ')}. ${
        p.mode === 'hide'
          ? 'Eligible recordings are hidden automatically (metadata only).'
          : 'Eligible recordings are proposed; nothing is hidden without your review.'
      }`,
    )
  }
  if (p.reason && p.reason !== 'configured')
    lines.push(recordingRetentionPolicyReasonText[p.reason] ?? '')
  if (p.state === 'paused')
    lines.push('It stays paused until you review and confirm a policy again.')
  for (const r of s.prerequisites)
    lines.push(`Needed first: ${recordingRetentionPrerequisiteText[r]}`)
  if (s.lastPass)
    lines.push(
      `Last check ${local(s.lastPass.at)}: ${
        s.lastPass.outcome === 'complete'
          ? 'every selected owner’s recordings were checked'
          : s.lastPass.outcome === 'more'
            ? 'more recordings remain and are checked soon'
            : s.lastPass.outcome === 'capped'
              ? 'paused at the proposal limit until you decide on proposals'
              : s.lastPass.outcome === 'waiting'
                ? 'waiting for the prerequisites above'
                : `stopped (${s.lastPass.outcome})`
      }. Checked ${s.lastPass.examined} recordings in that check (not an archive total), proposed ${s.lastPass.proposed}, hid ${s.lastPass.hidden}, refused ${s.lastPass.refused} on recheck.`,
    )
  if (s.pending.items > 0 || s.pending.capped)
    lines.push(
      `${s.pending.items} proposed recordings wait for a decision${s.pending.capped ? ' (the limit is reached; new proposals wait)' : ''}.`,
    )
  return lines.filter(Boolean)
}
export function policyReceiptText(r: RecordingRetentionPolicyReceipt) {
  const base = r.replayed
    ? 'This settings change was already applied; nothing was applied again.'
    : r.action === 'configure'
      ? 'Recording retention is on with the reviewed policy.'
      : 'Recording retention is off. Hidden recordings stay hidden and can be recovered.'
  return r.superseded ? `${base} A newer settings decision has since replaced it.` : base
}
export function hideReceiptText(r: RecordingRetentionReceipt) {
  const base = r.replayed
    ? 'This hide was already applied; nothing was applied again.'
    : 'Media hidden. Nothing was deleted and history is unchanged. Recover from each recording’s page.'
  return r.operation.superseded
    ? `${base} A later decision has since changed part of it; the current state is shown.`
    : base
}
export const UNKNOWN_TEXT =
  'Lantern did not confirm whether this was applied. Sending this exact request again is safe: it is applied at most once and never undoes a later decision. You can also check its current state.'
const refusedRetry = (message: string) =>
  `That retry was refused: ${message} Lantern still has not confirmed whether the earlier attempt was applied. Check its state.`

type Open =
  | { kind: 'policy'; review: RecordingRetentionPolicyReview }
  | { kind: 'hide'; review: RecordingRetentionReview }
  | { kind: 'dismiss'; proposalId: string; items: string[] | null }
/** The exact write: path and body are never rebuilt for a retry. */
type Sent = { path: string; body: string }
type Pending = { open: Open; sent: Sent | null; unknown: boolean }
/**
 * Unknown outcomes for this tab, keyed by profile. They outlive an unmount so
 * the exact retry is still offered on return. Bounded; never persisted.
 */
const unresolved = new Map<string, Pending>()
const remember = (key: string, value: Pending | null) => {
  unresolved.delete(key)
  if (value?.unknown) {
    unresolved.set(key, value)
    if (unresolved.size > 16) unresolved.delete(unresolved.keys().next().value!)
  }
}
/** Test hook: forget remembered unknown outcomes. */
export const resetRecordingRetentionMemory = () => unresolved.clear()

type Control = 'policy' | 'disable' | 'hide' | 'dismiss' | 'confirm' | 'check' | 'reload'

export function RecordingRetentionSection() {
  const admin = useNativeAdmin(),
    app = useApp()
  // Viewers, demo and age-limited administrators get no controls and send no requests.
  if (!admin || !app.profile || app.profile.ageLimit !== null) return null
  return <RecordingRetentionControl />
}

function RecordingRetentionControl() {
  const app = useApp(),
    client = useQueryClient(),
    heading = useId()
  // The profile of this visit, captured once. Requests never follow a later profile.
  const [visit] = useState(() => app.profile?.id ?? null)
  const profileNow = app.profile?.id ?? null
  const current = useRef(profileNow)
  const memory = `${visit}`
  const status = useQuery({
    queryKey: ['recording-retention-status', visit],
    queryFn: async () => readRetentionStatus(await api<unknown>(`${PATH}/status`, {}, visit!)),
    enabled: !!visit,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const proposals = useInfiniteQuery({
    queryKey: ['recording-retention-proposals', visit],
    initialPageParam: '',
    queryFn: async ({ pageParam }) =>
      readProposals(
        await api<unknown>(
          `${PATH}/proposals${pageParam ? `?cursor=${encodeURIComponent(pageParam)}` : ''}`,
          {},
          visit!,
        ),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: !!visit,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const [pending, setPendingState] = useState<Pending | null>(() => unresolved.get(memory) ?? null)
  const [busy, setBusy] = useState<Control | null>(null)
  const [acks, setAcks] = useState({ main: false, unwatched: false, automaticHide: false })
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [configuring, setConfiguring] = useState(false)
  const [openProposal, setOpenProposal] = useState<string | null>(null)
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
    remember(memory, value)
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
    void proposals.refetch().catch(() => {})
    void client.invalidateQueries({
      predicate: (q) => q.queryKey[0] === 'recording-retention-proposal' && q.queryKey[1] === visit,
    })
  }
  const post = (path: string, body: string) =>
    api<unknown>(`${PATH}/${path}`, { method: 'POST', body }, visit)

  const prepare = (control: Control, work: () => Promise<Open>) =>
    guard(control, async () => {
      try {
        const open = await work()
        if (!live()) return
        setAcks({ main: false, unwatched: false, automaticHide: false })
        setPending({ open, sent: null, unknown: false })
      } catch (e) {
        if (!live()) return
        setError(
          uncertain(e)
            ? 'Lantern could not prepare the review. Nothing was applied; try again.'
            : (e as Error).message,
        )
        if (e instanceof ApiError && e.status === 409) reread()
      }
    })
  const reviewPolicy = (body: Record<string, unknown>, control: Control) =>
    prepare(control, async () => ({
      kind: 'policy',
      review: readPolicyReview(await post('policy-previews', JSON.stringify(body))),
    }))
  const reviewHide = (proposalId: string, items: RecordingRetentionItem[]) =>
    prepare('hide', async () => ({
      kind: 'hide',
      review: readReview(
        await post(
          'review-previews',
          JSON.stringify({
            proposalId,
            items: items.map((i) => ({ id: i.recordingId, revision: i.revision })),
          }),
        ),
      ),
    }))
  // Dismissal is reviewed locally first; nothing is sent until it is confirmed.
  const reviewDismiss = (proposalId: string, items: string[] | null) => {
    if (inFlight.current || !live()) return
    setError('')
    setNotice('')
    setAcks({ main: false, unwatched: false, automaticHide: false })
    setPending({ open: { kind: 'dismiss', proposalId, items }, sent: null, unknown: false })
  }
  /** Builds the exact write once; a retry resends `sent` byte for byte. */
  const exact = (open: Open): Sent =>
    open.kind === 'policy'
      ? {
          path: `policy-previews/${open.review.id}/confirm`,
          body: JSON.stringify({
            digest: open.review.digest,
            acknowledge: true,
            ...(open.review.requires.unwatched ? { unwatched: true } : {}),
            ...(open.review.requires.automaticHide ? { automaticHide: true } : {}),
          }),
        }
      : open.kind === 'hide'
        ? {
            path: `review-previews/${open.review.id}/confirm`,
            body: JSON.stringify({ digest: open.review.digest, acknowledge: true }),
          }
        : {
            path: `proposals/${open.proposalId}/dismiss`,
            body: JSON.stringify({
              ...(open.items ? { items: open.items } : {}),
              acknowledge: true,
            }),
          }
  const done = (text: string) => {
    setPending(null)
    setNotice(text)
    setAcks({ main: false, unwatched: false, automaticHide: false })
    reread()
    // Recording pages follow a hide on their next read.
    void client.invalidateQueries({
      predicate: (q) =>
        (q.queryKey[0] === 'recording' || q.queryKey[0] === 'recordings') &&
        q.queryKey[1] === visit,
    })
  }
  const confirm = (target: Pending, retry: boolean) =>
    guard('confirm', async () => {
      const sent = target.sent ?? exact(target.open)
      try {
        const answer = await post(sent.path, sent.body)
        const text =
          target.open.kind === 'policy'
            ? policyReceiptText(readPolicyReceipt(answer))
            : target.open.kind === 'hide'
              ? hideReceiptText(readReceipt(answer))
              : (() => {
                  const d = readDismissal(answer)
                  return d.replayed
                    ? 'These recordings were already decided; nothing changed.'
                    : `Dismissed ${d.dismissed} proposed recordings. Nothing was hidden; they are not proposed again under this policy.`
                })()
        if (!live()) return
        done(text)
      } catch (e) {
        if (uncertain(e)) {
          const value = { open: target.open, sent, unknown: true }
          remember(memory, value)
          if (!live()) return
          setPendingState(value)
          setError(retry ? 'Lantern still did not confirm this.' : '')
        } else if (!live()) return
        else if (retry) setError(refusedRetry((e as Error).message))
        else {
          // A definite refusal: nothing was applied.
          setPending(null)
          setError((e as Error).message)
          reread()
        }
      }
    })
  /** Reads the exact review's own state; only a definite answer resolves an unknown. */
  const checkState = (target: Pending) =>
    guard('check', async () => {
      try {
        const open = target.open
        if (open.kind === 'policy') {
          const state = (await api<unknown>(
            `${PATH}/policy-previews/${open.review.id}`,
            {},
            visit,
          )) as RecordingRetentionPolicyReviewState
          check(
            !!state && typeof state.confirmed === 'boolean' && typeof state.expired === 'boolean',
          )
          if (!live()) return
          if (state.confirmed) done('That settings change was applied.')
          else if (state.expired)
            done('That settings change was not applied, and its review expired.')
          else setError('Lantern has not applied it yet. You can send this exact request again.')
        } else if (open.kind === 'hide') {
          const state = (await api<unknown>(
            `${PATH}/reviews/${open.review.id}`,
            {},
            visit,
          )) as RecordingRetentionReviewState
          check(
            !!state && typeof state.confirmed === 'boolean' && typeof state.expired === 'boolean',
          )
          if (!live()) return
          if (state.confirmed && state.receipt) done(hideReceiptText(readReceipt(state.receipt)))
          else if (state.expired) done('That hide was not applied, and its review expired.')
          else setError('Lantern has not applied it yet. You can send this exact request again.')
        } else {
          const items = new Map<string, RecordingRetentionItem>(),
            cursors = new Set<string>()
          let cursor: string | null = null,
            total: number | null = null
          // A proposal is bounded to 64 exact members. Re-read every page;
          // loaded UI pages and an absent selected id cannot prove a result.
          for (let page = 0; page < Math.ceil(LIMITS.proposalItems / LIMITS.itemPage); page++) {
            const detail = readDetail(
              await api<unknown>(
                `${PATH}/proposals/${open.proposalId}${cursor === null ? '' : `?cursor=${encodeURIComponent(cursor)}`}`,
                {},
                visit,
              ),
              open.proposalId,
            )
            if (!live()) return
            check(
              Number.isSafeInteger(detail.proposal.items) &&
                detail.proposal.items > 0 &&
                detail.proposal.items <= LIMITS.proposalItems,
            )
            if (total === null) total = detail.proposal.items
            check(detail.proposal.items === total && detail.items.length <= LIMITS.itemPage)
            for (const item of detail.items) {
              check(
                HEX32.test(item.recordingId) &&
                  !items.has(item.recordingId) &&
                  ['pending', 'dismissed', 'hidden', 'restored'].includes(item.state),
              )
              items.set(item.recordingId, item)
            }
            cursor = detail.nextCursor
            if (cursor === null) break
            check(typeof cursor === 'string' && /^\d{1,4}$/.test(cursor) && !cursors.has(cursor))
            cursors.add(cursor)
          }
          check(cursor === null && items.size === total)
          const named = open.items ? open.items.map((id) => items.get(id)) : [...items.values()]
          check(named.length > 0 && named.every((i) => i !== undefined))
          if (named.every((i) => i!.state !== 'pending'))
            done('Those recordings are no longer waiting for a decision.')
          else
            setError(
              'Some recordings still wait for a decision. You can send this exact request again.',
            )
        }
      } catch {
        if (!live()) return
        setError('Lantern could not check it. Whether it was applied is still unconfirmed.')
      }
    })
  const close = () => {
    if (busy || pending?.unknown) return
    setPending(null)
  }
  const lock = (control: Control) => ({
    disabled: busy !== null && busy !== control,
    'aria-disabled': busy !== null ? true : undefined,
  })
  // A failed reread is shown as unreadable, never as an older answer.
  const s = status.isError ? undefined : status.data
  const unknown = !!pending?.unknown
  const list = proposals.isError
    ? null
    : Array.from(
        new Map(
          (proposals.data?.pages ?? []).flatMap((p) => p.proposals).map((p) => [p.id, p]),
        ).values(),
      )

  return (
    <section className="settings-section" aria-labelledby={heading}>
      <h2 id={heading}>
        <Archive size={16} aria-hidden="true" /> Recording retention
      </h2>
      <p className="field-hint">
        Off unless you confirm a policy. It proposes recordings, or hides completed ones when you
        explicitly allow it. Hiding keeps every file and all history; recovery is a separate review
        on each recording. Retention never deletes media.
      </p>
      <div className="settings-card">
        <div className="setting-row" role="group" aria-label="Recording retention status">
          <div>
            {unknown ? (
              <p role="status">
                The outcome of your last retention change is unconfirmed, so the current state is
                not shown as settled.
              </p>
            ) : status.isPending ? (
              <p role="status">Checking recording retention…</p>
            ) : !s ? (
              <p role="alert">
                Lantern could not read recording retention, so it is not known whether it is on.{' '}
                {status.error?.message}
              </p>
            ) : (
              <ul aria-label="Current recording retention status">
                {statusLines(s).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            )}
            {notice ? <p role="status">{notice}</p> : null}
            {error && !pending ? (
              <p className="form-error" role="alert">
                {error}
              </p>
            ) : null}
            <div className="inbox-actions">
              {s && !unknown ? (
                <>
                  <button
                    type="button"
                    className="button secondary compact"
                    {...lock('policy')}
                    aria-expanded={configuring}
                    onClick={() => setConfiguring((value) => !value)}
                  >
                    {s.policy.state === 'off' ? 'Set up a retention policy' : 'Change the policy'}
                  </button>
                  {s.policy.state !== 'off' ? (
                    <button
                      type="button"
                      className="button secondary compact"
                      {...lock('disable')}
                      onClick={() =>
                        void reviewPolicy(
                          { action: 'disable', expectedRevision: s.policy.revision },
                          'disable',
                        )
                      }
                    >
                      {busy === 'disable' ? 'Preparing review…' : 'Review turning retention off'}
                    </button>
                  ) : null}
                </>
              ) : null}
              <button
                type="button"
                className="button secondary compact"
                {...lock('reload')}
                onClick={() =>
                  void guard('reload', async () => {
                    const next = await status.refetch()
                    if (live() && (next.isError || !next.data))
                      setError('Lantern could not read recording retention. Try again.')
                  })
                }
              >
                {busy === 'reload' ? 'Reloading…' : 'Reload retention status'}
              </button>
            </div>
          </div>
        </div>
        {s && configuring && !unknown ? (
          <PolicyForm
            visit={visit}
            status={s}
            busy={busy}
            onReview={(body) => void reviewPolicy(body, 'policy')}
          />
        ) : null}
      </div>
      <h3>Retention proposals</h3>
      {proposals.isPending ? (
        <p role="status">Loading proposals…</p>
      ) : !list ? (
        <p role="alert">Lantern could not read the proposals. {proposals.error?.message}</p>
      ) : list.length === 0 ? (
        <p className="field-hint">No proposals yet.</p>
      ) : (
        <ul className="settings-card" aria-label="Retention proposals">
          {list.map((p) => (
            <li key={p.id}>
              <ProposalSummary proposal={p} />
              <button
                type="button"
                className="button secondary compact"
                aria-expanded={openProposal === p.id}
                {...lock('hide')}
                onClick={() => setOpenProposal((value) => (value === p.id ? null : p.id))}
              >
                {openProposal === p.id ? 'Close proposal' : 'Open proposal'}
              </button>
              {openProposal === p.id ? (
                <ProposalDetail
                  visit={visit}
                  proposal={p}
                  busy={busy}
                  locked={unknown}
                  onHide={(items) => void reviewHide(p.id, items)}
                  onDismiss={(items) => reviewDismiss(p.id, items)}
                />
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {proposals.hasNextPage ? (
        <button
          type="button"
          className="button secondary compact"
          disabled={proposals.isFetchingNextPage}
          onClick={() => void proposals.fetchNextPage()}
        >
          {proposals.isFetchingNextPage ? 'Loading proposals…' : 'Show older proposals'}
        </button>
      ) : null}
      {pending ? (
        <RetentionReview
          pending={pending}
          acks={acks}
          busy={busy}
          error={error}
          onAck={(key, value) => setAcks((a) => ({ ...a, [key]: value }))}
          onConfirm={() => void confirm(pending, pending.unknown)}
          onCheck={() => void checkState(pending)}
          onClose={close}
        />
      ) : null}
    </section>
  )
}

function ProposalSummary({ proposal: p }: { proposal: RecordingRetentionProposal }) {
  return (
    <p>
      Proposed {local(p.createdAt)} · {BASIS_TEXT[p.basis]} · {p.items} recordings, {p.undecided}{' '}
      waiting
      {p.state !== 'pending'
        ? ` · ${p.state === 'restored' ? 'closed by a restore' : p.state}`
        : p.superseded
          ? ' · the policy changed since; it can only be dismissed'
          : ''}
    </p>
  )
}

function PolicyForm({
  visit,
  status,
  busy,
  onReview,
}: {
  visit: string
  status: RecordingRetentionStatus
  busy: Control | null
  onReview: (body: Record<string, unknown>) => void
}) {
  const p = status.policy
  const [owners, setOwners] = useState<string[]>(() => p.owners.map((o) => o.id))
  const [basis, setBasis] = useState<RecordingRetentionBasis>(p.basis ?? 'completion')
  const [mode, setMode] = useState<RecordingRetentionMode>(p.mode ?? 'propose')
  const [days, setDays] = useState(String(p.days ?? 90))
  const ids = useId()
  const choices = useInfiniteQuery({
    queryKey: ['recording-retention-owners', visit],
    initialPageParam: '',
    queryFn: async ({ pageParam }) =>
      readOwners(
        await api<unknown>(
          `${PATH}/owners${pageParam ? `?cursor=${encodeURIComponent(pageParam)}` : ''}`,
          {},
          visit,
        ),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const number = Number(days)
  const valid =
    owners.length > 0 &&
    owners.length <= LIMITS.owners &&
    Number.isInteger(number) &&
    number >= LIMITS.days.min &&
    number <= LIMITS.days.max
  // Age only proposes; derived during render rather than synchronised in an effect.
  const effectiveMode: RecordingRetentionMode = basis === 'age' ? 'propose' : mode
  const all = (choices.data?.pages ?? []).flatMap((page) => page.owners)
  return (
    <form
      className="setting-row"
      aria-label="Recording retention policy"
      onSubmit={(e) => {
        e.preventDefault()
        if (!valid || busy) return
        onReview({
          action: 'configure',
          expectedRevision: p.revision,
          basis,
          days: number,
          mode: effectiveMode,
          owners,
        })
      }}
    >
      <fieldset>
        <legend>Recording owners (choose 1–{LIMITS.owners})</legend>
        {choices.isPending ? (
          <p role="status">Loading profiles…</p>
        ) : choices.isError ? (
          <p role="alert">Lantern could not read the profiles. {choices.error?.message}</p>
        ) : (
          all.map((o) => (
            <label className="toggle-row" key={o.id}>
              <input
                type="checkbox"
                checked={owners.includes(o.id)}
                disabled={!owners.includes(o.id) && owners.length >= LIMITS.owners}
                onChange={(e) =>
                  setOwners((list) =>
                    e.target.checked ? [...list, o.id] : list.filter((x) => x !== o.id),
                  )
                }
              />
              {o.name} ({o.accountName})
            </label>
          ))
        )}
        {choices.hasNextPage ? (
          <button
            type="button"
            className="button secondary compact"
            disabled={choices.isFetchingNextPage}
            onClick={() => void choices.fetchNextPage()}
          >
            Show more profiles
          </button>
        ) : null}
      </fieldset>
      <fieldset>
        <legend>Basis</legend>
        <label className="toggle-row">
          <input
            type="radio"
            name={`${ids}-basis`}
            checked={basis === 'completion'}
            onChange={() => setBasis('completion')}
          />
          The owner completed it (positive completed progress only)
        </label>
        <label className="toggle-row">
          <input
            type="radio"
            name={`${ids}-basis`}
            checked={basis === 'age'}
            onChange={() => setBasis('age')}
          />
          It is older than the period — this includes unwatched recordings
        </label>
      </fieldset>
      <label>
        Period in whole days ({LIMITS.days.min}–{LIMITS.days.max})
        <input
          type="number"
          min={LIMITS.days.min}
          max={LIMITS.days.max}
          step={1}
          value={days}
          onChange={(e) => setDays(e.target.value)}
          required
        />
      </label>
      <fieldset>
        <legend>What happens to eligible recordings</legend>
        <label className="toggle-row">
          <input
            type="radio"
            name={`${ids}-mode`}
            checked={effectiveMode === 'propose'}
            onChange={() => setMode('propose')}
          />
          Propose them for my review
        </label>
        <label className="toggle-row">
          <input
            type="radio"
            name={`${ids}-mode`}
            checked={effectiveMode === 'hide'}
            disabled={basis === 'age'}
            onChange={() => setMode('hide')}
          />
          Hide them automatically (completion basis only; metadata only)
        </label>
        {basis === 'age' ? (
          <p className="field-hint">The age basis only creates proposals.</p>
        ) : null}
      </fieldset>
      <button
        type="submit"
        className="button secondary compact"
        disabled={!valid || (busy !== null && busy !== 'policy')}
        aria-disabled={busy !== null ? true : undefined}
      >
        {busy === 'policy' ? 'Preparing review…' : 'Review this policy'}
      </button>
    </form>
  )
}

function ProposalDetail({
  visit,
  proposal,
  busy,
  locked,
  onHide,
  onDismiss,
}: {
  visit: string
  proposal: RecordingRetentionProposal
  busy: Control | null
  locked: boolean
  onHide: (items: RecordingRetentionItem[]) => void
  onDismiss: (items: string[] | null) => void
}) {
  const detail = useInfiniteQuery({
    queryKey: ['recording-retention-proposal', visit, proposal.id],
    initialPageParam: '',
    queryFn: async ({ pageParam }) =>
      readDetail(
        await api<unknown>(
          `${PATH}/proposals/${proposal.id}${pageParam ? `?cursor=${encodeURIComponent(pageParam)}` : ''}`,
          {},
          visit,
        ),
        proposal.id,
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    // Eligibility is current facts: never show a cached answer from an earlier visit.
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const [selected, setSelected] = useState<string[]>([])
  if (detail.isPending) return <p role="status">Loading proposed recordings…</p>
  if (detail.isError)
    return <p role="alert">Lantern could not read this proposal. {detail.error?.message}</p>
  const items = Array.from(
    new Map(detail.data.pages.flatMap((p) => p.items).map((i) => [i.recordingId, i])).values(),
  )
  // Selection is derived against the current answer; stale ids drop out.
  const chosen = items.filter((i) => selected.includes(i.recordingId) && i.eligible)
  const disabled = locked || busy !== null
  return (
    <div>
      <ul aria-label="Proposed recordings">
        {items.map((i) => (
          <li key={i.recordingId}>
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={selected.includes(i.recordingId)}
                disabled={
                  !i.eligible ||
                  (!selected.includes(i.recordingId) && chosen.length >= LIMITS.batch)
                }
                onChange={(e) =>
                  setSelected((list) =>
                    e.target.checked
                      ? [...list, i.recordingId]
                      : list.filter((x) => x !== i.recordingId),
                  )
                }
              />
              {i.title} · {i.ownerName} · {i.state === 'pending' ? `media ${i.media}` : i.state}
            </label>{' '}
            <Link to="/recording/$id" params={{ id: i.recordingId }}>
              Recording details and recovery
            </Link>
            {!i.eligible && i.state === 'pending' ? (
              <small>
                {' '}
                Not eligible now: {i.reasons.map((r) => recordingRetentionReasonText[r]).join(' ')}
              </small>
            ) : null}
          </li>
        ))}
      </ul>
      {detail.hasNextPage ? (
        <button
          type="button"
          className="button secondary compact"
          disabled={detail.isFetchingNextPage}
          onClick={() => void detail.fetchNextPage()}
        >
          Show more proposed recordings
        </button>
      ) : null}
      <div className="inbox-actions">
        <button
          type="button"
          className="button secondary compact"
          disabled={disabled || chosen.length === 0}
          onClick={() => onHide(chosen)}
        >
          {busy === 'hide'
            ? 'Preparing review…'
            : `Review hiding selected (${chosen.length} of up to ${LIMITS.batch})`}
        </button>
        <button
          type="button"
          className="button secondary compact"
          disabled={disabled || selected.length === 0}
          onClick={() => onDismiss(selected.slice(0, LIMITS.dismissItems))}
        >
          Dismiss selected
        </button>
        <button
          type="button"
          className="button secondary compact"
          disabled={disabled || proposal.undecided === 0}
          onClick={() => onDismiss(null)}
        >
          Dismiss every waiting recording
        </button>
      </div>
    </div>
  )
}

const SAFE = {
  policy: 'Keep current policy',
  hide: 'Keep media available',
  dismiss: 'Keep proposal',
}
function RetentionReview({
  pending,
  acks,
  busy,
  error,
  onAck,
  onConfirm,
  onCheck,
  onClose,
}: {
  pending: Pending
  acks: { main: boolean; unwatched: boolean; automaticHide: boolean }
  busy: Control | null
  error: string
  onAck: (key: 'main' | 'unwatched' | 'automaticHide', value: boolean) => void
  onConfirm: () => void
  onCheck: () => void
  onClose: () => void
}) {
  const safe = useRef<HTMLButtonElement>(null),
    retry = useRef<HTMLButtonElement>(null)
  const { open, unknown } = pending
  const dismissible = busy === null && !unknown
  const requires = open.kind === 'policy' ? open.review.requires : null
  const ready =
    unknown ||
    (acks.main &&
      (!requires?.unwatched || acks.unwatched) &&
      (!requires?.automaticHide || acks.automaticHide))
  const title =
    open.kind === 'policy'
      ? open.review.action === 'configure'
        ? 'Review this recording retention policy'
        : 'Review turning recording retention off'
      : open.kind === 'hide'
        ? 'Review hiding proposed recordings'
        : 'Review dismissing proposed recordings'
  const label =
    open.kind === 'policy'
      ? open.review.action === 'configure'
        ? 'Confirm policy'
        : 'Turn retention off'
      : open.kind === 'hide'
        ? 'Hide media'
        : 'Dismiss'
  return (
    <Modal
      title={title}
      onClose={dismissible ? onClose : () => {}}
      dismissible={dismissible}
      // Safe choice first and focused; an unknown result focuses the exact retry instead.
      initialFocusRef={unknown ? retry : safe}
    >
      {open.kind === 'policy' ? (
        <ul aria-label="What this policy does">
          {open.review.lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : open.kind === 'hide' ? (
        <>
          <p>{open.review.explanation}</p>
          <ul aria-label="Recordings in this review">
            {open.review.items.map((item) => (
              <li key={item.recordingId}>
                {item.title} · {item.ownerName} ·{' '}
                {item.basis === 'age'
                  ? `ended ${day(item.basisAt)} (may be unwatched)`
                  : `completed by its owner ${day(item.basisAt)}`}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p>
          Dismiss {open.items ? `${open.items.length} selected` : 'every waiting'} recording
          {open.items?.length === 1 ? '' : 's'}. Nothing is hidden or deleted. They are not proposed
          again under this policy; a new policy review can propose them again.
        </p>
      )}
      {open.kind !== 'dismiss' ? (
        <p className="field-hint">This review expires at {local(open.review.expiresAt)}.</p>
      ) : null}
      <label className="toggle-row">
        <input
          type="checkbox"
          checked={unknown || acks.main}
          disabled={busy !== null || unknown}
          onChange={(e) => onAck('main', e.target.checked)}
        />
        {open.kind === 'hide'
          ? 'I understand that everyone loses playback of this media until a separate recovery review.'
          : open.kind === 'dismiss'
            ? 'I understand that these recordings are not proposed again under this policy.'
            : 'I understand what this policy changes on this server.'}
      </label>
      {requires?.unwatched ? (
        <label className="toggle-row">
          <input
            type="checkbox"
            checked={unknown || acks.unwatched}
            disabled={busy !== null || unknown}
            onChange={(e) => onAck('unwatched', e.target.checked)}
          />
          I understand this includes recordings nobody has watched.
        </label>
      ) : null}
      {requires?.automaticHide ? (
        <label className="toggle-row">
          <input
            type="checkbox"
            checked={unknown || acks.automaticHide}
            disabled={busy !== null || unknown}
            onChange={(e) => onAck('automaticHide', e.target.checked)}
          />
          I allow automatic hiding of completed recordings without a review of each one.
        </label>
      ) : null}
      {unknown ? (
        <div role="alert">
          <p>{UNKNOWN_TEXT}</p>
          <button
            type="button"
            className="button secondary compact"
            disabled={busy !== null && busy !== 'check'}
            aria-disabled={busy !== null ? true : undefined}
            onClick={onCheck}
          >
            {busy === 'check' ? 'Checking…' : 'Check whether it was applied'}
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
          disabled={!ready || (busy !== null && busy !== 'confirm')}
          aria-disabled={busy !== null ? true : undefined}
          onClick={() => {
            if (!busy && ready) onConfirm()
          }}
        >
          {busy === 'confirm' ? 'Sending…' : unknown ? 'Send this exact request again' : label}
        </button>
      </div>
    </Modal>
  )
}
