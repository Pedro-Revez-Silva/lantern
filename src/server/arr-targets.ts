import { realpathSync, statSync } from 'node:fs'
import {
  RADARR_ORIGINAL_LANGUAGE_ID,
  type ArrOriginalAudio,
  type ArrQualityProfileSummary,
  type ArrRouteView,
  type ArrStatus,
  type ArrTargetView,
  type ArrTranslationInput,
  type ArrTranslationReview,
} from '../lib/arr.ts'
import type { Profile } from '../lib/types.ts'
import { arrConfiguration, arrTarget, type ArrTargetConfig } from './arr-config.ts'
import { radarr, type RadarrFormat, type RadarrProfile } from './arr-client.ts'
import { seriesStatus } from './arr-series-view.ts'
import { ensureArrSchema, routeRow, submissionView } from './arr-store.ts'
import { resolveLibraries } from './library-sources.ts'
import {
  arrPathMaps,
  currentMapping,
  libraryIdentity,
  remoteKey,
  usableLibrary,
  type ArrMedia,
  type MappedRoot,
} from './arr-paths.ts'
import { digest, fail, id, type Row, type Store } from './store.ts'

export type ObservedRoot = {
  id: number
  path: string
  libraryId: string | null
  device: string | null
  inode: string | null
  mapping?: MappedRoot
}

export type TargetFacts = {
  appName: string
  version: string
  qualityProfiles: ArrQualityProfileSummary[]
  rootFolders: ObservedRoot[]
  tags: { id: number; label: string }[]
  customFormats: { id: number; name: string; requiresOriginalLanguage: boolean }[]
}

export type ProfileLanguage = { id: number; languageId: number | null }

export type Observation = {
  target: ArrTargetConfig
  facts: TargetFacts
  fingerprint: string
  profileLanguages?: ProfileLanguage[]
}

function allowedHeights(profile: RadarrProfile) {
  const heights = new Set<number>()
  const visit = (item: Row, inherited: boolean) => {
    const allowed = inherited || item.allowed === true
    const children = Array.isArray(item.items) ? item.items : []
    if (children.length) for (const child of children) visit(child, allowed)
    else if (allowed) heights.add(Number(item.quality?.resolution) || 0)
  }
  for (const item of profile.items) visit(item as Row, false)
  return [...heights].sort((a, b) => a - b)
}

export function summary(profile: RadarrProfile): ArrQualityProfileSummary {
  return {
    id: profile.id,
    name: profile.name,
    upgradeAllowed: profile.upgradeAllowed,
    allowedHeights: allowedHeights(profile),
    minFormatScore: profile.minFormatScore ?? 0,
    formats: (profile.formatItems ?? [])
      .map((f) => ({ id: f.format, score: f.score }))
      .sort((a, b) => a.id - b.id),
  }
}

function supported(version: string) {
  const [major, minor] = version.split('.').map(Number)
  return (major === 6 && minor >= 4) || major === 7
}

export function mapRoot(
  store: Store,
  targetId: string,
  root: { id: number; path: string },
  media: ArrMedia = 'movies',
): ObservedRoot {
  const unmapped = { ...root, libraryId: null, device: null, inode: null }
  const explicit = currentMapping(store, targetId, remoteKey(root.path))
  if (explicit.problem) return unmapped
  if (explicit.map) {
    const library = usableLibrary(store, explicit.map.libraryId, media)
    const identity = library && libraryIdentity(library)
    return library && identity
      ? {
          ...root,
          libraryId: library.id,
          ...identity,
          mapping: {
            arrRoot: explicit.map.arrRoot,
            libraryId: explicit.map.libraryId,
            revision: explicit.map.revision,
          },
        }
      : unmapped
  }
  let info: { dev: bigint; ino: bigint }
  try {
    info = statSync(realpathSync(root.path), { bigint: true })
  } catch {
    return unmapped
  }
  const library = resolveLibraries(store).libraries.find((l) => {
    if (l.legacy || l.problem || !l.online || !l.physical) return false
    if (l.kind !== media && l.kind !== 'mixed') return false
    try {
      const own = statSync(l.physical, { bigint: true })
      return own.dev === info.dev && own.ino === info.ino
    } catch {
      return false
    }
  })
  return library
    ? { ...root, libraryId: library.id, device: String(info.dev), inode: String(info.ino) }
    : unmapped
}

export async function observeTarget(
  store: Store,
  actor: Profile,
  targetId: string,
): Promise<Observation> {
  ensureArrSchema(store)
  const target = arrTarget(store, targetId)
  if (target.app !== 'radarr') fail(409, 'Films are routed only to a Radarr target.')
  const status = await radarr.status(store, target)
  if (status.appName !== 'Radarr') fail(409, 'This address does not answer as Radarr.')
  if (!supported(status.version))
    fail(409, 'This Radarr version is not supported. Lantern supports Radarr 6.4 to 7.x.')
  const [profiles, roots, tags, formats] = await Promise.all([
    radarr.qualityProfiles(store, target),
    radarr.rootFolders(store, target),
    radarr.tags(store, target),
    radarr.customFormats(store, target),
  ])
  const facts: TargetFacts = {
    appName: status.appName,
    version: status.version.split('.').slice(0, 2).join('.'),
    qualityProfiles: profiles.map(summary).sort((a, b) => a.id - b.id),
    rootFolders: roots.map((r) => mapRoot(store, target.id, r)).sort((a, b) => a.id - b.id),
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
      'lantern-arr-observation-v1',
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
          p.language?.id ?? null,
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
    `INSERT INTO arr_targets (id,app,config_revision,fingerprint,version,facts,verified_by,verified_at) VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET app=excluded.app,config_revision=excluded.config_revision,fingerprint=excluded.fingerprint,
       version=excluded.version,facts=excluded.facts,verified_by=excluded.verified_by,verified_at=excluded.verified_at`,
    target.id,
    target.app,
    target.revision,
    fingerprint,
    facts.version,
    JSON.stringify(facts),
    actor.id,
    Date.now(),
  )
  const profileLanguages = profiles
    .map((p) => ({ id: p.id, languageId: p.language?.id ?? null }))
    .sort((a, b) => a.id - b.id)
  return { target, facts, fingerprint, profileLanguages }
}

export function normalTranslation(input: ArrTranslationInput): ArrTranslationInput {
  return {
    targetId: input.targetId,
    kind: input.kind,
    tier: input.tier,
    qualityProfileId: input.qualityProfileId,
    rootFolderPath: input.rootFolderPath,
    tags: [...new Set(input.tags)].sort((a, b) => a - b),
    minimumAvailability: input.minimumAvailability,
    searchOnAdd: input.searchOnAdd,
    audio: {
      ...(input.audio.original ? { original: normalOriginalAudio(input.audio.original) } : {}),
    },
  }
}

function normalOriginalAudio(original: ArrOriginalAudio): ArrOriginalAudio {
  return 'profileLanguage' in original
    ? { profileLanguage: 'original' }
    : { customFormatId: original.customFormatId }
}

function profileLanguageOf(observation: Observation, profile: ArrQualityProfileSummary) {
  const reported = observation.profileLanguages?.find((p) => p.id === profile.id)
  return reported && typeof reported.languageId === 'number' ? reported.languageId : null
}

export function requiredProfileLanguage(
  observation: Observation,
  profile: ArrQualityProfileSummary,
  meaning: string,
) {
  const languageId = profileLanguageOf(observation, profile)
  if (languageId === null)
    fail(
      409,
      `Radarr did not report a language for quality profile “${profile.name}”, so it cannot guarantee ${meaning}.`,
    )
  if (languageId === -1)
    fail(
      409,
      `Quality profile “${profile.name}” accepts releases in any language, so it cannot guarantee ${meaning}.`,
    )
  if (languageId !== RADARR_ORIGINAL_LANGUAGE_ID)
    fail(
      409,
      `Quality profile “${profile.name}” asks Radarr for one fixed language (Radarr language ${languageId}), not each film’s own original language, so it cannot guarantee ${meaning}.`,
    )
  return `${meaning[0].toUpperCase()}${meaning.slice(1)} is required through quality profile “${profile.name}”, whose language is Radarr’s “Original”: Radarr permanently rejects every release it does not parse as the film’s original language according to its own metadata, and no custom format score can override that rejection. Lantern also checks the imported file’s audio.`
}

function originalAudioSemantics(
  observation: Observation,
  profile: ArrQualityProfileSummary,
  original: ArrOriginalAudio,
) {
  return 'profileLanguage' in original
    ? requiredProfileLanguage(observation, profile, 'original-language audio')
    : requiredFormat(observation.facts, profile, original.customFormatId, 'original-language audio')
}

export function requiresOriginalLanguage(format: RadarrFormat) {
  const languages = format.specifications.filter(
    (s) => s.implementation === 'LanguageSpecification',
  )
  const value = (spec: (typeof languages)[number], name: string) =>
    spec.fields?.find((f) => f.name.toLowerCase() === name.toLowerCase())?.value
  return languages.some(
    (spec) =>
      Number(value(spec, 'value')) === -2 &&
      !spec.negate &&
      value(spec, 'exceptLanguage') !== true &&
      (spec.required || languages.length === 1),
  )
}

export function requiredFormat(
  facts: TargetFacts,
  profile: ArrQualityProfileSummary,
  formatId: number,
  meaning: string,
  app: { name: string; item: string } = { name: 'Radarr', item: 'film' },
) {
  const format =
    facts.customFormats.find((f) => f.id === formatId) ??
    fail(409, `The custom format chosen for ${meaning} does not exist in ${app.name}.`)
  if (!format.requiresOriginalLanguage)
    fail(
      409,
      `Custom format “${format.name}” does not require ${app.name}’s “Original” language (a required, not negated Language condition without “except”), so it cannot guarantee ${meaning}.`,
    )
  const score = profile.formats.find((f) => f.id === formatId)?.score ?? 0
  const others = profile.formats
    .filter((f) => f.id !== formatId && f.score > 0)
    .reduce((sum, f) => sum + f.score, 0)
  if (score <= 0 || others >= profile.minFormatScore || score + others < profile.minFormatScore)
    fail(
      409,
      `Quality profile “${profile.name}” can accept releases without custom format “${format.name}” (its score ${score}, other positive scores ${others}, profile minimum ${profile.minFormatScore}), so it cannot guarantee ${meaning}.`,
    )
  return `${meaning[0].toUpperCase()}${meaning.slice(1)} is required through custom format “${format.name}”: ${app.name} accepts only releases it parses as the ${app.item}’s original language according to its own metadata, and quality profile “${profile.name}” cannot reach its minimum score ${profile.minFormatScore} without that format. Lantern also checks the imported file’s audio.`
}

export function reviewTranslation(
  store: Store,
  observation: Observation,
  raw: ArrTranslationInput,
): ArrTranslationReview & { root: ObservedRoot; profile: ArrQualityProfileSummary } {
  const translation = normalTranslation(raw)
  const { facts, target, fingerprint } = observation
  const profile =
    facts.qualityProfiles.find((p) => p.id === translation.qualityProfileId) ??
    fail(409, 'This quality profile does not exist in Radarr.')
  const root =
    facts.rootFolders.find((r) => r.path === translation.rootFolderPath) ??
    fail(409, 'This root folder does not exist in Radarr.')
  const mappingProblem = arrPathMaps(store).problems.find((p) => p.id === target.id || p.id === '')
  if (mappingProblem)
    fail(409, `Path mappings for this target are invalid: ${mappingProblem.problem}`)
  if (profile.upgradeAllowed)
    fail(
      409,
      `Quality profile “${profile.name}” allows upgrades. Radarr would replace a routed film’s file and delete the earlier one, and Lantern keeps versions and watching positions per file path, so routed films need a quality profile without upgrades. Choose or create one in Radarr; Lantern does not change Radarr.`,
    )
  if (!root.libraryId)
    fail(
      409,
      'This Radarr root folder is not the same folder as a Lantern film library, so Lantern could not verify imported files.',
    )
  if (sharedLibraryRoots(facts, root.libraryId)) {
    const library = resolveLibraries(store).libraries.find((l) => l.id === root.libraryId)!
    fail(
      409,
      `Two Radarr root folders resolve to the same Lantern library “${library.name}”. Map each library from exactly one Radarr root folder before routing films to Radarr.`,
    )
  }
  for (const tag of translation.tags)
    if (!facts.tags.some((t) => t.id === tag)) fail(409, 'A chosen tag does not exist in Radarr.')
  const library = resolveLibraries(store).libraries.find((l) => l.id === root.libraryId)!
  const tagNames = translation.tags.map((t) => facts.tags.find((x) => x.id === t)!.label)
  const semantics = [
    `Radarr adds approved films with quality profile “${profile.name}”, minimum availability “${translation.minimumAvailability}”, into the Radarr root folder that is Lantern’s “${library.name}” library${tagNames.length ? `, tagged ${tagNames.map((n) => `“${n}”`).join(', ')}` : ', with no tags'}.`,
    ...(root.mapping
      ? [
          `Lantern reads Radarr’s root folder “${root.path}” through an explicit path mapping as its own “${library.name}” library folder. Radarr is always sent its own path; Lantern only maps file locations it then checks itself.`,
        ]
      : []),
    translation.searchOnAdd
      ? 'Radarr searches once when Lantern adds a film. Lantern never asks Radarr to search again.'
      : 'Lantern adds films monitored without asking Radarr to search; Radarr’s own schedule decides when to look.',
    `Quality profile “${profile.name}” does not allow upgrades, so Radarr keeps the first file it imports. If a file is still replaced under exactly the same name (for example by a manual action in Radarr), Lantern checks the new bytes again before counting the request as fulfilled, but its library keeps versions per file path, so it treats that replacement as the same version and any saved position stays with it.`,
    'Films Radarr already has are adopted as they are: Lantern does not change their monitoring, quality profile, folder or tags, and does not ask Radarr to search for them.',
    'Withdrawn or declined requests leave Radarr and its files unchanged.',
    'A film becomes available only after Lantern finds the file in its own library folder, reads it and checks the title’s resolution and audio policy.',
    'Films that need Portugal Portuguese audio are not sent to Radarr: its language conditions cannot prove the explicit Portugal Portuguese evidence that policy requires.',
    translation.audio.original
      ? originalAudioSemantics(observation, profile, translation.audio.original)
      : 'Films that need their original-language audio are not sent to Radarr.',
    `Films whose resolution policy quality profile “${profile.name}” cannot guarantee are not sent to Radarr.`,
  ]
  const reviewDigest = digest(
    JSON.stringify([
      'lantern-arr-route-v1',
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
    upgradeAllowed: profile.upgradeAllowed,
    requiresUpgradeAcknowledgement: false as const,
    semantics,
    root,
    profile,
  }
}

function nativeMovieWork(store: Store) {
  const jobs = Number(
    store.one(
      "SELECT COUNT(*) n FROM download_jobs j JOIN titles t ON t.id=j.title_id WHERE t.kind='movie' AND j.state NOT IN ('failed','imported')",
    )!.n,
  )
  const upgrades = store.one(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='acquisition_upgrade_policies'",
  )
    ? Number(
        store.one(
          "SELECT COUNT(*) n FROM acquisition_upgrade_policies p JOIN titles t ON t.id=p.title_id WHERE t.kind='movie' AND p.state='active'",
        )!.n,
      )
    : 0
  return { jobs, upgrades }
}

export function refuseNativeMovieWork(store: Store) {
  const { jobs, upgrades } = nativeMovieWork(store)
  if (jobs)
    fail(
      409,
      `${jobs} film download${jobs === 1 ? ' is' : 's are'} still tracked by Lantern’s own downloader. Let ${jobs === 1 ? 'it' : 'them'} finish or fail before routing films to Radarr.`,
    )
  if (upgrades)
    fail(
      409,
      `${upgrades} film upgrade polic${upgrades === 1 ? 'y is' : 'ies are'} active. Cancel ${upgrades === 1 ? 'it' : 'them'} before routing films to Radarr.`,
    )
}

export function enableRoute(
  store: Store,
  fresh: () => Profile,
  observation: Observation,
  review: ReturnType<typeof reviewTranslation>,
  check: () => void = () => {},
) {
  return store.transaction(() => {
    const actor = fresh()
    check()
    refuseNativeMovieWork(store)
    const now = Date.now()
    store.run(
      `INSERT INTO arr_routes (kind,tier,target_id,config_revision,fingerprint,translation,digest,upgrade_acknowledged,enabled_by,enabled_at)
       VALUES ('movie','standard',?,?,?,?,?,?,?,?)
       ON CONFLICT(kind,tier) DO UPDATE SET target_id=excluded.target_id,config_revision=excluded.config_revision,
         fingerprint=excluded.fingerprint,translation=excluded.translation,digest=excluded.digest,
         upgrade_acknowledged=excluded.upgrade_acknowledged,enabled_by=excluded.enabled_by,enabled_at=excluded.enabled_at`,
      observation.target.id,
      observation.target.revision,
      observation.fingerprint,
      JSON.stringify({ ...review.translation, root: review.root, profile: review.profile }),
      review.digest,
      0,
      actor.id,
      now,
    )
    store.run(
      "INSERT INTO arr_route_events (id,kind,tier,action,target_id,digest,actor_id,at) VALUES (?,'movie','standard','enabled',?,?,?,?)",
      id(),
      observation.target.id,
      review.digest,
      actor.id,
      now,
    )
    return routeView(store, routeRow(store, 'movie')!)
  })
}

export function disableRoute(store: Store, fresh: () => Profile) {
  ensureArrSchema(store)
  return store.transaction(() => {
    const actor = fresh()
    const route = routeRow(store, 'movie')
    if (!route) return { disabled: false }
    store.run("DELETE FROM arr_routes WHERE kind='movie' AND tier='standard'")
    store.run(
      "INSERT INTO arr_route_events (id,kind,tier,action,target_id,digest,actor_id,at) VALUES (?,'movie','standard','disabled',?,?,?,?)",
      id(),
      route.target_id,
      route.digest,
      actor.id,
      Date.now(),
    )
    return { disabled: true }
  })
}

export function sharedLibraryRoots(facts: TargetFacts, libraryId: string | null) {
  return !!libraryId && facts.rootFolders.filter((r) => r.libraryId === libraryId).length > 1
}

function mappingCurrent(store: Store, row: Row) {
  const root = (JSON.parse(row.translation) as { root?: ObservedRoot }).root
  if (!root?.mapping) return true
  return (
    currentMapping(store, row.target_id, root.mapping.arrRoot).map?.revision ===
    root.mapping.revision
  )
}

function routeView(store: Store, row: Row): ArrRouteView {
  const target = store.one('SELECT * FROM arr_targets WHERE id=?', row.target_id)
  return {
    kind: row.kind,
    tier: row.tier,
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

export function arrStatus(store: Store): ArrStatus {
  ensureArrSchema(store)
  const config = arrConfiguration(store)
  const series = seriesStatus(store)
  const targets: ArrTargetView[] = config.targets.map((t) => {
    const row =
      t.app === 'sonarr'
        ? series && store.one('SELECT * FROM arr_series_targets WHERE id=?', t.id)
        : store.one('SELECT * FROM arr_targets WHERE id=?', t.id)
    const facts: TargetFacts | null = row ? JSON.parse(row.facts) : null
    return {
      id: t.id,
      app: t.app,
      configured: true,
      problem: null,
      verified:
        row && facts
          ? {
              state: row.config_revision === t.revision ? 'verified' : 'stale',
              version: row.version,
              verifiedAt: row.verified_at,
              qualityProfiles: facts.qualityProfiles,
              rootFolders: facts.rootFolders.map((r) => ({
                path: r.path,
                mapped: !!r.libraryId,
                libraryId: r.libraryId,
                ...(r.mapping ? { pathMapped: true } : {}),
              })),
              tags: facts.tags,
              customFormats: facts.customFormats,
            }
          : null,
    }
  })
  return {
    targets,
    problems: [...config.problems, ...arrPathMaps(store).problems],
    routes: store
      .all('SELECT * FROM arr_routes ORDER BY kind,tier')
      .map((r) => routeView(store, r)),
    submissions: store
      .all('SELECT * FROM arr_submissions ORDER BY updated_at DESC,rowid DESC LIMIT 100')
      .map(submissionView),
    ...(series ? { series } : {}),
  }
}
