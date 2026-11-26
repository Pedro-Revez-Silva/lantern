import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ApiError, useApp } from '../lib/client'
import type { Title } from '../lib/types'
import {
  METADATA_ATTACHMENT_LIMITS as LIMITS,
  pageOf,
  providerEpisodeLabel,
  searchText,
  type AttachmentContext,
  type ExtensionFacts,
  type ExtensionPreview,
  type ExtensionReceipt,
  type NativeEpisodeFact,
} from '../lib/metadata-attachment'
import { Modal } from './ui'

/**
 * Reviewed extension of an attached series (docs/metadata-attachment-extensions.md).
 * The provider identity is fixed. Earlier decisions are read-only; new provider
 * episodes start undecided. Loading and choosing write nothing; only an
 * explicit confirmation of one review saves it.
 */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const local = (ms: number) =>
  new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
export const nativeEpisodeLabel = (e: { season: number; number: number; name: string }) =>
  `S${e.season} E${e.number} · ${e.name}`
const key = (season: number, episode: number) => `${season}:${episode}`
const UNLINKED = 'unlinked'
const PROVIDER_PAGE = 20
const NATIVE_PAGE = 25

/** A searchable list that renders at most one page of rows, whatever its length. */
export function PagedList<T>({
  items,
  label,
  render,
  rowKey,
  search,
  size = PROVIDER_PAGE,
  empty,
}: {
  items: T[]
  label: string
  render: (item: T) => ReactNode
  rowKey: (item: T) => string
  search?: (item: T) => string
  size?: number
  empty?: string
}) {
  const [query, setQuery] = useState('')
  const [requested, setRequested] = useState(0)
  const matches = useMemo(() => {
    if (!search || !query) return items
    const q = searchText(query)
    return items.filter((item) => searchText(search(item)).includes(q))
  }, [items, search, query])
  const view = pageOf(matches, requested, size)
  return (
    <div className="attachment-paged">
      {search && items.length > size ? (
        <label>
          Find in {label.toLowerCase()}
          <input
            type="search"
            maxLength={200}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setRequested(0)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.preventDefault()
            }}
          />
        </label>
      ) : null}
      {matches.length ? (
        <ul aria-label={label}>
          {view.rows.map((item) => (
            <li key={rowKey(item)}>{render(item)}</li>
          ))}
        </ul>
      ) : (
        <p>{empty ?? 'Nothing matches.'}</p>
      )}
      {view.pages > 1 ? (
        <div className="inbox-actions">
          <span className="field-hint">
            {matches.length} shown in {view.pages} pages · page {view.index + 1}
          </span>
          <button
            type="button"
            className="button secondary compact"
            disabled={view.index === 0}
            onClick={() => setRequested(view.index - 1)}
          >
            Previous · {label}
          </button>
          <button
            type="button"
            className="button secondary compact"
            disabled={view.index + 1 === view.pages}
            onClick={() => setRequested(view.index + 1)}
          >
            Next · {label}
          </button>
        </div>
      ) : null}
    </div>
  )
}

export type ExtensionOutcome =
  { kind: 'done'; receipt: ExtensionReceipt } | { kind: 'error'; message: string }

export function ExtensionOutcomeNotice({ outcome }: { outcome: ExtensionOutcome }) {
  if (outcome.kind === 'error') return <p role="alert">{outcome.message}</p>
  const r = outcome.receipt
  return (
    <div role="status">
      <p>
        {r.replayed ? 'This extension review was already confirmed: ' : 'Extended: '}
        {plural(r.linked, 'new link')}, {r.unlinked} left unlinked
        {r.baselined ? ', with the reviewed provider baseline of the earlier decisions' : ''}.
        Earlier decisions, native numbering, files and history are unchanged.
      </p>
      {r.current.superseded ? (
        <p>
          Later reviewed changes followed. Stored now:{' '}
          {r.current.attached
            ? `${plural(r.current.linked, 'linked episode')}, ${r.current.unlinked} left unlinked, ${plural(r.current.generation, 'extension')}.`
            : 'no reviewed attachment.'}
        </p>
      ) : (
        <p>
          Stored now: {plural(r.current.linked, 'linked episode')}, {r.current.unlinked} left
          unlinked.
        </p>
      )}
    </div>
  )
}

export function AttachmentExtension({
  title,
  context,
  reload,
  setOutcome,
  close,
}: {
  title: Title
  context: AttachmentContext
  reload: () => Promise<unknown>
  setOutcome: (outcome: ExtensionOutcome | null) => void
  close: () => void
}) {
  const app = useApp()
  const attachment = context.attachment!
  const effective = attachment.effective!
  const [facts, setFacts] = useState<ExtensionFacts | null>(null)
  const [decisions, setDecisions] = useState<Record<string, string>>({})
  const [baselineChecked, setBaselineChecked] = useState(false)
  const [evidence, setEvidence] = useState('')
  const [review, setReview] = useState<ExtensionPreview | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState<'facts' | 'preview' | 'confirm' | 'reload' | null>(null)
  const [unknown, setUnknown] = useState(false)
  const [error, setError] = useState('')
  const [candidateSearch, setCandidateSearch] = useState('')
  const [nativeSearch, setNativeSearch] = useState('')
  const [candidatePage, setCandidatePage] = useState(0)
  const [nativePage, setNativePage] = useState(0)
  // Late answers are discarded after unmount, a profile or title change, or
  // after the administrator leaves the step that asked.
  const mounted = useRef(true),
    step = useRef(0),
    inFlight = useRef(false),
    confirmationPending = useRef(false),
    keepRef = useRef<HTMLButtonElement>(null),
    scope = useRef('')
  scope.current = `${app.profile?.id ?? ''}|${title.id}`
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      step.current++
    }
  }, [])
  const ticket = () => ({ token: step.current, scope: scope.current })
  const current = (t: { token: number; scope: string }) =>
    mounted.current && t.token === step.current && t.scope === scope.current

  const natives = new Map(context.episodes.map((e) => [e.id, e]))
  const used = useMemo(() => new Set(effective.usedEpisodeIds), [effective.usedEpisodeIds])
  const candidates = facts?.candidates ?? []
  const candidateMatches = useMemo(() => {
    const q = searchText(candidateSearch)
    return candidates.filter((c) =>
      searchText(`${providerEpisodeLabel(c.season, c.episode)} ${c.name}`).includes(q),
    )
  }, [candidates, candidateSearch])
  const nativeMatches = useMemo(() => {
    const q = searchText(nativeSearch)
    return context.episodes.filter((e) => searchText(nativeEpisodeLabel(e)).includes(q))
  }, [context.episodes, nativeSearch])
  const candidateView = pageOf(candidateMatches, candidatePage, PROVIDER_PAGE)
  const nativeView = pageOf(nativeMatches, nativePage, NATIVE_PAGE)
  const visibleNative = new Set(nativeView.rows.map((e) => e.id))
  const chosen = new Map<string, string>()
  for (const [k, v] of Object.entries(decisions)) if (v && v !== UNLINKED) chosen.set(v, k)
  const unlinkedCount = Object.values(decisions).filter((v) => v === UNLINKED).length
  const undecided = candidates.length - chosen.size - unlinkedCount
  // Answers loaded against another generation chain must be loaded again.
  const stale = !!facts && facts.revision !== effective.revision
  const ready =
    !!facts &&
    !stale &&
    chosen.size > 0 &&
    (!facts.baselineRequired || baselineChecked) &&
    evidence.trim().length >= LIMITS.evidenceMin &&
    evidence.trim().length <= LIMITS.evidenceMax

  const loadFacts = async () => {
    if (inFlight.current || confirmationPending.current) return
    inFlight.current = true
    step.current++
    const t = ticket()
    setBusy('facts')
    setError('')
    setOutcome(null)
    try {
      const loaded = await app.request<ExtensionFacts>(
        `metadata-attachment/titles/${title.id}/extensions/provider`,
      )
      if (!current(t)) return
      setFacts(loaded)
      setDecisions({})
      setBaselineChecked(false)
      setReview(null)
      setCandidatePage(0)
    } catch (e) {
      if (!current(t)) return
      setFacts(null)
      setError(
        uncertain(e)
          ? 'Lantern could not load the provider episodes. Nothing was changed; try again.'
          : (e as Error).message,
      )
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(null)
    }
  }
  const decide = (k: string, value: string) =>
    setDecisions((d) => {
      const next = { ...d }
      if (value) next[k] = value
      else delete next[k]
      return next
    })

  const prepare = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!ready || !facts || inFlight.current || confirmationPending.current) return
    inFlight.current = true
    step.current++
    const t = ticket()
    setBusy('preview')
    setError('')
    setOutcome(null)
    const links = [],
      unlinked = []
    for (const c of facts.candidates) {
      const value = decisions[key(c.season, c.episode)]
      if (!value) continue
      const coordinate = {
        season: c.season,
        episode: c.episode,
        providerEpisodeId: c.providerEpisodeId,
      }
      if (value === UNLINKED) unlinked.push(coordinate)
      else links.push({ ...coordinate, episodeId: value })
    }
    try {
      const preview = await app.request<ExtensionPreview>(
        `metadata-attachment/titles/${title.id}/extensions/previews`,
        {
          method: 'POST',
          body: JSON.stringify({
            providerDigest: facts.providerDigest,
            nativeRevision: context.nativeRevision,
            revision: facts.revision,
            baselineChecked: facts.baselineRequired ? baselineChecked : false,
            links,
            unlinked,
            evidence: evidence.trim(),
          }),
        },
      )
      if (!current(t)) return
      setAcknowledged(false)
      setUnknown(false)
      setReview(preview)
    } catch (e) {
      if (!current(t)) return
      setError(
        uncertain(e)
          ? 'Lantern could not prepare the review. Nothing was changed; try again.'
          : (e as Error).message,
      )
      if (e instanceof ApiError && e.status === 409) await reload().catch(() => {})
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(null)
    }
  }
  const keep = () => {
    if (confirmationPending.current) return
    // Nothing was confirmed (or the confirmation was refused): nothing to undo.
    step.current++
    setReview(null)
    setAcknowledged(false)
  }
  /** Sends exactly this review again on retry; the server applies it at most once. */
  const confirm = async (preview: ExtensionPreview) => {
    if (inFlight.current) return
    inFlight.current = true
    confirmationPending.current = true
    const t = ticket()
    setBusy('confirm')
    setError('')
    try {
      const receipt = await app.request<ExtensionReceipt>(
        `metadata-attachment/titles/${title.id}/extensions/previews/${preview.id}/confirm`,
        { method: 'POST', body: JSON.stringify({ digest: preview.digest, acknowledge: true }) },
      )
      if (!current(t)) return
      confirmationPending.current = false
      step.current++
      setOutcome({ kind: 'done', receipt })
      close()
      // Viewers see the new names: the title and the summary are reloaded.
      await app.refresh().catch(() => {})
    } catch (e) {
      if (!current(t)) return
      if (uncertain(e)) setUnknown(true)
      else {
        confirmationPending.current = false
        // Refused: nothing saved. The draft stays for another review.
        step.current++
        setUnknown(false)
        setReview(null)
        setAcknowledged(false)
        setError((e as Error).message)
        await reload().catch(() => {})
      }
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(null)
    }
  }
  const reloadAfterUnknown = async () => {
    if (inFlight.current) return
    inFlight.current = true
    const t = ticket()
    setBusy('reload')
    try {
      await app.refresh()
      if (!current(t)) return
      confirmationPending.current = false
      step.current++
      setUnknown(false)
      setReview(null)
      setAcknowledged(false)
      setError(
        'Reloaded. The summary shows the attachment as stored now; check whether this extension was saved before reviewing again.',
      )
    } catch {
      if (current(t)) setError('Lantern could not reload this series. Try again.')
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(null)
    }
  }

  return (
    <section className="attachment-decisions" aria-label="Review new provider episodes">
      <h4>Review new provider episodes</h4>
      <p>
        The provider identity stays TMDB {attachment.providerId} · {attachment.providerName}.
        Earlier decisions cannot be changed, including episodes left unlinked. Link new provider
        episodes only to the exact Lantern episode they are, or leave them unlinked permanently;
        anything you do not decide stays unreviewed for later. Lantern never matches episodes by
        number.
      </p>
      <p className="field-hint">
        Only the names of newly linked Lantern episodes change. Episode ids, seasons and numbers,
        files, title details and everyone’s viewing history stay as they are. These decisions
        describe provider metadata only: history imports still need their own episode choices.
      </p>
      <div className="inbox-actions">
        <button
          type="button"
          className="button secondary compact"
          disabled={busy !== null}
          onClick={loadFacts}
        >
          {busy === 'facts'
            ? 'Loading provider episodes…'
            : facts
              ? 'Load provider episodes again'
              : 'Load current provider episodes'}
        </button>
        <button
          type="button"
          className="button secondary compact"
          disabled={busy === 'confirm' || unknown}
          onClick={() => {
            if (!confirmationPending.current) close()
          }}
        >
          Close without changes
        </button>
      </div>
      {stale ? (
        <p role="alert">
          This attachment changed since these provider episodes were loaded. Load them again.
        </p>
      ) : null}
      {facts ? (
        <form onSubmit={prepare}>
          <p>
            <strong>{facts.name}</strong> · TMDB {facts.providerId} ·{' '}
            {plural(facts.episodeCount, 'provider episode')} listed now ·{' '}
            {plural(facts.candidates.length, 'new provider episode')}
          </p>
          <h5>Earlier decisions (read-only)</h5>
          {facts.baselineRequired ? (
            <p className="field-hint">
              This attachment was saved before Lantern recorded provider episode ids. Recheck every
              earlier decision below: each one keeps its coordinate and its Lantern episode or
              unlinked outcome. Confirming records the current provider episode id you checked. This
              records what you checked now; it does not prove what the provider listed earlier.
            </p>
          ) : null}
          <PagedList
            items={facts.prior}
            label="Earlier decisions"
            rowKey={(p) => key(p.season, p.episode)}
            search={(p) =>
              `${providerEpisodeLabel(p.season, p.episode)} ${p.savedName} ${p.current.name}`
            }
            render={(p) => {
              const native = p.episodeId ? natives.get(p.episodeId) : null
              return (
                <>
                  {providerEpisodeLabel(p.season, p.episode)} · saved “{p.savedName}” →{' '}
                  {p.episodeId
                    ? native
                      ? nativeEpisodeLabel(native)
                      : 'Lantern episode no longer listed'
                    : 'Left unlinked'}{' '}
                  · now TMDB episode {p.current.providerEpisodeId} “{p.current.name}”
                  {p.needsBaseline ? ' · needs your recheck' : ''}
                  {!p.needsBaseline && p.current.name !== p.savedName
                    ? ' · renamed by the provider; the Lantern name stays'
                    : ''}
                </>
              )
            }}
          />
          {facts.baselineRequired ? (
            <label className="toggle-row">
              <input
                type="checkbox"
                name="extension-baseline"
                checked={baselineChecked}
                disabled={busy !== null}
                onChange={(event) => setBaselineChecked(event.target.checked)}
              />
              I rechecked all {plural(facts.prior.length, 'earlier decision')} against the current
              provider episodes.
            </label>
          ) : null}
          <h5>New provider episodes</h5>
          {facts.candidates.length ? (
            <>
              <fieldset disabled={busy !== null}>
                <legend>Find episodes</legend>
                <label>
                  Find new provider episodes
                  <input
                    name="extension-provider-search"
                    type="search"
                    maxLength={200}
                    value={candidateSearch}
                    onChange={(e) => {
                      setCandidateSearch(e.target.value)
                      setCandidatePage(0)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.preventDefault()
                    }}
                  />
                </label>
                <p className="field-hint">
                  {candidateMatches.length} new provider episodes match · Page{' '}
                  {candidateView.index + 1} of {candidateView.pages}. Decisions on other pages are
                  kept.
                </p>
                <div className="inbox-actions">
                  <button
                    type="button"
                    className="button secondary compact"
                    disabled={candidateView.index === 0}
                    onClick={() => setCandidatePage(candidateView.index - 1)}
                  >
                    Previous new episodes
                  </button>
                  <button
                    type="button"
                    className="button secondary compact"
                    disabled={candidateView.index + 1 === candidateView.pages}
                    onClick={() => setCandidatePage(candidateView.index + 1)}
                  >
                    Next new episodes
                  </button>
                </div>
                <label>
                  Find Lantern episode choices
                  <input
                    name="extension-native-search"
                    type="search"
                    maxLength={200}
                    value={nativeSearch}
                    onChange={(e) => {
                      setNativeSearch(e.target.value)
                      setNativePage(0)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.preventDefault()
                    }}
                  />
                </label>
                <p className="field-hint">
                  {nativeMatches.length} Lantern episodes match · Choice page {nativeView.index + 1}{' '}
                  of {nativeView.pages}. Episodes already linked by an earlier decision cannot be
                  chosen.
                </p>
                <div className="inbox-actions">
                  <button
                    type="button"
                    className="button secondary compact"
                    disabled={nativeView.index === 0}
                    onClick={() => setNativePage(nativeView.index - 1)}
                  >
                    Previous Lantern choices
                  </button>
                  <button
                    type="button"
                    className="button secondary compact"
                    disabled={nativeView.index + 1 === nativeView.pages}
                    onClick={() => setNativePage(nativeView.index + 1)}
                  >
                    Next Lantern choices
                  </button>
                </div>
              </fieldset>
              {!candidateMatches.length ? (
                <p>No new provider episodes match this search. Decisions are kept.</p>
              ) : null}
              {candidateView.rows.map((c) => {
                const k = key(c.season, c.episode)
                const value = decisions[k] ?? ''
                const hidden =
                  value && value !== UNLINKED && !visibleNative.has(value)
                    ? natives.get(value)
                    : null
                return (
                  <label key={k} className="attachment-row">
                    <span>
                      {providerEpisodeLabel(c.season, c.episode)} · {c.name}
                      {c.airDate ? ` · ${c.airDate}` : ''} · TMDB episode {c.providerEpisodeId}
                    </span>
                    <select
                      name={`extension-${k}`}
                      value={value}
                      disabled={busy !== null}
                      onChange={(event) => decide(k, event.target.value)}
                    >
                      <option value="">Not decided (stays unreviewed)</option>
                      <option value={UNLINKED}>Leave unlinked permanently</option>
                      {hidden ? (
                        <option value={hidden.id}>{nativeEpisodeLabel(hidden)}</option>
                      ) : null}
                      {nativeView.rows.map((n: NativeEpisodeFact) => (
                        <option
                          key={n.id}
                          value={n.id}
                          disabled={used.has(n.id) || (chosen.has(n.id) && chosen.get(n.id) !== k)}
                        >
                          {nativeEpisodeLabel(n)}
                          {used.has(n.id) ? ' · already linked' : n.hasFile ? '' : ' · no file'}
                        </option>
                      ))}
                    </select>
                  </label>
                )
              })}
              <p className="field-hint">
                {plural(chosen.size, 'new link')}, {unlinkedCount} to leave unlinked, {undecided}{' '}
                not decided.
              </p>
            </>
          ) : (
            <p>
              The provider lists no episodes without an earlier decision. Nothing new to review.
            </p>
          )}
          <label>
            Extension evidence
            <textarea
              name="extension-evidence"
              rows={2}
              maxLength={LIMITS.evidenceMax}
              value={evidence}
              onChange={(e) => setEvidence(e.target.value)}
              placeholder="Explain how you checked that these are the same episodes."
            />
          </label>
          <button className="button secondary compact" disabled={!ready || busy !== null}>
            {busy === 'preview' ? 'Preparing review…' : 'Review extension'}
          </button>
        </form>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
      {review ? (
        <Modal
          title="Review new provider episodes"
          onClose={keep}
          dismissible={busy !== 'confirm' && !unknown}
          initialFocusRef={keepRef}
          wide
        >
          <p>
            <strong>{context.titleName}</strong> · TMDB {review.provider.id} ·{' '}
            {review.provider.name} · extension {review.generation}
          </p>
          <ul aria-label="Extension summary">
            <li>
              The provider identity, title details and every earlier decision stay as they are:{' '}
              {plural(review.kept.linked, 'linked episode')}, {review.kept.unlinked} left unlinked.
            </li>
            {review.baseline.required ? (
              <li>
                Also records the current provider episode id of all{' '}
                {plural(review.baseline.count, 'earlier decision')} ({review.baseline.linked}{' '}
                linked, {review.baseline.unlinked} unlinked) as you rechecked them. This records
                what you checked now; it does not prove what the provider listed earlier.
              </li>
            ) : null}
            <li>
              {review.deferred
                ? `${plural(review.deferred, 'new provider episode')} ${review.deferred === 1 ? 'stays' : 'stay'} undecided and can be reviewed later.`
                : 'Every new provider episode is decided.'}
            </li>
            <li>
              Afterwards: {plural(review.cumulative.linked, 'linked episode')},{' '}
              {review.cumulative.unlinked} left unlinked.
            </li>
          </ul>
          <h5>{plural(review.links.length, 'new link')}</h5>
          <PagedList
            items={review.links}
            label="New links"
            rowKey={(l) => key(l.providerSeason, l.providerEpisode)}
            render={(l) => (
              <>
                {providerEpisodeLabel(l.providerSeason, l.providerEpisode)} · {l.providerName} →{' '}
                {nativeEpisodeLabel({ ...l.episode, name: l.episode.nameBefore })}
                {l.episode.nameBefore !== l.episode.nameAfter
                  ? ` (renamed “${l.episode.nameAfter}”)`
                  : ''}
              </>
            )}
          />
          {review.unlinked.length ? (
            <>
              <h5>
                {plural(review.unlinked.length, 'provider episode')} left unlinked permanently
              </h5>
              <PagedList
                items={review.unlinked}
                label="Left unlinked"
                rowKey={(u) => key(u.providerSeason, u.providerEpisode)}
                render={(u) => (
                  <>
                    {providerEpisodeLabel(u.providerSeason, u.providerEpisode)} · {u.providerName}
                  </>
                )}
              />
            </>
          ) : null}
          <p>
            Kept unchanged: episode ids, seasons and numbers,{' '}
            {plural(review.effects.filesKept, 'file')}, the title’s name, year, classification,
            artwork and overview, viewing progress and history,{' '}
            {plural(review.effects.activeRequests, 'request')} and their seasons, collections,
            favourites, version labels and subtitles. History imports still need their own episode
            choices.
          </p>
          <p className="field-hint">Evidence: {review.evidence}</p>
          <p className="field-hint">This review expires at {local(review.expiresAt)}.</p>
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={acknowledged}
              disabled={busy !== null}
              onChange={(event) => setAcknowledged(event.target.checked)}
            />
            I checked every new provider episode decision.
          </label>
          {unknown ? (
            <div role="alert">
              <p>
                Lantern did not confirm whether the extension was saved. Confirming this same review
                again is safe; it is applied at most once. Or reload to see the attachment as stored
                now.
              </p>
              <button
                type="button"
                className="button secondary compact"
                disabled={busy !== null}
                onClick={reloadAfterUnknown}
              >
                {busy === 'reload' ? 'Reloading…' : 'Reload series'}
              </button>
            </div>
          ) : null}
          <div className="inbox-actions">
            {unknown ? null : (
              <button
                type="button"
                className="button primary compact"
                disabled={busy === 'confirm'}
                onClick={keep}
                ref={keepRef}
              >
                Keep current attachment
              </button>
            )}
            <button
              type="button"
              className="button secondary compact"
              disabled={!acknowledged || busy !== null}
              onClick={() => confirm(review)}
            >
              {busy === 'confirm'
                ? 'Confirming…'
                : unknown
                  ? 'Confirm this review again'
                  : 'Confirm extension'}
            </button>
          </div>
        </Modal>
      ) : null}
    </section>
  )
}
