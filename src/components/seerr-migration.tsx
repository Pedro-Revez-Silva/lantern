import { useEffect, useRef, useState } from 'react'
import { Inbox } from 'lucide-react'
import { ApiError, useApp, useData } from '../lib/client'
import {
  HISTORY_ONLY_TEXT,
  NEW_TARGET_TEXT,
  NOTICE_TEXT,
  OUTCOME_TEXT,
  QUALITY_TEXT,
  ROUTE_NOTE_TEXT,
  SEERR_MIGRATION_PATH as PATH,
  STATUS_TEXT,
  routeAcknowledgementLabel,
  routeOriginText,
  routeSummaryText,
  type HeldRequest,
  type HeldRequestPage,
  type SeerrMigrationReport,
  type SeerrMigrationRequest,
  type SeerrMigrationStatus,
  type SeerrMigrationStepResult,
  type SeerrMigrationUser,
  type SeerrMigrationView,
  type SeerrRequestPage,
  type SeerrReadFailure,
  type SeerrUserDecision,
  type SeerrNewTarget,
  type SeerrTargetPreview,
  type SeerrWaitingHousehold,
} from '../lib/seerr-migration'
import { useNativeAdmin } from './media-keep'
import { AccountSetupLinks } from './account-setup'
import { SeerrWatchlists } from './seerr-watchlist'

const local = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const day = (iso: string) =>
  new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`).toLocaleDateString(undefined, {
    dateStyle: 'medium',
  })
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const seasonText = (seasons: number[]) =>
  seasons.map((s) => (s === 0 ? 'Specials' : `Season ${s}`)).join(', ')

export function SeerrMigrationSection() {
  const admin = useNativeAdmin(),
    app = useApp(),
    profile = app.profile
  if (!admin || !profile || profile.ageLimit != null) return null
  return <SeerrMigration key={profile.id} />
}

function SeerrMigration() {
  const status = useData<SeerrMigrationStatus>('seerr-migration', PATH)
  const [view, setView] = useState<SeerrMigrationView | null>(null)
  const data = status.data
  const current = view ?? data?.active ?? null
  return (
    <section className="settings-section jellyfin-migration seerr-migration">
      <div className="settings-section-title">
        <Inbox size={21} />
        <h2>Move from Seerr</h2>
      </div>
      <div className="settings-card">
        {status.isPending ? (
          <p className="field-hint">Loading…</p>
        ) : status.error || !data ? (
          <p className="form-error" role="alert">
            {(status.error as Error | null)?.message ?? 'Lantern could not load this section.'}
          </p>
        ) : data.configuration.state !== 'ready' ? (
          <div className="setting-row">
            <div>
              <h3>Seerr is not connected</h3>
              <p>
                {data.configuration.state === 'invalid'
                  ? data.configuration.problem
                  : 'Lantern can bring the requests people made in Seerr across, with who asked, when, and what was approved. Connect the Seerr import in the server settings first.'}
              </p>
            </div>
            <span className="setting-badge neutral">Not connected</span>
          </div>
        ) : current ? (
          <ActiveMigration
            key={current.id}
            initial={current}
            onChange={setView}
            onFinished={() => void status.refetch()}
          />
        ) : (
          <StartMigration
            onStarted={(started) => {
              setView(started)
              void status.refetch()
            }}
          />
        )}
        {data && data.holds.held > 0 ? (
          <HeldRequests count={data.holds.held} onChange={() => void status.refetch()} />
        ) : null}
        {data && data.configuration.state === 'ready' ? <SeerrWatchlists /> : null}
        {data && (data.waitingHouseholds ?? []).some((h) => h.waiting) ? (
          <WaitingHouseholds
            households={(data.waitingHouseholds ?? []).filter((h) => h.waiting)}
            onChange={() => void status.refetch()}
          />
        ) : null}
      </div>
    </section>
  )
}

function WaitingHouseholds({
  households,
  onChange,
}: {
  households: SeerrWaitingHousehold[]
  onChange: () => void
}) {
  return (
    <div className="setting-row">
      <div>
        <h3>Waiting for their first sign-in</h3>
        <p>
          These households were created from Seerr. They can’t sign in until you give them a
          one-time setup link to choose their own Lantern password. Seerr and Jellyfin are not
          needed for this.
        </p>
        <ul className="jellyfin-migration-people">
          {households.map((h) => (
            <li key={h.accountId} className="jellyfin-migration-person">
              <strong>
                {h.accountName} ({h.username})
              </strong>
              <span className="field-hint">From Seerr person {h.sourceName}</span>
              <AccountSetupLinks
                household={h}
                expiresAt={h.setupInvitationExpiresAt}
                onChange={onChange}
              />
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}

function StartMigration({ onStarted }: { onStarted: (view: SeerrMigrationView) => void }) {
  const app = useApp()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const start = async () => {
    setBusy(true)
    setError('')
    try {
      onStarted(
        await app.request<SeerrMigrationView>(`${PATH}/migrations`, { method: 'POST', body: '{}' }),
      )
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="setting-row">
      <div>
        <h3>Bring Seerr requests across</h3>
        <p>
          Lantern reads Seerr without changing it. You choose which Seerr people belong to which
          Lantern profiles and review every request before anything is added. Requests arrive on
          hold: Lantern won’t look for or download anything until you allow it.
        </p>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
      <button className="button primary compact" disabled={busy} onClick={() => void start()}>
        {busy ? 'Contacting Seerr…' : 'Start'}
      </button>
    </div>
  )
}

function ActiveMigration({
  initial,
  onChange,
  onFinished,
}: {
  initial: SeerrMigrationView
  onChange: (view: SeerrMigrationView | null) => void
  onFinished: () => void
}) {
  const app = useApp()
  const [view, setLocal] = useState(initial)
  const [running, setRunning] = useState(false)
  const [message, setMessage] = useState('')
  const stop = useRef(false)
  const set = (next: SeerrMigrationView) => {
    setLocal(next)
    onChange(next)
  }
  const fetchView = () => app.request<SeerrMigrationView>(`${PATH}/migrations/${view.id}`)
  const run = async (from: SeerrMigrationView = view) => {
    stop.current = false
    setRunning(true)
    setMessage('')
    let latest = from
    let retries = 0
    while (!stop.current && (latest.state === 'reading' || latest.state === 'applying')) {
      try {
        const result = await app.request<SeerrMigrationStepResult>(
          `${PATH}/migrations/${latest.id}/steps`,
          { method: 'POST', body: JSON.stringify({ step: latest.step + 1 }) },
        )
        latest = result.migration
        retries = 0
        set(latest)
      } catch (e) {
        if (uncertain(e) && retries < 3) {
          retries++
          try {
            const before = latest.readFailure?.revision
            latest = await fetchView()
            set(latest)
            if (latest.readFailure && latest.readFailure.revision !== before) break
          } catch {
            await new Promise((r) => setTimeout(r, 1000 * retries))
          }
          continue
        }
        try {
          latest = await fetchView()
          set(latest)
        } catch {}
        setMessage(
          uncertain(e)
            ? 'Lantern did not answer. Continue to pick up exactly where it stopped.'
            : (e as Error).message,
        )
        break
      }
    }
    setRunning(false)
    if (latest.state === 'completed' || latest.state === 'cancelled' || latest.state === 'stale')
      onFinished()
  }
  useEffect(() => {
    if (initial.state === 'reading' && initial.step === 0) void run(initial)
    return () => {
      stop.current = true
    }
  }, [])
  const cancel = async () => {
    stop.current = true
    try {
      set(
        await app.request<SeerrMigrationView>(`${PATH}/migrations/${view.id}/cancel`, {
          method: 'POST',
          body: '{}',
        }),
      )
      onFinished()
    } catch (e) {
      setMessage((e as Error).message)
    }
  }
  const working = view.state === 'reading' || view.state === 'applying'
  const heading =
    view.state === 'reading'
      ? 'Reading Seerr'
      : view.state === 'review'
        ? 'Review before anything is added'
        : view.state === 'applying'
          ? 'Adding the reviewed requests'
          : view.state === 'completed'
            ? 'Move finished'
            : view.state === 'cancelled'
              ? 'Move cancelled'
              : 'This move can no longer continue'
  return (
    <>
      <div className="setting-row" role="status">
        <div>
          <h3>{heading}</h3>
          <p>
            {view.serverName} · started {local(view.createdAt)}
          </p>
          {working ? (
            <p className="field-hint">
              {view.progress.total != null
                ? `${view.progress.done} of ${view.progress.total}`
                : `${view.progress.done} so far`}
              {running ? '' : ' · paused, it continues exactly where it stopped'}
            </p>
          ) : null}
          {view.problem ? <p className="form-error">{view.problem}</p> : null}
          {message ? (
            <p className="form-error" role="alert">
              {message}
            </p>
          ) : null}
        </div>
        {working ? (
          running ? (
            <button className="button secondary compact" onClick={() => (stop.current = true)}>
              Pause
            </button>
          ) : (
            <button className="button primary compact" onClick={() => void run()}>
              Continue
            </button>
          )
        ) : null}
        {working || view.state === 'review' ? (
          <button
            className="button secondary compact"
            disabled={running}
            onClick={() => void cancel()}
          >
            Cancel move
          </button>
        ) : null}
      </div>
      {view.state === 'reading' && view.readFailure && !running ? (
        <UnreadableTitle
          view={view}
          failure={view.readFailure}
          onRetry={() => void run()}
          onChange={set}
          onContinue={(next) => {
            set(next)
            void run(next)
          }}
        />
      ) : null}
      {view.state === 'review' ? (
        <Review
          view={view}
          onChange={set}
          onConfirmed={(next) => {
            set(next)
            void run(next)
          }}
        />
      ) : null}
      {view.state === 'completed' || view.state === 'cancelled' ? <Report view={view} /> : null}
      {view.state === 'completed' || view.state === 'cancelled' || view.state === 'stale' ? (
        <div className="setting-row">
          <div>
            <p>
              You can move again later. Requests already brought across are kept and never added
              twice.
            </p>
          </div>
          <button className="button secondary compact" onClick={() => onChange(null)}>
            Done
          </button>
        </div>
      ) : null}
    </>
  )
}

const AGE_CHOICES = [null, 6, 10, 12, 14, 16, 18] as const
const NEW_HOUSEHOLD = 'new-household'
const NEW_PROFILE = 'new-profile:'

const selection = (decision: SeerrUserDecision) =>
  decision.kind === 'profile'
    ? decision.profileId
    : decision.kind === 'new-household'
      ? NEW_HOUSEHOLD
      : decision.kind === 'new-profile'
        ? `${NEW_PROFILE}${decision.accountId}`
        : ''

const withHistory = (decision: SeerrUserDecision, keep: boolean): SeerrUserDecision => {
  if (decision.kind === 'skip') return decision
  const { historyWithoutRequestPermission: _, ...rest } = decision
  return keep ? { ...rest, historyWithoutRequestPermission: true } : rest
}

function TargetPreview({ target }: { target: SeerrTargetPreview }) {
  if (target.kind === 'profile') return null
  return (
    <p className="field-hint">
      {target.kind === 'new-household'
        ? `Creates the household “${target.householdName}” (username ${target.username}) with the owner profile “${target.profileName}”`
        : `Creates the profile “${target.profileName}” in ${target.householdName}`}
      {' · '}
      {target.ageLimit == null ? 'no age limit' : `up to ${target.ageLimit}`} · can’t request or
      record · not an administrator. {NEW_TARGET_TEXT}
    </p>
  )
}

function NewTargetForm({
  user,
  draft,
  busy,
  onChange,
  onSave,
  onCancel,
}: {
  user: SeerrMigrationUser
  draft: SeerrNewTarget
  busy: boolean
  onChange: (draft: SeerrNewTarget) => void
  onSave: () => void
  onCancel: () => void
}) {
  return (
    <div className="toggle-row">
      {draft.kind === 'new-household' ? (
        <label>
          <span>Lantern username for {user.name}</span>
          <input
            value={draft.username}
            autoComplete="off"
            onChange={(e) => onChange({ ...draft, username: e.target.value })}
          />
        </label>
      ) : null}
      <label>
        <span>{draft.kind === 'new-household' ? 'Household name' : 'Profile name'}</span>
        <input value={draft.name} onChange={(e) => onChange({ ...draft, name: e.target.value })} />
      </label>
      <label>
        <span>Age limit</span>
        <select
          value={draft.ageLimit == null ? '' : String(draft.ageLimit)}
          onChange={(e) =>
            onChange({ ...draft, ageLimit: e.target.value === '' ? null : Number(e.target.value) })
          }
        >
          {AGE_CHOICES.map((age) => (
            <option key={String(age)} value={age == null ? '' : String(age)}>
              {age == null
                ? draft.kind === 'new-profile'
                  ? 'Same as the household'
                  : 'No age limit'
                : `Up to ${age}`}
            </option>
          ))}
        </select>
      </label>
      <div className="toggle-row">
        <button type="button" className="button primary compact" disabled={busy} onClick={onSave}>
          Use this
        </button>
        <button
          type="button"
          className="button secondary compact"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </div>
  )
}

function Person({
  user,
  view,
  busy,
  onDecide,
}: {
  user: SeerrMigrationUser
  view: SeerrMigrationView
  busy: boolean
  onDecide: (decision: SeerrUserDecision) => void
}) {
  const [draft, setDraft] = useState<SeerrNewTarget | null>(null)
  const chosen = draft ? selection(draft) : selection(user.decision)
  const keepsHistory =
    user.decision.kind !== 'skip' && user.decision.historyWithoutRequestPermission === true
  const choose = (value: string) => {
    if (value === NEW_HOUSEHOLD)
      return setDraft({
        kind: 'new-household',
        username: (user.username ?? '').toLowerCase(),
        name: user.name,
        ageLimit: null,
      })
    if (value.startsWith(NEW_PROFILE))
      return setDraft({
        kind: 'new-profile',
        accountId: value.slice(NEW_PROFILE.length),
        name: user.name,
        ageLimit: null,
      })
    setDraft(null)
    onDecide(value ? { kind: 'profile', profileId: value } : { kind: 'skip' })
  }
  return (
    <li className="jellyfin-migration-person">
      <strong>
        {user.name}
        {user.username && user.username !== user.name ? ` (${user.username})` : ''}
      </strong>
      <span className="field-hint">
        {plural(user.requests, 'request')}
        {user.proof === 'jellyfin-link'
          ? ' · the same person your Jellyfin move linked'
          : user.proof === 'earlier-migration'
            ? ' · linked by an earlier move from Seerr'
            : ''}
      </span>
      <label>
        <span className="sr-only">Lantern profile for {user.name}</span>
        <select value={chosen} disabled={busy} onChange={(e) => choose(e.target.value)}>
          <option value="">Don’t bring across</option>
          {view.profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} · {p.householdName}
              {p.ageLimit != null ? ` · up to ${p.ageLimit}` : ''}
              {p.canRequest ? '' : ' · can’t request'}
            </option>
          ))}
          <optgroup label="Create in Lantern">
            <option value={NEW_HOUSEHOLD} disabled={user.canCreate === false}>
              New household…
            </option>
            {(view.households ?? []).map((h) => (
              <option
                key={h.accountId}
                value={`${NEW_PROFILE}${h.accountId}`}
                disabled={user.canCreate === false}
              >
                New profile in {h.name}
                {h.ageLimit != null ? ` · up to ${h.ageLimit}` : ''}
                {h.librariesLimited ? ' · some libraries' : ''}…
              </option>
            ))}
          </optgroup>
        </select>
      </label>
      {user.createBlocked && user.decision.kind === 'skip' ? (
        <p className="field-hint">{user.createBlocked}</p>
      ) : null}
      {draft ? (
        <NewTargetForm
          user={user}
          draft={draft}
          busy={busy}
          onChange={setDraft}
          onCancel={() => setDraft(null)}
          onSave={() => {
            onDecide(draft)
            setDraft(null)
          }}
        />
      ) : user.target ? (
        <TargetPreview target={user.target} />
      ) : null}
      {user.notice ? <p className="field-hint">{NOTICE_TEXT[user.notice]}</p> : null}
      {!draft && user.access === 'history-only' && user.decision.kind !== 'skip' ? (
        <>
          <p className="field-hint">{HISTORY_ONLY_TEXT}</p>
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={keepsHistory}
              disabled={busy}
              onChange={(e) => onDecide(withHistory(user.decision, e.target.checked))}
            />{' '}
            Keep their Seerr requests as history, on hold
          </label>
        </>
      ) : null}
      {user.problem ? <p className="form-error">{user.problem}</p> : null}
    </li>
  )
}

function RequestLine({ request }: { request: SeerrMigrationRequest }) {
  return (
    <li>
      <strong>
        {request.titleName}
        {request.year ? ` (${request.year})` : ''}
      </strong>{' '}
      · {request.requester.name} · {day(request.requestedAt)}
      <p className="field-hint">
        {STATUS_TEXT[request.status]}
        {request.reviewer && request.status !== 'pending'
          ? ` · decided by ${request.reviewer.name}`
          : ''}{' '}
        · {QUALITY_TEXT[request.quality]}
        {request.kind === 'series' ? ` · ${seasonText(request.seasons.map((s) => s.season))}` : ''}
        {request.newTitle ? ' · new to Lantern, details only' : ''}
        {request.historyOnly ? ' · history only: this person can’t make requests in Lantern' : ''}
      </p>
      {request.missingSeasons.length ? (
        <p className="field-hint">
          Not known in Lantern: {seasonText(request.missingSeasons)}. Only the known seasons are
          added.
        </p>
      ) : null}
      <p className="field-hint">
        {OUTCOME_TEXT[request.outcome]}
        {request.detail ? ` · ${request.detail}` : ''}
      </p>
    </li>
  )
}

function Requests({ migrationId, version }: { migrationId: string; version: string }) {
  const app = useApp()
  const [filter, setFilter] = useState<'import' | 'refused' | 'all'>('import')
  const [offset, setOffset] = useState(0)
  const [page, setPage] = useState<SeerrRequestPage | null>(null)
  useEffect(() => {
    let live = true
    void app
      .request<SeerrRequestPage>(
        `${PATH}/migrations/${migrationId}/requests?filter=${filter}&offset=${offset}`,
      )
      .then((value) => live && setPage(value))
      .catch(() => live && setPage({ items: [], total: 0, offset: 0 }))
    return () => {
      live = false
    }
  }, [migrationId, filter, offset, version])
  return (
    <div className="jellyfin-migration-items">
      <div className="toggle-row" role="group" aria-label="Requests to show">
        {(
          [
            ['import', 'To add'],
            ['refused', 'Not added'],
            ['all', 'All'],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            className={`button compact ${filter === value ? 'primary' : 'secondary'}`}
            aria-pressed={filter === value}
            onClick={() => {
              setFilter(value)
              setOffset(0)
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {!page ? (
        <p className="field-hint">Loading…</p>
      ) : page.items.length ? (
        <ul>
          {page.items.map((r) => (
            <RequestLine key={r.sourceRequestId} request={r} />
          ))}
        </ul>
      ) : (
        <p className="field-hint">Nothing here.</p>
      )}
      {page && page.total > 100 ? (
        <div className="toggle-row">
          <button
            type="button"
            className="button secondary compact"
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - 100))}
          >
            Previous
          </button>
          <span className="field-hint">
            {offset + 1}–{Math.min(offset + 100, page.total)} of {page.total}
          </span>
          <button
            type="button"
            className="button secondary compact"
            disabled={offset + 100 >= page.total}
            onClick={() => setOffset(offset + 100)}
          >
            Next
          </button>
        </div>
      ) : null}
    </div>
  )
}

function Review({
  view,
  onChange,
  onConfirmed,
}: {
  view: SeerrMigrationView
  onChange: (view: SeerrMigrationView) => void
  onConfirmed: (view: SeerrMigrationView) => void
}) {
  const app = useApp()
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const c = view.counts
  const decide = async (user: SeerrMigrationUser, decision: SeerrUserDecision) => {
    setBusy(true)
    setError('')
    try {
      onChange(
        await app.request<SeerrMigrationView>(
          `${PATH}/migrations/${view.id}/users/${user.sourceUserId}`,
          {
            method: 'POST',
            body: JSON.stringify({ decision }),
          },
        ),
      )
      setAcknowledged(false)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const confirm = async () => {
    setBusy(true)
    setError('')
    try {
      const result = await app.request<{ migration: SeerrMigrationView }>(
        `${PATH}/migrations/${view.id}/confirm`,
        { method: 'POST', body: JSON.stringify({ digest: view.digest, acknowledge: true }) },
      )
      onConfirmed(result.migration)
    } catch (e) {
      if (uncertain(e)) {
        try {
          const latest = await app.request<SeerrMigrationView>(`${PATH}/migrations/${view.id}`)
          if (latest.state === 'applying') onConfirmed(latest)
          else onChange(latest)
        } catch {
          setError('Lantern did not answer. Confirm again; the same review is never added twice.')
        }
      } else setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const [everyone, setEveryone] = useState(false)
  const people = view.users.filter((u) => everyone || u.requests > 0 || u.decision.kind !== 'skip')
  const quiet = view.users.filter((u) => u.requests === 0).length
  return (
    <>
      <div className="setting-row">
        <div>
          <h3>Who is who</h3>
          <p>
            Choose the Lantern profile for each Seerr person. A matching name or e-mail is never
            enough; a person is only proposed when your Jellyfin move or an earlier Seerr move
            already linked them. People you don’t bring across keep their requests in Seerr only.
          </p>
          <ul className="jellyfin-migration-people">
            {people.map((user) => (
              <Person
                key={user.sourceUserId}
                user={user}
                view={view}
                busy={busy}
                onDecide={(decision) => void decide(user, decision)}
              />
            ))}
          </ul>
          {quiet ? (
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={everyone}
                onChange={(e) => setEveryone(e.target.checked)}
              />{' '}
              Also show {plural(quiet, 'Seerr person', 'Seerr people')} with no requests
            </label>
          ) : null}
        </div>
      </div>
      <div className="setting-row">
        <div>
          <h3>What will be added</h3>
          <ul className="jellyfin-migration-counts">
            <li>
              {plural(c.toImport, 'Seerr request')} to add ·{' '}
              {plural(c.mappedUsers, 'person', 'people')} chosen
            </li>
            <li>{plural(c.newTitles, 'title')} new to Lantern, added with their details only</li>
            <li>{plural(c.alreadyInLantern, 'request')} Lantern already has and keeps as it is</li>
            <li>{plural(c.importedEarlier, 'request')} brought across by an earlier move</li>
            {c.historyOnly ? (
              <li>
                {plural(c.historyOnly, 'request')} kept as history for people who can’t make
                requests; they stay on hold and nothing new can be asked for
              </li>
            ) : null}
            <li>{plural(c.refused, 'request')} not added, each with its reason</li>
            {view.routeSummary ? <li>{routeSummaryText(view.routeSummary)}</li> : null}
            {(view.excludedTitles ?? []).map((t) => (
              <li key={`${t.title.kind}:${t.title.tmdbId}`}>
                Left out because Seerr kept failing: {titleLabel(t)} ·{' '}
                {plural(t.requests, 'request')} not added
              </li>
            ))}
          </ul>
          {view.routeSummary ? <p className="field-hint">{ROUTE_NOTE_TEXT}</p> : null}
          <Requests migrationId={view.id} version={view.digest ?? ''} />
          {view.readLimits.map((limit) => (
            <p key={limit} className="field-hint">
              {limit}
            </p>
          ))}
        </div>
      </div>
      <div className="setting-row">
        <div>
          <h3>Requests arrive on hold</h3>
          <p>
            Each request keeps who asked, when, what Seerr decided and whether it was for 4K. What
            Lantern shows as available comes from your own files, not from Seerr. Lantern won’t
            search for or download anything for these requests until you allow one below, or approve
            a waiting one in Requests. Either counts as a request made today toward the household’s
            daily allowance. People can still withdraw their own requests.
          </p>
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
            />{' '}
            Add these requests on hold
          </label>
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <button
          className="button primary compact"
          disabled={busy || !acknowledged || !view.digest || c.toImport === 0}
          onClick={() => void confirm()}
        >
          {busy ? 'Saving…' : 'Confirm'}
        </button>
      </div>
    </>
  )
}

function Report({ view }: { view: SeerrMigrationView }) {
  const app = useApp()
  const [report, setReport] = useState<SeerrMigrationReport | null>(null)
  useEffect(() => {
    void app
      .request<SeerrMigrationReport>(`${PATH}/migrations/${view.id}/report`)
      .then(setReport)
      .catch(() => setReport(null))
  }, [view.id, view.state])
  if (!report) return null
  const a = report.availability
  return (
    <div className="setting-row">
      <div>
        <h3>What was brought across</h3>
        <ul className="jellyfin-migration-counts">
          <li>
            {plural(report.imported.requests, 'Seerr request')} became{' '}
            {plural(a.ready + a.partial + a.unavailable, 'Lantern request')} for{' '}
            {plural(report.imported.people, 'person', 'people')} across{' '}
            {plural(report.imported.titles, 'title')}; {report.imported.newTitles} new to Lantern
          </li>
          <li>{plural(report.onHold, 'Lantern request')} still on hold</li>
          {report.historyOnly ? (
            <li>
              {plural(report.historyOnly, 'Seerr request')} kept as history for people who can’t
              make requests
            </li>
          ) : null}
          <li>
            Available in Lantern now: {a.ready} · partly {a.partial} · not yet {a.unavailable}
          </li>
          <li>
            Asked for in 4K: {a.fourKRequested} · available in 4K: {a.fourKAvailable}
          </li>
          {a.seerrSaidAvailableButNotInLantern ? (
            <li>
              {plural(a.seerrSaidAvailableButNotInLantern, 'request')} Seerr called available that
              Lantern has no complete file for
            </li>
          ) : null}
          {report.routeSummary ? <li>{routeSummaryText(report.routeSummary)}</li> : null}
          {report.notImported.map((o) => (
            <li key={o.outcome}>
              {o.count} not added · {OUTCOME_TEXT[o.outcome]}
            </li>
          ))}
          {(report.excludedTitles ?? []).map((t) => (
            <li key={`${t.title.kind}:${t.title.tmdbId}`}>
              Left out by an administrator after {plural(t.serverErrors, 'Seerr server error')}:{' '}
              {titleLabel(t)} · {plural(t.requests, 'request')} not added
            </li>
          ))}
        </ul>
        {report.limits.map((limit) => (
          <p key={limit} className="field-hint">
            {limit}
          </p>
        ))}
      </div>
    </div>
  )
}

function HeldLine({ held, onChanged }: { held: HeldRequest; onChanged: () => void }) {
  const app = useApp()
  const fourKOnly = held.quality === '4k'
  const routeAcknowledgement = held.seerrRoutes.acknowledgement
  const [accept, setAccept] = useState(false)
  const [acceptedRouteDigest, setAcceptedRouteDigest] = useState<string | null>(null)
  const routeAccepted =
    routeAcknowledgement.required && acceptedRouteDigest === routeAcknowledgement.digest
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const allow = async () => {
    setBusy(true)
    setError('')
    try {
      await app.request(`${PATH}/holds/${held.interestId}/allow`, {
        method: 'POST',
        body: JSON.stringify({
          ...(fourKOnly ? { acknowledgeQuality: accept } : {}),
          ...(routeAccepted ? { acknowledgeRoute: true, routeDigest: acceptedRouteDigest } : {}),
        }),
      })
      onChanged()
    } catch (e) {
      setError((e as Error).message)
      if (e instanceof ApiError && e.status === 409) onChanged()
    } finally {
      setBusy(false)
    }
  }
  const blocked = held.canAllow ? null : held.allowBlocked
  return (
    <li className="jellyfin-migration-person">
      <strong>
        {held.titleName} · {held.profileName}
      </strong>
      <span className="field-hint">
        {held.sourceStatuses.map((s) => STATUS_TEXT[s]).join(' · ')} · {QUALITY_TEXT[held.quality]}
        {held.seasons ? ` · ${seasonText(held.seasons)}` : ''} · asked {day(held.requestedAt)}
      </span>
      <span className="field-hint">
        {held.availability === 'ready'
          ? held.fourKAvailable || held.quality === 'standard'
            ? 'Already available in Lantern'
            : 'Available in Lantern, but not in 4K'
          : held.availability === 'partial'
            ? 'Partly available in Lantern'
            : 'Not available in Lantern yet'}
      </span>
      {held.seerrRoutes.origins.map((origin) => (
        <span key={`${origin.instanceId}:${origin.sourceRequestId}`} className="field-hint">
          Seerr request #{origin.sourceRequestId} (record as of {day(origin.asOf)}):{' '}
          {routeOriginText(origin)}
        </span>
      ))}
      {blocked ? (
        <p className="field-hint">{held.allowBlocked}</p>
      ) : (
        <>
          {fourKOnly ? (
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={accept}
                onChange={(e) => setAccept(e.target.checked)}
              />{' '}
              Look for it with this title’s own quality settings, which allow lower than 4K
            </label>
          ) : null}
          {routeAcknowledgement.required ? (
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={routeAccepted}
                onChange={(e) =>
                  setAcceptedRouteDigest(e.target.checked ? routeAcknowledgement.digest : null)
                }
              />{' '}
              {routeAcknowledgementLabel(held.seerrRoutes)}
            </label>
          ) : null}
          <div>
            <button
              className="button secondary compact"
              disabled={
                busy || (fourKOnly && !accept) || (routeAcknowledgement.required && !routeAccepted)
              }
              onClick={() => void allow()}
            >
              {busy ? 'Saving…' : 'Allow Lantern to look for it'}
            </button>
          </div>
        </>
      )}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </li>
  )
}

function HeldRequests({ count, onChange }: { count: number; onChange: () => void }) {
  const app = useApp()
  const [open, setOpen] = useState(false)
  const [offset, setOffset] = useState(0)
  const [page, setPage] = useState<HeldRequestPage | null>(null)
  const [version, setVersion] = useState(0)
  useEffect(() => {
    if (!open) return
    let live = true
    void app
      .request<HeldRequestPage>(`${PATH}/holds?offset=${offset}`)
      .then((value) => live && setPage(value))
      .catch(() => live && setPage({ items: [], total: 0, offset: 0 }))
    return () => {
      live = false
    }
  }, [open, offset, version])
  return (
    <div className="setting-row">
      <div>
        <h3>Requests on hold</h3>
        <p>
          {plural(count, 'request')} brought across from Seerr {count === 1 ? 'is' : 'are'} waiting.
          Lantern looks for one only after you allow it here, or after a waiting one is approved in
          Requests. Either counts as a request made today toward the household’s daily request
          allowance; the original Seerr date is kept.
        </p>
        {open ? (
          page ? (
            <>
              <ul className="jellyfin-migration-people">
                {page.items.map((held) => (
                  <HeldLine
                    key={held.interestId}
                    held={held}
                    onChanged={() => {
                      setVersion((v) => v + 1)
                      onChange()
                    }}
                  />
                ))}
              </ul>
              {page.total > 100 ? (
                <div className="toggle-row">
                  <button
                    type="button"
                    className="button secondary compact"
                    disabled={offset === 0}
                    onClick={() => setOffset(Math.max(0, offset - 100))}
                  >
                    Previous
                  </button>
                  <span className="field-hint">
                    {offset + 1}–{Math.min(offset + 100, page.total)} of {page.total}
                  </span>
                  <button
                    type="button"
                    className="button secondary compact"
                    disabled={offset + 100 >= page.total}
                    onClick={() => setOffset(offset + 100)}
                  >
                    Next
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            <p className="field-hint">Loading…</p>
          )
        ) : null}
      </div>
      <button className="button secondary compact" onClick={() => setOpen(!open)}>
        {open ? 'Hide' : 'Show'}
      </button>
    </div>
  )
}

const titleLabel = (failure: { title: { kind: string; tmdbId: number } }) =>
  `TMDB ${failure.title.kind === 'movie' ? 'film' : 'series'} ${failure.title.tmdbId}`

function UnreadableTitle({
  view,
  failure,
  onRetry,
  onChange,
  onContinue,
}: {
  view: SeerrMigrationView
  failure: SeerrReadFailure
  onRetry: () => void
  onChange: (view: SeerrMigrationView) => void
  onContinue: (view: SeerrMigrationView) => void
}) {
  const app = useApp()
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const serverError = failure.kind === 'server-error'
  const leaveOut = async () => {
    setBusy(true)
    setError('')
    try {
      const result = await app.request<{ migration: SeerrMigrationView }>(
        `${PATH}/migrations/${view.id}/titles/${failure.title.kind}/${failure.title.tmdbId}/unavailable`,
        {
          method: 'POST',
          body: JSON.stringify({ acknowledge: true, revision: failure.revision }),
        },
      )
      onContinue(result.migration)
    } catch (e) {
      setError((e as Error).message)
      try {
        onChange(await app.request<SeerrMigrationView>(`${PATH}/migrations/${view.id}`))
      } catch {}
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="setting-row" role="alert">
      <div>
        <h3>Seerr can’t describe one title</h3>
        <p>
          {serverError
            ? `Seerr answered with a server error for ${titleLabel(failure)} ${plural(failure.serverErrors, 'time')} in a row, last at ${local(failure.lastAt)}.`
            : `Seerr’s last answer for ${titleLabel(failure)} was not a server error, so it can only be tried again.`}{' '}
          {plural(failure.requests, 'Seerr request')} {failure.requests === 1 ? 'asks' : 'ask'} for
          it. Try again first; if Seerr keeps failing, you can continue without this title. Its
          requests are then listed as not added, nothing is invented for it, and a later move tries
          it again.
        </p>
        {failure.canContinueWithout ? (
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
            />{' '}
            Leave out {titleLabel(failure)} and list its requests as not added
          </label>
        ) : null}
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="toggle-row">
          <button className="button primary compact" disabled={busy} onClick={onRetry}>
            Try again
          </button>
          {failure.canContinueWithout ? (
            <button
              className="button secondary compact"
              disabled={busy || !acknowledged}
              onClick={() => void leaveOut()}
            >
              {busy ? 'Saving…' : 'Continue without this title'}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
