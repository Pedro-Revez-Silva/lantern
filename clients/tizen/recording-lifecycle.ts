/**
 * Samsung recording media hide/recovery (docs/recording-lifecycle.md,
 * docs/recording-retention-samsung.md). The packaged TvApp supplies pages,
 * buttons, focus, requests and the persistent unconfirmed-write records
 * through `ManagementHost`; the server stays authoritative for every decision.
 *
 * - Unrestricted native server administrators only (the host's `actor()` is
 *   null for anyone else, and nothing is requested then).
 * - Safe choice first and focused on every review; confirming needs an
 *   explicit acknowledgement toggle.
 * - Every effectful request is recorded (recording-pending.ts) BEFORE it is
 *   sent. A lost, unreadable or crossed answer stays unknown across Back,
 *   leaving, profile switches and app reloads. Only an identical explicit
 *   retry (or, where the server offers one, that exact review's own status)
 *   settles it. A refused retry or a status reload never does.
 * - Every awaited request is followed by the host's page/profile guard; a late
 *   answer never repaints a newer page. A definite answer still settles its
 *   own captured record.
 * Nothing here deletes, moves or purges media.
 */
import {
  RECORDING_LIFECYCLE_PATH as PATH,
  RECORDING_LIFECYCLE_PAUSED_EXPLANATION,
  RECORDING_LIFECYCLE_STRICT_NOTE,
  recordingLifecycleReasonText,
  type RecordingLifecycleOperation,
  type RecordingLifecyclePolicy,
  type RecordingLifecyclePolicyReceipt,
  type RecordingLifecyclePolicyReview,
  type RecordingLifecycleReason,
  type RecordingLifecycleReceipt,
  type RecordingLifecycleRecording,
  type RecordingLifecycleReview,
  type RecordingLifecycleStatus,
} from '../../src/lib/recording-lifecycle.ts'
import {
  PendingRefused,
  newPendingId,
  type PendingActor,
  type PendingEntry,
  type PendingKind,
  type PendingStore,
} from './recording-pending.ts'

export type ManagementHost = {
  /** Replaces the page; `back` runs on remote Back. */
  page: (title: string, back: () => void) => void
  line: (text: string) => HTMLElement
  button: (text: string, action: () => unknown) => HTMLButtonElement
  toggle: (action: () => void) => HTMLButtonElement
  request: <T>(path: string, method?: string, body?: unknown, profile?: string) => Promise<T>
  /** True while the page and profile that started an action are still shown. */
  guard: () => () => boolean
  /** The current unrestricted native server administrator, or null. */
  actor: () => PendingActor | null
  focus: (label?: string) => void
  message: (text: string) => void
  /** Disables every control while a write runs. */
  lock: () => void
  pending: PendingStore
  /** Opens a recording's details (where its reviewed recovery lives). */
  recording: (id: string) => unknown
  /** Recording media management (policies, retention, unconfirmed changes). */
  home: (notice?: string) => unknown
  /** Shows one unconfirmed change with its exact retry and status check. */
  resolve: (entryId: string) => unknown
  /** The recording schedule, where management is entered. */
  schedule: () => unknown
  /** A labelled whole-number field (remote-friendly, no native popup). */
  numberInput: (label: string, value: string, min: number, max: number) => HTMLInputElement
}
/** @deprecated name kept for older imports. */
export type LifecycleHost = ManagementHost

export const LIFECYCLE_UNKNOWN =
  'Lantern did not confirm whether this was applied. Sending this exact request again is safe: it is applied at most once and never undoes a later decision.'
export const LIFECYCLE_BACK_BLOCKED =
  'The outcome is not confirmed yet. Send it again, or choose Leave to go back without resolving it. It stays listed as unconfirmed.'
export const LIFECYCLE_POLICY_ELSEWHERE =
  'Turn recording media actions on or off from Recordings › Recording conflicts and priorities › Recording media management.'
export const LIFECYCLE_UNSUPPORTED =
  'This Lantern server does not offer recording media management to this TV. Nothing was changed.'
export const UNKNOWN_SEND_REFUSED = (message: string) =>
  `That retry was refused: ${message} Lantern still has not confirmed whether the earlier attempt was applied, so it stays listed as unconfirmed.`
const HEX32 = /^[a-f0-9]{32}$/,
  HEX64 = /^[a-f0-9]{64}$/
/** Review lists are bounded; the server never issues more than eight. */
const MAX_ITEMS = 8
const POLICY_STATES = ['off', 'draining', 'active', 'paused'] as const
const MEDIA_STATES = ['available', 'hidden', 'purged'] as const
const LIFECYCLE_REASONS = Object.keys(recordingLifecycleReasonText) as RecordingLifecycleReason[]

/** No answer, a server failure or an unreadable answer: the write may or may not have applied. */
export const uncertainLifecycleOutcome = (error: unknown) => {
  const status = (error as { status?: number }).status
  return status === undefined || status >= 500
}
/** A definite answer the server gave about this route not existing (older server). */
export const unsupportedRoute = (error: unknown) =>
  (error as { status?: number }).status === 404 && (error as Error).message === 'Unknown endpoint.'

// ------------------------------------------------------------ strict reading

export class Unreadable extends Error {
  constructor() {
    super('Lantern returned an answer this TV could not read.')
  }
}
export const check = (ok: boolean) => {
  if (!ok) throw new Unreadable()
}
type Obj = Record<string, unknown>
/** A plain object owning every named field (explicit null is a value, never "missing"). */
export function object(value: unknown, fields: string[]): Obj {
  check(
    !!value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      fields.every((f) => Object.prototype.hasOwnProperty.call(value, f)),
  )
  return value as Obj
}
export const int = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max
export const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.length <= max
export const hex32 = (value: unknown) => typeof value === 'string' && HEX32.test(value)
export const hex64 = (value: unknown) => typeof value === 'string' && HEX64.test(value)
export const nullable = (value: unknown, ok: (v: unknown) => boolean) => value === null || ok(value)
export const oneOf = <T extends string>(value: unknown, values: readonly T[]): value is T =>
  typeof value === 'string' && (values as readonly string[]).includes(value)
export const list = (value: unknown, min: number, max: number) =>
  Array.isArray(value) && value.length >= min && value.length <= max

function readPolicy(value: unknown): RecordingLifecyclePolicy {
  const p = object(value, [
    'state',
    'revision',
    'changedAt',
    'reason',
    'localCutover',
    'strictAdmission',
  ])
  check(
    oneOf(p.state, POLICY_STATES) &&
      int(p.revision, 0) &&
      nullable(p.changedAt, (v) => int(v, 0)) &&
      nullable(p.reason, (v) => text(v, 64)) &&
      oneOf(p.localCutover, ['none', 'draining', 'complete'] as const) &&
      typeof p.strictAdmission === 'boolean',
  )
  return p as RecordingLifecyclePolicy
}
export function readTvLifecycleStatus(value: unknown): RecordingLifecycleStatus {
  const s = object(value, ['policy', 'configured', 'enableExplanation', 'disableExplanation'])
  readPolicy(s.policy)
  check(
    typeof s.configured === 'boolean' &&
      text(s.enableExplanation, 2000) &&
      text(s.disableExplanation, 2000),
  )
  return s as RecordingLifecycleStatus
}
const reasons = (value: unknown) =>
  list(value, 0, LIFECYCLE_REASONS.length) &&
  (value as unknown[]).every((r) => oneOf(r, LIFECYCLE_REASONS))
export function readTvLifecycleRecording(value: unknown, id: string): RecordingLifecycleRecording {
  const r = object(value, [
    'recordingId',
    'title',
    'state',
    'revision',
    'operationId',
    'changedAt',
    'kept',
    'canHide',
    'hideReasons',
    'canRecover',
    'recoverReasons',
  ])
  check(
    r.recordingId === id &&
      text(r.title, 1000) &&
      oneOf(r.state, MEDIA_STATES) &&
      int(r.revision, 0) &&
      nullable(r.operationId, hex32) &&
      nullable(r.changedAt, (v) => int(v, 0)) &&
      typeof r.kept === 'boolean' &&
      typeof r.canHide === 'boolean' &&
      reasons(r.hideReasons) &&
      typeof r.canRecover === 'boolean' &&
      reasons(r.recoverReasons) &&
      // A reported ability never contradicts its own refusal list.
      r.canHide === ((r.hideReasons as unknown[]).length === 0) &&
      r.canRecover === ((r.recoverReasons as unknown[]).length === 0) &&
      (!r.canRecover || hex32(r.operationId)),
  )
  return r as RecordingLifecycleRecording
}
function readReview(value: unknown, action: 'hide' | 'recover', expected: string[]) {
  const r = object(value, [
    'id',
    'action',
    'operationId',
    'digest',
    'expiresAt',
    'items',
    'note',
    'explanation',
  ])
  check(
    hex32(r.id) &&
      r.action === action &&
      (action === 'hide' ? r.operationId === null : hex32(r.operationId)) &&
      hex64(r.digest) &&
      int(r.expiresAt, 1) &&
      list(r.items, 1, MAX_ITEMS) &&
      text(r.note, 1000) &&
      text(r.explanation, 2000),
  )
  const ids = (r.items as unknown[]).map((item) => {
    const i = object(item, ['recordingId', 'title', 'revision'])
    check(hex32(i.recordingId) && text(i.title, 1000) && int(i.revision, 0))
    return i.recordingId as string
  })
  // The review must name exactly the recordings that were asked for.
  check(sameSet(ids, expected))
  return r as RecordingLifecycleReview
}
export const sameSet = (a: string[], b: string[]) =>
  a.length === b.length &&
  new Set(a).size === a.length &&
  [...a].sort().join() === [...b].sort().join()
export function readOperation(value: unknown): RecordingLifecycleOperation {
  const o = object(value, [
    'id',
    'action',
    'fromOperationId',
    'createdAt',
    'note',
    'items',
    'superseded',
  ])
  check(
    hex32(o.id) &&
      oneOf(o.action, ['hide', 'recover'] as const) &&
      nullable(o.fromOperationId, hex32) &&
      int(o.createdAt, 0) &&
      text(o.note, 1000) &&
      list(o.items, 1, 64) &&
      typeof o.superseded === 'boolean',
  )
  for (const item of o.items as unknown[]) {
    const i = object(item, ['recordingId', 'title', 'applied', 'current', 'superseded'])
    check(
      hex32(i.recordingId) &&
        text(i.title, 1000) &&
        oneOf(i.applied, MEDIA_STATES) &&
        oneOf(i.current, MEDIA_STATES) &&
        typeof i.superseded === 'boolean',
    )
  }
  return o as RecordingLifecycleOperation
}
/** A receipt must describe exactly the recorded request: action and recordings. */
function readReceipt(value: unknown, entry: PendingEntry): RecordingLifecycleReceipt {
  const r = object(value, ['reviewId', 'digest', 'operation', 'replayed'])
  const operation = readOperation(r.operation)
  check(
    r.reviewId === entry.target &&
      r.digest === JSON.parse(entry.body).digest &&
      typeof r.replayed === 'boolean' &&
      operation.action === (entry.kind === 'lifecycle-hide' ? 'hide' : 'recover') &&
      sameSet(
        operation.items.map((i) => i.recordingId),
        entry.items,
      ),
  )
  return r as RecordingLifecycleReceipt
}
function readPolicyReview(value: unknown, action: 'enable' | 'disable', revision: number) {
  const r = object(value, ['id', 'action', 'revision', 'digest', 'expiresAt', 'explanation'])
  check(
    hex32(r.id) &&
      r.action === action &&
      r.revision === revision &&
      hex64(r.digest) &&
      int(r.expiresAt, 1) &&
      text(r.explanation, 2000),
  )
  return r as RecordingLifecyclePolicyReview
}
function readPolicyReceipt(value: unknown, entry: PendingEntry): RecordingLifecyclePolicyReceipt {
  const r = object(value, [
    'reviewId',
    'digest',
    'action',
    'appliedRevision',
    'replayed',
    'superseded',
    'policy',
  ])
  check(
    r.reviewId === entry.target &&
      r.digest === JSON.parse(entry.body).digest &&
      r.action === entry.action &&
      int(r.appliedRevision, 1) &&
      typeof r.replayed === 'boolean' &&
      typeof r.superseded === 'boolean',
  )
  readPolicy(r.policy)
  return r as RecordingLifecyclePolicyReceipt
}

// ------------------------------------------------------------ shared sending

export type SendResult<T> =
  | { kind: 'done'; answer: T; settled: boolean }
  /** No definite answer: the record stays unknown. */
  | { kind: 'unknown' }
  /** First attempt definitely refused: nothing was applied; the record is settled. */
  | { kind: 'refused'; message: string }
  /** An exact retry was refused: that proves nothing; the record stays unknown. */
  | { kind: 'retry-refused'; message: string }
  /** Nothing was sent (the record could not be stored, or is no longer tracked). */
  | { kind: 'not-sent'; message: string }
/**
 * Records `entry` durably, then sends exactly its path and body. Settles the
 * record only on a definite answer for exactly this request: a validated
 * success, or (first attempt only) a definite refusal. A retry refusal, a lost
 * or unreadable answer leaves it unknown. Never retries by itself.
 */
export async function sendRecorded<T>(
  host: ManagementHost,
  entry: PendingEntry,
  read: (answer: unknown) => T,
  retry: boolean,
): Promise<SendResult<T>> {
  if (!retry)
    try {
      await host.pending.add(entry)
    } catch (e) {
      return {
        kind: 'not-sent',
        message: e instanceof PendingRefused ? e.message : 'Nothing was sent.',
      }
    }
  else if (!host.pending.get(entry.id))
    return { kind: 'not-sent', message: 'This change is no longer tracked. Nothing was sent.' }
  let answer: unknown
  try {
    answer = await host.request<unknown>(entry.path, 'POST', JSON.parse(entry.body), entry.profile)
  } catch (e) {
    if (uncertainLifecycleOutcome(e)) return { kind: 'unknown' }
    if (retry) return { kind: 'retry-refused', message: UNKNOWN_SEND_REFUSED((e as Error).message) }
    // A definite refusal of the first attempt: nothing was applied.
    await host.pending.settle(entry.id)
    return { kind: 'refused', message: (e as Error).message }
  }
  let value: T
  try {
    value = read(answer)
  } catch {
    return { kind: 'unknown' }
  }
  const settled = await host.pending.settle(entry.id)
  return { kind: 'done', answer: value, settled }
}
export const RECORD_KEPT =
  ' This TV could not update its record, so the change may still be listed as unconfirmed.'
export function pendingEntry(
  actor: PendingActor,
  kind: PendingKind,
  path: string,
  body: Record<string, unknown>,
  target: string,
  extra: { action?: PendingEntry['action']; items?: string[]; recording?: string | null } = {},
): PendingEntry {
  return {
    id: newPendingId(),
    origin: actor.origin,
    account: actor.account,
    profile: actor.profile,
    kind,
    path,
    body: JSON.stringify(body),
    target,
    action: extra.action ?? null,
    items: [...(extra.items ?? [])].sort(),
    recording: extra.recording ?? null,
    createdAt: Date.now(),
  }
}
/** Validates an exact retry's answer for any lifecycle record. */
export function readLifecycleAnswer(entry: PendingEntry, answer: unknown) {
  return entry.kind === 'lifecycle-policy'
    ? lifecyclePolicyReceiptText(readPolicyReceipt(answer, entry))
    : tvLifecycleReceipt(readReceipt(answer, entry))
}

// ------------------------------------------------------------- text

export function tvPolicyLines(s: RecordingLifecycleStatus) {
  const p = s.policy
  const lines = [
    p.state === 'active'
      ? 'Recording media actions (reviewed hide and recovery) are on.'
      : p.state === 'draining'
        ? 'Recording media actions are turning on: this server is still stopping older recording players. Hides wait until that has actually finished.'
        : p.state === 'paused'
          ? RECORDING_LIFECYCLE_PAUSED_EXPLANATION
          : 'Recording media actions are off.',
  ]
  if (p.state !== 'off' && p.state !== 'paused' && p.localCutover !== 'complete')
    lines.push('Older recording players on this server are still being stopped.')
  if (p.strictAdmission) lines.push(RECORDING_LIFECYCLE_STRICT_NOTE)
  if (!s.configured) lines.push('Recording storage is not configured on this server.')
  return lines
}
export function tvLifecycleLines(s: RecordingLifecycleStatus, r: RecordingLifecycleRecording) {
  const lines = tvPolicyLines(s)
  lines.push(
    r.state === 'available'
      ? 'Media: available.'
      : r.state === 'hidden'
        ? 'Media: hidden by a reviewed operation. Nothing was deleted.'
        : 'Media: permanently removed. Its history is kept.',
  )
  if (r.kept) lines.push('A permanent keep protects this recording.')
  if (r.state === 'available' && !r.canHide)
    for (const reason of new Set(r.hideReasons))
      lines.push(`Cannot hide now: ${recordingLifecycleReasonText[reason]}`)
  if (r.state === 'hidden' && !r.canRecover)
    for (const reason of new Set(r.recoverReasons))
      lines.push(`Cannot recover now: ${recordingLifecycleReasonText[reason]}`)
  return lines
}
export function tvLifecycleReceipt(receipt: RecordingLifecycleReceipt) {
  const verb = receipt.operation.action === 'hide' ? 'hidden' : 'made available again'
  const base = receipt.replayed
    ? `This confirmation was already applied; nothing was applied again. Its media was ${verb}.`
    : `Media ${verb}. Nothing was deleted and history is unchanged.`
  return receipt.operation.superseded
    ? `${base} A later decision has since changed it; the current state is shown.`
    : base
}
export function lifecyclePolicyReceiptText(r: RecordingLifecyclePolicyReceipt) {
  const base = r.replayed
    ? 'This settings change was already applied; nothing was applied again.'
    : r.action === 'enable'
      ? r.policy.state === 'active'
        ? 'Recording media actions are on.'
        : 'Recording media actions are turning on. Older recording players are still stopping; hides wait until they have.'
      : 'Recording media actions are off. Hidden recordings stay hidden and can be recovered.'
  const strict = r.policy.strictAdmission ? ` ${RECORDING_LIFECYCLE_STRICT_NOTE}` : ''
  return `${r.superseded ? `${base} A newer settings decision has since replaced it.` : base}${strict}`
}
export const pendingLabel = (e: PendingEntry) =>
  e.kind === 'lifecycle-policy'
    ? `Turning recording media actions ${e.action === 'enable' ? 'on' : 'off'}`
    : e.kind === 'lifecycle-hide'
      ? `Hiding ${e.items.length === 1 ? 'one recording' : `${e.items.length} recordings`}`
      : e.kind === 'lifecycle-recover'
        ? `Recovering ${e.items.length === 1 ? 'one recording' : `${e.items.length} recordings`}`
        : e.kind === 'retention-policy'
          ? e.action === 'disable'
            ? 'Turning recording retention off'
            : 'Confirming a recording retention policy'
          : e.kind === 'retention-hide'
            ? `Retention hide of ${e.items.length === 1 ? 'one recording' : `${e.items.length} recordings`}`
            : `Dismissing ${e.items.length === 1 ? 'one proposed recording' : `${e.items.length} proposed recordings`}`

// -------------------------------------------------- one recording's media

/** Status page for one recording; an unconfirmed change for it is shown first. */
export async function recordingLifecyclePage(
  host: ManagementHost,
  id: string,
  view: { notice?: string; focus?: string } = {},
) {
  const actor = host.actor()
  if (!actor) return host.recording(id)
  const open = host.pending
    .list(actor)
    .find(
      (e) => (e.kind === 'lifecycle-hide' || e.kind === 'lifecycle-recover') && e.recording === id,
    )
  if (open) return host.resolve(open.id)
  host.page('Recording media availability', () => void host.recording(id))
  const alive = host.guard()
  const waiting = host.line('Checking recording media status…')
  let status: RecordingLifecycleStatus, recording: RecordingLifecycleRecording
  try {
    const [s, r] = await Promise.all([
      host.request<unknown>(`${PATH}/status`, 'GET', undefined, actor.profile),
      host.request<unknown>(`${PATH}/recordings/${id}`, 'GET', undefined, actor.profile),
    ])
    status = readTvLifecycleStatus(s)
    recording = readTvLifecycleRecording(r, id)
  } catch (e) {
    if (!alive()) return
    waiting.remove()
    host.line(
      unsupportedRoute(e)
        ? LIFECYCLE_UNSUPPORTED
        : `Lantern could not read this recording’s media status, so it is not known whether it is available. ${(e as Error).message}`,
    )
    if (!unsupportedRoute(e))
      host.button('Read status again', () => recordingLifecyclePage(host, id))
    host.button('Back to recording', () => host.recording(id))
    host.focus(view.focus)
    return
  }
  if (!alive()) return
  waiting.remove()
  host.line(recording.title)
  for (const line of tvLifecycleLines(status, recording)) host.line(line)
  if (view.notice) host.line(view.notice)
  host.line(LIFECYCLE_POLICY_ELSEWHERE)
  if (recording.canHide)
    host.button('Review hiding this media', () => prepare(host, id, recording, 'hide'))
  if (recording.canRecover)
    host.button('Review recovering this media', () => prepare(host, id, recording, 'recover'))
  host.button('Refresh status', () => recordingLifecyclePage(host, id))
  host.button('Back to recording', () => host.recording(id))
  host.focus(view.focus)
}

async function prepare(
  host: ManagementHost,
  id: string,
  recording: RecordingLifecycleRecording,
  action: 'hide' | 'recover',
) {
  const actor = host.actor()
  if (!actor) return
  const alive = host.guard()
  host.lock()
  let review: RecordingLifecycleReview
  try {
    review = readReview(
      await host.request<unknown>(
        `${PATH}/${action === 'hide' ? 'hide-previews' : 'recovery-previews'}`,
        'POST',
        action === 'hide'
          ? { items: [{ id, revision: recording.revision }] }
          : { operationId: recording.operationId, items: [{ id, revision: recording.revision }] },
        actor.profile,
      ),
      action,
      [id],
    )
  } catch (e) {
    if (!alive()) return
    return recordingLifecyclePage(host, id, {
      notice: uncertainLifecycleOutcome(e)
        ? 'Lantern could not prepare the review. Nothing was changed; try again.'
        : (e as Error).message,
    })
  }
  if (alive()) lifecycleReview(host, id, review)
}

/** Server facts first; the safe choice comes first and takes focus. */
function lifecycleReview(
  host: ManagementHost,
  id: string,
  review: RecordingLifecycleReview,
  view: { notice?: string; acknowledged?: boolean } = {},
) {
  let acknowledged = !!view.acknowledged
  const hide = review.action === 'hide'
  const safe = hide ? 'Keep media available' : 'Keep media hidden'
  host.page(hide ? 'Review hiding recording media' : 'Review recovering recording media', () => {
    void recordingLifecyclePage(host, id)
  })
  host.line(review.explanation)
  for (const item of review.items.slice(0, MAX_ITEMS)) host.line(`Recording · ${item.title}`)
  host.line(`This review expires at ${new Date(review.expiresAt).toLocaleString()}.`)
  if (view.notice) host.line(view.notice)
  host.button(safe, () => recordingLifecyclePage(host, id))
  const ackText = () =>
    `${acknowledged ? 'Acknowledged' : 'Not acknowledged'} · ${
      hide
        ? 'Everyone loses playback of this media until a separate recovery review'
        : 'This media becomes playable again for everyone allowed to see it'
    }`
  const ack = host.toggle(() => {
    acknowledged = !acknowledged
    ack.textContent = ackText()
  })
  ack.textContent = ackText()
  host.button(hide ? 'Hide media' : 'Recover media', () => {
    if (!acknowledged) throw new Error('Acknowledge what this review changes first.')
    if (review.expiresAt <= Date.now())
      throw new Error('This review expired. Go back and review again.')
    return confirm(host, id, review)
  })
  host.focus(safe)
}

async function confirm(host: ManagementHost, id: string, review: RecordingLifecycleReview) {
  const actor = host.actor()
  if (!actor) return
  const alive = host.guard()
  host.lock()
  const hide = review.action === 'hide'
  const entry = pendingEntry(
    actor,
    hide ? 'lifecycle-hide' : 'lifecycle-recover',
    `${PATH}/${hide ? 'hide-previews' : 'recovery-previews'}/${review.id}/confirm`,
    { digest: review.digest, acknowledge: true },
    review.id,
    { items: review.items.map((i) => i.recordingId), recording: id },
  )
  const result = await sendRecorded(host, entry, (a) => readReceipt(a, entry), false)
  if (!alive()) return
  if (result.kind === 'unknown' || result.kind === 'retry-refused') return host.resolve(entry.id)
  if (result.kind !== 'done') return recordingLifecyclePage(host, id, { notice: result.message })
  await recordingLifecyclePage(host, id, {
    notice: tvLifecycleReceipt(result.answer) + (result.settled ? '' : RECORD_KEPT),
  })
}

// ------------------------------------------------- policy (enable/disable)

/** Policy lines plus the reviewed on/off control, for the management page. */
export function lifecyclePolicySection(host: ManagementHost, status: RecordingLifecycleStatus) {
  for (const line of tvPolicyLines(status)) host.line(line)
  const p = status.policy
  const enable = p.state === 'off' || p.state === 'paused'
  host.button(
    enable
      ? 'Review turning recording media actions on'
      : 'Review turning recording media actions off',
    () => preparePolicy(host, enable ? 'enable' : 'disable', p.revision),
  )
}
export function readLifecycleManagementStatus(value: unknown) {
  return readTvLifecycleStatus(value)
}
async function preparePolicy(host: ManagementHost, action: 'enable' | 'disable', revision: number) {
  const actor = host.actor()
  if (!actor) return
  const alive = host.guard()
  host.lock()
  let review: RecordingLifecyclePolicyReview
  try {
    review = readPolicyReview(
      await host.request<unknown>(
        `${PATH}/policy-previews`,
        'POST',
        { action, expectedRevision: revision },
        actor.profile,
      ),
      action,
      revision,
    )
  } catch (e) {
    if (!alive()) return
    return host.home(
      uncertainLifecycleOutcome(e)
        ? 'Lantern could not prepare the review. Nothing was changed; try again.'
        : (e as Error).message,
    )
  }
  if (alive()) policyReview(host, review)
}
function policyReview(host: ManagementHost, review: RecordingLifecyclePolicyReview) {
  let acknowledged = false
  const enable = review.action === 'enable'
  const safe = 'Keep current setting'
  host.page(
    enable
      ? 'Review turning recording media actions on'
      : 'Review turning recording media actions off',
    () => void host.home(),
  )
  host.line(review.explanation)
  host.line(`This review applies to settings revision ${review.revision}.`)
  host.line(
    enable
      ? 'After confirming, this server first stops older recording players; hides wait until that has actually finished.'
      : 'Turning these actions off does not end strict admission: older recording players stay refused by this server until it restarts.',
  )
  host.line(`This review expires at ${new Date(review.expiresAt).toLocaleString()}.`)
  host.button(safe, () => host.home())
  const ackText = () =>
    `${acknowledged ? 'Acknowledged' : 'Not acknowledged'} · ${
      enable
        ? 'Administrators can hide exactly reviewed recordings, and older recording players are refused'
        : 'New hides stop; hidden recordings stay hidden and recoverable'
    }`
  const ack = host.toggle(() => {
    acknowledged = !acknowledged
    ack.textContent = ackText()
  })
  ack.textContent = ackText()
  host.button(enable ? 'Turn on' : 'Turn off', () => {
    if (!acknowledged) throw new Error('Acknowledge what this setting changes first.')
    if (review.expiresAt <= Date.now())
      throw new Error('This review expired. Go back and review again.')
    return confirmPolicy(host, review)
  })
  host.focus(safe)
}
async function confirmPolicy(host: ManagementHost, review: RecordingLifecyclePolicyReview) {
  const actor = host.actor()
  if (!actor) return
  const alive = host.guard()
  host.lock()
  const entry = pendingEntry(
    actor,
    'lifecycle-policy',
    `${PATH}/policy-previews/${review.id}/confirm`,
    { digest: review.digest, acknowledge: true },
    review.id,
    { action: review.action },
  )
  const result = await sendRecorded(host, entry, (a) => readPolicyReceipt(a, entry), false)
  if (!alive()) return
  if (result.kind === 'unknown' || result.kind === 'retry-refused') return host.resolve(entry.id)
  if (result.kind !== 'done') return host.home(result.message)
  return host.home(lifecyclePolicyReceiptText(result.answer) + (result.settled ? '' : RECORD_KEPT))
}
export { MAX_ITEMS as LIFECYCLE_MAX_ITEMS }
export type { PendingEntry }
export const LIFECYCLE_PATH = PATH
export const isHex32 = (value: string) => HEX32.test(value)
