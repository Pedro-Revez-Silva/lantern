import type {
  ArrQualityProfileSummary,
  ArrSeriesRouteView,
  ArrSeriesTranslationInput,
  ArrSeriesTranslationReview,
} from '../lib/arr.ts'
import type { Profile } from '../lib/types.ts'
import { arrConfiguration, arrTarget } from './arr-config.ts'
import { arrPathMaps, currentMapping } from './arr-paths.ts'
import { ensureSeriesSchema, seriesRoute } from './arr-series-store.ts'
import { sonarr } from './arr-sonarr-client.ts'
import {
  mapRoot,
  requiredFormat,
  requiresOriginalLanguage,
  sharedLibraryRoots,
  summary,
  type Observation,
  type ObservedRoot,
  type TargetFacts,
} from './arr-targets.ts'
import { resolveLibraries } from './library-sources.ts'
import { digest, fail, id, type Row, type Store } from './store.ts'

const SONARR = { name: 'Sonarr', item: 'series' }

export async function observeSeriesTarget(
  store: Store,
  actor: Profile,
  targetId: string,
): Promise<Observation> {
  ensureSeriesSchema(store)
  const target = arrTarget(store, targetId)
  if (target.app !== 'sonarr') fail(409, 'Series are routed only to a Sonarr target.')
  const status = await sonarr.status(store, target)
  if (status.appName !== 'Sonarr') fail(409, 'This address does not answer as Sonarr.')
  if (status.version.split('.')[0] !== '4')
    fail(409, 'This Sonarr version is not supported. Lantern supports Sonarr 4.x.')
  const [profiles, roots, tags, formats] = await Promise.all([
    sonarr.qualityProfiles(store, target),
    sonarr.rootFolders(store, target),
    sonarr.tags(store, target),
    sonarr.customFormats(store, target),
  ])
  const facts: TargetFacts = {
    appName: status.appName,
    version: status.version.split('.').slice(0, 2).join('.'),
    qualityProfiles: profiles.map(summary).sort((a, b) => a.id - b.id),
    rootFolders: roots
      .map((r) => mapRoot(store, target.id, r, 'series'))
      .sort((a, b) => a.id - b.id),
    tags: tags.map((t) => ({ id: t.id, label: t.label })).sort((a, b) => a.id - b.id),
    customFormats: formats
      .map((f) => ({
        id: f.id,
        name: f.name,
        requiresOriginalLanguage: requiresOriginalLanguage(f),
      }))
      .sort((a, b) => a.id - b.id),
  }
  const fingerprint = digest(
    JSON.stringify([
      'lantern-arr-series-observation-v1',
      status.appName,
      status.instanceName ?? '',
      status.urlBase ?? '',
      status.version.split('.')[0],
      profiles
        .map((p) => [
          p.id,
          p.name,
          p.upgradeAllowed,
          p.cutoff ?? null,
          p.minFormatScore ?? 0,
          p.cutoffFormatScore ?? 0,
          digest(JSON.stringify(p.items)),
          (p.formatItems ?? []).map((f) => [f.format, f.score]),
        ])
        .sort((a, b) => Number(a[0]) - Number(b[0])),
      facts.rootFolders.map((r) => [r.id, r.path]),
      facts.tags.map((t) => [t.id, t.label]),
      formats
        .map((f) => [f.id, f.name, digest(JSON.stringify(f.specifications))])
        .sort((a, b) => Number(a[0]) - Number(b[0])),
    ]),
  ).slice(0, 32)
  store.run(
    `INSERT INTO arr_series_targets (id,config_revision,fingerprint,version,facts,verified_by,verified_at) VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET config_revision=excluded.config_revision,fingerprint=excluded.fingerprint,
       version=excluded.version,facts=excluded.facts,verified_by=excluded.verified_by,verified_at=excluded.verified_at`,
    target.id,
    target.revision,
    fingerprint,
    facts.version,
    JSON.stringify(facts),
    actor.id,
    Date.now(),
  )
  return { target, facts, fingerprint }
}

export function normalSeriesTranslation(
  input: ArrSeriesTranslationInput,
): ArrSeriesTranslationInput {
  return {
    targetId: input.targetId,
    kind: 'series',
    tier: 'standard',
    qualityProfileId: input.qualityProfileId,
    rootFolderPath: input.rootFolderPath,
    tags: [...new Set(input.tags)].sort((a, b) => a - b),
    seasonFolder: input.seasonFolder,
    searchMissing: input.searchMissing,
    audio: {
      ...(input.audio.original
        ? { original: { customFormatId: input.audio.original.customFormatId } }
        : {}),
    },
  }
}

export type SeriesReview = ArrSeriesTranslationReview & {
  root: ObservedRoot
  profile: ArrQualityProfileSummary
}

export function reviewSeriesTranslation(
  store: Store,
  observation: Observation,
  raw: ArrSeriesTranslationInput,
): SeriesReview {
  const translation = normalSeriesTranslation(raw)
  const { facts, target, fingerprint } = observation
  const profile =
    facts.qualityProfiles.find((p) => p.id === translation.qualityProfileId) ??
    fail(409, 'This quality profile does not exist in Sonarr.')
  const root =
    facts.rootFolders.find((r) => r.path === translation.rootFolderPath) ??
    fail(409, 'This root folder does not exist in Sonarr.')
  const mappingProblem = arrPathMaps(store).problems.find((p) => p.id === target.id || p.id === '')
  if (mappingProblem)
    fail(409, `Path mappings for this target are invalid: ${mappingProblem.problem}`)
  if (profile.upgradeAllowed)
    fail(
      409,
      `Quality profile “${profile.name}” allows upgrades. Sonarr would replace a routed episode’s file and delete the earlier one, and Lantern keeps versions and watching positions per file path, so routed series need a quality profile without upgrades. Choose or create one in Sonarr; Lantern does not change Sonarr.`,
    )
  if (!root.libraryId)
    fail(
      409,
      'This Sonarr root folder is not the same folder as a Lantern series library, so Lantern could not verify imported files.',
    )
  const library = resolveLibraries(store).libraries.find((l) => l.id === root.libraryId)!
  if (sharedLibraryRoots(facts, root.libraryId))
    fail(
      409,
      `Two Sonarr root folders resolve to the same Lantern library “${library.name}”. Map each library from exactly one Sonarr root folder before routing series to Sonarr.`,
    )
  for (const tag of translation.tags)
    if (!facts.tags.some((t) => t.id === tag)) fail(409, 'A chosen tag does not exist in Sonarr.')
  const tagNames = translation.tags.map((t) => facts.tags.find((x) => x.id === t)!.label)
  const semantics = [
    `Sonarr adds approved series as standard series with quality profile “${profile.name}”, into the Sonarr root folder that is Lantern’s “${library.name}” library${translation.seasonFolder ? ', with season folders' : ', without season folders'}${tagNames.length ? `, tagged ${tagNames.map((n) => `“${n}”`).join(', ')}` : ', with no tags'}.`,
    ...(root.mapping
      ? [
          `Lantern reads Sonarr’s root folder “${root.path}” through an explicit path mapping as its own “${library.name}” library folder. Sonarr is always sent its own path; Lantern only maps file locations it then checks itself.`,
        ]
      : []),
    'Lantern sends only requests for specific seasons. A whole-series request, specials (season 0) and anime, daily or differently numbered series are not sent to Sonarr.',
    'A new series is added with every season unmonitored, new seasons unmonitored and no search. Lantern then monitors only the exact episodes of the requested seasons whose TVDB identities match Lantern’s own episodes, and never other seasons, specials or episodes Lantern does not list.',
    translation.searchMissing
      ? 'Lantern asks Sonarr once to search for the exact requested episodes that have aired and have no file or download. Lantern never asks Sonarr to search the whole series or again.'
      : 'Lantern does not ask Sonarr to search; Sonarr’s own schedule finds new releases of monitored episodes.',
    `Quality profile “${profile.name}” does not allow upgrades, so Sonarr keeps the first file it imports for each episode. If a file is still replaced under exactly the same name, Lantern checks the new bytes again before counting the request as fulfilled, but its library keeps versions per file path, so any saved position stays with it.`,
    'Series Sonarr already has are adopted as they are: Lantern does not change their quality profile, folder, tags, series monitoring or other seasons, and adopts their existing files and downloads without searching.',
    'Withdrawn or declined requests leave Sonarr and its files unchanged.',
    'A requested season becomes available only after Lantern finds every one of its episodes in its own library folder, reads each file and checks the series’ resolution and audio policy.',
    'Series that need Portugal Portuguese audio are not sent to Sonarr: its language conditions cannot prove the explicit Portugal Portuguese evidence that policy requires.',
    translation.audio.original
      ? requiredFormat(
          facts,
          profile,
          translation.audio.original.customFormatId,
          'original-language audio',
          SONARR,
        )
      : 'Series that need their original-language audio are not sent to Sonarr.',
    `Series whose resolution policy quality profile “${profile.name}” cannot guarantee are not sent to Sonarr.`,
  ]
  const reviewDigest = digest(
    JSON.stringify([
      'lantern-arr-series-route-v1',
      target.revision,
      fingerprint,
      translation,
      root.mapping
        ? [root.libraryId, root.device, root.inode, root.mapping.revision]
        : [root.libraryId, root.device, root.inode],
      profile,
    ]),
  ).slice(0, 32)
  return {
    digest: reviewDigest,
    translation,
    qualityProfileName: profile.name,
    semantics,
    root,
    profile,
  }
}

export function nativeSeriesWork(store: Store) {
  const jobs = Number(
    store.one(
      "SELECT COUNT(*) n FROM download_jobs j JOIN titles t ON t.id=j.title_id WHERE t.kind='series' AND j.state NOT IN ('failed','imported')",
    )!.n,
  )
  const upgrades = store.one(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='acquisition_upgrade_policies'",
  )
    ? Number(
        store.one(
          "SELECT COUNT(*) n FROM acquisition_upgrade_policies p JOIN titles t ON t.id=p.title_id WHERE t.kind='series' AND p.state='active'",
        )!.n,
      )
    : 0
  if (jobs)
    fail(
      409,
      `${jobs} series download${jobs === 1 ? ' is' : 's are'} still tracked by Lantern’s own downloader. Let ${jobs === 1 ? 'it' : 'them'} finish or fail before routing series to Sonarr.`,
    )
  if (upgrades)
    fail(
      409,
      `${upgrades} series upgrade polic${upgrades === 1 ? 'y is' : 'ies are'} active. Cancel ${upgrades === 1 ? 'it' : 'them'} before routing series to Sonarr.`,
    )
}

export function enableSeriesRoute(
  store: Store,
  fresh: () => Profile,
  observation: Observation,
  review: SeriesReview,
  check: () => void = () => {},
) {
  return store.transaction(() => {
    const actor = fresh()
    check()
    nativeSeriesWork(store)
    const now = Date.now()
    store.run(
      `INSERT INTO arr_series_routes (kind,tier,target_id,config_revision,fingerprint,translation,digest,enabled_by,enabled_at)
       VALUES ('series','standard',?,?,?,?,?,?,?)
       ON CONFLICT(kind,tier) DO UPDATE SET target_id=excluded.target_id,config_revision=excluded.config_revision,
         fingerprint=excluded.fingerprint,translation=excluded.translation,digest=excluded.digest,
         enabled_by=excluded.enabled_by,enabled_at=excluded.enabled_at`,
      observation.target.id,
      observation.target.revision,
      observation.fingerprint,
      JSON.stringify({ ...review.translation, root: review.root, profile: review.profile }),
      review.digest,
      actor.id,
      now,
    )
    store.run(
      "INSERT INTO arr_series_route_events (id,action,target_id,digest,actor_id,at) VALUES (?,'enabled',?,?,?,?)",
      id(),
      observation.target.id,
      review.digest,
      actor.id,
      now,
    )
    return seriesRouteView(store, seriesRoute(store)!)
  })
}

export function disableSeriesRoute(store: Store, fresh: () => Profile) {
  ensureSeriesSchema(store)
  return store.transaction(() => {
    const actor = fresh()
    const route = seriesRoute(store)
    if (!route) return { disabled: false }
    store.run("DELETE FROM arr_series_routes WHERE kind='series' AND tier='standard'")
    store.run(
      "INSERT INTO arr_series_route_events (id,action,target_id,digest,actor_id,at) VALUES (?,'disabled',?,?,?,?)",
      id(),
      route.target_id,
      route.digest,
      actor.id,
      Date.now(),
    )
    return { disabled: true }
  })
}

function mappingCurrent(store: Store, row: Row) {
  const root = (JSON.parse(row.translation) as { root?: ObservedRoot }).root
  if (!root?.mapping) return true
  return (
    currentMapping(store, row.target_id, root.mapping.arrRoot).map?.revision ===
    root.mapping.revision
  )
}

export function seriesRouteView(store: Store, row: Row): ArrSeriesRouteView {
  const target = store.one('SELECT * FROM arr_series_targets WHERE id=?', row.target_id)
  return {
    kind: 'series',
    tier: 'standard',
    targetId: row.target_id,
    translationDigest: row.digest,
    enabledAt: row.enabled_at,
    stale:
      !target ||
      target.fingerprint !== row.fingerprint ||
      target.config_revision !== row.config_revision ||
      !arrConfiguration(store).targets.some(
        (t) => t.id === row.target_id && t.revision === row.config_revision,
      ) ||
      !mappingCurrent(store, row),
  }
}
