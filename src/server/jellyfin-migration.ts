import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  DEFAULT_MIGRATION_OPTIONS,
  ITEM_MATCHES,
  ITEM_OUTCOMES,
  JELLYFIN_MIGRATION_LIMITS as LIMITS,
  JELLYFIN_MIGRATION_PATH as PATH,
  type ItemMatch,
  type LibraryScopeOutcome,
  type LibraryScopePlan,
  type MigrationConfiguration,
  type MigrationItem,
  type SeriesSpan,
  type MigrationOptions,
  type MigrationPhase,
  type MigrationReport,
  type MigrationState,
  type MigrationStatus,
  type MigrationStepResult,
  type MigrationSummary,
  type UnclassifiedReason,
  type MigrationUser,
  type MigrationView,
  type UserDecision,
} from '../lib/jellyfin-migration.ts'
import { Store, digest, fail, id, HttpError, type Row } from './store.ts'
import { metadataAdministrator, currentIdentity, identityAtCommit } from './metadata-sources.ts'
import {
  jellyfinConfiguration,
  jellyfinImage,
  jellyfinServer,
  type JellyfinConfig,
  type JellyfinMapping,
} from './jellyfin-source.ts'
import type { CheckedImage } from './artwork-store.ts'
import { seasonNativeId } from './external-identities.ts'
import {
  fingerprint,
  sourceItemsByIds,
  sourceItemsPage,
  sourceSubtitle,
  sourceLibraries,
  sourceUserStatePage,
  sourceUsers,
  type SourceItem,
} from './jellyfin-migration-source.ts'
import { libraryAssociations } from './jellyfin-migration-access.ts'
import {
  REASONS,
  kindOf,
  matchFileItem,
  matchSeries,
  planSubtitle,
  stagedItem,
  type SubtitlePlan,
} from './jellyfin-migration-match.ts'
import {
  activations,
  applyUserDecision,
  checkDecision,
  defaultDecision,
  householdChoices,
  profileChoices,
  profileRow,
  revokeActivation,
  userRef,
  type AccessContext,
} from './jellyfin-migration-users.ts'
import { identityProviderSignInRoutes } from './identity-provider.ts'
import { WAITING_FOR_FIRST_SIGN_IN } from './account-setup.ts'
import { consolidatedTitleIds } from './title-consolidation.ts'
import {
  attachable,
  attachedSinceReview,
  confirmAttachments,
  previewAttachments,
  type AttachmentDeps,
} from './source-episode-attachment.ts'
import {
  applyEpisode,
  applyState,
  applySubtitles,
  applyTitle,
  classificationCountry,
  bindFile,
  planChanges,
  planTitle,
} from './jellyfin-migration-apply.ts'
import {
  ensureJellyfinMigrationSchema,
  jellyfinMigrationSchemaPresent,
} from './jellyfin-migration-store.ts'
import {
  TASTE_REASONS,
  discardStagedFeedback,
  favouriteContradicted,
  plannedTaste,
  stageFeedback,
  tasteOutcomes,
  tasteStep,
} from './jellyfin-migration-taste.ts'
import {
  POLICY_GAP_LIMIT,
  policyEvidence,
  serializeFlags,
  personPolicy,
  storedUnsupported,
  userPolicy,
} from './jellyfin-migration-policy.ts'

type Fresh = () => Profile
const STALE =
  'The Jellyfin connection, its library mappings or its server changed. This migration cannot continue; start a new one.'
const MOVED = 'Another step ran first. Refresh to see where the migration is.'
const ACTIVE_STATES: MigrationState[] = ['inventory', 'review', 'applying']

const clocks = new WeakMap<Store, number>()
export function setJellyfinMigrationClock(store: Store, offsetMs: number) {
  if (offsetMs) clocks.set(store, offsetMs)
  else clocks.delete(store)
}
const now = (store: Store) => Date.now() + (clocks.get(store) ?? 0)

const running = new WeakMap<Store, Set<string>>()
function lock(store: Store, migrationId: string) {
  let held = running.get(store)
  if (!held) running.set(store, (held = new Set()))
  if (held.has(migrationId))
    fail(409, 'A migration step is already running. Wait for it to finish.')
  held.add(migrationId)
  return () => held!.delete(migrationId)
}

const administrator = (store: Store, fresh: Fresh) => metadataAdministrator(store, fresh)

function configurationOf(store: Store): MigrationConfiguration {
  const configured = jellyfinConfiguration(store)
  if (configured.state !== 'ready') return configured
  return {
    state: 'ready',
    libraries: configured.config.mappings.map((m) => ({
      library: m.library,
      name: m.name,
      kind: m.kind,
      online: m.online,
    })),
  }
}

function readyConfig(store: Store, migration?: Row): JellyfinConfig {
  const configured = jellyfinConfiguration(store)
  if (configured.state === 'off')
    fail(409, 'Connect Lantern to Jellyfin first (operator settings), then restart Lantern.')
  if (configured.state === 'invalid') fail(409, configured.problem)
  const config = (configured as { config: JellyfinConfig }).config
  if (migration && config.revision !== migration.config_revision) {
    markStale(store, migration.id)
    fail(409, STALE)
  }
  return config
}

function markStale(store: Store, migrationId: string) {
  store.run(
    "UPDATE jellyfin_migrations SET state='stale',active=NULL,problem=?,updated_at=? WHERE id=? AND active=1",
    STALE,
    now(store),
    migrationId,
  )
}

async function pinServer(store: Store, config: JellyfinConfig, migration: Row) {
  const server = await jellyfinServer(store, config)
  if (server.id !== migration.server_id) {
    markStale(store, migration.id)
    fail(409, STALE)
  }
}

function migrationRow(store: Store, migrationId: string) {
  if (!/^[a-f0-9]{32}$/.test(migrationId)) fail(404, 'This migration is not available.')
  return (
    store.one('SELECT * FROM jellyfin_migrations WHERE id=?', migrationId) ??
    fail(404, 'This migration is not available.')
  )
}

const optionsOf = (row: Row): MigrationOptions => ({
  ...DEFAULT_MIGRATION_OPTIONS,
  ...JSON.parse(row.options),
})
const librariesOf = (row: Row) => JSON.parse(row.libraries) as string[]
const cursorOf = (row: Row) => JSON.parse(row.cursor) as Record<string, any>

function mappingsOf(config: JellyfinConfig, row: Row) {
  const chosen = librariesOf(row)
  return chosen.map(
    (library) => config.mappings.find((m) => m.library === library) ?? fail(409, STALE),
  )
}
const typesFor = (mapping: JellyfinMapping): SourceItem['type'][] =>
  mapping.kind === 'movies'
    ? ['Movie']
    : mapping.kind === 'series'
      ? ['Series', 'Episode']
      : ['Movie', 'Series', 'Episode']

function recent(store: Store) {
  return store
    .all('SELECT * FROM jellyfin_migrations ORDER BY created_at DESC,rowid DESC LIMIT 10')
    .map((r) => ({
      id: r.id,
      state: r.state,
      serverName: r.server_name,
      createdAt: r.created_at,
      completedAt: r.completed_at ?? null,
    }))
}

export function migrationStatus(store: Store, fresh: Fresh): MigrationStatus {
  administrator(store, fresh)
  const present = jellyfinMigrationSchemaPresent(store)
  if (present) ensureJellyfinMigrationSchema(store)
  const active = present ? store.one('SELECT * FROM jellyfin_migrations WHERE active=1') : undefined
  return {
    configuration: configurationOf(store),
    active: active ? migrationView(store, active) : null,
    recent: present ? recent(store) : [],
    activations: activations(store),
    profiles: profileChoices(store, active?.server_id ?? null),
    households: householdChoices(store),
  }
}

function emptySummary(): MigrationSummary {
  return {
    matches: Object.fromEntries(ITEM_MATCHES.map((m) => [m, 0])) as Record<ItemMatch, number>,
    byKind: { movie: 0, series: 0, episode: 0 },
    planned: {
      details: 0,
      artwork: 0,
      people: 0,
      providerIds: 0,
      stills: 0,
      subtitlesLocal: 0,
      subtitlesCopy: 0,
      subtitlesUnsupported: 0,
      subtitlesNative: 0,
      viewing: 0,
      favourites: 0,
      keptNative: 0,
      conflictsState: 0,
      classified: 0,
    },
    outcomes: Object.fromEntries(ITEM_OUTCOMES.map((o) => [o, 0])) as MigrationSummary['outcomes'],
    unclassifiedRatings: [],
  }
}

type UserRowView = { row: Row; decision: UserDecision }
function usersOf(store: Store, migration: Row): UserRowView[] {
  return store
    .all(
      'SELECT * FROM jellyfin_migration_users WHERE migration_id=? ORDER BY name,ref',
      migration.id,
    )
    .map((row) => ({ row, decision: JSON.parse(row.decision) as UserDecision }))
}

const emptyScope: LibraryScopePlan = {
  mode: 'unrestricted',
  outcome: 'unrestricted',
  libraries: [],
  narrowed: [],
  unknownSources: 0,
}

function accessContext(store: Store, migration: Row): AccessContext {
  const configured = jellyfinConfiguration(store)
  return {
    migrationId: migration.id,
    mappings: configured.state === 'ready' ? configured.config.mappings : [],
    policy: policyEvidence(migration),
  }
}

function userViews(store: Store, migration: Row, users: UserRowView[]): MigrationUser[] {
  const others = users.map((u) => ({ ref: u.row.ref, decision: u.decision }))
  const access = accessContext(store, migration)
  return users.map(({ row, decision }) => {
    const check = checkDecision(store, migration.server_id, row, decision, others, access)
    const activation = store.one(
      `SELECT v.state,(${WAITING_FOR_FIRST_SIGN_IN}) waiting FROM jellyfin_migration_activations v
       JOIN accounts a ON a.id=v.account_id WHERE v.server_id=? AND v.source_user_id=?`,
      migration.server_id,
      row.source_user_id,
    )
    const applied = row.native_profile_id ? profileRow(store, row.native_profile_id) : null
    return {
      ref: row.ref,
      name: row.name,
      administrator: !!row.administrator,
      disabled: !!row.disabled,
      hasPassword: !!row.has_password,
      ageLimit: check.translation.age,
      ratingLevel: row.max_rating ?? null,
      ageTranslation: check.translation,
      restrictedLibraries: !row.all_libraries || !row.policy_known,
      libraryScope:
        row.outcome === 'applied' && row.library_outcome
          ? {
              ...(check.scope ?? emptyScope),
              outcome: row.library_outcome as LibraryScopeOutcome,
            }
          : check.scope,
      lastActivityAt: row.last_activity_at ?? null,
      stateEntries: Number(
        store.one(
          'SELECT COUNT(*) n FROM jellyfin_migration_user_items WHERE migration_id=? AND source_user_id=?',
          migration.id,
          row.source_user_id,
        )!.n,
      ),
      decision,
      target: applied
        ? { profileId: applied.id, profileName: applied.name, accountName: applied.account_name }
        : check.target,
      warnings: check.warnings,
      problem: migration.state === 'review' ? check.problem : (row.outcome_reason ?? null),
      outcome: row.outcome,
      activation: activation?.state ?? 'none',
      activationWaiting: !!activation?.waiting,
      policy: personPolicy(store, row, decision),
      consent: check.consent ?? null,
    }
  })
}

function unclassified(
  summary: MigrationSummary,
  rating: { label: string; reason: UnclassifiedReason },
) {
  ratingList((summary.unclassifiedRatings ??= []), rating)
}

function ratingList(
  list: NonNullable<MigrationSummary['unclassifiedRatings']>,
  rating: { label: string; reason: UnclassifiedReason },
) {
  const found = list.find((entry) => entry.label === rating.label)
  if (found) found.titles++
  else if (list.length < LIMITS.listPage) list.push({ ...rating, titles: 1 })
}

function plannedSummary(
  store: Store,
  migration: Row,
  summary: MigrationSummary,
  users: UserRowView[],
) {
  const options = optionsOf(migration)
  if (options.classification) summary.classificationCountry = classificationCountry(store)
  const configured = jellyfinConfiguration(store)
  const mappings =
    configured.state === 'ready'
      ? new Map(configured.config.mappings.map((m) => [m.library, m]))
      : new Map<string, JellyfinMapping>()
  for (const row of store.all(
    "SELECT * FROM jellyfin_migration_items WHERE migration_id=? AND match='exact' ORDER BY rowid",
    migration.id,
  )) {
    const item = stagedItem(row)
    if (row.kind !== 'episode') {
      const title = store.one('SELECT * FROM titles WHERE id=?', row.title_id)
      if (!title) continue
      const plan = planTitle(store, migration.server_id, item, title, options, false)
      if (Object.keys(plan.details).length) summary.planned.details++
      if (Object.keys(plan.art).length) summary.planned.artwork++
      if (plan.facts) summary.planned.people++
      if (plan.providers.length || plan.tmdb === 'record') summary.planned.providerIds++
      if (plan.kept.length) summary.planned.keptNative++
      if (plan.classification?.age != null)
        summary.planned.classified = (summary.planned.classified ?? 0) + 1
      if (plan.classification && plan.classification.age === null) {
        summary.planned.declassified = (summary.planned.declassified ?? 0) + 1
        ratingList((summary.withdrawnRatings ??= []), {
          label: plan.classification.label,
          reason: plan.classification.reason ?? 'missing',
        })
      }
      if (plan.unclassified) unclassified(summary, plan.unclassified)
    } else if (options.artwork && item.poster) {
      const still = store.one(
        'SELECT tag FROM jellyfin_migration_episode_art WHERE episode_id=?',
        row.episode_id,
      )
      if (still?.tag !== item.poster) summary.planned.stills++
    }
    const mapping = mappings.get(row.library_id)
    if (row.file_id && mapping && options.subtitles)
      for (const stream of item.subtitles) {
        const plan = planSubtitle(store, mapping, row.file_id, stream, {
          serverId: migration.server_id,
          itemId: row.item_id,
        })
        if (plan.state === 'local') summary.planned.subtitlesLocal++
        else if (plan.state === 'copy') summary.planned.subtitlesCopy++
        else if (plan.state === 'unsupported') summary.planned.subtitlesUnsupported++
        else if (plan.state === 'native') summary.planned.subtitlesNative++
      }
  }
  const mapped = users.filter((u) => u.decision.kind !== 'skip')
  for (const user of mapped) {
    for (const entry of store.all(
      `SELECT u.*,i.kind,i.title_id,i.episode_id FROM jellyfin_migration_user_items u
       JOIN jellyfin_migration_items i ON i.migration_id=u.migration_id AND i.item_id=u.item_id
       WHERE u.migration_id=? AND u.source_user_id=? AND i.match='exact'`,
      migration.id,
      user.row.source_user_id,
    )) {
      const wantsProgress = entry.kind !== 'series' && (entry.played || entry.position_ticks > 0)
      if (wantsProgress && options.viewing) {
        summary.planned.viewing++
        if (user.decision.kind === 'profile') {
          const native = store.one(
            `SELECT 1 FROM progress p WHERE p.profile_id=? AND p.item_id=? AND NOT EXISTS (
               SELECT 1 FROM jellyfin_migration_state s WHERE s.profile_id=p.profile_id AND s.item_id=p.item_id
                 AND s.kind='progress' AND s.completed=p.completed AND ABS(s.position-p.position)<0.5)`,
            user.decision.profileId,
            entry.episode_id ?? entry.title_id,
          )
          if (native) summary.planned.conflictsState++
        }
      }
      if (
        entry.favorite &&
        entry.kind !== 'episode' &&
        options.favourites &&
        !(
          options.likes &&
          favouriteContradicted(store, migration.id, entry.source_user_id, entry.item_id)
        )
      )
        summary.planned.favourites++
    }
  }
  if (options.likes) summary.planned.taste = plannedTaste(store, migration, users)
}

function itemsDigest(store: Store, migrationId: string) {
  const hash = digest(
    store
      .all(
        'SELECT item_id,match,fingerprint,title_id,episode_id,file_id FROM jellyfin_migration_items WHERE migration_id=? ORDER BY item_id',
        migrationId,
      )
      .map((r) =>
        [r.item_id, r.match, r.fingerprint, r.title_id, r.episode_id, r.file_id].join('|'),
      )
      .join('\n'),
  )
  return hash
}

function progressOf(store: Store, migration: Row): MigrationView['progress'] {
  const cursor = cursorOf(migration)
  const count = (sql: string) => Number(store.one(sql, migration.id)!.n)
  switch (migration.phase as MigrationPhase) {
    case 'items':
      return {
        done: count('SELECT COUNT(*) n FROM jellyfin_migration_items WHERE migration_id=?'),
        total: null,
        label: 'Reading the Jellyfin libraries',
      }
    case 'state':
      return {
        done: Number(cursor.u ?? 0),
        total: count('SELECT COUNT(*) n FROM jellyfin_migration_users WHERE migration_id=?'),
        label: 'Reading each person’s watched, resume and favourite state',
      }
    case 'finalize':
      return { done: 0, total: 1, label: 'Grouping series and checking conflicts' }
    case 'accounts':
      return { done: 0, total: 1, label: 'Setting up people' }
    case 'faces':
      return {
        done: Number(
          store.one(
            'SELECT COUNT(*) n FROM jellyfin_migration_person_art WHERE server_id=?',
            migration.server_id,
          )!.n,
        ),
        total: null,
        label: 'Copying cast photos',
      }
    case 'taste': {
      const outcomes = tasteOutcomes(store, migration.id)
      return {
        done: Object.values(outcomes).reduce((n, v) => n + v, 0) - outcomes.pending,
        total: Object.values(outcomes).reduce((n, v) => n + v, 0),
        label: 'Applying likes and dislikes',
      }
    }
    case 'titles':
    case 'episodes':
    case 'viewing': {
      const table =
        migration.phase === 'viewing' ? 'jellyfin_migration_user_items' : 'jellyfin_migration_items'
      const filter =
        migration.phase === 'viewing'
          ? ''
          : migration.phase === 'titles'
            ? "AND kind IN ('movie','series') AND match IN ('exact','grouped')"
            : "AND kind='episode' AND match IN ('exact','grouped')"
      return {
        done: count(
          `SELECT COUNT(*) n FROM ${table} WHERE migration_id=? ${filter} AND outcome<>'pending'`,
        ),
        total: count(`SELECT COUNT(*) n FROM ${table} WHERE migration_id=? ${filter}`),
        label:
          migration.phase === 'titles'
            ? 'Applying films and series'
            : migration.phase === 'episodes'
              ? 'Applying episodes, stills and subtitles'
              : 'Applying watched, resume and favourite state',
      }
    }
    default:
      return {
        done: 1,
        total: 1,
        label: migration.state === 'review' ? 'Ready for review' : 'Finished',
      }
  }
}

export function migrationView(store: Store, migration: Row): MigrationView {
  const summary = emptySummary()
  for (const r of store.all(
    'SELECT kind,match,outcome,COUNT(*) n FROM jellyfin_migration_items WHERE migration_id=? GROUP BY kind,match,outcome',
    migration.id,
  )) {
    summary.matches[r.match as ItemMatch] += r.n
    summary.byKind[r.kind as 'movie'] += r.n
    if (r.match === 'exact' || r.match === 'grouped')
      summary.outcomes[r.outcome as 'pending'] += r.n
  }
  const users = usersOf(store, migration)
  if (migration.state === 'review') plannedSummary(store, migration, summary, users)
  else if (optionsOf(migration).likes) summary.taste = tasteOutcomes(store, migration.id)
  const views = userViews(store, migration, users)
  const blockers: string[] = []
  if (migration.state === 'review') {
    for (const u of views)
      if (u.decision.kind !== 'skip' && u.problem) blockers.push(`${u.name}: ${u.problem}`)
    if (
      !summary.matches.exact &&
      !summary.matches.grouped &&
      !views.some((u) => u.decision.kind !== 'skip')
    )
      blockers.push('Nothing matched Lantern files and nobody is chosen for import.')
    if (consolidatedSinceReview(store, migration.id)) blockers.push(CONSOLIDATED_SINCE_REVIEW)
    if (attachedSinceReview(store, migration.id)) blockers.push(ATTACHED_SINCE_REVIEW)
  }
  const options = optionsOf(migration)
  const associations = libraryAssociations(
    store,
    migration.id,
    accessContext(store, migration).mappings,
  )
  const reviewDigest = digest(
    JSON.stringify({
      id: migration.id,
      revision: migration.config_revision,
      server: migration.server_id,
      libraries: librariesOf(migration),
      options,
      users: views.map((u) => [
        u.ref,
        u.decision,
        u.target,
        u.warnings,
        u.problem,
        u.ageTranslation,
        u.libraryScope,
        ...(migration.policy_read === 1 ? [u.consent ?? null] : []),
      ]),
      associations,
      items: itemsDigest(store, migration.id),
      planned: summary.planned,
      classification: [
        summary.classificationCountry ?? null,
        summary.withdrawnRatings ?? [],
        summary.unclassifiedRatings ?? [],
      ],
    }),
  )
  return {
    id: migration.id,
    state: migration.state,
    phase: migration.phase,
    step: migration.step,
    server: { name: migration.server_name, version: migration.server_version },
    libraries: librariesOf(migration).map((library) => ({
      library,
      ...resolveLibraryName(store, library),
    })),
    libraryAssociations: associations,
    options,
    likesAvailable: !!migration.likes_read,
    users: views,
    summary,
    digest:
      migration.state === 'review' ? reviewDigest : (migration.confirmed_digest ?? reviewDigest),
    canConfirm: migration.state === 'review' && blockers.length === 0,
    blockers,
    progress: progressOf(store, migration),
    problem: migration.problem ?? null,
    createdAt: migration.created_at,
    updatedAt: migration.updated_at,
    confirmedAt: migration.confirmed_at ?? null,
    completedAt: migration.completed_at ?? null,
  }
}

function resolveLibraryName(store: Store, library: string) {
  const configured = jellyfinConfiguration(store)
  const mapping =
    configured.state === 'ready'
      ? configured.config.mappings.find((m) => m.library === library)
      : undefined
  return { name: mapping?.name ?? library, kind: mapping?.kind ?? 'mixed' }
}

const startSchema = z
  .object({
    libraries: z.array(z.string().min(1).max(64)).min(1).max(16),
    classification: z.boolean().optional(),
  })
  .strict()

export async function startMigration(store: Store, fresh: Fresh, raw: unknown) {
  administrator(store, fresh)
  ensureJellyfinMigrationSchema(store)
  const input = startSchema.parse(raw)
  const config = readyConfig(store)
  const libraries = [...new Set(input.libraries)]
  for (const library of libraries) {
    const mapping = config.mappings.find((m) => m.library === library)
    if (!mapping) fail(400, 'Choose libraries that are mapped to Jellyfin.')
    if (!mapping!.online) fail(409, `The ${mapping!.name} library is offline. Nothing was started.`)
  }
  if (store.one('SELECT 1 FROM jellyfin_migrations WHERE active=1'))
    fail(409, 'A migration is already in progress. Continue or cancel it first.')
  const server = await jellyfinServer(store, config)
  const users = await sourceUsers(store, config)
  const folders = await sourceLibraries(store, config)
  const actor = administrator(store, fresh)
  const at = now(store)
  const migrationId = id()
  try {
    store.transaction(() => {
      if (readyConfig(store).revision !== config.revision) fail(409, STALE)
      store.run(
        `INSERT INTO jellyfin_migrations (id,profile_id,account_id,config_revision,server_id,server_name,server_version,libraries,options,state,active,phase,step,cursor,created_at,updated_at,likes_read,policy_read)
         VALUES (?,?,?,?,?,?,?,?,?,'inventory',1,'items',0,?,?,?,1,1)`,
        migrationId,
        actor.id,
        actor.accountId,
        config.revision,
        server.id,
        server.name,
        server.version,
        JSON.stringify(libraries),
        JSON.stringify({
          ...DEFAULT_MIGRATION_OPTIONS,
          classification: input.classification === true,
        }),
        JSON.stringify({ m: 0, t: 0, start: 0, total: null, restarts: 0 }),
        at,
        at,
      )
      for (const folder of folders)
        store.run(
          'INSERT INTO jellyfin_migration_libraries (migration_id,library_id,name,locations) VALUES (?,?,?,?)',
          migrationId,
          folder.id,
          folder.name,
          JSON.stringify(folder.locations),
        )
      for (const user of users)
        store.run(
          `INSERT INTO jellyfin_migration_users (migration_id,ref,source_user_id,name,administrator,disabled,has_password,max_rating,all_libraries,libraries,audio_language,subtitle_language,last_activity_at,decision,max_sub_rating,rating_invalid,block_unrated,policy_known,unsupported_policy,policy_flags)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          migrationId,
          userRef(server.id, user.id),
          user.id,
          user.name,
          user.administrator ? 1 : 0,
          user.disabled ? 1 : 0,
          user.hasPassword ? 1 : 0,
          user.maxRating,
          user.allLibraries ? 1 : 0,
          JSON.stringify(user.libraries),
          user.audioLanguage,
          user.subtitleLanguage,
          user.lastActivityAt,
          JSON.stringify(defaultDecision(store, server.id, user.id)),
          user.maxSubRating,
          user.ratingInvalid ? 1 : 0,
          JSON.stringify(user.blockUnrated),
          user.policyKnown ? 1 : 0,
          JSON.stringify(storedUnsupported(user.unsupportedPolicy, 'read')),
          serializeFlags(user.policyFlags),
        )
    })
  } catch (error) {
    if (
      error instanceof Error &&
      /UNIQUE constraint failed: jellyfin_migrations\.active/.test(error.message)
    )
      fail(409, 'A migration is already in progress. Continue or cancel it first.')
    throw error
  }
  return migrationView(store, migrationRow(store, migrationId))
}

type Prepared = {
  write: () => unknown
  phase: MigrationPhase
  cursor: Record<string, unknown>
  done?: boolean
}

async function inventoryItems(
  store: Store,
  config: JellyfinConfig,
  migration: Row,
): Promise<Prepared> {
  const cursor = cursorOf(migration)
  const mappings = mappingsOf(config, migration)
  const mapping = mappings[cursor.m]
  const types = typesFor(mapping)
  const type = types[cursor.t]
  await pinServer(store, config, migration)
  const page = await sourceItemsPage(
    store,
    config,
    migration.server_id,
    mapping,
    type,
    cursor.start,
  )
  if (cursor.total !== null && page.total !== cursor.total) {
    if (cursor.restarts >= LIMITS.segmentRestarts)
      fail(
        409,
        'Jellyfin’s library kept changing while it was being read. Try again when it is idle.',
      )
    return {
      write: () => {},
      phase: 'items',
      cursor: { ...cursor, start: 0, total: null, restarts: cursor.restarts + 1 },
    }
  }
  const staged: { item: SourceItem; match: Awaited<ReturnType<typeof matchFileItem>> }[] = []
  for (const item of page.items) {
    if (!item) continue
    if (item.type === 'Series')
      staged.push({
        item,
        match: {
          match: 'unmatched',
          reason: REASONS.pending,
          fileId: null,
          titleId: null,
          episodeId: null,
          identity: null,
        },
      })
    else
      staged.push({ item, match: await matchFileItem(store, migration.server_id, mapping, item) })
  }
  const nextStart = cursor.start + LIMITS.itemPage
  let next: Record<string, unknown> = { ...cursor, start: nextStart, total: page.total }
  let phase: MigrationPhase = 'items'
  if (nextStart >= page.total || page.items.length === 0) {
    const t = cursor.t + 1
    next =
      t < types.length
        ? { m: cursor.m, t, start: 0, total: null, restarts: 0 }
        : { m: cursor.m + 1, t: 0, start: 0, total: null, restarts: 0 }
    if (t >= types.length && cursor.m + 1 >= mappings.length) {
      phase = 'state'
      next = { u: 0, start: 0, total: null, restarts: 0 }
    }
  }
  return {
    phase,
    cursor: next,
    write: () => {
      for (const { item, match } of staged)
        store.run(
          `INSERT INTO jellyfin_migration_items (migration_id,item_id,kind,library_id,snapshot,fingerprint,match,reason,file_id,title_id,episode_id,identity)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(migration_id,item_id) DO UPDATE SET kind=excluded.kind,library_id=excluded.library_id,snapshot=excluded.snapshot,
             fingerprint=excluded.fingerprint,match=excluded.match,reason=excluded.reason,file_id=excluded.file_id,
             title_id=excluded.title_id,episode_id=excluded.episode_id,identity=excluded.identity
           WHERE excluded.match<>'outside' OR jellyfin_migration_items.match='outside'`,
          migration.id,
          item.id,
          kindOf(item.type),
          mapping.library,
          JSON.stringify(item),
          fingerprint(item),
          match.match,
          match.reason,
          match.fileId,
          match.titleId,
          match.episodeId,
          match.identity ? JSON.stringify(match.identity) : null,
        )
      return { read: page.items.length }
    },
  }
}

async function inventoryState(
  store: Store,
  config: JellyfinConfig,
  migration: Row,
): Promise<Prepared> {
  const cursor = cursorOf(migration)
  const users = store.all(
    'SELECT * FROM jellyfin_migration_users WHERE migration_id=? ORDER BY rowid',
    migration.id,
  )
  const user = users[cursor.u]
  if (!user) return { write: () => ({ read: 0 }), phase: 'finalize', cursor: {} }
  const page = await sourceUserStatePage(store, config, user.source_user_id, cursor.start)
  if (cursor.total !== null && page.total !== cursor.total) {
    if (cursor.restarts >= LIMITS.segmentRestarts)
      fail(
        409,
        'Jellyfin’s viewing state kept changing while it was being read. Try again when it is idle.',
      )
    return {
      write: () => {
        if (migration.likes_read) discardStagedFeedback(store, migration.id, user.source_user_id)
      },
      phase: 'state',
      cursor: { ...cursor, start: 0, total: null, restarts: cursor.restarts + 1 },
    }
  }
  const nextStart = cursor.start + LIMITS.userStatePage
  const finished = nextStart >= page.total
  const next = finished
    ? { u: cursor.u + 1, start: 0, total: null, restarts: 0 }
    : { ...cursor, start: nextStart, total: page.total }
  return {
    phase: finished && cursor.u + 1 >= users.length ? 'finalize' : 'state',
    cursor: finished && cursor.u + 1 >= users.length ? {} : next,
    write: () => {
      let kept = 0
      for (const entry of page.entries) {
        const staged = store.one(
          "SELECT kind,snapshot FROM jellyfin_migration_items WHERE migration_id=? AND item_id=? AND match IN ('exact','grouped','unmatched')",
          migration.id,
          entry.id,
        )
        if (!staged) continue
        if (migration.likes_read) stageFeedback(store, migration, user.source_user_id, entry)
        if (!entry.viewingState) continue
        store.run(
          `INSERT INTO jellyfin_migration_user_items (migration_id,source_user_id,item_id,type,played,position_ticks,play_count,favorite,last_played_at)
           VALUES (?,?,?,?,?,?,?,?,?)
           ON CONFLICT(migration_id,source_user_id,item_id) DO UPDATE SET type=excluded.type,played=excluded.played,
             position_ticks=excluded.position_ticks,play_count=excluded.play_count,favorite=excluded.favorite,
             last_played_at=excluded.last_played_at`,
          migration.id,
          user.source_user_id,
          entry.id,
          entry.type,
          entry.played ? 1 : 0,
          entry.positionTicks,
          entry.playCount,
          entry.favorite ? 1 : 0,
          entry.lastPlayedAt,
        )
        kept++
      }
      return { read: page.entries.filter((entry) => entry.viewingState).length, kept }
    },
  }
}

function finalize(store: Store, migration: Row): Prepared {
  return {
    phase: 'review',
    cursor: {},
    write: () => {
      for (const series of store.all(
        "SELECT * FROM jellyfin_migration_items WHERE migration_id=? AND kind='series'",
        migration.id,
      )) {
        const titles = store
          .all(
            "SELECT DISTINCT title_id FROM jellyfin_migration_items WHERE migration_id=? AND kind='episode' AND match='exact' AND json_extract(snapshot,'$.seriesId')=?",
            migration.id,
            series.item_id,
          )
          .map((r) => r.title_id as string)
        const matched = matchSeries(store, migration.server_id, stagedItem(series), titles)
        store.run(
          'UPDATE jellyfin_migration_items SET match=?,reason=?,title_id=? WHERE migration_id=? AND item_id=?',
          matched.match,
          matched.reason,
          matched.titleId,
          migration.id,
          series.item_id,
        )
      }
      for (const [kind, column] of [
        ["IN ('movie','series')", 'title_id'],
        ["='episode'", 'episode_id'],
      ])
        store.run(
          `UPDATE jellyfin_migration_items SET match='grouped',reason=? WHERE migration_id=? AND match='exact' AND kind ${kind}
           AND ${column} IN (SELECT ${column} FROM jellyfin_migration_items WHERE migration_id=? AND match='exact' AND kind ${kind}
             GROUP BY ${column} HAVING COUNT(*)>1)`,
          REASONS.grouped,
          migration.id,
          migration.id,
        )
      for (const season of store.all(
        `SELECT json_extract(i.snapshot,'$.seasonId') season_id,GROUP_CONCAT(DISTINCT e.title_id || ':' || e.season) natives
         FROM jellyfin_migration_items i JOIN episodes e ON e.id=i.episode_id
         WHERE i.migration_id=? AND i.kind='episode' AND i.match IN ('exact','grouped') AND json_extract(i.snapshot,'$.seasonId') IS NOT NULL
         GROUP BY season_id`,
        migration.id,
      )) {
        const natives = String(season.natives).split(',')
        if (natives.length !== 1) continue
        store.run(
          `UPDATE jellyfin_migration_items SET identity=json_set(COALESCE(identity,'{}'),'$.season',?)
           WHERE migration_id=? AND kind='episode' AND json_extract(snapshot,'$.seasonId')=?`,
          natives[0],
          migration.id,
          season.season_id,
        )
      }
      store.run(
        "UPDATE jellyfin_migrations SET state='review' WHERE id=? AND state='inventory'",
        migration.id,
      )
      return { finalized: true }
    },
  }
}

const CONSENT_CHANGED =
  'This person’s Jellyfin limits or chosen Lantern profile changed after you confirmed. Start a new migration to bring this person across.'
const PEOPLE_CHANGED =
  'Changed or removed in Jellyfin after the review. Start a new migration to bring this person across.'

async function changedSourceLibraries(store: Store, config: JellyfinConfig, migration: Row) {
  const current = (await sourceLibraries(store, config))
    .map((folder) => [folder.id, folder.name, JSON.stringify(folder.locations)].join('|'))
    .sort()
  const reviewed = store
    .all(
      'SELECT library_id,name,locations FROM jellyfin_migration_libraries WHERE migration_id=?',
      migration.id,
    )
    .map((row) => [row.library_id, row.name, row.locations].join('|'))
    .sort()
  return JSON.stringify(current) !== JSON.stringify(reviewed)
}

async function changedPeople(store: Store, config: JellyfinConfig, migration: Row) {
  const current = new Map((await sourceUsers(store, config)).map((u) => [u.id, u]))
  const changed = new Map<string, string>()
  const read = migration.policy_read === 1
  for (const { row, decision } of usersOf(store, migration)) {
    if (decision.kind === 'skip') continue
    const user = current.get(row.source_user_id)
    if (
      !user ||
      user.name !== row.name ||
      user.administrator !== !!row.administrator ||
      user.disabled !== !!row.disabled ||
      user.hasPassword !== !!row.has_password ||
      user.maxRating !== (row.max_rating ?? null) ||
      user.maxSubRating !== (row.max_sub_rating ?? null) ||
      user.ratingInvalid !== !!row.rating_invalid ||
      JSON.stringify(user.blockUnrated) !== row.block_unrated ||
      user.policyKnown !== !!row.policy_known ||
      JSON.stringify(storedUnsupported(user.unsupportedPolicy, read ? 'read' : 'legacy')) !==
        row.unsupported_policy ||
      (read && serializeFlags(user.policyFlags) !== row.policy_flags) ||
      user.allLibraries !== !!row.all_libraries ||
      JSON.stringify(user.libraries) !== row.libraries
    )
      changed.set(row.ref, row.name)
  }
  return changed
}

async function applyAccounts(
  store: Store,
  config: JellyfinConfig,
  migration: Row,
  actor: () => Profile,
): Promise<Prepared> {
  await pinServer(store, config, migration)
  const changed = await changedPeople(store, config, migration)
  const changedLibraries = await changedSourceLibraries(store, config, migration)
  return {
    phase: 'titles',
    cursor: { after: 0 },
    write: () => {
      const users = usersOf(store, migration)
      const others = users.map((u) => ({ ref: u.row.ref, decision: u.decision }))
      const access = accessContext(store, migration)
      let applied = 0
      for (const { row, decision } of users) {
        if (row.outcome !== 'pending') continue
        if (decision.kind === 'skip') {
          store.run(
            "UPDATE jellyfin_migration_users SET outcome='skipped' WHERE migration_id=? AND ref=?",
            migration.id,
            row.ref,
          )
          continue
        }
        if (changed.has(row.ref) || (changedLibraries && !row.all_libraries)) {
          store.run(
            "UPDATE jellyfin_migration_users SET outcome='refused',outcome_reason=? WHERE migration_id=? AND ref=?",
            PEOPLE_CHANGED,
            migration.id,
            row.ref,
          )
          continue
        }
        const check = checkDecision(store, migration.server_id, row, decision, others, access)
        if (
          !check.problem &&
          migration.policy_read === 1 &&
          (!check.consent || row.reviewed_consent !== JSON.stringify(check.consent))
        ) {
          store.run(
            "UPDATE jellyfin_migration_users SET outcome='refused',outcome_reason=? WHERE migration_id=? AND ref=?",
            CONSENT_CHANGED,
            migration.id,
            row.ref,
          )
          continue
        }
        if (check.problem) {
          store.run(
            "UPDATE jellyfin_migration_users SET outcome='refused',outcome_reason=? WHERE migration_id=? AND ref=?",
            check.problem,
            migration.id,
            row.ref,
          )
          continue
        }
        const disposition =
          migration.policy_read === 1 ? JSON.stringify(userPolicy(store, row, decision)) : null
        const result = applyUserDecision(
          store,
          migration,
          actor(),
          row,
          decision,
          check,
          now(store),
        )
        store.run(
          "UPDATE jellyfin_migration_users SET outcome='applied',native_profile_id=?,library_outcome=?,consent=?,policy_disposition=? WHERE migration_id=? AND ref=?",
          result.profileId,
          result.libraryOutcome,
          migration.policy_read === 1 ? row.reviewed_consent : null,
          disposition,
          migration.id,
          row.ref,
        )
        applied++
      }
      return { applied }
    },
  }
}

const mappingFor = (config: JellyfinConfig, library: string) =>
  config.mappings.find((m) => m.library === library) ?? fail(409, STALE)

async function fetchImages(
  store: Store,
  config: JellyfinConfig,
  jobs: { key: string; itemId: string; slot: 'poster' | 'backdrop'; tag: string }[],
) {
  const images = new Map<string, CheckedImage>()
  for (let i = 0; i < jobs.length; i += 4)
    await Promise.all(
      jobs.slice(i, i + 4).map(async (job) => {
        const result = await jellyfinImage(store, config, job.itemId, job.slot, job.tag)
        if (result.state === 'ok') images.set(job.key, result.image)
      }),
    )
  return images
}

type FilePrep = {
  row: Row
  item: SourceItem
  verdict: 'ok' | 'source-changed' | 'skipped'
  reason: string | null
  identity: { fileId: string; path: string; identity: Record<string, string> } | null
  subtitles: { index: number; plan: SubtitlePlan }[]
  copies: Map<number, Uint8Array>
}

async function prepareItems(
  store: Store,
  config: JellyfinConfig,
  migration: Row,
  rows: Row[],
  options: MigrationOptions,
): Promise<FilePrep[]> {
  const current = await sourceItemsByIds(
    store,
    config,
    migration.server_id,
    rows.map((r) => r.item_id),
  )
  const prepared: FilePrep[] = []
  for (const row of rows) {
    const item = current.get(row.item_id)
    const base: FilePrep = {
      row,
      item: item ?? stagedItem(row),
      verdict: 'ok',
      reason: null,
      identity: null,
      subtitles: [],
      copies: new Map(),
    }
    if (!item) {
      prepared.push({
        ...base,
        verdict: 'source-changed',
        reason: 'Jellyfin no longer has this item.',
      })
      continue
    }
    if (fingerprint(item) !== row.fingerprint) {
      prepared.push({
        ...base,
        verdict: 'source-changed',
        reason:
          'This item changed in Jellyfin after the review. Start a new migration to include it.',
      })
      continue
    }
    if (row.file_id && row.identity) {
      const reviewed = JSON.parse(row.identity)
      const checked = await currentIdentity(store, reviewed.path, row.library_id)
      if (
        'refusal' in checked ||
        ['device', 'inode', 'size', 'mtime'].some(
          (k) => (checked.identity as Record<string, string>)[k] !== reviewed[k],
        )
      ) {
        prepared.push({
          ...base,
          verdict: 'skipped',
          reason: 'This Lantern file changed after the review. Scan the library and migrate again.',
        })
        continue
      }
      base.identity = {
        fileId: row.file_id,
        path: reviewed.path,
        identity: {
          device: reviewed.device,
          inode: reviewed.inode,
          size: reviewed.size,
          mtime: reviewed.mtime,
        },
      }
      if (options.subtitles && row.match === 'exact') {
        const mapping = mappingFor(config, row.library_id)
        base.subtitles = item.subtitles.map((s) => ({
          index: s.index,
          plan: planSubtitle(store, mapping, row.file_id, s, {
            serverId: migration.server_id,
            itemId: row.item_id,
          }),
        }))
        for (const { index, plan } of base.subtitles)
          if (plan.state === 'copy' && item.mediaSourceId) {
            const bytes = await sourceSubtitle(
              store,
              config,
              item.id,
              item.mediaSourceId,
              index,
              plan.format,
            )
            if (bytes) base.copies.set(index, bytes)
          }
      }
    }
    prepared.push(base)
  }
  return prepared
}

function settle(
  store: Store,
  migrationId: string,
  row: Row,
  outcome: string,
  reason: string | null,
) {
  store.run(
    'UPDATE jellyfin_migration_items SET outcome=?,outcome_reason=? WHERE migration_id=? AND item_id=?',
    outcome,
    reason,
    migrationId,
    row.item_id,
  )
}

function fileStillSame(store: Store, prep: FilePrep, library: string) {
  if (!prep.identity) return true
  return identityAtCommit(
    store,
    {
      fileId: prep.identity.fileId,
      path: prep.identity.path,
      identity: prep.identity.identity as never,
    },
    library,
  )
}

async function applyTitlesStep(
  store: Store,
  config: JellyfinConfig,
  migration: Row,
  actor: () => Profile,
): Promise<Prepared> {
  const cursor = cursorOf(migration)
  const rows = store.all(
    `SELECT rowid,* FROM jellyfin_migration_items WHERE migration_id=? AND kind IN ('movie','series')
     AND match IN ('exact','grouped') AND outcome='pending' AND rowid>? ORDER BY rowid LIMIT ?`,
    migration.id,
    cursor.after ?? 0,
    LIMITS.applyTitles,
  )
  if (!rows.length) return { write: () => ({ applied: 0 }), phase: 'faces', cursor: { after: '' } }
  await pinServer(store, config, migration)
  const options = optionsOf(migration)
  requireReviewedCountry(store, migration)
  const prepared = await prepareItems(store, config, migration, rows, options)
  const jobs: { key: string; itemId: string; slot: 'poster' | 'backdrop'; tag: string }[] = []
  for (const prep of prepared) {
    if (prep.verdict !== 'ok' || prep.row.match !== 'exact') continue
    const title = store.one('SELECT * FROM titles WHERE id=?', prep.row.title_id)
    if (!title) continue
    const plan = planTitle(store, migration.server_id, prep.item, title, options, false)
    for (const slot of ['poster', 'backdrop'] as const) {
      const tag = plan.art[slot]
      if (tag) jobs.push({ key: `${prep.item.id}:${slot}`, itemId: prep.item.id, slot, tag })
    }
  }
  const images = await fetchImages(store, config, jobs)
  return {
    phase: 'titles',
    cursor: { after: rows[rows.length - 1].rowid },
    write: () => {
      requireReviewedCountry(store, migrationRow(store, migration.id))
      const counts = { applied: 0, changed: 0, skipped: 0 }
      for (const prep of prepared) {
        if (prep.verdict !== 'ok') {
          settle(store, migration.id, prep.row, prep.verdict, prep.reason)
          counts[prep.verdict === 'source-changed' ? 'changed' : 'skipped']++
          continue
        }
        if (!fileStillSame(store, prep, prep.row.library_id)) {
          settle(
            store,
            migration.id,
            prep.row,
            'skipped',
            'This Lantern file changed during the migration.',
          )
          counts.skipped++
          continue
        }
        const result = applyTitle(
          store,
          migration,
          actor(),
          prep.item,
          prep.row.title_id,
          options,
          prep.row.match === 'grouped',
          {
            poster: images.get(`${prep.item.id}:poster`),
            backdrop: images.get(`${prep.item.id}:backdrop`),
          },
          now(store),
        )
        if (!result.applied) {
          settle(store, migration.id, prep.row, 'skipped', result.reason)
          counts.skipped++
          continue
        }
        if (prep.row.file_id) {
          bindFile(store, migration.server_id, prep.item, prep.row.file_id)
          applySubtitles(
            store,
            migration,
            prep.item,
            prep.row.file_id,
            prep.subtitles,
            prep.copies,
            now(store),
          )
        }
        settle(store, migration.id, prep.row, 'applied', result.reason)
        counts.applied++
      }
      return counts
    },
  }
}

async function applyFacesStep(
  store: Store,
  config: JellyfinConfig,
  migration: Row,
): Promise<Prepared> {
  const cursor = cursorOf(migration)
  const options = optionsOf(migration)
  const pairs =
    options.people && options.artwork
      ? store.all<{ person: string; tag: string }>(
          `SELECT person,MAX(tag) tag FROM (
             SELECT json_extract(c.value,'$.person') person,json_extract(c.value,'$.photo') tag
             FROM jellyfin_migration_title_facts f,json_each(f.facts,'$.cast') c WHERE f.server_id=?)
           WHERE person IS NOT NULL AND tag IS NOT NULL AND person>? GROUP BY person ORDER BY person LIMIT ?`,
          migration.server_id,
          String(cursor.after ?? ''),
          LIMITS.castPhotos,
        )
      : []
  if (!pairs.length)
    return { write: () => ({ copied: 0 }), phase: 'episodes', cursor: { after: 0 } }
  const stored = (person: string) =>
    store.one<{ tag: string }>(
      'SELECT tag FROM jellyfin_migration_person_art WHERE server_id=? AND person_id=?',
      migration.server_id,
      person,
    )?.tag
  const needed = pairs.filter((p) => stored(p.person) !== p.tag)
  if (needed.length) await pinServer(store, config, migration)
  const images = await fetchImages(
    store,
    config,
    needed.map((p) => ({ key: p.person, itemId: p.person, slot: 'poster' as const, tag: p.tag })),
  )
  return {
    phase: 'faces',
    cursor: { after: pairs[pairs.length - 1].person },
    write: () => {
      let copied = 0
      for (const pair of needed) {
        const image = images.get(pair.person)
        if (!image || stored(pair.person) === pair.tag) continue
        const used = Number(
          store.one(
            'SELECT COALESCE(SUM(size),0) n FROM jellyfin_migration_person_art WHERE NOT (server_id=? AND person_id=?)',
            migration.server_id,
            pair.person,
          )!.n,
        )
        if (used + image.bytes.length > LIMITS.castPhotoBytes) break
        store.run(
          `INSERT INTO jellyfin_migration_person_art (server_id,person_id,tag,sha256,mime,width,height,size,bytes,migration_id,at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(server_id,person_id) DO UPDATE SET tag=excluded.tag,sha256=excluded.sha256,mime=excluded.mime,
             width=excluded.width,height=excluded.height,size=excluded.size,bytes=excluded.bytes,
             migration_id=excluded.migration_id,at=excluded.at`,
          migration.server_id,
          pair.person,
          pair.tag,
          image.sha256,
          image.mime,
          image.width,
          image.height,
          image.bytes.length,
          image.bytes,
          migration.id,
          now(store),
        )
        copied++
      }
      return { copied }
    },
  }
}

async function applyEpisodesStep(
  store: Store,
  config: JellyfinConfig,
  migration: Row,
): Promise<Prepared> {
  const cursor = cursorOf(migration)
  const rows = store.all(
    `SELECT rowid,* FROM jellyfin_migration_items WHERE migration_id=? AND kind='episode'
     AND match IN ('exact','grouped') AND outcome='pending' AND rowid>? ORDER BY rowid LIMIT ?`,
    migration.id,
    cursor.after ?? 0,
    LIMITS.applyEpisodes,
  )
  if (!rows.length) return { write: () => ({ applied: 0 }), phase: 'viewing', cursor: { after: 0 } }
  await pinServer(store, config, migration)
  const options = optionsOf(migration)
  const prepared = await prepareItems(store, config, migration, rows, options)
  const jobs = prepared
    .filter(
      (p) => p.verdict === 'ok' && p.row.match === 'exact' && options.artwork && p.item.poster,
    )
    .filter(
      (p) =>
        store.one(
          'SELECT tag FROM jellyfin_migration_episode_art WHERE episode_id=?',
          p.row.episode_id,
        )?.tag !== p.item.poster,
    )
    .map((p) => ({
      key: p.item.id,
      itemId: p.item.id,
      slot: 'poster' as const,
      tag: p.item.poster!,
    }))
  const images = await fetchImages(store, config, jobs)
  return {
    phase: 'episodes',
    cursor: { after: rows[rows.length - 1].rowid },
    write: () => {
      const counts = { applied: 0, changed: 0, skipped: 0 }
      for (const prep of prepared) {
        if (prep.verdict !== 'ok') {
          settle(store, migration.id, prep.row, prep.verdict, prep.reason)
          counts[prep.verdict === 'source-changed' ? 'changed' : 'skipped']++
          continue
        }
        if (!fileStillSame(store, prep, prep.row.library_id)) {
          settle(
            store,
            migration.id,
            prep.row,
            'skipped',
            'This Lantern file changed during the migration.',
          )
          counts.skipped++
          continue
        }
        const grouped = prep.row.match === 'grouped'
        const season = prep.row.identity ? (JSON.parse(prep.row.identity).season ?? null) : null
        const result = applyEpisode(
          store,
          migration,
          prep.item,
          prep.row.episode_id,
          grouped ? null : season,
          grouped ? null : (images.get(prep.item.id) ?? null),
          grouped ? { ...options, details: false, people: false } : options,
          now(store),
        )
        if (!result.applied) {
          settle(store, migration.id, prep.row, 'skipped', result.reason)
          counts.skipped++
          continue
        }
        bindFile(store, migration.server_id, prep.item, prep.row.file_id)
        applySubtitles(
          store,
          migration,
          prep.item,
          prep.row.file_id,
          prep.subtitles,
          prep.copies,
          now(store),
        )
        settle(store, migration.id, prep.row, 'applied', null)
        counts.applied++
      }
      return counts
    },
  }
}

function applyViewingStep(store: Store, migration: Row): Prepared {
  const cursor = cursorOf(migration)
  const rows = store.all(
    `SELECT u.rowid,u.*,i.kind,i.title_id,i.episode_id,i.match,i.outcome item_outcome,i.snapshot,
       m.native_profile_id,m.outcome user_outcome
     FROM jellyfin_migration_user_items u
     JOIN jellyfin_migration_items i ON i.migration_id=u.migration_id AND i.item_id=u.item_id
     JOIN jellyfin_migration_users m ON m.migration_id=u.migration_id AND m.source_user_id=u.source_user_id
     WHERE u.migration_id=? AND u.outcome='pending' AND u.rowid>? ORDER BY u.rowid LIMIT ?`,
    migration.id,
    cursor.after ?? 0,
    LIMITS.applyState,
  )
  if (!rows.length && optionsOf(migration).likes)
    return { phase: 'taste', cursor: { after: 0 }, write: () => ({ applied: 0 }) }
  if (!rows.length)
    return {
      phase: 'done',
      cursor: {},
      done: true,
      write: () => ({ applied: 0 }),
    }
  const options = optionsOf(migration)
  return {
    phase: 'viewing',
    cursor: { after: rows[rows.length - 1].rowid },
    write: () => {
      const counts = { applied: 0, kept: 0, skipped: 0 }
      for (const row of rows) {
        const mark = (outcome: string, reason: string) =>
          store.run(
            'UPDATE jellyfin_migration_user_items SET outcome=?,outcome_reason=? WHERE migration_id=? AND source_user_id=? AND item_id=?',
            outcome,
            reason,
            migration.id,
            row.source_user_id,
            row.item_id,
          )
        if (row.user_outcome !== 'applied' || !row.native_profile_id) {
          mark('skipped', 'This person was not imported.')
          counts.skipped++
          continue
        }
        if (row.match !== 'exact' || row.item_outcome !== 'applied') {
          mark(
            'skipped',
            row.match === 'grouped'
              ? 'Several Jellyfin items match this Lantern item; their states are not combined.'
              : 'This item was not matched to a Lantern file.',
          )
          counts.skipped++
          continue
        }
        const item = JSON.parse(row.snapshot) as SourceItem
        const contradicted =
          !!options.likes &&
          options.favourites &&
          !!row.favorite &&
          favouriteContradicted(store, migration.id, row.source_user_id, row.item_id)
        const outcomes = applyState(
          store,
          migration,
          row.native_profile_id,
          {
            sourceUserId: row.source_user_id,
            played: !!row.played,
            positionTicks: row.position_ticks,
            playCount: row.play_count,
            favorite: !!row.favorite && !contradicted,
            lastPlayedAt: row.last_played_at,
            runtimeTicks: item.runtimeTicks,
            type: row.type,
          },
          {
            titleId: row.title_id,
            itemId: row.kind === 'episode' ? row.episode_id : row.title_id,
            episodeId: row.kind === 'episode' ? row.episode_id : null,
          },
          options,
          now(store),
        )
        if (contradicted)
          outcomes.push({
            kind: 'favorite',
            status: 'skipped',
            reason: TASTE_REASONS.contradiction,
          })
        const applied = outcomes.some((o) => o.status === 'applied')
        const kept = outcomes.some((o) => o.status === 'kept')
        mark(
          applied ? 'applied' : kept ? 'kept' : 'skipped',
          outcomes.map((o) => o.reason).join(' '),
        )
        counts[applied ? 'applied' : kept ? 'kept' : 'skipped']++
      }
      return counts
    },
  }
}

function applyTasteStep(store: Store, migration: Row): Prepared {
  const step = tasteStep(
    store,
    migration,
    Number(cursorOf(migration).after ?? 0),
    LIMITS.applyState,
    now(store),
  )
  if (step.done) return { phase: 'done', cursor: {}, done: true, write: () => ({ applied: 0 }) }
  return { phase: 'taste', cursor: { after: step.after }, write: step.write }
}

const stepSchema = z.object({ step: z.number().int().min(1).max(10_000_000) }).strict()

export async function runStep(
  store: Store,
  fresh: Fresh,
  migrationId: string,
  raw: unknown,
): Promise<MigrationStepResult> {
  administrator(store, fresh)
  ensureJellyfinMigrationSchema(store)
  const { step } = stepSchema.parse(raw)
  const migration = migrationRow(store, migrationId)
  if (step === migration.step && migration.last_result)
    return { step, duplicate: true, migration: migrationView(store, migration) }
  if (step !== migration.step + 1) fail(409, MOVED)
  if (migration.state === 'review')
    fail(409, 'Review and confirm the migration before applying it.')
  if (migration.state !== 'inventory' && migration.state !== 'applying')
    fail(409, 'This migration is no longer running.')
  const release = lock(store, migration.id)
  try {
    const config = readyConfig(store, migration)
    const actor = () => administrator(store, fresh)
    let prepared: Prepared
    try {
      switch (migration.phase as MigrationPhase) {
        case 'items':
          prepared = await inventoryItems(store, config, migration)
          break
        case 'state':
          prepared = await inventoryState(store, config, migration)
          break
        case 'finalize':
          prepared = finalize(store, migration)
          break
        case 'accounts':
          prepared = await applyAccounts(store, config, migration, actor)
          break
        case 'titles':
          prepared = await applyTitlesStep(store, config, migration, actor)
          break
        case 'faces':
          prepared = await applyFacesStep(store, config, migration)
          break
        case 'episodes':
          prepared = await applyEpisodesStep(store, config, migration)
          break
        case 'viewing':
          prepared = applyViewingStep(store, migration)
          break
        case 'taste':
          prepared = applyTasteStep(store, migration)
          break
        default:
          return fail(409, 'This migration is no longer running.')
      }
    } catch (error) {
      if (error instanceof HttpError && error.status !== 409)
        store.run(
          'UPDATE jellyfin_migrations SET problem=?,updated_at=? WHERE id=? AND active=1',
          error.message,
          now(store),
          migration.id,
        )
      throw error
    }
    store.transaction(() => {
      actor()
      const live = migrationRow(store, migration.id)
      if (
        live.state !== migration.state ||
        live.phase !== migration.phase ||
        live.step !== migration.step ||
        live.cursor !== migration.cursor
      )
        fail(
          409,
          live.state === 'cancelled'
            ? 'This migration was cancelled. Nothing more was changed.'
            : MOVED,
        )
      if (readyConfig(store).revision !== migration.config_revision) fail(409, STALE)
      const result = prepared.write()
      const at = now(store)
      const done = prepared.done === true
      store.run(
        `UPDATE jellyfin_migrations SET phase=?,cursor=?,step=step+1,last_result=?,problem=NULL,updated_at=?,
           state=CASE WHEN ? THEN 'completed' ELSE state END,
           active=CASE WHEN ? THEN NULL ELSE active END,
           completed_at=CASE WHEN ? THEN ? ELSE completed_at END
         WHERE id=?`,
        prepared.phase,
        JSON.stringify(prepared.cursor),
        JSON.stringify({ phase: migration.phase, result }),
        at,
        done ? 1 : 0,
        done ? 1 : 0,
        done ? 1 : 0,
        at,
        migration.id,
      )
    })
  } finally {
    release()
  }
  return {
    step,
    duplicate: false,
    migration: migrationView(store, migrationRow(store, migration.id)),
  }
}

const libraryChoice = z.enum(['preserve', 'broaden']).optional()
const decisionSchema: z.ZodType<UserDecision> = z.union([
  z.object({ kind: z.literal('skip') }).strict(),
  z
    .object({
      kind: z.literal('profile'),
      profileId: z.string().min(1).max(64),
      acknowledge: z.boolean().optional(),
      libraries: libraryChoice,
    })
    .strict(),
  z
    .object({
      kind: z.literal('new-profile'),
      accountId: z.string().min(1).max(64),
      name: z.string().max(40),
      acknowledge: z.boolean().optional(),
      libraries: libraryChoice,
    })
    .strict(),
  z
    .object({
      kind: z.literal('new-household'),
      username: z.string().max(100),
      name: z.string().max(80),
      acknowledge: z.boolean().optional(),
      libraries: libraryChoice,
    })
    .strict(),
])

function inReview(store: Store, migrationId: string) {
  const migration = migrationRow(store, migrationId)
  if (migration.state !== 'review') fail(409, 'This migration is not waiting for review.')
  return migration
}

export function decideUser(
  store: Store,
  fresh: Fresh,
  migrationId: string,
  ref: string,
  raw: unknown,
) {
  administrator(store, fresh)
  ensureJellyfinMigrationSchema(store)
  const decision = z.object({ decision: decisionSchema }).strict().parse(raw).decision
  store.transaction(() => {
    administrator(store, fresh)
    const migration = inReview(store, migrationId)
    const changed = store.run(
      'UPDATE jellyfin_migration_users SET decision=? WHERE migration_id=? AND ref=?',
      JSON.stringify(decision),
      migration.id,
      ref,
    )
    if (!changed.changes) fail(404, 'This person is not part of the migration.')
    store.run('UPDATE jellyfin_migrations SET updated_at=? WHERE id=?', now(store), migration.id)
  })
  return migrationView(store, migrationRow(store, migrationId))
}

const optionsSchema = z
  .object({
    details: z.boolean(),
    artwork: z.boolean(),
    people: z.boolean(),
    providerIds: z.boolean(),
    subtitles: z.boolean(),
    viewing: z.boolean(),
    favourites: z.boolean(),
    replaceOlderNative: z.boolean(),
    classification: z.boolean().optional(),
    likes: z.boolean().optional(),
  })
  .strict()

export function chooseOptions(store: Store, fresh: Fresh, migrationId: string, raw: unknown) {
  administrator(store, fresh)
  ensureJellyfinMigrationSchema(store)
  const { likes, ...chosen } = z.object({ options: optionsSchema }).strict().parse(raw).options
  const options = likes ? { ...chosen, likes } : chosen
  store.transaction(() => {
    administrator(store, fresh)
    const migration = inReview(store, migrationId)
    if (likes && !migration.likes_read)
      fail(
        409,
        'This migration did not read likes from Jellyfin. Start a new migration to bring them across.',
      )
    store.run(
      'UPDATE jellyfin_migrations SET options=?,updated_at=? WHERE id=?',
      JSON.stringify(options),
      now(store),
      migration.id,
    )
  })
  return migrationView(store, migrationRow(store, migrationId))
}

const confirmSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
  .strict()

export async function confirmMigration(
  store: Store,
  fresh: Fresh,
  migrationId: string,
  raw: unknown,
) {
  administrator(store, fresh)
  ensureJellyfinMigrationSchema(store)
  const input = confirmSchema.parse(raw)
  const migration = migrationRow(store, migrationId)
  if (migration.confirmed_digest === input.digest)
    return { duplicate: true, migration: migrationView(store, migration) }
  if (migration.state !== 'review') fail(409, 'This migration is not waiting for review.')
  const config = readyConfig(store, migration)
  await pinServer(store, config, migration)
  const changed = await changedPeople(store, config, migration)
  if (changed.size)
    fail(
      409,
      `${[...changed.values()].join(', ')} changed in Jellyfin after the review. Start a new migration; nothing was changed.`,
    )
  if (
    (await changedSourceLibraries(store, config, migration)) &&
    usersOf(store, migration).some((u) => u.decision.kind !== 'skip' && !u.row.all_libraries)
  )
    fail(
      409,
      'Jellyfin’s libraries changed after the review. Start a new migration; nothing was changed.',
    )
  store.transaction(() => {
    administrator(store, fresh)
    const live = inReview(store, migrationId)
    if (readyConfig(store).revision !== live.config_revision) fail(409, STALE)
    const view = migrationView(store, live)
    if (view.digest !== input.digest)
      fail(
        409,
        'Something changed since you reviewed this migration. Review it again; nothing was changed.',
      )
    if (!view.canConfirm) fail(409, view.blockers[0] ?? 'This migration cannot be confirmed yet.')
    if (live.policy_read === 1)
      for (const u of view.users)
        if (u.decision.kind !== 'skip')
          store.run(
            'UPDATE jellyfin_migration_users SET reviewed_consent=? WHERE migration_id=? AND ref=?',
            JSON.stringify(u.consent ?? null),
            live.id,
            u.ref,
          )
    store.run(
      "UPDATE jellyfin_migrations SET state='applying',phase='accounts',cursor='{}',confirmed_digest=?,confirmed_at=?,updated_at=?,classification_country=? WHERE id=?",
      input.digest,
      now(store),
      now(store),
      optionsOf(live).classification ? classificationCountry(store) : null,
      live.id,
    )
  })
  return { duplicate: false, migration: migrationView(store, migrationRow(store, migrationId)) }
}

export function cancelMigration(store: Store, fresh: Fresh, migrationId: string) {
  administrator(store, fresh)
  ensureJellyfinMigrationSchema(store)
  store.transaction(() => {
    administrator(store, fresh)
    const migration = migrationRow(store, migrationId)
    if (!ACTIVE_STATES.includes(migration.state)) fail(409, 'This migration is no longer running.')
    store.run(
      "UPDATE jellyfin_migrations SET state='cancelled',active=NULL,updated_at=? WHERE id=?",
      now(store),
      migration.id,
    )
  })
  return migrationView(store, migrationRow(store, migrationId))
}

const itemsQuery = z.object({
  match: z.enum(ITEM_MATCHES).optional(),
  kind: z.enum(['movie', 'series', 'episode']).optional(),
  outcome: z.enum(ITEM_OUTCOMES).optional(),
  offset: z.coerce.number().int().min(0).max(10_000_000).default(0),
})

export function migrationItems(
  store: Store,
  fresh: Fresh,
  migrationId: string,
  query: URLSearchParams,
) {
  administrator(store, fresh)
  ensureJellyfinMigrationSchema(store)
  const migration = migrationRow(store, migrationId)
  const q = itemsQuery.parse(Object.fromEntries(query))
  const where = ['i.migration_id=?']
  const values: string[] = [migration.id]
  if (q.match) (where.push('i.match=?'), values.push(q.match))
  if (q.kind) (where.push('i.kind=?'), values.push(q.kind))
  if (q.outcome) (where.push('i.outcome=?'), values.push(q.outcome))
  const total = Number(
    store.one(
      `SELECT COUNT(*) n FROM jellyfin_migration_items i WHERE ${where.join(' AND ')}`,
      ...values,
    )!.n,
  )
  const attachableOf = (r: Row) => (attachable(r) ? { attachable: true } : {})
  const spansOf = (r: Row) => {
    if (r.kind !== 'series' || r.match !== 'conflict') return {}
    const spans = seriesSpans(store, migration.id, r.item_id)
    return spans.length > 1 ? { spans } : {}
  }
  const items: MigrationItem[] = store
    .all(
      `SELECT i.*,t.name title_name,e.season native_season,e.number native_number,e.name native_episode
       FROM jellyfin_migration_items i LEFT JOIN titles t ON t.id=i.title_id LEFT JOIN episodes e ON e.id=i.episode_id
       WHERE ${where.join(' AND ')} ORDER BY i.kind,i.rowid LIMIT ? OFFSET ?`,
      ...values,
      LIMITS.listPage,
      q.offset,
    )
    .map((r) => {
      const item = stagedItem(r)
      return {
        ref: digest(`${migration.id}:${r.item_id}`).slice(0, 32),
        kind: r.kind,
        name: item.name,
        seriesName: item.seriesName || null,
        season: item.season,
        episode: item.episode,
        episodeEnd: item.episodeEnd,
        match: r.match,
        reason: r.reason ?? null,
        native: r.title_id
          ? {
              titleId: r.title_id,
              titleName: r.title_name ?? '',
              episode: r.episode_id
                ? `S${r.native_season} E${r.native_number} · ${r.native_episode}`
                : null,
            }
          : null,
        outcome: r.outcome,
        outcomeReason: r.outcome_reason ?? null,
        ...spansOf(r),
        ...attachableOf(r),
      }
    })
  return { total, offset: q.offset, items }
}

function requireReviewedCountry(store: Store, migration: Row) {
  if (!optionsOf(migration).classification) return
  const reviewed = (migration.classification_country as string | null) ?? null
  const current = classificationCountry(store)
  if (reviewed !== current)
    fail(
      409,
      `Lantern’s metadata country is ${current}, but this migration was confirmed with ${reviewed ?? 'no country recorded'}. Nothing was changed: restore ${reviewed ?? 'the reviewed country'}, or cancel and start a new migration.`,
    )
}

const ATTACHED_SINCE_REVIEW =
  'Files were added to Lantern from this review. Cancel it and start a new migration to bring their watched state across; nothing was changed.'

const attachmentDeps = (store: Store, fresh: Fresh): AttachmentDeps => ({
  administrator: () => administrator(store, fresh),
  review: (migrationId) => inReview(store, migrationId),
  config: (migration) => readyConfig(store, migration),
  pin: (config, migration) => pinServer(store, config, migration),
  now: () => now(store),
})

const CONSOLIDATED_SINCE_REVIEW =
  'Lantern series were consolidated after this review. Cancel it and start a new migration; nothing was changed.'

function consolidatedSinceReview(store: Store, migrationId: string) {
  const consolidated = consolidatedTitleIds(store)
  return (
    consolidated.size > 0 &&
    store
      .all(
        'SELECT DISTINCT title_id FROM jellyfin_migration_items WHERE migration_id=? AND title_id IS NOT NULL',
        migrationId,
      )
      .some((row) => consolidated.has(row.title_id))
  )
}

function seriesSpans(store: Store, migrationId: string, seriesItemId: string): SeriesSpan[] {
  const episodes = store.all(
    `SELECT i.title_id,t.name,t.year,e.season native_season,e.number native_number,
       json_extract(i.snapshot,'$.season') source_season,json_extract(i.snapshot,'$.episode') source_episode
     FROM jellyfin_migration_items i JOIN titles t ON t.id=i.title_id JOIN episodes e ON e.id=i.episode_id
     WHERE i.migration_id=? AND i.kind='episode' AND i.match='exact' AND json_extract(i.snapshot,'$.seriesId')=?
     ORDER BY e.season,e.number LIMIT ?`,
    migrationId,
    seriesItemId,
    LIMITS.listPage * 10,
  )
  const spans = new Map<string, SeriesSpan>()
  for (const row of episodes) {
    const span: SeriesSpan = spans.get(row.title_id) ?? {
      titleId: row.title_id,
      titleName: row.name,
      year: Number(row.year),
      episodes: [],
    }
    span.episodes.push({
      sourceSeason: row.source_season ?? null,
      sourceEpisode: row.source_episode ?? null,
      nativeSeason: Number(row.native_season),
      nativeEpisode: Number(row.native_number),
    })
    spans.set(row.title_id, span)
  }
  return [...spans.values()].sort(
    (a, b) => b.episodes.length - a.episodes.length || a.titleName.localeCompare(b.titleName),
  )
}

export function migrationReport(store: Store, fresh: Fresh, migrationId: string): MigrationReport {
  administrator(store, fresh)
  ensureJellyfinMigrationSchema(store)
  const migration = migrationRow(store, migrationId)
  const view = migrationView(store, migration)
  const routes = identityProviderSignInRoutes(store)
  const waiting = (state: 'pending' | 'needs-password') =>
    store.all(
      `SELECT v.account_id,v.source_name,a.name,a.username FROM jellyfin_migration_activations v JOIN accounts a ON a.id=v.account_id
         WHERE v.server_id=? AND v.state=? AND ${WAITING_FOR_FIRST_SIGN_IN} ORDER BY a.name`,
      migration.server_id,
      state,
    )
  const person = (r: Row) => ({
    accountName: r.name,
    username: r.username,
    sourceName: r.source_name,
  })
  const byState = (state: 'pending' | 'needs-password') =>
    waiting(state)
      .filter((r) => !routes.has(r.account_id))
      .map(person)
  const signsInWithProvider = (['pending', 'needs-password'] as const).flatMap((activation) =>
    waiting(activation)
      .filter((r) => routes.has(r.account_id))
      .map((r) => ({ ...person(r), activation, provider: routes.get(r.account_id)! })),
  )
  const subtitles = store.one(
    `SELECT SUM(origin='copied') copied,SUM(origin='local') local FROM jellyfin_migration_subtitles s
     JOIN files f ON f.id=s.file_id WHERE s.migration_id=?`,
    migration.id,
  )!
  const copied = Number(subtitles.copied ?? 0),
    local = Number(subtitles.local ?? 0)
  let unsupported = 0
  for (const row of store.all(
    "SELECT snapshot FROM jellyfin_migration_items WHERE migration_id=? AND match='exact' AND outcome='applied' AND file_id IS NOT NULL",
    migration.id,
  ))
    for (const s of stagedItem(row).subtitles)
      if (s.external && !/^(srt|subrip|vtt|webvtt)$/.test(s.codec)) unsupported++
  const policyGaps = view.users
    .filter(
      (u) =>
        u.outcome === 'applied' &&
        u.policy &&
        (u.policy.evidence === 'legacy' || u.policy.notKept.length || u.policy.unread.length),
    )
    .map((u) => ({
      name: u.name,
      profileName: u.target?.profileName ?? null,
      evidence: u.policy!.evidence,
      notKept: u.policy!.notKept,
      unread: u.policy!.unread,
    }))
  return {
    migrationId: migration.id,
    state: migration.state,
    server: view.server,
    coverage: view.summary,
    users: view.users,
    dependsOnJellyfin: byState('pending'),
    needsPassword: byState('needs-password'),
    signsInWithProvider,
    subtitles: { copied, local, unsupported, awaitingPlayback: copied + local },
    castPhotos: Number(
      store.one(
        'SELECT COUNT(*) n FROM jellyfin_migration_person_art WHERE server_id=?',
        migration.server_id,
      )!.n,
    ),
    limits: [
      'Device sign-ins and sessions from Jellyfin are not carried over; every device signs in to Lantern again.',
      'Jellyfin passwords are never exported. People waiting for their first sign-in need Jellyfin to check their password, or a Lantern setup link to choose a new one.',
      'Watched, resume and favourite state is a snapshot; past individual plays are not recreated.',
      'Collections, playlists, chapter images, trickplay and plugin data are not migrated.',
      'Cast photos are copied for the first 20 cast members of each migrated title; crew photos are not.',
      ...(signsInWithProvider.length
        ? [
            'People who sign in with single sign-on are independent of Jellyfin only while that sign-on stays enabled with the same provider. Their Jellyfin activation stays unclaimed and they have no Lantern password until one is set.',
          ]
        : []),
      ...(policyGaps.length ? [POLICY_GAP_LIMIT] : []),
    ],
    policyGaps,
  }
}

const ROUTE = new RegExp(
  `^${PATH}(?:/migrations(?:/([a-f0-9]{32})(?:/(steps|confirm|cancel|options|items|report|attachments|attachments/preview|users/([a-f0-9]{32})))?)?|/activations/([a-f0-9]{32})/revoke)?$`,
)

export async function routeJellyfinMigration(context: {
  store: Store
  fresh: Fresh
  method: string
  path: string
  query: URLSearchParams
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ status: number; body: unknown } | null> {
  const { store, fresh, method, path, query, parse } = context
  const match = ROUTE.exec(path)
  if (!match) return null
  const [, migrationId, action, userRefValue, activation] = match
  const body = () => parse(z.unknown())
  const ok = (value: unknown, status = 200) => ({ status, body: value })
  try {
    if (activation) {
      if (method !== 'POST') return fail(405, 'Use POST.')
      await body()
      const actor = administrator(store, fresh)
      ensureJellyfinMigrationSchema(store)
      revokeActivation(store, actor, activation)
      return ok(migrationStatus(store, fresh))
    }
    if (!migrationId) {
      if (path === PATH) {
        if (method !== 'GET') return fail(405, 'Use GET.')
        return ok(migrationStatus(store, fresh))
      }
      if (method !== 'POST') return fail(405, 'Use POST.')
      return ok(await startMigration(store, fresh, await body()), 201)
    }
    if (!action) {
      if (method !== 'GET') return fail(405, 'Use GET.')
      administrator(store, fresh)
      ensureJellyfinMigrationSchema(store)
      return ok(migrationView(store, migrationRow(store, migrationId)))
    }
    if (action === 'items' || action === 'report') {
      if (method !== 'GET') return fail(405, 'Use GET.')
      return ok(
        action === 'items'
          ? migrationItems(store, fresh, migrationId, query)
          : migrationReport(store, fresh, migrationId),
      )
    }
    if (method !== 'POST') return fail(405, 'Use POST.')
    const input = await body()
    if (action === 'steps') return ok(await runStep(store, fresh, migrationId, input))
    if (action === 'attachments/preview')
      return ok(await previewAttachments(store, attachmentDeps(store, fresh), migrationId, input))
    if (action === 'attachments')
      return ok(await confirmAttachments(store, attachmentDeps(store, fresh), migrationId, input))
    if (action === 'confirm') return ok(await confirmMigration(store, fresh, migrationId, input))
    if (action === 'cancel') return ok(cancelMigration(store, fresh, migrationId))
    if (action === 'options') return ok(chooseOptions(store, fresh, migrationId, input))
    return ok(decideUser(store, fresh, migrationId, userRefValue!, input))
  } catch (error) {
    if (error instanceof z.ZodError) return fail(400, 'Check the fields and try again.')
    throw error
  }
}
