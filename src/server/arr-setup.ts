import {
  ARR_ROUTE_TAG_LIMIT,
  type ArrApp,
  type ArrQualityProfileSummary,
  type ArrSeriesTranslationInput,
  type ArrSetupDisclosure,
  type ArrSetupLink,
  type ArrSetupOption,
  type ArrSetupReviewView,
  type ArrSetupServer,
  type ArrSetupSnapshot,
  type ArrSetupStatus,
  type ArrTranslationInput,
} from '../lib/arr.ts'
import type { Profile } from '../lib/types.ts'
import {
  addressKey,
  addressOf,
  arrConfiguration,
  arrTarget,
  type ArrTargetConfig,
} from './arr-config.ts'
import { arrPathMaps, type ArrMedia } from './arr-paths.ts'
import { ensureSeriesSchema } from './arr-series-store.ts'
import { observeSeriesTarget, reviewSeriesTranslation } from './arr-series-targets.ts'
import { ensureArrSchema } from './arr-store.ts'
import {
  mapRoot,
  observeTarget,
  reviewTranslation,
  type ObservedRoot,
  type Observation,
} from './arr-targets.ts'
import {
  seerrConfiguration,
  sourceArrSettings,
  type SeerrConfig,
} from './seerr-migration-source.ts'
import { digest, fail, HttpError, id, type Row, type Store } from './store.ts'

type Fresh = () => Profile
type Translation = ArrTranslationInput | ArrSeriesTranslationInput
type NativeReview = {
  digest: string
  translation: Translation
  semantics: string[]
  root: ObservedRoot
}

const MINIMUM_AVAILABILITY = ['announced', 'inCinemas', 'released'] as const
const SNAPSHOTS_KEPT = 20
const REVIEWS_SHOWN = 20

const UNCONNECTED =
  'Connect the Seerr import in the server settings before reading Seerr’s Radarr and Sonarr setup.'
const SNAPSHOT_MOVED =
  'Seerr’s setup was read again since this was shown. Look at the current setup and try again.'
const SOURCE_UNAVAILABLE =
  'Seerr is not connected, so a route reviewed from Seerr’s setup cannot be confirmed. Review it again, or confirm a route you choose yourself.'
const SOURCE_MOVED =
  'The Seerr import configuration changed since this route was reviewed from Seerr’s setup. Review it again.'
const LINK_MOVED =
  'Seerr’s setup, the target’s configuration or its Seerr address aliases changed since this server was linked. Link it again.'

const ensured = new WeakSet<Store>()

export function ensureSetupSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS arr_setup_snapshots (
      id TEXT PRIMARY KEY,
      seerr_instance TEXT NOT NULL,
      sha TEXT NOT NULL,
      sanitized_json TEXT NOT NULL,
      read_by TEXT NOT NULL REFERENCES profiles(id),
      read_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS arr_setup_snapshots_read ON arr_setup_snapshots(seerr_instance,read_at);
    CREATE TABLE IF NOT EXISTS arr_setup_links (
      app TEXT NOT NULL CHECK(app IN ('radarr','sonarr')),
      seerr_instance TEXT NOT NULL,
      server_id INTEGER NOT NULL,
      target_id TEXT NOT NULL,
      snapshot_sha TEXT NOT NULL,
      alias_revision TEXT NOT NULL,
      target_revision TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      actor TEXT NOT NULL REFERENCES profiles(id),
      linked_at INTEGER NOT NULL,
      PRIMARY KEY(app,seerr_instance,server_id)
    );
    CREATE TABLE IF NOT EXISTS arr_setup_reviews (
      id TEXT PRIMARY KEY,
      app TEXT NOT NULL CHECK(app IN ('radarr','sonarr')),
      seerr_instance TEXT NOT NULL,
      server_id INTEGER NOT NULL,
      target_id TEXT NOT NULL,
      digest TEXT,
      native_digest TEXT,
      snapshot_sha TEXT NOT NULL,
      source_revision TEXT NOT NULL,
      alias_revision TEXT NOT NULL,
      target_revision TEXT NOT NULL,
      translation TEXT NOT NULL,
      refusal TEXT,
      semantics TEXT NOT NULL,
      options TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','confirmed','stale','refused')),
      actor TEXT NOT NULL REFERENCES profiles(id),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS arr_setup_reviews_digest ON arr_setup_reviews(digest);
  `)
  ensured.add(store)
}

const setupTablesExist = (store: Store) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='arr_setup_reviews'")

function seerrReady(store: Store): SeerrConfig {
  const configured = seerrConfiguration(store)
  if (configured.state === 'invalid') fail(409, configured.problem)
  if (configured.state !== 'ready') fail(409, UNCONNECTED)
  return (configured as { config: SeerrConfig }).config
}

const snapshotSha = (snapshot: { instance: string; servers: unknown; overrideRules: unknown }) =>
  digest(
    JSON.stringify([
      'lantern-arr-setup-snapshot-v1',
      snapshot.instance,
      snapshot.servers,
      snapshot.overrideRules,
    ]),
  )

function latestSnapshot(store: Store, instance: string): ArrSetupSnapshot | null {
  const row = store.one(
    'SELECT * FROM arr_setup_snapshots WHERE seerr_instance=? ORDER BY read_at DESC,rowid DESC LIMIT 1',
    instance,
  )
  if (!row) return null
  const sanitized = JSON.parse(row.sanitized_json)
  return {
    sha: row.sha,
    instance,
    readAt: row.read_at,
    servers: sanitized.servers,
    overrideRules: sanitized.overrideRules,
  }
}

const linkKey = (app: ArrApp, instance: string, serverId: number) =>
  `${app}:${instance}:${serverId}`

function linkRow(store: Store, app: ArrApp, instance: string, serverId: number) {
  return store.one(
    'SELECT * FROM arr_setup_links WHERE app=? AND seerr_instance=? AND server_id=?',
    app,
    instance,
    serverId,
  )
}

function linkCurrent(store: Store, link: Row, snapshot: ArrSetupSnapshot | null) {
  const target = arrConfiguration(store).targets.find((t) => t.id === link.target_id)
  return (
    !!snapshot &&
    !!target &&
    snapshot.sha === link.snapshot_sha &&
    target.revision === link.target_revision &&
    target.aliasRevision === link.alias_revision
  )
}

async function observe(store: Store, actor: Profile, app: ArrApp, targetId: string) {
  if (app === 'sonarr') {
    ensureSeriesSchema(store)
    return observeSeriesTarget(store, actor, targetId)
  }
  ensureArrSchema(store)
  return observeTarget(store, actor, targetId)
}

function consistency(server: ArrSetupServer, target: ArrTargetConfig, observation: Observation) {
  const facts = observation.facts
  const problems: string[] = []
  if (target.app !== server.app)
    problems.push(
      `This Seerr server is a ${server.app === 'radarr' ? 'Radarr' : 'Sonarr'} server and target “${target.id}” is not.`,
    )
  const own = addressKey(addressOf(target.base))
  if (
    !server.address ||
    (addressKey(server.address) !== own &&
      !target.seerrAddresses.some((a) => addressKey(a) === addressKey(server.address!)))
  )
    problems.push(
      `Seerr’s address for this server is not target “${target.id}”’s address or one of the Seerr addresses configured for it.`,
    )
  const profile = facts.qualityProfiles.find((p) => p.id === server.qualityProfileId)
  if (!profile)
    problems.push(
      `Seerr’s default quality profile ${server.qualityProfileId} does not exist on the target.`,
    )
  else if (profile.name !== server.qualityProfileName)
    problems.push(
      `Seerr’s default quality profile ${server.qualityProfileId} is called “${server.qualityProfileName}” in Seerr and “${profile.name}” on the target.`,
    )
  if (!facts.rootFolders.some((r) => r.path === server.rootFolderPath))
    problems.push('Seerr’s default root folder is not a root folder the target reports.')
  const missing = server.tags.filter((tag) => !facts.tags.some((t) => t.id === tag))
  if (missing.length)
    problems.push(`Seerr’s default tags ${missing.join(', ')} do not exist on the target.`)
  return problems
}

function serverFrom(snapshot: ArrSetupSnapshot, app: ArrApp, serverId: number) {
  return (
    snapshot.servers.find((s) => s.app === app && s.serverId === serverId) ??
    fail(404, 'Seerr’s current setup has no such server.')
  )
}

function refuseUnrepresented(server: ArrSetupServer) {
  if (server.is4k)
    fail(
      409,
      `Seerr’s 4K server “${server.name}” is not represented: Lantern has no native 4K route, and 4K requests are never sent to a standard route.`,
    )
  if (!server.address)
    fail(409, server.addressProblem ?? 'Seerr’s address for this server was not kept.')
}

export async function refreshSetup(store: Store, fresh: Fresh) {
  fresh()
  ensureSetupSchema(store)
  const config = seerrReady(store)
  const settings = await sourceArrSettings(store, config)
  const sha = snapshotSha(settings)
  store.transaction(() => {
    const actor = fresh()
    store.run(
      'INSERT INTO arr_setup_snapshots (id,seerr_instance,sha,sanitized_json,read_by,read_at) VALUES (?,?,?,?,?,?)',
      id(),
      config.instance,
      sha,
      JSON.stringify({ servers: settings.servers, overrideRules: settings.overrideRules }),
      actor.id,
      Date.now(),
    )
    store.run(
      `DELETE FROM arr_setup_snapshots WHERE seerr_instance=? AND id NOT IN
         (SELECT id FROM arr_setup_snapshots WHERE seerr_instance=? ORDER BY read_at DESC,rowid DESC LIMIT ?)`,
      config.instance,
      config.instance,
      SNAPSHOTS_KEPT,
    )
  })
  return setupStatus(store)
}

export async function linkServer(
  store: Store,
  fresh: Fresh,
  input: { app: ArrApp; serverId: number; targetId: string; snapshotSha: string },
) {
  const actor = fresh()
  ensureSetupSchema(store)
  const config = seerrReady(store)
  const snapshot = latestSnapshot(store, config.instance)
  if (!snapshot || snapshot.sha !== input.snapshotSha) fail(409, SNAPSHOT_MOVED)
  const server = serverFrom(snapshot!, input.app, input.serverId)
  refuseUnrepresented(server)
  const target = arrTarget(store, input.targetId)
  if (target.app !== server.app)
    fail(
      409,
      `This Seerr server is a ${server.app === 'radarr' ? 'Radarr' : 'Sonarr'} server and target “${target.id}” is not.`,
    )
  const observation = await observe(store, actor, server.app, target.id)
  const problems = consistency(server, target, observation)
  if (problems.length) fail(409, `Lantern did not link this server. ${problems.join(' ')}`)
  store.transaction(() => {
    const now = fresh()
    if (latestSnapshot(store, config.instance)?.sha !== snapshot!.sha) fail(409, SNAPSHOT_MOVED)
    const current = arrTarget(store, target.id)
    if (current.revision !== target.revision || current.aliasRevision !== target.aliasRevision)
      fail(409, LINK_MOVED)
    store.run(
      `INSERT INTO arr_setup_links (app,seerr_instance,server_id,target_id,snapshot_sha,alias_revision,target_revision,fingerprint,actor,linked_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(app,seerr_instance,server_id) DO UPDATE SET target_id=excluded.target_id,snapshot_sha=excluded.snapshot_sha,
         alias_revision=excluded.alias_revision,target_revision=excluded.target_revision,fingerprint=excluded.fingerprint,
         actor=excluded.actor,linked_at=excluded.linked_at`,
      server.app,
      config.instance,
      server.serverId,
      target.id,
      snapshot!.sha,
      target.aliasRevision,
      target.revision,
      observation.fingerprint,
      now.id,
      Date.now(),
    )
    staleReviews(store, server.app, config.instance, server.serverId)
  })
  return setupStatus(store)
}

export function unlinkServer(store: Store, fresh: Fresh, input: { app: ArrApp; serverId: number }) {
  fresh()
  ensureSetupSchema(store)
  const config = seerrReady(store)
  store.transaction(() => {
    fresh()
    store.run(
      'DELETE FROM arr_setup_links WHERE app=? AND seerr_instance=? AND server_id=?',
      input.app,
      config.instance,
      input.serverId,
    )
    staleReviews(store, input.app, config.instance, input.serverId)
  })
  return setupStatus(store)
}

function staleReviews(store: Store, app: ArrApp, instance: string, serverId: number) {
  store.run(
    "UPDATE arr_setup_reviews SET state='stale',updated_at=? WHERE app=? AND seerr_instance=? AND server_id=? AND state='pending'",
    Date.now(),
    app,
    instance,
    serverId,
  )
}

function proposal(
  server: ArrSetupServer,
  targetId: string,
  choice?: {
    qualityProfileId: number
    rootFolderPath: string
    tags: number[]
    audio: Translation['audio']
  },
): { translation: Translation } | { refusal: string; translation: Translation } {
  const audio: ArrTranslationInput['audio'] = choice?.audio ?? {}
  const shared = {
    targetId,
    tier: 'standard' as const,
    qualityProfileId: choice?.qualityProfileId ?? server.qualityProfileId,
    rootFolderPath: choice?.rootFolderPath ?? server.rootFolderPath,
    tags: choice?.tags ?? server.tags,
  }
  if (server.app === 'sonarr') {
    const original = audio.original
    return {
      translation: {
        ...shared,
        kind: 'series',
        seasonFolder: server.seasonFolder ?? true,
        searchMissing: server.searchOnAdd,
        audio: original && 'customFormatId' in original ? { original } : {},
      },
    }
  }
  const availability = MINIMUM_AVAILABILITY.find((m) => m === server.minimumAvailability)
  const translation: ArrTranslationInput = {
    ...shared,
    kind: 'movie',
    minimumAvailability: availability ?? 'released',
    searchOnAdd: server.searchOnAdd,
    audio,
  }
  return availability
    ? { translation }
    : {
        translation,
        refusal:
          'Seerr’s minimum availability for this server is not one Lantern supports, so its defaults cannot be reused.',
      }
}

function nativeReview(
  store: Store,
  observation: Observation,
  translation: Translation,
): NativeReview {
  return translation.kind === 'series'
    ? reviewSeriesTranslation(store, observation, translation)
    : reviewTranslation(store, observation, translation)
}

function attempt(store: Store, observation: Observation, translation: Translation) {
  if (translation.tags.length > ARR_ROUTE_TAG_LIMIT)
    return {
      refusal: `This proposal has ${translation.tags.length} tags, and a route can carry at most ${ARR_ROUTE_TAG_LIMIT}. Reduce the default tags for this server in Seerr, or review a route directly.`,
    }
  try {
    return { review: nativeReview(store, observation, translation) }
  } catch (error) {
    if (error instanceof HttpError && error.status === 409) return { refusal: error.message }
    throw error
  }
}

function options(
  store: Store,
  observation: Observation,
  translation: Translation,
): ArrSetupOption[] {
  const facts = observation.facts
  const label = (profile: ArrQualityProfileSummary) => profile.name
  return [
    ...facts.qualityProfiles.map((profile) => {
      const result = attempt(store, observation, { ...translation, qualityProfileId: profile.id })
      return {
        kind: 'qualityProfile' as const,
        value: String(profile.id),
        label: label(profile),
        eligible: 'review' in result,
        reason: 'refusal' in result ? result.refusal! : null,
      }
    }),
    ...facts.rootFolders.map((root) => {
      const result = attempt(store, observation, { ...translation, rootFolderPath: root.path })
      return {
        kind: 'rootFolder' as const,
        value: root.path,
        label: root.path,
        eligible: 'review' in result,
        reason: 'refusal' in result ? result.refusal! : null,
      }
    }),
  ]
}

const pinnedDigest = (
  native: string,
  review: { snapshotSha: string; link: string; aliasRevision: string; targetRevision: string },
) =>
  digest(
    JSON.stringify([
      'lantern-arr-setup-review-v1',
      native,
      review.snapshotSha,
      review.link,
      review.aliasRevision,
      review.targetRevision,
    ]),
  ).slice(0, 32)

export async function reviewSetup(
  store: Store,
  fresh: Fresh,
  input: {
    app: ArrApp
    serverId: number
    choice?: {
      qualityProfileId: number
      rootFolderPath: string
      tags: number[]
      audio: Translation['audio']
    }
  },
) {
  const actor = fresh()
  const original = input.choice?.audio.original
  if (input.app === 'sonarr' && original && 'profileLanguage' in original)
    fail(
      409,
      'Only Radarr quality profiles can carry Radarr’s “Original” language. For Sonarr, original-language audio needs a custom format that requires it.',
    )
  ensureSetupSchema(store)
  const config = seerrReady(store)
  const link =
    linkRow(store, input.app, config.instance, input.serverId) ??
    fail(409, 'Link this Seerr server to a target first.')
  const snapshot = latestSnapshot(store, config.instance)
  if (!linkCurrent(store, link, snapshot)) fail(409, LINK_MOVED)
  const server = serverFrom(snapshot!, input.app, input.serverId)
  refuseUnrepresented(server)
  const target = arrTarget(store, link.target_id)
  const observation = await observe(store, actor, server.app, target.id)
  const problems = consistency(server, target, observation)
  if (problems.length)
    fail(
      409,
      `This Seerr server no longer matches its linked target. ${problems.join(' ')} Link it again.`,
    )
  const proposed = proposal(server, target.id, input.choice)
  const result: { review: NativeReview } | { refusal: string } =
    'refusal' in proposed
      ? { refusal: proposed.refusal }
      : attempt(store, observation, proposed.translation)
  const pinned = {
    snapshotSha: snapshot!.sha,
    link: linkKey(server.app, config.instance, server.serverId),
    aliasRevision: target.aliasRevision,
    targetRevision: target.revision,
  }
  const reviewId = id()
  const now = Date.now()
  store.transaction(() => {
    const current = fresh()
    const latest = linkRow(store, input.app, config.instance, input.serverId)
    if (!latest || !linkCurrent(store, latest, latestSnapshot(store, config.instance)))
      fail(409, LINK_MOVED)
    staleReviews(store, server.app, config.instance, server.serverId)
    store.run(
      `INSERT INTO arr_setup_reviews (id,app,seerr_instance,server_id,target_id,digest,native_digest,snapshot_sha,source_revision,alias_revision,target_revision,translation,refusal,semantics,options,state,actor,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      reviewId,
      server.app,
      config.instance,
      server.serverId,
      target.id,
      'review' in result ? pinnedDigest(result.review.digest, pinned) : null,
      'review' in result ? result.review.digest : null,
      pinned.snapshotSha,
      config.revision,
      pinned.aliasRevision,
      pinned.targetRevision,
      JSON.stringify('review' in result ? result.review.translation : proposed.translation),
      'refusal' in result ? result.refusal : null,
      JSON.stringify('review' in result ? result.review.semantics : []),
      JSON.stringify(options(store, observation, proposed.translation)),
      'review' in result ? 'pending' : 'refused',
      current.id,
      now,
      now,
    )
  })
  return reviewView(store.one('SELECT * FROM arr_setup_reviews WHERE id=?', reviewId)!)
}

function reviewView(row: Row): ArrSetupReviewView {
  return {
    id: row.id,
    app: row.app,
    serverId: row.server_id,
    targetId: row.target_id,
    state: row.state,
    digest: row.state === 'pending' ? row.digest : null,
    translation: JSON.parse(row.translation),
    refusal: row.refusal ?? null,
    semantics: JSON.parse(row.semantics),
    options: JSON.parse(row.options),
    createdAt: row.created_at,
  }
}

const sameRoot = (a: ObservedRoot, b: ObservedRoot) =>
  a.libraryId === b.libraryId &&
  a.device === b.device &&
  a.inode === b.inode &&
  (a.mapping?.revision ?? null) === (b.mapping?.revision ?? null)

export async function setupConfirmation(
  store: Store,
  app: ArrApp,
  pinnedDigestValue: string,
  review: NativeReview,
): Promise<(() => void) | null> {
  if (!setupTablesExist(store)) return null
  const row = store.one(
    "SELECT * FROM arr_setup_reviews WHERE digest=? AND app=? AND state='pending'",
    pinnedDigestValue,
    app,
  )
  if (!row) return null
  if (row.native_digest !== review.digest)
    fail(
      409,
      'The target or this route changed since it was reviewed from Seerr’s setup. Review it again.',
    )
  const configured = seerrConfiguration(store)
  if (configured.state !== 'ready' || configured.config.instance !== row.seerr_instance)
    return fail(409, SOURCE_UNAVAILABLE)
  const sourceRevision = configured.config.revision
  if (sourceRevision !== row.source_revision) fail(409, SOURCE_MOVED)
  let sha: string
  try {
    sha = snapshotSha(await sourceArrSettings(store, configured.config))
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    return fail(
      409,
      'Seerr could not be read to check that its setup is unchanged, so this route was not confirmed. Try again when Seerr is available, or confirm a route you choose yourself.',
    )
  }
  if (sha !== row.snapshot_sha)
    fail(
      409,
      'Seerr’s setup changed since this route was reviewed. Read it again and review the route again.',
    )
  const media: ArrMedia = app === 'sonarr' ? 'series' : 'movies'
  return () => {
    const source = seerrConfiguration(store)
    if (source.state !== 'ready' || source.config.instance !== row.seerr_instance)
      return fail(409, SOURCE_UNAVAILABLE)
    if (source.config.revision !== sourceRevision) fail(409, SOURCE_MOVED)
    const current = store.one('SELECT * FROM arr_setup_reviews WHERE id=?', row.id)
    if (current?.state !== 'pending' || current.digest !== pinnedDigestValue)
      fail(409, 'This review from Seerr’s setup is no longer current. Review it again.')
    const link = linkRow(store, app, row.seerr_instance, row.server_id)
    const snapshot = latestSnapshot(store, row.seerr_instance)
    if (
      !link ||
      link.target_id !== row.target_id ||
      link.snapshot_sha !== row.snapshot_sha ||
      link.alias_revision !== row.alias_revision ||
      link.target_revision !== row.target_revision ||
      !linkCurrent(store, link, snapshot)
    )
      fail(409, LINK_MOVED)
    if (arrPathMaps(store).problems.some((p) => p.id === row.target_id || p.id === ''))
      fail(
        409,
        'Path mappings for this target changed and are now invalid. Review the route again.',
      )
    const remapped = mapRoot(
      store,
      row.target_id,
      { id: review.root.id, path: review.root.path },
      media,
    )
    if (!sameRoot(remapped, review.root))
      fail(
        409,
        'The Lantern library behind this root folder changed since it was reviewed. Review the route again.',
      )
    store.run(
      "UPDATE arr_setup_reviews SET state='confirmed',updated_at=? WHERE id=? AND state='pending'",
      Date.now(),
      row.id,
    )
  }
}

function disclosures(snapshot: ArrSetupSnapshot | null): ArrSetupDisclosure[] {
  const list: ArrSetupDisclosure[] = [
    {
      code: 'request-overrides-unknown',
      text: 'Lantern never uses per-request server, quality profile, folder or tag choices from Seerr to choose a route, server, profile, folder or tags. For requests moved before Lantern kept them they are unknown; later moves show them on each held request as Seerr’s request record stood. Imported requests stay held.',
    },
  ]
  if (!snapshot) return list
  for (const server of snapshot.servers) {
    if (server.is4k)
      list.push({
        code: '4k-not-represented',
        text: `Seerr’s 4K server “${server.name}” is not represented: Lantern has no native 4K route, and 4K requests are never sent to a standard route.`,
      })
    if (server.anime)
      list.push({
        code: 'anime-not-applied',
        text: `Seerr’s anime defaults for “${server.name}” are not applied: anime series are not routed until a reviewed classification exists for each title.`,
      })
    if (server.app === 'sonarr' && server.seriesType && server.seriesType !== 'standard')
      list.push({
        code: 'series-type-not-applied',
        text: `Seerr adds series to “${server.name}” as ${server.seriesType}; Lantern routes only standard series and adds them as standard.`,
      })
    if (server.tagRequests)
      list.push({
        code: 'request-tags-not-created',
        text: `Seerr tags each person’s requests on “${server.name}”; Lantern does not create those tags.`,
      })
    if (server.addressProblem)
      list.push({ code: 'address-not-kept', text: `“${server.name}”: ${server.addressProblem}` })
  }
  if (snapshot.overrideRules === null)
    list.push({
      code: 'override-rules-unread',
      text: 'Seerr did not list its override rules; any it has are not represented.',
    })
  else
    for (const rule of snapshot.overrideRules)
      list.push({
        code: 'override-rule-not-represented',
        text: `Seerr override rule ${rule.id}${rule.conditions.length ? ` (by ${rule.conditions.join(', ')})` : ''} is not represented: Lantern applies only the reviewed route’s defaults.`,
      })
  return list
}

function storedInstance(store: Store) {
  const row = store.one(
    'SELECT seerr_instance FROM arr_setup_snapshots ORDER BY read_at DESC,rowid DESC LIMIT 1',
  )
  return row ? (row.seerr_instance as string) : null
}

function heldRequests(store: Store, instance: string) {
  if (!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='request_import_holds'"))
    return 0
  return Number(
    store.one(
      'SELECT COUNT(*) n FROM request_import_holds WHERE instance_id=? AND allowed_at IS NULL',
      instance,
    )!.n,
  )
}

export function setupStatus(store: Store): ArrSetupStatus {
  const configured = seerrConfiguration(store)
  const configuration: ArrSetupStatus['configuration'] =
    configured.state === 'ready'
      ? { state: 'ready' }
      : configured.state === 'invalid'
        ? { state: 'invalid', problem: configured.problem }
        : { state: 'off' }
  const targets = arrConfiguration(store).targets.map((t) => ({
    id: t.id,
    app: t.app,
    seerrAddresses: t.seerrAddresses,
  }))
  const exists = setupTablesExist(store)
  const instance =
    configured.state === 'ready'
      ? configured.config.instance
      : exists
        ? storedInstance(store)
        : null
  if (!instance)
    return {
      configuration,
      source: null,
      snapshot: null,
      targets,
      links: [],
      reviews: [],
      disclosures: disclosures(null),
      heldRequests: 0,
    }
  const snapshot = exists ? latestSnapshot(store, instance) : null
  const links: ArrSetupLink[] = exists
    ? store
        .all(
          'SELECT * FROM arr_setup_links WHERE seerr_instance=? ORDER BY app,server_id',
          instance,
        )
        .map((l) => ({
          app: l.app,
          serverId: l.server_id,
          targetId: l.target_id,
          snapshotSha: l.snapshot_sha,
          aliasRevision: l.alias_revision,
          targetRevision: l.target_revision,
          fingerprint: l.fingerprint,
          linkedBy: l.actor,
          linkedAt: l.linked_at,
          current: linkCurrent(store, l, snapshot),
        }))
    : []
  const reviews = exists
    ? store
        .all(
          'SELECT * FROM arr_setup_reviews WHERE seerr_instance=? ORDER BY created_at DESC,rowid DESC LIMIT ?',
          instance,
          REVIEWS_SHOWN,
        )
        .map(reviewView)
    : []
  return {
    configuration,
    source: { instance, state: configured.state === 'ready' ? 'connected' : 'stored' },
    snapshot,
    targets,
    links,
    reviews,
    disclosures: disclosures(snapshot),
    heldRequests: heldRequests(store, instance),
  }
}
