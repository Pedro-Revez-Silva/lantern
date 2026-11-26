import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Link2, ListChecks, Pause, Play, RefreshCw, Trash2 } from 'lucide-react'
import { ApiError, useApp, useData } from '../lib/client'
import {
  episodeIdentityClassLabel,
  episodeIdentityLimits as LIMITS,
  episodeLinkAssertion,
  episodeMatchState,
  episodeRuleExplanation,
  episodeScopeText,
  nativeEpisodeText,
  type EpisodeLinkCandidate,
  type EpisodeLinkCandidates,
  type EpisodeLinkList,
  type EpisodeLinkPreview,
  type EpisodeLinkReceipt,
  type EpisodeRule,
  type EpisodeRuleChoices,
  type EpisodeRulePreview,
  type EpisodeRulePreviewRequest,
  type EpisodeRuleReceipt,
  type EpisodeRules,
  type NativeEpisodeFacts,
} from '../lib/dvr-episode-identity'
import {
  airingPolicyExplanation,
  airingPolicyLabel,
  defaultAiringPolicy,
  dvrRuleAiringPolicies,
  guideEpisodeText,
  type DvrRuleAiringPolicy,
} from '../lib/guide-evidence'
import { dvrRuleLimits } from '../lib/dvr-rules'
import { Modal, Loading, ErrorState } from './ui'

/**
 * Reviewed guide-to-native episode links (native administrators) and
 * native-episode recording rules (docs/dvr-episode-identity.md). Typing and
 * choosing write nothing; a server review shows the exact change and only an
 * explicit confirmation of that review saves it. Late answers are discarded
 * after unmount (another page, title or profile) or after leaving the step.
 */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const when = (iso: string | number) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const local = (ms: number) =>
  new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** One async step at a time; results only land while the same step is shown. */
function useSteps() {
  const mounted = useRef(true),
    step = useRef(0),
    inFlight = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      step.current++
    }
  }, [])
  return {
    mounted,
    step,
    inFlight,
    current: (token: number) => mounted.current && token === step.current,
  }
}

// ------------------------------------------------------------------ admin

/** TV guide settings section: reviewed guide identifier → Lantern episode links. */
export function EpisodeLinksPanel() {
  const app = useApp(),
    [query, setQuery] = useState(''),
    [submitted, setSubmitted] = useState(''),
    [cursor, setCursor] = useState<string | null>(null),
    [reviewing, setReviewing] = useState<EpisodeLinkCandidate | null>(null)
  const path = `dvr-episodes/links/candidates${
    submitted || cursor
      ? `?${new URLSearchParams({ ...(submitted ? { q: submitted } : {}), ...(cursor ? { cursor } : {}) })}`
      : ''
  }`
  const candidates = useData<EpisodeLinkCandidates>('dvr-episode-candidates', path)
  const links = useData<EpisodeLinkList>('dvr-episode-links', 'dvr-episodes/links')
  const search = (event: FormEvent) => {
    event.preventDefault()
    setCursor(null)
    setSubmitted(query.trim())
  }
  return (
    <section className="settings-section" aria-labelledby="episode-links-heading">
      <h2 id="episode-links-heading">Guide episode links</h2>
      <p className="field-hint">{episodeLinkAssertion}</p>
      <p className="field-hint">
        Native-episode recording rules use only these reviewed links. Lantern never links an episode
        by its title, the guide’s season and episode numbers or its year.
      </p>
      <form className="inline-fields" onSubmit={search} role="search">
        <label>
          Guide title contains
          <input
            value={query}
            maxLength={LIMITS.queryMax}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Optional"
          />
        </label>
        <button className="button secondary compact">Find airings</button>
      </form>
      {candidates.isPending ? (
        <Loading message="Loading guide airings with episode identifiers…" />
      ) : candidates.error ? (
        <ErrorState error={candidates.error} retry={() => candidates.refetch()} />
      ) : candidates.data.state !== 'ok' || !candidates.data.items.length ? (
        <p className="field-hint" role="status">
          {candidates.data.message}
        </p>
      ) : (
        <div className="settings-card">
          {candidates.data.items.map((c) => (
            <div className="setting-row" key={c.handle}>
              <div>
                <h3>{c.broadcast.title}</h3>
                <p>
                  {c.broadcast.channelName} · {when(c.broadcast.start)}
                  {guideEpisodeText(c.broadcast.guideEpisode)
                    ? ` · Guide says ${guideEpisodeText(c.broadcast.guideEpisode)}`
                    : ''}
                </p>
                <p>
                  {episodeIdentityClassLabel[c.identityClass]} ·{' '}
                  {plural(c.airings, 'listed airing')}
                </p>
                <p>
                  {c.current
                    ? c.current.native
                      ? `Linked to ${c.current.native.seriesName} ${nativeEpisodeText(c.current.native)}`
                      : `Linked episode unavailable: ${c.current.problem}`
                    : 'Not linked'}
                </p>
              </div>
              <button className="text-button" onClick={() => setReviewing(c)}>
                <Link2 size={15} /> Review link for {c.broadcast.title}
              </button>
            </div>
          ))}
        </div>
      )}
      {candidates.data?.nextCursor ? (
        <button
          className="button secondary compact"
          onClick={() => setCursor(candidates.data!.nextCursor)}
        >
          Next airings
        </button>
      ) : null}
      {cursor ? (
        <button className="text-button" onClick={() => setCursor(null)}>
          First airings
        </button>
      ) : null}
      <h3>Current links</h3>
      {links.isPending ? (
        <Loading message="Loading reviewed links…" />
      ) : links.error ? (
        <ErrorState error={links.error} retry={() => links.refetch()} />
      ) : links.data.items.length ? (
        <ul className="field-hint" aria-label="Current guide episode links">
          {links.data.items.map((l) => (
            <li key={l.id}>
              {l.guideTitle}
              {l.guideEpisodeText ? ` (guide: ${l.guideEpisodeText})` : ''} →{' '}
              {l.native ? `${l.native.seriesName} ${nativeEpisodeText(l.native)}` : l.problem} ·{' '}
              {episodeIdentityClassLabel[l.identityClass]} · reviewed {when(l.reviewedAt)}
              {l.reviewedBy ? ` by ${l.reviewedBy}` : ''}
            </li>
          ))}
        </ul>
      ) : (
        <p className="field-hint">No guide identifiers are linked yet.</p>
      )}
      {reviewing ? (
        <LinkReview
          key={`${app.profile?.id}:${reviewing.handle}`}
          candidate={reviewing}
          onClose={() => setReviewing(null)}
        />
      ) : null}
    </section>
  )
}

function LinkReview({
  candidate,
  onClose,
}: {
  candidate: EpisodeLinkCandidate
  onClose: () => void
}) {
  const app = useApp(),
    client = useQueryClient(),
    steps = useSteps(),
    keepRef = useRef<HTMLButtonElement>(null)
  const [seriesQuery, setSeriesQuery] = useState(''),
    [series, setSeries] = useState<{ id: string; name: string }[] | null>(null),
    [seriesId, setSeriesId] = useState(''),
    [season, setSeason] = useState<number | null>(null),
    [choices, setChoices] = useState<EpisodeRuleChoices | null>(null),
    [episodeId, setEpisodeId] = useState(''),
    [preview, setPreview] = useState<EpisodeLinkPreview | null>(null),
    [acknowledged, setAcknowledged] = useState(false),
    [busy, setBusy] = useState<string | null>(null),
    [unknown, setUnknown] = useState(false),
    [error, setError] = useState(''),
    [receipt, setReceipt] = useState<EpisodeLinkReceipt | null>(null)
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: ['dvr-episode-candidates'] }),
      client.invalidateQueries({ queryKey: ['dvr-episode-links'] }),
    ])
  const run = async (label: string, work: (token: number) => Promise<void>, fresh = true) => {
    if (steps.inFlight.current) return
    steps.inFlight.current = true
    const token = fresh ? ++steps.step.current : steps.step.current
    setBusy(label)
    setError('')
    try {
      await work(token)
    } catch (e) {
      if (steps.current(token)) setError((e as Error).message)
    } finally {
      steps.inFlight.current = false
      if (steps.mounted.current) setBusy(null)
    }
  }
  const findSeries = (event: FormEvent) => {
    event.preventDefault()
    void run('series', async (token) => {
      const result = await app.request<{ items: { id: string; name: string }[] }>(
        `dvr-episodes/series?${new URLSearchParams(seriesQuery.trim() ? { q: seriesQuery.trim() } : {})}`,
      )
      if (!steps.current(token)) return
      setSeries(result.items)
    })
  }
  const loadSeason = (id: string, number: number | null) =>
    run('episodes', async (token) => {
      const result = await app.request<EpisodeRuleChoices>(
        `dvr-episodes/series/${encodeURIComponent(id)}${number === null ? '' : `?season=${number}`}`,
      )
      if (!steps.current(token)) return
      setSeriesId(id)
      setChoices(result)
      setSeason(result.season)
      setEpisodeId('')
    })
  const review = (target: string | null) =>
    run('review', async (token) => {
      const result = await app.request<EpisodeLinkPreview>('dvr-episodes/links/previews', {
        method: 'POST',
        body: JSON.stringify({ handle: candidate.handle, episodeId: target }),
      })
      if (!steps.current(token)) return
      setAcknowledged(false)
      setUnknown(false)
      setPreview(result)
    })
  const keep = () => {
    steps.step.current++
    setPreview(null)
    setAcknowledged(false)
    setUnknown(false)
  }
  const confirm = (current: EpisodeLinkPreview) =>
    run(
      'confirm',
      async (token) => {
        try {
          const result = await app.request<EpisodeLinkReceipt>(
            `dvr-episodes/links/previews/${current.id}/confirm`,
            {
              method: 'POST',
              body: JSON.stringify({ digest: current.digest, acknowledge: true }),
            },
          )
          if (!steps.current(token)) return
          steps.step.current++
          setPreview(null)
          setUnknown(false)
          setReceipt(result)
          await refresh().catch(() => {})
        } catch (e) {
          if (!steps.current(token)) return
          if (uncertain(e)) setUnknown(true)
          else {
            steps.step.current++
            setPreview(null)
            setUnknown(false)
            setError((e as Error).message)
            await refresh().catch(() => {})
          }
        }
      },
      false,
    )
  const reloadAfterUnknown = () =>
    run(
      'reload',
      async (token) => {
        await refresh()
        if (!steps.current(token)) return
        steps.step.current++
        setPreview(null)
        setUnknown(false)
        setError(
          'Reloaded. The lists show each link as stored now; check whether this change was saved before reviewing again.',
        )
      },
      false,
    )
  const b = candidate.broadcast
  return (
    <Modal
      title={preview ? 'Review guide episode link' : 'Link a guide episode identifier'}
      onClose={() => {
        if (!busy) onClose()
      }}
      wide
      initialFocusRef={preview ? keepRef : undefined}
    >
      <section aria-label="Guide assertion">
        <h3>The guide says</h3>
        <p>
          {b.title} · {b.channelName} · {when(b.start)}
          {guideEpisodeText(b.guideEpisode) ? ` · ${guideEpisodeText(b.guideEpisode)}` : ''}
        </p>
        <p className="field-hint">
          {episodeIdentityClassLabel[candidate.identityClass]} ·{' '}
          {plural(candidate.airings, 'listed airing')} carry it on channels using this guide source.
        </p>
      </section>
      {receipt ? (
        <div role="status">
          <p>
            {receipt.replayed ? 'This review was already confirmed: ' : 'Saved: '}
            {receipt.action === 'retired'
              ? 'the link was retired.'
              : `linked to ${receipt.to ? `${receipt.to.seriesName} ${nativeEpisodeText(receipt.to)}` : 'an episode no longer in the catalogue'}.`}{' '}
            Unstarted recordings from an earlier link are checked again when they start; captures
            and archives keep the identity they were made with.
          </p>
          {receipt.current.superseded ? (
            <p>
              A later change replaced it. Stored now:{' '}
              {receipt.current.link?.native
                ? nativeEpisodeText(receipt.current.link.native)
                : 'not linked'}
              .
            </p>
          ) : null}
          <button className="button primary compact" onClick={onClose}>
            Done
          </button>
        </div>
      ) : preview ? (
        <>
          <section aria-label="Lantern decision">
            <h3>Your decision</h3>
            <ul>
              <li>
                Now:{' '}
                {preview.current?.native
                  ? `${preview.current.native.seriesName} ${nativeEpisodeText(preview.current.native)}`
                  : preview.current
                    ? 'Linked episode unavailable'
                    : 'Not linked'}
              </li>
              <li>
                After:{' '}
                {preview.proposed
                  ? `${preview.proposed.seriesName} ${nativeEpisodeText(preview.proposed)}`
                  : 'Not linked (retired)'}
              </li>
            </ul>
            <p className="field-hint">
              The guide’s numbers and the Lantern episode can differ; only this decision connects
              them.
            </p>
          </section>
          <ul aria-label="Link effects">
            <li>Applies to airings found from now on that carry this identifier.</li>
            {preview.effects.unstartedSchedules ? (
              <li>
                {plural(preview.effects.unstartedSchedules, 'unstarted recording')} scheduled from
                the current link will be checked again before capture and blocked if it no longer
                matches.
              </li>
            ) : null}
            {preview.effects.capturedRecordings ? (
              <li>
                {plural(preview.effects.capturedRecordings, 'recording')} already captured keep
                their identity.
              </li>
            ) : null}
            <li>
              Kept unchanged: the catalogue, files, viewing progress and history, requests and
              metadata.
            </li>
          </ul>
          <p className="field-hint">{episodeLinkAssertion}</p>
          <p className="field-hint">This review expires at {local(preview.expiresAt)}.</p>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={acknowledged}
              disabled={busy !== null}
              onChange={(e) => setAcknowledged(e.target.checked)}
            />
            I checked that this guide identifier means this Lantern episode.
          </label>
          {unknown ? (
            <div role="alert">
              <p>
                Lantern did not confirm whether the link was saved. Confirming this same review
                again is safe; it is applied at most once. Or reload to see the links as stored now.
              </p>
              <button
                type="button"
                className="button secondary compact"
                disabled={busy !== null}
                onClick={reloadAfterUnknown}
              >
                {busy === 'reload' ? 'Reloading…' : 'Reload links'}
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
                type="button"
                className="button primary compact"
                disabled={busy === 'confirm'}
                onClick={keep}
                ref={keepRef}
              >
                Keep current link
              </button>
            )}
            <button
              type="button"
              className="button secondary compact"
              disabled={!acknowledged || busy !== null}
              onClick={() => void confirm(preview)}
            >
              {busy === 'confirm'
                ? 'Confirming…'
                : unknown
                  ? 'Confirm this review again'
                  : 'Confirm link'}
            </button>
          </div>
        </>
      ) : (
        <>
          <form className="inline-fields" onSubmit={findSeries}>
            <label>
              Lantern series
              <input
                value={seriesQuery}
                maxLength={LIMITS.queryMax}
                onChange={(e) => setSeriesQuery(e.target.value)}
                placeholder="Series name"
              />
            </label>
            <button className="button secondary compact" disabled={busy !== null}>
              Find series
            </button>
          </form>
          {series ? (
            series.length ? (
              <div className="inline-fields" role="group" aria-label="Lantern series results">
                {series.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className="text-button"
                    aria-pressed={s.id === seriesId}
                    disabled={busy !== null}
                    onClick={() => void loadSeason(s.id, null)}
                  >
                    {s.name}
                  </button>
                ))}
              </div>
            ) : (
              <p className="field-hint">No Lantern series matches.</p>
            )
          ) : null}
          {choices ? (
            <>
              {choices.seasons.length ? (
                <label>
                  Season
                  <select
                    value={season ?? ''}
                    disabled={busy !== null}
                    onChange={(e) => void loadSeason(seriesId, Number(e.target.value))}
                  >
                    {choices.seasons.map((s) => (
                      <option key={s.number} value={s.number}>
                        Season {s.number} ({s.episodes})
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <p className="field-hint">
                  This series has no episodes in the Lantern catalogue yet.
                </p>
              )}
              {choices.episodes.length ? (
                <label>
                  Lantern episode
                  <select value={episodeId} onChange={(e) => setEpisodeId(e.target.value)}>
                    <option value="">Choose an episode</option>
                    {choices.episodes.map((ep) => (
                      <option key={ep.episodeId} value={ep.episodeId}>
                        {nativeEpisodeText(ep)}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </>
          ) : null}
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="inbox-actions">
            <button
              type="button"
              className="button primary compact"
              disabled={!episodeId || busy !== null}
              onClick={() => void review(episodeId)}
            >
              {busy === 'review' ? 'Preparing review…' : 'Review link'}
            </button>
            {candidate.current ? (
              <button
                type="button"
                className="button secondary compact"
                disabled={busy !== null}
                onClick={() => void review(null)}
              >
                Review retiring the current link
              </button>
            ) : null}
            <button
              type="button"
              className="text-button"
              disabled={busy !== null}
              onClick={onClose}
            >
              Cancel
            </button>
          </div>
        </>
      )}
    </Modal>
  )
}

// ------------------------------------------------------------------ rules

function useRefreshEpisodeRules() {
  const client = useQueryClient()
  return () =>
    Promise.all([
      client.invalidateQueries({ queryKey: ['dvr-episode-rules'] }),
      client.invalidateQueries({ queryKey: ['recordings'] }),
      client.invalidateQueries({ queryKey: ['recordings-home'] }),
    ])
}
const canUseRules = (app: ReturnType<typeof useApp>) =>
  !!app.profile && app.profile.accountId !== 'demo-household'

/** Series details: this profile's native-episode rules for one series, and a new-rule action. */
export function EpisodeRecordingRules({
  titleId,
  titleName,
}: {
  titleId: string
  titleName: string
}) {
  const app = useApp(),
    [editing, setEditing] = useState<EpisodeRule | 'new' | null>(null)
  const rules = useData<EpisodeRules>(
    'dvr-episode-rules',
    `dvr-episodes/rules?${new URLSearchParams({ titleId })}`,
  )
  if (!canUseRules(app)) return null
  return (
    <section className="recordings-rules" aria-labelledby="episode-rules-heading">
      <div className="section-heading">
        <h2 id="episode-rules-heading">Record episodes of {titleName}</h2>
        {app.profile?.canRecord ? (
          <button
            className="button secondary compact"
            disabled={!app.data?.recordingsConfigured || rules.isPending}
            onClick={() => setEditing('new')}
          >
            <ListChecks size={16} /> New episode rule
          </button>
        ) : null}
      </div>
      <p className="field-hint">{episodeRuleExplanation}</p>
      {rules.isPending ? (
        <Loading message="Loading your episode rules…" />
      ) : rules.error ? (
        <ErrorState error={rules.error} retry={() => rules.refetch()} />
      ) : rules.data.items.length ? (
        <div className="recordings-grid">
          {rules.data.items.map((rule) => (
            <EpisodeRuleCard key={rule.id} rule={rule} onEdit={() => setEditing(rule)} />
          ))}
        </div>
      ) : (
        <p className="field-hint">
          You have no episode rules for this series. {rules.data.used} of {rules.data.limit}{' '}
          recording rules used.
        </p>
      )}
      {editing ? (
        <EpisodeRuleEditor
          key={`${app.profile?.id}:${editing === 'new' ? 'new' : editing.id}`}
          titleId={titleId}
          rule={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </section>
  )
}

/** Recordings page: every native-episode rule this profile owns. */
export function EpisodeRulesSection() {
  const app = useApp(),
    [editing, setEditing] = useState<EpisodeRule | null>(null)
  const rules = useData<EpisodeRules>('dvr-episode-rules', 'dvr-episodes/rules', {
    refetchInterval: 60000,
  })
  if (!canUseRules(app)) return null
  if (rules.isPending) return <Loading message="Loading episode rules…" />
  if (rules.error) return <ErrorState error={rules.error} retry={() => rules.refetch()} />
  if (!rules.data.items.length) return null
  return (
    <section className="recordings-rules" aria-labelledby="all-episode-rules-heading">
      <div className="section-heading">
        <h2 id="all-episode-rules-heading">Episode rules</h2>
      </div>
      <p className="field-hint">
        Each Lantern episode is recorded once for you across these rules. Add a rule from a series’
        page.
      </p>
      <div className="recordings-grid">
        {rules.data.items.map((rule) => (
          <EpisodeRuleCard key={rule.id} rule={rule} onEdit={() => setEditing(rule)} showSeries />
        ))}
      </div>
      {editing ? (
        <EpisodeRuleEditor
          key={`${app.profile?.id}:${editing.id}`}
          titleId={editing.titleId}
          rule={editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </section>
  )
}

function EpisodeRuleCard({
  rule,
  onEdit,
  showSeries = false,
}: {
  rule: EpisodeRule
  onEdit: () => void
  showSeries?: boolean
}) {
  const app = useApp(),
    refresh = useRefreshEpisodeRules(),
    steps = useSteps(),
    [dialog, setDialog] = useState<'disable' | 'delete' | null>(null),
    [busy, setBusy] = useState(false)
  const check = async () => {
    if (steps.inFlight.current) return
    steps.inFlight.current = true
    setBusy(true)
    try {
      await app.request(`dvr-episodes/rules/${rule.id}/evaluate`, { method: 'POST', body: '{}' })
      if (!steps.mounted.current) return
      await refresh()
      app.notify('Guide checked.')
    } catch (e) {
      if (steps.mounted.current) app.notify((e as Error).message)
    } finally {
      steps.inFlight.current = false
      if (steps.mounted.current) setBusy(false)
    }
  }
  return (
    <article className="recording-card">
      <ListChecks size={24} />
      <div>
        <span className="eyebrow">
          {rule.status} · {plural(rule.channels.length, 'channel')}
        </span>
        <h2>
          {showSeries ? `${rule.seriesName} · ` : ''}
          {episodeScopeText(rule.scope)}
        </h2>
        <p>
          {rule.channels.map((c) => `${c.name}${c.current ? '' : ' (needs review)'}`).join(', ')}
        </p>
        <p>
          {rule.scheduledCount} upcoming · padding {rule.paddingBeforeSeconds / 60}/
          {rule.paddingAfterSeconds / 60} min · priority {rule.priority} ·{' '}
          {airingPolicyLabel[rule.airingPolicy]}
        </p>
        {rule.message ? <p className="field-hint">{rule.message}</p> : null}
        {rule.matches.length ? (
          <ul className="field-hint" aria-label="Matched airings">
            {rule.matches.map((m) => (
              <li key={m.id}>
                {when(m.startsAt)} · {m.channelName} · {m.title}
                {m.episode ? ` · ${nativeEpisodeText(m.episode)}` : ''} ·{' '}
                {episodeMatchState[m.state]}
                {m.recordingState ? ` (${m.recordingState})` : ''}
                {m.state !== 'scheduled' && m.message ? ` — ${m.message}` : ''}
              </li>
            ))}
          </ul>
        ) : null}
        <div className="inline-fields">
          {rule.enabled ? (
            <>
              <button className="text-button" disabled={busy} onClick={() => void check()}>
                <RefreshCw size={15} /> Check guide
              </button>
              <button className="text-button" disabled={busy} onClick={() => setDialog('disable')}>
                <Pause size={15} /> Disable
              </button>
            </>
          ) : null}
          {app.profile?.canRecord ? (
            <button className="text-button" disabled={busy} onClick={onEdit}>
              <Play size={15} /> {rule.enabled ? 'Review changes' : 'Review and enable'}
            </button>
          ) : null}
          <button className="text-button" disabled={busy} onClick={() => setDialog('delete')}>
            <Trash2 size={15} /> Delete
          </button>
        </div>
      </div>
      {dialog ? (
        <StopEpisodeRule rule={rule} mode={dialog} onClose={() => setDialog(null)} />
      ) : null}
    </article>
  )
}

function StopEpisodeRule({
  rule,
  mode,
  onClose,
}: {
  rule: EpisodeRule
  mode: 'disable' | 'delete'
  onClose: () => void
}) {
  const app = useApp(),
    refresh = useRefreshEpisodeRules(),
    steps = useSteps(),
    [cancelScheduled, setCancelScheduled] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (steps.inFlight.current) return
    steps.inFlight.current = true
    setBusy(true)
    setError('')
    try {
      await app.request(`dvr-episodes/rules/${rule.id}/${mode}`, {
        method: 'POST',
        body: JSON.stringify({ cancelScheduled, expectedRevision: rule.revision }),
      })
      if (!steps.mounted.current) return
      await refresh()
      app.notify(mode === 'delete' ? 'Episode rule deleted.' : 'Episode rule disabled.')
      onClose()
    } catch (e) {
      if (steps.mounted.current) setError((e as Error).message)
    } finally {
      steps.inFlight.current = false
      if (steps.mounted.current) setBusy(false)
    }
  }
  return (
    <Modal
      title={mode === 'delete' ? 'Delete episode rule' : 'Disable episode rule'}
      onClose={() => !busy && onClose()}
    >
      <form className="access-form" onSubmit={submit}>
        <p className="modal-description">
          {mode === 'delete'
            ? 'The rule and its match history are removed. Recordings, their episode identity, captured media and viewing history are kept.'
            : 'No new airings will be scheduled. Recordings, captured media and history are kept.'}
        </p>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={cancelScheduled}
            onChange={(e) => setCancelScheduled(e.target.checked)}
          />
          Also stop this rule’s upcoming recordings that have not started
        </label>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        <button className="button primary full" disabled={busy}>
          {busy ? 'Saving…' : mode === 'delete' ? 'Delete rule' : 'Disable rule'}
        </button>
      </form>
    </Modal>
  )
}

type Scope = 'all' | 'episodes' | null
/** Create, change or re-enable one rule through an explicit server review. Drafts survive refusals. */
function EpisodeRuleEditor({
  titleId,
  rule,
  onClose,
}: {
  titleId: string
  rule: EpisodeRule | null
  onClose: () => void
}) {
  const app = useApp(),
    refresh = useRefreshEpisodeRules(),
    steps = useSteps(),
    keepRef = useRef<HTMLButtonElement>(null)
  const [season, setSeason] = useState<number | null>(null)
  const choices = useData<EpisodeRuleChoices>(
    'dvr-episode-choices',
    `dvr-episodes/series/${encodeURIComponent(titleId)}${season === null ? '' : `?season=${season}`}`,
  )
  const [channels, setChannels] = useState<string[]>(rule ? rule.channels.map((c) => c.id) : []),
    [scope, setScope] = useState<Scope>(rule ? rule.scope.kind : null),
    [episodes, setEpisodes] = useState<NativeEpisodeFacts[]>(
      rule?.scope.kind === 'episodes' ? rule.scope.episodes : [],
    ),
    [policy, setPolicy] = useState<DvrRuleAiringPolicy>(rule?.airingPolicy ?? defaultAiringPolicy),
    [before, setBefore] = useState((rule?.paddingBeforeSeconds ?? 0) / 60),
    [after, setAfter] = useState((rule?.paddingAfterSeconds ?? 0) / 60),
    [priority, setPriority] = useState<number>(rule?.priority ?? dvrRuleLimits.defaultPriority),
    [preview, setPreview] = useState<EpisodeRulePreview | null>(null),
    [acknowledged, setAcknowledged] = useState(false),
    [busy, setBusy] = useState<string | null>(null),
    [unknown, setUnknown] = useState(false),
    [error, setError] = useState(''),
    [receipt, setReceipt] = useState<EpisodeRuleReceipt | null>(null)
  const toggle = <T,>(list: T[], item: T, same: (a: T, b: T) => boolean) =>
    list.some((x) => same(x, item)) ? list.filter((x) => !same(x, item)) : [...list, item]
  const ready =
    channels.length > 0 &&
    channels.length <= LIMITS.channelsPerRule &&
    (scope === 'all' ||
      (scope === 'episodes' && episodes.length > 0 && episodes.length <= LIMITS.episodesPerRule))
  const run = async (label: string, work: (token: number) => Promise<void>, fresh = true) => {
    if (steps.inFlight.current) return
    steps.inFlight.current = true
    const token = fresh ? ++steps.step.current : steps.step.current
    setBusy(label)
    setError('')
    try {
      await work(token)
    } catch (e) {
      if (steps.current(token)) setError((e as Error).message)
    } finally {
      steps.inFlight.current = false
      if (steps.mounted.current) setBusy(null)
    }
  }
  const review = (event: FormEvent) => {
    event.preventDefault()
    if (!ready) return
    void run('review', async (token) => {
      const body: EpisodeRulePreviewRequest = {
        titleId,
        channelIds: channels,
        scope:
          scope === 'all'
            ? { kind: 'all' }
            : { kind: 'episodes', episodeIds: episodes.map((e) => e.episodeId) },
        airingPolicy: policy,
        paddingBeforeSeconds: before * 60,
        paddingAfterSeconds: after * 60,
        priority,
        ...(rule ? { ruleId: rule.id, expectedRevision: rule.revision } : {}),
      }
      const result = await app.request<EpisodeRulePreview>('dvr-episodes/rules/previews', {
        method: 'POST',
        body: JSON.stringify(body),
      })
      if (!steps.current(token)) return
      setAcknowledged(false)
      setUnknown(false)
      setPreview(result)
    })
  }
  const keep = () => {
    steps.step.current++
    setPreview(null)
    setAcknowledged(false)
    setUnknown(false)
  }
  const confirm = (current: EpisodeRulePreview) =>
    run(
      'confirm',
      async (token) => {
        try {
          const result = await app.request<EpisodeRuleReceipt>(
            `dvr-episodes/rules/previews/${current.id}/confirm`,
            { method: 'POST', body: JSON.stringify({ digest: current.digest, acknowledge: true }) },
          )
          if (!steps.current(token)) return
          steps.step.current++
          setPreview(null)
          setUnknown(false)
          setReceipt(result)
          await refresh().catch(() => {})
        } catch (e) {
          if (!steps.current(token)) return
          if (uncertain(e)) setUnknown(true)
          else {
            // Refused: the draft is kept so it can be corrected and reviewed again.
            steps.step.current++
            setPreview(null)
            setUnknown(false)
            setError((e as Error).message)
          }
        }
      },
      false,
    )
  const reloadAfterUnknown = () =>
    run(
      'reload',
      async (token) => {
        await refresh()
        if (!steps.current(token)) return
        steps.step.current++
        setPreview(null)
        setUnknown(false)
        setError(
          'Reloaded. Your rules show each rule as stored now; check whether this change was saved before reviewing again.',
        )
      },
      false,
    )
  const title = receipt
    ? 'Episode rule saved'
    : preview
      ? 'Review episode rule'
      : rule
        ? 'Change episode rule'
        : 'New episode rule'
  return (
    <Modal
      title={title}
      onClose={() => {
        if (!busy) onClose()
      }}
      wide
      initialFocusRef={preview ? keepRef : undefined}
    >
      {receipt ? (
        <div role="status">
          <p>
            {receipt.replayed ? 'This review was already confirmed. ' : ''}
            {receipt.rule
              ? `Stored now: ${receipt.rule.enabled ? 'enabled' : 'disabled'} · ${episodeScopeText(receipt.rule.scope)} · ${receipt.rule.scheduledCount} scheduled. ${receipt.rule.message}`
              : 'This rule has since been deleted.'}
          </p>
          {receipt.superseded ? <p>A later change replaced this confirmation.</p> : null}
          <button className="button primary compact" onClick={onClose}>
            Done
          </button>
        </div>
      ) : preview ? (
        <>
          <ul aria-label="Rule review">
            <li>Series: {preview.series.name}</li>
            <li>Episodes: {episodeScopeText(preview.scope)}</li>
            {preview.scope.kind === 'episodes' ? (
              <li>{preview.scope.episodes.map((e) => nativeEpisodeText(e)).join('; ')}</li>
            ) : null}
            <li>Channels: {preview.channels.map((c) => c.name).join(', ')}</li>
            <li>
              Airings: {airingPolicyLabel[preview.airingPolicy]} · padding{' '}
              {preview.paddingBeforeSeconds / 60}/{preview.paddingAfterSeconds / 60} min · priority{' '}
              {preview.priority}
            </li>
            <li>
              {preview.linkedEpisodes
                ? `${plural(preview.linkedEpisodes, 'episode')} covered by this rule currently ${preview.linkedEpisodes === 1 ? 'has' : 'have'} a reviewed guide link.`
                : 'No episode this rule covers has a reviewed guide link yet, so it will schedule nothing until an administrator links guide identifiers.'}
            </li>
            {preview.previous && !preview.previous.enabled ? (
              <li>Confirming enables this rule and binds the chosen channels’ current sources.</li>
            ) : null}
            {preview.previous ? (
              <li>
                Existing schedules, captures and history keep the identity they were made with.
              </li>
            ) : null}
          </ul>
          <p className="field-hint">{episodeRuleExplanation}</p>
          <p className="field-hint">This review expires at {local(preview.expiresAt)}.</p>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={acknowledged}
              disabled={busy !== null}
              onChange={(e) => setAcknowledged(e.target.checked)}
            />
            I reviewed which episodes and channels this rule records.
          </label>
          {unknown ? (
            <div role="alert">
              <p>
                Lantern did not confirm whether the rule was saved. Confirming this same review
                again is safe; it is applied at most once and shows the rule as stored now. Or
                reload your rules.
              </p>
              <button
                type="button"
                className="button secondary compact"
                disabled={busy !== null}
                onClick={() => void reloadAfterUnknown()}
              >
                {busy === 'reload' ? 'Reloading…' : 'Reload rules'}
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
                type="button"
                className="button primary compact"
                disabled={busy === 'confirm'}
                onClick={keep}
                ref={keepRef}
              >
                Keep editing
              </button>
            )}
            <button
              type="button"
              className="button secondary compact"
              disabled={!acknowledged || busy !== null}
              onClick={() => void confirm(preview)}
            >
              {busy === 'confirm'
                ? 'Confirming…'
                : unknown
                  ? 'Confirm this review again'
                  : 'Confirm rule'}
            </button>
          </div>
        </>
      ) : choices.isPending ? (
        <Loading message="Loading channels and episodes…" />
      ) : choices.error ? (
        <ErrorState error={choices.error} retry={() => choices.refetch()} />
      ) : (
        <form className="access-form" onSubmit={review}>
          {choices.data.reason ? <p className="field-hint">{choices.data.reason}</p> : null}
          <fieldset>
            <legend>
              Channels ({channels.length} of up to {LIMITS.channelsPerRule})
            </legend>
            {choices.data.channels.map((c) => (
              <label key={c.id} className="checkbox-label">
                <input
                  type="checkbox"
                  checked={channels.includes(c.id)}
                  disabled={!channels.includes(c.id) && channels.length >= LIMITS.channelsPerRule}
                  onChange={() => setChannels((list) => toggle(list, c.id, (a, b) => a === b))}
                />
                {c.number}. {c.name}
              </label>
            ))}
            {rule?.channels
              .filter((c) => !choices.data.channels.some((x) => x.id === c.id))
              .map((c) => (
                <p key={c.id} className="field-hint">
                  {c.name} is no longer available; remove it to continue.{' '}
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => setChannels((list) => list.filter((x) => x !== c.id))}
                  >
                    Remove {c.name}
                  </button>
                </p>
              ))}
          </fieldset>
          <fieldset>
            <legend>Episodes</legend>
            <label className="checkbox-label">
              <input
                type="radio"
                name="episode-scope"
                checked={scope === 'all'}
                onChange={() => setScope('all')}
              />
              All episodes of this series, including episodes added later
            </label>
            <label className="checkbox-label">
              <input
                type="radio"
                name="episode-scope"
                checked={scope === 'episodes'}
                onChange={() => setScope('episodes')}
              />
              Only the episodes I choose
            </label>
            {scope === 'episodes' ? (
              <>
                <p className="field-hint">
                  {plural(episodes.length, 'episode')} chosen (up to {LIMITS.episodesPerRule}).
                  Episodes added to the catalogue later are not included.
                </p>
                {choices.data.seasons.length ? (
                  <label>
                    Season
                    <select
                      value={choices.data.season ?? ''}
                      onChange={(e) => setSeason(Number(e.target.value))}
                    >
                      {choices.data.seasons.map((s) => (
                        <option key={s.number} value={s.number}>
                          Season {s.number} ({s.episodes})
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <p className="field-hint">This series has no episodes in the catalogue yet.</p>
                )}
                {choices.data.episodes.map((ep) => (
                  <label key={ep.episodeId} className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={episodes.some((e) => e.episodeId === ep.episodeId)}
                      disabled={
                        !episodes.some((e) => e.episodeId === ep.episodeId) &&
                        episodes.length >= LIMITS.episodesPerRule
                      }
                      onChange={() =>
                        setEpisodes((list) =>
                          toggle(list, ep, (a, b) => a.episodeId === b.episodeId),
                        )
                      }
                    />
                    {nativeEpisodeText(ep)}
                  </label>
                ))}
              </>
            ) : null}
          </fieldset>
          <fieldset>
            <legend>Airings to record</legend>
            {dvrRuleAiringPolicies.map((value) => (
              <label key={value} className="checkbox-label">
                <input
                  type="radio"
                  name="episode-airings"
                  checked={policy === value}
                  onChange={() => setPolicy(value)}
                />
                {airingPolicyLabel[value]}
              </label>
            ))}
            <p className="field-hint">{airingPolicyExplanation[policy]}</p>
          </fieldset>
          <div className="inline-fields">
            <label>
              Minutes before
              <input
                type="number"
                min={0}
                max={dvrRuleLimits.paddingBeforeSeconds / 60}
                required
                value={before}
                onChange={(e) => setBefore(Number(e.target.value))}
              />
            </label>
            <label>
              Minutes after
              <input
                type="number"
                min={0}
                max={dvrRuleLimits.paddingAfterSeconds / 60}
                required
                value={after}
                onChange={(e) => setAfter(Number(e.target.value))}
              />
            </label>
            <label>
              Rule priority (0–100)
              <input
                type="number"
                min={dvrRuleLimits.priorityMin}
                max={dvrRuleLimits.priorityMax}
                required
                value={priority}
                onChange={(e) => setPriority(Number(e.target.value))}
              />
            </label>
          </div>
          <p className="field-hint">
            {choices.data.linkedEpisodes
              ? `${plural(choices.data.linkedEpisodes, 'episode')} of this series currently ${choices.data.linkedEpisodes === 1 ? 'has' : 'have'} a reviewed guide link.`
              : 'No episode of this series has a reviewed guide link yet; a rule will schedule nothing until an administrator reviews links.'}
          </p>
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
          <button className="button primary full" disabled={!ready || busy !== null}>
            {busy === 'review' ? 'Preparing review…' : 'Review rule'}
          </button>
        </form>
      )}
    </Modal>
  )
}
