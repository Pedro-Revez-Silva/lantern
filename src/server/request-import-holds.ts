import type {
  HeldRequest,
  HeldRequestPage,
  ImportHoldSummary,
  ImportQuality,
  RequestImportHold,
  SeerrRequestStatus,
  SeerrRouteDisclosure,
  SeerrRouteFact,
  SeerrRouteFields,
  SeerrRouteOrigin,
} from '../lib/seerr-migration.ts'
import type { Profile } from '../lib/types.ts'
import { SEERR_MIGRATION_LIMITS as LIMITS } from '../lib/seerr-migration.ts'
import { digest, fail, type Row, type Store } from './store.ts'
import { profileDto, scopeAvailability, titleDto, visible } from './domain.ts'
import { readableMedia } from './media-paths.ts'
import { ensureSeerrMigrationSchema } from './seerr-migration-store.ts'
import type { StoredRouteFact } from './seerr-migration-source.ts'
import { requesterTitleHidden } from './library-access.ts'

const ensured = new WeakSet<Store>()

export function ensureRequestImportHoldsSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS request_import_holds (
      interest_id TEXT PRIMARY KEY REFERENCES interests(id),
      source TEXT NOT NULL CHECK(source IN ('seerr')),
      instance_id TEXT NOT NULL,
      migration_id TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      decision_state TEXT NOT NULL CHECK(decision_state IN ('pending','approved','declined')),
      decision_seasons TEXT NOT NULL,
      decision_reviewed_by TEXT,
      decision_updated_at TEXT NOT NULL,
      quality TEXT NOT NULL CHECK(quality IN ('standard','4k','both')),
      source_statuses TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      allowed_at INTEGER,
      allowed_by TEXT REFERENCES profiles(id)
    );
    CREATE INDEX IF NOT EXISTS request_import_holds_allowed ON request_import_holds(allowed_at);
  `)
  ensured.add(store)
}

const MATCHES_IMPORTED_STATE = `hi.withdrawn=0 AND h.requested_at=hi.requested_at`

export function importHoldExclusion(store: Store, interestAlias = 'i') {
  ensureRequestImportHoldsSchema(store)
  return `NOT EXISTS (SELECT 1 FROM request_import_holds h
    JOIN interests hi ON hi.id=h.interest_id JOIN request_decisions hd ON hd.interest_id=h.interest_id
    WHERE h.interest_id=${interestAlias}.id AND h.allowed_at IS NULL AND ${MATCHES_IMPORTED_STATE})`
}

type HoldState = 'held' | 'allowed' | 'superseded'

function holdRow(store: Store, interestId: string) {
  ensureRequestImportHoldsSchema(store)
  return store.one(
    `SELECT h.*,CASE WHEN h.allowed_at IS NOT NULL THEN 'allowed'
       WHEN hi.id IS NOT NULL AND hd.interest_id IS NOT NULL AND ${MATCHES_IMPORTED_STATE} THEN 'held'
       ELSE 'superseded' END hold_state
     FROM request_import_holds h LEFT JOIN interests hi ON hi.id=h.interest_id
     LEFT JOIN request_decisions hd ON hd.interest_id=h.interest_id WHERE h.interest_id=?`,
    interestId,
  )
}

export function importHoldFor(store: Store, interestId: string): RequestImportHold | null {
  const row = holdRow(store, interestId)
  if (!row || row.hold_state === 'superseded') return null
  return {
    source: 'seerr',
    state: row.hold_state as 'held' | 'allowed',
    quality: row.quality,
    sourceStatuses: JSON.parse(row.source_statuses),
    allowedAt: row.allowed_at ?? null,
  }
}

export function recordImportHold(
  store: Store,
  hold: {
    interestId: string
    instanceId: string
    migrationId: string
    quality: ImportQuality
    sourceStatuses: SeerrRequestStatus[]
    now: number
  },
) {
  ensureRequestImportHoldsSchema(store)
  const native =
    store.one(
      'SELECT i.requested_at,d.state,d.seasons,d.reviewed_by,d.updated_at FROM interests i JOIN request_decisions d ON d.interest_id=i.id WHERE i.id=?',
      hold.interestId,
    ) ?? fail(409, 'The imported request is incomplete.')
  store.run(
    `INSERT INTO request_import_holds (interest_id,source,instance_id,migration_id,requested_at,decision_state,decision_seasons,
      decision_reviewed_by,decision_updated_at,quality,source_statuses,created_at) VALUES (?,'seerr',?,?,?,?,?,?,?,?,?,?)`,
    hold.interestId,
    hold.instanceId,
    hold.migrationId,
    native.requested_at,
    native.state,
    native.seasons,
    native.reviewed_by ?? null,
    native.updated_at,
    hold.quality,
    JSON.stringify(hold.sourceStatuses),
    hold.now,
  )
}

export function importHoldSummary(store: Store): ImportHoldSummary {
  ensureRequestImportHoldsSchema(store)
  const rows = store.all(
    `SELECT CASE WHEN h.allowed_at IS NOT NULL THEN 'allowed'
       WHEN hi.id IS NOT NULL AND hd.interest_id IS NOT NULL AND ${MATCHES_IMPORTED_STATE} THEN 'held'
       ELSE 'superseded' END state,COUNT(*) n
     FROM request_import_holds h LEFT JOIN interests hi ON hi.id=h.interest_id
     LEFT JOIN request_decisions hd ON hd.interest_id=h.interest_id GROUP BY 1`,
  )
  const count = (state: HoldState) => Number(rows.find((r) => r.state === state)?.n ?? 0)
  return { held: count('held'), allowed: count('allowed'), superseded: count('superseded') }
}

function liveProfileRow(store: Store, profileId: string) {
  return store.one(
    `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,
       a.can_record account_can_record,a.request_limit,a.disabled account_disabled
     FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`,
    profileId,
  )
}

export function fourKAvailable(store: Store, titleId: string, seasons: number[] | null) {
  const files = store
    .all(
      `SELECT f.path,f.resolution,f.episode_id,e.season FROM files f LEFT JOIN episodes e ON e.id=f.episode_id
       WHERE f.title_id=? AND f.present=1`,
      titleId,
    )
    .filter((f) => Number.parseInt(f.resolution ?? '', 10) >= 2160 && readableMedia(store, f.path))
  const title = store.one('SELECT kind FROM titles WHERE id=?', titleId)
  if (title?.kind !== 'series') return files.length > 0
  const episodes = store
    .all('SELECT id,season FROM episodes WHERE title_id=?', titleId)
    .filter((e) => seasons == null || seasons.includes(e.season))
  const covered = new Set(files.map((f) => f.episode_id))
  return episodes.length > 0 && episodes.every((e) => covered.has(e.id))
}

export type RouteAcknowledgement = { acknowledged: boolean; digest: string | null }

const NO_ROUTE_ACKNOWLEDGEMENT: RouteAcknowledgement = { acknowledged: false, digest: null }

const ROUTE_READABLE =
  'Seerr’s request record has route details for this request (shown above). Lantern will look using its own settings, not those details.'
const ROUTE_UNREADABLE =
  'Some of Seerr’s route details for this request could not be read, so they can’t be shown. Lantern will look using its own settings.'
const ROUTE_MIXED =
  'Seerr’s request record has route details for this request (shown above), and some could not be read. Lantern will look using its own settings, not those details.'
const ROUTE_CHANGED = 'Seerr’s route details for this request changed. Review them again.'
const ROUTE_REFUSALS = [ROUTE_READABLE, ROUTE_UNREADABLE, ROUTE_MIXED]
const FOUR_K_REFUSAL =
  'This was asked for in 4K. Lantern will look using the title’s own quality settings, which allow lower than 4K.'

type StoredRoute = {
  v: number
  kind: string
  fields: Record<keyof SeerrRouteFields, StoredRouteFact>
}

function originRows(store: Store, interestId: string) {
  return store.all(
    `SELECT instance_id,source_request_id,migration_id,source_updated_at,fingerprint,route,route_state,route_version,route_digest
     FROM seerr_request_imports WHERE interest_id=? ORDER BY instance_id,CAST(source_request_id AS INTEGER)`,
    interestId,
  )
}

const factOf = <T>(stored: StoredRouteFact): SeerrRouteFact<T> =>
  stored.f === 'value' ? { fact: 'value', value: stored.v as T } : { fact: stored.f }

function originView(origin: Row): SeerrRouteOrigin {
  const stored: StoredRoute | null = origin.route ? JSON.parse(origin.route) : null
  return {
    instanceId: String(origin.instance_id),
    sourceRequestId: String(origin.source_request_id),
    asOf: origin.source_updated_at,
    state: stored ? origin.route_state : 'not-recorded',
    version: stored ? (origin.route_version as 1) : null,
    fields: stored
      ? {
          serverId: factOf<number>(stored.fields.serverId),
          profileId: factOf<number>(stored.fields.profileId),
          rootFolder: factOf<string>(stored.fields.rootFolder),
          languageProfileId: factOf<number>(stored.fields.languageProfileId),
          tags: factOf<number[]>(stored.fields.tags),
        }
      : null,
  }
}

const needsAcknowledgement = (origin: Row) =>
  origin.route_state === 'recorded' || origin.route_state === 'malformed'

function routeAcknowledgementDigest(hold: Row, origins: Row[]) {
  return digest(
    JSON.stringify({
      v: 1,
      hold: {
        interestId: hold.interest_id,
        instanceId: hold.instance_id,
        migrationId: hold.migration_id,
        createdAt: hold.created_at,
      },
      origins: origins.map((origin) => ({
        instanceId: String(origin.instance_id),
        sourceRequestId: String(origin.source_request_id),
        migrationId: origin.migration_id,
        sourceUpdatedAt: origin.source_updated_at,
        fingerprint: origin.fingerprint,
        routeVersion: origin.route_version ?? null,
        routeState: origin.route_state ?? null,
        routeDigest: origin.route_digest ?? null,
        route: origin.route ? JSON.parse(origin.route) : null,
      })),
    }),
  )
}

function routeDisclosure(store: Store, hold: Row): SeerrRouteDisclosure {
  const origins = originRows(store, hold.interest_id)
  const required = origins.some(needsAcknowledgement)
  return {
    origins: origins.map(originView),
    acknowledgement: {
      required,
      digest: required ? routeAcknowledgementDigest(hold, origins) : null,
    },
  }
}

function routeRefusal(store: Store, hold: Row, acknowledgement: RouteAcknowledgement) {
  const origins = originRows(store, hold.interest_id)
  const required = origins.filter(needsAcknowledgement)
  if (!required.length) return null
  if (acknowledgement.acknowledged === true)
    return acknowledgement.digest === routeAcknowledgementDigest(hold, origins)
      ? null
      : ROUTE_CHANGED
  const facts = required.flatMap((origin) =>
    Object.values((JSON.parse(origin.route) as StoredRoute).fields),
  )
  const readable = facts.some((fact) => fact.f === 'value')
  const unreadable = facts.some((fact) => fact.f === 'unreadable')
  return readable && unreadable ? ROUTE_MIXED : readable ? ROUTE_READABLE : ROUTE_UNREADABLE
}

function allowBlocker(
  store: Store,
  row: Row,
  acknowledgeQuality: boolean,
  route: RouteAcknowledgement,
): string | null {
  if (row.current_state === 'pending')
    return 'This request is waiting for approval. Approving it in Requests lets Lantern look for it.'
  if (row.current_state === 'declined')
    return 'This request was declined. Approving it in Requests lets Lantern look for it.'
  const profile = liveProfileRow(store, row.profile_id)
  if (!profile || profile.disabled || profile.account_disabled)
    return 'This person’s profile is turned off.'
  const dto = profileDto(profile)
  if (!dto.canRequest) return 'This person’s profile can’t make requests.'
  if (!visible(dto, row)) return 'This title is not classified for this person’s age limit.'
  if (requesterTitleHidden(store, row.profile_id, row.title_id))
    return 'This title is outside the libraries this person can use.'
  if (row.quality === '4k' && !acknowledgeQuality) {
    const policy = store.one(
      'SELECT min_height FROM acquisition_policies WHERE title_id=?',
      row.title_id,
    )
    if (!policy || policy.min_height < 2160) return FOUR_K_REFUSAL
  }
  return routeRefusal(store, row, route)
}

const acknowledgementOnly = (blocked: string | null) =>
  !blocked || blocked === FOUR_K_REFUSAL || ROUTE_REFUSALS.includes(blocked)

function heldRows(store: Store, where: string, ...values: (string | number)[]) {
  ensureRequestImportHoldsSchema(store)
  ensureSeerrMigrationSchema(store)
  return store.all(
    `SELECT h.*,hi.profile_id,hi.title_id,hi.withdrawn,hi.requested_at interest_requested_at,hd.seasons current_seasons,hd.state current_state,
       t.name title_name,t.age_rating,t.kind,p.name profile_name,a.name account_name
     FROM request_import_holds h JOIN interests hi ON hi.id=h.interest_id JOIN request_decisions hd ON hd.interest_id=h.interest_id
     JOIN titles t ON t.id=hi.title_id JOIN profiles p ON p.id=hi.profile_id JOIN accounts a ON a.id=p.account_id
     WHERE h.allowed_at IS NULL AND ${MATCHES_IMPORTED_STATE} ${where}`,
    ...values,
  )
}

function heldView(store: Store, admin: Profile, row: Row): HeldRequest {
  const seasons: number[] | null = JSON.parse(row.current_seasons)
  const title = titleDto(store, admin, store.one('SELECT * FROM titles WHERE id=?', row.title_id)!)
  const blocked = allowBlocker(store, row, false, NO_ROUTE_ACKNOWLEDGEMENT)
  return {
    interestId: row.interest_id,
    titleId: row.title_id,
    titleName: row.title_name,
    profileName: row.profile_name,
    householdName: row.account_name,
    decision: row.current_state,
    quality: row.quality,
    seasons,
    sourceStatuses: JSON.parse(row.source_statuses),
    sourceRequestIds: store
      .all(
        'SELECT source_request_id FROM seerr_request_imports WHERE interest_id=? ORDER BY CAST(source_request_id AS INTEGER)',
        row.interest_id,
      )
      .map((r) => String(r.source_request_id)),
    requestedAt: row.requested_at,
    availability: scopeAvailability(
      title.kind,
      title.episodes,
      title.available,
      seasons,
      title.seasons,
    ),
    fourKAvailable: fourKAvailable(store, row.title_id, seasons),
    canAllow: acknowledgementOnly(blocked),
    allowBlocked: blocked,
    seerrRoutes: routeDisclosure(store, row),
  }
}

export function heldRequests(store: Store, admin: Profile, offset: number): HeldRequestPage {
  const total = heldRows(store, '').length
  const rows = heldRows(
    store,
    'ORDER BY h.requested_at,h.interest_id LIMIT ? OFFSET ?',
    LIMITS.itemsPerPage,
    offset,
  )
  return { items: rows.map((row) => heldView(store, admin, row)), total, offset }
}

export function recentRequestTitles(store: Store, accountId: string) {
  ensureRequestImportHoldsSchema(store)
  return store
    .all(
      `SELECT title_id,MAX(at) latest FROM (
         SELECT i.title_id,i.requested_at at FROM interests i JOIN profiles p ON p.id=i.profile_id
         WHERE p.account_id=? AND i.requested_at>datetime('now','-1 day')
         UNION ALL
         SELECT hi.title_id,datetime(h.allowed_at/1000,'unixepoch') at FROM request_import_holds h
         JOIN interests hi ON hi.id=h.interest_id JOIN profiles p ON p.id=hi.profile_id
         WHERE p.account_id=? AND h.allowed_at IS NOT NULL
         AND datetime(h.allowed_at/1000,'unixepoch')>datetime('now','-1 day')
       ) GROUP BY title_id ORDER BY latest`,
      accountId,
      accountId,
    )
    .map((r) => ({ titleId: String(r.title_id), latest: String(r.latest) }))
}

function release(store: Store, actor: Profile, row: Row) {
  const profile = liveProfileRow(store, row.profile_id)!
  const recent = recentRequestTitles(store, profile.account_id)
  if (!recent.some((r) => r.titleId === row.title_id) && recent.length >= profile.request_limit)
    fail(429, 'This household has reached its daily request allowance. Try again tomorrow.')
  store.run(
    'UPDATE request_import_holds SET allowed_at=?,allowed_by=? WHERE interest_id=? AND allowed_at IS NULL',
    Date.now(),
    actor.id,
    row.interest_id,
  )
}

export function allowHeldRequest(
  store: Store,
  admin: Profile,
  interestId: string,
  acknowledgeQuality: boolean,
  route: RouteAcknowledgement = NO_ROUTE_ACKNOWLEDGEMENT,
) {
  return store.transaction(() => {
    const row =
      heldRows(store, 'AND h.interest_id=?', interestId)[0] ??
      fail(409, 'This request is no longer on hold. Refresh to see its current state.')
    const blocked = allowBlocker(store, row, acknowledgeQuality, route)
    if (blocked) fail(409, blocked)
    release(store, admin, row)
    return importHoldFor(store, interestId)!
  })
}

export function releaseImportHoldOnApproval(store: Store, reviewer: Profile, interestId: string) {
  const row = heldRows(store, 'AND h.interest_id=?', interestId)[0]
  if (!row || allowBlocker(store, row, false, NO_ROUTE_ACKNOWLEDGEMENT)) return
  release(store, reviewer, row)
}
