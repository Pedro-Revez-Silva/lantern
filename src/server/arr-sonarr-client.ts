import { z } from 'zod'
import { bounded } from './acquisition-connectors.ts'
import type { ArrTargetConfig } from './arr-config.ts'
import {
  formatSchema,
  int,
  profileSchema,
  read,
  refusedBeforeSending,
  rootSchema,
  send,
  statusSchema,
  tagSchema,
} from './arr-client.ts'
import type { Store } from './store.ts'

const seasonSchema = z.object({ seasonNumber: int, monitored: z.boolean() }).passthrough()

const seriesSchema = z.object({
  id: int,
  tvdbId: int,
  tmdbId: int.nullish(),
  title: z.string().max(500).nullish(),
  monitored: z.boolean(),
  monitorNewItems: z.string().max(40).nullish(),
  qualityProfileId: int,
  seriesType: z.string().max(40),
  seasonFolder: z.boolean().nullish(),
  path: z.string().max(4096).nullish(),
  tags: z.array(int).max(200).nullish(),
  seasons: z.array(seasonSchema).max(500),
  addOptions: z.unknown().nullish(),
})

const lookupSchema = z.object({
  tvdbId: int,
  tmdbId: int.nullish(),
  title: z.string().max(500),
  seriesType: z.string().max(40).nullish(),
  seasons: z.array(seasonSchema).max(500),
  id: int.nullish(),
})

const episodeSchema = z.object({
  id: int,
  seriesId: int,
  tvdbId: int,
  episodeFileId: int,
  seasonNumber: int,
  episodeNumber: int,
  airDateUtc: z.string().max(40).nullish(),
  lastSearchTime: z.string().max(40).nullish(),
  hasFile: z.boolean(),
  monitored: z.boolean(),
})

const queueSchema = z.object({
  records: z
    .array(
      z.object({
        seriesId: int.nullish(),
        episodeId: int.nullish(),
        size: z.number().nullish(),
        sizeleft: z.number().nullish(),
        status: z.string().max(40).nullish(),
        trackedDownloadState: z.string().max(40).nullish(),
        trackedDownloadStatus: z.string().max(40).nullish(),
      }),
    )
    .max(1000),
})

const episodeFileSchema = z.object({
  id: int,
  seriesId: int,
  seasonNumber: int,
  path: z.string().min(1).max(4096),
  size: z.number().int().nonnegative(),
})

const commandSchema = z.object({
  id: int,
  name: z.string().max(100),
  status: z.string().max(40).nullish(),
  body: z
    .object({ episodeIds: z.array(int).max(1000).nullish() })
    .passthrough()
    .nullish(),
})

export type SonarrSeries = z.infer<typeof seriesSchema>
export type SonarrLookup = z.infer<typeof lookupSchema>
export type SonarrEpisode = z.infer<typeof episodeSchema>
export type SonarrQueueRecord = z.infer<typeof queueSchema>['records'][number]
export type SonarrEpisodeFile = z.infer<typeof episodeFileSchema>
export type SonarrCommand = z.infer<typeof commandSchema>

export type SonarrAddBody = {
  tvdbId: number
  title: string
  qualityProfileId: number
  rootFolderPath: string
  seasonFolder: boolean
  seriesType: 'standard'
  monitored: true
  monitorNewItems: 'none'
  tags: number[]
  seasons: { seasonNumber: number; monitored: false }[]
  addOptions: {
    monitor: 'skip'
    searchForMissingEpisodes: false
    searchForCutoffUnmetEpisodes: false
  }
}

export type WriteOutcome<T> =
  | { kind: 'created'; value: T }
  | { kind: 'exists' }
  | { kind: 'rejected' }
  | { kind: 'not-sent' }
  | { kind: 'unknown' }

async function write<T>(
  store: Store,
  target: ArrTargetConfig,
  key: string,
  path: string,
  method: 'POST' | 'PUT',
  body: unknown,
  accept: { status: number; parse: (value: unknown) => T | null; exists?: RegExp },
): Promise<WriteOutcome<T>> {
  const sent = await send(store, target, key, path, { method, body: JSON.stringify(body) })
  if ('error' in sent) return { kind: refusedBeforeSending(sent.error) ? 'not-sent' : 'unknown' }
  const { response } = sent
  let text = ''
  try {
    text = (await bounded(response, 4194304)).toString()
  } catch {
    return {
      kind: response.status === accept.status || response.status >= 500 ? 'unknown' : 'rejected',
    }
  }
  if (response.status === accept.status) {
    try {
      const value = accept.parse(JSON.parse(text))
      if (value != null) return { kind: 'created', value }
    } catch {}
    return { kind: 'unknown' }
  }
  if (response.status === 400) {
    try {
      const errors = JSON.parse(text)
      if (
        accept.exists &&
        Array.isArray(errors) &&
        errors.some(
          (e) => typeof e?.errorMessage === 'string' && accept.exists!.test(e.errorMessage),
        )
      )
        return { kind: 'exists' }
    } catch {}
    return { kind: 'rejected' }
  }
  if ([401, 403, 404, 405, 409, 415, 422].includes(response.status)) return { kind: 'rejected' }
  return { kind: 'unknown' }
}

export const sonarr = {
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
  seriesByTvdb: (store: Store, target: ArrTargetConfig, tvdbId: number) =>
    read(store, target, `api/v3/series?tvdbId=${tvdbId}`, z.array(seriesSchema).max(20)),
  lookup: (store: Store, target: ArrTargetConfig, tvdbId: number) =>
    read(
      store,
      target,
      `api/v3/series/lookup?term=${encodeURIComponent(`tvdb:${tvdbId}`)}`,
      z.array(lookupSchema).max(20),
    ),
  episodes: (store: Store, target: ArrTargetConfig, seriesId: number) =>
    read(store, target, `api/v3/episode?seriesId=${seriesId}`, z.array(episodeSchema).max(5000)),
  queue: (store: Store, target: ArrTargetConfig, seriesId: number) =>
    read(
      store,
      target,
      `api/v3/queue?seriesIds=${seriesId}&pageSize=1000&includeUnknownSeriesItems=false`,
      queueSchema,
    ),
  episodeFiles: (store: Store, target: ArrTargetConfig, seriesId: number) =>
    read(
      store,
      target,
      `api/v3/episodefile?seriesId=${seriesId}`,
      z.array(episodeFileSchema).max(5000),
    ),
  commands: (store: Store, target: ArrTargetConfig) =>
    read(store, target, 'api/v3/command', z.array(commandSchema).max(1000)),
  addSeries: (store: Store, target: ArrTargetConfig, key: string, body: SonarrAddBody) =>
    write(store, target, key, 'api/v3/series', 'POST', body, {
      status: 201,
      parse: (value) => {
        const series = seriesSchema.safeParse(value)
        return series.success && series.data.tvdbId === body.tvdbId ? series.data : null
      },
      exists: /already been added/i,
    }),
  monitorEpisodes: (store: Store, target: ArrTargetConfig, key: string, episodeIds: number[]) =>
    write(
      store,
      target,
      key,
      'api/v3/episode/monitor',
      'PUT',
      { episodeIds, monitored: true },
      {
        status: 202,
        parse: (value) => {
          const episodes = z.array(episodeSchema).max(5000).safeParse(value)
          return episodes.success ? episodes.data : null
        },
      },
    ),
  searchEpisodes: (store: Store, target: ArrTargetConfig, key: string, episodeIds: number[]) =>
    write(
      store,
      target,
      key,
      'api/v3/command',
      'POST',
      { name: 'EpisodeSearch', episodeIds },
      {
        status: 201,
        parse: (value) => {
          const command = commandSchema.safeParse(value)
          return command.success && command.data.name === 'EpisodeSearch' ? command.data : null
        },
      },
    ),
}
