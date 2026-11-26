import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  SEERR_MIGRATION_LIMITS as LIMITS,
  SEERR_MIGRATION_PATH as PATH,
  ROUTE_NOTE_TEXT,
  type SeerrFinalOutcome,
  type SeerrMigrationCounts,
  type SeerrMigrationReport,
  type SeerrMigrationRequest,
  type SeerrMigrationState,
  type SeerrMigrationStatus,
  type SeerrMigrationStepResult,
  type SeerrMigrationUser,
  type SeerrMigrationView,
  type SeerrRequestPage,
  type SeerrUserDecision,
  type SeerrReadFailure,
  type SeerrExcludedTitle,
  type SeerrRouteState,
  type SeerrRouteSummary,
  type SeerrWaitingHousehold,
} from '../lib/seerr-migration.ts'
import { digest, fail, HttpError, id, type Row, type Store } from './store.ts'
import { metadataAdministrator } from './metadata-sources.ts'
import { scopeAvailability, titleDto } from './domain.ts'
import { bindExternalIdentity } from './external-identities.ts'
import { identityLookup } from './metadata.ts'
import {
  seerrConfiguration,
  seerrMigrationConfiguration,
  sourceInstance,
  sourceRequest,
  sourceRequestFingerprint,
  routeStateOf,
  sourceRequestsPage,
  sourceTitleIdentities,
  sourceUsersPage,
  SeerrSourceError,
  type SeerrConfig,
  type SeerrReadTarget,
  type SourceUser,
  type StoredRouteFact,
} from './seerr-migration-source.ts'
import { ensureSeerrMigrationSchema, seerrMigrationSchemaPresent } from './seerr-migration-store.ts'
import {
  accessOf,
  applyGroup,
  validTvdbHint,
  decisionOf,
  decisionProblem,
  earlierSeerrProfile,
  identityNotice,
  identityProblem,
  identityScopeOf,
  jellyfinBasis,
  liveProfile,
  planRequests,
  profileChoices,
  reviewDigest,
  reviewedPlanOf,
  userProposal,
  type PlannedRequest,
  type ReviewedPlan,
  type SeerrIdentityScope,
} from './seerr-migration-plan.ts'
import {
  createBlocked,
  createTarget,
  createdProfile,
  householdChoices,
  isNewTarget,
  newTargetProblem,
  seerrHouseholdRows,
  targetBasis,
  targetPreview,
} from './seerr-migration-people.ts'
import { liveSetupInvitations } from './account-setup.ts'
import { routeSeerrWatchlists } from './seerr-watchlist.ts'
import {
  allowHeldRequest,
  ensureRequestImportHoldsSchema,
  fourKAvailable,
  heldRequests,
  importHoldSummary,
} from './request-import-holds.ts'

type Fresh = () => Profile
type Cursor = {
  phase: 'users' | 'requests' | 'titles' | 'review' | 'people' | 'apply' | 'done'
  skip: number
  total: number | null
  restarts: number
}

const STALE =
  'The Seerr connection or the Seerr server answering changed. This move cannot continue; start a new one.'
const MOVED = 'Another step ran first. Refresh to see where the move is.'
const CHURN =
  'Seerr’s list kept changing while Lantern read it. Start a new move when Seerr is quiet.'

const running = new WeakMap<Store, Set<string>>()
function lock(store: Store, migrationId: string) {
  let held = running.get(store)
  if (!held) running.set(store, (held = new Set()))
  if (held.has(migrationId))
    fail(409, 'A step of this move is already running. Wait for it to finish.')
  held.add(migrationId)
  return () => held!.delete(migrationId)
}

const administrator = (store: Store, fresh: Fresh) => metadataAdministrator(store, fresh)

function input<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw)
  if (!parsed.success) fail(400, 'This request is not valid.')
  return parsed.data as T
}

function ensure(store: Store) {
  ensureSeerrMigrationSchema(store)
  ensureRequestImportHoldsSchema(store)
}

function readyConfig(store: Store, migration?: Row): SeerrConfig {
  const configured = seerrConfiguration(store)
  if (configured.state === 'off')
    fail(409, 'Connect Lantern to Seerr first (server settings), then restart Lantern.')
  if (configured.state === 'invalid') fail(409, configured.problem)
  const config = (configured as { config: SeerrConfig }).config
  if (
    migration &&
    (config.revision !== migration.config_revision || config.instance !== migration.instance_id)
  ) {
    markStale(store, migration.id, STALE)
    fail(409, STALE)
  }
  return config
}

function markStale(store: Store, migrationId: string, problem: string) {
  store.run(
    "UPDATE seerr_migrations SET state='stale',active=NULL,problem=?,updated_at=? WHERE id=? AND active=1",
    problem,
    Date.now(),
    migrationId,
  )
}

async function pinInstance(store: Store, config: SeerrConfig, migration?: Row) {
  const source = await sourceInstance(store, config)
  if (source.instance !== config.instance) {
    if (migration) markStale(store, migration.id, STALE)
    fail(
      409,
      migration ? STALE : 'The Seerr server answering is not the configured Seerr instance.',
    )
  }
  return source
}

function migrationRow(store: Store, migrationId: string) {
  if (!/^[a-f0-9]{32}$/.test(migrationId)) fail(404, 'This move is not available.')
  return (
    store.one('SELECT * FROM seerr_migrations WHERE id=?', migrationId) ??
    fail(404, 'This move is not available.')
  )
}

const cursorOf = (row: Row): Cursor => JSON.parse(row.cursor)

function phaseOf(row: Row): SeerrMigrationView['phase'] {
  const phase = cursorOf(row).phase
  if (row.state === 'completed' || phase === 'done') return 'done'
  if (phase === 'apply') return 'requests-apply'
  return phase
}

function usersOf(store: Store, migration: Row) {
  return store.all(
    'SELECT * FROM seerr_migration_users WHERE migration_id=? ORDER BY CAST(source_user_id AS INTEGER)',
    migration.id,
  )
}

function storedOutcomes(store: Store, migration: Row) {
  return store.all(
    'SELECT source_request_id,outcome,detail,reviewed_plan FROM seerr_migration_requests WHERE migration_id=? ORDER BY position',
    migration.id,
  )
}

const IMPORTING = ['import', 'imported']

const reviewedHistoryOnly = (row: Row | undefined) =>
  !!row?.reviewed_plan &&
  IMPORTING.includes(row.outcome) &&
  (JSON.parse(row.reviewed_plan) as ReviewedPlan).access === 'history-only'

function identityScope(store: Store, migration: Row): SeerrIdentityScope {
  const configured = seerrConfiguration(store)
  return configured.state === 'ready' && configured.config.instance === migration.instance_id
    ? identityScopeOf(configured.config)
    : { instance: migration.instance_id, jellyfinServer: null }
}

function counts(store: Store, migration: Row, plan: PlannedRequest[] | null): SeerrMigrationCounts {
  const users = usersOf(store, migration)
  const outcomes: { outcome: string; newTitle: string | null; historyOnly: boolean }[] = plan
    ? plan.map((p) => ({
        outcome: p.outcome,
        newTitle:
          p.outcome === 'import' && p.newTitle ? `${p.newTitle.kind}:${p.newTitle.tmdbId}` : null,
        historyOnly: p.outcome === 'import' && p.access === 'history-only',
      }))
    : storedOutcomes(store, migration).map((r) => ({
        outcome: r.outcome,
        newTitle: null,
        historyOnly: reviewedHistoryOnly(r),
      }))
  const count = (...names: string[]) => outcomes.filter((o) => names.includes(o.outcome)).length
  return {
    users: users.length,
    mappedUsers: users.filter((u) => decisionOf(u).kind !== 'skip').length,
    requests: outcomes.length,
    toImport: count('import', 'imported'),
    newTitles: plan
      ? new Set(outcomes.map((o) => o.newTitle).filter(Boolean)).size
      : Number(
          store.one(
            'SELECT COUNT(*) n FROM seerr_imported_titles WHERE migration_id=?',
            migration.id,
          )!.n,
        ),
    alreadyInLantern: count('already-in-lantern'),
    importedEarlier: count('imported-earlier'),
    refused:
      outcomes.length - count('import', 'imported', 'already-in-lantern', 'imported-earlier'),
    historyOnly: outcomes.filter((o) => o.historyOnly).length,
  }
}

function userViews(store: Store, config: SeerrConfig | null, migration: Row): SeerrMigrationUser[] {
  const users = usersOf(store, migration)
  const requests = new Map<string, number>()
  for (const r of store.all(
    "SELECT json_extract(data,'$.requestedBy.id') user_id,COUNT(*) n FROM seerr_migration_requests WHERE migration_id=? AND data<>'null' GROUP BY 1",
    migration.id,
  ))
    requests.set(String(r.user_id), Number(r.n))
  const scope = identityScope(store, migration)
  return users.map((u) => {
    const decision = decisionOf(u)
    const live = decision.kind === 'profile' ? liveProfile(store, decision.profileId) : null
    return {
      sourceUserId: String(u.source_user_id),
      name: u.name,
      username: u.username,
      kind: u.kind,
      requests: requests.get(String(u.source_user_id)) ?? 0,
      decision,
      proof: u.proof,
      proposedProfileId: u.proposed_profile_id,
      problem:
        config && migration.state === 'review'
          ? decisionProblem(store, config, users, u, decision)
          : null,
      access: live ? accessOf(live.profile) : isNewTarget(decision) ? 'history-only' : null,
      notice: identityNotice(store, scope, u),
      canCreate: !createBlocked(store, migration.instance_id, u),
      createBlocked: createBlocked(store, migration.instance_id, u),
      target: targetPreview(store, decision, live ? live.profile : null),
    }
  })
}

function progressOf(store: Store, migration: Row): SeerrMigrationView['progress'] {
  const cursor = cursorOf(migration)
  if (migration.state === 'reading') {
    if (cursor.phase === 'titles') {
      const all = store.one(
        "SELECT COUNT(*) n, SUM(state<>'wanted') d FROM seerr_migration_titles WHERE migration_id=?",
        migration.id,
      )!
      return { done: Number(all.d ?? 0), total: Number(all.n) }
    }
    return { done: cursor.skip, total: cursor.total }
  }
  if (migration.state === 'applying' || migration.state === 'completed') {
    const all = store.one(
      "SELECT SUM(outcome<>'import' OR applied_at IS NOT NULL) d, COUNT(*) n FROM seerr_migration_requests WHERE migration_id=?",
      migration.id,
    )!
    return { done: Number(all.d ?? 0), total: Number(all.n) }
  }
  return { done: 0, total: null }
}

function currentPlan(store: Store, migration: Row) {
  return planRequests(store, migration, identityScope(store, migration), Date.now())
}

function viewOf(store: Store, migration: Row): SeerrMigrationView {
  const configured = seerrConfiguration(store)
  const config = configured.state === 'ready' ? configured.config : null
  const plan = migration.state === 'review' ? currentPlan(store, migration) : null
  return {
    id: migration.id,
    state: migration.state,
    step: migration.step,
    phase: phaseOf(migration),
    serverName: migration.server_name,
    problem: migration.problem ?? null,
    createdAt: migration.created_at,
    updatedAt: migration.updated_at,
    completedAt: migration.completed_at ?? null,
    digest:
      plan && config && config.revision === migration.config_revision
        ? reviewDigest(store, migration, config, plan)
        : (migration.reviewed_digest ?? null),
    confirmed: !!migration.reviewed_digest,
    counts: counts(store, migration, plan),
    progress: progressOf(store, migration),
    users: userViews(store, config, migration),
    profiles: profileChoices(store, migration.instance_id),
    households: householdChoices(store),
    readLimits: JSON.parse(migration.read_limits),
    ...readFailureField(store, migration),
    excludedTitles: excludedTitlesOf(store, migration),
    ...routeSummaryField(
      store
        .all(
          "SELECT route FROM seerr_migration_requests WHERE migration_id=? AND data<>'null'",
          migration.id,
        )
        .map((r) => (r.route ? routeStateOfStored(r.route) : null)),
    ),
  }
}

function routeStateOfStored(route: string) {
  const stored = JSON.parse(route) as { fields: Record<string, StoredRouteFact> }
  return routeStateOf(Object.values(stored.fields).filter((fact) => fact.f !== 'not-applicable'))
}

function routeSummaryField(states: (SeerrRouteState | null)[]): {
  routeSummary?: SeerrRouteSummary
} {
  if (!states.some((state) => state !== null)) return {}
  const count = (state: SeerrRouteState | null) => states.filter((s) => s === state).length
  const routeSummary: SeerrRouteSummary = {
    recorded: count('recorded'),
    malformed: count('malformed'),
    incomplete: count('incomplete'),
    noChoice: count('no-choice'),
    notRecorded: count(null),
  }
  return { routeSummary }
}

function recent(store: Store) {
  return store
    .all('SELECT * FROM seerr_migrations ORDER BY created_at DESC,rowid DESC LIMIT 10')
    .map((r) => ({
      id: r.id,
      state: r.state as SeerrMigrationState,
      serverName: r.server_name,
      createdAt: r.created_at,
      completedAt: r.completed_at ?? null,
    }))
}

export function seerrMigrationStatus(store: Store, fresh: Fresh): SeerrMigrationStatus {
  administrator(store, fresh)
  const present = seerrMigrationSchemaPresent(store)
  if (present) ensure(store)
  const active = present ? store.one('SELECT * FROM seerr_migrations WHERE active=1') : undefined
  return {
    configuration: seerrMigrationConfiguration(store),
    active: active ? viewOf(store, active) : null,
    recent: present ? recent(store) : [],
    holds: present ? importHoldSummary(store) : { held: 0, allowed: 0, superseded: 0 },
    waitingHouseholds: present ? waitingHouseholds(store) : [],
  }
}

function waitingHouseholds(store: Store): SeerrWaitingHousehold[] {
  const invitations = liveSetupInvitations(store)
  return seerrHouseholdRows(store).map((v) => ({
    accountId: v.account_id,
    accountName: v.account_name,
    username: v.username,
    sourceName: v.source_name,
    createdAt: v.created_at,
    waiting: !!v.waiting,
    setupInvitationExpiresAt: v.waiting ? (invitations.get(v.account_id) ?? null) : null,
  }))
}

export async function startSeerrMigration(store: Store, fresh: Fresh) {
  administrator(store, fresh)
  const config = readyConfig(store)
  ensure(store)
  if (store.one('SELECT id FROM seerr_migrations WHERE active=1'))
    fail(409, 'A move from Seerr is already in progress. Continue or cancel it first.')
  const source = await pinInstance(store, config)
  const actor = administrator(store, fresh)
  const migrationId = id(),
    now = Date.now()
  store.transaction(() => {
    if (store.one('SELECT id FROM seerr_migrations WHERE active=1'))
      fail(409, 'A move from Seerr is already in progress. Continue or cancel it first.')
    readyConfig(store)
    store.run(
      `INSERT INTO seerr_migrations (id,state,active,instance_id,config_revision,server_name,step,cursor,created_by,created_at,updated_at)
       VALUES (?,'reading',1,?,?,?,0,?,?,?,?)`,
      migrationId,
      config.instance,
      config.revision,
      source.name,
      JSON.stringify({ phase: 'users', skip: 0, total: null, restarts: 0 } satisfies Cursor),
      actor.id,
      now,
      now,
    )
  })
  return viewOf(store, migrationRow(store, migrationId))
}

export function seerrMigrationView(store: Store, fresh: Fresh, migrationId: string) {
  administrator(store, fresh)
  ensure(store)
  return viewOf(store, migrationRow(store, migrationId))
}

function upsertUser(store: Store, config: SeerrConfig, migration: Row, user: SourceUser) {
  const fingerprint = digest(JSON.stringify(user))
  const proposal = userProposal(store, config, user)
  const existing = store.one(
    'SELECT * FROM seerr_migration_users WHERE migration_id=? AND source_user_id=?',
    migration.id,
    user.id,
  )
  if (existing) {
    if (existing.fingerprint !== fingerprint)
      store.run(
        'UPDATE seerr_migration_users SET name=?,username=?,kind=?,jellyfin_user_id=?,fingerprint=?,proof=?,proposed_profile_id=? WHERE migration_id=? AND source_user_id=?',
        user.name,
        user.username,
        user.kind,
        user.jellyfinUserId,
        digest(JSON.stringify([existing.fingerprint, fingerprint])),
        proposal.proof,
        proposal.profileId,
        migration.id,
        user.id,
      )
    return
  }
  const users = usersOf(store, migration)
  const decision: SeerrUserDecision = proposal.profileId
    ? { kind: 'profile', profileId: proposal.profileId }
    : { kind: 'skip' }
  const accepted =
    decision.kind === 'profile' &&
    !decisionProblem(
      store,
      config,
      users,
      { source_user_id: user.id, decision: JSON.stringify({ kind: 'skip' }) },
      decision,
    )
  store.run(
    `INSERT INTO seerr_migration_users (migration_id,source_user_id,name,username,kind,jellyfin_user_id,fingerprint,proof,proposed_profile_id,decision)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    migration.id,
    user.id,
    user.name,
    user.username,
    user.kind,
    user.jellyfinUserId,
    fingerprint,
    proposal.proof,
    proposal.profileId,
    JSON.stringify(accepted ? decision : { kind: 'skip' }),
  )
}

function addLimit(store: Store, migration: Row, note: string) {
  const limits: string[] = JSON.parse(migration.read_limits)
  if (!limits.includes(note))
    store.run(
      'UPDATE seerr_migrations SET read_limits=? WHERE id=?',
      JSON.stringify([...limits, note]),
      migration.id,
    )
}

type Prepared = {
  message: string
  commit: (migration: Row) => Partial<Cursor> & { state?: SeerrMigrationState }
}

async function readUsers(
  store: Store,
  config: SeerrConfig,
  migration: Row,
  cursor: Cursor,
): Promise<Prepared> {
  if (cursor.skip >= LIMITS.maxUsers)
    return {
      message: 'Read the people Lantern can review in one move.',
      commit: (m) => {
        addLimit(
          store,
          m,
          `Only the first ${LIMITS.maxUsers} Seerr people were listed; requesters are still read with their requests.`,
        )
        return { phase: 'requests', skip: 0, total: null, restarts: 0 }
      },
    }
  const page = await sourceUsersPage(store, config, cursor.skip)
  if (cursor.total !== null && page.total !== cursor.total)
    return {
      message: 'Seerr’s people changed while reading; reading them again.',
      commit: () => {
        if (cursor.restarts >= LIMITS.pageRestarts) return { state: 'stale' }
        store.run('DELETE FROM seerr_migration_users WHERE migration_id=?', migration.id)
        return { skip: 0, total: null, restarts: cursor.restarts + 1 }
      },
    }
  return {
    message: `Read ${Math.min(cursor.skip + page.count, page.total)} of ${page.total} Seerr people.`,
    commit: (m) => {
      for (const user of page.users) upsertUser(store, config, m, user)
      if (page.unreadable)
        addLimit(store, m, 'Some Seerr people could not be read and are not listed.')
      const skip = cursor.skip + page.count
      return skip >= page.total || page.count === 0
        ? { phase: 'requests', skip: 0, total: null, restarts: 0 }
        : { skip, total: page.total }
    },
  }
}

async function readRequests(
  store: Store,
  config: SeerrConfig,
  migration: Row,
  cursor: Cursor,
): Promise<Prepared> {
  if (cursor.skip >= LIMITS.maxRequests)
    return {
      message: 'Read the requests Lantern can review in one move.',
      commit: (m) => {
        addLimit(
          store,
          m,
          `Only the first ${LIMITS.maxRequests} Seerr requests were read; start another move for the rest after this one.`,
        )
        return { phase: 'titles', skip: 0, total: null, restarts: 0 }
      },
    }
  const page = await sourceRequestsPage(store, config, cursor.skip)
  if (cursor.total !== null && page.total !== cursor.total)
    return {
      message: 'Seerr’s requests changed while reading; reading them again.',
      commit: () => {
        if (cursor.restarts >= LIMITS.pageRestarts) return { state: 'stale' }
        store.run('DELETE FROM seerr_migration_requests WHERE migration_id=?', migration.id)
        store.run('DELETE FROM seerr_migration_titles WHERE migration_id=?', migration.id)
        return { skip: 0, total: null, restarts: cursor.restarts + 1 }
      },
    }
  return {
    message: `Read ${Math.min(cursor.skip + page.count, page.total)} of ${page.total} Seerr requests.`,
    commit: (m) => {
      let position = cursor.skip
      const lookup = new Set<string>()
      for (const request of page.requests) {
        upsertUser(store, config, m, request.requestedBy)
        if (request.modifiedBy) upsertUser(store, config, m, request.modifiedBy)
        const route = page.routes.get(request.id)!
        store.run(
          `INSERT INTO seerr_migration_requests (migration_id,source_request_id,position,fingerprint,data,route,route_digest) VALUES (?,?,?,?,?,?,?)
           ON CONFLICT(migration_id,source_request_id) DO UPDATE SET fingerprint=excluded.fingerprint,data=excluded.data,route=excluded.route,route_digest=excluded.route_digest`,
          m.id,
          request.id,
          position++,
          sourceRequestFingerprint(request),
          JSON.stringify(request),
          route.canonical,
          route.digest,
        )
        lookup.add(`${request.kind}:${request.tmdbId}`)
      }
      for (const unreadable of page.unreadable)
        store.run(
          `INSERT INTO seerr_migration_requests (migration_id,source_request_id,position,fingerprint,data) VALUES (?,?,?,'','null')
           ON CONFLICT(migration_id,source_request_id) DO NOTHING`,
          m.id,
          unreadable,
          position++,
        )
      if (page.count - page.requests.length - page.unreadable.length > 0)
        addLimit(store, m, 'Some Seerr requests had no readable number and are not listed.')
      for (const key of lookup) {
        const [kind, tmdb] = key.split(':')
        store.run(
          "INSERT OR IGNORE INTO seerr_migration_titles (migration_id,kind,tmdb_id,state) VALUES (?,?,?,'wanted')",
          m.id,
          kind,
          Number(tmdb),
        )
      }
      const skip = cursor.skip + page.count
      return skip >= page.total || page.count === 0
        ? { phase: 'titles', skip: 0, total: null, restarts: 0 }
        : { skip, total: page.total }
    },
  }
}

function nativelyKnown(store: Store, migration: Row, kind: 'movie' | 'series', tmdbId: number) {
  return (
    identityLookup(store)(kind, tmdbId).length > 0 ||
    !!store.one(
      'SELECT 1 FROM seerr_imported_titles WHERE instance_id=? AND kind=? AND tmdb_id=?',
      migration.instance_id,
      kind,
      tmdbId,
    )
  )
}

async function readTitles(store: Store, config: SeerrConfig, migration: Row): Promise<Prepared> {
  const wanted = store.all(
    "SELECT * FROM seerr_migration_titles WHERE migration_id=? AND state='wanted' ORDER BY kind,tmdb_id LIMIT ?",
    migration.id,
    LIMITS.titlesPerStep,
  )
  const described = Number(
    store.one(
      "SELECT COUNT(*) n FROM seerr_migration_titles WHERE migration_id=? AND state='described'",
      migration.id,
    )!.n,
  )
  const results: {
    kind: string
    tmdbId: number
    provider: Row | null
    tvdbId: number | null
    imdbId: string | null
    skipped: boolean
  }[] = []
  let budget = LIMITS.maxTitles - described
  for (const t of wanted) {
    if (nativelyKnown(store, migration, t.kind, t.tmdb_id)) {
      results.push({
        kind: t.kind,
        tmdbId: t.tmdb_id,
        provider: null,
        tvdbId: null,
        imdbId: null,
        skipped: true,
      })
      continue
    }
    if (budget <= 0) {
      results.push({
        kind: t.kind,
        tmdbId: t.tmdb_id,
        provider: null,
        tvdbId: null,
        imdbId: null,
        skipped: false,
      })
      continue
    }
    budget--
    let title: Awaited<ReturnType<typeof sourceTitleIdentities>>
    try {
      title = await sourceTitleIdentities(store, config, t.kind, t.tmdb_id)
    } catch (error) {
      if (error instanceof SeerrSourceError)
        error.readBefore = results.map((r) => ({
          kind: r.kind as SeerrReadTarget['kind'],
          tmdbId: r.tmdbId,
        }))
      throw error
    }
    results.push({
      kind: t.kind,
      tmdbId: t.tmdb_id,
      provider: title.title?.provider ?? null,
      tvdbId: title.title ? title.tvdbId : null,
      imdbId: title.title ? title.imdbId : null,
      skipped: false,
    })
  }
  return {
    message: wanted.length
      ? `Read ${results.length} titles Lantern does not have yet.`
      : 'Ready to review.',
    commit: (m) => {
      if (budget <= 0 && results.some((r) => !r.skipped && !r.provider))
        addLimit(store, m, `Only ${LIMITS.maxTitles} new titles can be described in one move.`)
      const now = Date.now()
      for (const r of results) {
        const tvdb = r.provider ? tvdbVerdict(store, m, r.kind, r.tmdbId, r.tvdbId) : null
        store.run(
          "UPDATE seerr_migration_titles SET state=?,provider=?,fingerprint=?,tvdb_id=?,tvdb_state=?,imdb_id=? WHERE migration_id=? AND kind=? AND tmdb_id=? AND state='wanted'",
          r.provider ? 'described' : r.skipped ? 'native' : 'unavailable',
          r.provider ? JSON.stringify(r.provider) : null,
          r.provider ? digest(JSON.stringify(r.provider)) : null,
          tvdb?.tvdbId ?? null,
          tvdb?.state ?? null,
          r.provider ? r.imdbId : null,
          m.id,
          r.kind,
          r.tmdbId,
        )
        markRecovered(
          store,
          m.id,
          { kind: r.kind as SeerrReadTarget['kind'], tmdbId: r.tmdbId },
          now,
        )
      }
      return wanted.length < LIMITS.titlesPerStep ? { phase: 'review', state: 'review' } : {}
    },
  }
}

function tvdbVerdict(
  store: Store,
  migration: Row,
  kind: string,
  tmdbId: number,
  tvdbId: number | null,
): { state: 'validated' | 'disputed'; tvdbId: number } | null {
  if (kind !== 'series' || tvdbId === null) return null
  const disputed = store
    .all(
      'SELECT data FROM seerr_migration_requests WHERE migration_id=? AND data IS NOT NULL',
      migration.id,
    )
    .map((row) => (row.data === 'null' ? null : JSON.parse(row.data)))
    .some(
      (request) =>
        request?.kind === 'series' &&
        request.tmdbId === tmdbId &&
        validTvdbHint(request.tvdbId) &&
        request.tvdbId !== tvdbId,
    )
  return { state: disputed ? 'disputed' : 'validated', tvdbId }
}

const NOT_FAILING = 'Lantern has no repeated Seerr server error for this title in this move.'
const FAILURE_CHANGED =
  'This title’s failure changed since you looked at it. Refresh the move and review it again.'

function failureRow(store: Store, migrationId: string, target: SeerrReadTarget) {
  return store.one(
    'SELECT * FROM seerr_migration_read_failures WHERE migration_id=? AND title_kind=? AND tmdb_id=?',
    migrationId,
    target.kind,
    target.tmdbId,
  )
}

function markRecovered(store: Store, migrationId: string, target: SeerrReadTarget, now: number) {
  store.run(
    "UPDATE seerr_migration_read_failures SET state='recovered',server_errors=0,revision=?,last_at=? WHERE migration_id=? AND title_kind=? AND tmdb_id=? AND state='failing'",
    digest(JSON.stringify([migrationId, target.kind, target.tmdbId, 'recovered', now])),
    now,
    migrationId,
    target.kind,
    target.tmdbId,
  )
}

function currentAdministrator(store: Store, fresh: Fresh) {
  try {
    return administrator(store, fresh)
  } catch (error) {
    if (error instanceof HttpError) return null
    throw error
  }
}

function configurationMatches(store: Store, migration: Row) {
  const configured = seerrConfiguration(store)
  return (
    configured.state === 'ready' &&
    configured.config.revision === migration.config_revision &&
    configured.config.instance === migration.instance_id
  )
}

function readingTitlesAt(migration: Row, step: number) {
  return (
    migration.active === 1 &&
    migration.state === 'reading' &&
    migration.step === step &&
    cursorOf(migration).phase === 'titles'
  )
}

function recordReadFailure(
  store: Store,
  fresh: Fresh,
  migrationId: string,
  attemptedStep: number,
  error: SeerrSourceError,
) {
  const target = error.target
  if (!target) return
  const now = Date.now()
  store.transaction(() => {
    if (!currentAdministrator(store, fresh)) return
    const migration = store.one('SELECT * FROM seerr_migrations WHERE id=?', migrationId)
    if (!migration || !readingTitlesAt(migration, attemptedStep - 1)) return
    if (!configurationMatches(store, migration)) return
    for (const read of error.readBefore) markRecovered(store, migrationId, read, now)
    const existing = failureRow(store, migrationId, target)
    if (existing?.state === 'excluded') return
    const serverError = error.kind === 'server-error'
    if (!existing && !serverError) return
    const serverErrors = serverError
      ? existing?.state === 'failing' && existing.last_kind === 'server-error'
        ? existing.server_errors + 1
        : 1
      : 0
    const attempts = (existing?.attempts ?? 0) + 1
    const revision = digest(
      JSON.stringify([
        migrationId,
        target.kind,
        target.tmdbId,
        attemptedStep,
        attempts,
        error.kind,
        now,
      ]),
    )
    if (existing)
      store.run(
        `UPDATE seerr_migration_read_failures SET step=?,state='failing',last_kind=?,last_status=?,server_errors=?,attempts=?,
         revision=?,last_at=? WHERE migration_id=? AND title_kind=? AND tmdb_id=?`,
        attemptedStep,
        error.kind,
        error.sourceStatus,
        serverErrors,
        attempts,
        revision,
        now,
        migrationId,
        target.kind,
        target.tmdbId,
      )
    else
      store.run(
        `INSERT INTO seerr_migration_read_failures (migration_id,title_kind,tmdb_id,step,state,last_kind,last_status,server_errors,
         attempts,revision,first_at,last_at) VALUES (?,?,?,?,'failing',?,?,?,?,?,?,?)`,
        migrationId,
        target.kind,
        target.tmdbId,
        attemptedStep,
        error.kind,
        error.sourceStatus,
        serverErrors,
        attempts,
        revision,
        now,
        now,
      )
  })
}

function affectedRequests(store: Store, migrationId: string, kind: string, tmdbId: number) {
  return Number(
    store.one(
      `SELECT COUNT(*) n FROM seerr_migration_requests WHERE migration_id=? AND data<>'null'
       AND json_extract(data,'$.kind')=? AND json_extract(data,'$.tmdbId')=?`,
      migrationId,
      kind,
      tmdbId,
    )!.n,
  )
}

function titleStillWanted(store: Store, migrationId: string, kind: string, tmdbId: number) {
  return !!store.one(
    "SELECT 1 FROM seerr_migration_titles WHERE migration_id=? AND kind=? AND tmdb_id=? AND state='wanted'",
    migrationId,
    kind,
    tmdbId,
  )
}

function exclusionProblem(store: Store, migration: Row, row: Row | undefined, revision: string) {
  if (!readingTitlesAt(migration, migration.step))
    return 'This move is no longer reading titles from Seerr.'
  if (!row || row.state !== 'failing' || row.step !== migration.step + 1) return NOT_FAILING
  if (row.revision !== revision) return FAILURE_CHANGED
  if (row.last_kind !== 'server-error' || row.server_errors < 2)
    return 'Only a title whose Seerr server error repeated after trying again can be left out.'
  if (!titleStillWanted(store, migration.id, row.title_kind, row.tmdb_id)) return FAILURE_CHANGED
  return null
}

function readFailureField(store: Store, migration: Row): { readFailure?: SeerrReadFailure } {
  if (!readingTitlesAt(migration, migration.step)) return {}
  const row = store.one(
    "SELECT * FROM seerr_migration_read_failures WHERE migration_id=? AND state='failing' AND step=? ORDER BY last_at DESC,rowid DESC LIMIT 1",
    migration.id,
    migration.step + 1,
  )
  if (!row) return {}
  return {
    readFailure: {
      title: { kind: row.title_kind, tmdbId: row.tmdb_id },
      kind: row.last_kind,
      status: row.last_status ?? null,
      serverErrors: row.server_errors,
      attempts: row.attempts,
      firstAt: row.first_at,
      lastAt: row.last_at,
      requests: affectedRequests(store, migration.id, row.title_kind, row.tmdb_id),
      revision: row.revision,
      canContinueWithout: !exclusionProblem(store, migration, row, row.revision),
    },
  }
}

function excludedTitlesOf(store: Store, migration: Row): SeerrExcludedTitle[] {
  return store
    .all(
      "SELECT * FROM seerr_migration_read_failures WHERE migration_id=? AND state='excluded' ORDER BY title_kind,tmdb_id",
      migration.id,
    )
    .map((row) => ({
      title: { kind: row.title_kind, tmdbId: row.tmdb_id },
      requests: affectedRequests(store, migration.id, row.title_kind, row.tmdb_id),
      serverErrors: row.server_errors,
      decidedAt: row.decided_at,
    }))
}

export async function excludeUnreadableTitle(
  store: Store,
  fresh: Fresh,
  migrationId: string,
  kindValue: string,
  tmdbValue: string,
  raw: unknown,
) {
  administrator(store, fresh)
  ensure(store)
  const confirmation = input(
    z
      .object({ acknowledge: z.literal(true), revision: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict(),
    raw,
  )
  if ((kindValue !== 'movie' && kindValue !== 'series') || !/^[1-9]\d{0,9}$/.test(tmdbValue))
    fail(404, NOT_FAILING)
  const target: SeerrReadTarget = {
    kind: kindValue as SeerrReadTarget['kind'],
    tmdbId: Number(tmdbValue),
  }
  let migration = migrationRow(store, migrationId)
  const recorded = failureRow(store, migrationId, target)
  if (recorded?.state === 'excluded' && recorded.revision === confirmation.revision)
    return { duplicate: true, migration: viewOf(store, migration) }
  const problem = exclusionProblem(store, migration, recorded, confirmation.revision)
  if (problem) fail(409, problem)
  const release = lock(store, migrationId)
  try {
    const config = readyConfig(store, migration)
    await pinInstance(store, config, migration)
    return store.transaction(() => {
      const actor = administrator(store, fresh)
      migration = migrationRow(store, migrationId)
      readyConfig(store, migration)
      const current = failureRow(store, migrationId, target)
      const changed = exclusionProblem(store, migration, current, confirmation.revision)
      if (changed) fail(409, changed)
      const now = Date.now()
      store.run(
        "UPDATE seerr_migration_titles SET state='unavailable',provider=NULL,fingerprint=NULL WHERE migration_id=? AND kind=? AND tmdb_id=? AND state='wanted'",
        migrationId,
        target.kind,
        target.tmdbId,
      )
      store.run(
        "UPDATE seerr_migration_read_failures SET state='excluded',decided_by=?,decided_at=? WHERE migration_id=? AND title_kind=? AND tmdb_id=? AND revision=?",
        actor.id,
        now,
        migrationId,
        target.kind,
        target.tmdbId,
        confirmation.revision,
      )
      store.run('UPDATE seerr_migrations SET updated_at=? WHERE id=?', now, migrationId)
      return { duplicate: false, migration: viewOf(store, migrationRow(store, migrationId)) }
    })
  } finally {
    release()
  }
}

function bindPeople(store: Store, config: SeerrConfig): Prepared {
  return {
    message: 'Linked the chosen Seerr people to their Lantern profiles.',
    commit: (m) => {
      const scope = identityScopeOf(config)
      const reviewed = new Map(
        store
          .all('SELECT * FROM seerr_migration_reviewed_people WHERE migration_id=?', m.id)
          .map((r) => [String(r.source_user_id), r]),
      )
      const users = usersOf(store, m)
      const creatable = users.filter((user) => {
        const decision = decisionOf(user)
        if (!isNewTarget(decision)) return false
        if (createdProfile(store, m.id, String(user.source_user_id))) return false
        const pinned = store.one(
          'SELECT target_basis FROM seerr_migration_reviewed_targets WHERE migration_id=? AND source_user_id=?',
          m.id,
          user.source_user_id,
        )
        const person = reviewed.get(String(user.source_user_id))
        return (
          pinned?.target_basis === targetBasis(store, decision) &&
          person?.jellyfin_basis === jellyfinBasis(store, scope, user, null) &&
          !newTargetProblem(store, m.instance_id, users, user, decision)
        )
      })
      const now = Date.now()
      for (const user of creatable) {
        const decision = decisionOf(user)
        if (isNewTarget(decision)) createTarget(store, m, user, decision, now)
      }
      for (const user of users) {
        const decision = decisionOf(user)
        if (decision.kind !== 'profile') continue
        if (!liveProfile(store, decision.profileId)) continue
        if (identityProblem(store, scope, user, decision.profileId)) continue
        const person = reviewed.get(String(user.source_user_id))
        if (
          reviewed.size &&
          (person?.profile_id !== decision.profileId ||
            person.jellyfin_basis !== jellyfinBasis(store, scope, user, decision.profileId) ||
            (person.seerr_basis != null &&
              earlierSeerrProfile(store, scope, user) !== person.seerr_basis))
        )
          continue
        bindExternalIdentity(store, {
          source: 'seerr',
          serverId: m.instance_id,
          kind: 'user',
          externalId: String(user.source_user_id),
          nativeId: decision.profileId,
        })
      }
      return { phase: 'apply' }
    },
  }
}

function pendingGroups(store: Store, migration: Row) {
  const rows = store.all(
    "SELECT source_request_id,group_key,fingerprint,route_digest FROM seerr_migration_requests WHERE migration_id=? AND outcome='import' AND applied_at IS NULL ORDER BY position",
    migration.id,
  )
  const all = new Map<string, Row[]>()
  for (const row of rows) all.set(row.group_key, [...(all.get(row.group_key) ?? []), row])
  const chosen: [string, Row[]][] = []
  let size = 0
  for (const entry of all) {
    if (size >= LIMITS.requestsPerApplyStep) break
    chosen.push(entry)
    size += entry[1].length
  }
  return chosen
}

async function applyRequests(store: Store, config: SeerrConfig, migration: Row): Promise<Prepared> {
  const groups = pendingGroups(store, migration)
  const reread = new Map<string, 'same' | SeerrFinalOutcome>()
  for (const [, rows] of groups)
    for (const row of rows) {
      const current = await sourceRequest(store, config, String(row.source_request_id))
      reread.set(
        String(row.source_request_id),
        current.state === 'removed'
          ? 'removed-from-seerr'
          : current.state === 'unreadable'
            ? 'source-unreadable'
            : sourceRequestFingerprint(current.request) === row.fingerprint &&
                (row.route_digest == null || current.route.digest === row.route_digest)
              ? 'same'
              : 'changed-in-seerr',
      )
    }
  const total = groups.reduce((n, [, rows]) => n + rows.length, 0)
  return {
    message: total ? `Added ${total} Seerr requests.` : 'Finished.',
    commit: (m) => {
      const now = Date.now()
      for (const [, rows] of groups) {
        const ids = rows.map((r) => String(r.source_request_id))
        const unchanged = ids.filter((i) => reread.get(i) === 'same')
        const results = new Map<
          string,
          { outcome: string; detail: string | null; interestId: string | null }
        >()
        for (const i of ids)
          if (reread.get(i) !== 'same')
            results.set(i, { outcome: reread.get(i)!, detail: null, interestId: null })
        if (unchanged.length)
          for (const r of applyGroup(
            store,
            m,
            planRequests(store, m, identityScopeOf(config), now, unchanged),
            now,
          ))
            results.set(r.sourceRequestId, r)
        for (const [sourceId, r] of results)
          store.run(
            'UPDATE seerr_migration_requests SET outcome=?,detail=?,interest_id=?,applied_at=? WHERE migration_id=? AND source_request_id=?',
            r.outcome,
            r.detail,
            r.interestId,
            now,
            m.id,
            sourceId,
          )
      }
      return groups.length ? {} : { phase: 'done', state: 'completed' }
    },
  }
}

async function stepWork(
  store: Store,
  config: SeerrConfig,
  migration: Row,
  cursor: Cursor,
): Promise<Prepared> {
  if (cursor.phase === 'users') return readUsers(store, config, migration, cursor)
  if (cursor.phase === 'requests') return readRequests(store, config, migration, cursor)
  if (cursor.phase === 'titles') return readTitles(store, config, migration)
  if (cursor.phase === 'people') return bindPeople(store, config)
  if (cursor.phase === 'apply') return applyRequests(store, config, migration)
  return fail(409, 'This move has nothing left to run.')
}

export async function runSeerrMigrationStep(
  store: Store,
  fresh: Fresh,
  migrationId: string,
  raw: unknown,
): Promise<SeerrMigrationStepResult> {
  administrator(store, fresh)
  ensure(store)
  const { step } = input(z.object({ step: z.number().int().min(1).max(1_000_000) }).strict(), raw)
  let migration = migrationRow(store, migrationId)
  if (step === migration.step && step > 0) {
    const stored = store.one(
      'SELECT message FROM seerr_migration_steps WHERE migration_id=? AND step=?',
      migrationId,
      step,
    )
    return {
      step,
      duplicate: true,
      message: stored?.message ?? '',
      migration: viewOf(store, migration),
    }
  }
  if (step !== migration.step + 1) fail(409, MOVED)
  if (!['reading', 'applying'].includes(migration.state))
    fail(409, 'This move has nothing left to run.')
  const release = lock(store, migrationId)
  try {
    const config = readyConfig(store, migration)
    await pinInstance(store, config, migration)
    migration = migrationRow(store, migrationId)
    const cursor = cursorOf(migration)
    const prepared = await stepWork(store, config, migration, cursor).catch((error: unknown) => {
      if (error instanceof SeerrSourceError && cursor.phase === 'titles')
        recordReadFailure(store, fresh, migrationId, step, error)
      throw error
    })
    store.transaction(() => {
      administrator(store, fresh)
      const current = migrationRow(store, migrationId)
      if (current.step !== step - 1 || current.state !== migration.state || current.active !== 1)
        fail(409, MOVED)
      readyConfig(store, current)
      const change = prepared.commit(current)
      const { state, ...cursorChange } = change
      const now = Date.now()
      const nextState = state ?? current.state
      store.run(
        'UPDATE seerr_migrations SET step=?,cursor=?,state=?,active=?,problem=?,updated_at=?,completed_at=? WHERE id=?',
        step,
        JSON.stringify({ ...cursorOf(current), ...cursorChange }),
        nextState,
        nextState === 'completed' || nextState === 'stale' ? null : 1,
        nextState === 'stale' ? CHURN : null,
        now,
        nextState === 'completed' ? now : null,
        migrationId,
      )
      store.run(
        'INSERT INTO seerr_migration_steps (migration_id,step,message,created_at) VALUES (?,?,?,?)',
        migrationId,
        step,
        prepared.message,
        now,
      )
    })
    return {
      step,
      duplicate: false,
      message: prepared.message,
      migration: viewOf(store, migrationRow(store, migrationId)),
    }
  } finally {
    release()
  }
}

const decisionSchema = z.union([
  z.object({ kind: z.literal('skip') }).strict(),
  z
    .object({
      kind: z.literal('profile'),
      profileId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
      historyWithoutRequestPermission: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('new-household'),
      username: z.string().min(1).max(100),
      name: z.string().min(1).max(80),
      ageLimit: z.number().int().min(0).max(21).nullable(),
      historyWithoutRequestPermission: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('new-profile'),
      accountId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
      name: z.string().min(1).max(40),
      ageLimit: z.number().int().min(0).max(21).nullable(),
      historyWithoutRequestPermission: z.boolean().optional(),
    })
    .strict(),
])

const historyChoice = (decision: { historyWithoutRequestPermission?: boolean }) =>
  decision.historyWithoutRequestPermission === true
    ? { historyWithoutRequestPermission: true as const }
    : {}

const storedDecision = (decision: z.output<typeof decisionSchema>): SeerrUserDecision => {
  if (decision.kind === 'skip') return { kind: 'skip' }
  if (decision.kind === 'new-household')
    return {
      kind: 'new-household',
      username: decision.username.normalize('NFKC').trim().toLowerCase(),
      name: decision.name.trim(),
      ageLimit: decision.ageLimit,
      ...historyChoice(decision),
    }
  if (decision.kind === 'new-profile')
    return {
      kind: 'new-profile',
      accountId: decision.accountId,
      name: decision.name.trim(),
      ageLimit: decision.ageLimit,
      ...historyChoice(decision),
    }
  return { kind: 'profile', profileId: decision.profileId, ...historyChoice(decision) }
}

export function decideSeerrUser(
  store: Store,
  fresh: Fresh,
  migrationId: string,
  sourceUserId: string,
  raw: unknown,
) {
  administrator(store, fresh)
  ensure(store)
  const decision = storedDecision(
    input(z.object({ decision: decisionSchema }).strict(), raw).decision,
  )
  if (!/^[1-9]\d{0,9}$/.test(sourceUserId)) fail(404, 'This Seerr person is not part of this move.')
  return store.transaction(() => {
    const migration = migrationRow(store, migrationId)
    if (migration.state !== 'review') fail(409, 'People can be chosen only while reviewing.')
    const config = readyConfig(store, migration)
    const users = usersOf(store, migration)
    const user =
      users.find((u) => String(u.source_user_id) === sourceUserId) ??
      fail(404, 'This Seerr person is not part of this move.')
    const problem = decisionProblem(store, config, users, user, decision)
    if (problem) fail(409, problem)
    store.run(
      'UPDATE seerr_migration_users SET decision=? WHERE migration_id=? AND source_user_id=?',
      JSON.stringify(decision),
      migrationId,
      sourceUserId,
    )
    store.run('UPDATE seerr_migrations SET updated_at=? WHERE id=?', Date.now(), migrationId)
    return viewOf(store, migrationRow(store, migrationId))
  })
}

export async function confirmSeerrMigration(
  store: Store,
  fresh: Fresh,
  migrationId: string,
  raw: unknown,
) {
  administrator(store, fresh)
  ensure(store)
  const confirmation = input(
    z.object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) }).strict(),
    raw,
  )
  let migration = migrationRow(store, migrationId)
  if (migration.reviewed_digest && migration.reviewed_digest === confirmation.digest)
    return { duplicate: true, migration: viewOf(store, migration) }
  if (migration.state !== 'review') fail(409, 'This move is not waiting for confirmation.')
  const config = readyConfig(store, migration)
  await pinInstance(store, config, migration)
  return store.transaction(() => {
    administrator(store, fresh)
    migration = migrationRow(store, migrationId)
    if (migration.state !== 'review') fail(409, MOVED)
    readyConfig(store, migration)
    const plan = currentPlan(store, migration)
    const users = usersOf(store, migration)
    for (const user of users)
      if (decisionProblem(store, config, users, user, decisionOf(user)))
        fail(409, 'A chosen profile changed since the review. Review the people again.')
    if (reviewDigest(store, migration, config, plan) !== confirmation.digest)
      fail(
        409,
        'Something changed in Lantern or Seerr since this review. Review it again before confirming.',
      )
    const scope = identityScopeOf(config)
    for (const user of users) {
      const decision = decisionOf(user)
      if (isNewTarget(decision)) {
        store.run(
          'INSERT INTO seerr_migration_reviewed_people (migration_id,source_user_id,profile_id,access,jellyfin_basis,seerr_basis) VALUES (?,?,?,?,?,?)',
          migrationId,
          user.source_user_id,
          `new:${user.source_user_id}`,
          'history-only',
          jellyfinBasis(store, scope, user, null),
          earlierSeerrProfile(store, scope, user),
        )
        store.run(
          'INSERT INTO seerr_migration_reviewed_targets (migration_id,source_user_id,target_basis) VALUES (?,?,?)',
          migrationId,
          user.source_user_id,
          targetBasis(store, decision),
        )
        continue
      }
      const live = decision.kind === 'profile' ? liveProfile(store, decision.profileId) : null
      if (decision.kind === 'profile' && live)
        store.run(
          'INSERT INTO seerr_migration_reviewed_people (migration_id,source_user_id,profile_id,access,jellyfin_basis,seerr_basis) VALUES (?,?,?,?,?,?)',
          migrationId,
          user.source_user_id,
          decision.profileId,
          accessOf(live.profile),
          jellyfinBasis(store, scope, user, decision.profileId),
          earlierSeerrProfile(store, scope, user),
        )
    }
    for (const p of plan)
      store.run(
        'UPDATE seerr_migration_requests SET outcome=?,detail=?,group_key=?,reviewed_plan=? WHERE migration_id=? AND source_request_id=?',
        p.outcome,
        p.detail,
        p.groupKey,
        p.outcome === 'import' ? JSON.stringify(reviewedPlanOf(p)) : null,
        migrationId,
        p.sourceRequestId,
      )
    store.run(
      "UPDATE seerr_migrations SET state='applying',reviewed_digest=?,confirmed_by=?,cursor=?,updated_at=? WHERE id=?",
      confirmation.digest,
      fresh().id,
      JSON.stringify({ phase: 'people', skip: 0, total: null, restarts: 0 } satisfies Cursor),
      Date.now(),
      migrationId,
    )
    return { duplicate: false, migration: viewOf(store, migrationRow(store, migrationId)) }
  })
}

export function cancelSeerrMigration(store: Store, fresh: Fresh, migrationId: string) {
  administrator(store, fresh)
  ensure(store)
  return store.transaction(() => {
    const migration = migrationRow(store, migrationId)
    if (!['reading', 'review', 'applying'].includes(migration.state))
      fail(409, 'This move has already finished.')
    if (running.get(store)?.has(migrationId))
      fail(409, 'A step of this move is running. Wait for it to finish.')
    store.run(
      "UPDATE seerr_migrations SET state='cancelled',active=NULL,updated_at=? WHERE id=?",
      Date.now(),
      migrationId,
    )
    store.run(
      "UPDATE seerr_migration_requests SET outcome='not-applied',applied_at=? WHERE migration_id=? AND outcome='import' AND applied_at IS NULL",
      Date.now(),
      migrationId,
    )
    return viewOf(store, migrationRow(store, migrationId))
  })
}

function requestView(
  store: Store,
  users: Map<string, Row>,
  p: PlannedRequest,
  stored: Row | undefined,
): SeerrMigrationRequest | null {
  const r = p.request
  if (!r) return null
  const name = (sourceId: string) => users.get(sourceId)?.name ?? `Seerr person ${sourceId}`
  return {
    sourceRequestId: p.sourceRequestId,
    kind: r.kind,
    tmdbId: r.tmdbId,
    titleName: p.titleName,
    year: p.titleYear,
    titleId: p.titleId,
    newTitle: !!p.newTitle,
    requester: { sourceUserId: r.requestedBy.id, name: name(r.requestedBy.id) },
    reviewer: r.modifiedBy ? { sourceUserId: r.modifiedBy.id, name: name(r.modifiedBy.id) } : null,
    status: r.status,
    quality: r.quality,
    seasons: r.seasons,
    missingSeasons: p.missingSeasons,
    requestedAt: r.createdAt,
    updatedAt: r.updatedAt,
    sourceAvailability: r.availability,
    outcome: (stored?.outcome ?? p.outcome) as SeerrFinalOutcome,
    detail: stored?.detail ?? p.detail,
    historyOnly: stored
      ? reviewedHistoryOnly(stored)
      : p.outcome === 'import' && p.access === 'history-only',
  }
}

export function seerrMigrationRequests(
  store: Store,
  fresh: Fresh,
  migrationId: string,
  query: URLSearchParams,
): SeerrRequestPage {
  administrator(store, fresh)
  ensure(store)
  const migration = migrationRow(store, migrationId)
  const offset = Number(query.get('offset') ?? 0)
  if (!Number.isInteger(offset) || offset < 0 || offset > LIMITS.maxRequests)
    fail(400, 'Choose a valid page.')
  const filter = query.get('filter') ?? 'all'
  if (!['all', 'import', 'refused'].includes(filter)) fail(400, 'Choose a valid filter.')
  const users = new Map(usersOf(store, migration).map((u) => [String(u.source_user_id), u]))
  const stored = new Map(
    storedOutcomes(store, migration).map((r) => [String(r.source_request_id), r]),
  )
  const confirmed = migration.state !== 'review' && migration.state !== 'reading'
  const all = planRequests(store, migration, identityScope(store, migration), Date.now())
    .map((p) => requestView(store, users, p, confirmed ? stored.get(p.sourceRequestId) : undefined))
    .filter((v): v is SeerrMigrationRequest => !!v)
    .filter((v) =>
      filter === 'all'
        ? true
        : filter === 'import'
          ? ['import', 'imported'].includes(v.outcome)
          : !['import', 'imported'].includes(v.outcome),
    )
  return { items: all.slice(offset, offset + LIMITS.itemsPerPage), total: all.length, offset }
}

function seasonNumbers(json: string): number[] | null {
  const seasons: { season: number }[] = JSON.parse(json)
  return seasons.length ? seasons.map((s) => s.season) : null
}

export function seerrMigrationReport(
  store: Store,
  fresh: Fresh,
  migrationId: string,
): SeerrMigrationReport {
  const admin = administrator(store, fresh)
  ensure(store)
  const migration = migrationRow(store, migrationId)
  const outcomes = storedOutcomes(store, migration)
  const imports = store.all(
    "SELECT * FROM seerr_request_imports WHERE migration_id=? AND outcome='imported'",
    migration.id,
  )
  const routeSummary = routeSummaryField(
    imports.map((i) => (i.route_state as SeerrRouteState | null) ?? null),
  )
  const interests = [...new Set(imports.map((i) => String(i.interest_id)))]
  const availability = { ready: 0, partial: 0, unavailable: 0 }
  const stateOf = new Map<string, 'ready' | 'partial' | 'unavailable'>()
  for (const interestId of interests) {
    const interest = store.one(
      'SELECT i.*,d.seasons FROM interests i LEFT JOIN request_decisions d ON d.interest_id=i.id WHERE i.id=?',
      interestId,
    )
    if (!interest) continue
    const title = titleDto(
      store,
      admin,
      store.one('SELECT * FROM titles WHERE id=?', interest.title_id)!,
    )
    const seasons: number[] | null = JSON.parse(interest.seasons ?? 'null')
    const state = scopeAvailability(
      title.kind,
      title.episodes,
      title.available,
      seasons,
      title.seasons,
    )
    availability[state]++
    stateOf.set(interestId, state)
  }
  const saidAvailable = imports.filter(
    (i) =>
      i.source_availability === 'available' &&
      (i.quality === '4k'
        ? !fourKAvailable(store, i.title_id, seasonNumbers(i.seasons))
        : stateOf.get(String(i.interest_id)) !== 'ready'),
  ).length
  const fourK = imports.filter((i) => i.quality === '4k')
  const held = Number(
    store.one(
      `SELECT COUNT(*) n FROM request_import_holds h JOIN interests hi ON hi.id=h.interest_id
       WHERE h.migration_id=? AND h.allowed_at IS NULL AND hi.withdrawn=0 AND h.requested_at=hi.requested_at`,
      migration.id,
    )!.n,
  )
  const notImported = new Map<string, number>()
  for (const o of outcomes)
    if (o.outcome && o.outcome !== 'imported' && o.outcome !== 'import')
      notImported.set(o.outcome, (notImported.get(o.outcome) ?? 0) + 1)
  return {
    id: migration.id,
    state: migration.state,
    serverName: migration.server_name,
    completedAt: migration.completed_at ?? null,
    imported: {
      requests: imports.length,
      titles: new Set(imports.map((i) => i.title_id)).size,
      people: new Set(imports.map((i) => i.profile_id)).size,
      newTitles: Number(
        store.one(
          'SELECT COUNT(*) n FROM seerr_imported_titles WHERE migration_id=?',
          migration.id,
        )!.n,
      ),
    },
    onHold: held,
    historyOnly: outcomes.filter((o) => o.outcome === 'imported' && reviewedHistoryOnly(o)).length,
    availability: {
      ...availability,
      fourKRequested: fourK.length,
      fourKAvailable: fourK.filter((i) =>
        fourKAvailable(store, i.title_id, seasonNumbers(i.seasons)),
      ).length,
      seerrSaidAvailableButNotInLantern: saidAvailable,
    },
    notImported: [...notImported.entries()].map(([outcome, count]) => ({
      outcome: outcome as SeerrFinalOutcome,
      count,
    })),
    excludedTitles: excludedTitlesOf(store, migration),
    limits: [
      ...JSON.parse(migration.read_limits),
      'Seerr does not list requests for titles it has blocklisted; those are not read.',
      'Lantern keeps one request per person and title. Several Seerr requests for the same title are combined, and each Seerr request number is kept.',
      'Seerr’s own availability label is kept for reference; what Lantern shows as available comes from its own files.',
      ...(routeSummary.routeSummary ? [ROUTE_NOTE_TEXT] : []),
    ],
    ...routeSummary,
  }
}

export async function routeSeerrMigration(context: {
  store: Store
  fresh: Fresh
  method: string
  path: string
  query: URLSearchParams
  parse: (schema: z.ZodType) => Promise<unknown>
}): Promise<{ status: number; body: unknown } | null> {
  const watchlists = await routeSeerrWatchlists(context)
  if (watchlists) return watchlists
  const { store, fresh, method, path, query, parse } = context
  const ok = (body: unknown, status = 200) => ({ status, body })
  const rest = path === PATH ? '' : path.slice(PATH.length + 1)
  const parts = rest ? rest.split('/') : []
  if (!parts.length && method === 'GET') return ok(seerrMigrationStatus(store, fresh))
  if (parts[0] === 'migrations' && parts.length === 1 && method === 'POST') {
    await parse(z.object({}).strict())
    return ok(await startSeerrMigration(store, fresh), 201)
  }
  if (parts[0] === 'holds' && parts.length === 1 && method === 'GET') {
    const admin = administrator(store, fresh)
    ensure(store)
    const offset = Number(query.get('offset') ?? 0)
    if (!Number.isInteger(offset) || offset < 0 || offset > 100000)
      fail(400, 'Choose a valid page.')
    return ok(heldRequests(store, admin, offset))
  }
  if (parts[0] === 'holds' && parts.length === 3 && parts[2] === 'allow' && method === 'POST') {
    const input = (await parse(
      z
        .object({
          acknowledgeQuality: z.boolean().optional(),
          acknowledgeRoute: z.boolean().optional(),
          routeDigest: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        })
        .strict(),
    )) as {
      acknowledgeQuality?: boolean
      acknowledgeRoute?: boolean
      routeDigest?: string
    }
    const admin = administrator(store, fresh)
    ensure(store)
    if (!/^[a-f0-9]{32}$/.test(parts[1])) fail(404, 'This request is not available.')
    return ok({
      hold: allowHeldRequest(store, admin, parts[1], input.acknowledgeQuality === true, {
        acknowledged: input.acknowledgeRoute === true,
        digest: input.routeDigest ?? null,
      }),
    })
  }
  if (parts[0] !== 'migrations' || parts.length < 2) return null
  const migrationId = parts[1]
  if (parts.length === 2 && method === 'GET')
    return ok(seerrMigrationView(store, fresh, migrationId))
  if (parts.length === 3 && parts[2] === 'requests' && method === 'GET')
    return ok(seerrMigrationRequests(store, fresh, migrationId, query))
  if (parts.length === 3 && parts[2] === 'report' && method === 'GET')
    return ok(seerrMigrationReport(store, fresh, migrationId))
  if (parts.length === 3 && parts[2] === 'steps' && method === 'POST')
    return ok(await runSeerrMigrationStep(store, fresh, migrationId, await parse(z.unknown())))
  if (parts.length === 4 && parts[2] === 'users' && method === 'POST')
    return ok(decideSeerrUser(store, fresh, migrationId, parts[3], await parse(z.unknown())))
  if (parts.length === 3 && parts[2] === 'confirm' && method === 'POST')
    return ok(await confirmSeerrMigration(store, fresh, migrationId, await parse(z.unknown())))
  if (
    parts.length === 6 &&
    parts[2] === 'titles' &&
    parts[5] === 'unavailable' &&
    method === 'POST'
  )
    return ok(
      await excludeUnreadableTitle(
        store,
        fresh,
        migrationId,
        parts[3],
        parts[4],
        await parse(z.unknown()),
      ),
    )
  if (parts.length === 3 && parts[2] === 'cancel' && method === 'POST') {
    await parse(z.object({}).strict())
    return ok(cancelSeerrMigration(store, fresh, migrationId))
  }
  return null
}
