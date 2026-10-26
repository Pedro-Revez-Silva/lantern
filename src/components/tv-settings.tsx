import { useEffect, useState, type FormEvent } from 'react'
import { Link } from '@tanstack/react-router'
import { RefreshCw, Search } from 'lucide-react'
import { useApp, useData } from '../lib/client'
import type { TvManagement, TvGuide } from '../lib/types'
import { Shell } from './shell'
import { ErrorState, Loading, Modal } from './ui'

type Channel = TvManagement['channels'][number]
type Rating = TvManagement['ratings'][number]
function useSearch(value: string) {
  const [result, setResult] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setResult(value), 200)
    return () => clearTimeout(t)
  }, [value])
  return result
}
export function TvSettingsPage() {
  const app = useApp()
  return (
    <Shell>
      <TvSettingsContent key={app.profile?.id} />
    </Shell>
  )
}
function TvSettingsContent() {
  const app = useApp(),
    [q, setQ] = useState(''),
    [ratingq, setRatingq] = useState(''),
    [limit, setLimit] = useState(60),
    [busy, setBusy] = useState(false),
    [dialog, setDialog] = useState<
      | { kind: 'mapping'; channel: Channel; sourceRevision: string }
      | { kind: 'rating'; rating: Rating; sourceRevision: string }
      | null
    >(null)
  const query = useSearch(q),
    ratingQuery = useSearch(ratingq)
  const data = useData<TvManagement>(
    'tv-settings',
    `tv/manage?${new URLSearchParams({ q: query, ratingq: ratingQuery, limit: String(limit) })}`,
    { refetchInterval: 5000 },
  )
  if (data.isPending) return <Loading message="Getting the programme guide ready…" />
  if (data.error) return <ErrorState error={data.error} />
  const details = data.data
  const refresh = async () => {
    setBusy(true)
    try {
      const result = await app.request<TvGuide>('tv/refresh', { method: 'POST', body: '{}' })
      await app.refresh()
      app.notify(result.warning ?? 'TV channels and guide refreshed.')
    } catch (e) {
      app.notify((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const done = async () => {
    setDialog(null)
    await app.refresh()
    app.notify('Guide settings saved.')
  }
  return (
    <div className="page-content settings-page tv-guide-settings">
      <div className="page-heading">
        <span className="eyebrow">THE RIGHT STORY, AT THE RIGHT TIME</span>
        <h1>TV guide settings.</h1>
        <p>Match channels to their listings and review the provider’s age labels.</p>
      </div>
      <div className="section-heading">
        <Link to="/tv" className="text-button">
          Back to live TV
        </Link>
        <button
          className="button secondary compact"
          disabled={busy || !details.configured}
          onClick={refresh}
        >
          <RefreshCw size={16} className={busy ? 'spin' : ''} />
          Refresh source
        </button>
      </div>
      <section className="settings-section">
        <h2>Live TV tuners</h2>
        <p className="field-hint">
          {details.tuners.used} of {details.tuners.limit} channels in use · {details.tuners.viewers}{' '}
          viewers. Viewers of the same channel share a tuner. Stop a channel to release it;
          abandoned sessions expire after 45 seconds.
        </p>
        <div className="settings-card">
          {details.tuners.channels.map((c) => (
            <div className="setting-row" key={c.id}>
              <div>
                <h3>{c.name}</h3>
                <p>
                  {c.viewers} viewers ·{' '}
                  {c.mode === 'native' ? 'Lantern live stream' : 'Provider stream'} · {c.state}
                </p>
              </div>
            </div>
          ))}
        </div>
      </section>
      {!details.configured ? (
        <p className="tv-source-note">
          Connect an IPTV playlist in server setup to manage its guide.
        </p>
      ) : !details.guideConfigured ? (
        <p className="tv-source-note">
          A programme guide has not been configured. Channel classifications apply to channels
          without a guide.
        </p>
      ) : !details.guideCurrent ? (
        <p className="tv-source-note" role="status">
          The current guide could not be loaded. Refresh the source to load its channel listings.
          Previous guide data is retained separately.
        </p>
      ) : null}
      <section className="settings-section">
        <h2>Channel matching</h2>
        <label className="search-field">
          <Search size={18} />
          <input
            aria-label="Find channel to map"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Channel name or provider identifier"
          />
        </label>
        <div className="settings-card">
          {details.channels.map((c) => (
            <div className="setting-row" key={c.id}>
              <div>
                <h3>{c.name}</h3>
                <p>Playlist guide ID: {c.providerGuideId}</p>
                <p>
                  {c.mode === 'none'
                    ? 'Guide disabled'
                    : c.guideName
                      ? `${c.guideName} · ${c.programmes} programmes`
                      : 'No matching guide channel'}
                  {c.mode === 'manual' ? ' · Manual mapping' : ''}
                </p>
                <p>
                  {c.ageRating == null
                    ? 'Unclassified channel'
                    : `Channel age minimum: ${c.ageRating}+`}
                  {c.classificationStale ? ' · Review classification for this playlist' : ''}
                </p>
              </div>
              <button
                className="text-button"
                onClick={() =>
                  setDialog({ kind: 'mapping', channel: c, sourceRevision: details.sourceRevision })
                }
              >
                Match {c.name}
              </button>
            </div>
          ))}
        </div>
        <p className="field-hint">
          {details.channels.length} of {details.total} channels. Exact provider IDs are used by
          default. Manual choices are kept through refreshes for this guide source.
        </p>
        {details.channels.length < details.total && (
          <button className="button secondary compact" onClick={() => setLimit((v) => v + 60)}>
            More channels
          </button>
        )}
      </section>
      <section className="settings-section">
        <h2>Programme age labels</h2>
        <p className="field-hint">
          Explicit numeric age labels are recognised for supported age systems. Unmapped labels
          block restricted profiles. A channel’s age classification remains the minimum.
        </p>
        <label className="search-field">
          <Search size={18} />
          <input
            aria-label="Find programme rating"
            value={ratingq}
            onChange={(e) => setRatingq(e.target.value)}
            placeholder="Rating system or label"
          />
        </label>
        <div className="settings-card">
          {details.ratings.map((r) => (
            <div className="setting-row" key={JSON.stringify([r.system, r.value])}>
              <div>
                <h3>
                  {r.system || 'Unspecified system'} · {r.value || 'Missing rating label'}
                </h3>
                <p>
                  {r.programmes} programmes · {r.age == null ? 'Needs review' : `${r.age}+`}
                  {r.custom ? ' · Administrator mapping' : ''}
                </p>
              </div>
              <button
                className="text-button"
                disabled={!r.value}
                aria-label={`Review ${r.system || 'unspecified'} ${r.value || 'missing'} rating`}
                onClick={() =>
                  setDialog({ kind: 'rating', rating: r, sourceRevision: details.sourceRevision })
                }
              >
                Review rating
              </button>
            </div>
          ))}
        </div>
        <p className="field-hint">
          Showing {details.ratings.length} of {details.ratingTotal} matching labels. Search to find
          another system. Empty provider labels need correcting in the guide.
        </p>
      </section>
      <section className="settings-section">
        <h2>Recent guide changes</h2>
        <div className="settings-card">
          {details.events.map((e) => (
            <div className="setting-row" key={e.id}>
              <div>
                <h3>
                  {e.kind === 'guide-mapping'
                    ? 'Channel guide updated'
                    : 'Age label mapping updated'}
                </h3>
                <p>{String(e.detail.reason ?? '')}</p>
              </div>
              <time dateTime={new Date(e.at).toISOString()}>{new Date(e.at).toLocaleString()}</time>
            </div>
          ))}
        </div>
      </section>
      {dialog?.kind === 'mapping' && (
        <MappingDialog
          key={`${dialog.sourceRevision}:${dialog.channel.id}`}
          channel={dialog.channel}
          sourceRevision={dialog.sourceRevision}
          guideConfigured={details.guideConfigured}
          onClose={() => setDialog(null)}
          onDone={done}
        />
      )}
      {dialog?.kind === 'rating' && (
        <RatingDialog
          key={JSON.stringify([dialog.sourceRevision, dialog.rating.system, dialog.rating.value])}
          rating={dialog.rating}
          sourceRevision={dialog.sourceRevision}
          onClose={() => setDialog(null)}
          onDone={done}
        />
      )}
    </div>
  )
}
function MappingDialog({
  channel,
  sourceRevision,
  guideConfigured,
  onClose,
  onDone,
}: {
  channel: Channel
  sourceRevision: string
  guideConfigured: boolean
  onClose: () => void
  onDone: () => Promise<void>
}) {
  const app = useApp(),
    [q, setQ] = useState(''),
    [mode, setMode] = useState(channel.mode),
    [guideId, setGuideId] = useState(channel.guideName ? (channel.guideId ?? '') : ''),
    [reason, setReason] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const query = useSearch(q),
    data = useData<TvManagement>(
      'tv-guide-choices',
      `tv/manage?${new URLSearchParams({ guideq: query, limit: '1' })}`,
    )
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      await app.request('tv/manage/mapping', {
        method: 'POST',
        body: JSON.stringify({
          channelId: channel.id,
          mode,
          ...(mode === 'manual' ? { guideId } : {}),
          reason,
          sourceRevision,
        }),
      })
      await onDone()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const choices = data.data?.guides ?? []
  return (
    <Modal
      title={`Guide for ${channel.name}`}
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      <form className="access-form" onSubmit={submit}>
        <p className="modal-description">
          Playlist identifier: {channel.providerGuideId}. Choose the matching programme listings for
          this channel.
        </p>
        <label>
          Guide matching
          <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
            <option value="auto">Automatic · exact provider ID</option>
            <option value="manual" disabled={!guideConfigured}>
              Choose a guide channel
            </option>
            <option value="none">No guide for this channel</option>
          </select>
        </label>
        {mode === 'manual' && (
          <>
            <label>
              Search guide channels
              <input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Name or guide identifier"
              />
            </label>
            <label>
              Programme guide channel
              <select required value={guideId} onChange={(e) => setGuideId(e.target.value)}>
                <option value="">Choose a channel</option>
                {guideId && !choices.some((c) => c.id === guideId) && (
                  <option value={guideId}>{channel.guideName || guideId} · current choice</option>
                )}
                {choices.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} · {c.id} · {c.programmes} programmes
                  </option>
                ))}
              </select>
            </label>
            <p className="field-hint">
              Showing {choices.length} of {data.data?.guideTotal ?? 0} matches. Search to narrow the
              list.
            </p>
            {data.error && (
              <p className="form-error" role="alert">
                {data.error.message}
              </p>
            )}
          </>
        )}
        <label>
          Reason for this choice
          <textarea
            required
            minLength={4}
            maxLength={500}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="How did you verify these listings match?"
          />
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button className="button primary full" disabled={busy || data.isPending}>
          {busy ? 'Saving…' : 'Save guide mapping'}
        </button>
      </form>
    </Modal>
  )
}
function RatingDialog({
  rating,
  sourceRevision,
  onClose,
  onDone,
}: {
  rating: Rating
  sourceRevision: string
  onClose: () => void
  onDone: () => Promise<void>
}) {
  const app = useApp(),
    [age, setAge] = useState(rating.custom ? String(rating.age) : ''),
    [reason, setReason] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      await app.request('tv/manage/rating', {
        method: 'POST',
        body: JSON.stringify({
          system: rating.system,
          value: rating.value,
          age: age === '' ? null : Number(age),
          reason,
          sourceRevision,
        }),
      })
      await onDone()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title="Review a programme rating"
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      <form className="access-form" onSubmit={submit}>
        <p className="modal-description">
          {rating.system || 'Unspecified system'} · {rating.value}. This applies to matching labels
          from this programme-guide source.
        </p>
        <label>
          Minimum viewing age
          <select value={age} onChange={(e) => setAge(e.target.value)}>
            <option value="">Use the original interpretation</option>
            {Array.from({ length: 22 }, (_, i) => (
              <option key={i} value={i}>
                {i}+
              </option>
            ))}
          </select>
        </label>
        <p className="field-hint">
          Unknown labels remain blocked for restricted profiles until reviewed. The channel’s
          minimum still applies.
        </p>
        <label>
          Classification evidence
          <textarea
            required
            minLength={4}
            maxLength={500}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Explain the provider’s rating system."
          />
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button className="button primary full" disabled={busy}>
          {busy ? 'Saving…' : 'Save age mapping'}
        </button>
      </form>
    </Modal>
  )
}
