import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Store, seedDemo, id, digest, type Row } from '../../src/server/store.ts'
import { active, profiles, attachAccount, selectProfile } from '../../src/server/domain.ts'
import { updateAcquisitionPolicy } from '../../src/server/acquisition-policy.ts'
import { torrentHash } from '../../src/server/acquisition-connectors.ts'
const run = promisify(execFile)
export const torrent = Buffer.from(
  'd4:infod6:lengthi1e4:name9:movie.mp412:piece lengthi16384e6:pieces20:01234567890123456789ee',
)
export const hash = torrentHash(torrent)
export async function fixture(t: TestContext, persistent = false) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'acquisition-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const state = {
    releaseTitle: 'Sintel 2010 English 720p',
    indexerId: 7,
    protocol: 'torrent',
    tmdbId: 0,
    torrent: null as Row | null,
    files: [] as Row[],
    addCalls: 0,
    dropAdd: false,
    rejectAdd: false,
    searchQueries: [] as URLSearchParams[],
    requests: [] as string[],
    posts: [] as string[],
    beforeSearch: null as null | (() => Promise<void>),
    beforeArtifact: null as null | (() => Promise<void>),
    beforeLogin: null as null | (() => Promise<void>),
    searchFailure: false,
    searchResults: null as Row[] | null,
    artifact: torrent,
    infoHash: hash,
    torrents: [] as Row[],
    beforeFiles: null as null | (() => Promise<void>),
    indexers: [
      {
        id: 7,
        name: 'RegionalDub',
        definitionName: 'RegionalDub',
        enable: true,
        protocol: 'torrent',
      },
      { id: 8, name: 'Public', definitionName: 'Other', enable: true, protocol: 'torrent' },
      { id: 9, name: 'RegionalDub', definitionName: 'Other', enable: true, protocol: 'torrent' },
    ],
  }
  const server = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://fixture')
    state.requests.push(u.pathname)
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c)
    const body = Buffer.concat(chunks).toString()
    if (
      u.pathname.startsWith('/prowlarr/') &&
      req.headers['x-api-key'] !== 'fixture-prowlarr-key'
    ) {
      res.statusCode = 401
      res.end('fixture-prowlarr-key')
      return
    }
    res.setHeader('Content-Type', 'application/json')
    if (u.pathname === '/prowlarr/api/v1/indexer') {
      res.end(JSON.stringify(state.indexers))
      return
    }
    if (u.pathname === '/prowlarr/api/v1/search') {
      await state.beforeSearch?.()
      if (state.searchFailure) {
        res.statusCode = 503
        res.end('fixture-prowlarr-key private-guid')
        return
      }
      state.searchQueries.push(u.searchParams)
      res.end(
        JSON.stringify(
          state.searchResults ?? [
            {
              guid: 'private-guid',
              title: state.releaseTitle,
              indexerId: state.indexerId,
              tmdbId: state.tmdbId,
              size: 1000000,
              seeders: 5,
              protocol: state.protocol,
              infoHash: state.infoHash,
              downloadUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/prowlarr/${state.indexerId}/download?apikey=fixture-prowlarr-key&link=private`,
            },
          ],
        ),
      )
      return
    }
    if (/^\/prowlarr\/\d+\/download$/.test(u.pathname)) {
      await state.beforeArtifact?.()
      res.setHeader('Content-Type', 'application/x-bittorrent')
      res.end(state.artifact)
      return
    }
    if (u.pathname === '/qb/api/v2/auth/login') {
      await state.beforeLogin?.()
      assert.equal(new URLSearchParams(body).get('username'), 'fixture-user')
      assert.equal(new URLSearchParams(body).get('password'), 'fixture-password')
      res.setHeader('Set-Cookie', 'SID=fixture-session; HttpOnly; Path=/')
      res.end('Ok.')
      return
    }
    if (req.headers.cookie !== 'SID=fixture-session') {
      res.statusCode = 403
      res.end()
      return
    }
    if (u.pathname === '/qb/api/v2/torrents/info') {
      res.end(
        JSON.stringify(
          state.torrents.length ? state.torrents : state.torrent ? [state.torrent] : [],
        ),
      )
      return
    }
    if (u.pathname === '/qb/api/v2/torrents/files') {
      await state.beforeFiles?.()
      res.end(JSON.stringify(state.files))
      return
    }
    if (u.pathname === '/qb/api/v2/torrents/add') {
      state.addCalls++
      state.posts.push(body)
      if (state.rejectAdd) {
        res.end('Fails.')
        return
      }
      state.torrent = {
        hash: state.infoHash,
        progress: 0.25,
        amount_left: 750000,
        state: 'downloading',
        save_path: '/downloads',
      }
      if (state.torrents.length) state.torrents.push(state.torrent)
      if (state.dropAdd) {
        res.destroy()
        return
      }
      res.end('Ok.')
      return
    }
    res.statusCode = 404
    res.end('{}')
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
  const store = new Store(persistent ? join(root, 'native.sqlite') : ':memory:', {
    demo: true,
    allowDemoAcquisition: true,
    prowlarrUrl: `http://127.0.0.1:${port}/prowlarr/`,
    prowlarrKey: 'fixture-prowlarr-key',
    ptPtIndexerId: 7,
    ptPtIndexerName: 'RegionalDub',
    qbittorrentUrl: `http://127.0.0.1:${port}/qb/`,
    qbittorrentUsername: 'fixture-user',
    qbittorrentPassword: 'fixture-password',
    downloadRoot: root,
    downloadClientPath: '/downloads',
  })
  await seedDemo(store)
  t.after(() => store.close())
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, 'demo-household')
  await selectProfile(store, device, 'pedro')
  const pedro = active(store, device),
    sofia = profiles(store, device).find((p) => p.id === 'sofia')!
  const req = (path: string, method = 'GET', body?: unknown, profile = 'pedro') =>
    new Request(`http://lantern.local/api/${path}`, {
      method,
      headers: {
        Cookie: `lantern_device=${raw}`,
        Origin: 'http://lantern.local',
        'X-Lantern-Request': '1',
        'X-Lantern-Profile': profile,
      },
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
    })
  const policy = (titleId: string, language = 'en', minHeight = 0) =>
    updateAcquisitionPolicy(store, store.one('SELECT * FROM titles WHERE id=?', titleId)!, {
      audioMode: 'auto',
      originalLanguage: language,
      minHeight,
      maxHeight: null,
      note: '',
    })
  return { store, pedro, sofia, state, root, req, policy, device }
}
export async function video(
  root: string,
  language = 'eng',
  name = 'payload/video.mp4',
  size = '1280x720',
) {
  const path = join(root, name)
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
  return { index: 0, name, size: (await stat(path)).size, progress: 1, priority: 1 }
}
