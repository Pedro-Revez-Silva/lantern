/**
 * Per-file review of a completed download's episode boundaries
 * (docs/combined-download-review.md). Native server administrators only.
 *
 * A file of a tracked series download offers **Review episode boundaries**.
 * The administrator explicitly chooses 2–8 native episodes of the download's
 * title and season scope (nothing is preselected or inferred) and enters each
 * episode's start and end on the file's own clock, then reviews the exact
 * frames, every unplayed part and the consequences before an explicit,
 * acknowledged confirmation. Typing never writes; a refused step keeps the
 * draft.
 *
 * Every request carries the profile that started it, and all state lives in
 * this module keyed by profile (and title), not in the polled job list, so a
 * list refresh, a job disappearing, leaving the page or switching profiles
 * never loses an open review or a confirmation. A confirmation is remembered
 * BEFORE it is sent (also in this tab's session storage, for a page reload);
 * while it is in flight or its outcome is unknown, no other review or import
 * of that file can start, the dialog cannot be dismissed and only an exact,
 * read-only status check or an explicit confirmation of the SAME review is
 * offered. Nothing is ever resent automatically. Only a validated answer for
 * that exact review settles it; a late answer only updates its own profile.
 */
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { FileStack } from 'lucide-react'
import { ApiError, api, useApp } from '../lib/client'
import type { DownloadJob, Title } from '../lib/types'
import {
  COMBINED_LIMITS,
  SEGMENT_MODE_REASON,
  SEGMENT_PGS_NOTICE,
  parseClock,
  preciseClock,
} from '../lib/combined-episodes'
import {
  COMBINED_DOWNLOAD_LIMITS as DL,
  COMBINED_DOWNLOAD_PATH as PATH,
  COMBINED_DOWNLOAD_TEXT as TEXT,
  type CombinedDownloadFacts,
  type CombinedDownloadReceipt,
  type CombinedDownloadReview,
  type CombinedDownloadStatus,
} from '../lib/combined-downloads'
import { useNativeAdmin } from './media-keep'
import { Modal } from './ui'

const { minRanges: MIN, maxRanges: MAX } = COMBINED_LIMITS
const HEX32 = /^[a-f0-9]{32}$/,
  HEX64 = /^[a-f0-9]{64}$/
/** No answer, a server failure or an unreadable answer: the write may or may not have applied. */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const local = (at: number) =>
  new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })

// ------------------------------------------------------------- validation

class Unreadable extends Error {
  constructor() {
    super('Lantern returned an answer this page could not read.')
  }
}
const check = (ok: boolean) => {
  if (!ok) throw new Unreadable()
}
const isRange = (r: CombinedDownloadReview['ranges'][number]) =>
  !!r &&
  Number.isSafeInteger(r.ordinal) &&
  typeof r.episodeId === 'string' &&
  Number.isSafeInteger(r.effective?.firstFrame) &&
  Number.isSafeInteger(r.effective?.endFrame) &&
  Number.isFinite(r.duration)
function readFacts(value: unknown, jobId: string, index: number): CombinedDownloadFacts {
  const f = value as CombinedDownloadFacts
  check(
    !!f &&
      HEX32.test(f.candidateId) &&
      f.jobId === jobId &&
      f.fileIndex === index &&
      Array.isArray(f.episodes) &&
      Array.isArray(f.audio) &&
      Number.isSafeInteger(f.frames) &&
      ['tags', 'evidence'].includes(f.audioProof),
  )
  return f
}
function readReview(value: unknown, jobId: string, index: number): CombinedDownloadReview {
  const r = value as CombinedDownloadReview
  check(
    !!r &&
      HEX32.test(r.id) &&
      HEX64.test(r.digest) &&
      r.jobId === jobId &&
      r.fileIndex === index &&
      Number.isSafeInteger(r.expiresAt) &&
      Array.isArray(r.ranges) &&
      r.ranges.length >= MIN &&
      r.ranges.length <= MAX &&
      r.ranges.every(isRange) &&
      Array.isArray(r.excluded),
  )
  return r
}
function readReceipt(value: unknown, summary: Summary): CombinedDownloadReceipt {
  const r = value as CombinedDownloadReceipt
  check(
    !!r &&
      typeof r.replayed === 'boolean' &&
      typeof r.available === 'boolean' &&
      typeof r.importId === 'string' &&
      HEX32.test(r.importId) &&
      typeof r.setId === 'string' &&
      HEX32.test(r.setId) &&
      typeof r.fileId === 'string' &&
      /^download-[a-f0-9]{24}$/.test(r.fileId) &&
      r.reviewId === summary.id &&
      r.reviewDigest === summary.digest &&
      r.jobId === summary.jobId &&
      r.fileIndex === summary.fileIndex &&
      r.title?.id === summary.titleId &&
      typeof r.title.name === 'string' &&
      r.title.name.length > 0 &&
      Number.isSafeInteger(r.at) &&
      r.at > 0 &&
      (r.jobState === null ||
        ['submitting', 'unknown', 'downloading', 'validating', 'imported', 'failed'].includes(
          r.jobState,
        )) &&
      Array.isArray(r.segments) &&
      r.segments.length === summary.ranges.length &&
      r.segments.every(
        (segment, i) =>
          !!segment &&
          typeof segment.segmentId === 'string' &&
          HEX32.test(segment.segmentId) &&
          segment.ordinal === i + 1 &&
          segment.ordinal === summary.ranges[i].ordinal &&
          typeof segment.episodeId === 'string' &&
          segment.episodeId.length > 0 &&
          segment.episodeId.length <= 100 &&
          // Older saved summaries lack episode ids. Their immutable exact
          // review digest is still required above; new summaries also compare ids.
          (summary.ranges[i].episodeId === undefined ||
            segment.episodeId === summary.ranges[i].episodeId),
      ) &&
      new Set(r.segments.map((segment) => segment.segmentId)).size === r.segments.length &&
      new Set(r.segments.map((segment) => segment.episodeId)).size === r.segments.length,
  )
  return r
}
function readStatus(value: unknown, summary: Summary): CombinedDownloadStatus {
  const s = value as CombinedDownloadStatus
  check(
    !!s && s.id === summary.id && ['pending', 'confirmed', 'expired', 'absent'].includes(s.state),
  )
  if (s.state === 'confirmed') readReceipt(s.receipt, summary)
  else check(s.receipt === null)
  return s
}

// ------------------------------------------------------------ shared state

type Target = { jobId: string; index: number; name: string }
type Row = { key: number; episodeId: string; start: string; end: string }
/** The exact review a confirmation was sent for (no paths). */
type Summary = {
  id: string
  digest: string
  jobId: string
  fileIndex: number
  titleId: string
  titleName: string
  name: string
  expiresAt: number
  ranges: {
    ordinal: number
    /** Absent only in a pre-repair saved summary. */
    episodeId?: string
    label: string
    first: number
    end: number
    duration: number
  }[]
}
type Flow = {
  attempt: number
  target: Target
  facts: CombinedDownloadFacts | null
  rows: Row[]
  evidence: string
  review: CombinedDownloadReview | null
  busy: 'inspect' | 'review' | null
  error: string
}
type Pending = {
  summary: Summary
  unknown: boolean
  inFlight: boolean
  note: string
  /** A read-only status check is running. */
  checking?: boolean
}
type Outcome = { id: number; text: string }

const flows = new Map<string, Flow>()
const pendings = new Map<string, Pending>()
const outcomes = new Map<string, Outcome>()
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
const notify = () => listeners.forEach((listener) => listener())
let attempts = 0,
  outcomeIds = 0
const STORAGE = 'lantern:combined-download-confirmation:'
const emptyRows = (): Row[] =>
  Array.from({ length: MIN }, () => ({ key: ++attempts, episodeId: '', start: '', end: '' }))

function persist(profile: string, value: Pending | null) {
  try {
    if (value)
      sessionStorage.setItem(STORAGE + profile, JSON.stringify({ v: 1, summary: value.summary }))
    else sessionStorage.removeItem(STORAGE + profile)
  } catch {
    /* Storage is a convenience across reloads; this tab's memory still holds it. */
  }
}
/** After a page reload, an unresolved confirmation of this tab is unknown, never forgotten. */
function hydrate(profile: string) {
  if (pendings.has(profile)) return
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORAGE + profile) ?? 'null') as {
      v: number
      summary: Summary
    } | null
    const s = saved?.summary
    if (saved?.v === 1 && s && HEX32.test(s.id) && HEX64.test(s.digest) && Array.isArray(s.ranges))
      pendings.set(profile, { summary: s, unknown: true, inFlight: false, note: '' })
  } catch {
    /* Unreadable storage holds nothing. */
  }
}
function remember(profile: string, value: Pending | null) {
  if (value) pendings.set(profile, value)
  else pendings.delete(profile)
  persist(profile, value)
  notify()
}
const flowKey = (profile: string, titleId: string) => `${profile}:${titleId}`
function patch(key: string, attempt: number, change: Partial<Flow>) {
  const current = flows.get(key)
  // A late answer for an abandoned or replaced step changes nothing.
  if (!current || current.attempt !== attempt) return false
  flows.set(key, { ...current, ...change })
  notify()
  return true
}
const message = (e: unknown) =>
  uncertain(e)
    ? 'Lantern could not complete this step. Nothing was imported; try again.'
    : (e as Error).message

/** Test hook: forget this tab's remembered reviews and confirmations. */
export function resetCombinedDownloadMemory() {
  for (const profile of pendings.keys()) persist(profile, null)
  flows.clear()
  pendings.clear()
  outcomes.clear()
  notify()
}

/** Test hook: a page reload forgets this tab's memory but keeps its session storage. */
export function forgetCombinedDownloadTabMemory() {
  flows.clear()
  pendings.clear()
  outcomes.clear()
  notify()
}

// ----------------------------------------------------------------- actions

/** Opens the boundary review of one exact file (an explicit administrator action). */
export async function startCombinedDownloadReview(
  profile: string,
  titleId: string,
  target: Target,
) {
  hydrate(profile)
  const key = flowKey(profile, titleId)
  if (pendings.has(profile) || flows.get(key)?.busy || flows.get(key)?.review) return
  const attempt = ++attempts
  flows.set(key, {
    attempt,
    target,
    facts: null,
    rows: emptyRows(),
    evidence: '',
    review: null,
    busy: 'inspect',
    error: '',
  })
  outcomes.delete(key)
  notify()
  try {
    const facts = readFacts(
      await api<unknown>(
        `${PATH}/jobs/${encodeURIComponent(target.jobId)}/candidates/${target.index}`,
        {},
        profile,
      ),
      target.jobId,
      target.index,
    )
    patch(key, attempt, { facts, busy: null })
  } catch (e) {
    patch(key, attempt, { busy: null, error: message(e) })
  }
}
async function requestReview(profile: string, key: string) {
  const flow = flows.get(key)
  if (!flow?.facts || flow.busy || flow.review || pendings.has(profile)) return
  const ranges = flow.rows.map((r) => ({
    episodeId: r.episodeId,
    start: parseClock(r.start),
    end: parseClock(r.end),
  }))
  patch(key, flow.attempt, { busy: 'review', error: '' })
  try {
    const review = readReview(
      await api<unknown>(
        `${PATH}/reviews`,
        {
          method: 'POST',
          body: JSON.stringify({
            candidateId: flow.facts.candidateId,
            ranges,
            // Plain text only: line breaks become spaces.
            evidence: flow.evidence.replace(/\s+/g, ' ').trim(),
          }),
        },
        profile,
      ),
      flow.target.jobId,
      flow.target.index,
    )
    patch(key, flow.attempt, { review, busy: null })
  } catch (e) {
    // The draft stays exactly as entered.
    patch(key, flow.attempt, { busy: null, error: message(e) })
  }
}
function keepCurrent(profile: string, key: string) {
  const flow = flows.get(key)
  if (!flow?.review || pendings.has(profile)) return
  const id = flow.review.id
  patch(key, flow.attempt, { review: null })
  void api(`${PATH}/reviews/${id}/cancel`, { method: 'POST', body: '{}' }, profile).catch(() => {})
}
function closeFlow(key: string) {
  const flow = flows.get(key)
  if (!flow || flow.busy === 'review' || flow.review) return
  flows.delete(key)
  notify()
}
function summarize(flow: Flow, review: CombinedDownloadReview): Summary {
  return {
    id: review.id,
    digest: review.digest,
    jobId: review.jobId,
    fileIndex: review.fileIndex,
    titleId: review.title.id,
    titleName: review.title.name,
    name: flow.target.name,
    expiresAt: review.expiresAt,
    ranges: review.ranges.map((r) => ({
      ordinal: r.ordinal,
      episodeId: r.episodeId,
      label: `S${r.season} E${r.number} · ${r.name}`,
      first: r.effective.firstFrame,
      end: r.effective.endFrame,
      duration: r.duration,
    })),
  }
}
const receiptText = (r: CombinedDownloadReceipt, s: Summary) =>
  `${r.replayed ? 'This confirmation was already applied; nothing was applied again. ' : ''}Imported ${s.name} as ${r.segments.length} reviewed episode ranges of ${s.titleName}.${r.available ? '' : ' The file is not available right now.'}${r.jobState === 'validating' ? ' Other files of this download still need their own review.' : ''}`
function settle(profile: string, summary: Summary, text: string) {
  const key = flowKey(profile, summary.titleId)
  const flow = flows.get(key)
  if (flow?.review?.id === summary.id) flows.delete(key)
  outcomes.set(key, { id: ++outcomeIds, text })
  remember(profile, null)
}
/**
 * Sends (or, explicitly, sends again) the confirmation of one exact review.
 * The attempt is remembered for this profile before the request leaves.
 */
async function confirmReview(profile: string, summary: Summary, retry: boolean) {
  const shared = pendings.get(profile)
  if (shared?.inFlight || shared?.checking || (shared && shared.summary.id !== summary.id)) return
  const attempt: Pending = { summary, unknown: retry, inFlight: true, note: '' }
  remember(profile, attempt)
  try {
    const receipt = readReceipt(
      await api<unknown>(
        `${PATH}/reviews/${summary.id}/confirm`,
        { method: 'POST', body: JSON.stringify({ digest: summary.digest, acknowledge: true }) },
        profile,
      ),
      summary,
    )
    if (pendings.get(profile) !== attempt) return
    settle(profile, summary, receiptText(receipt, summary))
  } catch (e) {
    if (pendings.get(profile) !== attempt) return
    if (uncertain(e) || retry)
      remember(profile, {
        summary,
        unknown: true,
        inFlight: false,
        note: uncertain(e)
          ? retry
            ? 'Lantern still did not confirm this.'
            : ''
          : `That confirmation was refused: ${(e as Error).message} Whether the earlier one was applied is still unconfirmed; check it.`,
      })
    else {
      // Definitive refusal: nothing was imported and the draft stays for a new review.
      remember(profile, null)
      const key = flowKey(profile, summary.titleId)
      const flow = flows.get(key)
      if (flow?.review?.id === summary.id)
        patch(key, flow.attempt, {
          review: null,
          error: `${(e as Error).message} Nothing was imported; your choices are kept, so review them again.`,
        })
      else
        outcomes.set(key, {
          id: ++outcomeIds,
          text: `${(e as Error).message} Nothing was imported; review the file again.`,
        })
      notify()
    }
  }
}
/** Read-only: the exact state of the remembered review. Never sends it again. */
async function checkReview(profile: string, summary: Summary) {
  const shared = pendings.get(profile)
  if (!shared || shared.inFlight || shared.checking || shared.summary.id !== summary.id) return
  const checking: Pending = { ...shared, checking: true }
  remember(profile, checking)
  const back = (note: string) => {
    if (pendings.get(profile) === checking) remember(profile, { ...shared, checking: false, note })
  }
  try {
    const status = readStatus(
      await api<unknown>(`${PATH}/reviews/${summary.id}`, {}, profile),
      summary,
    )
    if (pendings.get(profile) !== checking) return
    if (status.state === 'confirmed')
      settle(profile, summary, receiptText(status.receipt!, summary))
    else if (status.state === 'pending')
      back(
        'Lantern has not applied this review yet, but an earlier confirmation may still be on its way. Check again, or confirm this same review again (it is applied at most once).',
      )
    else
      settle(
        profile,
        summary,
        `That confirmation was never applied: the review ${status.state === 'expired' ? 'expired' : 'was replaced or cancelled'}. Nothing was imported; review the file again.`,
      )
  } catch (e) {
    back(`Lantern could not check this confirmation: ${message(e)}`)
  }
}

// -------------------------------------------------------------- components

/** True while this profile has a confirmation in flight or unresolved for this exact file. */
export function useCombinedDownloadLock(jobId: string, index: number) {
  const app = useApp(),
    profile = app.profile?.id ?? ''
  return useSyncExternalStore(
    subscribe,
    () => {
      const p = profile ? pendings.get(profile) : undefined
      return !!p && p.summary.jobId === jobId && p.summary.fileIndex === index
    },
    () => false,
  )
}

/** Entry point beside one completed, not yet imported file of a series download. */
export function CombinedDownloadStart({
  title,
  job,
  file,
}: {
  title: Title
  job: Pick<DownloadJob, 'id'>
  file: Pick<NonNullable<DownloadJob['files']>[number], 'index' | 'name' | 'complete' | 'imported'>
}) {
  const app = useApp(),
    admin = useNativeAdmin(),
    profile = app.profile?.id ?? ''
  const blocked = useSyncExternalStore(
    subscribe,
    () => {
      if (!profile) return true
      const flow = flows.get(flowKey(profile, title.id))
      return pendings.has(profile) || !!flow?.busy || !!flow?.review
    },
    () => true,
  )
  if (!admin || title.kind !== 'series' || !file.complete || file.imported || !profile) return null
  return (
    <button
      type="button"
      className="button secondary compact"
      disabled={blocked}
      onClick={() =>
        void startCombinedDownloadReview(profile, title.id, {
          jobId: job.id,
          index: file.index,
          name: file.name,
        })
      }
    >
      <FileStack size={16} aria-hidden="true" /> Review episode boundaries
    </button>
  )
}

/**
 * Mounted once in the acquisition panel, beside (not inside) the polled job
 * list. Renders this profile's open review and any unresolved confirmation.
 */
export function CombinedDownloadSection({ title }: { title: Title }) {
  const admin = useNativeAdmin(),
    app = useApp()
  if (!admin || title.kind !== 'series' || !app.profile) return null
  return <Section key={app.profile.id} profile={app.profile.id} title={title} />
}

function Section({ profile, title }: { profile: string; title: Title }) {
  const app = useApp(),
    heading = useId()
  const key = flowKey(profile, title.id)
  // The unresolved confirmation this visit found when it arrived, if any.
  const [arrived] = useState(() => {
    hydrate(profile)
    const found = pendings.get(profile)
    return found?.unknown && !found.inFlight ? found.summary.id : null
  })
  const flow = useSyncExternalStore(
    subscribe,
    () => flows.get(key) ?? null,
    () => null,
  )
  const pending = useSyncExternalStore(
    subscribe,
    () => pendings.get(profile) ?? null,
    () => null,
  )
  const outcome = useSyncExternalStore(
    subscribe,
    () => outcomes.get(key) ?? null,
    () => null,
  )
  const refreshed = useRef(outcome?.id ?? 0)
  const checked = useRef(false)
  const [acknowledged, setAcknowledged] = useState(false)
  const reviewId = pending?.summary.id ?? flow?.review?.id ?? null
  // A new review (or a remembered one on a new visit) needs a new acknowledgement.
  useEffect(() => setAcknowledged(false), [reviewId])
  // A settled outcome refreshes this profile's own lists (never another profile's).
  const activeProfile = app.profile?.id,
    refresh = app.refresh
  useEffect(() => {
    if (outcome && outcome.id !== refreshed.current && activeProfile === profile) {
      refreshed.current = outcome.id
      void refresh().catch(() => {})
    }
  }, [outcome, profile, activeProfile, refresh])
  // A new visit that finds an unresolved confirmation checks its exact state once
  // (read-only; it is never sent again automatically).
  useEffect(() => {
    if (checked.current || !pending || pending.summary.id !== arrived) return
    checked.current = true
    void checkReview(profile, pending.summary)
  }, [pending, profile, arrived])
  if (app.profile?.id !== profile) return null

  const facts = flow?.facts ?? null
  const rows = flow?.rows ?? []
  const parsed = rows.map((r) => ({
    episodeId: r.episodeId,
    start: parseClock(r.start),
    end: parseClock(r.end),
  }))
  const chosen = parsed.map((r) => r.episodeId).filter(Boolean)
  const duplicate = new Set(chosen).size !== chosen.length
  const busy = !!flow?.busy || !!pending
  const ready =
    !!facts &&
    rows.length >= MIN &&
    rows.length <= MAX &&
    parsed.every((r) => r.episodeId && r.start !== null && r.end !== null) &&
    !duplicate &&
    (flow?.evidence.trim().length ?? 0) >= DL.minEvidence
  const update = (change: Partial<Flow>) => {
    if (flow && !flow.busy && !flow.review) patch(key, flow.attempt, change)
  }
  const edit = (rowKey: number, change: Partial<Omit<Row, 'key'>>) =>
    update({ rows: rows.map((r) => (r.key === rowKey ? { ...r, ...change } : r)) })

  if (!flow && !pending && !outcome) return null
  return (
    <div className="combined-download-review" aria-labelledby={heading}>
      <h3 id={heading}>Episode boundaries of a downloaded file</h3>
      {outcome ? <p role="status">{outcome.text}</p> : null}
      {flow ? (
        <div className="download-files">
          <p>
            <strong>{flow.target.name}</strong>
          </p>
          {flow.error ? (
            <p className="form-error" role="alert">
              {flow.error}
            </p>
          ) : null}
          {flow.busy === 'inspect' ? (
            <p role="status">Checking the download and inspecting every frame of this file…</p>
          ) : null}
          {facts ? (
            <form
              aria-label="Episode ranges of this file"
              onSubmit={(event) => {
                event.preventDefault()
                if (ready && !busy) void requestReview(profile, key)
              }}
            >
              <p>
                {preciseClock(facts.duration)} · {facts.frameRate} · {facts.width}×{facts.height} ·{' '}
                {facts.frames} frames · {facts.audio.length} audio · {facts.textCaptions} text
                captions
                {facts.bitmapCaptions ? ` · ${facts.bitmapCaptions} bitmap` : ''}
              </p>
              <p className="field-hint">
                Audio: {facts.audio.map((a) => `${a.language} (${a.label})`).join('; ')}.{' '}
                {facts.audioProof === 'tags'
                  ? 'A language tag matches the acquisition policy; tags are not proof of what is spoken.'
                  : 'No language tag matches the acquisition policy: your evidence must cover the audio.'}
              </p>
              <p className="field-hint">
                Choose each range’s episode of {facts.title.name}
                {facts.seasons ? ` (season ${facts.seasons.join(', ')} of this download)` : ''} and
                enter its start and end on this file’s own clock (seconds, m:ss.fff or h:mm:ss.fff;
                the end is exclusive), in source order. Nothing is chosen for you.
                {facts.otherFiles
                  ? ` The other ${facts.otherFiles} file(s) of this download are not affected.`
                  : ''}
              </p>
              {rows.map((range, i) => (
                <fieldset key={range.key}>
                  <legend>Range {i + 1}</legend>
                  <label>
                    Episode
                    <select
                      value={range.episodeId}
                      disabled={busy}
                      aria-invalid={
                        range.episodeId !== '' &&
                        chosen.filter((value) => value === range.episodeId).length > 1
                      }
                      onChange={(e) => edit(range.key, { episodeId: e.target.value })}
                    >
                      <option value="">Choose an episode</option>
                      {facts.episodes.map((ep) => (
                        <option key={ep.episodeId} value={ep.episodeId}>
                          S{ep.season} E{ep.number} · {ep.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {(['start', 'end'] as const).map((edge) => (
                    <label key={edge}>
                      {edge === 'start' ? 'Starts at' : 'Ends before'}
                      <input
                        type="text"
                        inputMode="decimal"
                        value={range[edge]}
                        disabled={busy}
                        aria-invalid={range[edge] !== '' && parseClock(range[edge]) === null}
                        onChange={(e) => edit(range.key, { [edge]: e.target.value })}
                      />
                    </label>
                  ))}
                  <button
                    type="button"
                    className="text-button"
                    aria-label={`Remove range ${i + 1}`}
                    disabled={busy || rows.length <= MIN}
                    onClick={() => update({ rows: rows.filter((r) => r.key !== range.key) })}
                  >
                    Remove
                  </button>
                </fieldset>
              ))}
              <p className="field-hint" aria-live="polite">
                {rows.length} of {MAX} ranges
                {duplicate ? '. Each range needs a different episode.' : ''}
              </p>
              <button
                type="button"
                className="button secondary compact"
                disabled={busy || rows.length >= MAX}
                onClick={() =>
                  update({
                    rows: [...rows, { key: ++attempts, episodeId: '', start: '', end: '' }],
                  })
                }
              >
                Add a range
              </button>
              <label>
                How you identified these episodes, their audio and boundaries
                <textarea
                  value={flow.evidence}
                  rows={2}
                  maxLength={DL.evidenceLength}
                  disabled={busy}
                  placeholder={TEXT.evidenceHint}
                  onChange={(e) => update({ evidence: e.target.value })}
                />
              </label>
              <div className="inbox-actions">
                <button
                  type="button"
                  className="button secondary compact"
                  disabled={busy}
                  onClick={() => closeFlow(key)}
                >
                  Close without importing
                </button>
                <button type="submit" className="button primary compact" disabled={!ready || busy}>
                  {flow.busy === 'review' ? 'Checking exact frames…' : 'Review boundaries'}
                </button>
              </div>
            </form>
          ) : flow.busy ? null : (
            <button
              type="button"
              className="button secondary compact"
              onClick={() => closeFlow(key)}
            >
              Close
            </button>
          )}
        </div>
      ) : null}
      {pending || flow?.review ? (
        <ReviewDialog
          summary={pending?.summary ?? summarize(flow!, flow!.review!)}
          review={
            flow?.review?.id === (pending?.summary.id ?? flow?.review?.id)
              ? (flow?.review ?? null)
              : null
          }
          pending={pending}
          acknowledged={acknowledged}
          onAcknowledge={setAcknowledged}
          onKeep={() => keepCurrent(profile, key)}
          onConfirm={(summary, retry) => void confirmReview(profile, summary, retry)}
          onCheck={(summary) => void checkReview(profile, summary)}
        />
      ) : null}
    </div>
  )
}

function ReviewDialog({
  summary,
  review,
  pending,
  acknowledged,
  onAcknowledge,
  onKeep,
  onConfirm,
  onCheck,
}: {
  summary: Summary
  review: CombinedDownloadReview | null
  pending: Pending | null
  acknowledged: boolean
  onAcknowledge: (value: boolean) => void
  onKeep: () => void
  onConfirm: (summary: Summary, retry: boolean) => void
  onCheck: (summary: Summary) => void
}) {
  const first = useRef<HTMLButtonElement>(null)
  const inFlight = !!pending?.inFlight,
    checking = !!pending?.checking,
    unknown = !!pending?.unknown && !inFlight
  return (
    <Modal
      title="Review episode boundaries before import"
      onClose={onKeep}
      dismissible={!pending}
      initialFocusRef={first}
      wide
    >
      <p>
        <strong>{summary.name}</strong> of the {summary.titleName} download
        {review ? ` · ${review.candidate.frameRate} · ${review.candidate.frames} frames` : ''}
      </p>
      <ol aria-label="Reviewed ranges">
        {summary.ranges.map((r) => {
          const full = review?.ranges.find((x) => x.ordinal === r.ordinal)
          return (
            <li key={r.ordinal}>
              Range {r.ordinal}: <strong>{r.label}</strong>
              {full
                ? `: requested ${preciseClock(full.requested.start)}–${preciseClock(full.requested.end)}; exact frames ${r.first}–${r.end - 1} = ${preciseClock(full.effective.start)}–${preciseClock(full.effective.end)}`
                : `: exact frames ${r.first}–${r.end - 1}`}{' '}
              · plays for {preciseClock(r.duration)}
            </li>
          )
        })}
      </ol>
      {review ? (
        <ul aria-label="Never played">
          {review.excluded.map((p) => (
            <li key={`${p.kind}:${p.after ?? 0}`}>
              {p.kind === 'head'
                ? 'Before range 1'
                : p.kind === 'tail'
                  ? `After range ${p.after}`
                  : `Between ranges ${p.after} and ${(p.after ?? 0) + 1}`}
              : frames {p.firstFrame}–{p.endFrame - 1} ({preciseClock(p.start)}–
              {preciseClock(p.end)}), never played
            </li>
          ))}
          {review.excluded.length ? null : <li>Every frame of the file belongs to a range.</li>}
        </ul>
      ) : null}
      <ul aria-label="Import effects">
        {TEXT.consequences.map((line) => (
          <li key={line}>{line}</li>
        ))}
        <li>{SEGMENT_MODE_REASON}</li>
        <li>
          {TEXT.captionNotice}
          {review?.captions.bitmap ? ` ${SEGMENT_PGS_NOTICE}` : ''}
        </li>
      </ul>
      {review ? <p className="field-hint">Your evidence: {review.evidence}</p> : null}
      <p className="field-hint">This review expires at {local(summary.expiresAt)}.</p>
      {inFlight ? (
        <p role="status">
          Waiting for Lantern’s answer. Leaving this page does not cancel it; its outcome is shown
          when you come back.
        </p>
      ) : null}
      {unknown ? (
        <p className="form-error" role="alert">
          Lantern did not confirm whether this file was imported. Check this confirmation, or
          confirm this same review again: it is applied at most once and returns what actually
          happened. Reloading the download list does not resolve it.
          {pending?.note ? ` ${pending.note}` : ''}
        </p>
      ) : null}
      <label className="toggle-row">
        <input
          type="checkbox"
          checked={acknowledged}
          disabled={inFlight}
          onChange={(event) => onAcknowledge(event.target.checked)}
        />
        I identified these episodes, their audio and these boundaries myself, and importing this
        file this way is permanent.
      </label>
      <div className="inbox-actions">
        {pending ? (
          <button
            ref={first}
            type="button"
            className="button primary compact"
            disabled={inFlight || checking}
            onClick={() => onCheck(summary)}
          >
            {checking ? 'Checking…' : 'Check this confirmation'}
          </button>
        ) : (
          <button ref={first} type="button" className="button primary compact" onClick={onKeep}>
            Keep current files
          </button>
        )}
        <button
          type="button"
          className="button secondary compact"
          disabled={!acknowledged || inFlight || checking}
          onClick={() => onConfirm(summary, !!pending)}
        >
          {inFlight
            ? 'Importing…'
            : pending
              ? 'Confirm this same review again'
              : `Import as ${summary.ranges.length} episode ranges`}
        </button>
      </div>
    </Modal>
  )
}
