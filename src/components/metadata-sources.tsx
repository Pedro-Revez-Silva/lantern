/**
 * Metadata sources (docs/metadata-sources.md), unrestricted native
 * administrators only: the direct TMDB connection's state and an explicit
 * health check, and reviewed batch imports from a read-only Jellyfin
 * connection for titles already in Lantern.
 *
 * A confirmation is recorded in a profile-scoped, versioned tab registry
 * BEFORE it is sent. Only the exact receipt (same review id and digest) or an
 * explicit check of that exact review settles it; status refreshes never do.
 * Nothing is resent automatically.
 */
import { useId, useRef, useState, useSyncExternalStore } from 'react'
import { Globe, RefreshCw } from 'lucide-react'
import { ApiError, useApp, useData } from '../lib/client'
import {
  ART_STATES,
  ITEM_STATES,
  METADATA_SOURCES_LIMITS as LIMITS,
  METADATA_SOURCES_PATH as PATH,
  REVIEW_STATES,
  artStateText,
  identityStateText,
  itemStateText,
  type ImportReceipt,
  type MetadataSourceKind,
  type MetadataSourceLibrary,
  type MetadataSourceReview,
  type MetadataSourcesStatus,
  type ReviewItem,
} from '../lib/metadata-sources'
import { useNativeAdmin } from './media-keep'
import { Modal } from './ui'

const HEX32 = /^[a-f0-9]{32}$/,
  HEX64 = /^[a-f0-9]{64}$/
const local = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
/** No answer, a server failure or an unreadable answer: it may or may not have applied. */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500

class Unreadable extends Error {
  constructor() {
    super('Lantern returned an answer this page could not read.')
  }
}
const check = (ok: boolean) => {
  if (!ok) throw new Unreadable()
}

export function readSourcesStatus(value: unknown): MetadataSourcesStatus {
  const s = value as MetadataSourcesStatus
  check(
    !!s &&
      !!s.tmdb &&
      typeof s.tmdb.configured === 'boolean' &&
      !!s.jellyfin &&
      typeof s.jellyfin.configured === 'boolean' &&
      Array.isArray(s.jellyfin.libraries) &&
      Array.isArray(s.recent) &&
      (s.pending === null || HEX32.test(s.pending.id)),
  )
  return s
}
export function readReview(value: unknown, id?: string): MetadataSourceReview {
  const r = value as MetadataSourceReview
  check(
    !!r &&
      HEX32.test(r.id) &&
      (id === undefined || r.id === id) &&
      HEX64.test(r.digest) &&
      REVIEW_STATES.includes(r.state) &&
      Array.isArray(r.items) &&
      r.items.every(
        (i) =>
          HEX32.test(i.ref) &&
          ITEM_STATES.includes(i.state) &&
          ART_STATES.includes(i.artwork?.poster?.state) &&
          ART_STATES.includes(i.artwork?.backdrop?.state) &&
          (i.identity == null ||
            ((i.identity.kind === 'movie' || i.identity.kind === 'series') &&
              i.identity.state in identityStateText &&
              (i.identity.providerId === null || Number.isSafeInteger(i.identity.providerId)))),
      ) &&
      typeof r.canConfirm === 'boolean' &&
      Number.isSafeInteger(r.expiresAt),
  )
  if (r.state === 'confirmed') readReceipt(r.receipt, r.id, r.digest)
  else check(r.receipt === null)
  return r
}
export function readReceipt(value: unknown, reviewId: string, digest: string): ImportReceipt {
  const r = value as ImportReceipt
  check(
    !!r &&
      r.reviewId === reviewId &&
      r.digest === digest &&
      Number.isSafeInteger(r.at) &&
      r.at >= 0 &&
      [r.titles, r.posters, r.backdrops, r.details].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) &&
      typeof r.duplicate === 'boolean',
  )
  return r
}

// ------------------------------------------------- pending confirmation registry

export type PendingImport = {
  profileId: string
  reviewId: string
  digest: string
  /** `sending`: in flight. `unknown`: sent, outcome not confirmed. */
  state: 'sending' | 'unknown'
  message: string | null
  durable: boolean
}
export const PENDING_IMPORT_KEY = 'lantern.metadataSources.pending'
const PENDING_VERSION = 1
const registry = new Map<string, PendingImport>()
const listeners = new Set<() => void>()
let snapshot: PendingImport[] = []
let hydrated = false
/** A record this page cannot read: never overwrite it. */
let foreign = false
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
  let raw: string | null = null
  try {
    raw = tabStorage()?.getItem(PENDING_IMPORT_KEY) ?? null
  } catch {
    raw = null
  }
  if (!raw) return
  let value: { version?: unknown; entries?: unknown } | null
  try {
    value = JSON.parse(raw)
  } catch {
    value = null
  }
  if (!value || value.version !== PENDING_VERSION || !Array.isArray(value.entries)) {
    foreign = true
    return
  }
  for (const entry of value.entries as Record<string, unknown>[]) {
    if (
      !entry ||
      typeof entry.profileId !== 'string' ||
      !/^[a-zA-Z0-9._:-]{1,100}$/.test(entry.profileId) ||
      typeof entry.reviewId !== 'string' ||
      !HEX32.test(entry.reviewId) ||
      typeof entry.digest !== 'string' ||
      !HEX64.test(entry.digest)
    )
      continue
    // Whatever it was before the reload, its outcome is now unknown.
    registry.set(`${entry.profileId}:${entry.reviewId}`, {
      profileId: entry.profileId,
      reviewId: entry.reviewId,
      digest: entry.digest,
      state: 'unknown',
      message: null,
      durable: true,
    })
  }
  snapshot = [...registry.values()]
}
function persist() {
  const storage = tabStorage()
  if (!storage || foreign) return false
  try {
    storage.setItem(
      PENDING_IMPORT_KEY,
      JSON.stringify({
        version: PENDING_VERSION,
        entries: [...registry.values()].map(({ profileId, reviewId, digest }) => ({
          profileId,
          reviewId,
          digest,
        })),
      }),
    )
    return true
  } catch {
    return false
  }
}
function setPending(key: string, value: PendingImport | null) {
  hydrate()
  registry.delete(key)
  if (value) registry.set(key, value)
  const durable = persist()
  if (value) registry.set(key, { ...value, durable })
  snapshot = [...registry.values()]
  for (const listener of listeners) listener()
  return durable
}
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
const readSnapshot = () => snapshot
/** Pending confirmations of one profile only. */
export function usePendingImports(profileId: string | null) {
  hydrate()
  const all = useSyncExternalStore(subscribe, readSnapshot, readSnapshot)
  return all.filter((p) => p.profileId === profileId)
}
/** Test hook: forget remembered confirmations. */
export const resetPendingImports = () => {
  registry.clear()
  hydrated = true
  foreign = false
  try {
    tabStorage()?.removeItem(PENDING_IMPORT_KEY)
  } catch {
    /* Nothing stored. */
  }
  snapshot = []
  for (const listener of listeners) listener()
}

/** Test hook: forget this page's memory but keep the tab record, as a reload does. */
export const reloadPendingImports = () => {
  registry.clear()
  snapshot = []
  hydrated = false
  foreign = false
}

export const UNKNOWN_IMPORT_TEXT =
  'Lantern did not confirm whether these changes were applied. Check this review, or confirm the same review again: it is applied at most once.'
const NOT_DURABLE_TEXT =
  'This tab could not save the confirmation for a page reload. Keep this page open until its outcome is known.'

// ----------------------------------------------------------------- section

export function MetadataSourcesSection() {
  const admin = useNativeAdmin(),
    app = useApp(),
    profile = app.profile
  if (!admin || !profile || profile.ageLimit != null) return null
  // Keyed by profile: another profile never sees this visit's reviews or answers.
  return <MetadataSources key={profile.id} profileId={profile.id} />
}

type LibraryDraft = {
  kind: MetadataSourceKind
  start: number
  artwork: boolean
  details: boolean
  identity: boolean
}
const defaultKind = (library: MetadataSourceLibrary): MetadataSourceKind =>
  library.kind === 'series' ? 'series' : 'movie'
const batchSize = (kind: MetadataSourceKind) =>
  kind === 'movie' ? LIMITS.movieBatch : LIMITS.seriesBatch

function MetadataSources({ profileId }: { profileId: string }) {
  const app = useApp()
  const status = useData<MetadataSourcesStatus>('metadata-sources', PATH)
  const pending = usePendingImports(profileId)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [review, setReview] = useState<MetadataSourceReview | null>(null)
  const [drafts, setDrafts] = useState<Record<string, LibraryDraft>>({})
  let data: MetadataSourcesStatus | null = null
  let unreadable = false
  try {
    data = status.data ? readSourcesStatus(status.data) : null
  } catch {
    unreadable = true
  }
  const draftOf = (library: MetadataSourceLibrary): LibraryDraft =>
    drafts[library.id] ?? {
      kind: defaultKind(library),
      start: 0,
      artwork: true,
      details: true,
      identity: false,
    }
  const updateDraft = (library: MetadataSourceLibrary, patch: Partial<LibraryDraft>) =>
    setDrafts((all) => ({ ...all, [library.id]: { ...draftOf(library), ...patch } }))

  const runCheck = async (source: 'tmdb' | 'jellyfin') => {
    setBusy(source)
    setError('')
    try {
      await app.request(`${PATH}/${source}/check`, { method: 'POST', body: '{}' })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      await status.refetch()
      setBusy(null)
    }
  }
  const startReview = async (library: MetadataSourceLibrary) => {
    const draft = draftOf(library)
    setBusy(`review:${library.id}`)
    setError('')
    try {
      const value = await app.request<unknown>(`${PATH}/reviews`, {
        method: 'POST',
        body: JSON.stringify({
          library: library.id,
          kind: draft.kind,
          start: draft.start,
          fields: {
            artwork: draft.artwork,
            details: draft.details,
            ...(draft.identity ? { identity: true } : {}),
          },
        }),
      })
      setReview(readReview(value))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(null)
    }
  }
  const openPending = async (reviewId: string) => {
    setBusy(`open:${reviewId}`)
    setError('')
    try {
      setReview(readReview(await app.request<unknown>(`${PATH}/reviews/${reviewId}`), reviewId))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(null)
    }
  }
  const closeReview = (next?: MetadataSourceReview) => {
    if (next && review) {
      const library = data?.jellyfin.libraries.find((l) => l.id === next.library.id)
      // Move on to the next whole batch; the last batch stays selected.
      const following = next.start + batchSize(next.kind)
      if (library)
        updateDraft(library, {
          kind: next.kind,
          start: following < next.total ? following : next.start,
        })
    }
    setReview(null)
    void status.refetch()
    void app.refresh()
  }

  return (
    <section className="settings-section metadata-sources">
      <div className="settings-section-title">
        <Globe size={21} />
        <h2>Metadata sources</h2>
      </div>
      <div className="settings-card">
        {status.isPending ? (
          <p className="field-hint">Loading metadata sources…</p>
        ) : status.error || unreadable || !data ? (
          <p className="form-error" role="alert">
            {status.error ? (status.error as Error).message : new Unreadable().message}
          </p>
        ) : (
          <>
            <TmdbRow status={data} busy={busy === 'tmdb'} onCheck={() => void runCheck('tmdb')} />
            <JellyfinRow
              status={data}
              busy={busy === 'jellyfin'}
              onCheck={() => void runCheck('jellyfin')}
            />
            {data.jellyfin.configured && !data.jellyfin.problem
              ? data.jellyfin.libraries.map((library) => (
                  <LibraryImportRow
                    key={library.id}
                    library={library}
                    draft={draftOf(library)}
                    busy={busy === `review:${library.id}`}
                    disabled={busy !== null}
                    onChange={(patch) => updateDraft(library, patch)}
                    onReview={() => void startReview(library)}
                  />
                ))
              : null}
            {data.pending && !pending.some((p) => p.reviewId === data!.pending!.id) ? (
              <div className="setting-row">
                <div>
                  <h3>Review waiting for you</h3>
                  <p>Expires {local(data.pending.expiresAt)}. Nothing has been applied from it.</p>
                </div>
                <button
                  className="button secondary compact"
                  disabled={busy !== null}
                  onClick={() => void openPending(data!.pending!.id)}
                >
                  Open review
                </button>
              </div>
            ) : null}
            {pending.map((entry) => (
              <PendingImportRow key={entry.reviewId} entry={entry} onOpen={setReview} />
            ))}
            {data.recent.length ? (
              <div className="setting-row">
                <div>
                  <h3>Recently imported from Jellyfin</h3>
                  <ul className="metadata-source-recent">
                    {data.recent.slice(0, 8).map((change) => (
                      <li key={change.id}>
                        {change.titleName} · {change.fields.join(', ')} · {local(change.at)}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            ) : null}
            {error ? (
              <p className="form-error" role="alert">
                {error}
              </p>
            ) : null}
          </>
        )}
      </div>
      {review ? (
        <ImportReview
          key={review.id}
          profileId={profileId}
          initial={review}
          onClose={closeReview}
        />
      ) : null}
    </section>
  )
}

function TmdbRow({
  status,
  busy,
  onCheck,
}: {
  status: MetadataSourcesStatus
  busy: boolean
  onCheck: () => void
}) {
  const { tmdb } = status
  return (
    <div className="setting-row">
      <div>
        <h3>TMDB</h3>
        <p>
          {tmdb.configured
            ? `Direct connection for discovery and Link metadata · ${tmdb.language} · ratings for ${tmdb.country}.`
            : 'Not configured. Discovery and Link metadata stay off until it is.'}
        </p>
        {tmdb.check ? (
          <p className={tmdb.check.ok ? 'field-hint' : 'form-error'}>
            {tmdb.check.message} Checked {local(tmdb.check.at)}.
          </p>
        ) : null}
        {!tmdb.configured ? (
          <p className="settings-note">
            Set <code>LANTERN_TMDB_TOKEN</code> to a TMDB API Read Access Token in the server
            environment and restart Lantern. Optional: <code>LANTERN_METADATA_LANGUAGE</code>,{' '}
            <code>LANTERN_METADATA_COUNTRY</code>.
          </p>
        ) : null}
      </div>
      <span className={`setting-badge ${tmdb.configured ? '' : 'neutral'}`}>
        {tmdb.configured ? 'Configured' : 'Not configured'}
      </span>
      {tmdb.configured ? (
        <button className="button secondary compact" disabled={busy} onClick={onCheck}>
          <RefreshCw size={15} className={busy ? 'spin' : ''} />
          {busy ? 'Checking…' : 'Check connection'}
        </button>
      ) : null}
    </div>
  )
}

function JellyfinRow({
  status,
  busy,
  onCheck,
}: {
  status: MetadataSourcesStatus
  busy: boolean
  onCheck: () => void
}) {
  const { jellyfin } = status
  const usable = jellyfin.configured && !jellyfin.problem
  return (
    <div className="setting-row">
      <div>
        <h3>Jellyfin artwork and details import</h3>
        <p>
          {!jellyfin.configured
            ? 'Not configured. Lantern can import posters, backdrops and title details from Jellyfin for titles already in your library.'
            : jellyfin.problem
              ? jellyfin.problem
              : 'Read-only. Each batch is reviewed before anything changes; files, episodes, history and age classification are never changed.'}
        </p>
        {jellyfin.check ? (
          <p className={jellyfin.check.ok ? 'field-hint' : 'form-error'}>
            {jellyfin.check.message}
            {jellyfin.check.server
              ? ` ${jellyfin.check.server.name}${jellyfin.check.server.version ? ` ${jellyfin.check.server.version}` : ''}.`
              : ''}{' '}
            Checked {local(jellyfin.check.at)}.
          </p>
        ) : null}
        {!usable ? (
          <p className="settings-note">
            Set <code>LANTERN_JELLYFIN_IMPORT_URL</code>,{' '}
            <code>LANTERN_JELLYFIN_IMPORT_API_KEY</code> (Jellyfin Dashboard → API Keys) and{' '}
            <code>LANTERN_JELLYFIN_IMPORT_LIBRARIES</code> (each Lantern library id with the folder
            Jellyfin reports for it) in the server environment and restart Lantern. This is separate
            from Jellyfin sign-in migration.
          </p>
        ) : null}
      </div>
      <span className={`setting-badge ${usable ? '' : 'neutral'}`}>
        {usable ? 'Configured' : jellyfin.configured ? 'Needs attention' : 'Optional'}
      </span>
      {usable ? (
        <button className="button secondary compact" disabled={busy} onClick={onCheck}>
          <RefreshCw size={15} className={busy ? 'spin' : ''} />
          {busy ? 'Checking…' : 'Check connection'}
        </button>
      ) : null}
    </div>
  )
}

function LibraryImportRow({
  library,
  draft,
  busy,
  disabled,
  onChange,
  onReview,
}: {
  library: MetadataSourceLibrary
  draft: LibraryDraft
  busy: boolean
  disabled: boolean
  onChange: (patch: Partial<LibraryDraft>) => void
  onReview: () => void
}) {
  const label = useId()
  const size = batchSize(draft.kind)
  const done = library.batches.filter((b) => b.kind === draft.kind)
  const total = done[0]?.total ?? null
  return (
    <div className="setting-row metadata-source-library">
      <div>
        <h3 id={label}>{library.name}</h3>
        <p>
          {library.online ? '' : 'Offline. '}
          {done.length
            ? `${done.length} reviewed ${done.length === 1 ? 'batch' : 'batches'} applied${total != null ? ` of about ${Math.ceil(total / size)}` : ''}. Last: items ${done[0].start + 1}–${done[0].start + done[0].count} on ${local(done[0].at)}.`
            : 'No batch from Jellyfin has been applied to this library yet.'}
        </p>
        <div className="toggle-row" role="group" aria-labelledby={label}>
          {library.kind === 'mixed' ? (
            <select
              aria-label="Kind of title"
              value={draft.kind}
              onChange={(e) => onChange({ kind: e.target.value as MetadataSourceKind, start: 0 })}
            >
              <option value="movie">Films</option>
              <option value="series">Series</option>
            </select>
          ) : null}
          <label>
            <input
              type="checkbox"
              checked={draft.artwork}
              onChange={(e) => onChange({ artwork: e.target.checked })}
            />{' '}
            Posters and backdrops
          </label>
          <label>
            <input
              type="checkbox"
              checked={draft.details}
              onChange={(e) => onChange({ details: e.target.checked })}
            />{' '}
            Names, years, overviews and genres
          </label>
          <label>
            <input
              type="checkbox"
              checked={draft.identity}
              onChange={(e) => onChange({ identity: e.target.checked })}
            />{' '}
            TMDB identity reported by Jellyfin, so Discover recognises these titles
          </label>
          <label>
            Batch{' '}
            <input
              aria-label="Batch number"
              type="number"
              min={1}
              max={20000}
              value={Math.floor(draft.start / size) + 1}
              onChange={(e) =>
                onChange({
                  start: Math.max(0, (Math.floor(Number(e.target.value)) || 1) - 1) * size,
                })
              }
            />
          </label>
        </div>
      </div>
      <button
        className="button secondary compact"
        disabled={
          disabled || !library.online || (!draft.artwork && !draft.details && !draft.identity)
        }
        onClick={onReview}
      >
        {busy ? 'Reading Jellyfin…' : 'Review batch'}
      </button>
    </div>
  )
}

function PendingImportRow({
  entry,
  onOpen,
}: {
  entry: PendingImport
  onOpen: (review: MetadataSourceReview) => void
}) {
  const app = useApp()
  const [checking, setChecking] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const key = `${entry.profileId}:${entry.reviewId}`
  const checkReview = async () => {
    setChecking(true)
    setMessage(null)
    try {
      const value = await app.request<unknown>(`${PATH}/reviews/${entry.reviewId}`)
      const review = readReview(value, entry.reviewId)
      if (review.digest !== entry.digest) throw new Unreadable()
      if (review.state === 'confirmed' && review.receipt) {
        readReceipt(review.receipt, entry.reviewId, entry.digest)
        setPending(key, null)
        onOpen(review)
        await app.refresh()
      } else if (review.state === 'pending') {
        // An earlier confirmation can still be working. Keep its uncertainty
        // until its exact receipt or an identical retry resolves it.
        onOpen(review)
      } else {
        setPending(key, null)
        app.notify('That review was not applied. Review the batch again.')
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        setMessage('Lantern could not retrieve this review. Its earlier outcome is still unknown.')
      } else setMessage((e as Error).message)
    } finally {
      setChecking(false)
    }
  }
  return (
    <div className="setting-row" role="status">
      <div>
        <h3>{entry.state === 'sending' ? 'Applying a reviewed batch…' : 'Outcome unknown'}</h3>
        <p>{entry.state === 'sending' ? 'Waiting for Lantern.' : UNKNOWN_IMPORT_TEXT}</p>
        {entry.message ? <p className="field-hint">{entry.message}</p> : null}
        {!entry.durable ? <p className="field-hint">{NOT_DURABLE_TEXT}</p> : null}
        {message ? <p className="form-error">{message}</p> : null}
      </div>
      {entry.state === 'unknown' ? (
        <button className="button secondary compact" disabled={checking} onClick={checkReview}>
          {checking ? 'Checking…' : 'Check this review'}
        </button>
      ) : null}
    </div>
  )
}

const ITEMS_PER_PAGE = 10
type Filter = 'all' | 'ready' | 'refused'
const matchesFilter = (item: ReviewItem, filter: Filter) =>
  filter === 'all' ||
  (filter === 'ready' ? item.state === 'ready' : item.state !== 'ready' && item.state !== 'current')

function ImportReview({
  profileId,
  initial,
  onClose,
}: {
  profileId: string
  initial: MetadataSourceReview
  onClose: (next?: MetadataSourceReview) => void
}) {
  const app = useApp()
  const keep = useRef<HTMLButtonElement>(null)
  const [review, setReview] = useState(initial)
  const [acknowledged, setAcknowledged] = useState(false)
  const [page, setPage] = useState(0)
  const [filter, setFilter] = useState<Filter>('all')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [receipt, setReceipt] = useState<ImportReceipt | null>(initial.receipt)
  const pendingEntry = usePendingImports(profileId).find((p) => p.reviewId === review.id)
  const key = `${profileId}:${review.id}`
  const visible = review.items.filter((i) => matchesFilter(i, filter))
  const pages = Math.max(1, Math.ceil(visible.length / ITEMS_PER_PAGE))
  const current = Math.min(page, pages - 1)
  const shown = visible.slice(current * ITEMS_PER_PAGE, (current + 1) * ITEMS_PER_PAGE)
  const ready = review.counts.ready
  const expired = review.state === 'expired' || review.expiresAt <= Date.now()

  const confirm = async () => {
    const earlierUnknown = pendingEntry?.state === 'unknown'
    setSending(true)
    setError('')
    // Saved before sending: a lost reply stays visible across reloads and profiles.
    setPending(key, {
      profileId,
      reviewId: review.id,
      digest: review.digest,
      state: 'sending',
      message: null,
      durable: true,
    })
    try {
      const value = await app.request<unknown>(`${PATH}/reviews/${review.id}/confirm`, {
        method: 'POST',
        body: JSON.stringify({ digest: review.digest, acknowledge: true }),
      })
      const result = readReceipt(value, review.id, review.digest)
      setPending(key, null)
      setReceipt(result)
      setReview((r) => ({ ...r, state: 'confirmed', receipt: result, canConfirm: false }))
      await app.refresh()
    } catch (e) {
      if (earlierUnknown || uncertain(e) || e instanceof Unreadable) {
        setPending(key, {
          profileId,
          reviewId: review.id,
          digest: review.digest,
          state: 'unknown',
          message: e instanceof Unreadable ? e.message : null,
          durable: true,
        })
      } else {
        // A definite refusal: nothing was applied by this request.
        setPending(key, null)
        setError((e as Error).message)
      }
    } finally {
      setSending(false)
    }
  }
  const discard = async () => {
    if (review.state === 'pending' && !pendingEntry) {
      try {
        await app.request(`${PATH}/reviews/${review.id}/discard`, {
          method: 'POST',
          body: JSON.stringify({ digest: review.digest }),
        })
      } catch {
        /* The review expires on its own; nothing was applied. */
      }
    }
    onClose()
  }

  return (
    <Modal
      title="Review Jellyfin import"
      onClose={receipt ? () => onClose(review) : discard}
      wide
      initialFocusRef={keep}
    >
      <div className="metadata-source-review">
        <p>
          {review.library.name} · {review.kind === 'movie' ? 'films' : 'series'} {review.start + 1}–
          {review.start + review.items.length} of {review.total} in Jellyfin
          {review.server.name ? ` (${review.server.name})` : ''}. {ready} ready ·{' '}
          {review.counts.current} already current · {review.counts.refused} not matched.
        </p>
        <p className="field-hint">
          Only items whose Jellyfin file is exactly a file Lantern already catalogued are matched.
          Lantern files, episodes, viewing history, TMDB links and age classification are never
          changed.
        </p>
        <div className="toggle-row" role="group" aria-label="Show">
          {(['all', 'ready', 'refused'] as const).map((f) => (
            <button
              key={f}
              type="button"
              className={`button ${filter === f ? 'primary' : 'secondary'} compact`}
              aria-pressed={filter === f}
              onClick={() => {
                setFilter(f)
                setPage(0)
              }}
            >
              {f === 'all' ? 'All' : f === 'ready' ? 'Ready' : 'Not matched'}
            </button>
          ))}
        </div>
        <ul className="metadata-source-items">
          {shown.map((item) => (
            <ReviewItemRow key={item.ref} item={item} />
          ))}
        </ul>
        {pages > 1 ? (
          <div className="inbox-actions">
            <button
              type="button"
              className="button secondary compact"
              disabled={current === 0}
              onClick={() => setPage(current - 1)}
            >
              Previous
            </button>
            <span>
              Page {current + 1} of {pages}
            </span>
            <button
              type="button"
              className="button secondary compact"
              disabled={current >= pages - 1}
              onClick={() => setPage(current + 1)}
            >
              Next
            </button>
          </div>
        ) : null}
        {receipt ? (
          <p role="status" className="metadata-source-receipt">
            {receipt.duplicate ? 'Already applied. ' : 'Applied. '}
            {receipt.titles} {receipt.titles === 1 ? 'title' : 'titles'} updated · {receipt.posters}{' '}
            posters · {receipt.backdrops} backdrops · {receipt.details} detail updates
            {receipt.identities !== undefined
              ? ` · ${receipt.identities} TMDB ${receipt.identities === 1 ? 'identity' : 'identities'} recorded`
              : ''}
            .
          </p>
        ) : pendingEntry ? (
          <p role="status" className="form-error">
            {pendingEntry.state === 'sending' ? 'Applying…' : UNKNOWN_IMPORT_TEXT}
          </p>
        ) : expired ? (
          <p className="form-error">This review expired. Review the batch again.</p>
        ) : review.state !== 'pending' ? (
          <p className="form-error">This review is no longer current. Review the batch again.</p>
        ) : null}
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        {!receipt && review.canConfirm && !expired ? (
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
            />{' '}
            I reviewed these {ready} {ready === 1 ? 'change' : 'changes'}. Apply exactly them.
          </label>
        ) : null}
        <div className="inbox-actions">
          {receipt ? (
            <button
              ref={keep}
              type="button"
              className="button primary compact"
              onClick={() => onClose(review)}
            >
              Done
            </button>
          ) : (
            <>
              <button
                ref={keep}
                type="button"
                className="button secondary compact"
                onClick={discard}
              >
                Keep current metadata
              </button>
              {review.canConfirm && !expired ? (
                <button
                  type="button"
                  className="button primary compact"
                  disabled={!acknowledged || sending || pendingEntry?.state === 'sending'}
                  onClick={() => void confirm()}
                >
                  {pendingEntry?.state === 'unknown'
                    ? 'Confirm this same review again'
                    : `Apply ${ready} reviewed ${ready === 1 ? 'change' : 'changes'}`}
                </button>
              ) : null}
            </>
          )}
        </div>
      </div>
    </Modal>
  )
}

function ReviewItemRow({ item }: { item: ReviewItem }) {
  return (
    <li className={`metadata-source-item state-${item.state}`}>
      <div className="metadata-source-art">
        {(['poster', 'backdrop'] as const).map((slot) => (
          <ArtPreview key={slot} slot={slot} art={item.artwork[slot]} />
        ))}
      </div>
      <div>
        <strong>
          {item.sourceName}
          {item.sourceYear ? ` (${item.sourceYear})` : ''}
        </strong>
        {item.title ? (
          <span>
            {' '}
            → {item.title.name}
            {item.title.year ? ` (${item.title.year})` : ''}
          </span>
        ) : null}
        <p
          className={
            item.state === 'ready' || item.state === 'current' ? 'field-hint' : 'form-error'
          }
        >
          {itemStateText[item.state]}
          {item.reason ? `: ${item.reason}` : ''}
          {item.files
            ? ` · ${item.files} matching ${item.files === 1 ? 'file' : 'files'}${item.otherEpisodes ? `, ${item.otherEpisodes} Jellyfin episodes not in Lantern` : ''}`
            : ''}
        </p>
        {item.changes.length ? (
          <ul className="metadata-source-changes">
            {item.changes.map((change) => (
              <li key={change.field}>
                <span className="change-field">{change.field}</span>{' '}
                <span className="change-before">{change.before || '—'}</span> →{' '}
                <span className="change-after">{change.after}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {item.state === 'ready' || item.state === 'current' ? (
          <p className="field-hint">
            Poster: {artStateText[item.artwork.poster.state]} · Backdrop:{' '}
            {artStateText[item.artwork.backdrop.state]}
          </p>
        ) : null}
        {item.identity ? (
          <p className="field-hint">
            TMDB {item.identity.kind === 'series' ? 'series' : 'film'}
            {item.identity.providerId ? ` ${item.identity.providerId}` : ''}:{' '}
            {identityStateText[item.identity.state]}
          </p>
        ) : null}
        {item.kept.map((note) => (
          <p key={note} className="field-hint">
            {note}
          </p>
        ))}
      </div>
    </li>
  )
}

function ArtPreview({
  slot,
  art,
}: {
  slot: 'poster' | 'backdrop'
  art: ReviewItem['artwork']['poster']
}) {
  const source = art.preview ?? art.current
  return source ? (
    <img
      className={`metadata-source-thumb ${slot}`}
      src={source}
      alt={art.preview ? `New ${slot}` : `Current ${slot}`}
      loading="lazy"
      decoding="async"
    />
  ) : (
    <span className={`metadata-source-thumb ${slot} empty`} aria-hidden="true" />
  )
}
