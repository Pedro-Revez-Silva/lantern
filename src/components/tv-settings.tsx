import { useEffect, useState, type FormEvent } from 'react'
import { Link } from '@tanstack/react-router'
import { RefreshCw, Search } from 'lucide-react'
import { useApp, useData } from '../lib/client'
import type { TvManagement, TvGuide } from '../lib/types'
import { Shell } from './shell'
import { ErrorState, Loading, Modal } from './ui'
import { EpisodeLinksPanel } from './dvr-episode-identity'
import { TunerPolicySection } from './dvr-tuner-policy'
import { CatchupSettings } from './tv-catchup-settings'

type Channel = TvManagement['channels'][number]
type Tuners = TvManagement['tuners']
const minutes = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')}`
function groupName(tuners: Tuners, group: string | null | undefined) {
  if (tuners.tunerGroups?.state !== 'configured') return ''
  const found = group && tuners.tunerGroups.groups.find((g) => g.id === group)
  return found ? `${found.name} · ` : 'Other providers · '
}
/**
 * Read-only provider tuner-group budgets from the server setting. Shows names,
 * ids and logical channel counts only; never origins, addresses or source keys.
 */
export function TunerGroupStatus({ tuners }: { tuners: Tuners }) {
  const status = tuners.tunerGroups
  if (!status || status.state === 'not-configured') return null
  if (status.state === 'invalid')
    return (
      <p className="form-error" role="alert">
        {status.error}
      </p>
    )
  return (
    <div className="settings-card" aria-label="Provider tuner groups">
      {status.groups.map((g) => (
        <div className="setting-row" key={g.id}>
          <div>
            <h3>{g.name}</h3>
            <p>
              Provider group {g.id} · {g.used} of {g.limit} channels in use
              {g.used > g.limit ? ' · over its budget until existing channels stop' : ''}
            </p>
          </div>
        </div>
      ))}
      <div className="setting-row">
        <div>
          <h3>Other providers</h3>
          <p>
            {status.fallbackUsed} channels in use · limited only by the {tuners.limit}-channel total
          </p>
        </div>
      </div>
      <p className="field-hint">
        Budgets count distinct channels, not network connections, and apply alongside the total.
        Groups are set in server configuration.
      </p>
    </div>
  )
}
/**
 * Read-only MPEG-TS programme selection status and the operator workflow.
 * Shows counts and safe errors only; selections are server configuration.
 */
export function ProgrammeSelectionStatus({ details }: { details: TvManagement }) {
  const status = details.programmeSelection
  if (!status) return null
  return (
    <div aria-label="MPEG-TS programme selection">
      {status.state === 'invalid' ? (
        <p className="form-error" role="alert">
          Programme selections are misconfigured, so live TV and recordings are paused until
          LANTERN_IPTV_PROGRAM_SELECTIONS is corrected. {status.error}
        </p>
      ) : status.state === 'configured' ? (
        <p className="field-hint">
          Programme selections: {status.selections} configured
          {status.staleChannels ? ` · ${status.staleChannels} stale` : ''}
          {status.unknownChannels
            ? ` · ${status.unknownChannels} for channels not in this playlist`
            : ''}
          .
        </p>
      ) : null}
      <p className="field-hint">
        A raw TV source carrying several programmes plays only after a programme is selected. Set
        LANTERN_IPTV_PROGRAM_SELECTIONS on the server to a JSON list of channelId, sourceRevision
        and programmeId (the MPEG programme number), using the channel ID and source revision shown
        below, then restart Lantern. A selection changes what the channel shows: review its age
        classification and guide match afterwards. A stale revision means the channel’s source
        changed; check the programme again before updating it.
      </p>
    </div>
  )
}
function programmeLine(c: Channel) {
  const source = c.programmeSource
  if (!source) return null
  const state =
    source.state === 'active'
      ? ` · Programme ${source.programme} selected`
      : source.state === 'stale'
        ? ` · Programme ${source.programme} selection is stale: review the source revision`
        : source.state === 'invalid'
          ? ' · Programme selection setting needs attention'
          : ''
  return (
    <p>
      Channel ID {c.id} · Source revision {source.revision ?? 'not loaded'}
      {state}
    </p>
  )
}
const megabytes = (bytes: number) => Math.round(bytes / 104857.6) / 10
/**
 * Read-only aggregate of in-flight provider read sharing in this server
 * process: counts and limits only, never channels, viewers or addresses.
 */
export function ProviderHlsStatus({ tuners }: { tuners: Tuners }) {
  const pool = tuners.providerHls
  if (!pool) return null
  return (
    <p className="field-hint" aria-label="Shared provider reads">
      Shared provider reads: {pool.inFlight} in progress · {pool.waiting + pool.readers} requests
      attached · {megabytes(pool.reservedBytes)} of {megabytes(pool.limits.bytes)} MB reserved ·{' '}
      {pool.shared} requests served from an overlapping read since the server started
      {pool.bypassed ? ` · ${pool.bypassed} sent directly while sharing was full` : ''}. Only
      identical playlist and segment requests made at the same time share one provider read; later
      requests always fetch fresh data. This does not limit provider connections.
    </p>
  )
}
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
          Raw TV processing:{' '}
          {details.tuners.videoMode === 'copy'
            ? 'Source quality (copy)'
            : details.tuners.videoMode === 'invalid'
              ? 'Configuration needs attention'
              : 'Adaptive'}
          .
          {details.tuners.videoMode === 'copy' &&
            ' Source quality has no smaller renditions; a lower quality cap may be unavailable.'}
        </p>
        {details.tuners.videoModeError && (
          <p className="form-error" role="alert">
            {details.tuners.videoModeError}
          </p>
        )}
        {details.tuners.timeshift && (
          <p className="field-hint" aria-label="Live pause and rewind">
            Live pause and rewind:{' '}
            {details.tuners.timeshift.maximumSeconds
              ? `up to ${details.tuners.timeshift.maximumSeconds / 60} minutes on raw TV channels, for profiles without content limits. Each newly tuned channel reserves this window in the live cache.`
              : details.tuners.timeshift.error
                ? 'off until its setting is corrected.'
                : 'off.'}
          </p>
        )}
        {details.tuners.timeshift?.error && (
          <p className="form-error" role="alert">
            {details.tuners.timeshift.error}
          </p>
        )}
        <p className="field-hint">
          {details.tuners.used} of {details.tuners.limit} channels in use · {details.tuners.viewers}{' '}
          viewers. Viewers of the same channel share a tuner. Stop a channel to release it;
          abandoned sessions expire after 45 seconds.
        </p>
        <TunerGroupStatus tuners={details.tuners} />
        <ProviderHlsStatus tuners={details.tuners} />
        <ProgrammeSelectionStatus details={details} />
        <div className="settings-card">
          {details.tuners.channels.map((c) => (
            <div className="setting-row" key={c.id}>
              <div>
                <h3>{c.name}</h3>
                <p>
                  {groupName(details.tuners, c.tunerGroup)}
                  {c.viewers} viewers ·{' '}
                  {c.mode === 'native'
                    ? c.videoMode === 'copy'
                      ? 'Source quality (copy)'
                      : 'Adaptive live stream'
                    : 'Provider stream'}{' '}
                  {c.programme != null && ` · Programme ${c.programme}`} · {c.state}
                  {c.timeshift?.state === 'recording' &&
                    ` · Pause buffer ${minutes(c.timeshift.retainedSeconds)} of ${minutes(c.timeshift.reservedSeconds)}, ${Math.round(c.timeshift.retainedBytes / 1048576)} MB`}
                  {c.timeshift?.state === 'capacity' && ' · No pause buffer: live cache full'}
                  {c.timeshift?.state === 'interrupted' && ' · Pause buffer interrupted'}
                </p>
              </div>
            </div>
          ))}
        </div>
      </section>
      {app.profile?.isManager &&
        app.profile.accountId !== 'demo-household' &&
        app.data?.accounts.find((a) => a.id === app.profile?.accountId)?.isAdmin && (
          <TunerPolicySection key={`tuner-policy:${app.profile.id}`} />
        )}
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
                {programmeLine(c)}
                <p>
                  {c.guideReviewRequired
                    ? 'Guide not matched for the selected programme · Review the match'
                    : c.mode === 'none'
                      ? 'Guide disabled'
                      : c.guideName
                        ? `${c.guideName} · ${c.programmes} programmes`
                        : 'No matching guide channel'}
                  {c.mode === 'manual' && !c.guideReviewRequired ? ' · Manual mapping' : ''}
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
      {app.profile?.isManager &&
        app.profile.accountId !== 'demo-household' &&
        app.data?.accounts.find((a) => a.id === app.profile?.accountId)?.isAdmin && (
          <EpisodeLinksPanel key={`episode-links:${app.profile.id}`} />
        )}
      {app.profile?.isManager &&
        app.profile.ageLimit == null &&
        app.profile.accountId !== 'demo-household' &&
        app.data?.accounts.find((a) => a.id === app.profile?.accountId)?.isAdmin && (
          <CatchupSettings key={`catchup:${app.profile.id}`} />
        )}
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
