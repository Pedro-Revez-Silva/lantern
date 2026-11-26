import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ApiError, useApp, useData } from '../lib/client'
import type { Title } from '../lib/types'
import {
  METADATA_ATTACHMENT_LIMITS as LIMITS,
  pageOf as page,
  providerEpisodeLabel,
  searchText,
  type AttachmentContext,
  type AttachmentArtwork,
  type AttachmentPreview,
  type AttachmentReceipt,
  type NativeEpisodeFact,
  type ProviderSeriesFacts,
} from '../lib/metadata-attachment'
import { Modal } from './ui'
import {
  AttachmentExtension,
  ExtensionOutcomeNotice,
  PagedList,
  type ExtensionOutcome,
} from './metadata-attachment-extension'

/**
 * Reviewed TMDB attachment of one local series (docs/metadata-attachment.md).
 * Loading provider facts and choosing links writes nothing; a review shows
 * every change, and only an explicit confirmation of that review saves it.
 */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const local = (ms: number) =>
  new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const nativeLabel = (e: { season: number; number: number; name: string }) =>
  `S${e.season} E${e.number} · ${e.name}`
const UNLINKED = 'unlinked'
const key = (season: number, episode: number) => `${season}:${episode}`
const PROVIDER_PAGE = 20
const NATIVE_PAGE = 25

type Outcome = { kind: 'done'; receipt: AttachmentReceipt } | { kind: 'error'; message: string }

export function MetadataAttachment({ title }: { title: Title }) {
  const context = useData<AttachmentContext>(
    'metadata-attachment',
    `metadata-attachment/titles/${title.id}`,
  )
  // Kept here so a receipt stays visible after the page reloads as attached.
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  if (context.isPending) return <p className="muted">Checking provider attachment…</p>
  if (context.error)
    return (
      <p role="alert">
        Lantern could not load the provider attachment state. {context.error.message}
      </p>
    )
  const data = context.data
  const notice = outcome ? <OutcomeNotice outcome={outcome} /> : null
  if (data.attachment)
    return (
      <AttachmentSummary
        key={title.id}
        title={title}
        context={data}
        reload={() => context.refetch()}
        notice={notice}
      />
    )
  // An ordinary provider identity uses the refresh form; nothing to add here.
  if (title.metadata) return notice
  if (!data.eligible)
    return (
      <section className="metadata-attachment" aria-label="Provider attachment">
        <h3>Attach provider episodes</h3>
        <p>{data.reason}</p>
        {notice}
      </section>
    )
  return (
    <AttachmentWorkflow
      title={title}
      context={data}
      reload={() => context.refetch()}
      notice={notice}
      setOutcome={setOutcome}
    />
  )
}

type Decision = {
  providerSeason: number
  providerEpisode: number
  providerName: string
  episodeId: string | null
  generation: number
}
function AttachmentSummary({
  title,
  context,
  reload,
  notice,
}: {
  title: Title
  context: AttachmentContext
  reload: () => Promise<unknown>
  notice: ReactNode
}) {
  const a = context.attachment!
  const effective = a.effective
  const [extending, setExtending] = useState(false)
  const [outcome, setOutcome] = useState<ExtensionOutcome | null>(null)
  const native = useMemo(() => new Map(context.episodes.map((e) => [e.id, e])), [context.episodes])
  // Original and extension decisions together, rendered one bounded page at a time.
  const decisions = useMemo<Decision[]>(
    () =>
      [...a.links.map((l) => ({ ...l, generation: 0 })), ...(effective?.extensionLinks ?? [])].sort(
        (x, y) => x.providerSeason - y.providerSeason || x.providerEpisode - y.providerEpisode,
      ),
    [a.links, effective?.extensionLinks],
  )
  return (
    <section className="metadata-attachment" aria-label="Provider attachment">
      <h3>Reviewed provider attachment</h3>
      {notice}
      {outcome ? <ExtensionOutcomeNotice outcome={outcome} /> : null}
      <p>
        Linked to TMDB series {a.providerId} · {a.providerName} ·{' '}
        {plural(a.linked, 'linked episode')}, {a.unlinked} left unlinked
        {a.actorName ? ` · ${a.actorName}` : ''} · {new Date(a.at).toLocaleString()}
      </p>
      {effective && effective.generation > 0 ? (
        <p>
          Reviewed extensions: {effective.generation} · stored now:{' '}
          {plural(effective.linked, 'linked episode')}, {effective.unlinked} left unlinked.
        </p>
      ) : null}
      <p className="field-hint">
        Native episodes keep their numbering. Provider seasons are not loaded for this series, and
        refreshing updates title facts only. New provider episodes can be added by a separate
        review; earlier decisions never change.
      </p>
      <p className="field-hint">Evidence: {a.evidence}</p>
      <details>
        <summary>Episode decisions</summary>
        <PagedList
          items={decisions}
          label="Episode decisions"
          rowKey={(l) => key(l.providerSeason, l.providerEpisode)}
          search={(l) =>
            `${providerEpisodeLabel(l.providerSeason, l.providerEpisode)} ${l.providerName}`
          }
          render={(l) => {
            const episode = l.episodeId ? native.get(l.episodeId) : null
            return (
              <>
                {providerEpisodeLabel(l.providerSeason, l.providerEpisode)} · {l.providerName} →{' '}
                {l.episodeId
                  ? episode
                    ? nativeLabel(episode)
                    : 'Native episode no longer listed'
                  : 'Left unlinked'}
                {l.generation ? ` · extension ${l.generation}` : ''}
              </>
            )
          }}
        />
      </details>
      {effective && effective.generations.length ? (
        <details>
          <summary>Extension history</summary>
          {effective.generationCount > effective.generations.length ? (
            <p className="field-hint">
              Showing the newest {effective.generations.length} of {effective.generationCount}{' '}
              extensions.
            </p>
          ) : null}
          <ul aria-label="Extension history">
            {effective.generations.map((g) => (
              <li key={g.changeId}>
                Extension {g.generation} · {plural(g.linked, 'new link')}, {g.unlinked} left
                unlinked{g.renamed ? `, ${plural(g.renamed, 'name')} updated` : ''}
                {g.baselined ? ' · recorded the reviewed provider baseline' : ''}
                {g.actorName ? ` · ${g.actorName}` : ''} · {new Date(g.at).toLocaleString()} ·
                Evidence: {g.evidence}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {effective ? (
        extending ? (
          <AttachmentExtension
            key={`${title.id}:extension`}
            title={title}
            context={context}
            reload={reload}
            setOutcome={setOutcome}
            close={() => setExtending(false)}
          />
        ) : effective.extendable ? (
          <button
            type="button"
            className="button secondary compact"
            onClick={() => {
              setOutcome(null)
              setExtending(true)
            }}
          >
            Review new provider episodes
          </button>
        ) : (
          <p className="field-hint">{effective.reason}</p>
        )
      ) : null}
    </section>
  )
}

function AttachmentWorkflow({
  title,
  context,
  reload,
  notice,
  setOutcome,
}: {
  title: Title
  context: AttachmentContext
  reload: () => Promise<unknown>
  notice: ReactNode
  setOutcome: (outcome: Outcome | null) => void
}) {
  const app = useApp()
  const [providerId, setProviderId] = useState('')
  const [facts, setFacts] = useState<ProviderSeriesFacts | null>(null)
  const [decisions, setDecisions] = useState<Record<string, string>>({})
  const [evidence, setEvidence] = useState('')
  const [review, setReview] = useState<AttachmentPreview | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState<'facts' | 'preview' | 'confirm' | 'reload' | null>(null)
  const [unknown, setUnknown] = useState(false)
  const [error, setError] = useState('')
  const [providerSearch, setProviderSearch] = useState('')
  const [nativeSearch, setNativeSearch] = useState('')
  const [providerPage, setProviderPage] = useState(0)
  const [nativePage, setNativePage] = useState(0)
  // Late answers are discarded after unmount (another title or profile) or
  // after the administrator leaves the step that asked.
  const mounted = useRef(true),
    step = useRef(0),
    inFlight = useRef(false),
    confirmationPending = useRef(false),
    keepRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      step.current++
    }
  }, [])
  const current = (token: number) => mounted.current && token === step.current

  const providerEpisodes = useMemo(
    () => facts?.seasons.flatMap((s) => s.episodes.map((e) => ({ season: s.number, ...e }))) ?? [],
    [facts],
  )
  const providerMatches = useMemo(() => {
    const query = searchText(providerSearch)
    return providerEpisodes.filter((e) =>
      searchText(`${providerEpisodeLabel(e.season, e.number)} ${e.name}`).includes(query),
    )
  }, [providerEpisodes, providerSearch])
  const nativeMatches = useMemo(() => {
    const query = searchText(nativeSearch)
    return context.episodes.filter((e) => searchText(nativeLabel(e)).includes(query))
  }, [context.episodes, nativeSearch])
  const providerView = page(providerMatches, providerPage, PROVIDER_PAGE)
  const nativeView = page(nativeMatches, nativePage, NATIVE_PAGE)
  const visibleProvider = new Set(providerView.rows.map((e) => key(e.season, e.number)))
  const visibleNative = new Set(nativeView.rows.map((e) => e.id))
  const visibleSeasons =
    facts?.seasons
      .map((s) => ({
        ...s,
        episodes: s.episodes.filter((e) => visibleProvider.has(key(s.number, e.number))),
      }))
      .filter((s) => s.episodes.length) ?? []
  const chosen = new Map<string, string>()
  for (const [k, v] of Object.entries(decisions)) if (v && v !== UNLINKED) chosen.set(v, k)
  const undecided = providerEpisodes.filter((e) => !decisions[key(e.season, e.number)]).length
  const linkCount = chosen.size
  const ready =
    !!facts &&
    undecided === 0 &&
    linkCount > 0 &&
    evidence.trim().length >= LIMITS.evidenceMin &&
    evidence.trim().length <= LIMITS.evidenceMax

  const clearFacts = () => {
    step.current++
    setFacts(null)
    setDecisions({})
    setReview(null)
    setAcknowledged(false)
    setProviderSearch('')
    setNativeSearch('')
    setProviderPage(0)
    setNativePage(0)
  }
  const loadFacts = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const id = Number(providerId)
    if (!Number.isSafeInteger(id) || id < 1 || inFlight.current) return
    inFlight.current = true
    const token = ++step.current
    setBusy('facts')
    setError('')
    setOutcome(null)
    try {
      const loaded = await app.request<ProviderSeriesFacts>(
        `metadata-attachment/titles/${title.id}/provider/${id}`,
      )
      if (!current(token)) return
      setFacts(loaded)
      setDecisions({})
    } catch (e) {
      if (!current(token)) return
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
  const decide = (k: string, value: string) => setDecisions((d) => ({ ...d, [k]: value }))
  const leaveRemaining = () =>
    setDecisions((d) => {
      const next = { ...d }
      for (const e of providerEpisodes) next[key(e.season, e.number)] ||= UNLINKED
      return next
    })

  const prepare = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!ready || !facts || inFlight.current) return
    inFlight.current = true
    const token = ++step.current
    setBusy('preview')
    setError('')
    setOutcome(null)
    const links = [],
      unlinked = []
    for (const e of providerEpisodes) {
      const value = decisions[key(e.season, e.number)]
      if (value === UNLINKED) unlinked.push({ season: e.season, episode: e.number })
      else links.push({ season: e.season, episode: e.number, episodeId: value })
    }
    try {
      const preview = await app.request<AttachmentPreview>(
        `metadata-attachment/titles/${title.id}/previews`,
        {
          method: 'POST',
          body: JSON.stringify({
            providerId: facts.providerId,
            providerDigest: facts.providerDigest,
            nativeRevision: context.nativeRevision,
            links,
            unlinked,
            evidence: evidence.trim(),
          }),
        },
      )
      if (!current(token)) return
      setAcknowledged(false)
      setUnknown(false)
      setReview(preview)
    } catch (e) {
      if (!current(token)) return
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
  /** Sends exactly this review. Repeating it is safe: the server applies it at most once. */
  const confirm = async (preview: AttachmentPreview) => {
    if (inFlight.current) return
    inFlight.current = true
    confirmationPending.current = true
    const token = step.current
    setBusy('confirm')
    setError('')
    try {
      const receipt = await app.request<AttachmentReceipt>(
        `metadata-attachment/titles/${title.id}/previews/${preview.id}/confirm`,
        { method: 'POST', body: JSON.stringify({ digest: preview.digest, acknowledge: true }) },
      )
      if (!current(token)) return
      confirmationPending.current = false
      step.current++
      setReview(null)
      setAcknowledged(false)
      setUnknown(false)
      setOutcome({ kind: 'done', receipt })
      await app.refresh().catch(() => {})
    } catch (e) {
      if (!current(token)) return
      if (uncertain(e)) setUnknown(true)
      else {
        confirmationPending.current = false
        step.current++
        setUnknown(false)
        setReview(null)
        setAcknowledged(false)
        setOutcome({ kind: 'error', message: (e as Error).message })
        await reload().catch(() => {})
      }
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(null)
    }
  }
  /** After an unknown outcome, the authoritative answer is the state as stored now. */
  const reloadAfterUnknown = async () => {
    if (inFlight.current) return
    inFlight.current = true
    const token = step.current
    setBusy('reload')
    try {
      await app.refresh()
      if (!current(token)) return
      confirmationPending.current = false
      step.current++
      setUnknown(false)
      setReview(null)
      setAcknowledged(false)
      setOutcome({
        kind: 'error',
        message:
          'Reloaded. This page shows the series as stored now; check whether the attachment was saved before reviewing again.',
      })
    } catch {
      if (current(token)) setError('Lantern could not reload this series. Try again.')
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(null)
    }
  }

  return (
    <section className="metadata-attachment" aria-label="Provider attachment">
      <h3>Attach provider episodes</h3>
      <p>
        This series uses its own episode numbering. To add TMDB details, choose the TMDB series,
        then decide every provider episode: link it to the exact Lantern episode it is, or leave it
        unlinked. Lantern never matches episodes by their numbers. Episode ids, numbering, files and
        everyone’s viewing history stay as they are.
      </p>
      <form className="metadata-management" onSubmit={loadFacts}>
        <label>
          TMDB series ID{' '}
          <input
            name="attachment-provider"
            aria-label="TMDB series identifier"
            type="number"
            min="1"
            max="2147483647"
            required
            value={providerId}
            onChange={(e) => {
              // Another id discards loaded facts, decisions and any answer still on its way.
              setProviderId(e.target.value)
              clearFacts()
            }}
          />
        </label>
        <button className="button secondary compact" disabled={busy !== null || !providerId}>
          {busy === 'facts' ? 'Loading provider episodes…' : 'Load provider episodes'}
        </button>
      </form>
      {facts ? (
        <form className="attachment-decisions" onSubmit={prepare}>
          <p>
            <strong>{facts.name}</strong>
            {facts.year ? ` (${facts.year})` : ''} · TMDB {facts.providerId} ·{' '}
            {plural(facts.episodeCount, 'provider episode')}
            {facts.originalName && facts.originalName !== facts.name
              ? ` · ${facts.originalName}`
              : ''}
          </p>
          <p className="field-hint">
            {facts.certification.label
              ? `${facts.certification.country} provider certification ${facts.certification.label} is shown for information only; this series keeps its Lantern classification.`
              : 'The provider has no certification for this region; this series keeps its Lantern classification.'}
          </p>
          <fieldset disabled={busy !== null}>
            <legend>Find episodes</legend>
            <label>
              Find provider episodes
              <input
                name="attachment-provider-search"
                type="search"
                maxLength={200}
                value={providerSearch}
                onChange={(e) => {
                  setProviderSearch(e.target.value)
                  setProviderPage(0)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.preventDefault()
                }}
              />
            </label>
            <p className="field-hint">
              {providerMatches.length} provider episodes match · Page {providerView.index + 1} of{' '}
              {providerView.pages}. Decisions on other pages are kept.
            </p>
            <div className="inbox-actions">
              <button
                type="button"
                className="button secondary compact"
                disabled={providerView.index === 0}
                onClick={() => setProviderPage(providerView.index - 1)}
              >
                Previous provider episodes
              </button>
              <button
                type="button"
                className="button secondary compact"
                disabled={providerView.index + 1 === providerView.pages}
                onClick={() => setProviderPage(providerView.index + 1)}
              >
                Next provider episodes
              </button>
            </div>
            <label>
              Find Lantern episode choices
              <input
                name="attachment-native-search"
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
              Search by episode name or numbers, such as S2 E1. {nativeMatches.length} Lantern
              episodes match · Choice page {nativeView.index + 1} of {nativeView.pages}. Current
              choices remain visible.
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
          {!providerMatches.length && (
            <p>No provider episodes match this search. Earlier decisions are kept.</p>
          )}
          {visibleSeasons.map((s) => (
            <fieldset key={s.number}>
              <legend>
                {s.name} · provider season {s.number}
              </legend>
              {s.episodes.map((e) => {
                const k = key(s.number, e.number)
                return (
                  <label key={k} className="attachment-row">
                    <span>
                      {providerEpisodeLabel(s.number, e.number)} · {e.name}
                      {e.airDate ? ` · ${e.airDate}` : ''}
                    </span>
                    <select
                      name={`attachment-${k}`}
                      value={decisions[k] ?? ''}
                      onChange={(event) => decide(k, event.target.value)}
                    >
                      <option value="">Choose…</option>
                      <option value={UNLINKED}>Leave unlinked</option>
                      {decisions[k] &&
                        decisions[k] !== UNLINKED &&
                        !visibleNative.has(decisions[k]) && (
                          <option value={decisions[k]}>
                            {context.episodes.find((n) => n.id === decisions[k])
                              ? nativeLabel(context.episodes.find((n) => n.id === decisions[k])!)
                              : 'Episode no longer listed'}
                          </option>
                        )}
                      {nativeView.rows.map((n: NativeEpisodeFact) => (
                        <option
                          key={n.id}
                          value={n.id}
                          disabled={chosen.has(n.id) && chosen.get(n.id) !== k}
                        >
                          {nativeLabel(n)}
                          {n.hasFile ? '' : ' · no file'}
                        </option>
                      ))}
                    </select>
                  </label>
                )
              })}
            </fieldset>
          ))}
          <p className="field-hint">
            {undecided
              ? `${plural(undecided, 'provider episode')} still to decide.`
              : 'Every provider episode is decided.'}{' '}
            {plural(linkCount, 'link')} to Lantern episodes.
          </p>
          {undecided ? (
            <button type="button" className="button secondary compact" onClick={leaveRemaining}>
              Leave every undecided episode unlinked
            </button>
          ) : null}
          <label>
            Attachment evidence
            <textarea
              name="attachment-evidence"
              rows={2}
              maxLength={LIMITS.evidenceMax}
              value={evidence}
              onChange={(e) => setEvidence(e.target.value)}
              placeholder="Explain how you checked that these are the same episodes."
            />
          </label>
          <button className="button secondary compact" disabled={!ready || busy !== null}>
            {busy === 'preview' ? 'Preparing review…' : 'Review attachment'}
          </button>
        </form>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
      {notice}
      {review ? (
        <Modal
          title="Review provider attachment"
          onClose={keep}
          dismissible={busy !== 'confirm' && !unknown}
          initialFocusRef={keepRef}
          wide
        >
          <p>
            <strong>{context.titleName}</strong> → TMDB {review.provider.id} ·{' '}
            {review.provider.name}
            {review.provider.year ? ` (${review.provider.year})` : ''}
          </p>
          <ul aria-label="Title changes">
            <li>Provider identity: none → TMDB {review.provider.id}</li>
            <li>
              Name and year stay {review.before.name}
              {review.before.year ? ` (${review.before.year})` : ''}.
            </li>
            <li>
              Age classification stays{' '}
              {review.before.ageRating == null ? 'unclassified' : `${review.before.ageRating}+`}
              {review.provider.certification.label
                ? `; the provider’s ${review.provider.certification.country} ${review.provider.certification.label} is not applied`
                : ''}
              .
            </li>
            <li>
              Genres: {review.before.genres.join(', ') || 'none'} →{' '}
              {review.after.genres.join(', ') || 'none'}
            </li>
            <li>
              Original language: {review.before.originalLanguage || 'not recorded'} →{' '}
              {review.after.originalLanguage || 'not recorded'}
            </li>
          </ul>
          <section aria-label="Overview changes">
            <h4>Overview</h4>
            <div className="metadata-review-columns metadata-review-overview">
              <section aria-label="Current overview">
                <h5>Current overview</h5>
                <p>{review.before.overview || 'No overview.'}</p>
              </section>
              <section aria-label="Proposed overview">
                <h5>Proposed overview</h5>
                <p>{review.after.overview || 'No overview.'}</p>
              </section>
            </div>
          </section>
          <ArtworkChange label="Poster" before={review.before.poster} after={review.after.poster} />
          <ArtworkChange
            label="Backdrop"
            before={review.before.backdrop}
            after={review.after.backdrop}
          />
          <h4>{plural(review.links.length, 'linked episode')}</h4>
          <ul aria-label="Linked episodes">
            {review.links.map((l) => (
              <li key={key(l.providerSeason, l.providerEpisode)}>
                {providerEpisodeLabel(l.providerSeason, l.providerEpisode)} →{' '}
                {nativeLabel({ ...l.episode, name: l.episode.nameBefore })}
                {l.episode.nameBefore !== l.episode.nameAfter
                  ? ` (renamed “${l.episode.nameAfter}”)`
                  : ''}
              </li>
            ))}
          </ul>
          <p>
            {review.unlinked.length
              ? `${plural(review.unlinked.length, 'provider episode')} stay unlinked: ${review.unlinked
                  .slice(0, 12)
                  .map((u) => providerEpisodeLabel(u.providerSeason, u.providerEpisode))
                  .join(
                    ', ',
                  )}${review.unlinked.length > 12 ? '…' : ''}. They are not added to Lantern.`
              : 'Every provider episode is linked.'}
          </p>
          <p>
            {review.nativeOnly.length
              ? `${plural(review.nativeOnly.length, 'Lantern episode')} keep no provider episode.`
              : 'Every Lantern episode has a provider episode.'}
          </p>
          <ul aria-label="Attachment effects">
            <li>
              Provider seasons are not loaded for this series later; refreshing updates title facts
              only. New provider episodes need a separate review.
            </li>
            {review.effects.libraryRuleNeeded ? (
              <li>
                New library files for episodes Lantern does not know yet will need a reviewed
                library numbering rule before scanning.
              </li>
            ) : null}
            {review.effects.pendingDownloads ? (
              <li>
                {plural(review.effects.pendingDownloads, 'download')} in progress for this series
                may need its release reviewed again.
              </li>
            ) : null}
          </ul>
          <p>
            Kept unchanged: episode ids, seasons and numbers,{' '}
            {plural(review.effects.filesKept, 'file')}, viewing progress and history, Continue
            Watching, {plural(review.effects.activeRequests, 'request')} and their seasons,
            collections, favourites, version labels and subtitles.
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
            I checked every provider episode decision.
          </label>
          {unknown ? (
            <div role="alert">
              <p>
                Lantern did not confirm whether the attachment was saved. Confirming this same
                review again is safe; it is applied at most once. Or reload to see the series as
                stored now.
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
                Keep current identity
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
                  : 'Confirm attachment'}
            </button>
          </div>
        </Modal>
      ) : null}
    </section>
  )
}

function OutcomeNotice({ outcome }: { outcome: Outcome }) {
  if (outcome.kind === 'error') return <p role="alert">{outcome.message}</p>
  const r = outcome.receipt
  return (
    <div role="status">
      <p>
        {r.replayed ? 'This review was already confirmed: ' : 'Attached: '}
        TMDB {r.providerId} · {r.providerName} · {plural(r.linked, 'linked episode')}, {r.unlinked}{' '}
        left unlinked. Native numbering, files and history are unchanged.
      </p>
      {r.current.superseded ? (
        <p>
          The series has changed since then. Stored now:{' '}
          {r.current.providerId ? `TMDB ${r.current.providerId}` : 'no provider identity'}.
        </p>
      ) : r.current.extensions ? (
        <p>
          Later reviewed extensions: {r.current.extensions}. Stored now:{' '}
          {plural(r.current.linked ?? 0, 'linked episode')}, {r.current.unlinked ?? 0} left
          unlinked.
        </p>
      ) : null}
    </div>
  )
}

function ArtworkChange({
  label,
  before,
  after,
}: {
  label: 'Poster' | 'Backdrop'
  before: AttachmentArtwork | null
  after: AttachmentArtwork | null
}) {
  return (
    <section aria-label={`${label} changes`}>
      <h4>{label}</h4>
      <p className="field-hint">
        {before?.identity === after?.identity ? 'Unchanged.' : 'The image will change.'}
      </p>
      <div className="metadata-review-columns metadata-review-artwork">
        <ArtworkValue label="Current" kind={label.toLowerCase()} value={before} />
        <ArtworkValue label="Proposed" kind={label.toLowerCase()} value={after} />
      </div>
    </section>
  )
}
function ArtworkValue({
  label,
  kind,
  value,
}: {
  label: 'Current' | 'Proposed'
  kind: string
  value: AttachmentArtwork | null
}) {
  return (
    <figure>
      <figcaption>
        {label} {kind}
      </figcaption>
      {!value ? (
        <p>No {kind}.</p>
      ) : (
        <>
          {value.previewUrl ? (
            <img src={value.previewUrl} alt={`${label} ${kind}`} loading="lazy" />
          ) : (
            <p>Preview unavailable. Keep the current identity if you cannot check this image.</p>
          )}
          <small>
            Image reference: <code>{value.identity}</code>
          </small>
        </>
      )}
    </figure>
  )
}
