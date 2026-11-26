import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  SEERR_WATCHLIST_LIMITS as LIMITS,
  SEERR_WATCHLIST_PATH,
  type WatchlistItemOutcome,
  type WatchlistItemPage,
  type WatchlistMoveState,
  type WatchlistMoveView,
  type WatchlistPersonState,
  type WatchlistPersonView,
  type WatchlistStatus,
  type WatchlistTitleFailure,
  type WatchlistTitleState,
  type WatchlistTitlesView,
} from '../lib/seerr-watchlist.ts'
import { digest, fail, id, type Row, type Store } from './store.ts'
import { metadataAdministrator } from './metadata-sources.ts'
import { visible } from './domain.ts'
import {
  identityLookup,
  image,
  providerDetails,
  seasons as providerSeasons,
  text,
  year,
} from './metadata.ts'
import { titleLibraryHidden, withLibraryScope } from './library-access.ts'
import { currentTitleId } from './title-consolidation.ts'
import { liveProfile } from './seerr-migration-plan.ts'
import {
  ensureWatchLaterLedger,
  latestWatchLaterSeq,
  nativeWatchLaterChanged,
  watchLaterAliases,
} from './watch-later-ledger.ts'
import {
  SeerrSourceError,
  seerrConfiguration,
  sourceInstance,
  sourceTitleDetail,
  sourceWatchlistPage,
  type SeerrConfig,
  type SourceTitleDetail,
  type SourceWatchItem,
} from './seerr-migration-source.ts'

type Fresh = () => Profile
type Kind = 'movie' | 'series'

const ensured = new WeakSet<Store>()

export function ensureSeerrWatchlistSchema(store: Store) {
  if (ensured.has(store)) return
  ensureWatchLaterLedger(store)
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS seerr_watch_later_ownership (
      instance_id TEXT NOT NULL,
      source_user_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')),
      tmdb_id INTEGER NOT NULL,
      profile_id TEXT NOT NULL,
      title_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('owned','released','withdrawn')),
      claim_seq INTEGER NOT NULL,
      claim_basis TEXT,
      move_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(instance_id,source_user_id,kind,tmdb_id,profile_id)
    );
    CREATE INDEX IF NOT EXISTS seerr_watch_later_ownership_title ON seerr_watch_later_ownership(profile_id,title_id,state);
    CREATE TABLE IF NOT EXISTS seerr_watchlist_moves (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL CHECK(state IN ('reading','review','applying','completed','cancelled','stale')),
      active INTEGER UNIQUE CHECK(active=1),
      instance_id TEXT NOT NULL,
      config_revision TEXT NOT NULL,
      server_name TEXT NOT NULL,
      step INTEGER NOT NULL DEFAULT 0,
      cursor TEXT NOT NULL,
      problem TEXT,
      reviewed_digest TEXT,
      created_by TEXT NOT NULL REFERENCES profiles(id),
      confirmed_by TEXT REFERENCES profiles(id),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS seerr_watchlist_steps (
      move_id TEXT NOT NULL REFERENCES seerr_watchlist_moves(id),
      step INTEGER NOT NULL,
      message TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(move_id,step)
    );
    CREATE TABLE IF NOT EXISTS seerr_watchlist_people (
      move_id TEXT NOT NULL REFERENCES seerr_watchlist_moves(id),
      source_user_id TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      state TEXT NOT NULL,
      from_plex INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL DEFAULT 0,
      pages_read INTEGER NOT NULL DEFAULT 0,
      restarts INTEGER NOT NULL DEFAULT 0,
      unreadable_items INTEGER NOT NULL DEFAULT 0,
      duplicate_items INTEGER NOT NULL DEFAULT 0,
      pass2_total INTEGER NOT NULL DEFAULT 0,
      pass2_unreadable INTEGER NOT NULL DEFAULT 0,
      pass2_duplicates INTEGER NOT NULL DEFAULT 0,
      pass2_from_plex INTEGER NOT NULL DEFAULT 0,
      verified INTEGER NOT NULL DEFAULT 0,
      reviewed_facts TEXT,
      PRIMARY KEY(move_id,source_user_id)
    );
    CREATE TABLE IF NOT EXISTS seerr_watchlist_verify (
      move_id TEXT NOT NULL REFERENCES seerr_watchlist_moves(id),
      source_user_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')),
      tmdb_id INTEGER NOT NULL,
      position INTEGER NOT NULL,
      PRIMARY KEY(move_id,source_user_id,kind,tmdb_id)
    );
    CREATE TABLE IF NOT EXISTS seerr_watchlist_items (
      move_id TEXT NOT NULL REFERENCES seerr_watchlist_moves(id),
      source_user_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')),
      tmdb_id INTEGER NOT NULL,
      position INTEGER NOT NULL,
      withdrawal INTEGER NOT NULL DEFAULT 0,
      reviewed_outcome TEXT,
      reviewed_title_id TEXT,
      outcome TEXT,
      applied_at INTEGER,
      PRIMARY KEY(move_id,source_user_id,kind,tmdb_id)
    );
    CREATE TABLE IF NOT EXISTS seerr_watchlist_titles (
      move_id TEXT NOT NULL REFERENCES seerr_watchlist_moves(id),
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')),
      tmdb_id INTEGER NOT NULL,
      position INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('wanted','described','native','missing','unreadable','adult','over-limit','source-error')),
      provider TEXT,
      tvdb_id INTEGER,
      fingerprint TEXT,
      server_errors INTEGER NOT NULL DEFAULT 0,
      last_status INTEGER,
      failure_step INTEGER,
      revision TEXT,
      decided_by TEXT,
      decided_at INTEGER,
      PRIMARY KEY(move_id,kind,tmdb_id)
    );
    CREATE TABLE IF NOT EXISTS seerr_watchlist_creation_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      instance_id TEXT NOT NULL,
      move_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')),
      tmdb_id INTEGER NOT NULL,
      title_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(move_id,kind,tmdb_id)
    );
  `)
  const columns = new Set(
    store.all('PRAGMA table_info(seerr_watchlist_moves)').map((c) => c.name as string),
  )
  if (!columns.has('create_titles'))
    store.db.exec(
      'ALTER TABLE seerr_watchlist_moves ADD COLUMN create_titles INTEGER NOT NULL DEFAULT 0',
    )
  if (!columns.has('country'))
    store.db.exec('ALTER TABLE seerr_watchlist_moves ADD COLUMN country TEXT')
  ensured.add(store)
}

const onWatchLater = (store: Store, profileId: string, titleId: string) =>
  !!store.one('SELECT 1 FROM watchlist WHERE profile_id=? AND title_id=?', profileId, titleId)

const STALE =
  'The Seerr connection or the Seerr server answering changed. This move cannot continue; start a new one.'
const COUNTRY_CHANGED =
  'The classification country changed since this move started. This move cannot continue; start a new one.'
const metadataCountry = (store: Store) => store.options.metadataCountry || 'PT'
const creating = (move: Row) => move.create_titles === 1
const MOVED = 'Another step ran first. Refresh to see where the move is.'

const running = new WeakMap<Store, Set<string>>()
function lock(store: Store, moveId: string) {
  let held = running.get(store)
  if (!held) running.set(store, (held = new Set()))
  if (held.has(moveId)) fail(409, 'A step of this move is already running. Wait for it to finish.')
  held.add(moveId)
  return () => held!.delete(moveId)
}

const administrator = (store: Store, fresh: Fresh) => metadataAdministrator(store, fresh)

function readyConfig(store: Store, move?: Row): SeerrConfig {
  const configured = seerrConfiguration(store)
  if (configured.state === 'off')
    fail(409, 'Connect Lantern to Seerr first (server settings), then restart Lantern.')
  if (configured.state === 'invalid') fail(409, configured.problem)
  const config = (configured as { config: SeerrConfig }).config
  if (move && (config.revision !== move.config_revision || config.instance !== move.instance_id)) {
    store.run(
      "UPDATE seerr_watchlist_moves SET state='stale',active=NULL,problem=?,updated_at=? WHERE id=? AND active=1",
      STALE,
      Date.now(),
      move.id,
    )
    fail(409, STALE)
  }
  if (move && creating(move) && move.country !== metadataCountry(store)) {
    store.run(
      "UPDATE seerr_watchlist_moves SET state='stale',active=NULL,problem=?,updated_at=? WHERE id=? AND active=1",
      COUNTRY_CHANGED,
      Date.now(),
      move.id,
    )
    fail(409, COUNTRY_CHANGED)
  }
  return config
}

async function pinInstance(store: Store, config: SeerrConfig, move?: Row) {
  const source = await sourceInstance(store, config)
  if (source.instance !== config.instance) {
    if (move)
      store.run(
        "UPDATE seerr_watchlist_moves SET state='stale',active=NULL,problem=?,updated_at=? WHERE id=? AND active=1",
        STALE,
        Date.now(),
        move.id,
      )
    fail(409, move ? STALE : 'The Seerr server answering is not the configured Seerr instance.')
  }
  return source
}

function moveRow(store: Store, moveId: string) {
  if (!/^[a-f0-9]{32}$/.test(moveId)) fail(404, 'This move is not available.')
  return (
    store.one('SELECT * FROM seerr_watchlist_moves WHERE id=?', moveId) ??
    fail(404, 'This move is not available.')
  )
}

type Cursor = {
  phase: 'read' | 'describe' | 'review' | 'apply' | 'done'
  index: number
  page: number
  pass?: 1 | 2
}
const cursorOf = (row: Row): Cursor => JSON.parse(row.cursor)

function linkedPeople(store: Store, instance: string) {
  if (!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='external_identities'"))
    return []
  return store.all(
    "SELECT external_id,native_id FROM external_identities WHERE source='seerr' AND server_id=? AND kind='user' ORDER BY CAST(external_id AS INTEGER)",
    instance,
  )
}

const currentLink = (store: Store, instance: string, sourceUserId: string) =>
  (store.one(
    "SELECT native_id FROM external_identities WHERE source='seerr' AND server_id=? AND kind='user' AND external_id=?",
    instance,
    sourceUserId,
  )?.native_id as string | undefined) ?? null

function peopleOf(store: Store, move: Row) {
  return store.all(
    'SELECT * FROM seerr_watchlist_people WHERE move_id=? ORDER BY position',
    move.id,
  )
}

function sourceName(store: Store, instance: string, sourceUserId: string) {
  const present = store.one(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='seerr_migration_users'",
  )
  const row = present
    ? store.one(
        `SELECT u.name FROM seerr_migration_users u JOIN seerr_migrations m ON m.id=u.migration_id
         WHERE m.instance_id=? AND u.source_user_id=? ORDER BY m.created_at DESC LIMIT 1`,
        instance,
        sourceUserId,
      )
    : undefined
  return (row?.name as string | undefined) ?? `Seerr person ${sourceUserId}`
}

type PlannedItem = {
  sourceUserId: string
  kind: Kind
  tmdbId: number
  withdrawal: boolean
  outcome: WatchlistItemOutcome
  titleId: string | null
  profileId: string | null
}

function personProfile(store: Store, move: Row, person: Row): Profile | null {
  if (currentLink(store, move.instance_id, person.source_user_id) !== person.profile_id) return null
  const live = liveProfile(store, person.profile_id)
  return live ? withLibraryScope(store, live.profile) : null
}

function itemOutcome(
  store: Store,
  move: Row,
  profile: Profile,
  sourceUserId: string,
  item: { kind: Kind; tmdbId: number },
  lookup: ReturnType<typeof identityLookup>,
  alternates?: Alternates,
): { outcome: WatchlistItemOutcome; titleId: string | null } {
  const resolved = [
    ...new Set(lookup(item.kind, item.tmdbId).map((m) => currentTitleId(store, String(m.id)))),
  ]
  if (resolved.length === 0)
    return creating(move)
      ? creationOutcome(
          store,
          move,
          profile,
          sourceUserId,
          item,
          alternates ?? alternateIndex(store, move),
        )
      : { outcome: 'title-not-in-lantern', titleId: null }
  if (resolved.length > 1) return { outcome: 'title-conflict', titleId: null }
  const titleId = resolved[0]
  const title = store.one('SELECT * FROM titles WHERE id=?', titleId)
  if (!title || title.kind !== item.kind) return { outcome: 'title-conflict', titleId: null }
  if (!visible(profile, { age_rating: title.age_rating }))
    return { outcome: 'not-classified-for-profile', titleId }
  if (titleLibraryHidden(store, profile, titleId))
    return { outcome: 'outside-profile-libraries', titleId }
  const owned = store.one(
    'SELECT * FROM seerr_watch_later_ownership WHERE instance_id=? AND source_user_id=? AND kind=? AND tmdb_id=? AND profile_id=?',
    move.instance_id,
    sourceUserId,
    item.kind,
    item.tmdbId,
    profile.id,
  )
  if (owned?.state === 'released') return { outcome: 'native-choice-kept', titleId }
  if (owned?.state === 'owned') {
    if (nativeWatchLaterChanged(store, profile.id, titleId, owned.claim_seq))
      return { outcome: 'native-choice-kept', titleId }
    return { outcome: onWatchLater(store, profile.id, titleId) ? 'kept' : 'add', titleId }
  }
  if (nativeWatchLaterChanged(store, profile.id, titleId))
    return { outcome: 'native-choice-kept', titleId }
  if (onWatchLater(store, profile.id, titleId))
    return { outcome: 'already-on-watch-later', titleId }
  return { outcome: 'add', titleId }
}

const descriptorOf = (store: Store, move: Row, kind: Kind, tmdbId: number) =>
  store.one(
    'SELECT * FROM seerr_watchlist_titles WHERE move_id=? AND kind=? AND tmdb_id=?',
    move.id,
    kind,
    tmdbId,
  )

const UNRESOLVED: Partial<Record<WatchlistTitleState, WatchlistItemOutcome>> = {
  missing: 'title-missing-in-seerr',
  unreadable: 'title-unreadable',
  adult: 'title-adult',
  'over-limit': 'title-over-limit',
  'source-error': 'title-source-error',
}

type Alternates = { held: Set<string>; staged: Map<string, number> }

const alternateKeys = (descriptor: Row) => {
  const imdb = text(JSON.parse(descriptor.provider).external_ids?.imdb_id, 30).toLowerCase()
  return [
    ...(imdb ? [`${descriptor.kind}:imdb:${imdb}`] : []),
    ...(descriptor.tvdb_id != null ? [`${descriptor.kind}:tvdb:${descriptor.tvdb_id}`] : []),
  ]
}

function alternateIndex(store: Store, move: Row): Alternates {
  const held = new Set<string>()
  const add = (kind: unknown, provider: string, value: unknown) => {
    if (value !== null && value !== undefined && value !== '')
      held.add(`${kind}:${provider}:${String(value).toLowerCase()}`)
  }
  for (const row of store.all(
    `SELECT kind,CAST(json_extract(external_ids,'$.imdb') AS TEXT) imdb,CAST(json_extract(external_ids,'$.tvdb') AS TEXT) tvdb
     FROM titles WHERE json_valid(external_ids)`,
  )) {
    add(row.kind, 'imdb', row.imdb)
    add(row.kind, 'tvdb', row.tvdb)
  }
  if (
    store.one(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='jellyfin_migration_provider_ids'",
    )
  )
    for (const row of store.all(
      `SELECT t.kind,p.provider,p.value FROM jellyfin_migration_provider_ids p JOIN titles t ON t.id=p.title_id
       WHERE p.provider IN ('imdb','tvdb')`,
    ))
      add(row.kind, row.provider, row.value)
  const staged = new Map<string, number>()
  for (const descriptor of store.all(
    "SELECT * FROM seerr_watchlist_titles WHERE move_id=? AND state='described'",
    move.id,
  ))
    for (const key of alternateKeys(descriptor)) staged.set(key, (staged.get(key) ?? 0) + 1)
  return { held, staged }
}

const identityConflict = (alternates: Alternates, descriptor: Row) =>
  alternateKeys(descriptor).some(
    (key) => alternates.held.has(key) || (alternates.staged.get(key) ?? 0) > 1,
  )

const descriptorName = (descriptor: Row) => {
  const provider = JSON.parse(descriptor.provider)
  return text(descriptor.kind === 'movie' ? provider.title : provider.name, 300).trim()
}

const descriptorAge = (move: Row, descriptor: Row) =>
  providerDetails(JSON.parse(descriptor.provider), descriptor.kind, move.country).rating.age

function creationOutcome(
  store: Store,
  move: Row,
  profile: Profile,
  sourceUserId: string,
  item: { kind: Kind; tmdbId: number },
  alternates: Alternates,
): { outcome: WatchlistItemOutcome; titleId: string | null } {
  const descriptor = descriptorOf(store, move, item.kind, item.tmdbId)
  if (!descriptor) return { outcome: 'title-not-in-lantern', titleId: null }
  const unresolved = UNRESOLVED[descriptor.state as WatchlistTitleState]
  if (unresolved) return { outcome: unresolved, titleId: null }
  if (descriptor.state !== 'described') return { outcome: 'title-not-in-lantern', titleId: null }
  if (identityConflict(alternates, descriptor))
    return { outcome: 'title-identity-conflict', titleId: null }
  if (!visible(profile, { age_rating: descriptorAge(move, descriptor) }))
    return { outcome: 'not-classified-for-profile', titleId: null }
  const owned = store.one(
    'SELECT state FROM seerr_watch_later_ownership WHERE instance_id=? AND source_user_id=? AND kind=? AND tmdb_id=? AND profile_id=?',
    move.instance_id,
    sourceUserId,
    item.kind,
    item.tmdbId,
    profile.id,
  )
  if (owned?.state === 'released') return { outcome: 'native-choice-kept', titleId: null }
  return { outcome: 'create', titleId: null }
}

const createdBy = (store: Store, move: Row, kind: Kind, tmdbId: number) => {
  const row = store.one(
    'SELECT title_id FROM seerr_watchlist_creation_events WHERE move_id=? AND kind=? AND tmdb_id=?',
    move.id,
    kind,
    tmdbId,
  )
  return row ? currentTitleId(store, String(row.title_id)) : null
}

const claimBasis = (store: Store, titleId: string) =>
  JSON.stringify([...watchLaterAliases(store, titleId)].sort())

function mergedSinceClaim(store: Store, owned: Row, titleId: string) {
  if (owned.claim_basis === null || owned.claim_basis === undefined)
    return watchLaterAliases(store, titleId).length > 1
  const claimed: string[] = JSON.parse(owned.claim_basis)
  return (
    !claimed.includes(titleId) ||
    watchLaterAliases(store, titleId).some((alias) => !claimed.includes(alias))
  )
}

function withdrawalOutcome(store: Store, profile: Profile, owned: Row) {
  const titleId = currentTitleId(store, owned.title_id)
  if (nativeWatchLaterChanged(store, profile.id, titleId))
    return { outcome: 'native-choice-kept' as const, titleId }
  if (mergedSinceClaim(store, owned, titleId))
    return { outcome: 'consolidated-kept' as const, titleId }
  return { outcome: 'withdraw' as const, titleId }
}

function planPerson(store: Store, move: Row, person: Row): PlannedItem[] {
  const items = store.all(
    'SELECT * FROM seerr_watchlist_items WHERE move_id=? AND source_user_id=? AND withdrawal=0 ORDER BY position',
    move.id,
    person.source_user_id,
  )
  const profile = person.state === 'read' ? personProfile(store, move, person) : null
  if (!profile)
    return items.map((i) => ({
      sourceUserId: person.source_user_id,
      kind: i.kind,
      tmdbId: i.tmdb_id,
      withdrawal: false,
      outcome: 'person-refused',
      titleId: null,
      profileId: null,
    }))
  const lookup = identityLookup(store)
  const alternates = creating(move) ? alternateIndex(store, move) : undefined
  const planned: PlannedItem[] = items.map((i) => ({
    sourceUserId: person.source_user_id,
    kind: i.kind,
    tmdbId: i.tmdb_id,
    withdrawal: false,
    profileId: profile.id,
    ...itemOutcome(
      store,
      move,
      profile,
      person.source_user_id,
      { kind: i.kind, tmdbId: i.tmdb_id },
      lookup,
      alternates,
    ),
  }))
  const seen = new Set(items.map((i) => `${i.kind}:${i.tmdb_id}`))
  const certain =
    person.verified === 1 && person.unreadable_items === 0 && person.duplicate_items === 0
  for (const owned of store.all(
    "SELECT * FROM seerr_watch_later_ownership WHERE instance_id=? AND source_user_id=? AND profile_id=? AND state='owned' ORDER BY kind,tmdb_id",
    move.instance_id,
    person.source_user_id,
    profile.id,
  ))
    if (!seen.has(`${owned.kind}:${owned.tmdb_id}`))
      planned.push({
        sourceUserId: person.source_user_id,
        kind: owned.kind,
        tmdbId: owned.tmdb_id,
        withdrawal: true,
        profileId: profile.id,
        ...(certain
          ? withdrawalOutcome(store, profile, owned)
          : {
              outcome: 'source-incomplete' as const,
              titleId: currentTitleId(store, owned.title_id),
            }),
      })
  return planned
}

function planMove(store: Store, move: Row) {
  return peopleOf(store, move).flatMap((person) => planPerson(store, move, person))
}

function personFacts(store: Store, move: Row, person: Row) {
  const profile = personProfile(store, move, person)
  return profile
    ? [
        profile.accountId,
        profile.ageLimit,
        profile.canRequest,
        JSON.stringify(scopeOf(store, profile)),
      ]
    : null
}

function scopeOf(store: Store, profile: Profile) {
  const rows = store.one(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='library_access_scopes'",
  )
    ? store.all(
        `SELECT subject,libraries FROM library_access_scopes WHERE (subject='profile' AND subject_id=?) OR (subject='account' AND subject_id=?) ORDER BY subject`,
        profile.id,
        profile.accountId,
      )
    : []
  return rows.map((r) => [r.subject, r.libraries])
}

function reviewDigest(store: Store, move: Row, config: SeerrConfig, plan: PlannedItem[]) {
  return digest(
    JSON.stringify([
      'seerr-watchlist-1',
      config.revision,
      move.instance_id,
      move.id,
      peopleOf(store, move).map((p) => [
        p.source_user_id,
        p.profile_id,
        p.state,
        p.from_plex,
        p.total,
        p.unreadable_items,
        p.duplicate_items,
        personFacts(store, move, p),
      ]),
      plan.map((i) => [i.sourceUserId, i.kind, i.tmdbId, i.withdrawal, i.outcome, i.titleId]),
      ...(creating(move) ? [['titles', move.country, descriptorDigestRows(store, move)]] : []),
    ]),
  )
}

const descriptorDigestRows = (store: Store, move: Row) =>
  store
    .all('SELECT * FROM seerr_watchlist_titles WHERE move_id=? ORDER BY position', move.id)
    .map((t) => [
      t.kind,
      t.tmdb_id,
      t.state,
      t.fingerprint ?? null,
      t.tvdb_id ?? null,
      t.state === 'source-error' ? t.revision : null,
    ])

function countOutcomes(items: { outcome: WatchlistItemOutcome }[]) {
  const counts: Partial<Record<WatchlistItemOutcome, number>> = {}
  for (const i of items) counts[i.outcome] = (counts[i.outcome] ?? 0) + 1
  return counts
}

function storedItems(store: Store, move: Row) {
  return store.all(
    'SELECT * FROM seerr_watchlist_items WHERE move_id=? ORDER BY source_user_id,withdrawal,position,kind,tmdb_id',
    move.id,
  )
}

const REFUSED_PEOPLE: WatchlistPersonState[] = [
  'unreadable',
  'too-large',
  'missing-in-seerr',
  'profile-unavailable',
]
const GAPS: WatchlistItemOutcome[] = [
  'source-incomplete',
  'consolidated-kept',
  'not-classified-for-profile',
  'outside-profile-libraries',
  'title-not-in-lantern',
  'title-conflict',
  'person-refused',
  'changed-in-lantern',
  'not-applied',
  'title-missing-in-seerr',
  'title-unreadable',
  'title-adult',
  'title-identity-conflict',
  'title-over-limit',
  'title-source-error',
]

function itemsView(store: Store, move: Row): PlannedItem[] {
  if (move.state === 'review' || move.state === 'reading') return planMove(store, move)
  return storedItems(store, move).map((i) => ({
    sourceUserId: i.source_user_id,
    kind: i.kind,
    tmdbId: i.tmdb_id,
    withdrawal: !!i.withdrawal,
    outcome: (i.outcome ?? i.reviewed_outcome ?? 'not-applied') as WatchlistItemOutcome,
    titleId: i.reviewed_title_id ?? null,
    profileId: null,
  }))
}

function viewOf(store: Store, move: Row): WatchlistMoveView {
  const configured = seerrConfiguration(store)
  const config = configured.state === 'ready' ? configured.config : null
  const items = itemsView(store, move)
  const people = peopleOf(store, move)
  const personView = (p: Row): WatchlistPersonView => {
    const live = liveProfile(store, p.profile_id)
    return {
      sourceUserId: p.source_user_id,
      sourceName: sourceName(store, move.instance_id, p.source_user_id),
      profileId: p.profile_id,
      profileName: live?.row.name ?? '',
      householdName: live?.row.account_name ?? '',
      state: p.state,
      fromPlex: !!p.from_plex,
      total: p.total,
      unreadableItems: p.unreadable_items,
      duplicateItems: p.duplicate_items,
      counts: countOutcomes(items.filter((i) => i.sourceUserId === p.source_user_id)),
    }
  }
  const counts = countOutcomes(items)
  const done = people.filter((p) => p.state !== 'pending').length
  return {
    id: move.id,
    state: move.state,
    step: move.step,
    serverName: move.server_name,
    problem: move.problem ?? null,
    createdAt: move.created_at,
    updatedAt: move.updated_at,
    completedAt: move.completed_at ?? null,
    digest:
      move.state === 'review' && config && config.revision === move.config_revision
        ? reviewDigest(store, move, config, items)
        : (move.reviewed_digest ?? null),
    confirmed: !!move.reviewed_digest,
    people: people.map(personView),
    counts,
    completeReplacement:
      move.state === 'completed' &&
      !people.some((p) => REFUSED_PEOPLE.includes(p.state)) &&
      !people.some((p) => p.unreadable_items > 0) &&
      !GAPS.some((g) => (counts[g] ?? 0) > 0),
    progress: { done, total: people.length },
    ...(creating(move)
      ? {
          createTitles: true as const,
          country: move.country as string,
          titles: titlesView(store, move, items),
        }
      : {}),
  }
}

function titlesView(store: Store, move: Row, items: PlannedItem[]): WatchlistTitlesView {
  const rows = store.all(
    'SELECT * FROM seerr_watchlist_titles WHERE move_id=? ORDER BY position',
    move.id,
  )
  const counts: Partial<Record<WatchlistTitleState, number>> = {}
  for (const r of rows) {
    const state = r.state as WatchlistTitleState
    counts[state] = (counts[state] ?? 0) + 1
  }
  const failing = rows.find((r) => r.state === 'wanted' && r.revision)
  return {
    total: rows.length,
    counts,
    toCreate: new Set(
      items
        .filter((i) => i.outcome === 'create' || i.outcome === 'created')
        .map((i) => `${i.kind}:${i.tmdbId}`),
    ).size,
    failure: failing ? failureView(move, failing) : null,
  }
}

const failureView = (move: Row, row: Row): WatchlistTitleFailure => ({
  kind: row.kind,
  tmdbId: row.tmdb_id,
  serverErrors: row.server_errors,
  status: row.last_status ?? null,
  revision: row.revision,
  canLeaveOut:
    move.state === 'reading' &&
    cursorOf(move).phase === 'describe' &&
    row.server_errors >= LIMITS.serverErrorsBeforeLeaveOut,
})

export function seerrWatchlistStatus(store: Store, fresh: Fresh): WatchlistStatus {
  administrator(store, fresh)
  ensureSeerrWatchlistSchema(store)
  const active = store.one('SELECT * FROM seerr_watchlist_moves WHERE active=1')
  return {
    active: active ? viewOf(store, active) : null,
    recent: store
      .all('SELECT * FROM seerr_watchlist_moves ORDER BY created_at DESC,rowid DESC LIMIT 10')
      .map((r) => ({
        id: r.id,
        state: r.state as WatchlistMoveState,
        serverName: r.server_name,
        createdAt: r.created_at,
        completedAt: r.completed_at ?? null,
      })),
  }
}

export async function startSeerrWatchlistMove(
  store: Store,
  fresh: Fresh,
  options: { createTitles?: boolean } = {},
) {
  const createTitles = options.createTitles === true
  administrator(store, fresh)
  const config = readyConfig(store)
  ensureSeerrWatchlistSchema(store)
  if (store.one('SELECT id FROM seerr_watchlist_moves WHERE active=1'))
    fail(409, 'A watchlist move from Seerr is already in progress. Continue or cancel it first.')
  const source = await pinInstance(store, config)
  const moveId = id(),
    now = Date.now()
  store.transaction(() => {
    const actor = administrator(store, fresh)
    readyConfig(store)
    if (store.one('SELECT id FROM seerr_watchlist_moves WHERE active=1'))
      fail(409, 'A watchlist move from Seerr is already in progress. Continue or cancel it first.')
    const people = linkedPeople(store, config.instance)
    if (people.length > LIMITS.people)
      fail(
        409,
        `More than ${LIMITS.people} Seerr people are linked; Lantern can’t read them in one move.`,
      )
    store.run(
      `INSERT INTO seerr_watchlist_moves (id,state,active,instance_id,config_revision,server_name,step,cursor,created_by,created_at,updated_at,create_titles,country)
       VALUES (?,'reading',1,?,?,?,0,?,?,?,?,?,?)`,
      moveId,
      config.instance,
      config.revision,
      source.name,
      JSON.stringify({ phase: 'read', index: 0, page: 1 } satisfies Cursor),
      actor.id,
      now,
      now,
      createTitles ? 1 : 0,
      createTitles ? metadataCountry(store) : null,
    )
    people.forEach((p, position) =>
      store.run(
        "INSERT INTO seerr_watchlist_people (move_id,source_user_id,profile_id,position,state) VALUES (?,?,?,?,'pending')",
        moveId,
        p.external_id,
        p.native_id,
        position,
      ),
    )
  })
  return viewOf(store, moveRow(store, moveId))
}

type Prepared = {
  message: string
  commit: (move: Row) => { cursor?: Cursor; state?: WatchlistMoveState }
}

type PageRead = {
  page: number
  items: SourceWatchItem[]
  unreadable: number
  fromPlex: boolean
  total: number
  totalPages: number
}

async function readPerson(
  store: Store,
  config: SeerrConfig,
  move: Row,
  cursor: Cursor,
): Promise<Prepared> {
  const people = peopleOf(store, move)
  const person = people[cursor.index]
  const pass = cursor.pass ?? 1
  if (!person)
    return creating(move)
      ? {
          message: 'Read every watchlist.',
          commit: (m) => {
            seedTitles(store, m)
            return { cursor: { phase: 'describe', index: 0, page: 1 } }
          },
        }
      : {
          message: 'Ready to review.',
          commit: () => ({ cursor: { phase: 'review', index: 0, page: 1 }, state: 'review' }),
        }
  const nextPerson = { phase: 'read' as const, index: cursor.index + 1, page: 1, pass: 1 as const }
  const next = (state: WatchlistPersonState, message: string): Prepared => ({
    message,
    commit: (m) => {
      clearSnapshot(store, m.id, person.source_user_id)
      store.run(
        'UPDATE seerr_watchlist_people SET state=? WHERE move_id=? AND source_user_id=?',
        state,
        m.id,
        person.source_user_id,
      )
      return { cursor: nextPerson }
    },
  })
  if (!personProfile(store, move, person))
    return next('profile-unavailable', 'Skipped a person whose Lantern profile is not available.')
  const pages: PageRead[] = []
  let missing = false
  for (let page = cursor.page; pages.length < LIMITS.pagesPerStep; page++) {
    const read = await sourceWatchlistPage(store, config, person.source_user_id, page)
    if (!read) {
      missing = true
      break
    }
    if (read.page !== page) fail(502, 'Seerr answered a different page than Lantern asked for.')
    pages.push(read)
    if (page >= read.totalPages || read.totalPages > LIMITS.pagesPerPerson) break
  }
  if (missing)
    return next('missing-in-seerr', 'Seerr no longer has a person; nothing changes for them.')
  const last = pages.at(-1)!
  if (last.totalPages > LIMITS.pagesPerPerson || last.total > LIMITS.pagesPerPerson * 20)
    return next('too-large', 'A watchlist was too large to bring across in one move.')
  return {
    message: `Read ${pages.length} watchlist ${pages.length === 1 ? 'page' : 'pages'}${pass === 2 ? ' again to verify it' : ''}.`,
    commit: (m) => {
      const current = store.one(
        'SELECT * FROM seerr_watchlist_people WHERE move_id=? AND source_user_id=?',
        m.id,
        person.source_user_id,
      )!
      const restart = () => {
        clearSnapshot(store, m.id, person.source_user_id)
        if (current.restarts + 1 > LIMITS.restarts) {
          store.run(
            "UPDATE seerr_watchlist_people SET state='unreadable',restarts=restarts+1 WHERE move_id=? AND source_user_id=?",
            m.id,
            person.source_user_id,
          )
          return { cursor: nextPerson }
        }
        store.run(
          'UPDATE seerr_watchlist_people SET restarts=restarts+1 WHERE move_id=? AND source_user_id=?',
          m.id,
          person.source_user_id,
        )
        return {
          cursor: { phase: 'read' as const, index: cursor.index, page: 1, pass: 1 as const },
        }
      }
      const table = pass === 1 ? 'seerr_watchlist_items' : 'seerr_watchlist_verify'
      const cols =
        pass === 1
          ? {
              total: 'total',
              unreadable: 'unreadable_items',
              duplicates: 'duplicate_items',
              plex: 'from_plex',
            }
          : {
              total: 'pass2_total',
              unreadable: 'pass2_unreadable',
              duplicates: 'pass2_duplicates',
              plex: 'pass2_from_plex',
            }
      const expected =
        cursor.page === 1 ? (pass === 1 ? pages[0].total : current.total) : current[cols.total]
      let unreadable = cursor.page === 1 ? 0 : Number(current[cols.unreadable]),
        duplicates = cursor.page === 1 ? 0 : Number(current[cols.duplicates]),
        plex = cursor.page === 1 ? false : !!current[cols.plex]
      let position = Number(
        store.one(
          `SELECT COUNT(*) n FROM ${table} WHERE move_id=? AND source_user_id=?`,
          m.id,
          person.source_user_id,
        )!.n,
      )
      for (const page of pages) {
        if (page.total !== expected) return restart()
        unreadable += page.unreadable
        plex ||= page.fromPlex
        for (const item of page.items) {
          const inserted = store.run(
            `INSERT OR IGNORE INTO ${table} (move_id,source_user_id,kind,tmdb_id,position) VALUES (?,?,?,?,?)`,
            m.id,
            person.source_user_id,
            item.kind,
            item.tmdbId,
            position,
          ).changes
          if (inserted) position++
          else duplicates++
        }
      }
      const total = expected
      store.run(
        `UPDATE seerr_watchlist_people SET ${cols.total}=?,${cols.unreadable}=?,${cols.duplicates}=?,${cols.plex}=?${pass === 1 ? ',pages_read=?' : ''}
         WHERE move_id=? AND source_user_id=?`,
        total,
        unreadable,
        duplicates,
        plex ? 1 : 0,
        ...(pass === 1 ? [last.page] : []),
        m.id,
        person.source_user_id,
      )
      if (last.page < last.totalPages)
        return { cursor: { phase: 'read', index: cursor.index, page: last.page + 1, pass } }
      if (position + unreadable + duplicates !== total || (last.totalPages === 0 && total !== 0))
        return restart()
      if (pass === 1) {
        if (ownedFor(store, m, person).length)
          return { cursor: { phase: 'read', index: cursor.index, page: 1, pass: 2 } }
        store.run(
          "UPDATE seerr_watchlist_people SET state='read',verified=0 WHERE move_id=? AND source_user_id=?",
          m.id,
          person.source_user_id,
        )
        return { cursor: nextPerson }
      }
      const refreshed = store.one(
        'SELECT * FROM seerr_watchlist_people WHERE move_id=? AND source_user_id=?',
        m.id,
        person.source_user_id,
      )!
      if (!snapshotsAgree(store, m.id, person.source_user_id, refreshed)) return restart()
      store.run(
        "UPDATE seerr_watchlist_people SET state='read',verified=1 WHERE move_id=? AND source_user_id=?",
        m.id,
        person.source_user_id,
      )
      return { cursor: nextPerson }
    },
  }
}

function clearSnapshot(store: Store, moveId: string, sourceUserId: string) {
  for (const table of ['seerr_watchlist_items', 'seerr_watchlist_verify'])
    store.run(`DELETE FROM ${table} WHERE move_id=? AND source_user_id=?`, moveId, sourceUserId)
  store.run(
    `UPDATE seerr_watchlist_people SET total=0,pages_read=0,unreadable_items=0,duplicate_items=0,from_plex=0,
       pass2_total=0,pass2_unreadable=0,pass2_duplicates=0,pass2_from_plex=0,verified=0
     WHERE move_id=? AND source_user_id=?`,
    moveId,
    sourceUserId,
  )
}

function snapshotsAgree(store: Store, moveId: string, sourceUserId: string, person: Row) {
  if (
    person.pass2_total !== person.total ||
    person.pass2_unreadable !== person.unreadable_items ||
    person.pass2_duplicates !== person.duplicate_items ||
    person.pass2_from_plex !== person.from_plex
  )
    return false
  const count = (table: string) =>
    Number(
      store.one(
        `SELECT COUNT(*) n FROM ${table} WHERE move_id=? AND source_user_id=?`,
        moveId,
        sourceUserId,
      )!.n,
    )
  const shared = Number(
    store.one(
      `SELECT COUNT(*) n FROM seerr_watchlist_items i JOIN seerr_watchlist_verify v
       ON v.move_id=i.move_id AND v.source_user_id=i.source_user_id AND v.kind=i.kind AND v.tmdb_id=i.tmdb_id
       WHERE i.move_id=? AND i.source_user_id=?`,
      moveId,
      sourceUserId,
    )!.n,
  )
  const first = count('seerr_watchlist_items')
  return first === count('seerr_watchlist_verify') && shared === first
}

function ownedFor(store: Store, move: Row, person: Row) {
  return store.all(
    "SELECT * FROM seerr_watch_later_ownership WHERE instance_id=? AND source_user_id=? AND profile_id=? AND state='owned' ORDER BY kind,tmdb_id",
    move.instance_id,
    person.source_user_id,
    person.profile_id,
  )
}

function applyPeople(store: Store, move: Row, cursor: Cursor, actor: () => string): Prepared {
  const people = peopleOf(store, move)
  const batch = people.slice(cursor.index, cursor.index + LIMITS.peoplePerApplyStep)
  if (!batch.length)
    return {
      message: 'Finished.',
      commit: () => ({ cursor: { phase: 'done', index: 0, page: 1 }, state: 'completed' }),
    }
  return {
    message: `Updated Watch later for ${batch.length} ${batch.length === 1 ? 'person' : 'people'}.`,
    commit: (m) => {
      const now = Date.now()
      for (const person of batch) {
        const factsHold =
          typeof person.reviewed_facts === 'string' &&
          JSON.stringify(personFacts(store, m, person)) === person.reviewed_facts
        const current = new Map(
          planPerson(store, m, person).map((i) => [
            `${i.withdrawal ? 'w' : 'i'}:${i.kind}:${i.tmdbId}`,
            i,
          ]),
        )
        for (const row of store.all(
          'SELECT * FROM seerr_watchlist_items WHERE move_id=? AND source_user_id=? AND applied_at IS NULL',
          m.id,
          person.source_user_id,
        )) {
          const now_ = current.get(`${row.withdrawal ? 'w' : 'i'}:${row.kind}:${row.tmdb_id}`)
          let outcome: WatchlistItemOutcome = row.reviewed_outcome
          if (row.reviewed_outcome === 'create') {
            const titleId = factsHold ? creationTarget(store, m, person, row, actor, now) : null
            if (titleId) {
              claim(store, m, person, row, person.profile_id, titleId, now)
              outcome = 'created'
            } else outcome = 'changed-in-lantern'
          } else if (row.reviewed_outcome === 'add' || row.reviewed_outcome === 'withdraw') {
            const same =
              factsHold &&
              now_ &&
              now_.outcome === row.reviewed_outcome &&
              now_.titleId === row.reviewed_title_id
            if (!same) outcome = 'changed-in-lantern'
            else if (row.reviewed_outcome === 'add') {
              claim(store, m, person, row, now_!.profileId!, now_!.titleId!, now)
              outcome = 'added'
            } else {
              withdraw(store, m, person, row, now_!.profileId!, now_!.titleId!, now)
              outcome = 'withdrawn'
            }
          }
          store.run(
            'UPDATE seerr_watchlist_items SET outcome=?,applied_at=? WHERE move_id=? AND source_user_id=? AND kind=? AND tmdb_id=? AND withdrawal=?',
            outcome,
            now,
            m.id,
            person.source_user_id,
            row.kind,
            row.tmdb_id,
            row.withdrawal,
          )
        }
      }
      return { cursor: { phase: 'apply', index: cursor.index + batch.length, page: 1 } }
    },
  }
}

function creationTarget(
  store: Store,
  move: Row,
  person: Row,
  row: Row,
  actor: () => string,
  now: number,
) {
  const profile = personProfile(store, move, person)
  if (!profile) return null
  const current = itemOutcome(
    store,
    move,
    profile,
    person.source_user_id,
    { kind: row.kind, tmdbId: row.tmdb_id },
    identityLookup(store),
  )
  if (current.outcome === 'create') return createNativeTitle(store, move, row, actor(), now)
  const earlier = createdBy(store, move, row.kind, row.tmdb_id)
  return earlier && current.outcome === 'add' && current.titleId === earlier ? earlier : null
}

function claim(
  store: Store,
  move: Row,
  person: Row,
  row: Row,
  profileId: string,
  titleId: string,
  now: number,
) {
  store.run(
    'INSERT OR IGNORE INTO watchlist (profile_id,title_id) VALUES (?,?)',
    profileId,
    titleId,
  )
  store.run(
    `INSERT INTO seerr_watch_later_ownership (instance_id,source_user_id,kind,tmdb_id,profile_id,title_id,state,claim_seq,claim_basis,move_id,created_at,updated_at)
     VALUES (?,?,?,?,?,?,'owned',?,?,?,?,?)
     ON CONFLICT(instance_id,source_user_id,kind,tmdb_id,profile_id) DO UPDATE SET title_id=excluded.title_id,state='owned',
       claim_seq=excluded.claim_seq,claim_basis=excluded.claim_basis,move_id=excluded.move_id,updated_at=excluded.updated_at`,
    move.instance_id,
    person.source_user_id,
    row.kind,
    row.tmdb_id,
    profileId,
    titleId,
    latestWatchLaterSeq(store),
    claimBasis(store, titleId),
    move.id,
    now,
    now,
  )
}

function withdraw(
  store: Store,
  move: Row,
  person: Row,
  row: Row,
  profileId: string,
  titleId: string,
  now: number,
) {
  store.run('DELETE FROM watchlist WHERE profile_id=? AND title_id=?', profileId, titleId)
  store.run(
    "UPDATE seerr_watch_later_ownership SET state='withdrawn',updated_at=?,move_id=? WHERE instance_id=? AND source_user_id=? AND kind=? AND tmdb_id=? AND profile_id=? AND state='owned'",
    now,
    move.id,
    move.instance_id,
    person.source_user_id,
    row.kind,
    row.tmdb_id,
    profileId,
  )
}

function seedTitles(store: Store, move: Row) {
  const lookup = identityLookup(store)
  let position = 0
  for (const person of peopleOf(store, move)) {
    if (person.state !== 'read' || !personProfile(store, move, person)) continue
    for (const item of store.all(
      'SELECT kind,tmdb_id FROM seerr_watchlist_items WHERE move_id=? AND source_user_id=? AND withdrawal=0 ORDER BY position',
      move.id,
      person.source_user_id,
    )) {
      if (lookup(item.kind, item.tmdb_id).length) continue
      const inserted = store.run(
        'INSERT OR IGNORE INTO seerr_watchlist_titles (move_id,kind,tmdb_id,position,state) VALUES (?,?,?,?,?)',
        move.id,
        item.kind,
        item.tmdb_id,
        position,
        position < LIMITS.titlesPerMove ? 'wanted' : 'over-limit',
      ).changes
      if (inserted) position++
    }
  }
}

type Described = { row: Row; detail: SourceTitleDetail | null }

const detailState = (detail: SourceTitleDetail): WatchlistTitleState =>
  detail.state === 'missing'
    ? 'missing'
    : detail.state === 'unreadable'
      ? 'unreadable'
      : detail.title.adult
        ? 'adult'
        : 'described'

async function describeTitles(
  store: Store,
  fresh: Fresh,
  config: SeerrConfig,
  move: Row,
): Promise<Prepared> {
  const wanted = store.all(
    "SELECT * FROM seerr_watchlist_titles WHERE move_id=? AND state='wanted' ORDER BY position LIMIT ?",
    move.id,
    LIMITS.titlesPerStep,
  )
  const lookup = identityLookup(store)
  const results: Described[] = []
  for (const row of wanted) {
    if (lookup(row.kind, row.tmdb_id).length) {
      results.push({ row, detail: null })
      continue
    }
    try {
      results.push({ row, detail: await sourceTitleDetail(store, config, row.kind, row.tmdb_id) })
    } catch (error) {
      if (error instanceof SeerrSourceError)
        recordFailure(
          store,
          fresh,
          move,
          row,
          error,
          results.filter((r) => r.detail).map((r) => r.row),
        )
      throw error
    }
  }
  const read = results.filter((r) => r.detail).length
  return {
    message: wanted.length
      ? `Described ${read} ${read === 1 ? 'title' : 'titles'} Lantern does not have yet.`
      : 'Ready to review.',
    commit: (m) => {
      const native = identityLookup(store)
      for (const { row, detail } of results) {
        const state: WatchlistTitleState =
          !detail || native(row.kind, row.tmdb_id).length ? 'native' : detailState(detail)
        const described = state === 'described' && detail?.state === 'described' ? detail : null
        store.run(
          `UPDATE seerr_watchlist_titles SET state=?,provider=?,tvdb_id=?,fingerprint=?,server_errors=0,last_status=NULL,failure_step=NULL,revision=NULL
           WHERE move_id=? AND kind=? AND tmdb_id=? AND state='wanted'`,
          state,
          described ? JSON.stringify(described.title.provider) : null,
          described?.tvdbId ?? null,
          described ? digest(JSON.stringify([described.title.provider, described.tvdbId])) : null,
          m.id,
          row.kind,
          row.tmdb_id,
        )
      }
      return wanted.length < LIMITS.titlesPerStep
        ? { cursor: { phase: 'review', index: 0, page: 1 }, state: 'review' }
        : {}
    },
  }
}

function recordFailure(
  store: Store,
  fresh: Fresh,
  move: Row,
  row: Row,
  error: SeerrSourceError,
  answered: Row[],
): boolean {
  if (error.target?.kind !== row.kind || error.target?.tmdbId !== row.tmdb_id) return false
  try {
    return store.transaction(() => {
      administrator(store, fresh)
      const current = moveRow(store, move.id)
      const configured = seerrConfiguration(store)
      if (
        current.active !== 1 ||
        current.state !== 'reading' ||
        current.step !== move.step ||
        cursorOf(current).phase !== 'describe' ||
        configured.state !== 'ready' ||
        configured.config.revision !== current.config_revision ||
        configured.config.instance !== current.instance_id ||
        current.country !== metadataCountry(store)
      )
        return false
      for (const success of answered)
        store.run(
          `UPDATE seerr_watchlist_titles SET server_errors=0,last_status=NULL,failure_step=NULL,revision=NULL
           WHERE move_id=? AND kind=? AND tmdb_id=? AND state='wanted'`,
          move.id,
          success.kind,
          success.tmdb_id,
        )
      const title = descriptorOf(store, current, row.kind, row.tmdb_id)
      if (title?.state !== 'wanted') return false
      const serverErrors = error.kind === 'server-error' ? Number(title.server_errors) + 1 : 0
      const now = Date.now()
      store.run(
        `UPDATE seerr_watchlist_titles SET server_errors=?,last_status=?,failure_step=?,revision=?
         WHERE move_id=? AND kind=? AND tmdb_id=? AND state='wanted'`,
        serverErrors,
        error.sourceStatus,
        move.step + 1,
        digest(JSON.stringify([move.id, row.kind, row.tmdb_id, error.kind, serverErrors, now])),
        move.id,
        row.kind,
        row.tmdb_id,
      )
      return true
    })
  } catch {
    return false
  }
}

function createNativeTitle(
  store: Store,
  move: Row,
  item: Row,
  actorId: string,
  now: number,
): string | null {
  const descriptor = descriptorOf(store, move, item.kind, item.tmdb_id)
  if (
    descriptor?.state !== 'described' ||
    identityLookup(store)(item.kind, item.tmdb_id).length ||
    identityConflict(alternateIndex(store, move), descriptor)
  )
    return null
  const provider = JSON.parse(descriptor.provider)
  const kind = descriptor.kind as Kind
  const { rating, details, genres, imdb } = providerDetails(provider, kind, move.country)
  const name = descriptorName(descriptor)
  const seasonNumbers = providerSeasons(provider).map((season: Row) => season.season_number)
  if (!name || provider.adult === true || new Set(seasonNumbers).size !== seasonNumbers.length)
    return null
  const titleId = id()
  store.run(
    `INSERT INTO titles (id,name,kind,year,overview,genres,age_rating,duration,poster,backdrop,external_ids) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    titleId,
    name,
    kind,
    year(provider.release_date || provider.first_air_date),
    text(provider.overview),
    JSON.stringify(genres),
    rating.age,
    kind === 'movie' ? Math.max(0, Math.min(1440, Number(provider.runtime) || 0)) * 60 : 0,
    image(provider.poster_path),
    image(provider.backdrop_path, 'w1280'),
    JSON.stringify({
      tmdb: provider.id,
      ...(imdb ? { imdb } : {}),
      ...(kind === 'series' && descriptor.tvdb_id != null ? { tvdb: descriptor.tvdb_id } : {}),
    }),
  )
  store.run(
    'INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,?,?)',
    titleId,
    provider.id,
    kind,
    JSON.stringify(details),
  )
  if (kind === 'series')
    for (const season of providerSeasons(provider))
      store.run(
        'INSERT INTO title_seasons (title_id,number,name,episode_count) VALUES (?,?,?,?)',
        titleId,
        season.season_number,
        text(season.name, 200) || `Season ${season.season_number}`,
        season.episode_count,
      )
  store.run(
    `INSERT INTO seerr_watchlist_creation_events (instance_id,move_id,kind,tmdb_id,title_id,fingerprint,actor_id,created_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    move.instance_id,
    move.id,
    kind,
    item.tmdb_id,
    titleId,
    descriptor.fingerprint,
    actorId,
    now,
  )
  return titleId
}

const NOT_FAILING = 'Lantern has no repeated Seerr server error for this title in this move.'

export async function leaveOutTitle(
  store: Store,
  fresh: Fresh,
  moveId: string,
  kindValue: string,
  tmdbValue: string,
  raw: unknown,
) {
  administrator(store, fresh)
  ensureSeerrWatchlistSchema(store)
  const parsed = z
    .object({ acknowledge: z.literal(true), revision: z.string().regex(/^[a-f0-9]{64}$/) })
    .strict()
    .safeParse(raw)
  if (!parsed.success) fail(400, 'This request is not valid.')
  const { revision } = parsed.data!
  if ((kindValue !== 'movie' && kindValue !== 'series') || !/^[1-9]\d{0,9}$/.test(tmdbValue))
    fail(404, NOT_FAILING)
  const kind = kindValue as Kind,
    tmdbId = Number(tmdbValue)
  let move = moveRow(store, moveId)
  const recorded = descriptorOf(store, move, kind, tmdbId)
  if (recorded?.state === 'source-error' && recorded.revision === revision)
    return { duplicate: true, move: viewOf(store, move) }
  const problem = (current: Row, title: Row | undefined) =>
    current.active !== 1 || current.state !== 'reading' || cursorOf(current).phase !== 'describe'
      ? 'This move is not describing titles.'
      : title?.state !== 'wanted' ||
          title.server_errors < LIMITS.serverErrorsBeforeLeaveOut ||
          !title.revision
        ? NOT_FAILING
        : title.revision !== revision
          ? 'This title’s failure changed since you looked at it. Refresh the move and review it again.'
          : null
  const early = problem(move, recorded)
  if (early) fail(409, early)
  const release = lock(store, moveId)
  try {
    const config = readyConfig(store, move)
    await pinInstance(store, config, move)
    return store.transaction(() => {
      const actor = administrator(store, fresh)
      move = moveRow(store, moveId)
      readyConfig(store, move)
      const changed = problem(move, descriptorOf(store, move, kind, tmdbId))
      if (changed) fail(409, changed)
      const now = Date.now()
      store.run(
        `UPDATE seerr_watchlist_titles SET state='source-error',decided_by=?,decided_at=?
         WHERE move_id=? AND kind=? AND tmdb_id=? AND state='wanted' AND revision=?`,
        actor.id,
        now,
        moveId,
        kind,
        tmdbId,
        revision,
      )
      store.run('UPDATE seerr_watchlist_moves SET updated_at=? WHERE id=?', now, moveId)
      return { duplicate: false, move: viewOf(store, moveRow(store, moveId)) }
    })
  } finally {
    release()
  }
}

function describedName(store: Store, move: Row, item: PlannedItem) {
  if (!creating(move)) return undefined
  const descriptor = descriptorOf(store, move, item.kind, item.tmdbId)
  if (descriptor?.state !== 'described') return undefined
  return { name: descriptorName(descriptor) || null }
}

async function stepWork(
  store: Store,
  fresh: Fresh,
  config: SeerrConfig,
  move: Row,
  cursor: Cursor,
): Promise<Prepared> {
  if (cursor.phase === 'read') return readPerson(store, config, move, cursor)
  if (cursor.phase === 'describe') return describeTitles(store, fresh, config, move)
  if (cursor.phase === 'apply')
    return applyPeople(store, move, cursor, () => administrator(store, fresh).id)
  return fail(409, 'This move has nothing left to run.')
}

export async function runSeerrWatchlistStep(
  store: Store,
  fresh: Fresh,
  moveId: string,
  raw: unknown,
) {
  administrator(store, fresh)
  ensureSeerrWatchlistSchema(store)
  const parsed = z
    .object({ step: z.number().int().min(1).max(1_000_000) })
    .strict()
    .safeParse(raw)
  if (!parsed.success) fail(400, 'This request is not valid.')
  const { step } = parsed.data!
  let move = moveRow(store, moveId)
  if (step === move.step && step > 0) {
    const stored = store.one(
      'SELECT message FROM seerr_watchlist_steps WHERE move_id=? AND step=?',
      moveId,
      step,
    )
    return { step, duplicate: true, message: stored?.message ?? '', move: viewOf(store, move) }
  }
  if (step !== move.step + 1) fail(409, MOVED)
  if (!['reading', 'applying'].includes(move.state)) fail(409, 'This move has nothing left to run.')
  const release = lock(store, moveId)
  try {
    const config = readyConfig(store, move)
    if (move.state === 'reading') await pinInstance(store, config, move)
    move = moveRow(store, moveId)
    const prepared = await stepWork(store, fresh, config, move, cursorOf(move))
    store.transaction(() => {
      administrator(store, fresh)
      const current = moveRow(store, moveId)
      if (current.step !== step - 1 || current.state !== move.state || current.active !== 1)
        fail(409, MOVED)
      readyConfig(store, current)
      const change = prepared.commit(current)
      const now = Date.now()
      const nextState = change.state ?? current.state
      store.run(
        'UPDATE seerr_watchlist_moves SET step=?,cursor=?,state=?,active=?,updated_at=?,completed_at=? WHERE id=?',
        step,
        JSON.stringify(change.cursor ?? cursorOf(current)),
        nextState,
        nextState === 'completed' ? null : 1,
        now,
        nextState === 'completed' ? now : null,
        moveId,
      )
      store.run(
        'INSERT INTO seerr_watchlist_steps (move_id,step,message,created_at) VALUES (?,?,?,?)',
        moveId,
        step,
        prepared.message,
        now,
      )
    })
    return {
      step,
      duplicate: false,
      message: prepared.message,
      move: viewOf(store, moveRow(store, moveId)),
    }
  } finally {
    release()
  }
}

export async function confirmSeerrWatchlistMove(
  store: Store,
  fresh: Fresh,
  moveId: string,
  raw: unknown,
) {
  administrator(store, fresh)
  ensureSeerrWatchlistSchema(store)
  const parsed = z
    .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
    .strict()
    .safeParse(raw)
  if (!parsed.success) fail(400, 'This request is not valid.')
  const confirmation = parsed.data!
  let move = moveRow(store, moveId)
  if (move.reviewed_digest && move.reviewed_digest === confirmation.digest)
    return { duplicate: true, move: viewOf(store, move) }
  if (move.state !== 'review') fail(409, 'This move is not waiting for confirmation.')
  const config = readyConfig(store, move)
  await pinInstance(store, config, move)
  return store.transaction(() => {
    const actor = administrator(store, fresh)
    move = moveRow(store, moveId)
    if (move.state !== 'review') fail(409, MOVED)
    readyConfig(store, move)
    const plan = planMove(store, move)
    if (reviewDigest(store, move, config, plan) !== confirmation.digest)
      fail(
        409,
        'Something changed in Lantern or Seerr since this review. Review it again before confirming.',
      )
    for (const person of peopleOf(store, move))
      store.run(
        'UPDATE seerr_watchlist_people SET reviewed_facts=? WHERE move_id=? AND source_user_id=?',
        JSON.stringify(personFacts(store, move, person)),
        moveId,
        person.source_user_id,
      )
    for (const item of plan)
      store.run(
        `INSERT INTO seerr_watchlist_items (move_id,source_user_id,kind,tmdb_id,position,withdrawal,reviewed_outcome,reviewed_title_id)
         VALUES (?,?,?,?,-1,?,?,?)
         ON CONFLICT(move_id,source_user_id,kind,tmdb_id) DO UPDATE SET reviewed_outcome=excluded.reviewed_outcome,
           reviewed_title_id=excluded.reviewed_title_id,withdrawal=excluded.withdrawal`,
        moveId,
        item.sourceUserId,
        item.kind,
        item.tmdbId,
        item.withdrawal ? 1 : 0,
        item.outcome,
        item.titleId,
      )
    store.run(
      "UPDATE seerr_watchlist_moves SET state='applying',reviewed_digest=?,confirmed_by=?,cursor=?,updated_at=? WHERE id=?",
      confirmation.digest,
      actor.id,
      JSON.stringify({ phase: 'apply', index: 0, page: 1 } satisfies Cursor),
      Date.now(),
      moveId,
    )
    return { duplicate: false, move: viewOf(store, moveRow(store, moveId)) }
  })
}

export function cancelSeerrWatchlistMove(store: Store, fresh: Fresh, moveId: string) {
  administrator(store, fresh)
  ensureSeerrWatchlistSchema(store)
  return store.transaction(() => {
    const move = moveRow(store, moveId)
    if (!['reading', 'review', 'applying'].includes(move.state))
      fail(409, 'This move has already finished.')
    if (running.get(store)?.has(moveId))
      fail(409, 'A step of this move is running. Wait for it to finish.')
    const now = Date.now()
    store.run(
      "UPDATE seerr_watchlist_moves SET state='cancelled',active=NULL,updated_at=? WHERE id=?",
      now,
      moveId,
    )
    store.run(
      "UPDATE seerr_watchlist_items SET outcome='not-applied',applied_at=? WHERE move_id=? AND applied_at IS NULL AND reviewed_outcome IN ('add','withdraw','create')",
      now,
      moveId,
    )
    return viewOf(store, moveRow(store, moveId))
  })
}

export function seerrWatchlistItems(
  store: Store,
  fresh: Fresh,
  moveId: string,
  query: URLSearchParams,
): WatchlistItemPage {
  administrator(store, fresh)
  ensureSeerrWatchlistSchema(store)
  const move = moveRow(store, moveId)
  const offset = Number(query.get('offset') ?? 0)
  if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000)
    fail(400, 'Choose a valid page.')
  const filter = query.get('filter') ?? 'all'
  if (!['all', 'add', 'refused'].includes(filter)) fail(400, 'Choose a valid filter.')
  const changes: WatchlistItemOutcome[] = [
    'add',
    'added',
    'withdraw',
    'withdrawn',
    'create',
    'created',
  ]
  const people = new Map(peopleOf(store, move).map((p) => [p.source_user_id, p]))
  const all = itemsView(store, move).filter((i) =>
    filter === 'all'
      ? true
      : filter === 'add'
        ? changes.includes(i.outcome)
        : !changes.includes(i.outcome),
  )
  return {
    items: all.slice(offset, offset + LIMITS.itemsPerPage).map((i) => {
      const title = i.titleId
        ? store.one('SELECT name FROM titles WHERE id=?', i.titleId)
        : describedName(store, move, i)
      const person = people.get(i.sourceUserId)
      return {
        sourceUserId: i.sourceUserId,
        profileName: (person && liveProfile(store, person.profile_id)?.row.name) ?? '',
        kind: i.kind,
        tmdbId: i.tmdbId,
        titleId: i.titleId,
        titleName: (title?.name as string | undefined) ?? null,
        outcome: i.outcome,
      }
    }),
    total: all.length,
    offset,
  }
}

export async function routeSeerrWatchlists(context: {
  store: Store
  fresh: Fresh
  method: string
  path: string
  query: URLSearchParams
  parse: (schema: z.ZodType) => Promise<unknown>
}): Promise<{ status: number; body: unknown } | null> {
  const { store, fresh, method, path, query, parse } = context
  if (path !== SEERR_WATCHLIST_PATH && !path.startsWith(`${SEERR_WATCHLIST_PATH}/`)) return null
  const ok = (body: unknown, status = 200) => ({ status, body })
  const parts =
    path === SEERR_WATCHLIST_PATH ? [] : path.slice(SEERR_WATCHLIST_PATH.length + 1).split('/')
  if (!parts.length && method === 'GET') return ok(seerrWatchlistStatus(store, fresh))
  if (!parts.length && method === 'POST') {
    const body = (await parse(z.object({ createTitles: z.boolean().optional() }).strict())) as {
      createTitles?: boolean
    }
    return ok(await startSeerrWatchlistMove(store, fresh, body), 201)
  }
  const moveId = parts[0]
  if (parts.length === 1 && method === 'GET') {
    administrator(store, fresh)
    ensureSeerrWatchlistSchema(store)
    return ok(viewOf(store, moveRow(store, moveId)))
  }
  if (parts.length === 2 && parts[1] === 'items' && method === 'GET')
    return ok(seerrWatchlistItems(store, fresh, moveId, query))
  if (parts.length === 2 && parts[1] === 'steps' && method === 'POST')
    return ok(await runSeerrWatchlistStep(store, fresh, moveId, await parse(z.unknown())))
  if (parts.length === 2 && parts[1] === 'confirm' && method === 'POST')
    return ok(await confirmSeerrWatchlistMove(store, fresh, moveId, await parse(z.unknown())))
  if (parts.length === 5 && parts[1] === 'titles' && parts[4] === 'leave-out' && method === 'POST')
    return ok(
      await leaveOutTitle(store, fresh, moveId, parts[2], parts[3], await parse(z.unknown())),
    )
  if (parts.length === 2 && parts[1] === 'cancel' && method === 'POST') {
    await parse(z.object({}).strict())
    return ok(cancelSeerrWatchlistMove(store, fresh, moveId))
  }
  return null
}
