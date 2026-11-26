import { useEffect, useRef, useState } from 'react'
import { ArrowRightLeft } from 'lucide-react'
import { ApiError, useApp, useData } from '../lib/client'
import {
  ACKNOWLEDGED_WARNINGS,
  JELLYFIN_MIGRATION_PATH as PATH,
  itemMatchText,
  jellyfinLimitText,
  userWarningText,
  type ItemMatch,
  type MigrationItem,
  type MigrationOptions,
  type MigrationReport,
  type MigrationStatus,
  type MigrationStepResult,
  type LibraryScopePlan,
  type MigrationUser,
  type MigrationView,
  type NativeProfileChoice,
  type UserDecision,
} from '../lib/jellyfin-migration'
import { useNativeAdmin } from './media-keep'
import { SeriesConsolidation } from './title-consolidation'
import { EpisodeAttachment } from './source-episode-attachment'
import { AccountSetupLinks } from './account-setup'

const local = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export function JellyfinMigrationSection() {
  const admin = useNativeAdmin(),
    app = useApp(),
    profile = app.profile
  if (!admin || !profile || profile.ageLimit != null) return null
  return <JellyfinMigration key={profile.id} />
}

function JellyfinMigration() {
  const status = useData<MigrationStatus>('jellyfin-migration', PATH)
  const [view, setView] = useState<MigrationView | null>(null)
  const [error, setError] = useState('')
  const data = status.data
  const current = view ?? data?.active ?? null
  return (
    <section className="settings-section jellyfin-migration">
      <div className="settings-section-title">
        <ArrowRightLeft size={21} />
        <h2>Move from Jellyfin</h2>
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
                  : 'Lantern can bring people, their watched and resume state, favourites, titles’ details, artwork and subtitles across from Jellyfin, using the files you already have. Connect the Jellyfin import in the server settings first.'}
              </p>
            </div>
            <span className="setting-badge neutral">Not connected</span>
          </div>
        ) : current ? (
          <ActiveMigration
            key={current.id}
            status={data}
            initial={current}
            onChange={setView}
            onFinished={() => void status.refetch()}
          />
        ) : (
          <StartMigration
            status={data}
            onStarted={(started) => {
              setView(started)
              void status.refetch()
            }}
          />
        )}
        {data && !current && data.recent.length ? (
          <RecentMigrations status={data} onOpen={setView} />
        ) : null}
        {data?.activations.some((a) => a.waiting) ? (
          <Activations status={data} onChange={() => void status.refetch()} onError={setError} />
        ) : null}
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </section>
  )
}

function StartMigration({
  status,
  onStarted,
}: {
  status: MigrationStatus
  onStarted: (view: MigrationView) => void
}) {
  const app = useApp()
  const libraries = status.configuration.state === 'ready' ? status.configuration.libraries : []
  const [chosen, setChosen] = useState<string[]>(
    libraries.filter((l) => l.online).map((l) => l.library),
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const start = async () => {
    setBusy(true)
    setError('')
    try {
      onStarted(
        await app.request<MigrationView>(`${PATH}/migrations`, {
          method: 'POST',
          body: JSON.stringify({ libraries: chosen, classification: true }),
        }),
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
        <h3>Bring your Jellyfin setup across</h3>
        <p>
          Lantern reads Jellyfin without changing it and matches each item to the same file in your
          libraries. Nothing is copied or downloaded, and nothing changes until you review and
          confirm.
        </p>
        <div className="toggle-row" role="group" aria-label="Libraries to include">
          {libraries.map((library) => (
            <label key={library.library}>
              <input
                type="checkbox"
                disabled={!library.online}
                checked={chosen.includes(library.library)}
                onChange={(e) =>
                  setChosen((all) =>
                    e.target.checked
                      ? [...all, library.library]
                      : all.filter((l) => l !== library.library),
                  )
                }
              />{' '}
              {library.name}
              {library.online ? '' : ' (offline)'}
            </label>
          ))}
        </div>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
      <button
        className="button primary compact"
        disabled={busy || chosen.length === 0}
        onClick={() => void start()}
      >
        {busy ? 'Contacting Jellyfin…' : 'Start'}
      </button>
    </div>
  )
}

function ActiveMigration({
  status,
  initial,
  onChange,
  onFinished,
}: {
  status: MigrationStatus
  initial: MigrationView
  onChange: (view: MigrationView | null) => void
  onFinished: () => void
}) {
  const app = useApp()
  const [view, setLocal] = useState(initial)
  const [running, setRunning] = useState(false)
  const [message, setMessage] = useState('')
  const stop = useRef(false)
  const set = (next: MigrationView) => {
    setLocal(next)
    onChange(next)
  }
  const fetchView = () => app.request<MigrationView>(`${PATH}/migrations/${view.id}`)
  const run = async (from: MigrationView = view) => {
    stop.current = false
    setRunning(true)
    setMessage('')
    let latest = from
    let retries = 0
    while (!stop.current && (latest.state === 'inventory' || latest.state === 'applying')) {
      try {
        const result = await app.request<MigrationStepResult>(
          `${PATH}/migrations/${latest.id}/steps`,
          {
            method: 'POST',
            body: JSON.stringify({ step: latest.step + 1 }),
          },
        )
        latest = result.migration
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
          if (latest.state === 'inventory' || latest.state === 'applying') {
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
    setRunning(false)
    if (latest.state === 'completed' || latest.state === 'cancelled' || latest.state === 'stale')
      onFinished()
  }
  useEffect(() => {
    if (initial.state === 'inventory' && initial.step === 0) void run(initial)
    return () => {
      stop.current = true
    }
  }, [])
  const cancel = async () => {
    stop.current = true
    try {
      set(
        await app.request<MigrationView>(`${PATH}/migrations/${view.id}/cancel`, {
          method: 'POST',
          body: '{}',
        }),
      )
      onFinished()
    } catch (e) {
      setMessage((e as Error).message)
    }
  }
  const working = view.state === 'inventory' || view.state === 'applying'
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
                  ? 'Applying the reviewed migration'
                  : view.state === 'completed'
                    ? 'Migration finished'
                    : view.state === 'cancelled'
                      ? 'Migration cancelled'
                      : 'This migration can no longer continue'}
          </h3>
          <p>
            {view.server.name}
            {view.server.version ? ` ${view.server.version}` : ''} ·{' '}
            {view.libraries.map((l) => l.name).join(', ')} · started {local(view.createdAt)}
          </p>
          {working ? (
            <p className="field-hint">
              {view.progress.label}
              {view.progress.total != null
                ? ` · ${view.progress.done} of ${view.progress.total}`
                : ` · ${plural(view.progress.done, 'item')} so far`}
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
            Cancel migration
          </button>
        ) : null}
      </div>
      {view.state !== 'inventory' ? <Coverage view={view} /> : null}
      {view.state === 'review' ? (
        <Review
          status={status}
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
              You can run the migration again later; anything already moved is kept and only newer
              Jellyfin state is taken.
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

const MATCH_ORDER: ItemMatch[] = [
  'exact',
  'grouped',
  'review',
  'conflict',
  'changed',
  'unavailable',
  'unmatched',
  'outside',
]

function Coverage({ view }: { view: MigrationView }) {
  const [shown, setShown] = useState<ItemMatch | null>(null)
  const s = view.summary
  return (
    <div className="setting-row">
      <div>
        <h3>What Lantern found</h3>
        <p>
          {plural(s.byKind.movie, 'film')}, {plural(s.byKind.series, 'series', 'series')} and{' '}
          {plural(s.byKind.episode, 'episode')} in Jellyfin.
        </p>
        <ul className="jellyfin-migration-counts">
          {MATCH_ORDER.filter((m) => s.matches[m]).map((m) => (
            <li key={m}>
              <button
                type="button"
                className="text-button"
                onClick={() => setShown(shown === m ? null : m)}
              >
                {s.matches[m]} · {itemMatchText[m]}
              </button>
            </li>
          ))}
        </ul>
        {view.state !== 'review' ? (
          <p className="field-hint">
            Applied {s.outcomes.applied} · changed in Jellyfin since the review{' '}
            {s.outcomes['source-changed']} · skipped {s.outcomes.skipped} · waiting{' '}
            {s.outcomes.pending}
          </p>
        ) : null}
        {s.taste ? (
          <p className="field-hint">
            Likes and dislikes: added or updated {s.taste.applied} · removed because Jellyfin
            cleared them {s.taste.withdrawn} · already in Lantern {s.taste.already} · kept as they
            are in Lantern {s.taste.kept} · favourite and disliked in Jellyfin {s.taste.conflict} ·
            not brought across {s.taste.skipped} · waiting {s.taste.pending}
          </p>
        ) : null}
        {shown ? <ItemList migrationId={view.id} match={shown} /> : null}
      </div>
    </div>
  )
}

function ItemList({ migrationId, match }: { migrationId: string; match: ItemMatch }) {
  const app = useApp()
  const [offset, setOffset] = useState(0)
  const [page, setPage] = useState<{ total: number; items: MigrationItem[] } | null>(null)
  useEffect(() => {
    let live = true
    void app
      .request<{ total: number; items: MigrationItem[] }>(
        `${PATH}/migrations/${migrationId}/items?match=${match}&offset=${offset}`,
      )
      .then((value) => live && setPage(value))
      .catch(() => live && setPage({ total: 0, items: [] }))
    return () => {
      live = false
    }
  }, [migrationId, match, offset])
  if (!page) return <p className="field-hint">Loading…</p>
  return (
    <div className="jellyfin-migration-items">
      {match === 'unmatched' ? (
        <EpisodeAttachment migrationId={migrationId} items={page.items} />
      ) : null}
      <ul>
        {page.items.map((item) => (
          <li key={item.ref}>
            <strong>
              {item.kind === 'episode'
                ? `${item.seriesName ?? ''} S${item.season ?? '?'} E${item.episode ?? '?'}${item.episodeEnd ? `–${item.episodeEnd}` : ''} · ${item.name}`
                : item.name}
            </strong>
            {item.native ? (
              <span>
                {' '}
                → {item.native.titleName}
                {item.native.episode ? ` · ${item.native.episode}` : ''}
              </span>
            ) : null}
            {item.reason ? <p className="field-hint">{item.reason}</p> : null}
            {item.outcomeReason ? <p className="field-hint">{item.outcomeReason}</p> : null}
            {item.spans ? <SeriesConsolidation sourceName={item.name} spans={item.spans} /> : null}
          </li>
        ))}
      </ul>
      {page.total > 50 ? (
        <div className="toggle-row">
          <button
            type="button"
            className="button secondary compact"
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - 50))}
          >
            Previous
          </button>
          <span className="field-hint">
            {offset + 1}–{Math.min(offset + 50, page.total)} of {page.total}
          </span>
          <button
            type="button"
            className="button secondary compact"
            disabled={offset + 50 >= page.total}
            onClick={() => setOffset(offset + 50)}
          >
            Next
          </button>
        </div>
      ) : null}
    </div>
  )
}

const OPTION_TEXT: [keyof MigrationOptions, string][] = [
  ['details', 'Names, years, overviews and genres'],
  ['artwork', 'Posters, backdrops and episode pictures'],
  ['people', 'Cast, crew and other facts'],
  ['providerIds', 'TMDB, IMDb and TVDB numbers'],
  ['subtitles', 'Subtitles Jellyfin knows about'],
  ['viewing', 'Watched and resume state'],
  ['favourites', 'Favourites'],
  ['replaceOlderNative', 'Replace Lantern state when Jellyfin’s is newer'],
  ['classification', 'Age classifications where Lantern has none'],
]
const LIKES_OPTION: [keyof MigrationOptions, string] = [
  'likes',
  'Likes and dislikes where Lantern has none',
]

function Review({
  status,
  view,
  onChange,
  onConfirmed,
}: {
  status: MigrationStatus
  view: MigrationView
  onChange: (view: MigrationView) => void
  onConfirmed: (view: MigrationView) => void
}) {
  const app = useApp()
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const s = view.summary
  const libraryNames = new Map(
    view.libraryAssociations.flatMap((a) => a.nativeLibraries.map((n) => [n.id, n.name] as const)),
  )
  const post = async (path: string, body: unknown) => {
    setBusy(true)
    setError('')
    try {
      onChange(
        await app.request<MigrationView>(`${PATH}/migrations/${view.id}/${path}`, {
          method: 'POST',
          body: JSON.stringify(body),
        }),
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
      const result = await app.request<{ migration: MigrationView }>(
        `${PATH}/migrations/${view.id}/confirm`,
        {
          method: 'POST',
          body: JSON.stringify({ digest: view.digest, acknowledge: true }),
        },
      )
      onConfirmed(result.migration)
    } catch (e) {
      if (uncertain(e)) {
        try {
          const latest = await app.request<MigrationView>(`${PATH}/migrations/${view.id}`)
          if (latest.state === 'applying') onConfirmed(latest)
          else onChange(latest)
        } catch {
          setError('Lantern did not answer. Confirm again; the same review is never applied twice.')
        }
      } else setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <div className="setting-row">
        <div>
          <h3>What will change</h3>
          <ul className="jellyfin-migration-counts">
            <li>{plural(s.planned.details, 'title')} get Jellyfin’s names, overviews or genres</li>
            <li>
              {plural(s.planned.artwork, 'title')} get posters or backdrops;{' '}
              {plural(s.planned.stills, 'episode picture')}
            </li>
            <li>{plural(s.planned.people, 'title')} get cast, crew and facts</li>
            <li>{plural(s.planned.providerIds, 'title')} get TMDB, IMDb or TVDB numbers</li>
            {s.classificationCountry ? (
              <li>
                {plural(s.planned.classified ?? 0, 'title')} get an age classification from
                Jellyfin’s {s.classificationCountry} rating
              </li>
            ) : null}
            <li>
              Subtitles: {s.planned.subtitlesLocal} next to your files, {s.planned.subtitlesCopy}{' '}
              copied from Jellyfin’s storage, {s.planned.subtitlesNative} already in Lantern,{' '}
              {s.planned.subtitlesUnsupported} in formats Lantern cannot play
            </li>
            <li>
              {plural(s.planned.viewing, 'watched or resume entry', 'watched or resume entries')}{' '}
              and {plural(s.planned.favourites, 'favourite')} for the people you choose
            </li>
            {s.planned.taste ? (
              <li>
                {plural(s.planned.taste.like, 'like')} and{' '}
                {plural(s.planned.taste.dislike, 'dislike')} for the people you choose
                {s.planned.taste.withdraw
                  ? `; ${plural(s.planned.taste.withdraw, 'like or dislike', 'likes or dislikes')} an earlier move added ${s.planned.taste.withdraw === 1 ? 'is' : 'are'} removed because Jellyfin cleared ${s.planned.taste.withdraw === 1 ? 'it' : 'them'}`
                  : ''}
              </li>
            ) : null}
          </ul>
          {s.planned.taste ? (
            <p className="field-hint">
              Likes and dislikes only fill gaps. Anything a person already liked, disliked, hid or
              made a favourite in Lantern stays as it is, and a later move only changes the ones it
              added itself. {s.planned.taste.kept} kept as they are in Lantern ·{' '}
              {s.planned.taste.contradictions} both a favourite and disliked in Jellyfin, left alone
              · {s.planned.taste.unsupported} episode or unmatched, not brought across.
            </p>
          ) : null}
          {s.planned.keptNative ? (
            <p className="field-hint">
              {s.planned.keptNative === 1 ? '1 title keeps' : `${s.planned.keptNative} titles keep`}{' '}
              details you changed in Lantern.
            </p>
          ) : null}
          {s.unclassifiedRatings?.length ? (
            <div className="field-hint">
              <p>
                These titles stay unclassified, so age-limited profiles do not see them until you
                classify them in Lantern:
              </p>
              <ul>
                {s.unclassifiedRatings.map((rating) => (
                  <li key={rating.label}>
                    {rating.label} · {plural(rating.titles, 'title')} ·{' '}
                    {rating.reason === 'other-country'
                      ? `not a ${s.classificationCountry} rating`
                      : `not an explicit ${s.classificationCountry} age`}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {s.withdrawnRatings?.length ? (
            <div className="field-hint">
              <p>
                {plural(s.planned.declassified ?? 0, 'title')} lose the age classification an
                earlier migration took from Jellyfin, because Jellyfin no longer gives an explicit{' '}
                {s.classificationCountry} age; age-limited profiles stop seeing them:
              </p>
              <ul>
                {s.withdrawnRatings.map((rating) => (
                  <li key={rating.label || 'missing'}>
                    {rating.label || 'No rating'} · {plural(rating.titles, 'title')}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {s.planned.conflictsState ? (
            <p className="field-hint">
              {plural(s.planned.conflictsState, 'item')} already have Lantern progress; it is kept
              unless Jellyfin’s is newer and you allow replacing it.
            </p>
          ) : null}
          <div className="toggle-row" role="group" aria-label="What to bring across">
            {(view.likesAvailable ? [...OPTION_TEXT, LIKES_OPTION] : OPTION_TEXT).map(
              ([key, label]) => (
                <label key={key}>
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={!!view.options[key]}
                    onChange={(e) =>
                      void post('options', {
                        options: { ...view.options, [key]: e.target.checked },
                      })
                    }
                  />{' '}
                  {label}
                </label>
              ),
            )}
          </div>
        </div>
      </div>
      <div className="setting-row">
        <div>
          <h3>Libraries</h3>
          <p>
            Each Jellyfin library is matched to the Lantern libraries whose folders it shares, as
            set up for this connection. People keep only the libraries they could see in Jellyfin.
          </p>
          <ul className="jellyfin-migration-counts">
            {view.libraryAssociations.map((a) => (
              <li key={a.sourceRef}>
                {a.sourceName} →{' '}
                {a.nativeLibraries.length
                  ? a.nativeLibraries.map((n) => n.name).join(', ')
                  : 'not in Lantern'}
              </li>
            ))}
          </ul>
        </div>
      </div>
      <div className="setting-row">
        <div>
          <h3>People</h3>
          <p>
            Each Jellyfin user is a separate person. Choose who they are in Lantern. Nobody is
            matched by name, and Jellyfin passwords are never copied: a new household waits until
            its person signs in once with their Jellyfin password.
          </p>
          <ul className="jellyfin-migration-people">
            {view.users.map((user) => (
              <PersonRow
                key={user.ref}
                user={user}
                profiles={status.profiles}
                households={status.households}
                libraryNames={libraryNames}
                disabled={busy}
                onDecide={(decision) => void post(`users/${user.ref}`, { decision })}
              />
            ))}
          </ul>
        </div>
      </div>
      <div className="setting-row">
        <div>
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
              I reviewed {plural(s.matches.exact, 'exact match', 'exact matches')} and the people
              above. Apply exactly this.
            </label>
          )}
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <button
          className="button primary compact"
          disabled={!view.canConfirm || !acknowledged || busy}
          onClick={() => void confirm()}
        >
          Apply migration
        </button>
      </div>
    </>
  )
}

function decisionValue(decision: UserDecision) {
  return decision.kind === 'profile'
    ? `profile:${decision.profileId}`
    : decision.kind === 'new-profile'
      ? `new-profile:${decision.accountId}`
      : decision.kind
}

function libraryScopeText(scope: LibraryScopePlan, names: Map<string, string>) {
  const list = (ids: string[]) => ids.map((id) => names.get(id) ?? id).join(', ')
  switch (scope.outcome) {
    case 'unrestricted':
      return 'Libraries: every library, as in Jellyfin.'
    case 'preserved':
      return `Libraries: only ${list(scope.libraries)}, as in Jellyfin.`
    case 'deny-all':
      return `Libraries: none, as in Jellyfin.${scope.unknownSources ? ' Their Jellyfin libraries are not in Lantern.' : ''}`
    case 'unknown-policy':
      return 'Libraries: none, because Jellyfin did not say which libraries this person may see.'
    case 'narrowed':
      return `Libraries: ${scope.libraries.length ? `only ${list(scope.libraries)}` : 'none'}. ${scope.narrowed
        .map((n) => `${n.name} stays hidden because it also holds ${n.sharedWith.join(', ')}.`)
        .join(' ')}`
    case 'broadened':
      return 'Libraries: every library, as you chose.'
    case 'kept-native':
      return scope.mode === 'unrestricted'
        ? 'Libraries: every library, as already set in Lantern.'
        : `Libraries: keeps the limits already set in Lantern (${list(scope.libraries) || 'none'}).`
  }
}

function PersonRow({
  user,
  profiles,
  households,
  libraryNames,
  disabled,
  onDecide,
}: {
  user: MigrationUser
  profiles: NativeProfileChoice[]
  households: MigrationStatus['households']
  libraryNames: Map<string, string>
  disabled: boolean
  onDecide: (decision: UserDecision) => void
}) {
  const [name, setName] = useState(
    user.decision.kind === 'new-profile' || user.decision.kind === 'new-household'
      ? user.decision.name
      : user.name,
  )
  const [username, setUsername] = useState(
    user.decision.kind === 'new-household' ? user.decision.username : user.name.toLowerCase(),
  )
  const acknowledge = 'acknowledge' in user.decision ? !!user.decision.acknowledge : false
  const broaden = user.decision.kind !== 'skip' && user.decision.libraries === 'broaden'
  const choose = (value: string, ack = acknowledge, everyLibrary = broaden) => {
    const libraries = everyLibrary ? ('broaden' as const) : undefined
    if (value === 'skip') onDecide({ kind: 'skip' })
    else if (value.startsWith('profile:'))
      onDecide({ kind: 'profile', profileId: value.slice(8), acknowledge: ack, libraries })
    else if (value.startsWith('new-profile:'))
      onDecide({
        kind: 'new-profile',
        accountId: value.slice(12),
        name: name.trim() || user.name,
        acknowledge: ack,
        libraries,
      })
    else
      onDecide({
        kind: 'new-household',
        username: username.trim(),
        name: name.trim() || user.name,
        acknowledge: ack,
        libraries,
      })
  }
  const value = decisionValue(user.decision)
  return (
    <li className="jellyfin-migration-person">
      <div>
        <strong>{user.name}</strong>
        <span className="field-hint">
          {' '}
          ·{' '}
          {plural(
            user.stateEntries,
            'watched, resume or favourite entry',
            'watched, resume or favourite entries',
          )}
          {user.ageLimit != null ? ` · ages up to ${user.ageLimit}` : ''}
          {user.activationWaiting ? ' · waiting for first sign-in' : ''}
        </span>
      </div>
      <select
        aria-label={`Who is ${user.name} in Lantern`}
        disabled={disabled}
        value={value}
        onChange={(e) => choose(e.target.value)}
      >
        <option value="skip">Don’t bring across</option>
        <optgroup label="An existing profile">
          {profiles.map((p) => (
            <option key={p.profileId} value={`profile:${p.profileId}`} disabled={p.disabled}>
              {p.name} · {p.accountName}
              {p.disabled ? ' (disabled)' : ''}
            </option>
          ))}
        </optgroup>
        <optgroup label="A new profile in a household">
          {households.map((h) => (
            <option key={h.accountId} value={`new-profile:${h.accountId}`}>
              New profile in {h.name}
            </option>
          ))}
        </optgroup>
        <option value="new-household">
          A new household (first sign-in with Jellyfin password)
        </option>
      </select>
      {user.decision.kind === 'new-profile' || user.decision.kind === 'new-household' ? (
        <div className="toggle-row">
          <label>
            Name{' '}
            <input
              value={name}
              maxLength={user.decision.kind === 'new-profile' ? 40 : 80}
              onChange={(e) => setName(e.target.value)}
              onBlur={() => choose(value)}
            />
          </label>
          {user.decision.kind === 'new-household' ? (
            <label>
              Lantern username{' '}
              <input
                value={username}
                maxLength={100}
                onChange={(e) => setUsername(e.target.value)}
                onBlur={() => choose(value)}
              />
            </label>
          ) : null}
        </div>
      ) : null}
      {user.decision.kind !== 'skip' && user.libraryScope ? (
        <p className="field-hint">{libraryScopeText(user.libraryScope, libraryNames)}</p>
      ) : null}
      {user.decision.kind !== 'skip' && user.ageTranslation.reason ? (
        <p className="field-hint">{user.ageTranslation.reason}</p>
      ) : null}
      {user.warnings.map((w) => (
        <p key={w} className="field-hint">
          {userWarningText[w]}
        </p>
      ))}
      {user.decision.kind !== 'skip' &&
      user.restrictedLibraries &&
      user.libraryScope?.outcome !== 'kept-native' ? (
        <label className="toggle-row">
          <input
            type="checkbox"
            disabled={disabled}
            checked={broaden}
            onChange={(e) => choose(value, acknowledge, e.target.checked)}
          />{' '}
          Let {user.name} see every library instead
        </label>
      ) : null}
      {user.decision.kind !== 'skip' &&
      user.warnings.some((w) => ACKNOWLEDGED_WARNINGS.includes(w)) ? (
        <label className="toggle-row">
          <input
            type="checkbox"
            disabled={disabled}
            checked={acknowledge}
            onChange={(e) => choose(value, e.target.checked)}
          />{' '}
          I accept this for {user.name}
        </label>
      ) : null}
      {user.decision.kind !== 'skip' && user.problem ? (
        <p className="form-error">{user.problem}</p>
      ) : null}
    </li>
  )
}

function Report({ view }: { view: MigrationView }) {
  const app = useApp()
  const [report, setReport] = useState<MigrationReport | null>(null)
  useEffect(() => {
    let live = true
    void app
      .request<MigrationReport>(`${PATH}/migrations/${view.id}/report`)
      .then((value) => live && setReport(value))
      .catch(() => live && setReport(null))
    return () => {
      live = false
    }
  }, [view.id, view.state])
  if (!report) return null
  return (
    <div className="setting-row">
      <div>
        <h3>Before you switch Jellyfin off</h3>
        {report.dependsOnJellyfin.length ? (
          <p>
            Still need Jellyfin to check their password at their first Lantern sign-in, unless they
            use a setup link:{' '}
            {report.dependsOnJellyfin.map((p) => `${p.accountName} (${p.username})`).join(', ')}.
          </p>
        ) : (
          <p>Nobody depends on Jellyfin to sign in.</p>
        )}
        {report.signsInWithProvider?.length ? (
          <p>
            Sign in with single sign-on instead of Jellyfin, while it stays enabled with the same
            provider; their Jellyfin activation stays unclaimed:{' '}
            {report.signsInWithProvider
              .map(
                (p) =>
                  `${p.accountName} (${p.username}, ${p.provider}${p.activation === 'needs-password' ? ', no Lantern password yet' : ''})`,
              )
              .join(', ')}
            .
          </p>
        ) : null}
        {report.needsPassword.length ? (
          <p className="form-error">
            Need a setup link or a Lantern password set in Access, because Jellyfin reported no
            password for them:{' '}
            {report.needsPassword.map((p) => `${p.accountName} (${p.username})`).join(', ')}.
          </p>
        ) : null}
        {report.policyGaps?.length ? (
          <div className="form-error">
            <p>Limits Lantern did not keep:</p>
            <ul>
              {report.policyGaps.map((gap) => (
                <li key={gap.name}>
                  {gap.profileName && gap.profileName !== gap.name
                    ? `${gap.name} (${gap.profileName})`
                    : gap.name}
                  :{' '}
                  {gap.evidence === 'legacy'
                    ? 'this move did not read their Jellyfin playback, live TV, recording and remote limits.'
                    : [
                        gap.notKept.length
                          ? `not kept: ${gap.notKept.map((l) => jellyfinLimitText[l]).join(', ')}`
                          : '',
                        gap.unread.length
                          ? `could not read: ${gap.unread.map((l) => jellyfinLimitText[l]).join(', ')}`
                          : '',
                      ]
                        .filter(Boolean)
                        .join('; ') + '.'}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <p className="field-hint">
          Subtitles: {report.subtitles.local} linked next to your files and{' '}
          {report.subtitles.copied} copied; {report.subtitles.unsupported} in formats Lantern cannot
          play. Cast photos: {report.castPhotos}.
        </p>
        <ul className="field-hint">
          {report.limits.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      </div>
    </div>
  )
}

function RecentMigrations({
  status,
  onOpen,
}: {
  status: MigrationStatus
  onOpen: (view: MigrationView) => void
}) {
  const app = useApp()
  return (
    <div className="setting-row">
      <div>
        <h3>Earlier migrations</h3>
        <ul className="jellyfin-migration-counts">
          {status.recent.map((r) => (
            <li key={r.id}>
              <button
                type="button"
                className="text-button"
                onClick={() =>
                  void app.request<MigrationView>(`${PATH}/migrations/${r.id}`).then(onOpen)
                }
              >
                {r.serverName} · {local(r.createdAt)} ·{' '}
                {r.state === 'completed'
                  ? 'finished'
                  : r.state === 'cancelled'
                    ? 'cancelled'
                    : 'stopped'}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}

function Activations({
  status,
  onChange,
  onError,
}: {
  status: MigrationStatus
  onChange: () => void
  onError: (message: string) => void
}) {
  const app = useApp()
  const waiting = status.activations.filter((a) => a.waiting)
  const revoke = async (accountId: string) => {
    try {
      await app.request(`${PATH}/activations/${accountId}/revoke`, { method: 'POST', body: '{}' })
      onChange()
    } catch (e) {
      onError((e as Error).message)
    }
  }
  return (
    <div className="setting-row">
      <div>
        <h3>Waiting for a first sign-in</h3>
        <ul className="jellyfin-migration-people">
          {waiting.map((a) => (
            <li key={a.accountId}>
              <strong>{a.accountName}</strong>{' '}
              <span className="field-hint">
                signs in as {a.username}
                {a.state === 'pending'
                  ? ` with the Jellyfin password of ${a.sourceName}, or a setup link`
                  : ' once they use a setup link or you set a password in Access'}
                {a.signInProvider
                  ? `; can already sign in with ${a.signInProvider} without Jellyfin`
                  : ''}
              </span>
              <AccountSetupLinks
                household={a}
                expiresAt={a.setupInvitationExpiresAt}
                onChange={onChange}
              />{' '}
              {a.state === 'pending' ? (
                <button
                  type="button"
                  className="button secondary compact"
                  onClick={() => void revoke(a.accountId)}
                >
                  Stop waiting
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}
