/**
 * Samsung recording media management: reviewed recording retention, the
 * reviewed hide/recovery policy and unconfirmed changes
 * (docs/recording-retention-samsung.md, docs/recording-retention.md).
 *
 * The server decides everything. This TV only shows validated answers, sends
 * exactly reviewed requests and records each effectful request before sending
 * it (recording-pending.ts). Nothing is preselected: a policy starts with no
 * basis, mode or owners chosen, and proposals start with nothing selected.
 * Older servers without these routes get a fixed unsupported message and no
 * substitute request. Retention never deletes or purges media.
 */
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
  type RecordingRetentionOwner,
  type RecordingRetentionOwnerPage,
  type RecordingRetentionPolicy,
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
} from '../../src/lib/recording-retention.ts'
import {
  LIFECYCLE_BACK_BLOCKED,
  LIFECYCLE_PATH,
  LIFECYCLE_UNKNOWN,
  LIFECYCLE_UNSUPPORTED,
  RECORD_KEPT,
  check,
  hex32,
  hex64,
  int,
  lifecyclePolicySection,
  list,
  nullable,
  object,
  oneOf,
  pendingEntry,
  pendingLabel,
  readLifecycleAnswer,
  readOperation,
  readTvLifecycleStatus,
  recordingLifecyclePage,
  sameSet,
  sendRecorded,
  text,
  uncertainLifecycleOutcome,
  unsupportedRoute,
  type ManagementHost,
} from './recording-lifecycle.ts'
import {
  PENDING_LIMIT,
  PENDING_UNAVAILABLE,
  PENDING_UNREADABLE,
  type PendingActor,
  type PendingEntry,
} from './recording-pending.ts'

export const RETENTION_UNSUPPORTED =
  'This Lantern server does not offer recording retention to this TV. Nothing was changed.'
export const RETENTION_NO_STATUS =
  'This server cannot report the state of this review, so only sending the exact request again can confirm it.'
const PROFILE = /^[A-Za-z0-9_-]{1,64}$/
const PROPOSAL_CURSOR = /^\d{1,16}-[a-f0-9]{32}$/
const ITEM_CURSOR = /^\d{1,4}$/
/** Remote pages: never one giant list. */
export const OWNERS_PER_SCREEN = 8
const BASES = ['completion', 'age'] as const
const MODES = ['propose', 'hide'] as const
const RETENTION_STATES = ['off', 'active', 'paused'] as const
const POLICY_REASONS = Object.keys(recordingRetentionPolicyReasonText)
const PREREQUISITES = Object.keys(recordingRetentionPrerequisiteText)
const ITEM_REASONS = Object.keys(recordingRetentionReasonText)
const OUTCOMES = [
  'complete',
  'more',
  'capped',
  'waiting',
  'paused',
  'off',
  'superseded',
  'failed',
] as const
const local = (at: number) => new Date(at).toLocaleString()
const day = (at: number) => new Date(at).toLocaleDateString()

// ------------------------------------------------------------ strict reading

function readOwner(value: unknown): RecordingRetentionOwner {
  const o = object(value, ['id', 'name', 'accountName'])
  check(
    typeof o.id === 'string' && PROFILE.test(o.id) && text(o.name, 200) && text(o.accountName, 200),
  )
  return o as RecordingRetentionOwner
}
function readOwners(value: unknown, max: number) {
  check(list(value, 0, max))
  const owners = (value as unknown[]).map(readOwner)
  check(new Set(owners.map((o) => o.id)).size === owners.length)
  return owners
}
function readRetentionPolicy(value: unknown): RecordingRetentionPolicy {
  const p = object(value, [
    'state',
    'revision',
    'basis',
    'days',
    'mode',
    'owners',
    'changedAt',
    'reason',
  ])
  check(
    oneOf(p.state, RETENTION_STATES) &&
      int(p.revision, 0) &&
      nullable(p.basis, (v) => oneOf(v, BASES)) &&
      nullable(p.days, (v) => int(v, LIMITS.days.min, LIMITS.days.max)) &&
      nullable(p.mode, (v) => oneOf(v, MODES)) &&
      nullable(p.changedAt, (v) => int(v, 0)) &&
      nullable(p.reason, (v) => oneOf(v, POLICY_REASONS)) &&
      // An on or paused policy always names its concrete settings.
      (p.state === 'off' || (p.basis !== null && p.days !== null && p.mode !== null)),
  )
  readOwners(p.owners, LIMITS.owners)
  return p as RecordingRetentionPolicy
}
export function readRetentionStatus(value: unknown): RecordingRetentionStatus {
  const s = object(value, [
    'policy',
    'prerequisites',
    'lastPass',
    'nextPassAt',
    'pending',
    'explanation',
  ])
  readRetentionPolicy(s.policy)
  check(
    list(s.prerequisites, 0, PREREQUISITES.length) &&
      (s.prerequisites as unknown[]).every((r) => oneOf(r, PREREQUISITES)) &&
      nullable(s.nextPassAt, (v) => int(v, 0)) &&
      text(s.explanation, 2000),
  )
  if (s.lastPass !== null) {
    const l = object(s.lastPass, ['at', 'outcome', 'examined', 'proposed', 'hidden', 'refused'])
    check(
      int(l.at, 0) &&
        oneOf(l.outcome, OUTCOMES) &&
        int(l.examined, 0, LIMITS.passRows) &&
        int(l.proposed, 0, LIMITS.passRows) &&
        int(l.hidden, 0, LIMITS.passRows) &&
        int(l.refused, 0, LIMITS.passRows),
    )
  }
  const p = object(s.pending, ['proposals', 'items', 'capped'])
  check(int(p.proposals, 0) && int(p.items, 0) && typeof p.capped === 'boolean')
  return s as RecordingRetentionStatus
}
function readOwnerPage(value: unknown): RecordingRetentionOwnerPage {
  const r = object(value, ['owners', 'nextCursor'])
  readOwners(r.owners, LIMITS.ownerPage)
  check(nullable(r.nextCursor, (v) => typeof v === 'string' && PROFILE.test(v)))
  return r as RecordingRetentionOwnerPage
}
type Requested =
  | { action: 'disable'; revision: number }
  | {
      action: 'configure'
      revision: number
      basis: RecordingRetentionBasis
      days: number
      mode: RecordingRetentionMode
      owners: string[]
    }
function readPolicyReview(
  value: unknown,
  requested: Requested | null,
): RecordingRetentionPolicyReview {
  const r = object(value, [
    'id',
    'action',
    'revision',
    'digest',
    'expiresAt',
    'basis',
    'days',
    'mode',
    'owners',
    'requires',
    'lines',
  ])
  check(
    hex32(r.id) &&
      oneOf(r.action, ['configure', 'disable'] as const) &&
      int(r.revision, 0) &&
      hex64(r.digest) &&
      int(r.expiresAt, 1) &&
      list(r.lines, 1, 12) &&
      (r.lines as unknown[]).every((l) => text(l, 2000)),
  )
  const owners = readOwners(r.owners, LIMITS.owners)
  const requires = object(r.requires, ['unwatched', 'automaticHide'])
  check(typeof requires.unwatched === 'boolean' && typeof requires.automaticHide === 'boolean')
  if (r.action === 'configure') {
    check(
      oneOf(r.basis, BASES) &&
        int(r.days, LIMITS.days.min, LIMITS.days.max) &&
        oneOf(r.mode, MODES) &&
        owners.length >= 1 &&
        requires.unwatched === (r.basis === 'age') &&
        requires.automaticHide === (r.mode === 'hide') &&
        !(r.basis === 'age' && r.mode === 'hide'),
    )
  } else
    check(
      r.basis === null &&
        r.days === null &&
        r.mode === null &&
        !requires.unwatched &&
        !requires.automaticHide,
    )
  if (requested) {
    // The review must be exactly the policy that was asked for.
    check(r.action === requested.action && r.revision === requested.revision)
    if (requested.action === 'configure')
      check(
        r.basis === requested.basis &&
          r.days === requested.days &&
          r.mode === requested.mode &&
          sameSet(
            owners.map((o) => o.id),
            requested.owners,
          ),
      )
  }
  return r as RecordingRetentionPolicyReview
}
function readPolicyReviewState(value: unknown, id: string): RecordingRetentionPolicyReviewState {
  const s = object(value, ['review', 'confirmed', 'appliedRevision', 'expired'])
  const review = readPolicyReview(s.review, null)
  check(
    review.id === id &&
      typeof s.confirmed === 'boolean' &&
      typeof s.expired === 'boolean' &&
      nullable(s.appliedRevision, (v) => int(v, 1)) &&
      (s.confirmed ? s.appliedRevision !== null && !s.expired : s.appliedRevision === null),
  )
  return s as RecordingRetentionPolicyReviewState
}
function readPolicyReceipt(value: unknown, entry: PendingEntry): RecordingRetentionPolicyReceipt {
  const r = object(value, ['action', 'appliedRevision', 'replayed', 'superseded', 'policy'])
  check(
    r.action === entry.action &&
      int(r.appliedRevision, 1) &&
      typeof r.replayed === 'boolean' &&
      typeof r.superseded === 'boolean',
  )
  readRetentionPolicy(r.policy)
  return r as RecordingRetentionPolicyReceipt
}
function readProposal(value: unknown): RecordingRetentionProposal {
  const p = object(value, [
    'id',
    'policyRevision',
    'basis',
    'createdAt',
    'state',
    'items',
    'undecided',
    'superseded',
  ])
  check(
    hex32(p.id) &&
      int(p.policyRevision, 1) &&
      oneOf(p.basis, BASES) &&
      int(p.createdAt, 0) &&
      oneOf(p.state, ['pending', 'closed', 'dismissed', 'restored'] as const) &&
      int(p.items, 1, LIMITS.proposalItems) &&
      int(p.undecided, 0, p.items as number) &&
      typeof p.superseded === 'boolean',
  )
  return p as RecordingRetentionProposal
}
function readProposalPage(value: unknown): RecordingRetentionProposalPage {
  const r = object(value, ['proposals', 'nextCursor'])
  check(list(r.proposals, 0, LIMITS.proposalPage))
  const proposals = (r.proposals as unknown[]).map(readProposal)
  check(
    new Set(proposals.map((p) => p.id)).size === proposals.length &&
      nullable(r.nextCursor, (v) => typeof v === 'string' && PROPOSAL_CURSOR.test(v)),
  )
  return r as RecordingRetentionProposalPage
}
function readItem(value: unknown): RecordingRetentionItem {
  const i = object(value, [
    'recordingId',
    'title',
    'ownerName',
    'state',
    'media',
    'revision',
    'eligible',
    'reasons',
  ])
  check(
    hex32(i.recordingId) &&
      text(i.title, 1000) &&
      text(i.ownerName, 200) &&
      oneOf(i.state, ['pending', 'dismissed', 'hidden', 'restored'] as const) &&
      oneOf(i.media, ['available', 'hidden', 'purged'] as const) &&
      int(i.revision, -1) &&
      typeof i.eligible === 'boolean' &&
      list(i.reasons, 0, ITEM_REASONS.length) &&
      (i.reasons as unknown[]).every((r) => oneOf(r, ITEM_REASONS)) &&
      i.eligible === (i.state === 'pending' && (i.reasons as unknown[]).length === 0),
  )
  return i as RecordingRetentionItem
}
function readDetail(value: unknown, proposal: string): RecordingRetentionProposalDetail {
  const r = object(value, ['proposal', 'items', 'nextCursor'])
  const p = readProposal(r.proposal)
  check(p.id === proposal && list(r.items, 0, LIMITS.itemPage))
  const items = (r.items as unknown[]).map(readItem)
  check(
    new Set(items.map((i) => i.recordingId)).size === items.length &&
      nullable(r.nextCursor, (v) => typeof v === 'string' && ITEM_CURSOR.test(v)),
  )
  return r as RecordingRetentionProposalDetail
}
function readReview(
  value: unknown,
  proposal: string | null,
  expected: string[] | null,
): RecordingRetentionReview {
  const r = object(value, [
    'id',
    'proposalId',
    'policyRevision',
    'digest',
    'expiresAt',
    'items',
    'explanation',
  ])
  check(
    hex32(r.id) &&
      hex32(r.proposalId) &&
      (proposal === null || r.proposalId === proposal) &&
      int(r.policyRevision, 1) &&
      hex64(r.digest) &&
      int(r.expiresAt, 1) &&
      list(r.items, 1, LIMITS.batch) &&
      text(r.explanation, 2000),
  )
  const ids = (r.items as unknown[]).map((item) => {
    const i = object(item, ['recordingId', 'title', 'ownerName', 'revision', 'basis', 'basisAt'])
    check(
      hex32(i.recordingId) &&
        text(i.title, 1000) &&
        text(i.ownerName, 200) &&
        int(i.revision, 0) &&
        oneOf(i.basis, BASES) &&
        int(i.basisAt, 0),
    )
    return i.recordingId as string
  })
  if (expected) check(sameSet(ids, expected))
  return r as RecordingRetentionReview
}
function readReceipt(value: unknown, entry: PendingEntry): RecordingRetentionReceipt {
  const r = object(value, ['reviewId', 'proposalId', 'operation', 'replayed'])
  const operation = readOperation(r.operation)
  check(
    r.reviewId === entry.target &&
      nullable(r.proposalId, hex32) &&
      typeof r.replayed === 'boolean' &&
      operation.action === 'hide' &&
      sameSet(
        operation.items.map((i) => i.recordingId),
        entry.items,
      ),
  )
  return r as RecordingRetentionReceipt
}
function readReviewState(value: unknown, entry: PendingEntry): RecordingRetentionReviewState {
  const s = object(value, ['review', 'confirmed', 'expired', 'receipt'])
  const review = readReview(s.review, null, entry.items)
  check(
    review.id === entry.target &&
      typeof s.confirmed === 'boolean' &&
      typeof s.expired === 'boolean' &&
      (s.confirmed ? s.receipt !== null && !s.expired : s.receipt === null),
  )
  if (s.receipt !== null) readReceipt(s.receipt, entry)
  return s as RecordingRetentionReviewState
}
function readDismissal(value: unknown, entry: PendingEntry): RecordingRetentionDismissal {
  const r = object(value, ['proposal', 'dismissed', 'replayed'])
  const p = readProposal(r.proposal)
  check(
    p.id === entry.target &&
      int(r.dismissed, 0, entry.items.length) &&
      typeof r.replayed === 'boolean' &&
      r.replayed === (r.dismissed === 0),
  )
  return r as RecordingRetentionDismissal
}

// ------------------------------------------------------------- text

const BASIS_TEXT: Record<RecordingRetentionBasis, string> = {
  completion: 'Completed by its owner',
  age: 'Older than the period (includes unwatched)',
}
export function retentionStatusLines(s: RecordingRetentionStatus) {
  const p = s.policy
  const lines: string[] = []
  if (p.state === 'off') lines.push('Recording retention is off.')
  else
    lines.push(
      `${p.state === 'active' ? 'Recording retention is on' : 'Recording retention is paused'} (settings revision ${p.revision}): ${
        p.basis === 'age'
          ? `recordings that ended more than ${p.days} days ago, including unwatched ones`
          : `recordings their owner completed more than ${p.days} days ago`
      }, for ${p.owners.map((o) => o.name).join(', ')}. ${
        p.mode === 'hide'
          ? 'Eligible recordings are hidden automatically (metadata only).'
          : 'Eligible recordings are proposed; nothing is hidden without your review.'
      }`,
    )
  if (p.reason && p.reason !== 'configured')
    lines.push(recordingRetentionPolicyReasonText[p.reason])
  if (p.state === 'paused')
    lines.push(
      'It stays paused until you review and confirm a policy again. Reading it never resumes it.',
    )
  for (const r of s.prerequisites)
    lines.push(`Needed first: ${recordingRetentionPrerequisiteText[r]}`)
  if (s.lastPass)
    lines.push(
      `Last check ${local(s.lastPass.at)} (${s.lastPass.outcome}): checked ${s.lastPass.examined} recordings in that check (not an archive total), proposed ${s.lastPass.proposed}, hid ${s.lastPass.hidden}, refused ${s.lastPass.refused} on recheck.`,
    )
  if (s.pending.items > 0 || s.pending.capped)
    lines.push(
      `${s.pending.items} proposed recordings wait for a decision${s.pending.capped ? ' (the limit is reached; new proposals wait)' : ''}.`,
    )
  return lines
}
export function retentionPolicyReceiptText(r: RecordingRetentionPolicyReceipt) {
  const base = r.replayed
    ? 'This settings change was already applied; nothing was applied again.'
    : r.action === 'configure'
      ? `Recording retention is ${r.policy.state === 'active' ? 'on' : r.policy.state} with the reviewed policy (revision ${r.appliedRevision}).`
      : 'Recording retention is off. Hidden recordings stay hidden and can be recovered.'
  return r.superseded ? `${base} A newer settings decision has since replaced it.` : base
}
export function retentionHideReceiptText(r: RecordingRetentionReceipt) {
  const base = r.replayed
    ? 'This hide was already applied; nothing was applied again.'
    : 'Media hidden. Nothing was deleted and history is unchanged. Recover from each recording’s details.'
  const parts = r.operation.items.map(
    (i) => `${i.title}: ${i.current}${i.superseded ? ' (changed by a later decision)' : ''}`,
  )
  return `${base} ${parts.join('; ')}.`
}

// --------------------------------------------------- per-actor memory

type Draft = {
  basis: RecordingRetentionBasis | null
  days: string
  mode: RecordingRetentionMode | null
  owners: Map<string, RecordingRetentionOwner>
  choices: RecordingRetentionOwner[]
  nextCursor: string | null
  complete: boolean
}
const drafts = new Map<string, Draft>()
const selections = new Map<string, Map<string, RecordingRetentionItem>>()
const actorKey = (a: PendingActor) => `${a.origin}|${a.account}|${a.profile}`
function draftFor(actor: PendingActor) {
  let draft = drafts.get(actorKey(actor))
  if (!draft) {
    // Nothing preselected: no basis, no mode, no owners.
    draft = {
      basis: null,
      days: '',
      mode: null,
      owners: new Map(),
      choices: [],
      nextCursor: null,
      complete: false,
    }
    drafts.set(actorKey(actor), draft)
  }
  return draft
}
function selectionFor(actor: PendingActor, proposal: string) {
  const key = `${actorKey(actor)}|${proposal}`
  let selected = selections.get(key)
  if (!selected) selections.set(key, (selected = new Map()))
  return selected
}
/** Test hook: forget drafts and selections (never the persistent records). */
export const resetRetentionMemory = () => {
  drafts.clear()
  selections.clear()
}

// -------------------------------------------------------- management page

/** Recording media management for an unrestricted native server administrator. */
export async function managementPage(host: ManagementHost, notice?: string) {
  const actor = host.actor()
  host.page('Recording media management', () => void host.schedule())
  if (!actor) {
    host.line('Only an unrestricted native server administrator can manage recording media.')
    host.button('Back to recording schedule', () => host.schedule())
    host.focus()
    return
  }
  if (notice) host.line(notice)
  const alive = host.guard()
  const state = host.pending.state()
  if (state === 'unavailable') host.line(PENDING_UNAVAILABLE.replace(' Nothing was sent.', ''))
  if (state === 'unreadable') {
    host.line(PENDING_UNREADABLE.replace(' Nothing was sent.', ''))
    host.button('Review discarding unreadable records', () => discardPage(host))
  }
  const open = host.pending.list(actor)
  if (open.length) {
    host.line(
      `${open.length} change${open.length === 1 ? ' is' : 's are'} unconfirmed on this TV${open.length >= PENDING_LIMIT ? ' (the limit is reached; resolve some before sending another)' : ''}:`,
    )
    for (const e of open) host.button(`Unconfirmed · ${pendingLabel(e)}`, () => host.resolve(e.id))
  }
  const waiting = host.line('Checking recording media settings…')
  const [lifecycle, retention] = await Promise.allSettled([
    host.request<unknown>(`${LIFECYCLE_PATH}/status`, 'GET', undefined, actor.profile),
    host.request<unknown>(`${PATH}/status`, 'GET', undefined, actor.profile),
  ])
  if (!alive()) return
  waiting.remove()
  host.line('Reviewed hide and recovery')
  try {
    if (lifecycle.status === 'rejected') throw lifecycle.reason
    lifecyclePolicySection(host, readTvLifecycleStatus(lifecycle.value))
  } catch (e) {
    host.line(
      unsupportedRoute(e)
        ? LIFECYCLE_UNSUPPORTED
        : `Lantern could not read the hide and recovery setting. ${(e as Error).message}`,
    )
  }
  host.line('Recording retention')
  try {
    if (retention.status === 'rejected') throw retention.reason
    const s = readRetentionStatus(retention.value)
    for (const line of retentionStatusLines(s)) host.line(line)
    host.button('Review a retention policy', () => policyForm(host, s.policy.revision))
    if (s.policy.state !== 'off')
      host.button('Review turning recording retention off', () =>
        preparePolicy(host, { action: 'disable', revision: s.policy.revision }),
      )
    host.button('Retention proposals', () => proposalsPage(host))
  } catch (e) {
    host.line(
      unsupportedRoute(e)
        ? RETENTION_UNSUPPORTED
        : `Lantern could not read recording retention. ${(e as Error).message}`,
    )
  }
  host.button('Refresh', () => managementPage(host))
  host.button('Back to recording schedule', () => host.schedule())
  host.focus()
}

// ------------------------------------------------------------ policy form

function policyForm(host: ManagementHost, revision: number, notice?: string) {
  const actor = host.actor()
  if (!actor) return host.home()
  const draft = draftFor(actor)
  host.page('Recording retention policy', () => void host.home())
  if (notice) host.line(notice)
  host.line(
    'Choose every setting explicitly. Nothing is selected for you. Retention only proposes recordings, or hides completed ones when you separately acknowledge it; it never deletes media.',
  )
  host.button('Cancel', () => host.home())
  for (const basis of BASES)
    host.button(
      `${draft.basis === basis ? 'Selected' : 'Choose'} · Basis: ${BASIS_TEXT[basis]}`,
      () => {
        draft.basis = basis
        if (basis === 'age' && draft.mode === 'hide') draft.mode = null
        policyForm(host, revision)
        host.focus(`Selected · Basis: ${BASIS_TEXT[basis]}`)
      },
    )
  const days = host.numberInput(
    `Days (${LIMITS.days.min}–${LIMITS.days.max})`,
    draft.days,
    LIMITS.days.min,
    LIMITS.days.max,
  )
  days.addEventListener('input', () => {
    draft.days = days.value
  })
  host.button(`${draft.mode === 'propose' ? 'Selected' : 'Choose'} · Mode: propose only`, () => {
    draft.mode = 'propose'
    policyForm(host, revision)
    host.focus('Selected · Mode: propose only')
  })
  if (draft.basis === 'age')
    host.line('Age-based retention can only propose. It never hides automatically.')
  else
    host.button(
      `${draft.mode === 'hide' ? 'Selected' : 'Choose'} · Mode: hide completed recordings automatically`,
      () => {
        draft.mode = 'hide'
        policyForm(host, revision)
        host.focus('Selected · Mode: hide completed recordings automatically')
      },
    )
  host.line(
    draft.owners.size
      ? `Recording owners (${draft.owners.size} of at most ${LIMITS.owners}): ${[...draft.owners.values()].map((o) => o.name).join(', ')}`
      : 'Recording owners: none chosen yet.',
  )
  host.button('Choose recording owners', () => ownersPage(host, revision, 0))
  host.button('Review this policy', () => {
    draft.days = days.value
    const value = Number(draft.days)
    if (!draft.basis) throw new Error('Choose a basis first.')
    if (!draft.mode) throw new Error('Choose a mode first.')
    if (draft.basis === 'age' && draft.mode === 'hide')
      throw new Error('Age-based retention can only propose.')
    if (!/^\d{1,4}$/.test(draft.days) || !int(value, LIMITS.days.min, LIMITS.days.max))
      throw new Error(
        `Choose a whole number of days from ${LIMITS.days.min} to ${LIMITS.days.max}.`,
      )
    if (!draft.owners.size) throw new Error('Choose at least one recording owner.')
    return preparePolicy(host, {
      action: 'configure',
      revision,
      basis: draft.basis,
      days: value,
      mode: draft.mode,
      owners: [...draft.owners.keys()],
    })
  })
  host.focus('Cancel')
}

async function ownersPage(host: ManagementHost, revision: number, start: number, notice?: string) {
  const actor = host.actor()
  if (!actor) return host.home()
  const draft = draftFor(actor)
  host.page('Recording owners', () => void policyForm(host, revision))
  const alive = host.guard()
  // Load server pages only as far as this screen needs.
  try {
    while (!draft.complete && draft.choices.length < start + OWNERS_PER_SCREEN) {
      const page = readOwnerPage(
        await host.request<unknown>(
          `${PATH}/owners${draft.nextCursor ? `?cursor=${encodeURIComponent(draft.nextCursor)}` : ''}`,
          'GET',
          undefined,
          actor.profile,
        ),
      )
      if (!alive()) return
      const known = new Set(draft.choices.map((o) => o.id))
      check(page.owners.every((o) => !known.has(o.id)))
      draft.choices.push(...page.owners)
      draft.nextCursor = page.nextCursor
      draft.complete = page.nextCursor === null
    }
  } catch (e) {
    if (!alive()) return
    host.line(`Lantern could not read the owner choices. ${(e as Error).message}`)
    host.button('Read owners again', () => ownersPage(host, revision, start))
    host.button('Back to policy', () => policyForm(host, revision))
    host.focus()
    return
  }
  if (notice) host.line(notice)
  host.line(`${draft.owners.size} of at most ${LIMITS.owners} owners chosen.`)
  host.button('Done choosing owners', () => policyForm(host, revision))
  const screen = draft.choices.slice(start, start + OWNERS_PER_SCREEN)
  if (!screen.length) host.line('No enabled native profiles are available.')
  for (const owner of screen) {
    const label = () =>
      `${draft.owners.has(owner.id) ? 'Chosen' : 'Not chosen'} · ${owner.name} · ${owner.accountName}`
    const toggle = host.toggle(() => {
      if (draft.owners.has(owner.id)) draft.owners.delete(owner.id)
      else if (draft.owners.size >= LIMITS.owners) {
        host.message(`Choose at most ${LIMITS.owners} owners.`)
        return
      } else draft.owners.set(owner.id, owner)
      toggle.textContent = label()
    })
    toggle.textContent = label()
  }
  if (start > 0)
    host.button('Earlier owners', () =>
      ownersPage(host, revision, Math.max(0, start - OWNERS_PER_SCREEN)),
    )
  if (!draft.complete || draft.choices.length > start + OWNERS_PER_SCREEN)
    host.button('More owners', () => ownersPage(host, revision, start + OWNERS_PER_SCREEN))
  host.focus('Done choosing owners')
}

async function preparePolicy(host: ManagementHost, requested: Requested) {
  const actor = host.actor()
  if (!actor) return host.home()
  const alive = host.guard()
  host.lock()
  let review: RecordingRetentionPolicyReview
  try {
    review = readPolicyReview(
      await host.request<unknown>(
        `${PATH}/policy-previews`,
        'POST',
        requested.action === 'disable'
          ? { action: 'disable', expectedRevision: requested.revision }
          : {
              action: 'configure',
              expectedRevision: requested.revision,
              basis: requested.basis,
              days: requested.days,
              mode: requested.mode,
              owners: requested.owners,
            },
        actor.profile,
      ),
      requested,
    )
  } catch (e) {
    if (!alive()) return
    const message = uncertainLifecycleOutcome(e)
      ? 'Lantern could not prepare the review. Nothing was changed; try again.'
      : (e as Error).message
    return requested.action === 'configure'
      ? policyForm(host, requested.revision, message)
      : host.home(message)
  }
  if (alive()) policyReview(host, review)
}

function policyReview(host: ManagementHost, review: RecordingRetentionPolicyReview) {
  const acks = { main: false, unwatched: false, automaticHide: false }
  const configure = review.action === 'configure'
  const safe = 'Keep current policy'
  host.page(
    configure ? 'Review recording retention policy' : 'Review turning recording retention off',
    () => void host.home(),
  )
  for (const line of review.lines) host.line(line)
  if (configure) {
    host.line(
      `Basis: ${BASIS_TEXT[review.basis!]} · ${review.days} days · ${review.mode === 'hide' ? 'hide automatically' : 'propose only'}`,
    )
    for (const owner of review.owners) host.line(`Owner · ${owner.name} · ${owner.accountName}`)
  }
  host.line(`This review replaces settings revision ${review.revision}.`)
  host.line(`This review expires at ${local(review.expiresAt)}.`)
  host.button(safe, () => host.home())
  const toggle = (key: keyof typeof acks, words: string) => {
    const label = () => `${acks[key] ? 'Acknowledged' : 'Not acknowledged'} · ${words}`
    const button = host.toggle(() => {
      acks[key] = !acks[key]
      button.textContent = label()
    })
    button.textContent = label()
  }
  toggle(
    'main',
    configure
      ? 'Recordings of the listed owners are proposed or hidden as described; nothing is deleted'
      : 'New proposals and automatic hiding stop; hidden recordings stay hidden',
  )
  if (review.requires.unwatched) toggle('unwatched', 'This includes recordings nobody has watched')
  if (review.requires.automaticHide)
    toggle('automaticHide', 'Eligible recordings are hidden automatically without another review')
  host.button(configure ? 'Confirm this policy' : 'Turn retention off', () => {
    if (
      !acks.main ||
      (review.requires.unwatched && !acks.unwatched) ||
      (review.requires.automaticHide && !acks.automaticHide)
    )
      throw new Error('Acknowledge every listed consequence first.')
    if (review.expiresAt <= Date.now()) throw new Error('This review expired. Review again.')
    return confirmPolicy(host, review)
  })
  host.focus(safe)
}

async function confirmPolicy(host: ManagementHost, review: RecordingRetentionPolicyReview) {
  const actor = host.actor()
  if (!actor) return
  const alive = host.guard()
  host.lock()
  const entry = pendingEntry(
    actor,
    'retention-policy',
    `${PATH}/policy-previews/${review.id}/confirm`,
    {
      digest: review.digest,
      acknowledge: true,
      ...(review.requires.unwatched ? { unwatched: true } : {}),
      ...(review.requires.automaticHide ? { automaticHide: true } : {}),
    },
    review.id,
    { action: review.action },
  )
  const result = await sendRecorded(host, entry, (a) => readPolicyReceipt(a, entry), false)
  if (!alive()) return
  if (result.kind === 'unknown' || result.kind === 'retry-refused') return host.resolve(entry.id)
  if (result.kind !== 'done') return host.home(result.message)
  if (review.action === 'configure') drafts.delete(actorKey(actor))
  return host.home(retentionPolicyReceiptText(result.answer) + (result.settled ? '' : RECORD_KEPT))
}

// ---------------------------------------------------------------- proposals

async function proposalsPage(host: ManagementHost, cursors: (string | null)[] = [null]) {
  const actor = host.actor()
  if (!actor) return host.home()
  host.page('Retention proposals', () => void host.home())
  const alive = host.guard()
  const cursor = cursors[cursors.length - 1]
  let page: RecordingRetentionProposalPage
  try {
    page = readProposalPage(
      await host.request<unknown>(
        `${PATH}/proposals${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
        'GET',
        undefined,
        actor.profile,
      ),
    )
  } catch (e) {
    if (!alive()) return
    host.line(`Lantern could not read proposals. ${(e as Error).message}`)
    host.button('Read proposals again', () => proposalsPage(host, cursors))
    host.button('Back', () => host.home())
    host.focus()
    return
  }
  if (!alive()) return
  host.line('A proposal names exact recordings and authorizes nothing by itself.')
  host.button('Back', () => host.home())
  if (!page.proposals.length) host.line('No proposals.')
  for (const p of page.proposals)
    host.button(
      `${day(p.createdAt)} · ${p.undecided} of ${p.items} waiting · ${p.state}${p.superseded ? ' · policy changed: dismiss only' : ''}`,
      () => proposalPage(host, p.id, [null]),
    )
  if (cursors.length > 1)
    host.button('Newer proposals', () => proposalsPage(host, cursors.slice(0, -1)))
  if (page.nextCursor)
    host.button('Older proposals', () => proposalsPage(host, [...cursors, page.nextCursor]))
  host.focus()
}

async function proposalPage(
  host: ManagementHost,
  id: string,
  cursors: (string | null)[],
  notice?: string,
) {
  const actor = host.actor()
  if (!actor) return host.home()
  host.page('Retention proposal', () => void proposalsPage(host))
  const alive = host.guard()
  const cursor = cursors[cursors.length - 1]
  let detail: RecordingRetentionProposalDetail
  try {
    detail = readDetail(
      await host.request<unknown>(
        `${PATH}/proposals/${id}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
        'GET',
        undefined,
        actor.profile,
      ),
      id,
    )
  } catch (e) {
    if (!alive()) return
    host.line(`Lantern could not read this proposal. ${(e as Error).message}`)
    host.button('Read proposal again', () => proposalPage(host, id, cursors))
    host.button('Back to proposals', () => proposalsPage(host))
    host.focus()
    return
  }
  if (!alive()) return
  const selected = selectionFor(actor, id)
  const p = detail.proposal
  if (notice) host.line(notice)
  host.line(
    `Proposal from ${day(p.createdAt)} under settings revision ${p.policyRevision} (${BASIS_TEXT[p.basis]}): ${p.undecided} of ${p.items} recordings wait for a decision.${p.superseded ? ' The policy changed since: it can only be dismissed.' : ''}`,
  )
  host.line(`${selected.size} of at most ${LIMITS.batch} chosen.`)
  host.button('Back to proposals', () => proposalsPage(host))
  for (const item of detail.items) {
    host.line(
      `${item.title} · ${item.ownerName} · ${item.state}${item.media !== 'available' ? ` · media ${item.media}` : ''}`,
    )
    if (item.state === 'pending' && !item.eligible)
      for (const reason of item.reasons)
        host.line(`Not eligible now: ${recordingRetentionReasonText[reason]}`)
    if (item.state === 'pending') {
      const label = () =>
        `${selected.has(item.recordingId) ? 'Chosen' : 'Not chosen'} · ${item.title}`
      const toggle = host.toggle(() => {
        if (selected.has(item.recordingId)) selected.delete(item.recordingId)
        else if (selected.size >= LIMITS.batch) {
          host.message(`Choose at most ${LIMITS.batch} recordings.`)
          return
        } else selected.set(item.recordingId, item)
        toggle.textContent = label()
      })
      toggle.textContent = label()
    }
    host.button(`Open details · ${item.title}`, () => host.recording(item.recordingId))
  }
  if (cursors.length > 1)
    host.button('Earlier recordings', () => proposalPage(host, id, cursors.slice(0, -1)))
  if (detail.nextCursor)
    host.button('More recordings', () => proposalPage(host, id, [...cursors, detail.nextCursor]))
  if (!p.superseded)
    host.button('Review hiding chosen recordings', () => {
      const chosen = [...selected.values()]
      if (!chosen.length) throw new Error('Choose at least one recording first.')
      if (chosen.some((i) => !i.eligible))
        throw new Error('Only eligible recordings can be hidden. Remove the others first.')
      return prepareHide(host, id, chosen)
    })
  host.button('Review dismissing chosen recordings', () => {
    const chosen = [...selected.values()]
    if (!chosen.length) throw new Error('Choose at least one recording first.')
    dismissReview(host, id, chosen)
  })
  host.focus()
}

async function prepareHide(
  host: ManagementHost,
  proposal: string,
  chosen: RecordingRetentionItem[],
) {
  const actor = host.actor()
  if (!actor) return host.home()
  const alive = host.guard()
  host.lock()
  let review: RecordingRetentionReview
  try {
    review = readReview(
      await host.request<unknown>(
        `${PATH}/review-previews`,
        'POST',
        {
          proposalId: proposal,
          items: chosen.map((i) => ({ id: i.recordingId, revision: i.revision })),
        },
        actor.profile,
      ),
      proposal,
      chosen.map((i) => i.recordingId),
    )
  } catch (e) {
    if (!alive()) return
    return proposalPage(
      host,
      proposal,
      [null],
      uncertainLifecycleOutcome(e)
        ? 'Lantern could not prepare the review. Nothing was changed; try again.'
        : (e as Error).message,
    )
  }
  if (alive()) hideReview(host, review)
}

function hideReview(host: ManagementHost, review: RecordingRetentionReview) {
  let acknowledged = false
  const safe = 'Keep media available'
  host.page(
    'Review hiding proposed recordings',
    () => void proposalPage(host, review.proposalId, [null]),
  )
  host.line(review.explanation)
  for (const item of review.items)
    host.line(
      `Recording · ${item.title} · ${item.ownerName} · ${item.basis === 'completion' ? 'completed' : 'ended'} ${day(item.basisAt)}`,
    )
  host.line(
    `Under settings revision ${review.policyRevision}. This review expires at ${local(review.expiresAt)}.`,
  )
  host.button(safe, () => proposalPage(host, review.proposalId, [null]))
  const label = () =>
    `${acknowledged ? 'Acknowledged' : 'Not acknowledged'} · Everyone loses playback of this media until a separate recovery review`
  const ack = host.toggle(() => {
    acknowledged = !acknowledged
    ack.textContent = label()
  })
  ack.textContent = label()
  host.button('Hide media', () => {
    if (!acknowledged) throw new Error('Acknowledge what this review changes first.')
    if (review.expiresAt <= Date.now()) throw new Error('This review expired. Review again.')
    return confirmHide(host, review)
  })
  host.focus(safe)
}

async function confirmHide(host: ManagementHost, review: RecordingRetentionReview) {
  const actor = host.actor()
  if (!actor) return
  const alive = host.guard()
  host.lock()
  const entry = pendingEntry(
    actor,
    'retention-hide',
    `${PATH}/review-previews/${review.id}/confirm`,
    { digest: review.digest, acknowledge: true },
    review.id,
    { items: review.items.map((i) => i.recordingId) },
  )
  const result = await sendRecorded(host, entry, (a) => readReceipt(a, entry), false)
  if (!alive()) return
  if (result.kind === 'unknown' || result.kind === 'retry-refused') return host.resolve(entry.id)
  if (result.kind === 'done') selections.delete(`${actorKey(actor)}|${review.proposalId}`)
  return proposalPage(
    host,
    review.proposalId,
    [null],
    result.kind === 'done'
      ? retentionHideReceiptText(result.answer) + (result.settled ? '' : RECORD_KEPT)
      : result.message,
  )
}

function dismissReview(host: ManagementHost, proposal: string, chosen: RecordingRetentionItem[]) {
  let acknowledged = false
  const safe = 'Keep proposal'
  host.page(
    'Review dismissing proposed recordings',
    () => void proposalPage(host, proposal, [null]),
  )
  host.line(
    'Dismissing has no media effect: nothing is hidden or deleted. These recordings are not proposed again under this policy revision.',
  )
  for (const item of chosen) host.line(`Recording · ${item.title} · ${item.ownerName}`)
  host.button(safe, () => proposalPage(host, proposal, [null]))
  const label = () =>
    `${acknowledged ? 'Acknowledged' : 'Not acknowledged'} · These recordings are not proposed again under this policy`
  const ack = host.toggle(() => {
    acknowledged = !acknowledged
    ack.textContent = label()
  })
  ack.textContent = label()
  host.button('Dismiss chosen recordings', async () => {
    if (!acknowledged) throw new Error('Acknowledge what dismissing means first.')
    const actor = host.actor()
    if (!actor) return
    const alive = host.guard()
    host.lock()
    const items = chosen.map((i) => i.recordingId)
    const entry = pendingEntry(
      actor,
      'retention-dismiss',
      `${PATH}/proposals/${proposal}/dismiss`,
      { items, acknowledge: true },
      proposal,
      { items },
    )
    const result = await sendRecorded(host, entry, (a) => readDismissal(a, entry), false)
    if (!alive()) return
    if (result.kind === 'unknown' || result.kind === 'retry-refused') return host.resolve(entry.id)
    if (result.kind === 'done') selections.delete(`${actorKey(actor)}|${proposal}`)
    return proposalPage(
      host,
      proposal,
      [null],
      result.kind === 'done'
        ? (result.answer.replayed
            ? 'These recordings were already decided; nothing changed.'
            : `Dismissed ${result.answer.dismissed} proposed recordings. Nothing was hidden.`) +
            (result.settled ? '' : RECORD_KEPT)
        : result.message,
    )
  })
  host.focus(safe)
}

// --------------------------------------------------- unconfirmed changes

/** Validates an exact retry's answer for any recorded kind. */
function readAnswer(entry: PendingEntry, answer: unknown): string {
  if (entry.kind.startsWith('lifecycle-')) return readLifecycleAnswer(entry, answer)
  if (entry.kind === 'retention-policy')
    return retentionPolicyReceiptText(readPolicyReceipt(answer, entry))
  if (entry.kind === 'retention-hide') return retentionHideReceiptText(readReceipt(answer, entry))
  const d = readDismissal(answer, entry)
  return d.replayed
    ? 'These recordings were already decided; nothing changed.'
    : `Dismissed ${d.dismissed} proposed recordings. Nothing was hidden.`
}
const leaveFor = (host: ManagementHost, entry: PendingEntry) =>
  entry.recording ? host.recording(entry.recording) : host.home()

/** One unconfirmed change: exact retry, the exact review's own status, explicit leave. */
export function resolvePage(host: ManagementHost, entryId: string, notice?: string) {
  const actor = host.actor()
  const entry = host.pending.get(entryId)
  if (
    !actor ||
    !entry ||
    entry.origin !== actor.origin ||
    entry.account !== actor.account ||
    entry.profile !== actor.profile
  )
    return host.home(entry ? undefined : notice)
  host.page('Unconfirmed change', () => host.message(LIFECYCLE_BACK_BLOCKED))
  host.line(pendingLabel(entry))
  host.line(LIFECYCLE_UNKNOWN)
  host.line(`Sent from this TV at ${local(entry.createdAt)}.`)
  if (notice) host.line(notice)
  host.button('Send this exact request again', () => retry(host, entry))
  if (entry.kind.startsWith('retention-'))
    host.button('Check its current state', () => checkState(host, entry))
  else host.line(RETENTION_NO_STATUS)
  if (entry.recording) host.button('Open recording', () => host.recording(entry.recording!))
  host.button('Stop tracking this change', () => stopTracking(host, entry))
  host.button('Leave (outcome stays unconfirmed)', () => leaveFor(host, entry))
  host.focus('Send this exact request again')
}

async function retry(host: ManagementHost, entry: PendingEntry) {
  const alive = host.guard()
  host.lock()
  const result = await sendRecorded(host, entry, (a) => readAnswer(entry, a), true)
  if (!alive()) return
  if (result.kind === 'done') {
    const message = result.answer + (result.settled ? '' : RECORD_KEPT)
    return entry.recording && entry.kind.startsWith('lifecycle-')
      ? recordingLifecyclePage(host, entry.recording, { notice: message })
      : host.home(message)
  }
  if (result.kind === 'not-sent') return host.home(result.message)
  return resolvePage(
    host,
    entry.id,
    result.kind === 'retry-refused' ? result.message : 'Lantern still did not confirm this.',
  )
}

async function checkState(host: ManagementHost, entry: PendingEntry) {
  const actor = host.actor()
  if (!actor) return
  const alive = host.guard()
  host.lock()
  let settledText: string | null = null
  let note = ''
  try {
    if (entry.kind === 'retention-policy') {
      const s = readPolicyReviewState(
        await host.request<unknown>(
          `${PATH}/policy-previews/${entry.target}`,
          'GET',
          undefined,
          entry.profile,
        ),
        entry.target,
      )
      check(s.review.action === entry.action)
      if (s.confirmed)
        settledText = `That settings change was applied (revision ${s.appliedRevision}).`
      else if (s.expired)
        settledText = 'That settings change was not applied, and its review expired.'
      else note = 'Lantern has not applied it yet. You can send this exact request again.'
    } else if (entry.kind === 'retention-hide') {
      const s = readReviewState(
        await host.request<unknown>(
          `${PATH}/reviews/${entry.target}`,
          'GET',
          undefined,
          entry.profile,
        ),
        entry,
      )
      if (s.confirmed) settledText = retentionHideReceiptText(s.receipt!)
      else if (s.expired) settledText = 'That hide was not applied, and its review expired.'
      else note = 'Lantern has not applied it yet. You can send this exact request again.'
    } else if (entry.kind === 'retention-dismiss') {
      // Read every page of this bounded proposal; a missing item or page proves nothing.
      const items = new Map<string, RecordingRetentionItem>(),
        cursors = new Set<string>()
      let cursor: string | null = null,
        total: number | null = null
      for (let page = 0; page < Math.ceil(LIMITS.proposalItems / LIMITS.itemPage); page++) {
        const detail: RecordingRetentionProposalDetail = readDetail(
          await host.request<unknown>(
            `${PATH}/proposals/${entry.target}${cursor === null ? '' : `?cursor=${encodeURIComponent(cursor)}`}`,
            'GET',
            undefined,
            entry.profile,
          ),
          entry.target,
        )
        if (total === null) total = detail.proposal.items
        check(detail.proposal.items === total)
        for (const item of detail.items) {
          check(!items.has(item.recordingId))
          items.set(item.recordingId, item)
        }
        cursor = detail.nextCursor
        if (cursor === null) break
        check(!cursors.has(cursor))
        cursors.add(cursor)
      }
      check(cursor === null && items.size === total)
      const named = entry.items.map((id) => items.get(id))
      check(named.every((i) => i !== undefined))
      if (named.every((i) => i!.state !== 'pending'))
        settledText = 'Those recordings are no longer waiting for a decision.'
      else
        note = 'Some recordings still wait for a decision. You can send this exact request again.'
    } else note = RETENTION_NO_STATUS
  } catch {
    note = 'Lantern could not check it. Whether it was applied is still unconfirmed.'
  }
  if (settledText !== null) {
    // A definite answer about exactly this request settles its captured record.
    const settled = await host.pending.settle(entry.id)
    if (!alive()) return
    return host.home(settledText + (settled ? '' : RECORD_KEPT))
  }
  if (!alive()) return
  return resolvePage(host, entry.id, note)
}

function stopTracking(host: ManagementHost, entry: PendingEntry) {
  let acknowledged = false
  const safe = 'Keep tracking it'
  host.page('Stop tracking an unconfirmed change?', () => resolvePage(host, entry.id))
  host.line(pendingLabel(entry))
  host.line(
    'This TV will forget the request. That does not cancel it: Lantern may or may not have applied it, and this TV will no longer offer its exact retry.',
  )
  host.button(safe, () => resolvePage(host, entry.id))
  const label = () =>
    `${acknowledged ? 'Acknowledged' : 'Not acknowledged'} · Its outcome stays unknown to this TV`
  const ack = host.toggle(() => {
    acknowledged = !acknowledged
    ack.textContent = label()
  })
  ack.textContent = label()
  host.button('Stop tracking', async () => {
    if (!acknowledged) throw new Error('Acknowledge that the outcome stays unknown first.')
    const alive = host.guard()
    host.lock()
    const settled = await host.pending.settle(entry.id)
    if (!alive()) return
    return host.home(
      settled
        ? 'This TV no longer tracks that change. Its outcome was never confirmed.'
        : 'This TV could not update its record; the change is still listed as unconfirmed.',
    )
  })
  host.focus(safe)
}

function discardPage(host: ManagementHost) {
  let acknowledged = false
  const safe = 'Keep the unreadable record'
  host.page('Discard unreadable records?', () => void host.home())
  host.line(
    'Part of this TV’s record of unconfirmed changes cannot be read. Discarding the unreadable portions preserves every readable reminder, including other profiles’ changes. Unreadable changes stay unconfirmed and cannot be retried from here. This does not cancel or undo any server change.',
  )
  host.button(safe, () => host.home())
  const label = () =>
    `${acknowledged ? 'Acknowledged' : 'Not acknowledged'} · Earlier outcomes stay unknown`
  const ack = host.toggle(() => {
    acknowledged = !acknowledged
    ack.textContent = label()
  })
  ack.textContent = label()
  host.button('Discard unreadable records', async () => {
    if (!acknowledged) throw new Error('Acknowledge that earlier outcomes stay unknown first.')
    const alive = host.guard()
    host.lock()
    const done = await host.pending.discardUnreadable()
    if (!alive()) return
    return host.home(
      done
        ? 'Unreadable portions were discarded. Readable unconfirmed changes are still tracked.'
        : 'This TV could not discard the unreadable portions.',
    )
  })
  host.focus(safe)
}
