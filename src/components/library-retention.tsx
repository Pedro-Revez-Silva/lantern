/**
 * Reviewed library retention for unrestricted native server administrators
 * (docs/library-retention.md). Web only; mounted in Automation beside, not
 * inside, the polled job list, so a list refresh never drops an open review
 * or an unknown result.
 *
 * Every request carries the profile captured when the section mounted; late
 * answers after unmount or a profile change are ignored. Only a validated
 * server answer changes what is shown, and an unreadable status never looks
 * like "off". Before a confirming write is sent, its EXACT request is recorded
 * for this tab and profile (memory and sessionStorage), so it survives
 * unmount, polling, profile switches and a tab reload. Only the authoritative
 * state of that exact review/proposal or an explicit identical retry settles
 * it; nothing is resent automatically, and a refused retry, a failed check or
 * a malformed answer leaves the outcome unknown. Retention never deletes media.
 */
import { useEffect, useId, useRef, useState } from 'react'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { Archive } from 'lucide-react'
import { ApiError, api, useApp } from '../lib/client'
import {
  LIBRARY_RETENTION_LIMITS as LIMITS,
  LIBRARY_RETENTION_PATH as PATH,
  LIBRARY_RETENTION_BASIS,
  libraryRetentionPolicyReasonText,
  libraryRetentionPrerequisiteText,
  libraryRetentionReasonText,
  type LibraryRetentionDismissal,
  type LibraryRetentionItem,
  type LibraryRetentionLibraryPage,
  type LibraryRetentionPolicyReceipt,
  type LibraryRetentionPolicyReview,
  type LibraryRetentionPolicyReviewState,
  type LibraryRetentionProposal,
  type LibraryRetentionProposalDetail,
  type LibraryRetentionProposalPage,
  type LibraryRetentionReceipt,
  type LibraryRetentionReview,
  type LibraryRetentionReviewState,
  type LibraryRetentionStatus,
} from '../lib/library-retention'
import { useNativeAdmin } from './media-keep'
import { Modal } from './ui'

const HEX32 = /^[a-f0-9]{32}$/,
  HEX64 = /^[a-f0-9]{64}$/
const STATES = ['off', 'active', 'paused']
const ITEM_STATES = ['pending', 'dismissed', 'quarantined', 'restored']
const OPERATION_STATES = [
  'claimed',
  'moving',
  'quarantined',
  'recovered',
  'purged',
  'not-moved',
  'partial',
  'conflict',
  'unknown',
  'interrupted',
]
const nonnegative = (n: number) => Number.isSafeInteger(n) && n >= 0
const libraryIds = (libraries: { id: string }[]) => libraries.map((l) => l.id).sort()
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const scopeFacts = (scope: LibraryRetentionPolicyReview['scope']) =>
  scope === null ? null : [scope.profiles, scope.households, scope.overflow]
/** No answer, a server failure or an unreadable answer: the write may or may not have applied. */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const local = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const size = (bytes: number) =>
  bytes >= 1e9
    ? `${(bytes / 1e9).toFixed(1)} GB`
    : bytes >= 1e6
      ? `${(bytes / 1e6).toFixed(1)} MB`
      : `${Math.max(0, Math.round(bytes / 1e3))} KB`

class Unreadable extends Error {
  constructor() {
    super('Lantern returned an answer this page could not read.')
  }
}
const check = (ok: boolean) => {
  if (!ok) throw new Unreadable()
}
export function readLibraryRetentionStatus(value: unknown): LibraryRetentionStatus {
  const s = value as LibraryRetentionStatus
  check(
    !!s &&
      !!s.policy &&
      STATES.includes(s.policy.state) &&
      Number.isSafeInteger(s.policy.revision) &&
      Array.isArray(s.policy.libraries) &&
      Array.isArray(s.prerequisites) &&
      !!s.scope &&
      Number.isSafeInteger(s.scope.profiles) &&
      !!s.pending &&
      Number.isSafeInteger(s.pending.items),
  )
  return s
}
function readPolicyReview(value: unknown): LibraryRetentionPolicyReview {
  const r = value as LibraryRetentionPolicyReview
  check(
    !!r &&
      HEX32.test(r.id) &&
      HEX64.test(r.digest) &&
      ['configure', 'disable'].includes(r.action) &&
      Array.isArray(r.lines),
  )
  return r
}
function readPolicyReceipt(
  value: unknown,
  expected: LibraryRetentionPolicyReview,
): LibraryRetentionPolicyReceipt {
  const r = value as LibraryRetentionPolicyReceipt
  check(
    !!r &&
      r.reviewId === expected.id &&
      r.reviewDigest === expected.digest &&
      r.action === expected.action &&
      r.appliedRevision === expected.revision + 1 &&
      typeof r.replayed === 'boolean' &&
      typeof r.superseded === 'boolean' &&
      !!r.policy &&
      STATES.includes(r.policy.state) &&
      nonnegative(r.policy.revision) &&
      r.policy.revision >= r.appliedRevision &&
      r.superseded === (r.policy.revision !== r.appliedRevision),
  )
  if (!r.superseded) {
    check(r.policy.state === (expected.action === 'configure' ? 'active' : 'off'))
    if (expected.action === 'configure')
      check(
        r.policy.basis === expected.basis &&
          r.policy.days === expected.days &&
          r.policy.mode === expected.mode &&
          Array.isArray(r.policy.libraries) &&
          equal(libraryIds(r.policy.libraries), libraryIds(expected.libraries)) &&
          equal(scopeFacts(r.policy.scope), scopeFacts(expected.scope)),
      )
  }
  return r
}
function readReview(value: unknown): LibraryRetentionReview {
  const r = value as LibraryRetentionReview
  check(
    !!r &&
      HEX32.test(r.id) &&
      HEX64.test(r.digest) &&
      Array.isArray(r.groups) &&
      r.groups.length > 0 &&
      !!r.quarantine &&
      Array.isArray(r.quarantine.files) &&
      Array.isArray(r.basis) &&
      Number.isSafeInteger(r.expiresAt),
  )
  return r
}
function readReceipt(value: unknown, expected: LibraryRetentionReview): LibraryRetentionReceipt {
  const r = value as LibraryRetentionReceipt
  check(
    !!r &&
      r.reviewId === expected.id &&
      r.reviewDigest === expected.digest &&
      r.proposalId === expected.proposalId &&
      r.quarantineReviewId === expected.quarantine.id &&
      r.quarantineReviewDigest === expected.quarantine.digest &&
      typeof r.replayed === 'boolean' &&
      !!r.quarantine &&
      r.quarantine.replayed === r.replayed &&
      !!r.quarantine.operation &&
      HEX32.test(r.quarantine.operation.id) &&
      OPERATION_STATES.includes(r.quarantine.currentState) &&
      r.quarantine.currentState === r.quarantine.operation.state,
  )
  const op = r.quarantine.operation
  const files = (list: typeof expected.quarantine.files) =>
    list
      .map((f) => [f.id, f.titleId, f.libraryId, f.bytes])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  check(
    op.action === 'quarantine' &&
      op.libraryId === expected.quarantine.libraryId &&
      op.fromOperationId === null &&
      Array.isArray(op.files) &&
      equal(files(op.files), files(expected.quarantine.files)) &&
      !!op.entries &&
      op.entries.total === expected.quarantine.entries &&
      [op.entries.total, op.entries.moved, op.entries.original, op.entries.unknown].every(
        nonnegative,
      ) &&
      // A refusal before journal intent has no observed entry rows. Those
      // entries remain unattempted; their absence cannot prove a location.
      op.entries.moved + op.entries.original + op.entries.unknown <= op.entries.total,
  )
  return r
}

function checkPolicyReview(value: unknown, expected: LibraryRetentionPolicyReview) {
  const r = readPolicyReview(value)
  check(
    r.id === expected.id &&
      r.digest === expected.digest &&
      r.action === expected.action &&
      r.revision === expected.revision &&
      r.basis === expected.basis &&
      r.days === expected.days &&
      r.mode === expected.mode &&
      r.expiresAt === expected.expiresAt &&
      Array.isArray(r.libraries) &&
      equal(libraryIds(r.libraries), libraryIds(expected.libraries)) &&
      equal(scopeFacts(r.scope), scopeFacts(expected.scope)),
  )
}
function checkMoveReview(value: unknown, expected: LibraryRetentionReview) {
  const r = readReview(value)
  const groups = (review: LibraryRetentionReview) =>
    review.groups.map((g) => [g.groupId, g.fileIds, g.titles, g.profiles])
  check(
    r.id === expected.id &&
      r.digest === expected.digest &&
      r.proposalId === expected.proposalId &&
      r.policyRevision === expected.policyRevision &&
      r.days === expected.days &&
      r.expiresAt === expected.expiresAt &&
      equal(groups(r), groups(expected)) &&
      r.quarantine.id === expected.quarantine.id &&
      r.quarantine.digest === expected.quarantine.digest,
  )
}
function readDismissal(value: unknown): LibraryRetentionDismissal {
  const r = value as LibraryRetentionDismissal
  check(!!r && !!r.proposal && HEX32.test(r.proposal.id) && Number.isSafeInteger(r.dismissed))
  return r
}
function readLibraries(value: unknown): LibraryRetentionLibraryPage {
  const r = value as LibraryRetentionLibraryPage
  check(!!r && Array.isArray(r.libraries))
  return r
}
function readProposals(value: unknown): LibraryRetentionProposalPage {
  const r = value as LibraryRetentionProposalPage
  check(!!r && Array.isArray(r.proposals))
  return r
}
function readDetail(value: unknown, proposal: string): LibraryRetentionProposalDetail {
  const r = value as LibraryRetentionProposalDetail
  check(!!r && !!r.proposal && r.proposal.id === proposal && Array.isArray(r.items))
  return r
}

export function libraryStatusLines(s: LibraryRetentionStatus) {
  const p = s.policy
  const lines: string[] = []
  if (p.state === 'off') lines.push('Library retention is off.')
  else
    lines.push(
      `${p.state === 'active' ? 'Library retention is on' : 'Library retention is paused'}: proposing files in ${p.libraries
        .map((l) => l.name)
        .join(
          ', ',
        )} that every enabled profile able to see them completed more than ${p.days} days ago. Nothing moves without your review of each batch.`,
    )
  if (p.reason && p.reason !== 'configured')
    lines.push(libraryRetentionPolicyReasonText[p.reason] ?? '')
  if (p.state === 'paused')
    lines.push('It stays paused until you review and confirm a policy again.')
  lines.push(
    s.scope.overflow
      ? `There are more than ${LIMITS.participants} enabled profiles; retention cannot evaluate them all.`
      : `${s.scope.profiles} enabled profiles in ${s.scope.households} households currently take part.`,
  )
  for (const r of s.prerequisites)
    lines.push(`Needed first: ${libraryRetentionPrerequisiteText[r]}`)
  if (s.lastPass)
    lines.push(
      `Last check ${local(s.lastPass.at)}: ${
        s.lastPass.outcome === 'complete'
          ? 'every selected library was checked'
          : s.lastPass.outcome === 'more'
            ? 'more files remain and are checked soon'
            : s.lastPass.outcome === 'capped'
              ? 'paused at the proposal limit until you decide on proposals'
              : s.lastPass.outcome === 'waiting'
                ? 'waiting for the prerequisites above'
                : `stopped (${s.lastPass.outcome})`
      }. Checked ${s.lastPass.examined} catalogue files in that check (not a library total), proposed ${s.lastPass.proposed}, refused ${s.lastPass.refused} on recheck.`,
    )
  if (s.pending.items > 0 || s.pending.capped)
    lines.push(
      `${s.pending.items} proposed file groups wait for a decision${s.pending.capped ? ' (the limit is reached; new proposals wait)' : ''}.`,
    )
  return lines.filter(Boolean)
}
export function libraryPolicyReceiptText(r: LibraryRetentionPolicyReceipt) {
  const base = r.replayed
    ? 'This settings change was already applied; nothing was applied again.'
    : r.action === 'configure'
      ? 'Library retention is on with the reviewed policy. It only proposes.'
      : 'Library retention is off. Moved files stay in recovery storage until recovered.'
  return r.superseded ? `${base} A newer settings decision has since replaced it.` : base
}
const OPERATION_TEXT: Record<string, string> = {
  claimed: 'prepared; nothing has moved yet',
  moving: 'moving now',
  quarantined: 'moved to private recovery storage',
  recovered: 'recovered to the original locations',
  'not-moved': 'nothing moved',
  partial: 'only some files moved (nothing was rolled back)',
  conflict: 'a location was occupied; nothing was replaced',
  unknown: 'Lantern could not confirm where every file is; they stay unavailable and protected',
  interrupted: 'interrupted; review reconciliation in Library recovery',
  purged: 'permanently removed by a separate purge review',
}
export function libraryMoveReceiptText(r: LibraryRetentionReceipt) {
  const op = r.quarantine.operation
  const state = OPERATION_TEXT[r.quarantine.currentState] ?? r.quarantine.currentState
  return `${r.replayed ? 'This move was already confirmed; nothing ran again. ' : ''}Current state: ${state}. Nothing was deleted. Recovery is a separate review in Library recovery (operation ${op.id.slice(0, 8)}).`
}
export const LIBRARY_UNKNOWN_TEXT =
  'Lantern did not confirm whether this was applied. Sending this exact request again is safe: it is applied at most once and never undoes a later decision. You can also check its current state.'
const refusedRetry = (message: string) =>
  `That retry was refused: ${message} Lantern still has not confirmed whether the earlier attempt was applied. Check its state.`

type Open =
  | { kind: 'policy'; review: LibraryRetentionPolicyReview }
  | { kind: 'move'; review: LibraryRetentionReview }
  | { kind: 'dismiss'; proposalId: string; items: string[] | null }
/** The exact write: path and body are never rebuilt for a retry. */
type Sent = { path: string; body: string }
type Pending = { open: Open; sent: Sent | null; unknown: boolean }
const STORAGE = 'lantern:library-retention:pending:'
/**
 * Unknown outcomes for this tab, keyed by profile: in memory (bounded) and in
 * sessionStorage, so a reload of this tab still offers the exact retry/check.
 */
const unresolved = new Map<string, Pending>()
function validPending(value: unknown): Pending | null {
  const p = value as Pending
  if (
    !p ||
    !p.unknown ||
    !p.sent ||
    typeof p.sent.path !== 'string' ||
    typeof p.sent.body !== 'string'
  )
    return null
  const o = p.open
  if (!o || !['policy', 'move', 'dismiss'].includes(o.kind)) return null
  if (o.kind === 'dismiss') return HEX32.test(o.proposalId) ? p : null
  try {
    if (o.kind === 'policy') readPolicyReview(o.review)
    else readReview(o.review)
  } catch {
    return null
  }
  return p
}
function recall(key: string): Pending | null {
  const memory = unresolved.get(key)
  if (memory) return memory
  try {
    const raw = sessionStorage.getItem(STORAGE + key)
    return raw ? validPending(JSON.parse(raw)) : null
  } catch {
    return null
  }
}
const remember = (key: string, value: Pending | null) => {
  unresolved.delete(key)
  if (value?.unknown) {
    unresolved.set(key, value)
    if (unresolved.size > 16) unresolved.delete(unresolved.keys().next().value!)
  }
  try {
    if (value?.unknown) sessionStorage.setItem(STORAGE + key, JSON.stringify(value))
    else sessionStorage.removeItem(STORAGE + key)
  } catch {
    // Memory still holds it for this tab.
  }
}
/** Test hook: forget remembered unknown outcomes. */
export const resetLibraryRetentionMemory = () => {
  unresolved.clear()
  try {
    for (const key of Object.keys(sessionStorage))
      if (key.startsWith(STORAGE)) sessionStorage.removeItem(key)
  } catch {}
}

type Control = 'policy' | 'disable' | 'move' | 'dismiss' | 'confirm' | 'check' | 'reload'

export function LibraryRetentionSection() {
  const admin = useNativeAdmin(),
    app = useApp()
  // Unknown, viewer, demo and age-limited profiles get no controls and send no requests.
  if (!admin || !app.profile || app.profile.ageLimit !== null) return null
  return <LibraryRetentionControl />
}

function LibraryRetentionControl() {
  const app = useApp(),
    client = useQueryClient(),
    heading = useId()
  // The profile of this visit, captured once. Requests never follow a later profile.
  const [visit] = useState(() => app.profile?.id ?? null)
  const profileNow = app.profile?.id ?? null
  const current = useRef(profileNow)
  const memory = `${visit}`
  const status = useQuery({
    queryKey: ['library-retention-status', visit],
    queryFn: async () =>
      readLibraryRetentionStatus(await api<unknown>(`${PATH}/status`, {}, visit!)),
    enabled: !!visit,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const proposals = useInfiniteQuery({
    queryKey: ['library-retention-proposals', visit],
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
  const [pending, setPendingState] = useState<Pending | null>(() => recall(memory))
  const [busy, setBusy] = useState<Control | null>(null)
  const [ack, setAck] = useState(false)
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
      predicate: (q) => q.queryKey[0] === 'library-retention-proposal' && q.queryKey[1] === visit,
    })
  }
  const post = (path: string, body: string) =>
    api<unknown>(`${PATH}/${path}`, { method: 'POST', body }, visit)

  const prepare = (control: Control, work: () => Promise<Open>) =>
    guard(control, async () => {
      try {
        const open = await work()
        if (!live()) return
        setAck(false)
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
  const reviewMove = (proposalId: string, items: LibraryRetentionItem[]) =>
    prepare('move', async () => ({
      kind: 'move',
      review: readReview(
        await post(
          'review-previews',
          JSON.stringify({
            proposalId,
            items: items.map((i) => ({ groupId: i.groupId, evidence: i.evidence })),
          }),
        ),
      ),
    }))
  // Dismissal is reviewed locally first; nothing is sent until it is confirmed.
  const reviewDismiss = (proposalId: string, items: string[] | null) => {
    if (inFlight.current || !live()) return
    setError('')
    setNotice('')
    setAck(false)
    setPending({ open: { kind: 'dismiss', proposalId, items }, sent: null, unknown: false })
  }
  /** Builds the exact write once; a retry resends `sent` byte for byte. */
  const exact = (open: Open): Sent =>
    open.kind === 'policy'
      ? {
          path: `policy-previews/${open.review.id}/confirm`,
          body: JSON.stringify({ digest: open.review.digest, acknowledge: true }),
        }
      : open.kind === 'move'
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
    setAck(false)
    reread()
    // Library recovery and catalogue pages follow a move on their next read.
    void client.invalidateQueries({
      predicate: (q) => typeof q.queryKey[0] === 'string' && q.queryKey[0].startsWith('library-'),
    })
  }
  const confirm = (target: Pending, retry: boolean) =>
    guard('confirm', async () => {
      const sent = target.sent ?? exact(target.open)
      // Recorded BEFORE sending: a lost reply, unmount, profile switch or tab
      // reload still finds this exact request and offers only retry or check.
      remember(memory, { open: target.open, sent, unknown: true })
      try {
        const answer = await post(sent.path, sent.body)
        const text =
          target.open.kind === 'policy'
            ? libraryPolicyReceiptText(readPolicyReceipt(answer, target.open.review))
            : target.open.kind === 'move'
              ? libraryMoveReceiptText(readReceipt(answer, target.open.review))
              : (() => {
                  const d = readDismissal(answer)
                  check(d.proposal.id === target.open.proposalId)
                  return d.replayed
                    ? 'These files were already decided; nothing changed.'
                    : `Dismissed ${d.dismissed} proposed file groups. Nothing moved; they are not proposed again under this policy.`
                })()
        // An authoritative answer settles it even after this view went away.
        remember(memory, null)
        if (!live()) return
        done(text)
      } catch (e) {
        if (uncertain(e)) {
          const value = { open: target.open, sent, unknown: true }
          remember(memory, value)
          if (!live()) return
          setPendingState(value)
          setError(retry ? 'Lantern still did not confirm this.' : '')
        } else if (retry) {
          // A refused retry never proves the first attempt failed.
          remember(memory, { open: target.open, sent, unknown: true })
          if (!live()) return
          setPendingState({ open: target.open, sent, unknown: true })
          setError(refusedRetry((e as Error).message))
        } else {
          // A definite refusal of the first attempt: nothing was applied.
          remember(memory, null)
          if (!live()) return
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
          )) as LibraryRetentionPolicyReviewState
          check(
            !!state &&
              typeof state.confirmed === 'boolean' &&
              typeof state.expired === 'boolean' &&
              !(state.confirmed && state.expired) &&
              state.appliedRevision === (state.confirmed ? open.review.revision + 1 : null),
          )
          checkPolicyReview(state.review, open.review)
          if (!live()) return
          if (state.confirmed) done('That settings change was applied.')
          else if (state.expired)
            done('That settings change was not applied, and its review expired.')
          else setError('Lantern has not applied it yet. You can send this exact request again.')
        } else if (open.kind === 'move') {
          const state = (await api<unknown>(
            `${PATH}/reviews/${open.review.id}`,
            {},
            visit,
          )) as LibraryRetentionReviewState
          check(
            !!state &&
              typeof state.confirmed === 'boolean' &&
              typeof state.expired === 'boolean' &&
              ['ready', 'attempting', 'applied', 'refused', 'abandoned'].includes(state.state) &&
              state.confirmed === (state.state === 'applied') &&
              !(state.confirmed && state.expired) &&
              (state.confirmed ? !!state.receipt : state.receipt === null),
          )
          checkMoveReview(state.review, open.review)
          const receipt = state.confirmed ? readReceipt(state.receipt, open.review) : null
          if (!live()) return
          if (receipt) done(libraryMoveReceiptText(receipt))
          else if (state.state === 'refused' || state.state === 'abandoned')
            done(`That move was not applied. ${state.refusal ?? ''}`.trim())
          else setError('Lantern has not applied it yet. You can send this exact request again.')
        } else {
          const items = new Map<string, LibraryRetentionItem>(),
            cursors = new Set<string>()
          let cursor: string | null = null,
            total: number | null = null
          // A proposal is bounded; re-read every page. Loaded UI pages and an
          // absent selected id can never prove a result.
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
                typeof item.groupId === 'string' &&
                  !items.has(item.groupId) &&
                  ITEM_STATES.includes(item.state),
              )
              items.set(item.groupId, item)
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
            done('Those files are no longer waiting for a decision.')
          else
            setError('Some files still wait for a decision. You can send this exact request again.')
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
        <Archive size={16} aria-hidden="true" /> Library retention
      </h2>
      <p className="field-hint">
        Off unless you confirm a policy. It only proposes library files that every enabled profile
        able to see them completed long enough ago. Nothing moves until you review a batch; moved
        files stay in private recovery storage with exact recovery. Retention never deletes media.
      </p>
      <div className="settings-card">
        <div className="setting-row" role="group" aria-label="Library retention status">
          <div>
            {unknown ? (
              <p role="status">
                The outcome of your last library retention change is unconfirmed, so the current
                state is not shown as settled.
              </p>
            ) : status.isPending ? (
              <p role="status">Checking library retention…</p>
            ) : !s ? (
              <p role="alert">
                Lantern could not read library retention, so it is not known whether it is on.{' '}
                {status.error?.message}
              </p>
            ) : (
              <ul aria-label="Current library retention status">
                {libraryStatusLines(s).map((line) => (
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
                    {s.policy.state === 'off' ? 'Set up library retention' : 'Change the policy'}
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
                      setError('Lantern could not read library retention. Try again.')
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
      <h3>Library retention proposals</h3>
      {proposals.isPending ? (
        <p role="status">Loading proposals…</p>
      ) : !list ? (
        <p role="alert">Lantern could not read the proposals. {proposals.error?.message}</p>
      ) : list.length === 0 ? (
        <p className="field-hint">No proposals yet.</p>
      ) : (
        <ul className="settings-card" aria-label="Library retention proposals">
          {list.map((p) => (
            <li key={p.id}>
              <ProposalSummary proposal={p} />
              <button
                type="button"
                className="button secondary compact"
                aria-expanded={openProposal === p.id}
                {...lock('move')}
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
                  onMove={(items) => void reviewMove(p.id, items)}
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
          ack={ack}
          busy={busy}
          error={error}
          onAck={setAck}
          onConfirm={() => void confirm(pending, pending.unknown)}
          onCheck={() => void checkState(pending)}
          onClose={close}
        />
      ) : null}
    </section>
  )
}

function ProposalSummary({ proposal: p }: { proposal: LibraryRetentionProposal }) {
  return (
    <p>
      Proposed {local(p.createdAt)} · {p.libraryName} · {p.items} file groups, {p.undecided} waiting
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
  status: LibraryRetentionStatus
  busy: Control | null
  onReview: (body: Record<string, unknown>) => void
}) {
  const p = status.policy
  const [libraries, setLibraries] = useState<string[]>(() => p.libraries.map((l) => l.id))
  const [days, setDays] = useState(String(p.days ?? LIMITS.days.draft))
  const choices = useInfiniteQuery({
    queryKey: ['library-retention-libraries', visit],
    initialPageParam: '',
    queryFn: async ({ pageParam }) =>
      readLibraries(
        await api<unknown>(
          `${PATH}/libraries${pageParam ? `?cursor=${encodeURIComponent(pageParam)}` : ''}`,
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
    libraries.length > 0 &&
    libraries.length <= LIMITS.libraries &&
    Number.isInteger(number) &&
    number >= LIMITS.days.min &&
    number <= LIMITS.days.max
  const all = (choices.data?.pages ?? []).flatMap((page) => page.libraries)
  return (
    <form
      className="setting-row"
      aria-label="Library retention policy"
      onSubmit={(e) => {
        e.preventDefault()
        if (!valid || busy) return
        onReview({
          action: 'configure',
          expectedRevision: p.revision,
          libraries,
          basis: LIBRARY_RETENTION_BASIS,
          days: number,
          mode: 'propose',
        })
      }}
    >
      <fieldset>
        <legend>Libraries (choose 1–{LIMITS.libraries})</legend>
        {choices.isPending ? (
          <p role="status">Loading libraries…</p>
        ) : choices.isError ? (
          <p role="alert">Lantern could not read the libraries. {choices.error?.message}</p>
        ) : (
          all.map((l) => (
            <label className="toggle-row" key={l.id}>
              <input
                type="checkbox"
                checked={libraries.includes(l.id)}
                disabled={
                  !l.recovery || (!libraries.includes(l.id) && libraries.length >= LIMITS.libraries)
                }
                onChange={(e) =>
                  setLibraries((list) =>
                    e.target.checked ? [...list, l.id] : list.filter((x) => x !== l.id),
                  )
                }
              />
              {l.name}
              {!l.recovery
                ? ' (no private recovery storage configured; not available)'
                : !l.online
                  ? ' (offline now)'
                  : ''}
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
            Show more libraries
          </button>
        ) : null}
      </fieldset>
      <p className="field-hint">
        Basis (fixed): every enabled profile that can see a file completed it. Missing, reset,
        partial or imported history makes a file not eligible. Mode (fixed): proposals only.
      </p>
      <label>
        Completed more than this many whole days ago ({LIMITS.days.min}–{LIMITS.days.max})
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
  onMove,
  onDismiss,
}: {
  visit: string
  proposal: LibraryRetentionProposal
  busy: Control | null
  locked: boolean
  onMove: (items: LibraryRetentionItem[]) => void
  onDismiss: (items: string[] | null) => void
}) {
  const detail = useInfiniteQuery({
    queryKey: ['library-retention-proposal', visit, proposal.id],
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
  if (detail.isPending) return <p role="status">Loading proposed files…</p>
  if (detail.isError)
    return <p role="alert">Lantern could not read this proposal. {detail.error?.message}</p>
  const items = Array.from(
    new Map(detail.data.pages.flatMap((p) => p.items).map((i) => [i.groupId, i])).values(),
  )
  // Selection is derived against the current answer; stale ids drop out.
  const chosen = items.filter((i) => selected.includes(i.groupId) && i.eligible)
  const files = chosen.reduce((n, i) => n + i.fileIds.length, 0)
  const disabled = locked || busy !== null
  return (
    <div>
      <ul aria-label="Proposed library files">
        {items.map((i) => {
          const isChosen = selected.includes(i.groupId)
          const wouldExceed =
            !isChosen &&
            (chosen.length >= LIMITS.batch || files + i.fileIds.length > LIMITS.batchFiles)
          return (
            <li key={i.groupId}>
              <label className="toggle-row">
                <input
                  type="checkbox"
                  checked={isChosen}
                  disabled={(!i.eligible && !isChosen) || wouldExceed}
                  onChange={(e) =>
                    setSelected((list) =>
                      e.target.checked ? [...list, i.groupId] : list.filter((x) => x !== i.groupId),
                    )
                  }
                />
                {i.titles.join(', ') || 'Unavailable title'} ·{' '}
                {i.fileIds.length === 1 ? '1 file' : `${i.fileIds.length} linked files`} ·{' '}
                {i.state === 'pending'
                  ? `${i.profiles} profiles can see it`
                  : i.state === 'quarantined'
                    ? 'moved to recovery storage'
                    : i.state}
              </label>
              {i.operationId ? (
                <small>
                  {' '}
                  Recover it from Library recovery (operation {i.operationId.slice(0, 8)}).
                </small>
              ) : null}
              {!i.eligible && i.state === 'pending' ? (
                <small>
                  {' '}
                  Not eligible now: {i.reasons.map((r) => libraryRetentionReasonText[r]).join(' ')}
                </small>
              ) : null}
            </li>
          )
        })}
      </ul>
      {detail.hasNextPage ? (
        <button
          type="button"
          className="button secondary compact"
          disabled={detail.isFetchingNextPage}
          onClick={() => void detail.fetchNextPage()}
        >
          Show more proposed files
        </button>
      ) : null}
      <div className="inbox-actions">
        <button
          type="button"
          className="button secondary compact"
          disabled={disabled || chosen.length === 0 || proposal.superseded}
          onClick={() => onMove(chosen)}
        >
          {busy === 'move'
            ? 'Preparing review…'
            : `Review moving selected (${chosen.length} of up to ${LIMITS.batch}, ${files} of ${LIMITS.batchFiles} files)`}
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
          Dismiss every waiting file
        </button>
      </div>
    </div>
  )
}

const SAFE = {
  policy: 'Keep current policy',
  move: 'Keep files in place',
  dismiss: 'Keep proposal',
}
function RetentionReview({
  pending,
  ack,
  busy,
  error,
  onAck,
  onConfirm,
  onCheck,
  onClose,
}: {
  pending: Pending
  ack: boolean
  busy: Control | null
  error: string
  onAck: (value: boolean) => void
  onConfirm: () => void
  onCheck: () => void
  onClose: () => void
}) {
  const safe = useRef<HTMLButtonElement>(null),
    retry = useRef<HTMLButtonElement>(null)
  const { open, unknown } = pending
  const dismissible = busy === null && !unknown
  const ready = unknown || ack
  const title =
    open.kind === 'policy'
      ? open.review.action === 'configure'
        ? 'Review this library retention policy'
        : 'Review turning library retention off'
      : open.kind === 'move'
        ? 'Review moving proposed library files'
        : 'Review dismissing proposed library files'
  const label =
    open.kind === 'policy'
      ? open.review.action === 'configure'
        ? 'Confirm policy'
        : 'Turn retention off'
      : open.kind === 'move'
        ? 'Move to recovery storage'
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
      ) : open.kind === 'move' ? (
        <>
          <p>{open.review.explanation}</p>
          <ul aria-label="Retention basis">
            {open.review.basis.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <p>{open.review.quarantine.explanation}</p>
          <ul aria-label="Files in this move">
            {open.review.quarantine.files.map((f) => (
              <li key={f.id}>
                {f.title}
                {f.episode ? ` · ${f.episode}` : ''} · {size(f.bytes)}
                {f.aliases > 1 ? ` · ${f.aliases} linked names` : ''}
                {f.captions ? ` · ${f.captions} caption files` : ''}
              </li>
            ))}
          </ul>
          <p>
            In total: {open.review.quarantine.entries} entries ({open.review.quarantine.aliases}{' '}
            linked names, {open.review.quarantine.captions} caption files),{' '}
            {size(open.review.quarantine.bytes)}.
          </p>
        </>
      ) : (
        <p>
          Dismiss {open.items ? `${open.items.length} selected` : 'every waiting'} file group
          {open.items?.length === 1 ? '' : 's'}. Nothing moves or is deleted. They are not proposed
          again under this policy; a new policy review can propose them again.
        </p>
      )}
      {open.kind !== 'dismiss' ? (
        <p className="field-hint">This review expires at {local(open.review.expiresAt)}.</p>
      ) : null}
      <label className="toggle-row">
        <input
          type="checkbox"
          checked={unknown || ack}
          disabled={busy !== null || unknown}
          onChange={(e) => onAck(e.target.checked)}
        />
        {open.kind === 'move'
          ? 'I understand that everyone loses playback of these files until a separate recovery review.'
          : open.kind === 'dismiss'
            ? 'I understand that these files are not proposed again under this policy.'
            : 'I understand what this policy changes on this server.'}
      </label>
      {unknown ? (
        <div role="alert">
          <p>{LIBRARY_UNKNOWN_TEXT}</p>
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
