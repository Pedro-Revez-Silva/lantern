import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ApiError, useApp, useData } from '../lib/client'
import { EDITION_NAMES, versionClock } from '../lib/media-versions'
import {
  UPGRADE_ATTEMPT_LABELS,
  UPGRADE_EDITIONS,
  UPGRADE_HEIGHTS,
  UPGRADE_LIMITS,
  UPGRADE_SOURCES,
  UPGRADE_STATE_LABELS,
  channelLabel,
  factsLabel,
  heightLabel,
  type UpgradeAttempt,
  type UpgradeEdition,
  type UpgradeHeight,
  type UpgradeIntent,
  type UpgradeItem,
  type UpgradeReceipt,
  type UpgradeReview,
  type UpgradeSource,
  type UpgradeStatus,
} from '../lib/acquisition-upgrades'
import type { Title } from '../lib/types'
import { ErrorState, Loading, Modal } from './ui'

const PATH = 'manage/acquisition-upgrades'
const local = (ms: number) => new Date(ms).toLocaleString()
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
/** No answer, or a server failure: the confirmation may or may not have been applied. */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const itemKey = (item: Pick<UpgradeItem, 'episodeId'>) => item.episodeId ?? 'film'
const itemLabel = (item: UpgradeItem) =>
  item.episodeId ? `S${item.season}E${item.number} · ${item.name}` : item.name
const SOURCE_NAMES: Record<UpgradeSource, string> = {
  remux: 'Remux',
  bluray: 'Blu-ray',
  web: 'Web',
  hdtv: 'HDTV',
  dvd: 'DVD',
}
const RANGES = { sdr: 'SDR only', hdr: 'HDR only', either: 'SDR or HDR' } as const

/** A default intent that changes nothing implicitly: the next height up, current range. */
function initialIntent(item: UpgradeItem): UpgradeIntent {
  const current = Number(/^(\d+)p$/.exec(item.current?.resolution ?? '')?.[1] ?? 0)
  const next = UPGRADE_HEIGHTS.find((h) => h > current) ?? 2160
  return {
    goal: 'quality',
    minHeight: next,
    maxHeight: null,
    dynamicRange: 'sdr',
    minAudioChannels: 2,
    sources: [],
    targetEdition: null,
    acceptProviderEdition: false,
  }
}
function intentSummary(intent: UpgradeIntent) {
  return [
    intent.goal === 'edition'
      ? `Switch to ${intent.targetEdition ? EDITION_NAMES[intent.targetEdition] : 'an edition'} (provider assertion)`
      : 'Better quality, same cut',
    `${heightLabel(intent.minHeight)}${intent.maxHeight ? `–${heightLabel(intent.maxHeight)}` : '+'}`,
    RANGES[intent.dynamicRange],
    `${channelLabel(intent.minAudioChannels)}+ audio`,
    intent.sources.length ? intent.sources.map((s) => SOURCE_NAMES[s]).join('/') : null,
  ]
    .filter(Boolean)
    .join(' · ')
}

/**
 * Native-administrator panel for reviewed automatic quality/edition upgrades
 * of this title's exact film or episodes. Keyed by profile and title so a
 * profile or page switch drops every pending step instead of replaying it.
 */
export function AcquisitionUpgrades({ title }: { title: Title }) {
  const app = useApp()
  return (
    <UpgradePanel
      key={`${app.profile?.id ?? ''}:${title.id}`}
      titleId={title.id}
      series={title.kind === 'series'}
    />
  )
}

function UpgradePanel({ titleId, series }: { titleId: string; series: boolean }) {
  const [cursors, setCursors] = useState<string[]>([])
  const cursor = cursors.at(-1) ?? null
  // Polling refreshes the status only; it never remounts or replays a step.
  const status = useData<UpgradeStatus>(
    'acquisition-upgrades',
    `${PATH}/titles/${encodeURIComponent(titleId)}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
    { refetchInterval: 15000 },
  )
  const data = status.data
  return (
    <section className="settings-section" aria-labelledby="acquisition-upgrade-heading">
      <div className="page-heading">
        <h2 id="acquisition-upgrade-heading">Automatic upgrades</h2>
        <p>
          Review a better-quality or edition upgrade for {series ? 'an exact episode' : 'this film'}
          . The current version is always kept; the upgrade becomes the default only after its
          actual bytes are checked.
        </p>
      </div>
      {status.isPending ? (
        <Loading message="Loading upgrade status…" />
      ) : !data ? (
        <ErrorState error={status.error!} retry={() => void status.refetch()} />
      ) : (
        // A failed refresh keeps the last status mounted, so a pending or
        // unknown confirmation is never silently dropped.
        <UpgradeControls
          status={data}
          stale={!!status.error}
          reload={async () => {
            const latest = await status.refetch()
            if (latest.error) throw latest.error
          }}
          page={{
            previous: cursors.length ? () => setCursors((c) => c.slice(0, -1)) : null,
            next: data.nextCursor ? () => setCursors((c) => [...c, data.nextCursor!]) : null,
          }}
        />
      )}
    </section>
  )
}

type Busy = 'review' | 'confirm' | 'reload' | 'action' | null
function UpgradeControls({
  status,
  stale,
  reload,
  page,
}: {
  status: UpgradeStatus
  stale: boolean
  reload: () => Promise<void>
  page: { previous: (() => void) | null; next: (() => void) | null }
}) {
  const app = useApp(),
    client = useQueryClient()
  const [editing, setEditing] = useState<string | null>(null)
  // Drafts survive failed or unreadable review replies.
  const [drafts, setDrafts] = useState<Record<string, UpgradeIntent>>({})
  const [review, setReview] = useState<UpgradeReview | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState<Busy>(null)
  const [unknown, setUnknown] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  // Late answers are discarded after unmount (profile/page switch) or after the
  // operator abandons the step that asked. Nothing is ever replayed on mount.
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
  const current = (token: number) => mounted.current && token === step.current
  const locked = busy !== null || unknown || !!review
  const item = status.items.find((i) => itemKey(i) === editing) ?? null
  const draft = item ? (drafts[itemKey(item)] ?? initialIntent(item)) : null
  const setDraft = (next: UpgradeIntent) =>
    item && setDrafts((all) => ({ ...all, [itemKey(item)]: next }))

  const prepare = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!item || !draft || inFlight.current) return
    inFlight.current = true
    const token = ++step.current
    setBusy('review')
    setError('')
    setNotice(null)
    try {
      const next = await app.request<UpgradeReview>(`${PATH}/reviews`, {
        method: 'POST',
        body: JSON.stringify({ titleId: status.titleId, episodeId: item.episodeId, intent: draft }),
      })
      if (!current(token)) return
      setAcknowledged(false)
      setUnknown(false)
      setReview(next)
    } catch (e) {
      if (!current(token)) return
      setError(
        uncertain(e)
          ? 'Lantern could not prepare the review. Nothing was changed; your choices are kept, try again.'
          : (e as Error).message,
      )
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(null)
    }
  }
  /** Sends exactly this review. Repeating it is safe: the server applies it at most once. */
  const confirm = async (pending: UpgradeReview) => {
    if (inFlight.current) return
    inFlight.current = true
    const token = step.current
    setBusy('confirm')
    setError('')
    try {
      const receipt = await app.request<UpgradeReceipt>(`${PATH}/reviews/${pending.id}/confirm`, {
        method: 'POST',
        body: JSON.stringify({ digest: pending.digest, acknowledge: true }),
      })
      if (!current(token)) return
      step.current++
      setReview(null)
      setAcknowledged(false)
      setUnknown(false)
      setEditing(null)
      setNotice(
        receipt.replayed
          ? 'This review had already been confirmed; nothing changed now.'
          : `Upgrade policy confirmed (${UPGRADE_STATE_LABELS[receipt.policy.state].toLowerCase()}).${status.automation ? '' : ' It waits until acquisition automation is turned on.'}`,
      )
      await client.invalidateQueries({ queryKey: ['acquisition-upgrades'] })
    } catch (e) {
      if (!current(token)) return
      if (uncertain(e)) setUnknown(true)
      else {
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
  const keep = (pending: UpgradeReview) => {
    // Safe first: forget the review locally at once; the server copy is
    // removed best-effort and would expire unconfirmed anyway.
    step.current++
    setReview(null)
    setAcknowledged(false)
    void app
      .request(`${PATH}/reviews/${pending.id}/cancel`, { method: 'POST', body: '{}' })
      .catch(() => {})
  }
  const reloadAfterUnknown = async () => {
    if (inFlight.current) return
    inFlight.current = true
    const token = step.current
    setBusy('reload')
    try {
      await reload()
      if (!current(token)) return
      step.current++
      setUnknown(false)
      setReview(null)
      setAcknowledged(false)
      setNotice(
        'Reloaded. Each item below shows its upgrade policy as stored now; check whether your confirmation was applied before reviewing again.',
      )
    } catch {
      if (!current(token)) return
      setError('Lantern could not reload the status. The outcome is still unknown; try again.')
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(null)
    }
  }
  const act = async (path: string, body: unknown, done: string) => {
    if (inFlight.current) return
    inFlight.current = true
    const token = ++step.current
    setBusy('action')
    setError('')
    setNotice(null)
    try {
      await app.request(path, { method: 'POST', body: JSON.stringify(body) })
      if (!current(token)) return
      setNotice(done)
    } catch (e) {
      if (!current(token)) return
      setError(
        uncertain(e)
          ? 'Lantern could not confirm this action. Reload to check.'
          : (e as Error).message,
      )
    } finally {
      inFlight.current = false
      if (mounted.current) {
        setBusy(null)
        await reload().catch(() => {})
      }
    }
  }

  return (
    <>
      {!status.automation ? (
        <p className="field-hint">
          Acquisition automation is off, so no upgrade work runs. Confirming a policy does not turn
          it on.
        </p>
      ) : null}
      {!status.configured || !status.downloader.ready ? (
        <p className="field-hint">
          Complete the acquisition and {status.downloader.label} configuration before upgrades can
          run.
        </p>
      ) : null}
      {stale ? (
        <p className="form-error" role="alert">
          The latest status could not be loaded; showing the last known status.
        </p>
      ) : null}
      {notice ? <p role="status">{notice}</p> : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {status.items.length === 0 ? (
        <p className="field-hint">No episode of this series has catalogued media yet.</p>
      ) : null}
      {status.items.map((i) => (
        <ItemRow
          key={itemKey(i)}
          item={i}
          open={editing === itemKey(i)}
          disabled={locked}
          onPlan={() => {
            step.current++
            setError('')
            setNotice(null)
            setEditing(editing === itemKey(i) ? null : itemKey(i))
          }}
          onPause={(id, revision) =>
            void act(
              `${PATH}/policies/${id}/pause`,
              { expectedRevision: revision },
              'Upgrade paused. Review it again to resume.',
            )
          }
          onDisable={(id, revision) =>
            void act(
              `${PATH}/policies/${id}/disable`,
              { expectedRevision: revision },
              'Upgrade turned off. Downloads already made are kept.',
            )
          }
          onReconcile={(attempt) =>
            void act(
              `${PATH}/attempts/${attempt.id}/reconcile`,
              {},
              'Checked the download at its own downloader by its full hash. Nothing was resubmitted.',
            )
          }
        />
      ))}
      {page.previous || page.next ? (
        <div className="inbox-actions">
          <button
            type="button"
            className="button secondary compact"
            disabled={!page.previous || locked}
            onClick={() => page.previous?.()}
          >
            Previous episodes
          </button>
          <button
            type="button"
            className="button secondary compact"
            disabled={!page.next || locked}
            onClick={() => page.next?.()}
          >
            More episodes
          </button>
        </div>
      ) : null}
      {item && draft ? (
        <DraftForm
          item={item}
          draft={draft}
          disabled={busy !== null || unknown || !!review}
          preparing={busy === 'review'}
          onChange={setDraft}
          onSubmit={prepare}
          onClose={() => {
            step.current++
            setEditing(null)
          }}
        />
      ) : null}
      {review ? (
        <UpgradeReviewDialog
          review={review}
          acknowledged={acknowledged}
          busy={busy !== null}
          confirming={busy === 'confirm'}
          reloading={busy === 'reload'}
          unknown={unknown}
          onAcknowledge={setAcknowledged}
          onConfirm={() => void confirm(review)}
          onReload={() => void reloadAfterUnknown()}
          onKeep={() => keep(review)}
        />
      ) : null}
    </>
  )
}

function AttemptLine({ attempt }: { attempt: UpgradeAttempt }) {
  return (
    <p className="field-hint">
      <strong>{UPGRADE_ATTEMPT_LABELS[attempt.state]}</strong>
      {attempt.release ? ` · ${attempt.release}` : ''}
      {attempt.providerEdition
        ? ` · provider-declared ${EDITION_NAMES[attempt.providerEdition]}`
        : ''}
      {attempt.job
        ? ` · ${attempt.job.downloader}: ${attempt.job.state} ${attempt.job.progress}%`
        : ''}
      {attempt.message ? ` · ${attempt.message}` : ''}
      {attempt.incoming ? ` · Checked bytes: ${factsLabel(attempt.incoming)}` : ''}
    </p>
  )
}

function ItemRow({
  item,
  open,
  disabled,
  onPlan,
  onPause,
  onDisable,
  onReconcile,
}: {
  item: UpgradeItem
  open: boolean
  disabled: boolean
  onPlan: () => void
  onPause: (id: string, revision: number) => void
  onDisable: (id: string, revision: number) => void
  onReconcile: (attempt: UpgradeAttempt) => void
}) {
  const c = item.current,
    policy = item.policy,
    attempt = item.attempt,
    latest = item.promotions[0]
  const canPlan = !item.blocked && (!policy || policy.state !== 'active')
  return (
    <div className="setting-row" data-upgrade-item={itemKey(item)}>
      <div>
        <h3>{itemLabel(item)}</h3>
        {c ? (
          <p>
            Now: {c.displayName}
            {c.resolution ? ` · ${c.resolution}` : ''}
            {c.duration > 0 ? ` · ${versionClock(c.duration)}` : ''} · {c.container}
            {c.sourceKind === 'segment' ? ' · reviewed episode range' : ''}
            {' · '}
            {c.edition ? `Reviewed as ${EDITION_NAMES[c.edition]}` : 'Edition not reviewed'}
            {c.fromUpgrade ? ' · from a reviewed upgrade' : ''}
            {item.versions > 1 ? ` · ${plural(item.versions, 'version')}` : ''}
          </p>
        ) : null}
        {item.blocked ? <p className="field-hint">{item.blocked}</p> : null}
        {policy ? (
          <p className="field-hint">
            Upgrade policy: <strong>{UPGRADE_STATE_LABELS[policy.state]}</strong> (revision{' '}
            {policy.revision}) · {intentSummary(policy.intent)}
            {policy.message ? ` · ${policy.message}` : ''}
          </p>
        ) : null}
        {attempt ? <AttemptLine attempt={attempt} /> : null}
        {latest ? (
          <p className="field-hint" role="note">
            Upgraded {local(latest.at)}: {latest.to.displayName}
            {latest.to.resolution ? ` (${latest.to.resolution})` : ''} is the default for new
            starts;{' '}
            {latest.from ? `${latest.from.displayName} is kept` : 'the former source is kept'}.
            {latest.continuingProfiles
              ? ` ${plural(latest.continuingProfiles, 'profile')} part-way through the former version keep resuming it.`
              : ''}
            {latest.providerEdition
              ? ` Edition: provider-declared ${EDITION_NAMES[latest.providerEdition]}, not a reviewed label.`
              : ''}
          </p>
        ) : null}
      </div>
      <div className="inbox-actions">
        {canPlan ? (
          <button
            type="button"
            className="button secondary compact"
            disabled={disabled}
            onClick={onPlan}
          >
            {open ? 'Close' : policy ? 'Review again' : 'Plan upgrade'}
          </button>
        ) : null}
        {policy?.state === 'active' ? (
          <button
            type="button"
            className="button secondary compact"
            disabled={disabled}
            onClick={() => onPause(policy.id, policy.revision)}
          >
            Pause
          </button>
        ) : null}
        {policy && (policy.state === 'active' || policy.state === 'paused') ? (
          <button
            type="button"
            className="button secondary compact"
            disabled={disabled}
            onClick={() => onDisable(policy.id, policy.revision)}
          >
            Turn off
          </button>
        ) : null}
        {attempt?.job && ['unknown', 'submitting'].includes(attempt.job.state) ? (
          <button
            type="button"
            className="button secondary compact"
            disabled={disabled}
            onClick={() => onReconcile(attempt)}
          >
            Check download
          </button>
        ) : null}
      </div>
    </div>
  )
}

function DraftForm({
  item,
  draft,
  disabled,
  preparing,
  onChange,
  onSubmit,
  onClose,
}: {
  item: UpgradeItem
  draft: UpgradeIntent
  disabled: boolean
  preparing: boolean
  onChange: (next: UpgradeIntent) => void
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
  onClose: () => void
}) {
  const set = (patch: Partial<UpgradeIntent>) => onChange({ ...draft, ...patch })
  const toggle = (source: UpgradeSource, on: boolean) =>
    set({
      sources: on
        ? [...new Set([...draft.sources, source])].slice(0, UPGRADE_LIMITS.sources)
        : draft.sources.filter((s) => s !== source),
    })
  return (
    <form
      className="file-binding-step"
      onSubmit={onSubmit}
      aria-label={`Plan an upgrade for ${itemLabel(item)}`}
    >
      <fieldset disabled={disabled}>
        <legend>Upgrade for {itemLabel(item)}</legend>
        <label>
          Goal
          <select
            value={draft.goal}
            onChange={(e) =>
              set(
                e.target.value === 'edition'
                  ? {
                      goal: 'edition',
                      targetEdition: draft.targetEdition ?? 'extended',
                      acceptProviderEdition: true,
                    }
                  : { goal: 'quality', targetEdition: null },
              )
            }
          >
            <option value="quality">Better quality, same cut</option>
            <option value="edition">Switch to another edition</option>
          </select>
        </label>
        {draft.goal === 'edition' ? (
          <label>
            Edition to switch to
            <select
              value={draft.targetEdition ?? 'extended'}
              onChange={(e) => set({ targetEdition: e.target.value as UpgradeEdition })}
            >
              {UPGRADE_EDITIONS.map((e) => (
                <option key={e} value={e}>
                  {EDITION_NAMES[e]}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <label>
          Minimum resolution
          <select
            value={draft.minHeight}
            onChange={(e) => set({ minHeight: Number(e.target.value) as UpgradeHeight })}
          >
            {UPGRADE_HEIGHTS.map((h) => (
              <option key={h} value={h}>
                {heightLabel(h)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Maximum resolution
          <select
            value={draft.maxHeight ?? ''}
            onChange={(e) =>
              set({ maxHeight: e.target.value ? (Number(e.target.value) as UpgradeHeight) : null })
            }
          >
            <option value="">No limit</option>
            {UPGRADE_HEIGHTS.map((h) => (
              <option key={h} value={h}>
                {heightLabel(h)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Dynamic range
          <select
            value={draft.dynamicRange}
            onChange={(e) => set({ dynamicRange: e.target.value as UpgradeIntent['dynamicRange'] })}
          >
            {Object.entries(RANGES).map(([value, name]) => (
              <option key={value} value={value}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Minimum audio
          <select
            value={draft.minAudioChannels}
            onChange={(e) =>
              set({ minAudioChannels: Number(e.target.value) as UpgradeIntent['minAudioChannels'] })
            }
          >
            {[1, 2, 6, 8].map((n) => (
              <option key={n} value={n}>
                {channelLabel(n)}
              </option>
            ))}
          </select>
        </label>
        <fieldset>
          <legend>Release source (name evidence; any if none chosen)</legend>
          {UPGRADE_SOURCES.map((s) => (
            <label key={s} className="toggle-row">
              <input
                type="checkbox"
                checked={draft.sources.includes(s)}
                onChange={(e) => toggle(s, e.target.checked)}
              />
              {SOURCE_NAMES[s]}
            </label>
          ))}
        </fieldset>
        <label className="toggle-row">
          <input
            type="checkbox"
            checked={draft.acceptProviderEdition}
            onChange={(e) => set({ acceptProviderEdition: e.target.checked })}
          />
          Accept the provider’s declared edition as evidence (never a reviewed label)
        </label>
        <p className="field-hint">
          The release name only nominates a candidate. Lantern checks the downloaded bytes
          (resolution, dynamic range, audio and language) before anything becomes the default.
        </p>
      </fieldset>
      <div className="inbox-actions">
        <button
          type="button"
          className="button secondary compact"
          disabled={disabled}
          onClick={onClose}
        >
          Keep current
        </button>
        <button className="button secondary compact" disabled={disabled}>
          {preparing ? 'Preparing review…' : 'Review upgrade'}
        </button>
      </div>
    </form>
  )
}

function UpgradeReviewDialog({
  review,
  acknowledged,
  busy,
  confirming,
  reloading,
  unknown,
  onAcknowledge,
  onConfirm,
  onReload,
  onKeep,
}: {
  review: UpgradeReview
  acknowledged: boolean
  busy: boolean
  confirming: boolean
  reloading: boolean
  unknown: boolean
  onAcknowledge: (value: boolean) => void
  onConfirm: () => void
  onReload: () => void
  onKeep: () => void
}) {
  const keepCurrent = useRef<HTMLButtonElement>(null)
  const { current: c, intent, effects: e } = review
  // A pending or unknown confirmation cannot be dismissed with X, Escape or the backdrop.
  const settled = !confirming && !unknown
  const wanted =
    intent.goal === 'edition' && intent.targetEdition ? intent.targetEdition : c.edition
  return (
    <Modal
      title="Review automatic upgrade"
      onClose={settled ? onKeep : () => {}}
      dismissible={settled}
      wide
      initialFocusRef={keepCurrent}
    >
      <p>
        <strong>{review.itemName}</strong> · current {c.displayName}
      </p>
      <table className="upgrade-compare">
        <caption className="field-hint">
          Checked facts of the current version and what the upgrade must be
        </caption>
        <thead>
          <tr>
            <th scope="col">Fact</th>
            <th scope="col">Now (probed)</th>
            <th scope="col">Upgrade must be (bytes checked before default)</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">Resolution</th>
            <td>
              {c.facts.nominalHeight}p ({c.facts.width}×{c.facts.height})
            </td>
            <td>
              {heightLabel(intent.minHeight)}
              {intent.maxHeight ? ` to ${heightLabel(intent.maxHeight)}` : ' or higher'}
              {intent.goal === 'quality' ? `, above ${c.facts.nominalHeight}p` : ''}
            </td>
          </tr>
          <tr>
            <th scope="row">Dynamic range</th>
            <td>{c.facts.dynamicRange === 'hdr' ? 'HDR' : 'SDR'}</td>
            <td>{RANGES[intent.dynamicRange]}</td>
          </tr>
          <tr>
            <th scope="row">Audio</th>
            <td>
              {channelLabel(c.facts.audioChannels)}
              {c.facts.audioLanguages.length ? ` (${c.facts.audioLanguages.join(', ')})` : ''}
            </td>
            <td>
              At least {channelLabel(intent.minAudioChannels)};{' '}
              {review.acquisition.audio === 'pt-PT'
                ? 'tagged Portugal Portuguese'
                : `tagged ${review.acquisition.originalLanguage.toUpperCase()} original audio`}
            </td>
          </tr>
          <tr>
            <th scope="row">Edition</th>
            <td>
              {c.edition ? `Reviewed as ${EDITION_NAMES[c.edition]}` : 'Not reviewed (unknown)'}
            </td>
            <td>
              {wanted
                ? `Provider-declared ${EDITION_NAMES[wanted]} only`
                : 'No declared edition (cut stays unknown)'}
            </td>
          </tr>
          <tr>
            <th scope="row">Release source</th>
            <td>
              {c.origin === 'download'
                ? 'Downloaded'
                : c.origin === 'library'
                  ? 'Library'
                  : 'Catalogue'}
            </td>
            <td>
              {intent.sources.length
                ? intent.sources.map((s) => SOURCE_NAMES[s]).join(', ')
                : 'Any non-camera source'}
            </td>
          </tr>
        </tbody>
      </table>
      {review.conditions.length ? (
        <ul aria-label="Explicit conditions">
          {review.conditions.map((condition) => (
            <li key={condition}>{condition}</li>
          ))}
        </ul>
      ) : null}
      <ul aria-label="Upgrade effects">
        <li>{e.retained}</li>
        <li>{e.defaultChange}</li>
        <li>
          {e.continuingProfiles
            ? `${plural(e.continuingProfiles, 'profile')} part-way through the current version keep resuming it there. `
            : ''}
          {e.olderApps}
        </li>
        <li>{e.labels}</li>
      </ul>
      {review.continuesDownload ? (
        <p className="field-hint">
          This revision keeps tracking the earlier upgrade download “
          {review.continuesDownload.release}” ({review.continuesDownload.state}); nothing new is
          submitted for it.
        </p>
      ) : null}
      <p className="field-hint">
        {review.completion} Uses {review.downloader}; one tracked attempt per review. This review
        expires at {local(review.expiresAt)}.
      </p>
      <label className="toggle-row">
        <input
          type="checkbox"
          checked={acknowledged}
          disabled={busy}
          onChange={(event) => onAcknowledge(event.target.checked)}
        />
        I reviewed what is kept, what changes for new starts, and that edition claims are provider
        assertions.
      </label>
      {unknown ? (
        <div role="alert">
          <p>
            Lantern did not confirm whether this upgrade policy was saved. Confirming this same
            review again is safe; it is applied at most once. Or reload to see the policy as stored
            now.
          </p>
          <button
            type="button"
            className="button secondary compact"
            disabled={busy}
            onClick={onReload}
          >
            {reloading ? 'Reloading…' : 'Reload upgrade status'}
          </button>
        </div>
      ) : null}
      <div className="inbox-actions">
        <button
          ref={keepCurrent}
          type="button"
          className="button secondary compact"
          disabled={!settled || busy}
          onClick={onKeep}
        >
          Keep current
        </button>
        <button
          type="button"
          className="button compact"
          disabled={!acknowledged || busy}
          onClick={onConfirm}
        >
          {confirming
            ? 'Confirming…'
            : unknown
              ? 'Confirm this same review again'
              : 'Confirm upgrade policy'}
        </button>
      </div>
    </Modal>
  )
}
