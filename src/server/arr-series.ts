import { realpathSync, statSync } from 'node:fs'
import type { ArrSeriesSubmissionState, ArrSeriesTranslationInput } from '../lib/arr.ts'
import type { Profile } from '../lib/types.ts'
import { acquisitionPolicy } from './acquisition-policy.ts'
import { approvedScope, requireAcquisitionAdmin } from './acquisition.ts'
import { arrConfiguration, arrKey, arrTarget } from './arr-config.ts'
import {
  inside,
  localCandidate,
  located,
  proveLocalTarget,
  rootStillReviewed,
  type BridgeResult,
} from './arr-local.ts'
import { sameMapping, usableLibrary } from './arr-paths.ts'
import { providerId, seriesTvdb } from './arr-series-identity.ts'
import {
  ensureSeriesSchema,
  episodeProofCurrent,
  openSeriesSubmission,
  recordedScopeCurrent,
  seriesEvent,
  seriesPolicySignature,
  seriesRoute,
} from './arr-series-store.ts'
import { observeSeriesTarget } from './arr-series-targets.ts'
import { seriesSubmissionView } from './arr-series-view.ts'
import {
  sonarr,
  type SonarrEpisode,
  type SonarrEpisodeFile,
  type SonarrSeries,
  type WriteOutcome,
} from './arr-sonarr-client.ts'
import { activeNativeWork, fourKIntent, metadataLanguage, tmdbOf } from './arr-store.ts'
import { sharedLibraryRoots, type Observation, type ObservedRoot } from './arr-targets.ts'
import type { JobOutcome } from './automatic-acquisition.ts'
import { checkpoint } from './execution.ts'
import { attachedSeries } from './metadata-attachment.ts'
import { provider } from './metadata.ts'
import { digest, fail, HttpError, id, type Row, type Store } from './store.ts'

type Translation = ArrSeriesTranslationInput & {
  root: ObservedRoot
  profile: { id: number; name: string; upgradeAllowed: boolean; allowedHeights: number[] }
}

type Phase = 'add' | 'monitor' | 'search' | 'none'

const CLAIM_MS = 60000
const UNKNOWN_POLL_MS = 600000
const MAX_EPISODES = 300

const review = (message: string): JobOutcome => ({ state: 'review', message })
const waiting = (message: string, delay: number): JobOutcome => ({
  state: 'waiting',
  message,
  delay,
})

export const code = (season: number, number: number) =>
  `S${String(season).padStart(2, '0')}E${String(number).padStart(2, '0')}`

const DRIFT =
  'Sonarr’s settings or folders changed since the route was reviewed. Nothing was sent; review the Sonarr route again.'

const LATER_DRIFT =
  'Sonarr’s settings or folders changed after this series was routed to Sonarr, so Lantern sent nothing more. Review the Sonarr route, then release the series so the current request is routed again.'

function setState(
  store: Store,
  submissionId: string,
  state: ArrSeriesSubmissionState,
  message: string,
  extra: {
    phase?: Phase
    arrId?: number
    progress?: number | null
    pending?: number[]
    commandId?: number
    snapshot?: Row
  } = {},
  guard = '',
  ...guardValues: (string | number)[]
) {
  const before = store.one(
    'SELECT state,message,phase FROM arr_series_submissions WHERE id=?',
    submissionId,
  )
  const result = store.run(
    `UPDATE arr_series_submissions SET state=?,message=?,phase=COALESCE(?,phase),arr_series_id=COALESCE(?,arr_series_id),
       progress=?,pending_ids=COALESCE(?,pending_ids),command_id=COALESCE(?,command_id),snapshot=COALESCE(?,snapshot),updated_at=?
     WHERE id=? AND resolved_at IS NULL ${guard}`,
    state,
    message,
    extra.phase ?? null,
    extra.arrId ?? null,
    extra.progress ?? null,
    extra.pending ? JSON.stringify(extra.pending) : null,
    extra.commandId ?? null,
    extra.snapshot ? JSON.stringify(extra.snapshot) : null,
    Date.now(),
    submissionId,
    ...guardValues,
  )
  const changed = Number(result.changes) === 1
  if (
    changed &&
    (before?.state !== state ||
      before?.message !== message ||
      (extra.phase && before?.phase !== extra.phase))
  )
    seriesEvent(store, submissionId, state, message, {
      ...(extra.phase ? { phase: extra.phase } : {}),
      ...(extra.arrId ? { arrId: extra.arrId } : {}),
      ...(extra.pending ? { episodeIds: extra.pending } : {}),
      ...(extra.commandId ? { commandId: extra.commandId } : {}),
    })
  return changed
}

export function requestedSeasons(store: Store, titleId: string) {
  const scope = approvedScope(store, titleId)
  if (!scope.approved) return { problem: 'No active approved request remains.' }
  if (scope.seasons == null)
    return {
      problem:
        'This request is for the whole series. Lantern sends Sonarr only requests for specific seasons, so nothing was sent.',
    }
  if (!scope.seasons.length)
    return { problem: 'This request names no season. Nothing was sent to Sonarr.' }
  if (scope.seasons.some((s) => s <= 0))
    return {
      problem:
        'This request includes specials (season 0). Sonarr numbers specials differently, so they are not sent to Sonarr; nothing was sent.',
    }
  return { seasons: scope.seasons }
}

function nativeEpisodes(store: Store, titleId: string, seasons: number[]) {
  const summaries = store.all(
    `SELECT number,episode_count,loaded FROM title_seasons WHERE title_id=? AND number IN (${seasons.map(() => '?').join(',')})`,
    titleId,
    ...seasons,
  )
  for (const season of seasons) {
    const summary = summaries.find((s) => s.number === season)
    if (!summary)
      return {
        problem: `Lantern has no season ${season} for this series. Nothing was sent to Sonarr.`,
      }
    if (!summary.loaded) return { waiting: `Lantern is still loading season ${season}’s episodes.` }
  }
  const episodes = store.all(
    `SELECT id,season,number FROM episodes WHERE title_id=? AND season IN (${seasons.map(() => '?').join(',')}) ORDER BY season,number`,
    titleId,
    ...seasons,
  )
  for (const season of seasons) {
    const count = episodes.filter((e) => e.season === season).length
    const expected = Number(summaries.find((s) => s.number === season)!.episode_count)
    if (!count || count !== expected)
      return {
        problem: `Lantern lists ${count} of ${expected} episodes for season ${season}. Lantern sends Sonarr only seasons whose episodes it knows exactly; nothing was sent.`,
      }
  }
  if (episodes.length > MAX_EPISODES)
    return {
      problem: `The requested seasons have more than ${MAX_EPISODES} episodes. Request fewer seasons at a time; nothing was sent to Sonarr.`,
    }
  if (episodes.some((e) => e.number <= 0))
    return {
      problem: 'A requested season has an episode numbered 0. Nothing was sent to Sonarr.',
    }
  return { episodes: episodes as { id: string; season: number; number: number }[] }
}

function seriesRefusal(store: Store, title: Row, translation: Translation): string | null {
  if (title.kind !== 'series') return 'Only series are routed to Sonarr.'
  if (translation.profile.upgradeAllowed)
    return `Quality profile “${translation.profile.name}” allows upgrades, which routed series cannot use. Nothing was sent.`
  if (attachedSeries(store, title.id))
    return 'This series uses a reviewed provider attachment for its episodes. Sonarr cannot be asked for those episodes exactly, so nothing was sent.'
  if (fourKIntent(store, title.id))
    return 'This series was asked for in 4K and no Sonarr 4K route is configured. Nothing was sent.'
  if (!tmdbOf(title))
    return 'This series has no TMDB identity, so its episodes cannot be matched exactly. Nothing was sent to Sonarr.'
  const tvdb = seriesTvdb(title)
  if ('problem' in tvdb) return tvdb.problem
  const policy = acquisitionPolicy(store, title)
  if (policy.audio === 'blocked') return `${policy.reasons.join(' ')} Nothing was sent to Sonarr.`
  if (policy.audio === 'pt-PT')
    return 'This series needs Portugal Portuguese audio and the Sonarr route cannot guarantee it. Nothing was sent.'
  if (policy.audio === 'original' && !translation.audio.original)
    return 'This series needs its original-language audio and the Sonarr route cannot guarantee it. Nothing was sent.'
  if (policy.audio === 'original' && metadataLanguage(store, title.id) !== policy.originalLanguage)
    return 'This series’ required original language is not the one in its provider metadata, which is what Sonarr’s “Original” language uses, so Sonarr cannot guarantee it. Nothing was sent.'
  const heights = translation.profile.allowedHeights
  if (policy.minHeight > 0 && heights.some((h) => h < policy.minHeight))
    return `Quality profile “${translation.profile.name}” allows releases below the ${policy.minHeight}p this series requires. Nothing was sent.`
  if (policy.maxHeight != null && heights.some((h) => h === 0 || h > policy.maxHeight!))
    return `Quality profile “${translation.profile.name}” allows releases above the ${policy.maxHeight}p cap for this series. Nothing was sent.`
  return activeNativeWork(store, title.id, 'sonarr')
}

async function episodeIdentities(
  store: Store,
  titleId: string,
  episodes: { id: string; season: number; number: number }[],
) {
  const metadata = store.one(
    "SELECT provider_id FROM title_metadata WHERE title_id=? AND kind='series'",
    titleId,
  )
  if (!metadata)
    return { problem: 'This series has no provider metadata. Nothing was sent to Sonarr.' }
  const identities: { id: string; season: number; number: number; tvdb: number }[] = []
  for (const episode of episodes) {
    let data: Row
    try {
      data = await provider(
        store,
        `tv/${metadata.provider_id}/season/${episode.season}/episode/${episode.number}/external_ids`,
      )
    } catch (error) {
      if (!(error instanceof HttpError)) throw error
      if (error.status === 404)
        return {
          problem: `The metadata provider no longer lists ${code(episode.season, episode.number)}. Nothing was sent to Sonarr.`,
        }
      return {
        waiting: `Lantern could not read the TVDB identity of ${code(episode.season, episode.number)} from the metadata provider (${error.message}) Nothing was sent to Sonarr.`,
      }
    }
    checkpoint(store)
    const tvdb = providerId(data?.tvdb_id)
    if (tvdb == null)
      return {
        problem: `The metadata provider has no valid TVDB identity for ${code(episode.season, episode.number)}, so Sonarr cannot be asked for it exactly. Nothing was sent.`,
      }
    identities.push({ ...episode, tvdb })
  }
  const seen = new Map<number, (typeof identities)[number]>()
  for (const identity of identities) {
    const other = seen.get(identity.tvdb)
    if (other)
      return {
        problem: `The metadata provider gives ${code(other.season, other.number)} and ${code(identity.season, identity.number)} the same TVDB identity, so they cannot be told apart in Sonarr. Nothing was sent.`,
      }
    seen.set(identity.tvdb, identity)
  }
  return { identities }
}

function intentOf(
  store: Store,
  title: Row,
  seasons: number[],
  episodes: { id: string; season: number; number: number; tvdb: number }[],
  translationDigest: string,
) {
  const fresh = store.one('SELECT * FROM titles WHERE id=?', title.id) ?? title
  return digest(
    JSON.stringify([
      'lantern-arr-series-intent-v1',
      seasons,
      episodes.map((e) => [e.id, e.season, e.number, e.tvdb]),
      acquisitionPolicy(store, fresh).signature,
      translationDigest,
    ]),
  )
}

function recordedEpisodes(store: Store, submissionId: string): (Row & { tvdb: number })[] {
  return store
    .all(
      'SELECT * FROM arr_series_episodes WHERE submission_id=? ORDER BY season,number',
      submissionId,
    )
    .map((r) => ({ ...r, tvdb: Number(r.tvdb_episode_id) }))
}

function currentIntent(store: Store, title: Row, submission: Row) {
  const seasons = requestedSeasons(store, title.id)
  if ('problem' in seasons) return null
  if (JSON.stringify(seasons.seasons) !== submission.scope) return null
  const native = nativeEpisodes(store, title.id, seasons.seasons)
  if (!('episodes' in native)) return null
  const recorded = recordedEpisodes(store, submission.id)
  if (
    JSON.stringify(native.episodes!.map((e) => [e.id, e.season, e.number])) !==
    JSON.stringify(recorded.map((e) => [e.episode_id, e.season, e.number]))
  )
    return null
  return intentOf(
    store,
    title,
    seasons.seasons,
    recorded.map((r) => ({ id: r.episode_id, season: r.season, number: r.number, tvdb: r.tvdb })),
    submission.translation_digest,
  )
}

function admission(store: Store, actor: Profile, titleId: string, submission?: Row) {
  checkpoint(store)
  requireAcquisitionAdmin(store, actor)
  if (!approvedScope(store, titleId).approved) fail(409, 'No active approved request remains.')
  const route = seriesRoute(store)
  if (submission && route?.digest !== submission.translation_digest)
    return 'The Sonarr route was turned off or changed before Lantern sent this. Nothing was sent.'
  return activeNativeWork(store, titleId, 'sonarr')
}

async function observe(store: Store, actor: Profile, expected: Row) {
  const configured = arrConfiguration(store).targets.find((t) => t.id === expected.target_id)
  if (configured?.revision !== expected.config_revision) return { problem: DRIFT }
  let observation: Observation
  try {
    observation = await observeSeriesTarget(store, actor, expected.target_id)
  } catch (error) {
    if (error instanceof HttpError && error.status === 409) return { problem: error.message }
    throw error
  }
  const root = (JSON.parse(expected.translation) as Translation).root
  const current = observation.facts.rootFolders.find((r) => r.path === root.path)
  if (
    observation.target.revision !== expected.config_revision ||
    observation.fingerprint !== expected.fingerprint ||
    current?.device !== root.device ||
    current?.inode !== root.inode ||
    current?.libraryId !== root.libraryId ||
    !sameMapping(current?.mapping, root.mapping)
  )
    return { problem: DRIFT }
  if (sharedLibraryRoots(observation.facts, root.libraryId))
    return {
      problem:
        'Two Sonarr root folders now resolve to the same Lantern library. Nothing was sent; review the Sonarr route again.',
    }
  return { observation }
}

async function reviewedTarget(store: Store, actor: Profile, submission: Row, phase: Phase) {
  const seen = await observe(store, actor, submission)
  checkpoint(store)
  if ('observation' in seen) return { target: seen.observation!.target }
  const problem = seen.problem === DRIFT ? LATER_DRIFT : seen.problem!
  store.transaction(() =>
    setState(store, submission.id, 'failed', problem, {}, "AND state='planned' AND phase=?", phase),
  )
  return { problem }
}

function adoption(series: SonarrSeries, translation: Translation, title: Row) {
  const differences: string[] = []
  if (series.tmdbId && series.tmdbId !== tmdbOf(title))
    differences.push('it has a different TMDB identity')
  if (series.seriesType !== 'standard') differences.push(`it is a ${series.seriesType} series`)
  if (!series.monitored) differences.push('Sonarr is not monitoring it')
  if (series.qualityProfileId !== translation.qualityProfileId)
    differences.push('it uses a different quality profile')
  if (!(series.path ?? '').startsWith(translation.rootFolderPath.replace(/\/?$/, '/')))
    differences.push('it is in a different root folder')
  return differences.length
    ? `Sonarr already has this series, but ${differences.join(', ')}. Lantern did not change it; review it in Sonarr.`
    : null
}

function claimSend(
  store: Store,
  actor: Profile,
  title: Row,
  submission: Row,
  phase: Phase,
  message: string,
  extra: { pending?: number[]; snapshot?: Row } = {},
) {
  const owner = id()
  const translation: Translation = JSON.parse(submission.translation)
  const claimed = store.transaction(() => {
    const row = store.one(
      'SELECT * FROM arr_series_submissions WHERE id=? AND resolved_at IS NULL',
      submission.id,
    )
    if (row?.state !== 'planned' || row.phase !== phase || row.fenced)
      return { claimed: false as const }
    const current = store.one('SELECT * FROM titles WHERE id=?', title.id)!
    const blocked =
      admission(store, actor, title.id, row) ??
      seriesRefusal(store, current, translation) ??
      (currentIntent(store, current, row) !== row.intent
        ? 'The request, its episodes or this series’ acquisition policy changed while Lantern was checking Sonarr. Nothing was sent.'
        : null) ??
      (rootStillReviewed(store, row, translation.root, 'series') ? null : DRIFT) ??
      (phase === 'add' && store.one('SELECT 1 FROM files WHERE title_id=? AND present=1', title.id)
        ? 'Lantern now has present files for this series and Sonarr does not have it. Adding it would put those files under Sonarr’s file management, so nothing was sent.'
        : null)
    if (blocked) {
      setState(store, row.id, 'failed', blocked, {}, "AND state='planned' AND phase=?", phase)
      return { claimed: false as const, blocked }
    }
    const now = Date.now()
    const result = store.run(
      `UPDATE arr_series_submissions SET state='sending',claim_owner=?,claim_until=?,sent_at=?,message=?,
         pending_ids=COALESCE(?,pending_ids),snapshot=COALESCE(?,snapshot),updated_at=?
       WHERE id=? AND state='planned' AND phase=? AND fenced=0`,
      owner,
      now + CLAIM_MS,
      now,
      message,
      extra.pending ? JSON.stringify(extra.pending) : null,
      extra.snapshot ? JSON.stringify(extra.snapshot) : null,
      now,
      row.id,
      phase,
    )
    if (Number(result.changes) !== 1) return { claimed: false as const }
    seriesEvent(store, row.id, 'sending', message, {
      phase,
      ...(extra.pending ? { episodeIds: extra.pending } : {}),
    })
    return { claimed: true as const }
  })
  return { ...claimed, owner }
}

function settle(
  store: Store,
  submissionId: string,
  owner: string,
  outcome: WriteOutcome<unknown>,
  phase: Phase,
  words: { created: [ArrSeriesSubmissionState, string]; lost: string; refused: string },
  extra: { arrId?: number; commandId?: number; phase?: Phase } = {},
) {
  const mine = "AND state='sending' AND claim_owner=?"
  store.transaction(() => {
    if (outcome.kind === 'created')
      setState(store, submissionId, words.created[0], words.created[1], extra, mine, owner)
    else if (outcome.kind === 'rejected' || outcome.kind === 'not-sent')
      setState(
        store,
        submissionId,
        'failed',
        outcome.kind === 'rejected'
          ? words.refused
          : 'Sonarr could not be reached, so nothing was sent. Retry this job when Sonarr is available.',
        { phase },
        mine,
        owner,
      )
    else if (outcome.kind === 'exists')
      setState(
        store,
        submissionId,
        'unknown',
        'Sonarr already had this series when Lantern tried to add it. Lantern will adopt it after reading it back.',
        { phase },
        mine,
        owner,
      )
    else setState(store, submissionId, 'unknown', words.lost, { phase }, mine, owner)
    store.run(
      'UPDATE arr_series_submissions SET claim_owner=NULL,claim_until=0 WHERE id=? AND claim_owner=?',
      submissionId,
      owner,
    )
  })
}

async function startSeries(store: Store, actor: Profile, title: Row): Promise<JobOutcome> {
  const route = seriesRoute(store)
  if (!route) return review('Series are no longer routed to Sonarr. Nothing was sent.')
  const translation: Translation = JSON.parse(route.translation)
  const refused = seriesRefusal(store, title, translation)
  if (refused) return review(refused)
  const scope = requestedSeasons(store, title.id)
  if ('problem' in scope) return review(scope.problem!)
  const native = nativeEpisodes(store, title.id, scope.seasons)
  if ('waiting' in native) return waiting(native.waiting!, 15000)
  if ('problem' in native) return review(native.problem!)
  const identities = await episodeIdentities(store, title.id, native.episodes!)
  if ('waiting' in identities) return waiting(identities.waiting!, 60000)
  if ('problem' in identities) return review(identities.problem!)
  const seen = await observe(store, actor, route)
  if ('problem' in seen) return review(seen.problem!)
  const target = seen.observation.target
  const tvdbId = (seriesTvdb(title) as { tvdb: number }).tvdb
  const found = await sonarr.seriesByTvdb(store, target, tvdbId)
  checkpoint(store)
  if (found.length > 1 || found.some((s) => s.tvdbId !== tvdbId))
    return review(
      'Sonarr answered with more than one series for this TVDB identity. Nothing was sent.',
    )
  const existing = found[0]
  const mismatch = existing ? adoption(existing, translation, title) : null
  if (!existing && store.one('SELECT 1 FROM files WHERE title_id=? AND present=1', title.id))
    return review(
      'Lantern has present files for this series and Sonarr does not have it. Adding it would put those files under Sonarr’s file management, so nothing was sent.',
    )
  const intent = intentOf(store, title, scope.seasons, identities.identities!, route.digest)
  const submissionId = id()
  try {
    store.transaction(() => {
      const blocked = admission(store, actor, title.id)
      if (blocked) fail(409, blocked)
      if (seriesRoute(store)?.digest !== route.digest)
        fail(409, 'The Sonarr route changed. Nothing was sent.')
      const state: ArrSeriesSubmissionState = existing
        ? mismatch
          ? 'mismatch'
          : 'mapping'
        : 'planned'
      const message = existing
        ? (mismatch ??
          'Sonarr already has this series. Lantern adopted it without changing it and is matching its episodes.')
        : 'Lantern recorded the requested seasons for Sonarr and is about to add the series.'
      const now = Date.now()
      store.run(
        `INSERT INTO arr_series_submissions (id,title_id,tier,target_id,config_revision,fingerprint,translation_digest,translation,tvdb_id,arr_series_id,scope,intent,phase,state,message,created_by,created_at,updated_at)
         VALUES (?,?,'standard',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        submissionId,
        title.id,
        route.target_id,
        route.config_revision,
        route.fingerprint,
        route.digest,
        route.translation,
        tvdbId,
        existing?.id ?? null,
        JSON.stringify(scope.seasons),
        intent,
        existing ? 'none' : 'add',
        state,
        message,
        actor.id,
        now,
        now,
      )
      for (const episode of identities.identities!)
        store.run(
          'INSERT INTO arr_series_episodes (submission_id,episode_id,season,number,tvdb_episode_id) VALUES (?,?,?,?,?)',
          submissionId,
          episode.id,
          episode.season,
          episode.number,
          episode.tvdb,
        )
      seriesEvent(store, submissionId, existing ? 'adopted-existing' : 'planned', message, {
        arrId: existing?.id ?? null,
        seasons: scope.seasons,
        episodes: identities.identities!.length,
      })
    })
  } catch (error) {
    if (
      !(error instanceof HttpError) &&
      /UNIQUE constraint/.test(String((error as Error)?.message))
    )
      return continueSeries(store, actor, title)
    if (error instanceof HttpError && error.status === 409) return review(error.message)
    throw error
  }
  return continueSeries(store, actor, title)
}

async function sendAdd(
  store: Store,
  actor: Profile,
  title: Row,
  submission: Row,
): Promise<JobOutcome> {
  const translation: Translation = JSON.parse(submission.translation)
  const refused = seriesRefusal(store, title, translation)
  if (refused) return review(refused)
  const seen = await observe(store, actor, submission)
  if ('problem' in seen) return review(seen.problem!)
  const target = seen.observation.target
  const found = await sonarr.seriesByTvdb(store, target, submission.tvdb_id)
  checkpoint(store)
  if (found.length > 1 || found.some((s) => s.tvdbId !== submission.tvdb_id))
    return review(
      'Sonarr answered with more than one series for this TVDB identity. Nothing was sent.',
    )
  if (found[0]) {
    const mismatch = adoption(found[0], translation, title)
    store.transaction(() =>
      setState(
        store,
        submission.id,
        mismatch ? 'mismatch' : 'mapping',
        mismatch ??
          'Sonarr already has this series. Lantern adopted it without changing it and is matching its episodes.',
        { arrId: found[0].id, phase: 'none' },
        "AND state='planned' AND phase='add'",
      ),
    )
    return continueSeries(store, actor, title)
  }
  if (store.one('SELECT 1 FROM files WHERE title_id=? AND present=1', title.id)) {
    const message =
      'Lantern now has present files for this series and Sonarr does not have it. Adding it would put those files under Sonarr’s file management, so nothing was sent.'
    store.transaction(() =>
      setState(store, submission.id, 'failed', message, {}, "AND state='planned'"),
    )
    return review(message)
  }
  const looked = (await sonarr.lookup(store, target, submission.tvdb_id)).filter(
    (l) => l.tvdbId === submission.tvdb_id,
  )
  checkpoint(store)
  const scope: number[] = JSON.parse(submission.scope)
  const tmdb = tmdbOf(title)
  const lookupProblem =
    looked.length !== 1
      ? 'Sonarr could not find exactly one series for this TVDB identity. Nothing was sent.'
      : looked[0].tmdbId && looked[0].tmdbId !== tmdb
        ? 'Sonarr’s series for this TVDB identity has a different TMDB identity. Nothing was sent.'
        : looked[0].seriesType && looked[0].seriesType !== 'standard'
          ? `Sonarr lists this series as ${looked[0].seriesType}. Only standard series are sent to Sonarr; nothing was sent.`
          : scope.find((s) => !looked[0].seasons.some((x) => x.seasonNumber === s)) != null
            ? `Sonarr’s series data has no season ${scope.find((s) => !looked[0].seasons.some((x) => x.seasonNumber === s))}. Nothing was sent.`
            : null
  if (lookupProblem) {
    store.transaction(() =>
      setState(store, submission.id, 'failed', lookupProblem, {}, "AND state='planned'"),
    )
    return review(lookupProblem)
  }
  let key: string
  try {
    key = arrKey(target)
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    store.transaction(() =>
      setState(
        store,
        submission.id,
        'failed',
        `${error.message} Nothing was sent.`,
        {},
        "AND state='planned'",
      ),
    )
    return review(`${error.message} Nothing was sent.`)
  }
  const claim = claimSend(
    store,
    actor,
    title,
    submission,
    'add',
    'Lantern is adding this series to Sonarr.',
  )
  if (!claim.claimed)
    return 'blocked' in claim && claim.blocked
      ? review(claim.blocked)
      : continueSeries(store, actor, title)
  const seasons = [...new Set(looked[0].seasons.map((s) => s.seasonNumber))]
    .sort((a, b) => a - b)
    .map((seasonNumber) => ({ seasonNumber, monitored: false as const }))
  const outcome = await sonarr.addSeries(store, target, key, {
    tvdbId: submission.tvdb_id,
    title: looked[0].title,
    qualityProfileId: translation.qualityProfileId,
    rootFolderPath: translation.rootFolderPath,
    seasonFolder: translation.seasonFolder,
    seriesType: 'standard',
    monitored: true,
    monitorNewItems: 'none',
    tags: translation.tags,
    seasons,
    addOptions: {
      monitor: 'skip',
      searchForMissingEpisodes: false,
      searchForCutoffUnmetEpisodes: false,
    },
  })
  settle(
    store,
    submission.id,
    claim.owner,
    outcome,
    'add',
    {
      created: [
        'mapping',
        'Sonarr added this series with every season unmonitored and no search. Lantern is waiting for Sonarr to read its episodes.',
      ],
      lost: 'Lantern lost Sonarr’s answer while adding this series. Lantern will not add it again; it will adopt the series if Sonarr shows it.',
      refused:
        'Sonarr refused to add this series. Nothing was added. Check the Sonarr route, then retry this job.',
    },
    outcome.kind === 'created' ? { arrId: (outcome.value as SonarrSeries).id, phase: 'add' } : {},
  )
  return after(store, actor, title, submission.id, outcome)
}

function after(
  store: Store,
  actor: Profile,
  title: Row,
  submissionId: string,
  outcome: WriteOutcome<unknown>,
) {
  if (outcome.kind === 'rejected' || outcome.kind === 'not-sent')
    return review(
      store.one('SELECT message FROM arr_series_submissions WHERE id=?', submissionId)!.message,
    )
  return continueSeries(store, actor, title)
}

type Mapped = { row: Row; episode: SonarrEpisode }

function mapEpisodes(
  rows: Row[],
  episodes: SonarrEpisode[],
  seriesId: number,
  scope: number[],
): { mapped: Mapped[] } | { problem: string } {
  const mapped: Mapped[] = []
  const used = new Set<number>()
  for (const row of rows) {
    const matches = episodes.filter((e) => e.tvdbId === row.tvdb_episode_id)
    const label = code(row.season, row.number)
    if (!matches.length)
      return {
        problem: `Sonarr has no episode with the TVDB identity of Lantern’s ${label}. Lantern did not change Sonarr’s monitoring.`,
      }
    if (matches.length > 1)
      return {
        problem: `Sonarr lists several episodes with the TVDB identity of Lantern’s ${label}. Lantern did not change Sonarr’s monitoring.`,
      }
    const episode = matches[0]
    if (episode.seriesId !== seriesId)
      return {
        problem: `Sonarr placed Lantern’s ${label} under another series. Nothing was changed.`,
      }
    if (episode.seasonNumber === 0)
      return {
        problem: `Lantern’s ${label} is a special in Sonarr. Specials are not routed to Sonarr; nothing was changed.`,
      }
    if (episode.seasonNumber !== row.season || episode.episodeNumber !== row.number)
      return {
        problem: `Lantern’s ${label} is Sonarr’s ${code(episode.seasonNumber, episode.episodeNumber)} by TVDB identity. Series whose episode order differs between Lantern and Sonarr are not routed yet; nothing was changed.`,
      }
    used.add(episode.id)
    mapped.push({ row, episode })
  }
  const extra = episodes.find((e) => scope.includes(e.seasonNumber) && !used.has(e.id))
  if (extra)
    return {
      problem: `Sonarr lists ${code(extra.seasonNumber, extra.episodeNumber)} in a requested season, and Lantern does not have that episode. Episode lists that differ are not routed yet; nothing was changed.`,
    }
  for (const { row, episode } of mapped)
    if (
      episode.episodeFileId > 0 &&
      episodes.filter((e) => e.episodeFileId === episode.episodeFileId).length > 1
    )
      return {
        problem: `Sonarr’s file for ${code(row.season, row.number)} also holds other episodes. Combined files are not routed yet; Lantern did not catalogue it.`,
      }
  return { mapped }
}

async function readSeries(store: Store, submission: Row) {
  const target = arrTarget(store, submission.target_id)
  const found = await sonarr.seriesByTvdb(store, target, submission.tvdb_id)
  checkpoint(store)
  return {
    target,
    series: found.find((s) => s.id === submission.arr_series_id && s.tvdbId === submission.tvdb_id),
  }
}

async function doMapping(
  store: Store,
  actor: Profile,
  title: Row,
  submission: Row,
): Promise<JobOutcome> {
  const { target, series } = await readSeries(store, submission)
  if (!series) {
    const message = 'Sonarr no longer has this series. Lantern did not add it again.'
    store.transaction(() => setState(store, submission.id, 'removed', message))
    return review(message)
  }
  const translation: Translation = JSON.parse(submission.translation)
  const mismatch = adoption(series, translation, title)
  if (mismatch) {
    store.transaction(() => setState(store, submission.id, 'mismatch', mismatch))
    return review(mismatch)
  }
  const episodes = await sonarr.episodes(store, target, series.id)
  checkpoint(store)
  const scope: number[] = JSON.parse(submission.scope)
  if (series.addOptions != null || !episodes.some((e) => scope.includes(e.seasonNumber))) {
    const settled =
      submission.phase !== 'add' || Date.now() - Number(submission.sent_at ?? 0) > UNKNOWN_POLL_MS
    return settled
      ? review(
          'Sonarr lists no episodes for the requested seasons. Lantern did not change Sonarr’s monitoring; check the series in Sonarr.',
        )
      : waiting('Sonarr is still reading this series’ episodes.', 15000)
  }
  const rows = recordedEpisodes(store, submission.id)
  const result = mapEpisodes(rows, episodes, series.id, scope)
  if ('problem' in result) {
    store.transaction(() => setState(store, submission.id, 'conflict', result.problem))
    return review(result.problem)
  }
  const outside = result.mapped.find(
    ({ row, episode }) =>
      !episode.hasFile &&
      store.one('SELECT 1 FROM files WHERE episode_id=? AND present=1', row.episode_id),
  )
  if (outside) {
    const message = `Lantern already has ${code(outside.row.season, outside.row.number)} and Sonarr has no file for it. Sonarr would add a second version, so Lantern did not change Sonarr.`
    store.transaction(() => setState(store, submission.id, 'conflict', message))
    return review(message)
  }
  store.transaction(() => {
    for (const { row, episode } of result.mapped)
      store.run(
        'UPDATE arr_series_episodes SET arr_episode_id=? WHERE submission_id=? AND episode_id=?',
        episode.id,
        submission.id,
        row.episode_id,
      )
  })
  const unmonitored = result.mapped.filter((m) => !m.episode.monitored).map((m) => m.episode.id)
  if (unmonitored.length) {
    if (submission.phase === 'monitor') {
      const message =
        'Sonarr no longer monitors some requested episodes after Lantern monitored them. Lantern does not change them again; review the series in Sonarr.'
      store.transaction(() => setState(store, submission.id, 'conflict', message))
      return review(message)
    }
    if (submission.fenced) return fencedStop(store, submission)
    store.transaction(() =>
      setState(
        store,
        submission.id,
        'planned',
        `Lantern is about to monitor the ${unmonitored.length} requested episode${unmonitored.length === 1 ? '' : 's'} in Sonarr.`,
        { phase: 'monitor', pending: unmonitored },
        "AND state='mapping'",
      ),
    )
    return continueSeries(store, actor, title)
  }
  if (translation.searchMissing && !submission.fenced && submission.phase !== 'search') {
    const queue = await sonarr.queue(store, target, series.id)
    checkpoint(store)
    const queued = new Set(queue.records.map((r) => r.episodeId))
    const now = Date.now()
    const searchable = result.mapped
      .map((m) => m.episode)
      .filter(
        (e) => !e.hasFile && !queued.has(e.id) && !!e.airDateUtc && Date.parse(e.airDateUtc) <= now,
      )
      .map((e) => e.id)
    if (searchable.length) {
      store.transaction(() =>
        setState(
          store,
          submission.id,
          'planned',
          `Lantern is about to ask Sonarr to search once for ${searchable.length} requested episode${searchable.length === 1 ? '' : 's'}.`,
          { phase: 'search', pending: searchable },
          "AND state='mapping'",
        ),
      )
      return continueSeries(store, actor, title)
    }
  }
  store.transaction(() =>
    setState(
      store,
      submission.id,
      'tracking',
      'Sonarr is monitoring exactly the requested episodes. Lantern is waiting for their files.',
      {},
      "AND state='mapping'",
    ),
  )
  return continueSeries(store, actor, title)
}

const RESTORED =
  'Lantern was restored from a backup taken before this series’ Sonarr changes were settled, so it sends Sonarr nothing more.'

function fencedStop(store: Store, submission: Row): JobOutcome {
  const message = `${RESTORED} Monitor the requested episodes in Sonarr, or release the series from Sonarr routing.`
  if (submission.message !== message || submission.state !== 'unknown')
    store.transaction(() => setState(store, submission.id, 'unknown', message))
  return review(message)
}

async function sendMonitor(
  store: Store,
  actor: Profile,
  title: Row,
  submission: Row,
): Promise<JobOutcome> {
  const seen = await reviewedTarget(store, actor, submission, 'monitor')
  if ('problem' in seen) return review(seen.problem!)
  const target = seen.target
  let key: string
  try {
    key = arrKey(target)
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    return review(`${error.message} Nothing was sent.`)
  }
  const pending: number[] = JSON.parse(submission.pending_ids)
  const claim = claimSend(
    store,
    actor,
    title,
    submission,
    'monitor',
    'Lantern is monitoring the requested episodes in Sonarr.',
  )
  if (!claim.claimed)
    return 'blocked' in claim && claim.blocked
      ? review(claim.blocked)
      : continueSeries(store, actor, title)
  const outcome = await sonarr.monitorEpisodes(store, target, key, pending)
  const confirmed =
    outcome.kind === 'created' &&
    pending.every((id) =>
      (outcome.value as SonarrEpisode[]).some((e) => e.id === id && e.monitored),
    )
  settle(
    store,
    submission.id,
    claim.owner,
    outcome.kind === 'created' && !confirmed ? { kind: 'unknown' } : outcome,
    'monitor',
    {
      created: [
        'mapping',
        'Sonarr now monitors exactly the requested episodes. Lantern did not change other seasons or specials.',
      ],
      lost: 'Lantern lost Sonarr’s answer while monitoring the requested episodes. Lantern will not send it again; it will continue if Sonarr shows them monitored.',
      refused:
        'Sonarr refused to monitor the requested episodes. Nothing was changed. Check the series in Sonarr, then retry this job.',
    },
  )
  return after(store, actor, title, submission.id, outcome)
}

async function sendSearch(
  store: Store,
  actor: Profile,
  title: Row,
  submission: Row,
): Promise<JobOutcome> {
  const seen = await reviewedTarget(store, actor, submission, 'search')
  if ('problem' in seen) return review(seen.problem!)
  const target = seen.target
  let key: string
  try {
    key = arrKey(target)
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    return review(`${error.message} Nothing was sent.`)
  }
  const pending: number[] = JSON.parse(submission.pending_ids)
  const [episodes, commands] = await Promise.all([
    sonarr.episodes(store, target, submission.arr_series_id),
    sonarr.commands(store, target),
  ])
  checkpoint(store)
  const snapshot = {
    commands: commands.filter((c) => c.name === 'EpisodeSearch').map((c) => c.id),
    lastSearch: Object.fromEntries(
      pending.map((id) => [id, episodes.find((e) => e.id === id)?.lastSearchTime ?? null]),
    ),
  }
  const claim = claimSend(
    store,
    actor,
    title,
    submission,
    'search',
    'Lantern is asking Sonarr to search once for the requested episodes.',
    { snapshot },
  )
  if (!claim.claimed)
    return 'blocked' in claim && claim.blocked
      ? review(claim.blocked)
      : continueSeries(store, actor, title)
  const outcome = await sonarr.searchEpisodes(store, target, key, pending)
  settle(
    store,
    submission.id,
    claim.owner,
    outcome,
    'search',
    {
      created: [
        'tracking',
        'Sonarr is searching once for exactly the requested episodes that have aired. Lantern is waiting for their files.',
      ],
      lost: 'Lantern lost Sonarr’s answer while asking it to search. Lantern will not ask again; it will continue if Sonarr shows the search.',
      refused:
        'Sonarr refused the search for the requested episodes. Nothing was searched. Retry this job after checking Sonarr.',
    },
    outcome.kind === 'created' ? { commandId: (outcome.value as { id: number }).id } : {},
  )
  return after(store, actor, title, submission.id, outcome)
}

async function recoverUnknown(
  store: Store,
  actor: Profile,
  title: Row,
  submission: Row,
): Promise<JobOutcome> {
  const target = arrTarget(store, submission.target_id)
  const pending: number[] = JSON.parse(submission.pending_ids)
  const advance = (
    message: string,
    state: ArrSeriesSubmissionState,
    extra: { arrId?: number; phase?: Phase } = {},
  ) => {
    store.transaction(() =>
      setState(store, submission.id, state, message, extra, "AND state='unknown'"),
    )
    return continueSeries(store, actor, title)
  }
  const sticky = (reason: string) => {
    const message = submission.fenced ? `${RESTORED} ${reason}` : reason
    if (submission.message !== message)
      store.transaction(() =>
        setState(store, submission.id, 'unknown', message, {}, "AND state='unknown'"),
      )
    return Date.now() - Number(submission.sent_at ?? 0) < UNKNOWN_POLL_MS && !submission.fenced
      ? waiting(message, 60000)
      : review(message)
  }
  const found = await sonarr.seriesByTvdb(store, target, submission.tvdb_id)
  checkpoint(store)
  const series = found.length === 1 && found[0].tvdbId === submission.tvdb_id ? found[0] : null
  if (submission.phase === 'add' || submission.arr_series_id == null) {
    if (!series)
      return sticky(
        'Sonarr does not show this series. Lantern’s earlier add may or may not have reached Sonarr, so it will not be sent again. After checking Sonarr, an administrator can release this series from Sonarr routing.',
      )
    const mismatch = adoption(series, JSON.parse(submission.translation), title)
    return mismatch
      ? advance(mismatch, 'mismatch', { arrId: series.id })
      : advance('Sonarr shows this series. Lantern is matching its episodes.', 'mapping', {
          arrId: series.id,
        })
  }
  if (!series || series.id !== submission.arr_series_id) {
    const message = 'Sonarr no longer has this series. Lantern did not add it again.'
    store.transaction(() => setState(store, submission.id, 'removed', message))
    return review(message)
  }
  if (submission.phase === 'none' || !pending.length)
    return advance('Lantern is matching this series’ episodes in Sonarr again.', 'mapping')
  const episodes = await sonarr.episodes(store, target, series.id)
  checkpoint(store)
  if (submission.phase === 'monitor') {
    if (pending.every((id) => episodes.some((e) => e.id === id && e.monitored)))
      return advance(
        'Sonarr shows the requested episodes monitored. Lantern continues without sending it again.',
        'mapping',
      )
    return sticky(
      'Sonarr does not show all requested episodes monitored. Lantern’s earlier change may or may not have reached Sonarr, so it will not be sent again. Monitor them in Sonarr, or release the series from Sonarr routing.',
    )
  }
  const snapshot = JSON.parse(submission.snapshot || '{}') as {
    commands?: number[]
    lastSearch?: Record<string, string | null>
  }
  const commands = await sonarr.commands(store, target)
  checkpoint(store)
  const wanted = JSON.stringify([...pending].sort((a, b) => a - b))
  const command = commands.find(
    (c) =>
      c.name === 'EpisodeSearch' &&
      !(snapshot.commands ?? []).includes(c.id) &&
      JSON.stringify([...(c.body?.episodeIds ?? [])].sort((a, b) => a - b)) === wanted,
  )
  const searched = pending.every((id) => {
    const episode = episodes.find((e) => e.id === id)
    return (
      !!episode?.lastSearchTime &&
      snapshot.lastSearch != null &&
      id in snapshot.lastSearch &&
      episode.lastSearchTime !== snapshot.lastSearch[id]
    )
  })
  if (command || searched) {
    store.transaction(() =>
      setState(
        store,
        submission.id,
        'tracking',
        'Sonarr shows Lantern’s search for the requested episodes. Lantern is waiting for their files.',
        command ? { commandId: command.id } : {},
        "AND state='unknown'",
      ),
    )
    return continueSeries(store, actor, title)
  }
  return sticky(
    'Sonarr does not show Lantern’s search for the requested episodes. It may or may not have reached Sonarr, so Lantern will not ask again. After checking Sonarr, an administrator can release this series from Sonarr routing.',
  )
}

async function bridgeEpisodeFile(
  store: Store,
  title: Row,
  submission: Row,
  root: ObservedRoot,
  file: SonarrEpisodeFile,
  row: Row,
): Promise<BridgeResult> {
  const label = `Sonarr’s file for ${code(row.season, row.number)}`
  const reported = located(root, file)
  if (!reported)
    return {
      state: 'review',
      message: `${label} is outside the reviewed root folder. Lantern did not catalogue it.`,
    }
  const candidate = localCandidate(store, submission, root, reported, 'series')
  if ('problem' in candidate) return { state: 'review', message: candidate.problem! }
  const library = usableLibrary(store, root.libraryId ?? '', 'series')
  const rootReviewed = () => rootStillReviewed(store, submission, root, 'series')
  if (!library || !rootReviewed())
    return {
      state: 'review',
      message: 'The Lantern library for this Sonarr root folder is unavailable or changed.',
    }
  let actual: string
  try {
    actual = realpathSync(candidate.path)
  } catch {
    return { state: 'waiting', message: `${label} is not visible in Lantern’s library yet.` }
  }
  if (!inside(library.physical!, actual))
    return {
      state: 'review',
      message: `${label} resolves outside the Lantern library. Lantern did not catalogue it.`,
    }
  const info = statSync(actual, { bigint: true })
  if (!info.isFile() || info.size !== BigInt(file.size))
    return {
      state: 'waiting',
      message: `${label} in Lantern’s library does not match the size Sonarr reports yet.`,
    }
  return proveLocalTarget(store, title, actual, library, rootReviewed, {
    episodeId: row.episode_id,
    label,
    owned: () =>
      store.one(
        'SELECT 1 FROM arr_series_submissions WHERE id=? AND resolved_at IS NULL',
        submission.id,
      )
        ? null
        : 'This series was released from Sonarr routing while Lantern was reading the file.',
    commit: ({ fileId, observed, height, policy }) => {
      const message = `Lantern found ${label} in its own library, read it and checked its resolution and audio.`
      store.run(
        'UPDATE arr_series_episodes SET file_id=?,proof=?,proof_policy=? WHERE submission_id=? AND episode_id=?',
        fileId,
        JSON.stringify(observed),
        policy,
        submission.id,
        row.episode_id,
      )
      seriesEvent(store, submission.id, 'episode-available', message, {
        episodeId: row.episode_id,
        fileId,
        sonarrFileId: file.id,
        height,
        policy,
      })
      return message
    },
  })
}

const GREW =
  'Lantern’s episodes for the requested seasons changed after this series was routed to Sonarr. Lantern changed nothing in Sonarr and does not count the request as fulfilled; an administrator can release the series so the current request is routed again.'

async function track(
  store: Store,
  actor: Profile,
  title: Row,
  submission: Row,
): Promise<JobOutcome> {
  const { target, series } = await readSeries(store, submission)
  if (!series) {
    const message = 'Sonarr no longer has this series. Lantern did not add it again.'
    store.transaction(() => setState(store, submission.id, 'removed', message))
    return review(message)
  }
  const translation: Translation = JSON.parse(submission.translation)
  const scope: number[] = JSON.parse(submission.scope)
  const [episodes, files] = await Promise.all([
    sonarr.episodes(store, target, series.id),
    sonarr.episodeFiles(store, target, series.id),
  ])
  checkpoint(store)
  const rows = recordedEpisodes(store, submission.id)
  const result = mapEpisodes(rows, episodes, series.id, scope)
  if ('problem' in result) {
    store.transaction(() => setState(store, submission.id, 'conflict', result.problem))
    return review(result.problem)
  }
  if (!recordedScopeCurrent(store, submission)) {
    store.transaction(() => setState(store, submission.id, 'conflict', GREW))
    return review(GREW)
  }
  const policy = seriesPolicySignature(store, title.id)
  let proved = 0
  let waitingMessage = ''
  for (const { row, episode } of result.mapped) {
    if (episodeProofCurrent(store, row, policy)) {
      proved++
      continue
    }
    if (!episode.hasFile || episode.episodeFileId <= 0) continue
    const own = files.filter((f) => f.id === episode.episodeFileId && f.seriesId === series.id)
    if (own.length !== 1) {
      const message = `Sonarr reports an unexpected file for ${code(row.season, row.number)}. Lantern did not catalogue it.`
      store.transaction(() => setState(store, submission.id, 'conflict', message))
      return review(message)
    }
    const bridged = await bridgeEpisodeFile(store, title, submission, translation.root, own[0], row)
    checkpoint(store)
    if (bridged.state === 'available') proved++
    else if (bridged.state === 'nonconforming') {
      store.transaction(() => setState(store, submission.id, 'nonconforming', bridged.message))
      return review(bridged.message)
    } else if (bridged.state === 'review') {
      store.transaction(() => setState(store, submission.id, 'importing', bridged.message))
      return review(bridged.message)
    } else waitingMessage ||= bridged.message
  }
  const total = result.mapped.length
  if (proved === total) {
    const message = `Lantern found all ${total} requested episodes in its own library, read each file and checked its resolution and audio. The requested seasons are available.`
    store.transaction(() => setState(store, submission.id, 'available', message))
    return { state: 'completed', message }
  }
  if (waitingMessage) {
    store.transaction(() =>
      setState(store, submission.id, 'importing', waitingMessage, { progress: proved / total }),
    )
    return waiting(waitingMessage, 30000)
  }
  const queue = await sonarr.queue(store, target, series.id)
  checkpoint(store)
  const ids = new Set(result.mapped.map((m) => m.episode.id))
  const records = queue.records.filter((r) => r.seriesId === series.id && ids.has(r.episodeId!))
  if (records.length) {
    const size = records.reduce((n, r) => n + (Number(r.size) || 0), 0)
    const left = records.reduce((n, r) => n + (Number(r.sizeleft) || 0), 0)
    const importing = records.every((r) =>
      ['importPending', 'importing', 'imported'].includes(String(r.trackedDownloadState)),
    )
    const message = importing
      ? 'Sonarr finished downloading and is importing requested episodes.'
      : records.some((r) => ['warning', 'error'].includes(String(r.trackedDownloadStatus)))
        ? 'Sonarr reports a problem with a requested episode’s download. Check Sonarr’s queue.'
        : `Sonarr is downloading requested episodes. ${proved} of ${total} are available.`
    store.transaction(() =>
      setState(store, submission.id, importing ? 'importing' : 'downloading', message, {
        progress: size > 0 ? Math.min(1, Math.max(0, (size - left) / size)) : null,
      }),
    )
    return waiting(message, 15000)
  }
  const message = `Sonarr is monitoring the requested episodes. ${proved} of ${total} are available.`
  if (submission.state !== 'tracking' || submission.message !== message)
    store.transaction(() =>
      setState(store, submission.id, 'tracking', message, { progress: proved / total }),
    )
  return waiting(message, 60000)
}

async function continueSeries(store: Store, actor: Profile, title: Row): Promise<JobOutcome> {
  checkpoint(store)
  const submission = openSeriesSubmission(store, title.id)
  if (!submission) return startSeries(store, actor, title)
  if (
    !arrConfiguration(store).targets.some(
      (t) => t.id === submission.target_id && t.revision === submission.config_revision,
    )
  )
    return review(
      'This series is bound to a Sonarr target whose configuration changed or was removed. Nothing was sent; restore the target or release the series.',
    )
  const scope = requestedSeasons(store, title.id)
  if ('problem' in scope || JSON.stringify(scope.seasons) !== submission.scope)
    return review(
      `The requested seasons changed since Lantern routed this series to Sonarr${'problem' in scope ? ` (${scope.problem})` : ''}. Lantern changed nothing in Sonarr for the change; an administrator can release the series so the current request is routed again.`,
    )
  switch (submission.state as ArrSeriesSubmissionState) {
    case 'planned':
      if (submission.fenced) return fencedStop(store, submission)
      return submission.phase === 'add'
        ? sendAdd(store, actor, title, submission)
        : submission.phase === 'monitor'
          ? sendMonitor(store, actor, title, submission)
          : sendSearch(store, actor, title, submission)
    case 'sending':
      if (Number(submission.claim_until) > Date.now())
        return waiting('Another worker is sending this series’ change to Sonarr.', 15000)
      store.transaction(() =>
        setState(
          store,
          submission.id,
          'unknown',
          'Lantern stopped while sending this series’ change to Sonarr. It will not be sent again; Lantern will continue if Sonarr shows it.',
          {},
          "AND state='sending' AND claim_until<=?",
          Date.now(),
        ),
      )
      return continueSeries(store, actor, title)
    case 'unknown':
      return recoverUnknown(store, actor, title, submission)
    case 'failed': {
      if (submission.fenced) return fencedStop(store, submission)
      const intent = currentIntent(store, title, submission)
      if (!intent) return review(submission.message)
      store.transaction(() => {
        if (
          setState(
            store,
            submission.id,
            'planned',
            'Retrying after a definite earlier failure; nothing had been changed in Sonarr.',
            {},
            "AND state='failed'",
          )
        )
          store.run('UPDATE arr_series_submissions SET intent=? WHERE id=?', intent, submission.id)
      })
      return continueSeries(store, actor, title)
    }
    case 'mapping':
      return doMapping(store, actor, title, submission)
    case 'mismatch':
    case 'conflict':
    case 'removed':
      return review(submission.message)
    default:
      return track(store, actor, title, submission)
  }
}

export async function seriesAcquisition(
  store: Store,
  actor: Profile,
  title: Row,
): Promise<JobOutcome> {
  ensureSeriesSchema(store)
  checkpoint(store)
  return continueSeries(store, actor, title)
}

export function releaseSeriesSubmission(
  store: Store,
  admin: () => Profile,
  submissionId: string,
  updatedAt: number,
) {
  ensureSeriesSchema(store)
  return store.transaction(() => {
    const actor = admin()
    const row =
      store.one('SELECT * FROM arr_series_submissions WHERE id=?', submissionId) ??
      fail(404, 'This Sonarr submission is not available.')
    if (row.resolved_at) return { released: false, submission: seriesSubmissionView(store, row) }
    if (row.updated_at !== updatedAt)
      fail(409, 'This Sonarr submission changed. Refresh and review it again.')
    if (row.state === 'sending' && Number(row.claim_until) > Date.now())
      fail(409, 'Lantern is sending this series’ change to Sonarr right now. Try again shortly.')
    const now = Date.now()
    store.run(
      "UPDATE arr_series_submissions SET resolved_at=?,resolved_by=?,resolution='released',claim_owner=NULL,claim_until=0,updated_at=? WHERE id=?",
      now,
      actor.id,
      now,
      row.id,
    )
    seriesEvent(
      store,
      row.id,
      'released',
      'An administrator released this series from Sonarr routing. Sonarr and its files were not changed.',
      { previousState: row.state, phase: row.phase },
    )
    return {
      released: true,
      submission: seriesSubmissionView(
        store,
        store.one('SELECT * FROM arr_series_submissions WHERE id=?', row.id)!,
      ),
    }
  })
}
