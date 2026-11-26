import { useState } from 'react'
import { ApiError, useApp } from '../lib/client'
import type { SeriesSpan } from '../lib/jellyfin-migration'
import {
  TITLE_CONSOLIDATION_PATH as PATH,
  type ConsolidationPlan,
  type ConsolidationReceipt,
} from '../lib/title-consolidation'

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const unknownOutcome = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const named = (span: { titleName: string; year: number }) =>
  `${span.titleName}${span.year ? ` (${span.year})` : ''}`

function coordinate(e: SeriesSpan['episodes'][number]) {
  const native = `S${e.nativeSeason} E${e.nativeEpisode}`
  const same = e.sourceSeason === e.nativeSeason && e.sourceEpisode === e.nativeEpisode
  return same
    ? native
    : `${native} (Jellyfin: S${e.sourceSeason ?? '?'} E${e.sourceEpisode ?? '?'})`
}

export function SeriesConsolidation({
  sourceName,
  spans,
}: {
  sourceName: string
  spans: SeriesSpan[]
}) {
  const app = useApp()
  const [survivor, setSurvivor] = useState<string | null>(null)
  const [plan, setPlan] = useState<ConsolidationPlan | null>(null)
  const [accepted, setAccepted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [unknown, setUnknown] = useState(false)
  const [receipt, setReceipt] = useState<ConsolidationReceipt | null>(null)
  const others = spans.filter((span) => span.titleId !== survivor).map((span) => span.titleId)

  const review = async () => {
    if (!survivor) return
    setBusy(true)
    setError('')
    setAccepted(false)
    try {
      setPlan(
        await app.request<ConsolidationPlan>(`${PATH}/preview`, {
          method: 'POST',
          body: JSON.stringify({ survivorId: survivor, absorbedIds: others }),
        }),
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Lantern could not review these series.')
    } finally {
      setBusy(false)
    }
  }

  const confirm = async () => {
    if (!plan) return
    setBusy(true)
    setError('')
    try {
      setReceipt(
        await app.request<ConsolidationReceipt>(PATH, {
          method: 'POST',
          body: JSON.stringify({
            survivorId: plan.survivor.id,
            absorbedIds: plan.absorbed.map((title) => title.id),
            digest: plan.digest,
            acknowledge: accepted,
          }),
        }),
      )
      setUnknown(false)
    } catch (e) {
      setUnknown(unknownOutcome(e))
      setError(
        unknownOutcome(e)
          ? 'Lantern did not answer. Confirm again: a consolidation is applied at most once.'
          : e instanceof Error
            ? e.message
            : 'Lantern could not consolidate these series.',
      )
    } finally {
      setBusy(false)
    }
  }

  if (receipt)
    return (
      <div className="title-consolidation" role="status">
        <p>
          Consolidated into{' '}
          {plan ? named({ titleName: plan.survivor.name, year: plan.survivor.year }) : 'one series'}
          : {plural(receipt.episodes, 'episode')} and {plural(receipt.files, 'media file')} now
          belong to it{receipt.alreadyApplied ? ' (this was already applied earlier)' : ''}.
        </p>
        <p className="field-hint">
          This review is now out of date. Cancel it and start a new migration to bring {sourceName}{' '}
          across as one series.
        </p>
      </div>
    )

  return (
    <div className="title-consolidation">
      <p className="field-hint">
        Jellyfin keeps these episodes in one series. Lantern catalogued the same files as{' '}
        {plural(spans.length, 'series', 'series')}. Each line is a file both of them already know.
      </p>
      <fieldset disabled={busy}>
        <legend>Which Lantern series should remain?</legend>
        {spans.map((span) => (
          <label key={span.titleId} className="title-consolidation-choice">
            <input
              type="radio"
              name={`survivor-${spans.map((s) => s.titleId).join('-')}`}
              checked={survivor === span.titleId}
              onChange={() => {
                setSurvivor(span.titleId)
                setPlan(null)
              }}
            />{' '}
            <span>
              <strong>{named(span)}</strong> · {plural(span.episodes.length, 'episode')}
              <span className="field-hint"> · {span.episodes.map(coordinate).join(', ')}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <button
        type="button"
        className="button secondary compact"
        disabled={!survivor || busy}
        onClick={() => void review()}
      >
        Review consolidation
      </button>
      {plan ? (
        <div className="title-consolidation-plan">
          <h4>Keep {named({ titleName: plan.survivor.name, year: plan.survivor.year })}</h4>
          <p>
            {plural(plan.episodes.length, 'episode')} from{' '}
            {plan.absorbed
              .map((title) => named({ titleName: title.name, year: title.year }))
              .join(', ')}{' '}
            join it, keeping their numbers and ids. The files stay where they are on disk: nothing
            is moved, renamed or copied.
          </p>
          <ul>
            {plan.moves.map((move) => (
              <li key={move.label}>
                {move.rows} {move.label} will belong to it
              </li>
            ))}
            {plan.merged.map((move) => (
              <li key={`merged-${move.label}`}>
                {move.rows} {move.label} already exist there and are kept once
              </li>
            ))}
          </ul>
          {plan.conflicts.length ? (
            <ul className="title-consolidation-conflicts">
              {plan.conflicts.map((conflict) => (
                <li key={`${conflict.code}-${conflict.titleId ?? ''}-${conflict.message}`}>
                  {conflict.message}
                </li>
              ))}
            </ul>
          ) : null}
          {plan.warnings.map((warning) => (
            <p key={`${warning.code}-${warning.titleId}`} className="field-hint">
              {warning.message}
            </p>
          ))}
          {plan.canConfirm ? (
            <>
              <p className="field-hint">
                Lantern cannot split them again by itself. It records which series every moved row
                came from. Older Lantern versions show the series that no longer remain as empty
                entries.
              </p>
              {plan.warnings.length ? (
                <label className="toggle-row">
                  <input
                    type="checkbox"
                    checked={accepted}
                    onChange={(e) => setAccepted(e.target.checked)}
                  />{' '}
                  I accept these classification changes
                </label>
              ) : null}
              <button
                type="button"
                className="button compact"
                disabled={busy || (plan.warnings.length > 0 && !accepted)}
                onClick={() => void confirm()}
              >
                {unknown
                  ? 'Confirm this consolidation again'
                  : `Consolidate into ${plan.survivor.name}`}
              </button>
            </>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p className="field-hint" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  )
}
