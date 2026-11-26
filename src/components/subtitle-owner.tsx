/**
 * Reviewed subtitle owner requests (docs/subtitle-owner.md), native
 * administrators only. One exact file, language and current caption per
 * request; every affected caption, the methods and the paid ceiling are shown
 * before a safe-first, acknowledged confirmation.
 *
 * A confirmation is recorded in a profile-scoped registry BEFORE it is sent.
 * It survives polling, unmount, navigation and profile switches; only the
 * exact confirmation reply (or this exact request's status) settles it. A
 * recent-list reload never does. Nothing is resent automatically; a refused
 * retry of an unknown confirmation stays unknown. Late answers reach only the
 * profile that sent them.
 */
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, api, useApp } from '../lib/client'
import type { MediaVersionList } from '../lib/media-versions'
import {
  SUBTITLE_OWNER_PATH as PATH,
  SUBTITLE_OWNER_ACTIONS,
  SUBTITLE_OWNER_EVIDENCE,
  SUBTITLE_OWNER_METHODS,
  SUBTITLE_OWNER_REASONS,
  SUBTITLE_OWNER_STATES,
  formatMicrousd,
  parseDollars,
  subtitleOwnerEffectText,
  subtitleOwnerEvidenceText,
  subtitleOwnerMethodText,
  subtitleOwnerOutcomeText,
  subtitleOwnerReasonText,
  subtitleOwnerRegionalNote,
  subtitleOwnerStateText,
  type SubtitleOwnerAction,
  type SubtitleOwnerFileChoices,
  type SubtitleOwnerMethod,
  type SubtitleOwnerReason,
  type SubtitleOwnerRequest,
  type SubtitleOwnerRequestPage,
  type SubtitleOwnerReviewInput,
  type SubtitleOwnerStatus,
} from '../lib/subtitle-owner'
import { useNativeAdmin } from './media-keep'
import { Modal } from './ui'

const HEX32 = /^[a-f0-9]{32}$/,
  HEX64 = /^[a-f0-9]{64}$/,
  MICRO = /^(0|[1-9][0-9]{0,12})$/
/** No answer, a server failure or an unreadable answer: it may or may not have applied. */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const local = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const newRequestId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('')

class Unreadable extends Error {
  constructor() {
    super('Lantern returned an answer this page could not read.')
  }
}
const check = (ok: boolean) => {
  if (!ok) throw new Unreadable()
}
const has = <T extends string>(list: readonly T[], value: unknown): value is T =>
  (list as readonly unknown[]).includes(value)

export function readOwnerStatus(value: unknown): SubtitleOwnerStatus {
  const s = value as SubtitleOwnerStatus
  check(
    !!s &&
      typeof s.configured === 'boolean' &&
      typeof s.available === 'boolean' &&
      !!s.policy &&
      (s.policy.state === 'on' || s.policy.state === 'off') &&
      Number.isSafeInteger(s.policy.revision) &&
      typeof s.policy.ownerChanged === 'boolean' &&
      Array.isArray(s.languages) &&
      Array.isArray(s.methods) &&
      s.methods.every((m) => has(SUBTITLE_OWNER_METHODS, m)) &&
      !!s.paid &&
      typeof s.paid.available === 'boolean' &&
      MICRO.test(s.paid.requestCeilingMaxMicrousd),
  )
  return s
}
export function readOwnerRequest(
  value: unknown,
  id?: string,
  digest?: string,
): SubtitleOwnerRequest {
  const r = value as SubtitleOwnerRequest
  check(
    !!r &&
      HEX32.test(r.id) &&
      (id === undefined || r.id === id) &&
      (r.digest === '' || HEX64.test(r.digest)) &&
      (digest === undefined || r.digest === digest) &&
      has(SUBTITLE_OWNER_STATES, r.state) &&
      has(SUBTITLE_OWNER_ACTIONS, r.action) &&
      has(SUBTITLE_OWNER_REASONS, r.reason) &&
      Array.isArray(r.methods) &&
      Array.isArray(r.affected) &&
      Array.isArray(r.effects) &&
      !!r.paid &&
      MICRO.test(r.paid.ceilingMicrousd) &&
      MICRO.test(r.paidMicrousd) &&
      (r.published === null || has(SUBTITLE_OWNER_EVIDENCE, r.published.evidence)) &&
      Number.isSafeInteger(r.expiresAt) &&
      typeof r.held === 'boolean' &&
      typeof r.canConfirm === 'boolean' &&
      typeof r.canCancel === 'boolean' &&
      typeof r.canReconcile === 'boolean',
  )
  return r
}
function readChoices(value: unknown, fileId: string): SubtitleOwnerFileChoices {
  const c = value as SubtitleOwnerFileChoices
  check(
    !!c &&
      c.fileId === fileId &&
      (c.blocked === null || typeof c.blocked === 'string') &&
      Array.isArray(c.languages) &&
      c.languages.every((l) => typeof l.language === 'string' && Array.isArray(l.captions)),
  )
  return c
}
function readPage(value: unknown): SubtitleOwnerRequestPage {
  const p = value as SubtitleOwnerRequestPage
  check(!!p && Array.isArray(p.requests) && (p.next === null || typeof p.next === 'string'))
  return { requests: p.requests.map((r) => readOwnerRequest(r)), next: p.next }
}

// ------------------------------------------------- pending confirmation registry

export type PendingConfirmation = {
  profileId: string
  /** Only what an exact status check or identical retry needs. */
  review: { id: string; digest: string }
  paidAcknowledge: boolean
  /** `sending`: in flight. `unknown`: sent, outcome not confirmed. */
  state: 'sending' | 'unknown'
  message: string | null
  /** False when this tab could not save it: a reload would forget it. */
  durable: boolean
}
/**
 * Pending confirmations survive a reload of this tab: a minimal, versioned
 * record is written to sessionStorage BEFORE the confirmation is sent and read
 * back (as `unknown`) by a freshly loaded page. Nothing is replayed from it;
 * only this exact request's status or an identical explicit retry settles an
 * entry. Unresolved entries are never evicted: new confirmations are refused
 * once a profile has PENDING_LIMIT of them.
 */
export const PENDING_STORAGE_KEY = 'lantern.subtitleOwner.pending'
const PENDING_VERSION = 1
export const PENDING_LIMIT = 32
const registry = new Map<string, PendingConfirmation>()
const listeners = new Set<() => void>()
let snapshot: PendingConfirmation[] = []
let hydrated = false
/** A record this page cannot read (unknown version, malformed): never overwrite it. */
let foreignRecord = false
const tabStorage = () => {
  try {
    return globalThis.sessionStorage ?? null
  } catch {
    return null
  }
}
function hydrate() {
  if (hydrated) return
  hydrated = true
  const storage = tabStorage()
  let raw: string | null = null
  try {
    raw = storage?.getItem(PENDING_STORAGE_KEY) ?? null
  } catch {
    raw = null
  }
  if (!raw) return
  let value: { version?: unknown; entries?: unknown } | null = null
  try {
    value = JSON.parse(raw)
  } catch {
    value = null
  }
  if (!value || value.version !== PENDING_VERSION || !Array.isArray(value.entries)) {
    foreignRecord = true
    return
  }
  for (const entry of value.entries as Record<string, unknown>[]) {
    if (
      !entry ||
      typeof entry.profileId !== 'string' ||
      !/^[a-zA-Z0-9._:-]{1,100}$/.test(entry.profileId) ||
      typeof entry.requestId !== 'string' ||
      !HEX32.test(entry.requestId) ||
      typeof entry.digest !== 'string' ||
      !HEX64.test(entry.digest) ||
      typeof entry.paidAcknowledge !== 'boolean'
    )
      continue
    // Whatever it was before the reload, its outcome is now unknown.
    registry.set(`${entry.profileId}:${entry.requestId}`, {
      profileId: entry.profileId,
      review: { id: entry.requestId, digest: entry.digest },
      paidAcknowledge: entry.paidAcknowledge,
      state: 'unknown',
      message: null,
      durable: true,
    })
  }
  snapshot = [...registry.values()]
}
function persist() {
  const storage = tabStorage()
  if (!storage || foreignRecord) return false
  try {
    storage.setItem(
      PENDING_STORAGE_KEY,
      JSON.stringify({
        version: PENDING_VERSION,
        entries: [...registry.values()].map((p) => ({
          profileId: p.profileId,
          requestId: p.review.id,
          digest: p.review.digest,
          paidAcknowledge: p.paidAcknowledge,
        })),
      }),
    )
    return true
  } catch {
    return false
  }
}
const notify = () => {
  snapshot = [...registry.values()]
  for (const listener of listeners) listener()
}
/** Records (or settles) an entry; returns whether the record reached tab storage. */
function setPending(key: string, value: PendingConfirmation | null) {
  hydrate()
  registry.delete(key)
  if (value) registry.set(key, value)
  const durable = persist()
  if (value) registry.set(key, { ...value, durable })
  notify()
  return durable
}
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
/** Observable pending confirmations of one profile only. */
export function useSubtitleOwnerPending(profileId: string | null) {
  hydrate() // Idempotent: a freshly loaded page reads the tab's record once.
  const all = useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => snapshot,
  )
  return all.filter((p) => p.profileId === profileId)
}
/** Test hook: forget remembered confirmations. */
export const resetSubtitleOwnerMemory = () => {
  registry.clear()
  hydrated = true
  foreignRecord = false
  try {
    tabStorage()?.removeItem(PENDING_STORAGE_KEY)
  } catch {
    /* Nothing stored. */
  }
  notify()
}

export const UNKNOWN_TEXT =
  'Lantern did not confirm whether the owner received this confirmation. Confirming this same review again is safe: the owner runs a request at most once. You can also check this exact request.'
export const NOT_DURABLE_TEXT =
  'This tab could not save the confirmation for a page reload. Keep this page open until its outcome is known.'
export const PENDING_LIMIT_TEXT =
  'Too many confirmations have an unknown outcome. Check them before confirming another review.'
const refusedRetry = (message: string) =>
  `That retry was refused: ${message} Lantern still has not confirmed whether the earlier confirmation reached the owner. Check this exact request.`

// ----------------------------------------------------------------- section

export function SubtitleOwnerSection({
  titleId,
  episodeId,
}: {
  titleId: string
  episodeId: string | null
}) {
  const admin = useNativeAdmin(),
    profile = useApp().profile?.id ?? null
  if (!admin || !profile) return null
  // Keyed by profile: another profile never sees this visit's drafts or answers.
  return (
    <SubtitleOwnerControl
      key={`${profile}:${titleId}:${episodeId}`}
      titleId={titleId}
      episodeId={episodeId}
    />
  )
}

type Draft = {
  requestId: string
  fileId: string
  action: SubtitleOwnerAction
  language: string
  captionId: string | null
  reason: SubtitleOwnerReason
  methods: SubtitleOwnerMethod[]
  ceiling: string
}
type Busy = 'review' | 'confirm' | 'cancel' | 'reconcile' | 'check' | 'policy' | null

function SubtitleOwnerControl({
  titleId,
  episodeId,
}: {
  titleId: string
  episodeId: string | null
}) {
  const app = useApp(),
    client = useQueryClient(),
    heading = useId()
  // The profile of this visit, captured once. Requests never follow a later profile.
  const [visit] = useState(() => app.profile!.id)
  const profileNow = app.profile?.id ?? null
  const currentProfile = useRef(profileNow)
  const mounted = useRef(true)
  useEffect(() => {
    currentProfile.current = profileNow
  }, [profileNow])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const alive = () => mounted.current && currentProfile.current === visit
  const status = useQuery({
    queryKey: ['subtitle-owner-status', visit],
    queryFn: async () => readOwnerStatus(await api<unknown>(PATH, {}, visit)),
    retry: false,
    refetchOnWindowFocus: false,
  })
  const versions = useQuery({
    queryKey: ['subtitle-owner-versions', visit, titleId, episodeId],
    queryFn: () =>
      api<MediaVersionList>(
        `media-versions/${encodeURIComponent(titleId)}${episodeId ? `?episode=${encodeURIComponent(episodeId)}` : ''}`,
        {},
        visit,
      ),
    enabled: status.data?.policy.state === 'on' && status.data.available,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const files = (versions.data?.versions ?? []).filter((v) => (v.sourceKind ?? 'file') === 'file')
  const [fileId, setFileId] = useState<string | null>(null)
  const chosenFile = fileId ?? files[0]?.fileId ?? null
  const choices = useQuery({
    queryKey: ['subtitle-owner-choices', visit, titleId, episodeId, chosenFile],
    queryFn: async () =>
      readChoices(
        await api<unknown>(
          `${PATH}/files?title=${encodeURIComponent(titleId)}${episodeId ? `&episode=${encodeURIComponent(episodeId)}` : ''}&file=${encodeURIComponent(chosenFile!)}`,
          {},
          visit,
        ),
        chosenFile!,
      ),
    enabled: !!chosenFile,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const listKey = ['subtitle-owner-requests', visit, chosenFile] as const
  const list = useInfiniteQuery({
    queryKey: listKey,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) =>
      readPage(
        await api<unknown>(
          `${PATH}/requests?file=${encodeURIComponent(chosenFile!)}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`,
          {},
          visit,
        ),
      ),
    getNextPageParam: (page) => page.next,
    enabled: !!chosenFile,
    retry: false,
    refetchOnWindowFocus: false,
    // Running requests are followed; a list never settles a pending confirmation.
    refetchInterval: (query) =>
      query.state.data?.pages.some((p) => p.requests.some((r) => r.state === 'running'))
        ? 5000
        : false,
  })
  const pending = useSubtitleOwnerPending(visit)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [open, setOpen] = useState<SubtitleOwnerRequest | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [paidAcknowledged, setPaidAcknowledged] = useState(false)
  const [busy, setBusy] = useState<Busy>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const inFlight = useRef(false)
  const labels = new Map(
    (choices.data?.languages ?? []).flatMap((l) => l.captions.map((c) => [c.captionId, c.label])),
  )
  const versionName = (id: string) =>
    files.find((f) => f.fileId === id)?.displayName ?? 'This version'

  const guard = async (kind: Exclude<Busy, null>, action: () => Promise<void>) => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(kind)
    setError('')
    try {
      await action()
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(null)
    }
  }
  const refresh = () => client.invalidateQueries({ queryKey: ['subtitle-owner-requests', visit] })
  const openReview = (value: SubtitleOwnerRequest) => {
    // Every review starts unacknowledged, focused on the safe choice.
    setAcknowledged(false)
    setPaidAcknowledged(false)
    setError('')
    setOpen(value)
  }

  const startDraft = (action: SubtitleOwnerAction) => {
    if (!chosenFile || !status.data) return
    const language = status.data.languages[0] ?? ''
    setDraft({
      requestId: newRequestId(),
      fileId: chosenFile,
      action,
      language,
      captionId: null,
      reason: action === 'generate' ? 'missing' : 'out_of_sync',
      methods: action === 'report' ? [] : ['existing', 'providers'],
      ceiling: '',
    })
    setNotice('')
    setError('')
  }
  const editDraft = (change: Partial<Draft>) =>
    // Any edit is a different request: it gets a new id.
    setDraft((d) => (d ? { ...d, ...change, requestId: newRequestId() } : d))

  const review = () =>
    guard('review', async () => {
      if (!draft) return
      const paidMethods = draft.methods.filter((m) => m.startsWith('paid_'))
      const ceiling = paidMethods.length ? parseDollars(draft.ceiling) : '0'
      if (ceiling === null || (paidMethods.length && ceiling === '0')) {
        setError('Enter a paid ceiling in dollars, for example 0.50.')
        return
      }
      const body: SubtitleOwnerReviewInput = {
        requestId: draft.requestId,
        titleId,
        episodeId,
        fileId: draft.fileId,
        action: draft.action,
        language: draft.language,
        captionId: draft.action === 'generate' ? null : draft.captionId,
        reason: draft.reason,
        methods: draft.methods,
        paid: { allowed: paidMethods.length > 0, ceilingMicrousd: ceiling },
      }
      try {
        const value = readOwnerRequest(
          await api<unknown>(
            `${PATH}/reviews`,
            { method: 'POST', body: JSON.stringify(body) },
            visit,
          ),
          draft.requestId,
        )
        if (!alive()) return
        openReview(value)
      } catch (e) {
        if (!alive()) return
        // The draft is kept. After an uncertain failure the same id replays the
        // same review; after a definite refusal a new attempt gets a new id.
        if (!uncertain(e)) setDraft((d) => (d ? { ...d, requestId: newRequestId() } : d))
        setError(e instanceof Error ? e.message : 'The review could not be created.')
      }
    })

  const confirm = (target: { id: string; digest: string }, paidAcknowledge: boolean) =>
    guard('confirm', async () => {
      const key = `${visit}:${target.id}`
      const before = registry.get(key)
      if (before?.state === 'sending') return
      if (
        !before &&
        [...registry.values()].filter((p) => p.profileId === visit).length >= PENDING_LIMIT
      ) {
        // Never forget an unresolved outcome to make room: refuse new work instead.
        if (alive()) setError(PENDING_LIMIT_TEXT)
        return
      }
      const review = { id: target.id, digest: target.digest }
      // Recorded BEFORE sending, in memory and in tab storage: navigation, a
      // profile switch or a reload cannot lose it.
      setPending(key, {
        profileId: visit,
        review,
        paidAcknowledge,
        state: 'sending',
        message: null,
        durable: false,
      })
      try {
        const value = readOwnerRequest(
          await api<unknown>(
            `${PATH}/requests/${target.id}/confirm`,
            {
              method: 'POST',
              body: JSON.stringify({ digest: target.digest, acknowledge: true, paidAcknowledge }),
            },
            visit,
          ),
          target.id,
          target.digest,
        )
        // The exact receipt settles it, for this profile only.
        setPending(key, null)
        if (!alive()) return
        setOpen(null)
        setDraft(null)
        setNotice(subtitleOwnerStateText(value.state))
        refresh()
      } catch (e) {
        const message = e instanceof Error ? e.message : 'The confirmation failed.'
        if (uncertain(e) || before?.state === 'unknown') {
          setPending(key, {
            profileId: visit,
            review,
            paidAcknowledge,
            state: 'unknown',
            message: uncertain(e) ? null : refusedRetry(message),
            durable: false,
          })
          // The exact retry and status check live with the pending entry.
          if (alive()) setOpen(null)
        } else {
          // A definite refusal: nothing was confirmed; the draft is kept.
          setPending(key, null)
          if (alive()) {
            setOpen(null)
            setError(message)
          }
        }
      }
    })

  const checkExact = (entry: PendingConfirmation) =>
    guard('check', async () => {
      const key = `${visit}:${entry.review.id}`
      try {
        const value = readOwnerRequest(
          await api<unknown>(`${PATH}/requests/${entry.review.id}`, {}, visit),
          entry.review.id,
          entry.review.digest,
        )
        if (value.state !== 'reviewed') {
          // This exact request's record proves the confirmation reached the owner path.
          setPending(key, null)
          if (alive()) {
            setNotice(subtitleOwnerStateText(value.state))
            refresh()
          }
        } else if (alive())
          setPending(key, {
            ...entry,
            message: 'Not confirmed yet. Confirming this same review again is safe.',
          })
      } catch (e) {
        if (alive()) setError(e instanceof Error ? e.message : 'The status could not be read.')
      }
    })

  const act = (request: SubtitleOwnerRequest, kind: 'cancel' | 'reconcile') =>
    guard(kind, async () => {
      try {
        const value = readOwnerRequest(
          await api<unknown>(
            `${PATH}/requests/${request.id}/${kind}`,
            { method: 'POST', body: JSON.stringify({ digest: request.digest }) },
            visit,
          ),
          request.id,
          request.digest,
        )
        if (!alive()) return
        setNotice(subtitleOwnerStateText(value.state))
        if (open?.id === request.id) setOpen(null)
        refresh()
      } catch (e) {
        if (alive()) setError(e instanceof Error ? e.message : 'The request could not be changed.')
      }
    })

  const setPolicy = (state: 'on' | 'off') =>
    guard('policy', async () => {
      try {
        await api<unknown>(
          `${PATH}/policy`,
          {
            method: 'POST',
            body: JSON.stringify({ state, expectedRevision: status.data!.policy.revision }),
          },
          visit,
        )
      } catch (e) {
        if (alive()) setError(e instanceof Error ? e.message : 'The setting could not be changed.')
      }
      if (alive()) await status.refetch()
    })

  const s = status.data
  if (status.isPending) return null
  if (status.error)
    return (
      <section className="settings-section" aria-labelledby={heading}>
        <h2 id={heading}>Subtitle owner</h2>
        <p className="form-error" role="alert">
          The subtitle owner status could not be read.
        </p>
      </section>
    )
  if (!s?.configured) return null
  const requests = list.data?.pages.flatMap((p) => p.requests) ?? []
  const language = draft?.language ?? ''
  const languageChoices =
    choices.data?.languages.find((l) => l.language === language)?.captions ?? []
  const regional = draft ? subtitleOwnerRegionalNote(draft.language) : null
  return (
    <section className="settings-section" aria-labelledby={heading}>
      <h2 id={heading}>Subtitle owner</h2>
      <p className="field-hint">
        Ask the subtitle owner to generate, repair or withdraw one subtitle of one exact file.
        Results appear after the next library scan. Playback, progress and history are never changed
        here.
      </p>
      <div className="settings-card">
        {!s.available ? (
          <p role="status">The subtitle owner is not available ({s.reason ?? 'unknown'}).</p>
        ) : null}
        <p>
          {s.policy.state === 'on'
            ? s.policy.ownerChanged
              ? 'Requests are paused: the subtitle owner changed. Review it and turn requests on again.'
              : 'Requests are on.'
            : 'Requests are off.'}
        </p>
        <div className="inbox-actions">
          {s.policy.state === 'off' || s.policy.ownerChanged ? (
            <button
              type="button"
              className="button secondary compact"
              disabled={busy !== null || !s.available}
              onClick={() => setPolicy('on')}
            >
              Turn requests on for this owner
            </button>
          ) : (
            <button
              type="button"
              className="button secondary compact"
              disabled={busy !== null}
              onClick={() => setPolicy('off')}
            >
              Turn requests off
            </button>
          )}
        </div>
        {pending.length ? (
          <div role="alert" aria-label="Unconfirmed subtitle requests">
            {pending.map((p) => (
              <div key={p.review.id}>
                <p>
                  {p.state === 'sending' ? 'Sending a confirmation…' : (p.message ?? UNKNOWN_TEXT)}
                </p>
                {p.durable ? null : <p>{NOT_DURABLE_TEXT}</p>}
                {p.state === 'unknown' ? (
                  <div className="inbox-actions">
                    <button
                      type="button"
                      className="button secondary compact"
                      disabled={busy !== null}
                      onClick={() => checkExact(p)}
                    >
                      Check this exact request
                    </button>
                    <button
                      type="button"
                      className="button secondary compact"
                      disabled={busy !== null}
                      onClick={() => confirm(p.review, p.paidAcknowledge)}
                    >
                      Confirm this same review again
                    </button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
        {s.policy.state === 'on' && !s.policy.ownerChanged && s.available ? (
          <>
            {files.length > 1 ? (
              <label>
                Version
                <select
                  value={chosenFile ?? ''}
                  disabled={busy !== null || !!draft}
                  onChange={(e) => setFileId(e.target.value)}
                >
                  {files.map((f) => (
                    <option key={f.fileId} value={f.fileId}>
                      {f.displayName}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {choices.data?.blocked ? (
              <p role="status">
                {choices.data.blocked === 'path_not_mapped'
                  ? 'This file is outside the folders the subtitle owner manages.'
                  : 'This file uses reviewed episode ranges or parts. Owner subtitles are not supported for it.'}
              </p>
            ) : choices.data && !draft ? (
              <div className="inbox-actions">
                <button
                  type="button"
                  className="button secondary compact"
                  disabled={busy !== null}
                  onClick={() => startDraft('generate')}
                >
                  Generate a missing subtitle
                </button>
                <button
                  type="button"
                  className="button secondary compact"
                  disabled={busy !== null}
                  onClick={() => startDraft('repair')}
                >
                  Repair a subtitle
                </button>
                <button
                  type="button"
                  className="button secondary compact"
                  disabled={busy !== null}
                  onClick={() => startDraft('report')}
                >
                  Report a problem
                </button>
              </div>
            ) : null}
            {draft && choices.data ? (
              <form
                aria-label="Subtitle request"
                onSubmit={(e) => {
                  e.preventDefault()
                  void review()
                }}
              >
                <p>
                  File: <strong>{versionName(draft.fileId)}</strong>
                </p>
                <label>
                  Language
                  <select
                    value={draft.language}
                    disabled={busy !== null}
                    onChange={(e) => editDraft({ language: e.target.value, captionId: null })}
                  >
                    {s.languages.map((l) => (
                      <option key={l} value={l}>
                        {l}
                      </option>
                    ))}
                  </select>
                </label>
                {draft.action !== 'generate' ? (
                  <label>
                    Current subtitle
                    <select
                      value={draft.captionId ?? ''}
                      disabled={busy !== null}
                      onChange={(e) => {
                        const captionId = e.target.value || null
                        editDraft({
                          captionId,
                          reason: captionId
                            ? draft.reason === 'missing'
                              ? 'out_of_sync'
                              : draft.reason
                            : 'missing',
                        })
                      }}
                    >
                      {draft.action === 'report' ? (
                        <option value="">None (report it missing)</option>
                      ) : (
                        <option value="">Choose a subtitle</option>
                      )}
                      {languageChoices.map((c) => (
                        <option key={c.captionId} value={c.captionId}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : languageChoices.length ? (
                  <p role="status">
                    This version already has a {draft.language} subtitle. Repair it instead.
                  </p>
                ) : null}
                {draft.action !== 'generate' && draft.captionId ? (
                  <label>
                    Problem
                    <select
                      value={draft.reason}
                      disabled={busy !== null}
                      onChange={(e) => editDraft({ reason: e.target.value as SubtitleOwnerReason })}
                    >
                      {SUBTITLE_OWNER_REASONS.filter((r) => r !== 'missing').map((r) => (
                        <option key={r} value={r}>
                          {subtitleOwnerReasonText(r)}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                {draft.action !== 'report' ? (
                  <fieldset disabled={busy !== null}>
                    <legend>Methods</legend>
                    {s.methods.map((m) => (
                      <label key={m} className="toggle-row">
                        <input
                          type="checkbox"
                          checked={draft.methods.includes(m)}
                          onChange={(e) =>
                            editDraft({
                              methods: e.target.checked
                                ? SUBTITLE_OWNER_METHODS.filter(
                                    (x) => x === m || draft.methods.includes(x),
                                  )
                                : draft.methods.filter((x) => x !== m),
                            })
                          }
                        />
                        {subtitleOwnerMethodText(m)}
                      </label>
                    ))}
                    {draft.methods.some((m) => m.startsWith('paid_')) ? (
                      <label>
                        Paid ceiling for this request (USD, at most{' '}
                        {formatMicrousd(s.paid.requestCeilingMaxMicrousd)})
                        <input
                          inputMode="decimal"
                          value={draft.ceiling}
                          onChange={(e) => editDraft({ ceiling: e.target.value })}
                        />
                      </label>
                    ) : (
                      <p className="field-hint">No paid work: nothing can be charged.</p>
                    )}
                  </fieldset>
                ) : (
                  <p className="field-hint">A report never reads the audio or spends money.</p>
                )}
                {regional ? <p className="field-hint">{regional}</p> : null}
                <div className="inbox-actions">
                  <button
                    type="button"
                    className="button primary compact"
                    disabled={busy !== null}
                    onClick={() => setDraft(null)}
                  >
                    Discard
                  </button>
                  <button
                    type="submit"
                    className="button secondary compact"
                    disabled={
                      busy !== null ||
                      (draft.action === 'repair' && !draft.captionId) ||
                      (draft.action !== 'report' && !draft.methods.length) ||
                      (draft.action === 'generate' && languageChoices.length > 0)
                    }
                  >
                    {busy === 'review' ? 'Reviewing…' : 'Review this request'}
                  </button>
                </div>
              </form>
            ) : null}
          </>
        ) : null}
        {notice ? <p role="status">{notice}</p> : null}
        {error && !open ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        {requests.length ? (
          <ul aria-label="Subtitle requests for this version">
            {requests.map((r) => (
              <li key={r.id}>
                <RequestLine request={r} labels={labels} />
                <div className="inbox-actions">
                  {r.canConfirm && !pending.some((p) => p.review.id === r.id) ? (
                    <button
                      type="button"
                      className="button secondary compact"
                      disabled={busy !== null}
                      onClick={() => openReview(r)}
                    >
                      Review again
                    </button>
                  ) : null}
                  {r.canCancel ? (
                    <button
                      type="button"
                      className="button secondary compact"
                      disabled={busy !== null}
                      onClick={() => act(r, 'cancel')}
                    >
                      Cancel
                    </button>
                  ) : null}
                  {r.canReconcile ? (
                    <button
                      type="button"
                      className="button secondary compact"
                      disabled={busy !== null}
                      onClick={() => act(r, 'reconcile')}
                    >
                      Check owner outcome
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        ) : null}
        {list.hasNextPage ? (
          <button
            type="button"
            className="button secondary compact"
            disabled={list.isFetchingNextPage}
            onClick={() => void list.fetchNextPage()}
          >
            Show older requests
          </button>
        ) : null}
      </div>
      {open ? (
        <ReviewDialog
          request={open}
          labels={labels}
          version={versionName(chosenFile ?? '')}
          acknowledged={acknowledged}
          paidAcknowledged={paidAcknowledged}
          busy={busy}
          error={error}
          onAcknowledge={setAcknowledged}
          onPaidAcknowledge={setPaidAcknowledged}
          onConfirm={() => confirm(open, paidAcknowledged)}
          onCancel={() => act(open, 'cancel')}
          onClose={() => setOpen(null)}
        />
      ) : null}
    </section>
  )
}

function RequestLine({
  request: r,
  labels,
}: {
  request: SubtitleOwnerRequest
  labels: Map<string, string>
}) {
  const outcome = subtitleOwnerOutcomeText(r.outcome)
  return (
    <>
      <p>
        <strong>
          {r.action === 'generate' ? 'Generate' : r.action === 'repair' ? 'Repair' : 'Report'}{' '}
          {r.language}
          {r.captionId ? ` (${labels.get(r.captionId) ?? 'subtitle'})` : ''}
        </strong>{' '}
        · {subtitleOwnerStateText(r.state)} · {local(r.updatedAt)}
      </p>
      {outcome ? <p>{outcome}</p> : null}
      {r.published ? (
        <p>
          {subtitleOwnerEvidenceText(r.published.evidence)}{' '}
          {subtitleOwnerRegionalNote(r.published.language) ?? ''}
        </p>
      ) : null}
      {r.paid.allowed || r.paidMicrousd !== '0' ? (
        <p>
          Paid work reserved: {formatMicrousd(r.paidMicrousd)} of{' '}
          {formatMicrousd(r.paid.ceilingMicrousd)}.
        </p>
      ) : null}
      {r.previousRetained ? <p>The previous subtitle file is kept in the owner archive.</p> : null}
      {r.held ? (
        <p role="status">
          The owner may still be working on this file; it stays protected until its work has
          provably ended.
        </p>
      ) : null}
    </>
  )
}

function ReviewDialog({
  request: r,
  labels,
  version,
  acknowledged,
  paidAcknowledged,
  busy,
  error,
  onAcknowledge,
  onPaidAcknowledge,
  onConfirm,
  onCancel,
  onClose,
}: {
  request: SubtitleOwnerRequest
  labels: Map<string, string>
  version: string
  acknowledged: boolean
  paidAcknowledged: boolean
  busy: Busy
  error: string
  onAcknowledge: (value: boolean) => void
  onPaidAcknowledge: (value: boolean) => void
  onConfirm: () => void
  onCancel: () => void
  onClose: () => void
}) {
  const safe = useRef<HTMLButtonElement>(null)
  const dismissible = busy === null
  const ready = acknowledged && (!r.paid.allowed || paidAcknowledged)
  const regional = subtitleOwnerRegionalNote(r.language)
  return (
    <Modal
      title={`Review: ${r.action === 'generate' ? 'generate' : r.action === 'repair' ? 'repair' : 'report'} ${r.language} subtitle`}
      onClose={dismissible ? onClose : () => {}}
      dismissible={dismissible}
      initialFocusRef={safe}
      wide
    >
      <p>
        File: <strong>{version}</strong>. Language: <strong>{r.language}</strong>.{' '}
        {r.captionId ? (
          <>
            Current subtitle: <strong>{labels.get(r.captionId) ?? 'the reviewed subtitle'}</strong>.
          </>
        ) : (
          'No current subtitle in this language.'
        )}
        {r.action !== 'generate' ? ` Problem: ${subtitleOwnerReasonText(r.reason)}.` : ''}
      </p>
      <ul aria-label="Affected subtitles">
        {r.affected.map((a, i) => (
          <li key={`${a.captionId ?? 'new'}:${a.language}:${i}`}>
            {a.language}
            {a.captionId
              ? ` (${labels.get(a.captionId) ?? 'subtitle'})`
              : a.effect === 'publish_new'
                ? ' (new)'
                : ' (owner copy)'}
            : {subtitleOwnerEffectText(a.effect)}
          </li>
        ))}
      </ul>
      {r.methods.length ? (
        <ul aria-label="Methods">
          {r.methods.map((m) => (
            <li key={m}>{subtitleOwnerMethodText(m)}</li>
          ))}
        </ul>
      ) : (
        <p>This report never reads the audio or spends money.</p>
      )}
      <p>
        {r.paid.allowed
          ? `Paid work is allowed up to ${formatMicrousd(r.paid.ceilingMicrousd)} for this request, and only within the owner’s daily budget.`
          : 'No paid work: nothing can be charged.'}
      </p>
      <p className="field-hint">
        The owner keeps its own language and timing checks. Generated or extracted words are never
        shown as fully verified; at most a few samples are checked.
        {regional ? ` ${regional}` : ''}
      </p>
      <p className="field-hint">This review expires at {local(r.expiresAt)}.</p>
      <label className="toggle-row">
        <input
          type="checkbox"
          checked={acknowledged}
          disabled={busy !== null}
          onChange={(e) => onAcknowledge(e.target.checked)}
        />
        I reviewed every affected subtitle above.
      </label>
      {r.paid.allowed ? (
        <label className="toggle-row">
          <input
            type="checkbox"
            checked={paidAcknowledged}
            disabled={busy !== null}
            onChange={(e) => onPaidAcknowledge(e.target.checked)}
          />
          I allow paid work up to {formatMicrousd(r.paid.ceilingMicrousd)}. Reserved amounts are
          never refunded.
        </label>
      ) : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="inbox-actions">
        <button
          ref={safe}
          type="button"
          className="button primary compact"
          disabled={busy !== null}
          onClick={onClose}
        >
          Keep things as they are
        </button>
        <button
          type="button"
          className="button secondary compact"
          disabled={busy !== null}
          onClick={onCancel}
        >
          Cancel this review
        </button>
        <button
          type="button"
          className="button secondary compact"
          disabled={!ready || busy !== null}
          onClick={() => {
            if (ready && busy === null) onConfirm()
          }}
        >
          {busy === 'confirm' ? 'Confirming…' : 'Confirm'}
        </button>
      </div>
    </Modal>
  )
}
