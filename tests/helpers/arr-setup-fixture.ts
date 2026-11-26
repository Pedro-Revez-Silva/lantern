import type { TestContext } from 'node:test'
import { createServer } from 'node:http'
import { format } from 'node:util'
import type { Row } from '../../src/server/store.ts'
import { arrConfiguration } from '../../src/server/arr-config.ts'
import { arrFixture } from './arr-fixture.ts'
import { sonarrFixture } from './sonarr-fixture.ts'

export const SEERR_KEY = 'MTczMTU3NjAwMDAwMGZpeHR1cmUtc2V0dXAta2V5LTAwMDE='
export const SEERR_INSTANCE = '7c0f3a52-1b9e-4d6a-9f21-5e8d2c4b6a10'
export const SENTINEL = 'sentinel-arr-key-never-kept-5b2f9c1d7e3a4b6c'
export const CREDENTIAL = 'sentinel-userinfo-never-kept'
export const ORIGINAL = { original: { customFormatId: 1 } }

type Logged = { path: string; key: string }

async function listen(
  t: Pick<TestContext, 'after'>,
  handle: (path: string, key: string) => { status: number; body?: unknown } | null,
  log: Logged[],
) {
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://fixture')
    log.push({ path: url.pathname, key: String(req.headers['x-api-key'] ?? '') })
    const result = handle(url.pathname, String(req.headers['x-api-key'] ?? ''))
    if (!result) {
      res.statusCode = 404
      res.end('{}')
      return
    }
    res.statusCode = result.status
    res.setHeader('Content-Type', 'application/json')
    res.end(result.body === undefined ? '' : JSON.stringify(result.body))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  )
  return (server.address() as { port: number }).port
}

function captureDiagnostics(t: Pick<TestContext, 'after'>) {
  const lines: string[] = []
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const
  const saved = methods.map((name) => [name, console[name]] as const)
  for (const name of methods)
    console[name] = (...args: unknown[]) => {
      lines.push(format(...args))
    }
  t.after(() => {
    for (const [name, original] of saved) console[name] = original
  })
  return lines
}

async function fakeSeerr(t: Pick<TestContext, 'after'>) {
  const log: Logged[] = []
  const seerr = {
    down: false,
    radarr: [] as Row[],
    sonarr: [] as Row[],
    overrideRules: [] as Row[] | null,
    onRequest: null as null | ((path: string) => void),
  }
  const port = await listen(
    t,
    (path, key) => {
      seerr.onRequest?.(path)
      if (seerr.down) return { status: 503, body: { message: `down ${SENTINEL}` } }
      if (path === '/api/v1/settings/public')
        return {
          status: 200,
          body: { applicationTitle: 'Household Seerr', plexClientIdentifier: SEERR_INSTANCE },
        }
      if (key !== SEERR_KEY) return { status: 403, body: { message: 'bad key' } }
      if (path === '/api/v1/settings/radarr') return { status: 200, body: seerr.radarr }
      if (path === '/api/v1/settings/sonarr') return { status: 200, body: seerr.sonarr }
      if (path === '/api/v1/overrideRule')
        return seerr.overrideRules === null ? null : { status: 200, body: seerr.overrideRules }
      return null
    },
    log,
  )
  const trapLog: Logged[] = []
  const trapPort = await listen(
    t,
    () => ({ status: 500, body: { message: 'never call me' } }),
    trapLog,
  )
  const options = {
    seerrMigration: {
      url: `http://127.0.0.1:${port}/`,
      apiKey: SEERR_KEY,
      instance: SEERR_INSTANCE,
    },
  }
  return { seerr, log, port, trapLog, trapPort, options }
}

function dvr(overrides: Row): Row {
  return {
    id: 0,
    hostname: '127.0.0.1',
    port: 0,
    apiKey: SENTINEL,
    useSsl: false,
    baseUrl: '',
    activeProfileId: 2,
    activeProfileName: 'Any upgrades',
    activeDirectory: '',
    tags: [1],
    is4k: false,
    isDefault: true,
    externalUrl: `http://${CREDENTIAL}:${SENTINEL}@arr.example/`,
    syncEnabled: true,
    preventSearch: false,
    tagRequests: false,
    overrideRule: [],
    ...overrides,
  }
}

export function seerrRadarr(overrides: Row = {}): Row {
  return dvr({ name: 'Household Radarr', minimumAvailability: 'released', ...overrides })
}

export function seerrSonarr(overrides: Row = {}): Row {
  return dvr({
    name: 'Household Sonarr',
    seriesType: 'standard',
    animeSeriesType: 'anime',
    enableSeasonFolders: true,
    monitorNewItems: 'none',
    ...overrides,
  })
}

const portOf = (f: { store: Parameters<typeof arrConfiguration>[0] }, id: string) =>
  Number(arrConfiguration(f.store).targets.find((x) => x.id === id)!.base.port)

function setupCalls(f: { call: (path: string, method?: string, body?: unknown) => Promise<Row> }) {
  const status = () => f.call('manage/arr/setup')
  return {
    refresh: () => f.call('manage/arr/setup/refresh', 'POST', {}),
    status,
    link: async (serverId = 0, targetId = 'radarr', app = 'radarr') => {
      const current = await status()
      return f.call('manage/arr/setup/link', 'POST', {
        app,
        serverId,
        targetId,
        snapshotSha: current.body.snapshot.sha,
      })
    },
    review: (choice?: Row, serverId = 0, app = 'radarr') =>
      f.call('manage/arr/setup/review', 'POST', { app, serverId, ...(choice ? { choice } : {}) }),
    confirm: (review: Row) =>
      f.call('manage/arr/routes/confirm', 'POST', {
        translation: review.translation,
        digest: review.digest,
        acknowledge: true,
      }),
  }
}

export async function setupFixture(
  t: TestContext,
  options: { seerrAddresses?: string[]; seerr?: boolean } = {},
) {
  const diagnostics = captureDiagnostics(t)
  const source = await fakeSeerr(t)
  const f = await arrFixture(t, {
    ...(options.seerrAddresses ? { radarrTarget: { seerrAddresses: options.seerrAddresses } } : {}),
    ...(options.seerr === false ? {} : { extraOptions: source.options }),
  })
  const radarrPort = portOf(f, 'radarr')
  source.seerr.radarr = [seerrRadarr({ port: radarrPort, activeDirectory: f.films })]
  return {
    ...f,
    get store() {
      return f.store
    },
    seerr: source.seerr,
    seerrLog: source.log,
    trapLog: source.trapLog,
    seerrPort: source.port,
    trapPort: source.trapPort,
    seerrOptions: source.options,
    diagnostics,
    radarrPort,
    ...setupCalls(f),
  }
}

export async function seriesSetupFixture(t: TestContext) {
  const diagnostics = captureDiagnostics(t)
  const source = await fakeSeerr(t)
  const f = await sonarrFixture(t, { extraOptions: source.options })
  const radarrPort = portOf(f, 'radarr')
  const sonarrPort = portOf(f, 'sonarr')
  source.seerr.radarr = [seerrRadarr({ port: radarrPort, activeDirectory: f.films })]
  source.seerr.sonarr = [seerrSonarr({ port: sonarrPort, activeDirectory: f.sonarrRoot })]
  return {
    ...f,
    get store() {
      return f.store
    },
    seerr: source.seerr,
    seerrLog: source.log,
    trapLog: source.trapLog,
    seerrOptions: source.options,
    diagnostics,
    radarrPort,
    sonarrPort,
    setup: setupCalls(f),
  }
}
