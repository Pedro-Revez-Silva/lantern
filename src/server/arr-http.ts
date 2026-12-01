import { z } from 'zod'
import {
  ARR_ROUTE_TAG_LIMIT,
  type ArrSeriesTranslationInput,
  type ArrTranslationInput,
} from '../lib/arr.ts'
import type { Profile } from '../lib/types.ts'
import { releaseSeriesSubmission } from './arr-series.ts'
import {
  linkServer,
  refreshSetup,
  reviewSetup,
  setupConfirmation,
  setupStatus,
  unlinkServer,
} from './arr-setup.ts'
import { ensureSeriesSchema } from './arr-series-store.ts'
import {
  disableSeriesRoute,
  enableSeriesRoute,
  observeSeriesTarget,
  reviewSeriesTranslation,
} from './arr-series-targets.ts'
import { ensureArrSchema } from './arr-store.ts'
import { releaseSubmission } from './arr-submissions.ts'
import {
  arrStatus,
  disableRoute,
  enableRoute,
  observeTarget,
  reviewTranslation,
} from './arr-targets.ts'
import { metadataAdministrator } from './metadata-sources.ts'
import { fail, type Store } from './store.ts'

const PATH = 'manage/arr'
const int = z.number().int().nonnegative().max(2147483647)

const originalAudioSchema = z.union([
  z.object({ customFormatId: int }).strict(),
  z.object({ profileLanguage: z.literal('original') }).strict(),
])

const translationSchema = z
  .object({
    targetId: z.string().regex(/^[a-z0-9-]{1,32}$/),
    kind: z.literal('movie'),
    tier: z.literal('standard'),
    qualityProfileId: int,
    rootFolderPath: z.string().min(1).max(4096),
    tags: z.array(int).max(ARR_ROUTE_TAG_LIMIT),
    minimumAvailability: z.enum(['announced', 'inCinemas', 'released']),
    searchOnAdd: z.boolean(),
    audio: z.object({ original: originalAudioSchema.optional() }).strict(),
  })
  .strict()

const seriesTranslationSchema = z
  .object({
    targetId: z.string().regex(/^[a-z0-9-]{1,32}$/),
    kind: z.literal('series'),
    tier: z.literal('standard'),
    qualityProfileId: int,
    rootFolderPath: z.string().min(1).max(4096),
    tags: z.array(int).max(ARR_ROUTE_TAG_LIMIT),
    seasonFolder: z.boolean(),
    searchMissing: z.boolean(),
    audio: z
      .object({
        original: z.object({ customFormatId: int }).strict().optional(),
      })
      .strict(),
  })
  .strict()

const seriesReviewSchema = z.object({ translation: seriesTranslationSchema }).strict()
const seriesConfirmSchema = z
  .object({
    translation: seriesTranslationSchema,
    digest: z.string().regex(/^[a-f0-9]{32}$/),
    acknowledge: z.literal(true),
  })
  .strict()

const isSeries = (raw: unknown) =>
  (raw as { translation?: { kind?: unknown } } | null)?.translation?.kind === 'series'

const reviewSchema = z.object({ translation: translationSchema }).strict()
const confirmSchema = z
  .object({
    translation: translationSchema,
    digest: z.string().regex(/^[a-f0-9]{32}$/),
    acknowledge: z.literal(true),
    acknowledgeUpgradeReplacement: z.boolean().optional(),
  })
  .strict()
const appSchema = z.enum(['radarr', 'sonarr'])
const serverIdSchema = int
const linkSchema = z
  .object({
    app: appSchema,
    serverId: serverIdSchema,
    targetId: z.string().regex(/^[a-z0-9-]{1,32}$/),
    snapshotSha: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
const unlinkSchema = z.object({ app: appSchema, serverId: serverIdSchema }).strict()
const setupReviewSchema = z
  .object({
    app: appSchema,
    serverId: serverIdSchema,
    choice: z
      .object({
        qualityProfileId: int,
        rootFolderPath: z.string().min(1).max(4096),
        tags: z.array(int).max(ARR_ROUTE_TAG_LIMIT),
        audio: z.object({ original: originalAudioSchema.optional() }).strict(),
      })
      .strict()
      .optional(),
  })
  .strict()

const releaseSchema = z
  .object({ acknowledge: z.literal(true), updatedAt: z.number().int().nonnegative() })
  .strict()

function input<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw)
  if (!parsed.success) fail(400, 'This request is not valid.')
  return parsed.data as T
}

export async function routeArr(context: {
  store: Store
  fresh: () => Profile
  method: string
  path: string
  parse: (schema: z.ZodType) => Promise<unknown>
}): Promise<{ status: number; body: unknown } | null> {
  const { store, fresh, method, path, parse } = context
  if (path !== PATH && !path.startsWith(`${PATH}/`)) return null
  if (store.options.nativeArr) fail(503, 'Radarr and Sonarr hand-off is owned by lanternd.')
  const admin = () => metadataAdministrator(store, fresh)
  const parts = path === PATH ? [] : path.slice(PATH.length + 1).split('/')
  const ok = (body: unknown, status = 200) => ({ status, body })
  if (!parts.length && method === 'GET') {
    admin()
    return ok(arrStatus(store))
  }
  if (parts[0] === 'setup' && parts.length === 1 && method === 'GET') {
    admin()
    return ok(setupStatus(store))
  }
  if (parts[0] === 'setup' && parts.length === 2 && method === 'POST') {
    if (parts[1] === 'refresh') {
      input(z.object({}).strict(), await parse(z.unknown()))
      return ok(await refreshSetup(store, admin))
    }
    if (parts[1] === 'link') {
      const body = input(linkSchema, await parse(z.unknown()))
      return ok(await linkServer(store, admin, body))
    }
    if (parts[1] === 'unlink') {
      const body = input(unlinkSchema, await parse(z.unknown()))
      return ok(unlinkServer(store, admin, body))
    }
    if (parts[1] === 'review') {
      const body = input(setupReviewSchema, await parse(z.unknown()))
      return ok({ review: await reviewSetup(store, admin, body) })
    }
  }
  if (parts[0] === 'routes' && parts.length === 2 && parts[1] === 'review' && method === 'POST') {
    const raw = await parse(z.unknown())
    if (isSeries(raw)) {
      const body = input(seriesReviewSchema, raw)
      const actor = admin()
      ensureSeriesSchema(store)
      const observation = await observeSeriesTarget(store, actor, body.translation.targetId)
      const review = reviewSeriesTranslation(
        store,
        observation,
        body.translation as ArrSeriesTranslationInput,
      )
      return ok({
        review: {
          digest: review.digest,
          translation: review.translation,
          qualityProfileName: review.qualityProfileName,
          semantics: review.semantics,
        },
      })
    }
    const body = input(reviewSchema, raw)
    const actor = admin()
    ensureArrSchema(store)
    const observation = await observeTarget(store, actor, body.translation.targetId)
    const review = reviewTranslation(store, observation, body.translation as ArrTranslationInput)
    return ok({
      review: {
        digest: review.digest,
        translation: review.translation,
        qualityProfileName: review.qualityProfileName,
        upgradeAllowed: review.upgradeAllowed,
        requiresUpgradeAcknowledgement: review.requiresUpgradeAcknowledgement,
        semantics: review.semantics,
      },
    })
  }
  if (parts[0] === 'routes' && parts.length === 2 && parts[1] === 'confirm' && method === 'POST') {
    const raw = await parse(z.unknown())
    if (isSeries(raw)) {
      const body = input(seriesConfirmSchema, raw)
      const actor = admin()
      ensureSeriesSchema(store)
      const observation = await observeSeriesTarget(store, actor, body.translation.targetId)
      const review = reviewSeriesTranslation(
        store,
        observation,
        body.translation as ArrSeriesTranslationInput,
      )
      const check =
        review.digest === body.digest
          ? undefined
          : ((await setupConfirmation(store, 'sonarr', body.digest, review)) ??
            fail(
              409,
              'Sonarr or this route changed since it was reviewed. Review the route again.',
            ))
      return ok({ route: enableSeriesRoute(store, admin, observation, review, check) })
    }
    const body = input(confirmSchema, raw)
    const actor = admin()
    ensureArrSchema(store)
    const observation = await observeTarget(store, actor, body.translation.targetId)
    const review = reviewTranslation(store, observation, body.translation as ArrTranslationInput)
    const check =
      review.digest === body.digest
        ? undefined
        : ((await setupConfirmation(store, 'radarr', body.digest, review)) ??
          fail(409, 'Radarr or this route changed since it was reviewed. Review the route again.'))
    return ok({
      route: enableRoute(store, admin, observation, review, check),
    })
  }
  if (
    parts[0] === 'routes' &&
    parts.length === 4 &&
    parts[1] === 'movie' &&
    parts[2] === 'standard' &&
    parts[3] === 'disable' &&
    method === 'POST'
  ) {
    input(z.object({}).strict(), await parse(z.unknown()))
    admin()
    return ok(disableRoute(store, admin))
  }
  if (
    parts[0] === 'routes' &&
    parts.length === 4 &&
    parts[1] === 'series' &&
    parts[2] === 'standard' &&
    parts[3] === 'disable' &&
    method === 'POST'
  ) {
    input(z.object({}).strict(), await parse(z.unknown()))
    admin()
    return ok(disableSeriesRoute(store, admin))
  }
  if (
    parts[0] === 'series-submissions' &&
    parts.length === 3 &&
    parts[2] === 'release' &&
    method === 'POST'
  ) {
    const body = input(releaseSchema, await parse(z.unknown()))
    admin()
    if (!/^[a-f0-9]{32}$/.test(parts[1])) fail(404, 'This Sonarr submission is not available.')
    return ok(releaseSeriesSubmission(store, admin, parts[1], body.updatedAt))
  }
  if (
    parts[0] === 'submissions' &&
    parts.length === 3 &&
    parts[2] === 'release' &&
    method === 'POST'
  ) {
    const body = input(releaseSchema, await parse(z.unknown()))
    admin()
    if (!/^[a-f0-9]{32}$/.test(parts[1])) fail(404, 'This Radarr submission is not available.')
    return ok(releaseSubmission(store, admin, parts[1], body.updatedAt))
  }
  return null
}
