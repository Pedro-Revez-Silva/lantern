import type { ArrSubmissionState, ArrTranslationInput } from '../lib/arr.ts'
import type { Profile } from '../lib/types.ts'
import { acquisitionPolicy } from './acquisition-policy.ts'
import { approvedScope, requireAcquisitionAdmin } from './acquisition.ts'
import { arrConfiguration, arrKey, arrTarget } from './arr-config.ts'
import { radarr, type RadarrMovie } from './arr-client.ts'
import { bridgeMovieFile, proveCataloguedFile, reviewedRootCurrent } from './arr-local.ts'
import { sameMapping } from './arr-paths.ts'
import { seriesAcquisition } from './arr-series.ts'
import {
  activeNativeWork,
  ensureArrSchema,
  fourKIntent,
  metadataLanguage,
  openSubmission,
  proofCurrent,
  routeRow,
  submissionEvent,
  submissionView,
  tmdbOf,
} from './arr-store.ts'
import {
  observeTarget,
  sharedLibraryRoots,
  type ObservedRoot,
  type Observation,
} from './arr-targets.ts'
import type { JobOutcome } from './automatic-acquisition.ts'
import { scopeAvailability, titleDto } from './domain.ts'
import { checkpoint } from './execution.ts'
import { digest, fail, HttpError, id, type Row, type Store } from './store.ts'

type Translation = ArrTranslationInput & {
  root: ObservedRoot
  profile: { id: number; name: string; upgradeAllowed: boolean; allowedHeights: number[] }
}

const CLAIM_MS = 60000
const UNKNOWN_POLL_MS = 600000

const review = (message: string): JobOutcome => ({ state: 'review', message })
const waiting = (message: string, delay: number): JobOutcome => ({
  state: 'waiting',
  message,
  delay,
})

function setState(
  store: Store,
  submissionId: string,
  state: ArrSubmissionState,
  message: string,
  extra: { arrId?: number; progress?: number | null } = {},
  guard = '',
  ...guardValues: (string | number)[]
) {
  const before = store.one('SELECT state,message FROM arr_submissions WHERE id=?', submissionId)
  const result = store.run(
    `UPDATE arr_submissions SET state=?,message=?,arr_id=COALESCE(?,arr_id),progress=?,updated_at=? WHERE id=? AND resolved_at IS NULL ${guard}`,
    state,
    message,
    extra.arrId ?? null,
    extra.progress ?? null,
    Date.now(),
    submissionId,
    ...guardValues,
  )
  const changed = Number(result.changes) === 1
  if (changed && (before?.state !== state || before?.message !== message))
    submissionEvent(store, submissionId, state, message, extra.arrId ? { arrId: extra.arrId } : {})
  return changed
}

function intentOf(store: Store, title: Row, translationDigest: string) {
  const fresh = store.one('SELECT * FROM titles WHERE id=?', title.id) ?? title
  return digest(
    JSON.stringify([
      approvedScope(store, title.id),
      acquisitionPolicy(store, fresh).signature,
      translationDigest,
    ]),
  )
}

function refusal(store: Store, title: Row, translation: Translation): string | null {
  if (title.kind !== 'movie') return 'Only films are routed to Radarr.'
  if (translation.profile.upgradeAllowed)
    return `Quality profile “${translation.profile.name}” allows upgrades, which routed films cannot use. Nothing was sent.`
  if (fourKIntent(store, title.id))
    return 'This film was asked for in 4K and no Radarr 4K route is configured. Nothing was sent.'
  if (!tmdbOf(title))
    return 'This film has no TMDB identity, so Radarr cannot be asked for it exactly. Nothing was sent.'
  const policy = acquisitionPolicy(store, title)
  if (policy.audio === 'blocked') return `${policy.reasons.join(' ')} Nothing was sent to Radarr.`
  if (policy.audio === 'pt-PT')
    return 'This film needs Portugal Portuguese audio and the Radarr route cannot guarantee it. Nothing was sent.'
  if (policy.audio === 'original' && !translation.audio.original)
    return 'This film needs its original-language audio and the Radarr route cannot guarantee it. Nothing was sent.'
  if (policy.audio === 'original' && metadataLanguage(store, title.id) !== policy.originalLanguage)
    return 'This film’s required original language is not the one in its provider metadata, which is what Radarr’s “Original” language uses, so Radarr cannot guarantee it. Nothing was sent.'
  const heights = translation.profile.allowedHeights
  if (policy.minHeight > 0 && heights.some((h) => h < policy.minHeight))
    return `Quality profile “${translation.profile.name}” allows releases below the ${policy.minHeight}p this film requires. Nothing was sent.`
  if (policy.maxHeight != null && heights.some((h) => h === 0 || h > policy.maxHeight!))
    return `Quality profile “${translation.profile.name}” allows releases above the ${policy.maxHeight}p cap for this film. Nothing was sent.`
  if (store.one('SELECT 1 FROM files WHERE title_id=? AND present=1', title.id))
    return 'Lantern already catalogues media for this film. Routing it to Radarr would put an existing version under Radarr’s file management, so nothing was sent.'
  return activeNativeWork(store, title.id)
}

function adoption(
  movie: RadarrMovie,
  translation: Translation,
): { state: 'adopted' | 'mismatch'; message: string } {
  const differences: string[] = []
  if (!movie.monitored) differences.push('Radarr is not monitoring it')
  if (movie.qualityProfileId !== translation.qualityProfileId)
    differences.push('it uses a different quality profile')
  const folder = movie.path ?? ''
  if (!folder.startsWith(translation.rootFolderPath.replace(/\/?$/, '/')))
    differences.push('it is in a different root folder')
  if (differences.length)
    return {
      state: 'mismatch',
      message: `Radarr already has this film, but ${differences.join(', ')}. Lantern did not change it; review it in Radarr.`,
    }
  return {
    state: 'adopted',
    message:
      'Radarr already has this film. Lantern adopted it without changing it or asking Radarr to search.',
  }
}

function admission(store: Store, actor: Profile, titleId: string, submission?: Row) {
  checkpoint(store)
  requireAcquisitionAdmin(store, actor)
  if (!approvedScope(store, titleId).approved) fail(409, 'No active approved request remains.')
  const route = routeRow(store, 'movie')
  if (submission && route?.digest !== submission.translation_digest)
    return 'The Radarr route was turned off or changed before Lantern sent this film. Nothing was sent.'
  return activeNativeWork(store, titleId)
}

const DRIFT =
  'Radarr’s settings or folders changed since the route was reviewed. Nothing was sent; review the Radarr route again.'

async function observe(store: Store, actor: Profile, targetId: string, expected: Row) {
  const configured = arrConfiguration(store).targets.find((t) => t.id === targetId)
  if (configured?.revision !== expected.config_revision) return { problem: DRIFT }
  let observation: Observation
  try {
    observation = await observeTarget(store, actor, targetId)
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
        'Two Radarr root folders now resolve to the same Lantern library. Nothing was sent; review the Radarr route again.',
    }
  return { observation }
}

async function startOrPlan(store: Store, actor: Profile, title: Row): Promise<JobOutcome> {
  const route = routeRow(store, 'movie')
  if (!route) return review('Films are no longer routed to Radarr. Nothing was sent.')
  const translation: Translation = JSON.parse(route.translation)
  const refused = refusal(store, title, translation)
  if (refused) return review(refused)
  const seen = await observe(store, actor, route.target_id, route)
  if ('problem' in seen) return review(seen.problem!)
  const target = seen.observation.target
  const tmdbId = tmdbOf(title)!
  const found = await radarr.moviesByTmdb(store, target, tmdbId)
  checkpoint(store)
  if (found.length > 1 || found.some((m) => m.tmdbId !== tmdbId))
    return review(
      'Radarr answered with more than one film for this TMDB identity. Nothing was sent.',
    )
  const policy = acquisitionPolicy(store, title)
  const intent = intentOf(store, title, route.digest)
  const submissionId = id()
  const evaluated = found[0] ? adoption(found[0], translation) : null
  try {
    store.transaction(() => {
      const blocked = admission(store, actor, title.id)
      if (blocked) fail(409, blocked)
      const current = routeRow(store, 'movie')
      if (current?.digest !== route.digest) fail(409, 'The Radarr route changed. Nothing was sent.')
      const now = Date.now()
      const state = evaluated?.state ?? 'planned'
      const message =
        evaluated?.message ?? 'Lantern recorded this film for Radarr and is about to add it.'
      store.run(
        `INSERT INTO arr_submissions (id,title_id,kind,tier,target_id,config_revision,fingerprint,translation_digest,translation,tmdb_id,arr_id,intent,state,message,search_on_add,created_by,created_at,updated_at)
         VALUES (?,?,'movie','standard',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        submissionId,
        title.id,
        route.target_id,
        route.config_revision,
        route.fingerprint,
        route.digest,
        route.translation,
        tmdbId,
        found[0]?.id ?? null,
        intent,
        state,
        message,
        translation.searchOnAdd ? 1 : 0,
        actor.id,
        now,
        now,
      )
      submissionEvent(store, submissionId, found[0] ? 'adopted-existing' : 'planned', message, {
        arrId: found[0]?.id ?? null,
      })
    })
  } catch (error) {
    if (
      !(error instanceof HttpError) &&
      /UNIQUE constraint/.test(String((error as Error)?.message))
    )
      return continueSubmission(store, actor, title)
    if (error instanceof HttpError && error.status === 409) return review(error.message)
    throw error
  }
  return continueSubmission(store, actor, title)
}

async function send(
  store: Store,
  actor: Profile,
  title: Row,
  submission: Row,
): Promise<JobOutcome> {
  const translation: Translation = JSON.parse(submission.translation)
  const refused = refusal(store, title, translation)
  if (refused) return review(refused)
  const seen = await observe(store, actor, submission.target_id, submission)
  if ('problem' in seen) return review(seen.problem!)
  const target = seen.observation.target
  const found = await radarr.moviesByTmdb(store, target, submission.tmdb_id)
  checkpoint(store)
  if (found[0]) {
    const evaluated = adoption(found[0], translation)
    store.transaction(() =>
      setState(
        store,
        submission.id,
        evaluated.state,
        evaluated.message,
        { arrId: found[0].id },
        "AND state='planned'",
      ),
    )
    return continueSubmission(store, actor, title)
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
  const owner = id()
  const claimed = store.transaction(() => {
    const row = store.one(
      'SELECT * FROM arr_submissions WHERE id=? AND resolved_at IS NULL',
      submission.id,
    )
    if (row?.state !== 'planned') return { claimed: false as const }
    const current = store.one('SELECT * FROM titles WHERE id=?', title.id)!
    const blocked =
      admission(store, actor, title.id, row) ??
      refusal(store, current, translation) ??
      (intentOf(store, current, row.translation_digest) !== row.intent
        ? 'The request or this film’s acquisition policy changed while Lantern was checking Radarr. Nothing was sent.'
        : null) ??
      (reviewedRootCurrent(store, row) ? null : DRIFT)
    if (blocked) {
      setState(store, row.id, 'failed', blocked, {}, "AND state='planned'")
      return { claimed: false as const, blocked }
    }
    const now = Date.now()
    store.run(
      "UPDATE arr_submissions SET state='submitting',claim_owner=?,claim_until=?,sent_at=?,message=?,updated_at=? WHERE id=? AND state='planned'",
      owner,
      now + CLAIM_MS,
      now,
      'Lantern is adding this film to Radarr.',
      now,
      row.id,
    )
    submissionEvent(store, row.id, 'submitting', 'Lantern is adding this film to Radarr.')
    return { claimed: true as const }
  })
  if (!claimed.claimed)
    return claimed.blocked ? review(claimed.blocked) : continueSubmission(store, actor, title)
  const outcome = await radarr.addMovie(store, target, key, {
    tmdbId: submission.tmdb_id,
    title: title.name,
    year: Number(title.year) || 0,
    qualityProfileId: translation.qualityProfileId,
    rootFolderPath: translation.rootFolderPath,
    minimumAvailability: translation.minimumAvailability,
    monitored: true,
    tags: translation.tags,
    addOptions: { monitor: 'movieOnly', searchForMovie: translation.searchOnAdd },
  })
  const mine = "AND state='submitting' AND claim_owner=?"
  store.transaction(() => {
    if (outcome.kind === 'created')
      setState(
        store,
        submission.id,
        'added',
        translation.searchOnAdd
          ? 'Radarr added this film and is searching for it once.'
          : 'Radarr added this film and is monitoring it. Lantern did not ask it to search.',
        { arrId: outcome.movie.id },
        mine,
        owner,
      )
    else if (outcome.kind === 'exists')
      setState(
        store,
        submission.id,
        'unknown',
        'Radarr already had this film when Lantern tried to add it. Lantern will adopt it after reading it back.',
        {},
        mine,
        owner,
      )
    else if (outcome.kind === 'rejected' || outcome.kind === 'not-sent')
      setState(
        store,
        submission.id,
        'failed',
        outcome.kind === 'rejected'
          ? 'Radarr refused to add this film. Nothing was added. Check the Radarr route, then retry this job.'
          : 'Radarr could not be reached, so nothing was sent. Retry this job when Radarr is available.',
        {},
        mine,
        owner,
      )
    else
      setState(
        store,
        submission.id,
        'unknown',
        'Lantern lost Radarr’s answer while adding this film. Lantern will not add it again; it will adopt the film if Radarr shows it.',
        {},
        mine,
        owner,
      )
    store.run(
      'UPDATE arr_submissions SET claim_owner=NULL,claim_until=0 WHERE id=? AND claim_owner=?',
      submission.id,
      owner,
    )
  })
  if (outcome.kind === 'rejected' || outcome.kind === 'not-sent') {
    const after = store.one('SELECT message FROM arr_submissions WHERE id=?', submission.id)!
    return review(after.message)
  }
  return continueSubmission(store, actor, title)
}

async function recoverUnknown(
  store: Store,
  actor: Profile,
  title: Row,
  submission: Row,
): Promise<JobOutcome> {
  const target = arrTarget(store, submission.target_id)
  const found = await radarr.moviesByTmdb(store, target, submission.tmdb_id)
  checkpoint(store)
  if (found.length === 1 && found[0].tmdbId === submission.tmdb_id) {
    const evaluated = adoption(found[0], JSON.parse(submission.translation))
    store.transaction(() =>
      setState(
        store,
        submission.id,
        evaluated.state,
        evaluated.message,
        { arrId: found[0].id },
        "AND state='unknown'",
      ),
    )
    return continueSubmission(store, actor, title)
  }
  const message =
    'Radarr does not show this film. Lantern’s earlier add may or may not have reached Radarr, so it will not be sent again. After checking Radarr, an administrator can release this film from Radarr routing.'
  if (submission.message !== message)
    store.transaction(() =>
      setState(store, submission.id, 'unknown', message, {}, "AND state='unknown'"),
    )
  return Date.now() - Number(submission.sent_at ?? 0) < UNKNOWN_POLL_MS
    ? waiting(message, 60000)
    : review(message)
}

async function reconcile(
  store: Store,
  actor: Profile,
  title: Row,
  submission: Row,
): Promise<JobOutcome> {
  const target = arrTarget(store, submission.target_id)
  const found = await radarr.moviesByTmdb(store, target, submission.tmdb_id)
  checkpoint(store)
  const movie = found.find((m) => m.id === submission.arr_id && m.tmdbId === submission.tmdb_id)
  if (!movie) {
    const message = 'Radarr no longer has this film. Lantern did not add it again.'
    store.transaction(() => setState(store, submission.id, 'removed', message))
    return review(message)
  }
  const translation: Translation = JSON.parse(submission.translation)
  if (movie.hasFile) {
    const files = await radarr.movieFiles(store, target, movie.id)
    checkpoint(store)
    const own = files.filter((f) => f.movieId === movie.id)
    if (own.length !== 1) {
      const message =
        'Radarr reports an unexpected set of files for this film. Lantern did not catalogue them.'
      store.transaction(() => setState(store, submission.id, 'conflict', message))
      return review(message)
    }
    if (submission.state !== 'arr-imported')
      store.transaction(() =>
        setState(
          store,
          submission.id,
          'arr-imported',
          'Radarr imported a file. Lantern is checking it in its own library.',
        ),
      )
    const result = await bridgeMovieFile(store, actor, title, submission, translation.root, own[0])
    checkpoint(store)
    if (result.state === 'available') return { state: 'completed', message: result.message }
    if (result.state === 'review' || result.state === 'nonconforming') {
      store.transaction(() =>
        setState(
          store,
          submission.id,
          result.state === 'nonconforming' ? 'nonconforming' : 'arr-imported',
          result.message,
        ),
      )
      return review(result.message)
    }
    store.transaction(() => setState(store, submission.id, 'arr-imported', result.message))
    return waiting(result.message, 30000)
  }
  const queue = await radarr.queue(store, target, movie.id)
  checkpoint(store)
  const records = queue.records.filter((r) => r.movieId === movie.id)
  if (records.length) {
    const record = records[0]
    const size = Number(record.size) || 0
    const left = Number(record.sizeleft) || 0
    const progress = size > 0 ? Math.min(1, Math.max(0, (size - left) / size)) : null
    const importing = ['importPending', 'importing', 'imported'].includes(
      String(record.trackedDownloadState),
    )
    const troubled = ['warning', 'error'].includes(String(record.trackedDownloadStatus))
    const message = importing
      ? 'Radarr finished downloading and is importing the file.'
      : troubled
        ? 'Radarr reports a problem with this download. Check Radarr’s queue.'
        : 'Radarr is downloading this film.'
    store.transaction(() =>
      setState(store, submission.id, importing ? 'importing' : 'downloading', message, {
        progress,
      }),
    )
    return waiting(message, 15000)
  }
  const message = submission.search_on_add
    ? 'Radarr is monitoring this film and looking for a release.'
    : 'Radarr is monitoring this film. Lantern did not ask it to search.'
  if (submission.state !== 'searching' || submission.message !== message)
    store.transaction(() => setState(store, submission.id, 'searching', message))
  return waiting(message, 60000)
}

async function continueSubmission(store: Store, actor: Profile, title: Row): Promise<JobOutcome> {
  checkpoint(store)
  const submission = openSubmission(store, title.id)
  if (!submission) return startOrPlan(store, actor, title)
  if (
    !arrConfiguration(store).targets.some(
      (t) => t.id === submission.target_id && t.revision === submission.config_revision,
    )
  )
    return review(
      'This film is bound to a Radarr target whose configuration changed or was removed. Nothing was sent; restore the target or release the film.',
    )
  switch (submission.state as ArrSubmissionState) {
    case 'planned':
      return send(store, actor, title, submission)
    case 'submitting':
      if (Number(submission.claim_until) > Date.now())
        return waiting('Another worker is adding this film to Radarr.', 15000)
      store.transaction(() =>
        setState(
          store,
          submission.id,
          'unknown',
          'Lantern stopped while adding this film to Radarr. It will not be added again; Lantern will adopt it if Radarr shows it.',
          {},
          "AND state='submitting' AND claim_until<=?",
          Date.now(),
        ),
      )
      return continueSubmission(store, actor, title)
    case 'unknown':
      return recoverUnknown(store, actor, title, submission)
    case 'failed': {
      store.transaction(() => {
        if (
          setState(
            store,
            submission.id,
            'planned',
            'Retrying after a definite earlier failure; nothing had been added.',
            {},
            "AND state='failed'",
          )
        )
          store.run(
            'UPDATE arr_submissions SET intent=? WHERE id=?',
            intentOf(store, title, submission.translation_digest),
            submission.id,
          )
      })
      return send(store, actor, title, { ...submission, state: 'planned' })
    }
    case 'mismatch':
    case 'conflict':
    case 'removed':
      return review(submission.message)
    default:
      return reconcile(store, actor, title, submission)
  }
}

export async function arrAcquisition(
  store: Store,
  actor: Profile,
  titleId: string,
): Promise<JobOutcome> {
  checkpoint(store)
  const title =
    store.one('SELECT * FROM titles WHERE id=?', titleId) ?? fail(404, 'Title unavailable.')
  if (title.kind === 'series') return seriesAcquisition(store, actor, title)
  ensureArrSchema(store)
  const open = openSubmission(store, titleId)
  const available = locallyAvailable(store, actor, title)
  if (available && (!open || proofCurrent(store, open)))
    return {
      state: 'completed',
      message: 'The approved scope is available. Subtitle verification remains separate.',
    }
  if (available && (['planned', 'failed'].includes(open!.state) || cataloguedProof(open!)))
    return proveCatalogued(store, actor, title, open!)
  return continueSubmission(store, actor, title)
}

const cataloguedProof = (submission: Row) =>
  submission.arr_id == null && ['available', 'nonconforming'].includes(submission.state)

async function proveCatalogued(
  store: Store,
  actor: Profile,
  title: Row,
  submission: Row,
): Promise<JobOutcome> {
  const result = await proveCataloguedFile(store, actor, title, submission)
  checkpoint(store)
  if (result.state === 'available') return { state: 'completed', message: result.message }
  if (result.state === 'nonconforming') {
    store.transaction(() => setState(store, submission.id, 'nonconforming', result.message))
    return review(result.message)
  }
  return result.state === 'waiting' ? waiting(result.message, 30000) : review(result.message)
}

function locallyAvailable(store: Store, actor: Profile, row: Row) {
  const title = titleDto(store, actor, row)
  const scope = approvedScope(store, row.id)
  return (
    scopeAvailability(title.kind, title.episodes, title.available, scope.seasons, title.seasons) ===
    'ready'
  )
}

export function releaseSubmission(
  store: Store,
  admin: () => Profile,
  submissionId: string,
  updatedAt: number,
) {
  ensureArrSchema(store)
  return store.transaction(() => {
    const actor = admin()
    const row =
      store.one('SELECT * FROM arr_submissions WHERE id=?', submissionId) ??
      fail(404, 'This Radarr submission is not available.')
    if (row.resolved_at) return { released: false, submission: submissionView(row) }
    if (row.updated_at !== updatedAt)
      fail(409, 'This Radarr submission changed. Refresh and review it again.')
    if (row.state === 'submitting' && Number(row.claim_until) > Date.now())
      fail(409, 'Lantern is adding this film to Radarr right now. Try again shortly.')
    const now = Date.now()
    store.run(
      "UPDATE arr_submissions SET resolved_at=?,resolved_by=?,resolution='released',claim_owner=NULL,claim_until=0,updated_at=? WHERE id=?",
      now,
      actor.id,
      now,
      row.id,
    )
    submissionEvent(
      store,
      row.id,
      'released',
      'An administrator released this film from Radarr routing. Radarr and its files were not changed.',
      { previousState: row.state },
    )
    return {
      released: true,
      submission: submissionView(store.one('SELECT * FROM arr_submissions WHERE id=?', row.id)!),
    }
  })
}
