import type { TestContext } from 'node:test'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { id, type Row } from '../../src/server/store.ts'
import { updateAcquisitionPolicy } from '../../src/server/acquisition-policy.ts'
import { arrFixture, profile } from './arr-fixture.ts'

const run = promisify(execFile)
export const SONARR_KEY = 'fixturesonarrkey0123456789abcdef'
export const SERIES = { tmdb: 5001, tvdb: 7001 }
const DAY = 86400000

export type CatalogueEpisode = {
  seasonNumber: number
  episodeNumber: number
  tvdbId: number
  airDateUtc: string | null
}

export type FakeEpisode = CatalogueEpisode & {
  id: number
  seriesId: number
  episodeFileId: number
  monitored: boolean
  lastSearchTime: string | null
}

type Mode = 'ok' | 'drop-after-commit' | 'error-before-commit' | 'reject'

export function catalogue() {
  const past = new Date(Date.now() - 30 * DAY).toISOString()
  const future = new Date(Date.now() + 30 * DAY).toISOString()
  return {
    tvdbId: SERIES.tvdb,
    tmdbId: SERIES.tmdb as number | null,
    title: 'Pioneers',
    seriesType: 'standard',
    seasons: [0, 1, 2],
    episodes: [
      { seasonNumber: 0, episodeNumber: 1, tvdbId: 70001, airDateUtc: past },
      { seasonNumber: 1, episodeNumber: 1, tvdbId: 70011, airDateUtc: past },
      { seasonNumber: 1, episodeNumber: 2, tvdbId: 70012, airDateUtc: past },
      { seasonNumber: 1, episodeNumber: 3, tvdbId: 70013, airDateUtc: past },
      { seasonNumber: 2, episodeNumber: 1, tvdbId: 70021, airDateUtc: past },
      { seasonNumber: 2, episodeNumber: 2, tvdbId: 70022, airDateUtc: future },
    ] as CatalogueEpisode[],
  }
}

export function tmdbEpisodes() {
  return new Map<string, unknown>([
    ['1x1', 70011],
    ['1x2', 70012],
    ['1x3', 70013],
    ['2x1', 70021],
    ['2x2', 70022],
  ])
}

export async function sonarrFixture(
  t: TestContext,
  setup: { remoteRoot?: string; pathMaps?: unknown; extraOptions?: Row } = {},
) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'sonarr-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const shows = join(root, 'shows')
  await mkdir(shows, { recursive: true })
  const keyFile = join(root, 'sonarr.key')
  await writeFile(keyFile, `${SONARR_KEY}\n`, { mode: 0o600 })
  const sonarrRoot = setup.remoteRoot ?? shows

  const sonarr = {
    version: '4.0.20.3014',
    appName: 'Sonarr',
    profiles: [
      profile(),
      profile({ id: 2, name: 'Any upgrades', upgradeAllowed: true }),
      profile({ id: 3, name: 'Original required', minFormatScore: 10 }),
    ] as Row[],
    roots: [{ id: 1, path: sonarrRoot, accessible: true, freeSpace: 1 }] as Row[],
    tags: [{ id: 1, label: 'lantern' }] as Row[],
    formats: [
      {
        id: 1,
        name: 'Original audio',
        specifications: [
          {
            name: 'Original language',
            implementation: 'LanguageSpecification',
            negate: false,
            required: true,
            fields: [
              { name: 'value', value: -2 },
              { name: 'exceptLanguage', value: false },
            ],
          },
        ],
      },
    ] as Row[],
    catalogue: catalogue(),
    series: [] as Row[],
    episodes: [] as FakeEpisode[],
    files: [] as Row[],
    queue: [] as Row[],
    commands: [] as Row[],
    searched: [] as { command: string; episodeIds: number[] }[],
    monitorChanges: [] as { episodeId: number; monitored: boolean; by: string }[],
    pendingRefresh: [] as { seriesId: number; after: number }[],
    refreshAfter: 2,
    nextId: 100,
    nextEpisodeId: 1000,
    nextCommandId: 500,
    calls: [] as string[],
    bodies: [] as { call: string; body: Row }[],
    addMode: 'ok' as Mode,
    monitorMode: 'ok' as Mode,
    searchMode: 'ok' as Mode,
    onRequest: null as null | ((call: string) => void | Promise<void>),
    down: false,
  }

  const seriesResource = (s: Row) => {
    const { rootFolderPath: _, ...rest } = s
    return rest
  }
  const episodeResource = (e: FakeEpisode) => ({ ...e, hasFile: e.episodeFileId > 0 })
  const aired = (e: FakeEpisode) => !!e.airDateUtc && Date.parse(e.airDateUtc) <= Date.now()

  function setMonitored(episode: FakeEpisode, monitored: boolean, by: string) {
    if (episode.monitored === monitored) return
    episode.monitored = monitored
    sonarr.monitorChanges.push({ episodeId: episode.id, monitored, by })
  }

  function search(command: string, episodes: FakeEpisode[]) {
    const now = new Date().toISOString()
    for (const e of episodes) e.lastSearchTime = now
    sonarr.searched.push({ command, episodeIds: episodes.map((e) => e.id) })
  }

  function refresh(seriesId: number) {
    const series = sonarr.series.find((s) => s.id === seriesId)
    if (!series) return
    const info = sonarr.catalogue
    const seasons = [...new Set(info.seasons)].map((seasonNumber) => {
      const existing = series.seasons.find((s: Row) => s.seasonNumber === seasonNumber)
      if (existing) return { seasonNumber, monitored: existing.monitored }
      if (seasonNumber === 0) return { seasonNumber, monitored: false }
      return { seasonNumber, monitored: series.monitorNewItems === 'all' }
    })
    series.seasons = seasons
    const added: FakeEpisode[] = []
    for (const source of info.episodes) {
      const existing = sonarr.episodes.find(
        (e) =>
          e.seriesId === seriesId &&
          e.seasonNumber === source.seasonNumber &&
          e.episodeNumber === source.episodeNumber,
      )
      if (existing) {
        existing.tvdbId = source.tvdbId
        existing.airDateUtc = source.airDateUtc
        continue
      }
      const season = seasons.find((s) => s.seasonNumber === source.seasonNumber)
      const monitored =
        source.episodeNumber === 0 && source.seasonNumber !== 1
          ? false
          : season == null || season.monitored
      const episode: FakeEpisode = {
        ...source,
        id: sonarr.nextEpisodeId++,
        seriesId,
        episodeFileId: 0,
        monitored,
        lastSearchTime: null,
      }
      sonarr.episodes.push(episode)
      if (monitored) sonarr.monitorChanges.push({ episodeId: episode.id, monitored, by: 'refresh' })
      added.push(episode)
    }
    scanned(series, added)
  }

  function scanned(series: Row, added: FakeEpisode[]) {
    const options = series.addOptions
    const own = sonarr.episodes.filter((e) => e.seriesId === series.id)
    if (!options) {
      const fresh = added.filter((e) => e.monitored && aired(e) && e.episodeFileId === 0)
      if (fresh.length) search('EpisodeRefreshedSearch', fresh)
      return
    }
    if (options.monitor === 'all')
      for (const e of own) setMonitored(e, e.seasonNumber > 0, 'add-options')
    else if (options.monitor !== 'skip' && options.monitor !== undefined)
      throw new Error(`The fixture does not model monitor=${options.monitor}.`)
    if (options.searchForMissingEpisodes && options.searchForCutoffUnmetEpisodes)
      search(
        'SeriesSearch',
        own.filter((e) => e.monitored),
      )
    else if (options.searchForMissingEpisodes)
      search(
        'MissingEpisodeSearch',
        own.filter((e) => e.monitored && e.episodeFileId === 0 && aired(e)),
      )
    else if (options.searchForCutoffUnmetEpisodes)
      search(
        'CutoffUnmetEpisodeSearch',
        own.filter((e) => e.monitored && e.episodeFileId > 0),
      )
    series.addOptions = null
  }

  function settleRefreshes() {
    for (const pending of [...sonarr.pendingRefresh]) {
      pending.after--
      if (pending.after <= 0) {
        sonarr.pendingRefresh.splice(sonarr.pendingRefresh.indexOf(pending), 1)
        refresh(pending.seriesId)
      }
    }
  }

  const send = (res: ServerResponse, status: number, value: unknown) => {
    res.statusCode = status
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(JSON.stringify(value))
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, 'http://sonarr.fixture')
    const call = `${req.method} ${url.pathname}${url.search}`
    sonarr.calls.push(call)
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    if (req.headers['x-api-key'] !== SONARR_KEY) return send(res, 401, { error: 'Unauthorized' })
    if (sonarr.down) return send(res, 503, { message: 'Service Unavailable' })
    await sonarr.onRequest?.(call)
    settleRefreshes()
    const path = url.pathname
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null
    if (body) sonarr.bodies.push({ call, body })
    if (req.method === 'GET' && path === '/api/v3/system/status')
      return send(res, 200, {
        appName: sonarr.appName,
        instanceName: 'Sonarr',
        version: sonarr.version,
        urlBase: '',
        isProduction: true,
      })
    if (req.method === 'GET' && path === '/api/v3/qualityprofile')
      return send(res, 200, sonarr.profiles)
    if (req.method === 'GET' && path === '/api/v3/rootfolder') return send(res, 200, sonarr.roots)
    if (req.method === 'GET' && path === '/api/v3/tag') return send(res, 200, sonarr.tags)
    if (req.method === 'GET' && path === '/api/v3/customformat')
      return send(res, 200, sonarr.formats)
    if (req.method === 'GET' && path === '/api/v3/series') {
      const tvdbId = Number(url.searchParams.get('tvdbId'))
      return send(res, 200, sonarr.series.filter((s) => s.tvdbId === tvdbId).map(seriesResource))
    }
    if (req.method === 'GET' && path === '/api/v3/series/lookup') {
      const term = url.searchParams.get('term') ?? ''
      const info = sonarr.catalogue
      if (term !== `tvdb:${info.tvdbId}`) return send(res, 200, [])
      const existing = sonarr.series.find((s) => s.tvdbId === info.tvdbId)
      return send(res, 200, [
        {
          ...(existing ? { id: existing.id } : {}),
          tvdbId: info.tvdbId,
          tmdbId: info.tmdbId ?? 0,
          title: info.title,
          seriesType: info.seriesType,
          seasons: [...new Set(info.seasons)].map((seasonNumber) => ({
            seasonNumber,
            monitored: seasonNumber > 0,
          })),
        },
      ])
    }
    if (req.method === 'GET' && path === '/api/v3/episode') {
      const seriesId = Number(url.searchParams.get('seriesId'))
      return send(
        res,
        200,
        sonarr.episodes.filter((e) => e.seriesId === seriesId).map(episodeResource),
      )
    }
    if (req.method === 'GET' && path === '/api/v3/episodefile') {
      const seriesId = Number(url.searchParams.get('seriesId'))
      return send(
        res,
        200,
        sonarr.files.filter((f) => f.seriesId === seriesId),
      )
    }
    if (req.method === 'GET' && path === '/api/v3/queue') {
      const ids = url.searchParams.getAll('seriesIds').map(Number)
      const records = sonarr.queue.filter((q) => ids.includes(q.seriesId))
      return send(res, 200, { page: 1, pageSize: 1000, totalRecords: records.length, records })
    }
    if (req.method === 'GET' && path === '/api/v3/command') return send(res, 200, sonarr.commands)
    if (req.method === 'POST' && path === '/api/v3/series') {
      if (sonarr.addMode === 'reject')
        return send(res, 400, [
          { propertyName: 'RootFolderPath', errorMessage: 'Invalid Path', severity: 'error' },
        ])
      if (sonarr.addMode === 'error-before-commit') return send(res, 503, { message: 'busy' })
      if (sonarr.series.some((s) => s.tvdbId === body.tvdbId))
        return send(res, 400, [
          {
            propertyName: 'TvdbId',
            errorMessage: 'This series has already been added',
            attemptedValue: body.tvdbId,
            severity: 'error',
            errorCode: 'SeriesExistsValidator',
          },
        ])
      const supplied = Array.isArray(body.seasons) && body.seasons.length ? body.seasons : null
      const series = {
        id: sonarr.nextId++,
        tvdbId: body.tvdbId,
        tmdbId: sonarr.catalogue.tmdbId ?? 0,
        title: body.title,
        monitored: body.monitored,
        monitorNewItems: body.monitorNewItems ?? 'all',
        qualityProfileId: body.qualityProfileId,
        seriesType: body.seriesType ?? 'standard',
        seasonFolder: body.seasonFolder,
        rootFolderPath: body.rootFolderPath,
        path: join(body.rootFolderPath, body.title),
        tags: body.tags,
        seasons: (
          supplied ??
          [...new Set(sonarr.catalogue.seasons)].map((seasonNumber) => ({
            seasonNumber,
            monitored: seasonNumber > 0,
          }))
        ).map((s: Row) => ({ seasonNumber: s.seasonNumber, monitored: !!s.monitored })),
        addOptions: body.addOptions ?? null,
      }
      sonarr.series.push(series)
      sonarr.pendingRefresh.push({ seriesId: series.id, after: sonarr.refreshAfter })
      if (sonarr.addMode === 'drop-after-commit') return void res.socket?.destroy()
      return send(res, 201, seriesResource(series))
    }
    if (req.method === 'PUT' && path === '/api/v3/episode/monitor') {
      if (sonarr.monitorMode === 'reject')
        return send(res, 400, [{ propertyName: 'EpisodeIds', errorMessage: 'Invalid' }])
      if (sonarr.monitorMode === 'error-before-commit') return send(res, 503, { message: 'busy' })
      const ids: number[] = body.episodeIds
      const episodes = sonarr.episodes.filter((e) => ids.includes(e.id))
      for (const e of episodes) setMonitored(e, !!body.monitored, 'lantern')
      if (sonarr.monitorMode === 'drop-after-commit') return void res.socket?.destroy()
      return send(res, 202, episodes.map(episodeResource))
    }
    if (req.method === 'POST' && path === '/api/v3/command') {
      if (sonarr.searchMode === 'reject')
        return send(res, 400, [{ propertyName: 'Name', errorMessage: 'Invalid' }])
      if (sonarr.searchMode === 'error-before-commit') return send(res, 503, { message: 'busy' })
      if (body.name !== 'EpisodeSearch') return send(res, 400, [{ errorMessage: 'Unexpected' }])
      const ids: number[] = body.episodeIds
      search(
        'EpisodeSearch',
        sonarr.episodes.filter((e) => ids.includes(e.id)),
      )
      const command = {
        id: sonarr.nextCommandId++,
        name: 'EpisodeSearch',
        commandName: 'Episode Search',
        body: { episodeIds: ids, sendUpdatesToClient: true },
        status: 'completed',
      }
      sonarr.commands.push(command)
      if (sonarr.searchMode === 'drop-after-commit') return void res.socket?.destroy()
      return send(res, 201, command)
    }
    return send(res, 404, { message: 'NotFound' })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  )
  const port = (server.address() as { port: number }).port

  const tmdb = { episodes: tmdbEpisodes(), calls: [] as string[], down: false }
  const metadata = createServer((req, res) => {
    const url = new URL(req.url!, 'http://tmdb.fixture')
    tmdb.calls.push(url.pathname)
    const match = url.pathname.match(
      /^\/3\/tv\/(\d+)\/season\/(\d+)\/episode\/(\d+)\/external_ids$/,
    )
    if (tmdb.down) return send(res, 503, { status_message: 'down' })
    if (!match || Number(match[1]) !== SERIES.tmdb)
      return send(res, 404, { status_message: 'not found' })
    const key = `${match[2]}x${match[3]}`
    if (!tmdb.episodes.has(key)) return send(res, 404, { status_message: 'not found' })
    return send(res, 200, { id: 9000 + Number(match[3]), tvdb_id: tmdb.episodes.get(key) })
  })
  await new Promise<void>((r) => metadata.listen(0, '127.0.0.1', r))
  t.after(
    () =>
      new Promise<void>((r) => {
        metadata.closeAllConnections()
        metadata.close(() => r())
      }),
  )
  const tmdbPort = (metadata.address() as { port: number }).port

  const f = await arrFixture(t, {
    ...(setup.pathMaps === undefined ? {} : { pathMaps: setup.pathMaps }),
    extraLibraries: [{ id: 'shows', name: 'Shows', path: shows, kind: 'series' }],
    extraTargets: [
      { id: 'sonarr', app: 'sonarr', url: `http://127.0.0.1:${port}/`, apiKeyFile: keyFile },
    ],
    extraOptions: {
      metadataToken: 'fixture-metadata-token',
      metadataBaseUrl: `http://127.0.0.1:${tmdbPort}/3/`,
      ...(setup.extraOptions ?? {}),
    },
  })

  const seedSeries = (
    titleId = 'pioneers',
    seasons: Record<number, number> = { 1: 3, 2: 2 },
    externalIds: Row = { tmdb: SERIES.tmdb, tvdb: SERIES.tvdb },
  ) => {
    const store = f.store
    store.run(
      "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,?,'series',2020,12,?)",
      titleId,
      'Pioneers',
      JSON.stringify(externalIds),
    )
    store.run(
      "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,'series',?)",
      titleId,
      Number(externalIds.tmdb) || SERIES.tmdb,
      JSON.stringify({ originalLanguage: 'en' }),
    )
    for (const [number, count] of Object.entries(seasons)) {
      store.run(
        'INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES (?,?,?,?,1)',
        titleId,
        Number(number),
        `Season ${number}`,
        count,
      )
      for (let episode = 1; episode <= count; episode++)
        store.run(
          'INSERT INTO episodes (id,title_id,season,number,name) VALUES (?,?,?,?,?)',
          `${titleId}-s${number}e${episode}`,
          titleId,
          Number(number),
          episode,
          `Episode ${episode}`,
        )
    }
    updateAcquisitionPolicy(store, store.one('SELECT * FROM titles WHERE id=?', titleId)!, {
      audioMode: 'auto',
      originalLanguage: 'en',
      minHeight: 0,
      maxHeight: null,
      note: '',
    })
  }

  const translation = (overrides: Row = {}) => ({
    targetId: 'sonarr',
    kind: 'series',
    tier: 'standard',
    qualityProfileId: 3,
    rootFolderPath: sonarrRoot,
    tags: [1],
    seasonFolder: true,
    searchMissing: true,
    audio: { original: { customFormatId: 1 } },
    ...overrides,
  })
  const enableSeriesRoute = async (overrides: Row = {}) => {
    const review = await f.call('manage/arr/routes/review', 'POST', {
      translation: translation(overrides),
    })
    if (review.status !== 200) return review
    return f.call('manage/arr/routes/confirm', 'POST', {
      translation: translation(overrides),
      digest: review.body.review.digest,
      acknowledge: true,
    })
  }
  const approveSeasons = (titleId: string, seasons: number[] | null, profileId = f.owner) => {
    const interest = id()
    f.store.run(
      'INSERT INTO interests (id,profile_id,title_id) VALUES (?,?,?)',
      interest,
      profileId,
      titleId,
    )
    f.store.run(
      "INSERT INTO request_decisions (interest_id,state,seasons) VALUES (?,'approved',?)",
      interest,
      JSON.stringify(seasons),
    )
    return interest
  }
  const seriesSubmission = (titleId = 'pioneers') =>
    f.store.one(
      'SELECT * FROM arr_series_submissions WHERE title_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1',
      titleId,
    )
  const writes = () => sonarr.calls.filter((c) => !c.startsWith('GET '))
  const byCoordinate = (season: number, number: number, seriesId?: number) =>
    sonarr.episodes.find(
      (e) =>
        e.seasonNumber === season &&
        e.episodeNumber === number &&
        (seriesId == null || e.seriesId === seriesId),
    )!
  const monitoredCoordinates = () =>
    sonarr.episodes
      .filter((e) => e.monitored)
      .map((e) => `${e.seasonNumber}x${e.episodeNumber}`)
      .sort()
  const searchedCoordinates = () =>
    sonarr.searched.map((s) => ({
      command: s.command,
      episodes: s.episodeIds
        .map((i) => sonarr.episodes.find((e) => e.id === i)!)
        .map((e) => `${e.seasonNumber}x${e.episodeNumber}`)
        .sort(),
    }))
  const existingSeries = (overrides: Row = {}, monitoredSeasons: number[] = []) => {
    const series = {
      id: sonarr.nextId++,
      tvdbId: SERIES.tvdb,
      tmdbId: SERIES.tmdb,
      title: 'Pioneers',
      monitored: true,
      monitorNewItems: 'none',
      qualityProfileId: 3,
      seriesType: 'standard',
      seasonFolder: true,
      rootFolderPath: sonarrRoot,
      path: join(sonarrRoot, 'Pioneers'),
      tags: [],
      seasons: [...new Set(sonarr.catalogue.seasons)].map((seasonNumber) => ({
        seasonNumber,
        monitored: monitoredSeasons.includes(seasonNumber),
      })),
      addOptions: null,
      ...overrides,
    }
    sonarr.series.push(series)
    refresh(series.id)
    sonarr.monitorChanges.length = 0
    sonarr.searched.length = 0
    return series
  }
  const video = async (relative: string, language = 'eng', size = '1280x720') => {
    const path = join(shows, relative)
    await mkdir(resolve(path, '..'), { recursive: true })
    await run('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=c=black:s=${size}:d=0.5`,
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo',
      '-t',
      '0.5',
      '-c:v',
      'libx264',
      '-threads',
      '1',
      '-c:a',
      'aac',
      '-metadata:s:a:0',
      `language=${language}`,
      '-y',
      path,
    ])
    return { path, size: (await stat(path)).size }
  }
  const importFile = (
    seriesId: number,
    coordinates: [number, number][],
    file: { path: string; size: number },
    remotePath = file.path,
  ) => {
    const record = {
      id: sonarr.files.length + 1,
      seriesId,
      seasonNumber: coordinates[0][0],
      path: remotePath,
      size: file.size,
    }
    sonarr.files.push(record)
    for (const [season, number] of coordinates)
      byCoordinate(season, number, seriesId).episodeFileId = record.id
    return record
  }
  return {
    ...f,
    get store() {
      return f.store
    },
    sonarr,
    tmdb,
    shows,
    sonarrRoot,
    keyFile,
    seedSeries,
    translation: translation,
    movieTranslation: f.translation,
    enableSeriesRoute,
    approveSeasons,
    seriesSubmission,
    writes,
    byCoordinate,
    monitoredCoordinates,
    searchedCoordinates,
    existingSeries,
    refresh,
    video,
    importFile,
  }
}
