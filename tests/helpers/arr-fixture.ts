import type { TestContext } from 'node:test'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { Store, digest, id, type Row } from '../../src/server/store.ts'
import { attachAccount, createAccount, profileDto, selectProfile } from '../../src/server/domain.ts'
import { updateAcquisitionPolicy } from '../../src/server/acquisition-policy.ts'
import { configureAutomation, BackgroundWorker } from '../../src/server/jobs.ts'
import { handleRequest } from '../../src/server/http.ts'

const run = promisify(execFile)
export const RADARR_KEY = 'fixtureradarrkey0123456789abcdef'
export const TMDB = { sintel: 45745, heat: 949, arrival: 329865 }

export type FakeMovie = Row & { id: number; tmdbId: number }

export function profile(overrides: Row = {}) {
  return {
    id: 1,
    name: 'HD-1080p',
    upgradeAllowed: false,
    cutoff: 7,
    minFormatScore: 0,
    cutoffFormatScore: 0,
    language: { id: 1, name: 'English' },
    items: [
      { quality: { id: 4, name: 'HDTV-720p', resolution: 720 }, items: [], allowed: true },
      { quality: { id: 7, name: 'Bluray-1080p', resolution: 1080 }, items: [], allowed: true },
      { quality: { id: 19, name: 'Bluray-2160p', resolution: 2160 }, items: [], allowed: false },
    ],
    formatItems: [{ format: 1, name: 'Original audio', score: 10 }],
    ...overrides,
  }
}

export async function arrFixture(
  t: TestContext,
  setup: {
    remoteRoot?: string
    pathMaps?: unknown
    extraLibraries?: Row[]
    extraTargets?: Row[]
    extraOptions?: Row
    radarrTarget?: Row
  } = {},
) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'arr-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const films = join(root, 'films')
  await mkdir(films, { recursive: true })
  const keyFile = join(root, 'radarr.key')
  await writeFile(keyFile, `${RADARR_KEY}\n`, { mode: 0o600 })

  const radarr = {
    version: '6.4.4.10685',
    profiles: [
      profile(),
      profile({ id: 2, name: 'Any upgrades', upgradeAllowed: true }),
      profile({ id: 3, name: 'Original required', minFormatScore: 10 }),
    ] as Row[],
    roots: [{ id: 1, path: setup.remoteRoot ?? films, accessible: true, freeSpace: 1 }] as Row[],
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
    movies: [] as FakeMovie[],
    files: [] as Row[],
    queue: [] as Row[],
    nextId: 100,
    calls: [] as string[],
    posts: [] as Row[],
    mutations: 0,
    commands: 0,
    postMode: 'ok' as
      'ok' | 'drop-after-commit' | 'error-before-commit' | 'hang-after-commit' | 'reject',
    hanging: [] as ServerResponse[],
    onPost: null as null | (() => void),
    onLookup: null as null | (() => void),
    down: false,
  }
  const send = (res: ServerResponse, status: number, value: unknown) => {
    res.statusCode = status
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(JSON.stringify(value))
  }
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, 'http://radarr.fixture')
    radarr.calls.push(`${req.method} ${url.pathname}${url.search}`)
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    if (req.headers['x-api-key'] !== RADARR_KEY) return send(res, 401, { error: 'Unauthorized' })
    if (radarr.down) return send(res, 503, { message: 'Service Unavailable' })
    if (req.method !== 'GET') radarr.mutations++
    const path = url.pathname
    if (req.method === 'GET' && path === '/api/v3/system/status')
      return send(res, 200, {
        appName: 'Radarr',
        instanceName: 'Radarr',
        version: radarr.version,
        urlBase: '',
        isProduction: true,
        authentication: 'forms',
      })
    if (req.method === 'GET' && path === '/api/v3/qualityprofile')
      return send(res, 200, radarr.profiles)
    if (req.method === 'GET' && path === '/api/v3/rootfolder') return send(res, 200, radarr.roots)
    if (req.method === 'GET' && path === '/api/v3/tag') return send(res, 200, radarr.tags)
    if (req.method === 'GET' && path === '/api/v3/customformat')
      return send(res, 200, radarr.formats)
    if (req.method === 'GET' && path === '/api/v3/movie') {
      radarr.onLookup?.()
      const tmdbId = Number(url.searchParams.get('tmdbId'))
      return send(
        res,
        200,
        radarr.movies
          .filter((m) => m.tmdbId === tmdbId)
          .map((m) => ({ ...m, hasFile: radarr.files.some((f) => f.movieId === m.id) })),
      )
    }
    if (req.method === 'GET' && path === '/api/v3/queue') {
      const ids = url.searchParams.getAll('movieIds').map(Number)
      const records = radarr.queue.filter((q) => ids.includes(q.movieId))
      return send(res, 200, { page: 1, pageSize: 50, totalRecords: records.length, records })
    }
    if (req.method === 'GET' && path === '/api/v3/moviefile') {
      const ids = url.searchParams.getAll('movieId').map(Number)
      return send(
        res,
        200,
        radarr.files.filter((f) => ids.includes(f.movieId)),
      )
    }
    if (req.method === 'POST' && path === '/api/v3/command') {
      radarr.commands++
      return send(res, 201, { id: 1, name: 'MoviesSearch' })
    }
    if (req.method === 'POST' && path === '/api/v3/movie') {
      const body = JSON.parse(Buffer.concat(chunks).toString())
      radarr.posts.push(body)
      radarr.onPost?.()
      if (radarr.postMode === 'reject')
        return send(res, 400, [
          {
            propertyName: 'QualityProfileId',
            errorMessage: 'Quality Profile does not exist',
            severity: 'error',
          },
        ])
      if (radarr.postMode === 'error-before-commit') return send(res, 503, { message: 'busy' })
      if (radarr.movies.some((m) => m.tmdbId === body.tmdbId))
        return send(res, 400, [
          {
            propertyName: 'TmdbId',
            errorMessage: 'This movie has already been added',
            attemptedValue: body.tmdbId,
            severity: 'error',
            errorCode: 'MovieExistsValidator',
          },
        ])
      const movie: FakeMovie = {
        id: radarr.nextId++,
        tmdbId: body.tmdbId,
        title: body.title,
        year: body.year,
        monitored: body.monitored,
        qualityProfileId: body.qualityProfileId,
        rootFolderPath: body.rootFolderPath,
        path: join(body.rootFolderPath, `${body.title} (${body.year})`),
        tags: body.tags,
        minimumAvailability: body.minimumAvailability,
        addOptions: body.addOptions,
      }
      radarr.movies.push(movie)
      if (radarr.postMode === 'drop-after-commit') return void res.socket?.destroy()
      if (radarr.postMode === 'hang-after-commit') return void radarr.hanging.push(res)
      return send(res, 201, { ...movie, hasFile: false })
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
  const dbPath = join(root, 'lantern.sqlite')
  const options = {
    libraries: JSON.stringify([
      { id: 'films', name: 'Films', path: films, kind: 'movies' },
      ...(setup.extraLibraries ?? []),
    ]),
    arr: {
      targets: JSON.stringify([
        {
          id: 'radarr',
          app: 'radarr',
          url: `http://127.0.0.1:${port}/`,
          apiKeyFile: keyFile,
          ...(setup.radarrTarget ?? {}),
        },
        ...(setup.extraTargets ?? []),
      ]),
      ...(setup.pathMaps === undefined ? {} : { pathMaps: JSON.stringify(setup.pathMaps) }),
    },
    ...(setup.extraOptions ?? {}),
  }
  const stores: Store[] = []
  t.after(() => {
    for (const s of stores) if (!s.closed) s.close()
  })
  const open = (path = dbPath, extra: Row = {}) => {
    const s = new Store(path, { ...options, ...extra } as never)
    stores.push(s)
    return s
  }
  let store = open()
  const ownerAccount = await createAccount(store, 'owner', 'fixture owner password', 'Pedro')
  const familyAccount = await createAccount(store, 'family', 'fixture family password', 'Sofia')
  const owner = store.one('SELECT id FROM profiles WHERE account_id=?', ownerAccount)!.id as string
  const sofia = store.one('SELECT id FROM profiles WHERE account_id=?', familyAccount)!.id as string
  const session = async (s: Store, account: string, profileId: string) => {
    const raw = id() + id()
    s.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', digest(raw), Date.now() + 86400000)
    attachAccount(s, digest(raw), account)
    await selectProfile(s, digest(raw), profileId)
    return raw
  }
  const ownerRaw = await session(store, ownerAccount, owner)
  const sofiaRaw = await session(store, familyAccount, sofia)
  const film = (titleId: string, name: string, year: number, tmdb: number, age = 12) => {
    store.run(
      "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,?,'movie',?,?,?)",
      titleId,
      name,
      year,
      age,
      JSON.stringify({ tmdb }),
    )
    store.run(
      "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,'movie',?)",
      titleId,
      tmdb,
      JSON.stringify({ originalLanguage: 'en' }),
    )
    updateAcquisitionPolicy(store, store.one('SELECT * FROM titles WHERE id=?', titleId)!, {
      audioMode: 'auto',
      originalLanguage: 'en',
      minHeight: 0,
      maxHeight: null,
      note: '',
    })
  }
  film('sintel', 'Sintel', 2010, TMDB.sintel)
  film('heat', 'Heat', 1995, TMDB.heat, 16)
  const call = async (
    path: string,
    method = 'GET',
    body?: unknown,
    as: 'owner' | 'sofia' = 'owner',
  ) => {
    const response = await handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${as === 'owner' ? ownerRaw : sofiaRaw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'X-Lantern-Profile': as === 'owner' ? owner : sofia,
          'Content-Type': 'application/json',
        },
        ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
      }),
    )
    const text = await response.text()
    let parsed: any = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = text
    }
    return { status: response.status, body: parsed, text, headers: response.headers }
  }
  const ownerProfile = () =>
    profileDto(
      store.one(
        `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record
         FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`,
        owner,
      )!,
    )
  const translation = (overrides: Row = {}) => ({
    targetId: 'radarr',
    kind: 'movie',
    tier: 'standard',
    qualityProfileId: 3,
    rootFolderPath: setup.remoteRoot ?? films,
    tags: [1],
    minimumAvailability: 'released',
    searchOnAdd: true,
    audio: { original: { customFormatId: 1 } },
    ...overrides,
  })
  const enableRoute = async (overrides: Row = {}) => {
    const review = await call('manage/arr/routes/review', 'POST', {
      translation: translation(overrides),
    })
    if (review.status !== 200) return review
    return call('manage/arr/routes/confirm', 'POST', {
      translation: translation(overrides),
      digest: review.body.review.digest,
      acknowledge: true,
    })
  }
  const approve = (titleId: string, profileId = owner) => {
    const interest = id()
    store.run(
      'INSERT INTO interests (id,profile_id,title_id) VALUES (?,?,?)',
      interest,
      profileId,
      titleId,
    )
    store.run(
      "INSERT INTO request_decisions (interest_id,state,seasons) VALUES (?,'approved','null')",
      interest,
    )
    return interest
  }
  const automation = () =>
    configureAutomation(store, ownerProfile(), {
      acquisition: true,
      library: false,
      iptv: false,
      searchMinutes: 30,
      libraryMinutes: 60,
      iptvMinutes: 360,
    })
  let worker = new BackgroundWorker(store)
  const drive = async (rounds = 6) => {
    for (let i = 0; i < rounds; i++) {
      store.run("UPDATE background_jobs SET next_at=0 WHERE state IN ('waiting','retry','queued')")
      await worker.runOnce()
    }
  }
  const reopen = (path = dbPath, extra: Row = {}) => {
    store = open(path, extra)
    worker = new BackgroundWorker(store)
    return store
  }
  const job = (titleId: string) =>
    store.one("SELECT * FROM background_jobs WHERE kind='acquire' AND target=?", titleId)
  const submission = (titleId: string) =>
    store.one(
      'SELECT * FROM arr_submissions WHERE title_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1',
      titleId,
    )
  const mutatingCalls = () => radarr.calls.filter((c) => !c.startsWith('GET '))
  const video = async (relative: string, language = 'eng', size = '1280x720') => {
    const path = join(films, relative)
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
  return {
    get store() {
      return store
    },
    root,
    films,
    dbPath,
    keyFile,
    radarr,
    owner,
    ownerRaw,
    sofia,
    ownerAccount,
    call,
    translation,
    enableRoute,
    approve,
    automation,
    drive,
    reopen,
    job,
    submission,
    mutatingCalls,
    video,
    ownerProfile,
    film,
  }
}

export async function gatedProbe(root: string) {
  const real = execFileSync('sh', ['-c', 'command -v ffprobe']).toString().trim()
  const bin = join(root, 'probe-gate')
  const started = join(bin, 'started')
  const released = join(bin, 'released')
  await mkdir(bin, { recursive: true })
  const executable = join(bin, 'ffprobe')
  await writeFile(
    executable,
    `#!${process.execPath}
import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(started)}, String(process.pid))
const deadline = Date.now() + 20000
const pause = new Int32Array(new SharedArrayBuffer(4))
while (!existsSync(${JSON.stringify(released)})) {
  if (Date.now() > deadline) process.exit(3)
  Atomics.wait(pause, 0, 0, 20)
}
const result = spawnSync(${JSON.stringify(real)}, process.argv.slice(2), { stdio: ['ignore', 'inherit', 'ignore'] })
process.exit(result.status ?? 1)
`,
  )
  await chmod(executable, 0o700)
  return {
    async during<T>(work: () => Promise<T>) {
      const previous = process.env.PATH
      process.env.PATH = `${bin}:${previous}`
      try {
        return await work()
      } finally {
        process.env.PATH = previous
      }
    },
    async started(timeoutMs = 20000) {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        try {
          return Number(await readFile(started, 'utf8'))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          if (Date.now() > deadline) throw new Error('The gated prober did not start in time.')
          await new Promise((done) => setTimeout(done, 20))
        }
      }
    },
    release: () => writeFile(released, '1'),
  }
}
