import { z } from 'zod'
import { bounded } from './acquisition-connectors.ts'
import { checkpoint, executionSignal } from './execution.ts'
import { arrKey, type ArrTargetConfig } from './arr-config.ts'
import { fail, HttpError, type Store } from './store.ts'

const APP_NAME = { radarr: 'Radarr', sonarr: 'Sonarr' } as const
const readFailed = (target: ArrTargetConfig) =>
  `${APP_NAME[target.app]} could not answer this read. Try again shortly.`
const unreachable = (target: ArrTargetConfig) =>
  `${APP_NAME[target.app]} could not be reached. Nothing was changed.`
const unexpected = (target: ArrTargetConfig) =>
  `${APP_NAME[target.app]} returned an unexpected answer.`

export const int = z.number().int()
export const statusSchema = z.object({
  appName: z.string(),
  instanceName: z.string().nullish(),
  version: z.string(),
  urlBase: z.string().nullish(),
})
const qualitySchema = z.object({ resolution: z.number().int().nullish() }).passthrough()
const itemSchema: z.ZodType<{
  allowed?: boolean | null
  quality?: { resolution?: number | null } | null
  items?: unknown[] | null
}> = z.lazy(() =>
  z.object({
    allowed: z.boolean().nullish(),
    quality: qualitySchema.nullish(),
    items: z.array(itemSchema).nullish(),
  }),
)
export const profileSchema = z.object({
  id: int,
  name: z.string(),
  upgradeAllowed: z.boolean(),
  cutoff: int.nullish(),
  minFormatScore: int.nullish(),
  cutoffFormatScore: int.nullish(),
  items: z.array(itemSchema).max(200),
  formatItems: z
    .array(z.object({ format: int, score: int }))
    .max(500)
    .nullish(),
  language: z.object({ id: int }).passthrough().nullish(),
})
export const rootSchema = z.object({ id: int, path: z.string().min(1).max(4096) })
export const tagSchema = z.object({ id: int, label: z.string().max(200) })
export const formatSchema = z.object({
  id: int,
  name: z.string().max(200),
  specifications: z
    .array(
      z.object({
        implementation: z.string().max(100),
        negate: z.boolean(),
        required: z.boolean(),
        fields: z
          .array(z.object({ name: z.string().max(100), value: z.unknown() }))
          .max(20)
          .nullish(),
      }),
    )
    .max(50),
})
const movieSchema = z.object({
  id: int,
  tmdbId: int,
  title: z.string().max(500).nullish(),
  monitored: z.boolean(),
  hasFile: z.boolean().nullish(),
  qualityProfileId: int,
  rootFolderPath: z.string().max(4096).nullish(),
  path: z.string().max(4096).nullish(),
  tags: z.array(int).max(200).nullish(),
})
export const queueSchema = z.object({
  records: z
    .array(
      z.object({
        movieId: int.nullish(),
        size: z.number().nullish(),
        sizeleft: z.number().nullish(),
        status: z.string().max(40).nullish(),
        trackedDownloadState: z.string().max(40).nullish(),
        trackedDownloadStatus: z.string().max(40).nullish(),
      }),
    )
    .max(200),
})
const movieFileSchema = z.object({
  id: int,
  movieId: int,
  path: z.string().min(1).max(4096),
  size: z.number().int().nonnegative(),
})

export type RadarrStatus = z.infer<typeof statusSchema>
export type RadarrProfile = z.infer<typeof profileSchema>
export type RadarrRoot = z.infer<typeof rootSchema>
export type RadarrTag = z.infer<typeof tagSchema>
export type RadarrFormat = z.infer<typeof formatSchema>
export type RadarrMovie = z.infer<typeof movieSchema>
export type RadarrQueueRecord = z.infer<typeof queueSchema>['records'][number]
export type RadarrMovieFile = z.infer<typeof movieFileSchema>

export type RadarrAddBody = {
  tmdbId: number
  title: string
  year: number
  qualityProfileId: number
  rootFolderPath: string
  minimumAvailability: string
  monitored: true
  tags: number[]
  addOptions: { monitor: 'movieOnly'; searchForMovie: boolean }
}

export type AddOutcome =
  | { kind: 'created'; movie: RadarrMovie }
  | { kind: 'exists' }
  | { kind: 'rejected' }
  | { kind: 'not-sent' }
  | { kind: 'unknown' }

export type Sent = { response: Response } | { error: unknown }

export async function send(
  store: Store,
  target: ArrTargetConfig,
  key: string,
  path: string,
  init: { method: 'GET' | 'POST' | 'PUT'; body?: string },
): Promise<Sent> {
  checkpoint(store)
  try {
    const response = await fetch(new URL(path, target.base), {
      method: init.method,
      headers: {
        'X-Api-Key': key,
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.body ? { body: init.body } : {}),
      redirect: 'manual',
      signal: executionSignal(store, 15000),
    })
    return { response }
  } catch (error) {
    return { error }
  }
}

export function refusedBeforeSending(error: unknown) {
  const code = (error as { cause?: { code?: string } })?.cause?.code
  return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN'
}

export async function read<T>(
  store: Store,
  target: ArrTargetConfig,
  path: string,
  schema: z.ZodType<T>,
): Promise<T> {
  const key = arrKey(target)
  const sent = await send(store, target, key, path, { method: 'GET' })
  if ('error' in sent) return fail(502, unreachable(target))
  const { response } = sent
  if (!response.ok) {
    await response.body?.cancel()
    return fail(502, readFailed(target))
  }
  try {
    const parsed = schema.safeParse(JSON.parse((await bounded(response, 4194304)).toString()))
    if (!parsed.success) return fail(502, unexpected(target))
    return parsed.data
  } catch (error) {
    if (error instanceof HttpError) throw error
    return fail(502, unexpected(target))
  }
}

export const radarr = {
  status: (store: Store, target: ArrTargetConfig) =>
    read(store, target, 'api/v3/system/status', statusSchema),
  qualityProfiles: (store: Store, target: ArrTargetConfig) =>
    read(store, target, 'api/v3/qualityprofile', z.array(profileSchema).max(200)),
  rootFolders: (store: Store, target: ArrTargetConfig) =>
    read(store, target, 'api/v3/rootfolder', z.array(rootSchema).max(100)),
  tags: (store: Store, target: ArrTargetConfig) =>
    read(store, target, 'api/v3/tag', z.array(tagSchema).max(1000)),
  customFormats: (store: Store, target: ArrTargetConfig) =>
    read(store, target, 'api/v3/customformat', z.array(formatSchema).max(1000)),
  moviesByTmdb: (store: Store, target: ArrTargetConfig, tmdbId: number) =>
    read(store, target, `api/v3/movie?tmdbId=${tmdbId}`, z.array(movieSchema).max(20)),
  queue: (store: Store, target: ArrTargetConfig, movieId: number) =>
    read(
      store,
      target,
      `api/v3/queue?movieIds=${movieId}&pageSize=50&includeUnknownMovieItems=false`,
      queueSchema,
    ),
  movieFiles: (store: Store, target: ArrTargetConfig, movieId: number) =>
    read(store, target, `api/v3/moviefile?movieId=${movieId}`, z.array(movieFileSchema).max(20)),
  async addMovie(
    store: Store,
    target: ArrTargetConfig,
    key: string,
    body: RadarrAddBody,
  ): Promise<AddOutcome> {
    const sent = await send(store, target, key, 'api/v3/movie', {
      method: 'POST',
      body: JSON.stringify(body),
    })
    if ('error' in sent) return { kind: refusedBeforeSending(sent.error) ? 'not-sent' : 'unknown' }
    const { response } = sent
    let text = ''
    try {
      text = (await bounded(response, 4194304)).toString()
    } catch {
      return {
        kind: response.status === 201 ? 'unknown' : response.status >= 500 ? 'unknown' : 'rejected',
      }
    }
    if (response.status === 201) {
      try {
        const movie = movieSchema.safeParse(JSON.parse(text))
        if (movie.success && movie.data.tmdbId === body.tmdbId)
          return { kind: 'created', movie: movie.data }
      } catch {}
      return { kind: 'unknown' }
    }
    if (response.status === 400) {
      try {
        const errors = JSON.parse(text)
        if (
          Array.isArray(errors) &&
          errors.some(
            (e) =>
              e?.propertyName === 'TmdbId' &&
              typeof e?.errorMessage === 'string' &&
              /already been added/i.test(e.errorMessage),
          )
        )
          return { kind: 'exists' }
      } catch {}
      return { kind: 'rejected' }
    }
    if ([401, 403, 404, 405, 409, 415, 422].includes(response.status)) return { kind: 'rejected' }
    return { kind: 'unknown' }
  },
}
