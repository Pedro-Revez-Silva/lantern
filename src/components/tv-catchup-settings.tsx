import { useRef, useState } from 'react'
import { ApiError, useApp, useData } from '../lib/client'
import type { TvCatchupChannelStatus, TvCatchupManagement, TvCatchupReview } from '../lib/types'
import { Modal } from './ui'

/**
 * Native-administrator catch-up review (docs/provider-catchup.md). Reading
 * this panel never contacts a provider. An older server without the route
 * shows nothing.
 */
export function CatchupSettings() {
  const status = useData<TvCatchupManagement>('tv-catchup-manage', 'manage/tv-catchup')
  const [review, setReview] = useState<TvCatchupChannelStatus | null>(null)
  if (status.error instanceof ApiError && status.error.status === 404) return null
  if (status.isPending) return null
  if (status.error)
    return (
      <section className="settings-section">
        <h2>Catch-up</h2>
        <p className="form-error" role="alert">
          {status.error.message}
        </p>
      </section>
    )
  const data = status.data
  return (
    <section className="settings-section" aria-labelledby="catchup-settings-heading">
      <h2 id="catchup-settings-heading">Catch-up</h2>
      <p className="field-hint">
        Past programmes play only for channels you review here. The playlist’s catch-up declarations
        are candidates; Lantern never guesses an archive address.
        {data.setting.state === 'off' &&
          ' Catch-up is off on this server (set LANTERN_IPTV_CATCHUP=reviewed to allow reviews).'}
        {data.setting.state === 'invalid' && ` ${data.setting.error}`}
        {!data.loaded && ' Refresh the IPTV source to review channels.'}
      </p>
      <div className="settings-card">
        {!data.channels.length && (
          <div className="setting-row">
            <p>No channel in the current playlist declares catch-up.</p>
          </div>
        )}
        {data.channels.map((c) => (
          <CatchupRow
            key={c.channelId}
            channel={c}
            canReview={data.setting.state === 'reviewed' && data.loaded}
            onReview={() => setReview(c)}
            onChanged={() => status.refetch()}
          />
        ))}
      </div>
      {data.total > data.channels.length && (
        <p className="field-hint">
          Showing {data.channels.length} of {data.total} channels with catch-up declarations.
        </p>
      )}
      <p className="field-hint">
        {data.activeLeases === 1
          ? '1 catch-up session is'
          : `${data.activeLeases} catch-up sessions are`}{' '}
        open now.
      </p>
      {review && (
        <ReviewDialog
          key={`${review.channelId}:${review.revision}`}
          channel={review}
          onClose={() => setReview(null)}
          onDone={async () => {
            setReview(null)
            await status.refetch()
          }}
        />
      )}
    </section>
  )
}
function stateLabel(c: TvCatchupChannelStatus) {
  if (c.decision && c.decision.state !== 'disabled') {
    const when = new Date(c.decision.confirmedAt).toLocaleString()
    if (c.decision.state === 'active')
      return `On · ${c.decision.windowHours} h window · confirmed by ${c.decision.confirmedBy}, ${when}`
    if (c.decision.state === 'stale')
      return 'Needs review: the playlist, channel address or guide changed since it was confirmed.'
    return c.decision.reason === 'actor'
      ? 'Paused: the administrator who confirmed it no longer has unrestricted administrator access.'
      : 'Paused. Review it again to turn it back on.'
  }
  if (c.decision?.reason === 'restored')
    return 'Off after a restore. Review it again to turn it on.'
  return 'Off'
}
function CatchupRow({
  channel,
  canReview,
  onReview,
  onChanged,
}: {
  channel: TvCatchupChannelStatus
  canReview: boolean
  onReview: () => void
  onChanged: () => unknown
}) {
  const app = useApp(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const d = channel.declaration
  const disable = async () => {
    if (!channel.decision) return
    setBusy(true)
    setError('')
    try {
      await app.request(`manage/tv-catchup/decisions/${channel.decision.id}/disable`, {
        method: 'POST',
        body: '{}',
      })
      await onChanged()
    } catch (e) {
      setError(
        e instanceof ApiError
          ? e.message
          : 'Lantern could not confirm whether catch-up was turned off. Check the status before trying again.',
      )
    } finally {
      setBusy(false)
    }
  }
  const active = channel.decision && channel.decision.state !== 'disabled'
  return (
    <div className="setting-row">
      <div>
        <h3>
          {channel.name} · channel {channel.number}
        </h3>
        <p>
          {d.state === 'candidate'
            ? `${d.mode === 'append' ? 'Appends to the channel address' : 'Full archive template'} · declares ${d.declaredDays} day${d.declaredDays === 1 ? '' : 's'} · ${d.substitutions.join(' ')}${d.originAllowed ? '' : ' · archive host not allowed'}`
            : d.state === 'unsupported'
              ? d.reason
              : 'No catch-up declaration in the current playlist.'}
        </p>
        <p className="field-hint">
          {stateLabel(channel)}
          {!channel.guideMatched && ' · Match this channel to the guide first.'}
        </p>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
      </div>
      <div className="button-row">
        {active && (
          <button className="button secondary compact" disabled={busy} onClick={disable}>
            Turn off
          </button>
        )}
        {d.state === 'candidate' && (
          <button
            className="button secondary compact"
            disabled={
              busy || !canReview || !channel.revision || !channel.guideMatched || !d.originAllowed
            }
            onClick={onReview}
          >
            {active ? 'Review again' : 'Review catch-up'}
          </button>
        )}
      </div>
    </div>
  )
}
const windowChoices = (days: number) =>
  [1, 2, 3, 6, 12, 24, 48, 72, 168, 336, 720].filter((h) => h <= days * 24)

function ReviewDialog({
  channel,
  onClose,
  onDone,
}: {
  channel: TvCatchupChannelStatus
  onClose: () => void
  onDone: () => Promise<void>
}) {
  const app = useApp(),
    cancel = useRef<HTMLButtonElement>(null),
    days = channel.declaration.state === 'candidate' ? channel.declaration.declaredDays : 1,
    [hours, setHours] = useState(Math.min(24, days * 24)),
    [review, setReview] = useState<TvCatchupReview | null>(null),
    [busy, setBusy] = useState(false),
    [unknown, setUnknown] = useState(false),
    [error, setError] = useState('')
  const open = async () => {
    setBusy(true)
    setError('')
    try {
      setReview(
        await app.request<TvCatchupReview>('manage/tv-catchup/reviews', {
          method: 'POST',
          body: JSON.stringify({
            channelId: channel.channelId,
            revision: channel.revision,
            windowHours: hours,
          }),
        }),
      )
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  /** Replay-safe: retrying the same review returns its own receipt. */
  const confirm = async () => {
    if (!review) return
    setBusy(true)
    setError('')
    setUnknown(false)
    try {
      const done = await app.request<TvCatchupReview>(
        `manage/tv-catchup/reviews/${review.id}/confirm`,
        {
          method: 'POST',
          body: '{}',
        },
      )
      if (done.state === 'confirmed') await onDone()
      else setReview(done)
    } catch (e) {
      if (e instanceof ApiError) setError(e.message)
      else {
        setUnknown(true)
        setError(
          'Lantern could not confirm whether catch-up was turned on. Check the status, or retry this exact confirmation.',
        )
      }
    } finally {
      setBusy(false)
    }
  }
  const check = async () => {
    if (!review) return
    setBusy(true)
    try {
      const latest = await app.request<TvCatchupReview>(`manage/tv-catchup/reviews/${review.id}`)
      if (latest.state === 'confirmed') return await onDone()
      setReview(latest)
      setUnknown(false)
      setError(
        latest.state === 'pending'
          ? 'Catch-up is not on yet. You can confirm this review again.'
          : `This review is ${latest.state}. Close it and review the channel again.`,
      )
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const leave = async () => {
    if (busy) return
    if (review?.state === 'pending' && !unknown)
      await app
        .request(`manage/tv-catchup/reviews/${review.id}/cancel`, { method: 'POST', body: '{}' })
        .catch(() => {})
    onClose()
  }
  return (
    <Modal
      title={`Catch-up for ${channel.name}`}
      onClose={() => void leave()}
      initialFocusRef={cancel}
    >
      <div className="access-form">
        {!review ? (
          <>
            <p className="modal-description">
              Choose how far back viewers may play finished guide airings. Nothing is turned on
              until you confirm the next step.
            </p>
            <label>
              Catch-up window
              <select
                value={hours}
                onChange={(e) => setHours(Number(e.target.value))}
                disabled={busy}
              >
                {windowChoices(days).map((h) => (
                  <option key={h} value={h}>
                    {h < 24
                      ? `${h} hour${h === 1 ? '' : 's'}`
                      : `${h / 24} day${h === 24 ? '' : 's'}`}
                  </option>
                ))}
              </select>
            </label>
          </>
        ) : (
          <>
            <ul className="modal-description">
              {review.facts.map((fact) => (
                <li key={fact}>{fact}</li>
              ))}
            </ul>
            <p className="field-hint">
              This review expires at {new Date(review.expiresAt).toLocaleTimeString()}.
            </p>
          </>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="button-row">
          <button
            ref={cancel}
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={() => void leave()}
          >
            Cancel
          </button>
          {!review ? (
            <button type="button" className="button primary" disabled={busy} onClick={open}>
              {busy ? 'Checking…' : 'Review'}
            </button>
          ) : (
            <>
              {unknown && (
                <button type="button" className="button secondary" disabled={busy} onClick={check}>
                  Check status
                </button>
              )}
              <button
                type="button"
                className="button primary"
                disabled={busy || review.state !== 'pending'}
                onClick={confirm}
              >
                {busy ? 'Confirming…' : unknown ? 'Retry confirmation' : 'Turn on catch-up'}
              </button>
            </>
          )}
        </div>
      </div>
    </Modal>
  )
}
