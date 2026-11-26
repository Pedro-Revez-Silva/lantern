/**
 * Shared fixture for reviewed metadata attachment tests: real on-disk SQLite,
 * the production `handleRequest`, a scanned local series and a loopback
 * synthetic TMDB server. No real services or credentials.
 */
import type { TestContext } from 'node:test'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, seedDemo, id, digest, type Row } from '../../src/server/store.ts'
import {
  active,
  attachAccount,
  requestTitle,
  saveProgress,
  selectProfile,
} from '../../src/server/domain.ts'
import { scanLibrary } from '../../src/server/library.ts'
import { createCollection, collectTitle } from '../../src/server/collections.ts'
import { ensureMediaVersionsSchema } from '../../src/server/media-versions.ts'

export const TOKEN = 'fixture-attachment-token-must-not-leak'
type Episode = { episode_number: number; name: string; air_date?: string }
export type ProviderSeries = {
  details: Row
  seasons: Record<number, Episode[]>
}
const series = (
  providerId: number,
  name: string,
  seasons: Record<number, Episode[]>,
  extra: Row = {},
): ProviderSeries => ({
  details: {
    id: providerId,
    name,
    original_name: name,
    first_air_date: '2019-04-01',
    original_language: 'ja',
    adult: false,
    overview: `${name} provider overview.`,
    genres: [{ name: 'Animation' }, { name: 'Drama' }],
    poster_path: '/provider-poster.jpg',
    backdrop_path: '/provider-backdrop.jpg',
    content_ratings: { results: [{ iso_3166_1: 'PT', rating: 'M/16' }] },
    external_ids: { imdb_id: `tt${String(providerId).padStart(7, '0')}` },
    credits: { cast: [{ name: 'Voice Lead', character: 'Hero' }], crew: [] },
    seasons: Object.entries(seasons).map(([n, episodes]) => ({
      season_number: Number(n),
      name: Number(n) === 0 ? 'Specials' : `Provider season ${n}`,
      episode_count: episodes.length,
    })),
    ...extra,
  },
  seasons,
})

export async function attachmentFixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'metadata-attachment-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const media = join(root, 'media')
  await mkdir(media, { recursive: true })

  // Provider aired order: season 1 has three episodes; Lantern's local S02E01
  // is really the provider's S01E03. Provider season 2 has no local files.
  const catalogue = new Map<number, ProviderSeries>([
    [
      500,
      series(500, 'Provider Saga', {
        1: [
          { episode_number: 1, name: 'Arrival', air_date: '2019-04-01' },
          { episode_number: 2, name: 'Departure', air_date: '2019-04-08' },
          { episode_number: 3, name: 'Return', air_date: '2019-04-15' },
        ],
        2: [
          { episode_number: 1, name: 'Second Dawn' },
          { episode_number: 2, name: 'Second Dusk' },
        ],
      }),
    ],
    [501, series(501, 'Another Saga', { 1: [{ episode_number: 1, name: 'Only' }] })],
    [
      502,
      series(502, 'Adult Saga', { 1: [{ episode_number: 1, name: 'Hidden' }] }, { adult: true }),
    ],
  ])
  const provider = {
    catalogue,
    calls: [] as string[],
    authorization: new Set<string>(),
    /** Awaited before answering a matching path, to stage changes during provider waits. */
    hold: null as null | { pattern: RegExp; wait: Promise<void>; reached: () => void },
  }
  const server = createServer(async (request, response) => {
    const u = new URL(request.url!, 'http://fixture')
    provider.calls.push(u.pathname)
    provider.authorization.add(String(request.headers.authorization))
    response.setHeader('Content-Type', 'application/json')
    if (provider.hold?.pattern.test(u.pathname)) {
      const hold = provider.hold
      provider.hold = null
      hold.reached()
      await hold.wait
    }
    const tv = /^\/3\/tv\/(\d+)(?:\/season\/(\d+))?$/.exec(u.pathname)
    const entry = tv && catalogue.get(Number(tv[1]))
    if (entry && tv![2] == null) return response.end(JSON.stringify(entry.details))
    if (entry && entry.seasons[Number(tv![2])])
      return response.end(
        JSON.stringify({
          season_number: Number(tv![2]),
          episodes: entry.seasons[Number(tv![2])],
        }),
      )
    response.statusCode = 404
    response.end(JSON.stringify({ status_message: `${TOKEN} upstream detail` }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  )
  const address = server.address() as { port: number }
  const dbPath = join(root, 'native.sqlite')
  const options = {
    demo: true,
    allowDemoAdministration: true,
    metadataToken: TOKEN,
    metadataBaseUrl: `http://127.0.0.1:${address.port}/3/`,
    mediaRoot: media,
  }
  const store = new Store(dbPath, { ...options })
  t.after(() => store.close())
  await seedDemo(store)

  for (const name of [
    'Local Saga S01E01.mp4',
    'Local Saga S01E02.mp4',
    'Local Saga S02E01.mp4',
    'Other Saga S01E01.mp4',
  ])
    await writeFile(join(media, name), `bytes of ${name}`)
  await writeFile(join(media, 'Local Saga S01E01.en.srt'), '1\n00:00:01,000 --> 00:00:02,000\nHi\n')
  await scanLibrary(store)
  const titleId = store.one("SELECT id FROM titles WHERE name='Local Saga'")!.id as string
  const otherId = store.one("SELECT id FROM titles WHERE name='Other Saga'")!.id as string
  // A local classification (no override row) that provider certification must never replace.
  store.run('UPDATE titles SET age_rating=12 WHERE id IN (?,?)', titleId, otherId)

  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, 'demo-household')
  await selectProfile(store, device, 'pedro')
  const pedro = active(store, device)
  const req = (path: string, method = 'GET', body?: unknown, init: RequestInit = {}) =>
    new Request(`http://lantern.local/api/${path}`, {
      method,
      headers: {
        Cookie: `lantern_device=${raw}`,
        Origin: 'http://lantern.local',
        'X-Lantern-Request': '1',
        'Content-Type': 'application/json',
      },
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
      ...init,
    })

  const episode = (season: number, number: number) =>
    store.one(
      'SELECT id FROM episodes WHERE title_id=? AND season=? AND number=?',
      titleId,
      season,
      number,
    )!.id as string
  const native = { s1e1: episode(1, 1), s1e2: episode(1, 2), s2e1: episode(2, 1) }

  // Personal state that must survive unchanged.
  requestTitle(store, pedro, titleId, [2])
  saveProgress(store, pedro, titleId, native.s1e2, 40, 60, false, 'session-local-1')
  saveProgress(store, pedro, titleId, native.s1e1, 60, 60, true, 'session-local-0')
  store.run('INSERT INTO favorites (profile_id,title_id) VALUES (?,?)', pedro.id, titleId)
  store.run('INSERT INTO watchlist (profile_id,title_id) VALUES (?,?)', pedro.id, titleId)
  const collection = createCollection(store, pedro, 'Weekend')
  collectTitle(store, pedro, (collection as Row).id, titleId, true)
  ensureMediaVersionsSchema(store)
  const file = store.one('SELECT id FROM files WHERE episode_id=?', native.s1e1)!.id
  store.run(
    'INSERT INTO media_version_labels (file_id,label,edition,note,revision,actor_id,updated_at) VALUES (?,?,?,?,?,?,?)',
    file,
    'Fansub',
    null,
    null,
    1,
    pedro.id,
    Date.now(),
  )

  return { store, root, media, dbPath, provider, pedro, device, raw, req, titleId, otherId, native }
}
export type AttachmentFixture = Awaited<ReturnType<typeof attachmentFixture>>

/** Tables the attachment may write. Every other table must be byte-for-byte unchanged. */
const WRITABLE = new Set([
  'titles',
  'title_metadata',
  'episodes',
  'metadata_attachments',
  'metadata_attachment_episodes',
  'metadata_attachment_changes',
  'metadata_attachment_previews',
  // Stable provider episode ids recorded with a new attachment (additive).
  'metadata_attachment_episode_ids',
  // Session bookkeeping touched by every authenticated request.
  'devices',
  'device_accounts',
  'account_sessions',
])
export function protectedState(store: Store, writable: string[] = []) {
  const tables = store
    .all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .map((r) => r.name as string)
    .filter((name) => !WRITABLE.has(name) && !writable.includes(name))
    .sort()
  const result: Record<string, string> = {}
  for (const table of tables)
    result[table] = createHash('sha256')
      .update(JSON.stringify(store.all(`SELECT * FROM "${table}" ORDER BY rowid`)))
      .digest('hex')
  return result
}
/** Native identity facts: ids, numbering, title binding — never names. */
export function nativeIdentity(store: Store, titleId: string) {
  const title = store.one(
    'SELECT id,name,kind,year,age_rating,duration FROM titles WHERE id=?',
    titleId,
  )
  const episodes = store.all(
    'SELECT id,title_id,season,number FROM episodes WHERE title_id=? ORDER BY id',
    titleId,
  )
  return JSON.stringify({ title, episodes })
}
export async function fileBytes(media: string) {
  const names = [
    'Local Saga S01E01.mp4',
    'Local Saga S01E02.mp4',
    'Local Saga S02E01.mp4',
    'Local Saga S01E01.en.srt',
  ]
  const hash = createHash('sha256')
  for (const name of names) hash.update(await readFile(join(media, name)))
  return hash.digest('hex')
}

export async function call(f: AttachmentFixture, path: string, method = 'GET', body?: unknown) {
  const { handleRequest } = await import('../../src/server/http.ts')
  const response = await handleRequest(f.store, f.req(path, method, body))
  const text = await response.text()
  return { status: response.status, text, body: text ? JSON.parse(text) : null }
}
/** The canonical decisions: provider S1E1, S1E2 and S1E3 are local S1E1, S1E2 and S2E1. */
export function decisions(f: AttachmentFixture) {
  return {
    links: [
      { season: 1, episode: 1, episodeId: f.native.s1e1 },
      { season: 1, episode: 2, episodeId: f.native.s1e2 },
      { season: 1, episode: 3, episodeId: f.native.s2e1 },
    ],
    unlinked: [
      { season: 2, episode: 1 },
      { season: 2, episode: 2 },
    ],
  }
}
export async function prepare(
  f: AttachmentFixture,
  overrides: Row = {},
  providerId = 500,
  titleId = f.titleId,
) {
  const context = await call(f, `metadata-attachment/titles/${titleId}`)
  const facts = await call(f, `metadata-attachment/titles/${titleId}/provider/${providerId}`)
  if (facts.status !== 200) return { context, facts, preview: facts }
  const preview = await call(f, `metadata-attachment/titles/${titleId}/previews`, 'POST', {
    providerId,
    providerDigest: facts.body.providerDigest,
    nativeRevision: context.body.nativeRevision,
    ...decisions(f),
    evidence: 'Compared each episode synopsis and runtime with the provider listing.',
    ...overrides,
  })
  return { context, facts, preview }
}
export const confirm = (f: AttachmentFixture, preview: Row, titleId = f.titleId) =>
  call(f, `metadata-attachment/titles/${titleId}/previews/${preview.id}/confirm`, 'POST', {
    digest: preview.digest,
    acknowledge: true,
  })
