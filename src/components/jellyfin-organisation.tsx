import { useEffect, useRef, useState } from 'react'
import { ListVideo } from 'lucide-react'
import { ApiError, useApp, useData } from '../lib/client'
import {
  APPLIED_OUTCOME_TEXT,
  JELLYFIN_ORGANISATION_PATH as PATH,
  MEMBER_OUTCOME_TEXT,
  PLAN_OUTCOME_TEXT,
  type OrganisationGroup,
  type OrganisationMember,
  type OrganisationPerson,
  type OrganisationPlan,
  type OrganisationProfileChoice,
  type OrganisationStatus,
  type OrganisationStepResult,
  type OrganisationView,
} from '../lib/jellyfin-organisation'
import { useNativeAdmin } from './media-keep'

const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const running = (view: OrganisationView) => view.state === 'inventory' || view.state === 'applying'

export function JellyfinOrganisationSection() {
  const admin = useNativeAdmin(),
    app = useApp(),
    profile = app.profile
  if (!admin || !profile || profile.ageLimit != null) return null
  return <JellyfinOrganisation key={profile.id} />
}

function JellyfinOrganisation() {
  const app = useApp()
  const status = useData<OrganisationStatus>('jellyfin-organisation', PATH)
  const [view, setView] = useState<OrganisationView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const data = status.data
  const current = view ?? data?.active ?? null
  const start = async () => {
    setBusy(true)
    setError('')
    try {
      setView(await app.request<OrganisationView>(`${PATH}/runs`, { method: 'POST', body: '{}' }))
      void status.refetch()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="settings-section jellyfin-migration jellyfin-organisation">
      <div className="settings-section-title">
        <ListVideo size={21} />
        <h2>Collections and playlists from Jellyfin</h2>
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
              <h3>Jellyfin is not connected</h3>
              <p>
                {data.configuration.state === 'invalid'
                  ? data.configuration.problem
                  : 'Connect the Jellyfin import in the server settings first.'}
              </p>
            </div>
            <span className="setting-badge neutral">Not connected</span>
          </div>
        ) : current ? (
          <ActiveRun
            key={current.id}
            initial={current}
            profiles={data.profiles}
            onChange={setView}
            onFinished={() => void status.refetch()}
            onClose={() => {
              setView(null)
              void status.refetch()
            }}
          />
        ) : (
          <div className="setting-row">
            <div>
              <h3>Bring collections and video playlists across</h3>
              <p>
                Lantern reads each person’s Jellyfin collections and playlists without changing
                Jellyfin, and matches entries only to titles and episodes that Move from Jellyfin
                already matched exactly. Nothing changes until you review and confirm.
              </p>
              {error ? (
                <p className="form-error" role="alert">
                  {error}
                </p>
              ) : null}
            </div>
            <button className="button primary compact" disabled={busy} onClick={() => void start()}>
              {busy ? 'Contacting Jellyfin…' : 'Start'}
            </button>
          </div>
        )}
      </div>
    </section>
  )
}

function ActiveRun({
  initial,
  profiles,
  onChange,
  onFinished,
  onClose,
}: {
  initial: OrganisationView
  profiles: OrganisationProfileChoice[]
  onChange: (view: OrganisationView) => void
  onFinished: () => void
  onClose: () => void
}) {
  const app = useApp()
  const [view, setLocal] = useState(initial)
  const [working, setWorking] = useState(false)
  const [message, setMessage] = useState('')
  const [revision, setRevision] = useState(0)
  const stop = useRef(false)
  const set = (next: OrganisationView) => {
    setLocal(next)
    onChange(next)
    setRevision((n) => n + 1)
  }
  const fetchView = () => app.request<OrganisationView>(`${PATH}/runs/${view.id}`)
  const run = async (from: OrganisationView = view) => {
    stop.current = false
    setWorking(true)
    setMessage('')
    let latest = from
    let retries = 0
    while (!stop.current && running(latest)) {
      try {
        const result = await app.request<OrganisationStepResult>(
          `${PATH}/runs/${latest.id}/steps`,
          {
            method: 'POST',
            body: JSON.stringify({ step: latest.step + 1 }),
          },
        )
        latest = result.run
        retries = 0
        set(latest)
      } catch (e) {
        if (uncertain(e) && retries < 3) {
          retries++
          try {
            latest = await fetchView()
            set(latest)
          } catch {
            await new Promise((r) => setTimeout(r, 1000 * retries))
          }
          continue
        }
        if (e instanceof ApiError && e.status === 409) {
          try {
            latest = await fetchView()
            set(latest)
          } catch {
            setMessage((e as Error).message)
            break
          }
          if (running(latest)) {
            setMessage((e as Error).message)
            break
          }
          continue
        }
        setMessage(
          uncertain(e)
            ? 'Lantern did not answer. Continue to pick up exactly where it stopped.'
            : (e as Error).message,
        )
        break
      }
    }
    setWorking(false)
    if (!running(latest) && latest.state !== 'review') onFinished()
  }
  useEffect(() => {
    if (running(initial)) void run(initial)
    return () => {
      stop.current = true
    }
  }, [])
  const post = async (path: string, body: unknown) => {
    setMessage('')
    try {
      const next = await app.request<OrganisationView | { run: OrganisationView }>(
        `${PATH}/runs/${view.id}/${path}`,
        { method: 'POST', body: JSON.stringify(body) },
      )
      const updated = 'run' in next ? next.run : next
      set(updated)
      return updated
    } catch (e) {
      setMessage((e as Error).message)
      return null
    }
  }
  const s = view.summary
  return (
    <>
      <div className="setting-row" role="status">
        <div>
          <h3>
            {view.state === 'inventory'
              ? 'Reading Jellyfin'
              : view.state === 'review'
                ? 'Review before anything changes'
                : view.state === 'applying'
                  ? 'Moving the reviewed collections and playlists'
                  : view.state === 'completed'
                    ? 'Collections and playlists moved'
                    : view.state === 'cancelled'
                      ? 'Move cancelled'
                      : 'This move can no longer continue'}
          </h3>
          <p>
            {view.server.name}
            {view.server.version ? ` ${view.server.version}` : ''} ·{' '}
            {plural(s.collections, 'collection')} and {plural(s.playlists, 'playlist')} found
          </p>
          {running(view) ? (
            <p className="field-hint">
              {view.progress.label}
              {view.progress.total != null
                ? ` · ${view.progress.done} of ${view.progress.total}`
                : ''}
              {working ? '' : ' · paused, it continues exactly where it stopped'}
            </p>
          ) : null}
          {view.problem ? <p className="form-error">{view.problem}</p> : null}
          {message ? (
            <p className="form-error" role="alert">
              {message}
            </p>
          ) : null}
        </div>
        {running(view) ? (
          working ? (
            <button className="button secondary compact" onClick={() => (stop.current = true)}>
              Pause
            </button>
          ) : (
            <button className="button primary compact" onClick={() => void run()}>
              Continue
            </button>
          )
        ) : null}
        {running(view) || view.state === 'review' ? (
          <button
            className="button secondary compact"
            disabled={working}
            onClick={() => {
              stop.current = true
              void post('cancel', {}).then(() => onFinished())
            }}
          >
            Cancel move
          </button>
        ) : (
          <button className="button secondary compact" onClick={onClose}>
            Done
          </button>
        )}
      </div>
      {view.state === 'review' ? (
        <People
          view={view}
          profiles={profiles}
          onDecide={(person, decision) => void post(`people/${person.ref}`, { decision })}
        />
      ) : null}
      {view.state !== 'inventory' ? (
        <Groups
          view={view}
          revision={revision}
          onChoose={(group, plan, decision) =>
            void post(`groups/${group.ref}/plans/${plan.personRef}`, { decision })
          }
        />
      ) : null}
      {view.state === 'review' ? <Confirm view={view} post={post} onApply={run} /> : null}
    </>
  )
}

function People({
  view,
  profiles,
  onDecide,
}: {
  view: OrganisationView
  profiles: OrganisationProfileChoice[]
  onDecide: (person: OrganisationPerson, decision: OrganisationPerson['decision']) => void
}) {
  return (
    <div className="setting-row">
      <div>
        <h3>Who receives what</h3>
        <p className="field-hint">
          People moved by Move from Jellyfin keep their profile. Everyone else is left out unless
          you choose a profile. Names are never matched.
        </p>
        <ul className="jellyfin-migration-people">
          {view.people.map((person) => {
            const value =
              person.decision.kind === 'profile'
                ? `profile:${person.decision.profileId}`
                : person.decision.kind
            return (
              <li key={person.ref} className="jellyfin-migration-person">
                <strong>
                  {person.sourceName}
                  {person.disabledInSource ? ' (disabled in Jellyfin)' : ''}
                </strong>
                <label>
                  Receives in Lantern{' '}
                  <select
                    value={value}
                    aria-label={`Lantern profile for ${person.sourceName}`}
                    onChange={(e) => {
                      const chosen = e.target.value
                      onDecide(
                        person,
                        chosen === 'binding' || chosen === 'skip'
                          ? { kind: chosen }
                          : { kind: 'profile', profileId: chosen.slice('profile:'.length) },
                      )
                    }}
                  >
                    <option value="skip">Nobody</option>
                    {person.boundProfileId ? (
                      <option value="binding">Their moved profile</option>
                    ) : null}
                    {profiles
                      .filter((p) => !p.boundSourceUser)
                      .map((p) => (
                        <option key={p.id} value={`profile:${p.id}`}>
                          {p.name} · {p.householdName}
                          {p.ageLimit != null ? ` · up to ${p.ageLimit}` : ''}
                        </option>
                      ))}
                  </select>
                </label>
                <span className="field-hint">
                  {person.target
                    ? `${person.target.profileName} · ${person.target.householdName}`
                    : 'Not moved'}
                </span>
                {person.problem ? <span className="form-error">{person.problem}</span> : null}
              </li>
            )
          })}
        </ul>
      </div>
    </div>
  )
}

function Groups({
  view,
  revision,
  onChoose,
}: {
  view: OrganisationView
  revision: number
  onChoose: (group: OrganisationGroup, plan: OrganisationPlan, decision: 'import' | 'skip') => void
}) {
  const app = useApp()
  const [groups, setGroups] = useState<OrganisationGroup[] | null>(null)
  const [total, setTotal] = useState(0)
  const [error, setError] = useState('')
  const load = async (offset: number) => {
    try {
      const page = await app.request<{ total: number; groups: OrganisationGroup[] }>(
        `${PATH}/runs/${view.id}/groups?offset=${offset}`,
      )
      setTotal(page.total)
      setGroups((all) => (offset ? [...(all ?? []), ...page.groups] : page.groups))
    } catch (e) {
      setError((e as Error).message)
    }
  }
  useEffect(() => {
    void load(0)
  }, [revision])
  const review = view.state === 'review'
  return (
    <div className="setting-row">
      <div className="jellyfin-migration-items">
        <h3>Collections and playlists</h3>
        {error ? <p className="form-error">{error}</p> : null}
        {!groups ? <p className="field-hint">Loading…</p> : null}
        {groups && !groups.length ? (
          <p className="field-hint">Nobody has a collection or playlist in Jellyfin.</p>
        ) : null}
        <ul className="jellyfin-migration-people">
          {groups?.map((group) => (
            <li key={group.ref} className="jellyfin-migration-person">
              <strong>
                {group.name} · {group.kind === 'collection' ? 'collection' : 'playlist'}
                {group.kind === 'playlist' && group.mediaType !== 'Video'
                  ? ` · ${group.mediaType.toLowerCase()}`
                  : ''}
              </strong>
              <span className="field-hint">
                {group.kind === 'collection'
                  ? `Seen by ${plural(group.audience, 'person', 'people')} in Jellyfin`
                  : group.audience > 1
                    ? `Shared with ${plural(group.audience, 'person', 'people')} in Jellyfin`
                    : 'One person’s playlist in Jellyfin'}
              </span>
              <ul className="jellyfin-migration-counts">
                {group.plans.map((plan) => (
                  <PlanRow
                    key={`${plan.personRef}:${revision}`}
                    runId={view.id}
                    group={group}
                    plan={plan}
                    review={review}
                    onChoose={(decision) => onChoose(group, plan, decision)}
                  />
                ))}
              </ul>
            </li>
          ))}
        </ul>
        {groups && groups.length < total ? (
          <button className="text-button" onClick={() => void load(groups.length)}>
            Show more
          </button>
        ) : null}
      </div>
    </div>
  )
}

function PlanRow({
  runId,
  group,
  plan,
  review,
  onChoose,
}: {
  runId: string
  group: OrganisationGroup
  plan: OrganisationPlan
  review: boolean
  onChoose: (decision: 'import' | 'skip') => void
}) {
  const app = useApp()
  const [members, setMembers] = useState<OrganisationMember[] | null>(null)
  const m = plan.members
  const changes = plan.outcome === 'create' || plan.outcome === 'update'
  const show = async () => {
    if (members) return setMembers(null)
    const page = await app.request<{ members: OrganisationMember[] }>(
      `${PATH}/runs/${runId}/groups/${group.ref}/members?person=${plan.personRef}`,
    )
    setMembers(page.members)
  }
  const movable = ![
    'no-target',
    'profile-unavailable',
    'unsupported-media',
    'too-large-in-jellyfin',
    'changed-while-reading',
    'removed-in-lantern',
    'archived-in-lantern',
  ].includes(plan.outcome)
  return (
    <li>
      {review && movable ? (
        <label className="collection-choice">
          <input
            type="checkbox"
            checked={plan.decision === 'import'}
            onChange={(e) => onChoose(e.target.checked ? 'import' : 'skip')}
          />
          <strong>Move to {plan.personName}</strong>
        </label>
      ) : (
        <strong>{plan.personName}</strong>
      )}
      <span className="field-hint">
        {' '}
        {plan.applied ? APPLIED_OUTCOME_TEXT[plan.applied] : PLAN_OUTCOME_TEXT[plan.outcome]}
        {plan.appliedReason ? ` (${plan.appliedReason})` : ''}
        {plan.nativeName && (plan.applied ? plan.nativeId : changes)
          ? ` as “${plan.nativeName}”`
          : ''}
        {' · '}
        {plan.added != null
          ? `${plural(plan.added, 'entry', 'entries')} added`
          : `${plural(m.attach, 'entry', 'entries')} ${changes ? 'to add' : 'matched'}`}
        {plan.added == null && m.kept ? `, ${m.kept} already there` : ''}
        {m.hidden ? `, ${m.hidden} hidden for this profile` : ''}
        {m.refused ? `, ${m.refused} not moved` : ''}
        {m.removedInLantern ? `, ${m.removedInLantern} removed in Lantern` : ''}{' '}
      </span>
      <button className="text-button" onClick={() => void show()} aria-expanded={!!members}>
        {members ? 'Hide entries' : 'Show entries'}
      </button>
      {members ? (
        <ol>
          {members.map((member) => (
            <li key={member.entryKey}>
              {member.name || 'Untitled'}
              {member.detail ? ` (${member.detail})` : ''} — {MEMBER_OUTCOME_TEXT[member.outcome]}
            </li>
          ))}
        </ol>
      ) : null}
    </li>
  )
}

function Confirm({
  view,
  post,
  onApply,
}: {
  view: OrganisationView
  post: (path: string, body: unknown) => Promise<OrganisationView | null>
  onApply: (view: OrganisationView) => Promise<void>
}) {
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState(false)
  const s = view.summary
  return (
    <div className="setting-row">
      <div>
        <ul className="jellyfin-migration-counts">
          <li>
            {plural(s.create, 'new collection or playlist', 'new collections or playlists')},{' '}
            {plural(s.update, 'existing one', 'existing ones')} getting new entries,{' '}
            {plural(s.attachMembers, 'entry', 'entries')} to add
          </li>
          <li>
            {s.refused} cannot move, {s.skipped} not chosen and{' '}
            {plural(s.refusedMembers, 'entry', 'entries')} not moved, as listed above
          </li>
          {view.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
          {view.limits.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
        {view.blockers.length ? (
          <ul className="form-error">
            {view.blockers.map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
        ) : (
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
            />{' '}
            I reviewed who receives each collection and playlist. Move exactly this.
          </label>
        )}
      </div>
      <button
        className="button primary compact"
        disabled={busy || !acknowledged || !view.canConfirm}
        onClick={async () => {
          setBusy(true)
          const next = await post('confirm', { digest: view.digest, acknowledge: true })
          setBusy(false)
          if (next) await onApply(next)
        }}
      >
        Confirm and move
      </button>
    </div>
  )
}
