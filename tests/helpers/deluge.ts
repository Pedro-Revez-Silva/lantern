import type { TestContext } from 'node:test'
import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { Store, seedDemo, id, digest, type Row } from '../../src/server/store.ts'
import { active, attachAccount, selectProfile } from '../../src/server/domain.ts'
import { updateAcquisitionPolicy } from '../../src/server/acquisition-policy.ts'
import { bdecode } from '../../src/server/torrent-identity.ts'
import type { BuiltTorrent } from './bittorrent-v2.ts'

/**
 * One torrent as a Deluge 2.2.0 daemon on libtorrent 2.0 holds it.
 * - `key`: Deluge's TorrentID, fixed at `Torrent.__init__` as `str(handle.info_hash())`
 *   (libtorrent `get_best()`: truncated v2 when the handle has v2, else v1).
 * - `lt`: libtorrent's current `info_hashes()` (what `make_magnet_uri` reports).
 * - `tracked`: false once libtorrent re-keyed the handle away from Deluge's key; alert
 *   handlers then look up `str(alert.handle.info_hash())`, miss, and stop updating it.
 */
export type DgEntry = {
  key: string
  lt: { v1: string | null; v2: string | null }
  built?: BuiltTorrent
  name: string
  hasMetadata: boolean
  tracked: boolean
  state: string
  isFinished: boolean
  progress: number
  totalWanted: number
  totalRemaining: number
  downloadLocation: string
  files: { path: string; size: number; offset: number }[]
  fileProgress: number[]
  filePriorities: number[]
  trackers: string[]
  owner: string
  stopRatio: number
  addPaused: boolean
}
export const DG_PASSWORD = 'fixture-deluge-web-secret'
export const DG_HOST = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
export const DG_OTHER_HOST = '0f9e8d7c6b5a49382716051f2e3d4c5b'
export const DG_TRACKER = 'https://tracker.invalid/announce?passkey=fixture-passkey'
/** json_api.py error codes. */
const ERR = { AUTH: 1, UNKNOWN: 2, LOCAL: 3, REMOTE: 4 }

const checksum = (s: string) => [...s].reduce((n, c) => n + c.charCodeAt(0), 0)
/** libtorrent 2.0 `file_storage` order, including BEP 47 pad files, from the metainfo. */
function ltFiles(built: BuiltTorrent) {
  const root = bdecode(built.bytes) as { v: Map<string, Row> }
  const info = root.v.get('info')! as { v: Map<string, Row> }
  const name = (info.v.get('name') as { v: Buffer }).v.toString()
  const out: { path: string; size: number; offset: number }[] = []
  let offset = 0
  const push = (path: string, size: number) => {
    out.push({ path, size, offset })
    offset += size
  }
  const single = info.v.get('length') as { v: bigint } | undefined
  const list = info.v.get('files') as { v: { v: Map<string, Row> }[] } | undefined
  if (single) push(name, Number(single.v))
  else if (list)
    for (const f of list.v)
      push(
        [name, ...(f.v.get('path') as { v: { v: Buffer }[] }).v.map((p) => p.v.toString())].join(
          '/',
        ),
        Number((f.v.get('length') as { v: bigint }).v),
      )
  else
    for (const f of built.files)
      push(built.files.length === 1 ? name : `${name}/${f.path}`, f.content.length)
  return out
}
const best = (h: { v1: string | null; v2: string | null }) => (h.v2 ? h.v2.slice(0, 40) : h.v1!)

/**
 * Isolated Prowlarr + Deluge 2.2.0 Web UI (`/json`) model on libtorrent 2.0.11:
 * - POST only, `Content-Type: application/json`; `{method, params, id}` →
 *   `{result, error, id}`. Errors: 1 not authenticated (checked before any remote
 *   method runs), 2 unknown method (core methods while the Web UI has no daemon),
 *   4 daemon-side failure (e.g. AddTorrentError, KeyError). Messages may carry paths.
 * - `auth.login` sets `_session_id=<sha256 hex><checksum>` (auth.py); sessions expire.
 * - `web.get_host_status` reports `Connected` only for the connected host entry.
 * - `core.get_torrent_status` returns `{}` for unknown TorrentIDs.
 * - `core.get_magnet_uri` is `lt.make_magnet_uri(handle)`: btih/btmh from the current
 *   handle info hashes, then `dn`, `tr` (with tracker passkeys) and `ws`.
 * - Magnets are parsed by `deluge.common.get_magnet_info`: only `xt=urn:btih:`.
 * - Duplicate `.torrent` adds raise AddTorrentError and merge trackers into the
 *   existing torrent (torrentmanager._build_torrent_params).
 * Also serves qBittorrent and Transmission stubs that record any request (no fallback).
 */
export async function delugeFixture(t: TestContext, persistent = false) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'deluge-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const state = {
    release: {
      title: 'Sintel 2010 English 720p',
      infoHash: undefined as string | undefined,
      mode: 'torrent' as 'torrent' | 'redirect-magnet' | 'magnet-url',
    },
    artifact: Buffer.alloc(0) as Buffer,
    magnet: '',
    known: [] as BuiltTorrent[],
    torrents: [] as DgEntry[],
    sessions: new Map<string, number>(),
    delugeVersion: '2.2.0',
    ltVersion: '2.0.11.0',
    connected: true,
    connectedHost: DG_HOST,
    hosts: [DG_HOST, DG_OTHER_HOST],
    redirect: false,
    status500: false,
    wrongId: false,
    loginFails: false,
    dropAdd: false,
    addResult: 'normal' as 'normal' | 'null' | 'other-id' | 'garbled',
    oversize: false,
    /** Every JSON method that reached the Web UI, in order. */
    methods: [] as string[],
    adds: [] as Row[],
    addCalls: 0,
    logins: 0,
    unauthenticated: 0,
    redirectHits: 0,
    otherRequests: [] as string[],
    beforeCall: null as null | ((method: string, params: unknown[]) => Promise<void> | void),
  }
  const statusOf = (e: DgEntry, keys: string[]) => {
    const all: Row = {
      hash: e.key,
      state: e.state,
      progress: e.state === 'Error' ? 100 : e.progress,
      is_finished: e.isFinished,
      total_wanted: e.hasMetadata ? e.totalWanted : 0,
      total_remaining: e.hasMetadata ? e.totalRemaining : 0,
      download_location: e.downloadLocation,
      save_path: e.downloadLocation,
      num_pieces: e.hasMetadata ? Math.max(1, Math.ceil(e.totalWanted / 16384)) : 0,
      total_size: e.hasMetadata ? e.totalWanted : 0,
      files: e.hasMetadata ? e.files.map((f, index) => ({ index, ...f })) : [],
      file_progress: e.hasMetadata ? e.fileProgress : [],
      file_priorities: e.hasMetadata ? e.filePriorities : [],
      message: `Error: /srv/private/${e.name} (${DG_TRACKER})`,
      tracker_status: `Error: ${DG_TRACKER}`,
      trackers: e.trackers.map((url) => ({ url, tier: 0 })),
      name: e.name,
    }
    const out: Row = {}
    for (const k of keys) if (k in all) out[k] = all[k]
    return out
  }
  const magnetOf = (e: DgEntry) => {
    const xt: string[] = []
    if (e.lt.v1) xt.push(`xt=urn:btih:${e.lt.v1}`)
    if (e.lt.v2) xt.push(`xt=urn:btmh:1220${e.lt.v2}`)
    return (
      `magnet:?${xt.join('&')}&dn=${encodeURIComponent(e.name)}` +
      e.trackers.map((tr) => `&tr=${encodeURIComponent(tr)}`).join('') +
      '&ws=https%3A%2F%2Fseed.invalid%2Fprivate'
    )
  }
  const entryFor = (
    built: BuiltTorrent | undefined,
    hashes: { v1: string | null; v2: string | null },
    dir: string,
    trackers: string[],
  ): DgEntry => {
    const files = built ? ltFiles(built) : []
    const total = files.reduce((n, f) => n + f.size, 0)
    return {
      key: best(hashes),
      lt: { ...hashes },
      built,
      name: built?.name ?? hashes.v1!,
      hasMetadata: !!built,
      tracked: true,
      state: 'Downloading',
      isFinished: false,
      progress: built ? 25 : 0,
      totalWanted: total,
      totalRemaining: total,
      downloadLocation: dir,
      files,
      fileProgress: files.map(() => 0),
      // Deluge reports libtorrent's default priority 4 for every file, pad files included
      // (observed on 2.2.0 / libtorrent 2.0.13).
      filePriorities: files.map(() => 4),
      trackers,
      owner: 'localclient',
      stopRatio: 2,
      addPaused: false,
    }
  }
  /** `deluge.common.get_magnet_info`: only `xt=urn:btih:` (40 hex or 32 base32) is read. */
  const delugeMagnetHash = (uri: string) => {
    for (const p of uri.slice('magnet:?'.length).split('&'))
      if (p.startsWith('xt=urn:btih:')) {
        const h = p.slice(12)
        if (/^[a-f0-9]{40}$/i.test(h)) return h.toLowerCase()
        return ''
      }
    return ''
  }
  const server = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://fixture')
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c)
    const body = Buffer.concat(chunks)
    const port = (server.address() as { port: number }).port
    if (u.pathname.startsWith('/qb/') || u.pathname.startsWith('/transmission/')) {
      state.otherRequests.push(u.pathname)
      res.statusCode = 403
      return res.end()
    }
    if (
      u.pathname.startsWith('/prowlarr/') &&
      req.headers['x-api-key'] !== 'fixture-prowlarr-key'
    ) {
      res.statusCode = 401
      return res.end()
    }
    if (u.pathname === '/prowlarr/api/v1/indexer') {
      res.setHeader('Content-Type', 'application/json')
      return res.end(
        JSON.stringify([
          { id: 7, name: 'Public', definitionName: 'Other', enable: true, protocol: 'torrent' },
        ]),
      )
    }
    if (u.pathname === '/prowlarr/api/v1/search') {
      const release: Row = {
        guid: 'private-guid',
        title: state.release.title,
        indexerId: 7,
        size: 1000000,
        seeders: 5,
        protocol: 'torrent',
        ...(state.release.infoHash ? { infoHash: state.release.infoHash } : {}),
      }
      if (state.release.mode === 'magnet-url') release.magnetUrl = state.magnet
      else
        release.downloadUrl = `http://127.0.0.1:${port}/prowlarr/7/download?apikey=fixture-prowlarr-key&link=private`
      res.setHeader('Content-Type', 'application/json')
      return res.end(JSON.stringify([release]))
    }
    if (u.pathname === '/prowlarr/7/download') {
      if (state.release.mode === 'redirect-magnet') {
        res.statusCode = 302
        res.setHeader('Location', state.magnet)
        return res.end()
      }
      res.setHeader('Content-Type', 'application/x-bittorrent')
      return res.end(state.artifact)
    }
    if (u.pathname === '/elsewhere/json') {
      state.redirectHits++
      return res.end('{}')
    }
    if (u.pathname !== '/deluge/json' && u.pathname !== '/second/deluge/json') {
      res.statusCode = 404
      return res.end()
    }
    if (req.method !== 'POST') {
      res.statusCode = 405
      return res.end()
    }
    if (state.redirect) {
      res.statusCode = 302
      res.setHeader('Location', `http://127.0.0.1:${port}/elsewhere/json`)
      return res.end()
    }
    if (state.status500) {
      res.statusCode = 500
      return res.end(`<pre>/srv/private/deluge-web traceback ${DG_PASSWORD}</pre>`)
    }
    let request: Row
    const send = (payload: Row) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(payload))
    }
    // json_api.JSON._on_json_request: the content type must be application/json.
    if (!/^application\/json\b/.test(String(req.headers['content-type'])))
      return send({ result: null, id: null, error: { code: 5, message: 'JSONException' } })
    try {
      request = JSON.parse(body.toString())
    } catch {
      return send({ result: null, id: null, error: { code: 5, message: 'JSON not decodable' } })
    }
    const method = String(request.method),
      params: unknown[] = Array.isArray(request.params) ? request.params : []
    const reply = (result: unknown) =>
      send({ result, error: null, id: state.wrongId ? request.id + 1 : request.id })
    const error = (code: number, message: string) =>
      send({ result: null, error: { code, message }, id: request.id })
    state.methods.push(method)
    await state.beforeCall?.(method, params)
    const cookie = /(?:^|;\s*)_session_id=([^;]+)/.exec(String(req.headers.cookie ?? ''))?.[1]
    const sid =
      cookie && Number(cookie.slice(-4)) === checksum(cookie.slice(0, -4))
        ? cookie.slice(0, -4)
        : ''
    const authenticated = !!sid && (state.sessions.get(sid) ?? 0) > Date.now()
    if (method === 'auth.login') {
      state.logins++
      if (state.loginFails || params[0] !== DG_PASSWORD) return reply(false)
      const session = createHash('sha256').update(randomBytes(32)).digest('hex')
      state.sessions.set(session, Date.now() + 3600000)
      res.setHeader('Set-Cookie', [
        `_session_id=${session}${checksum(session)}; Expires=Mon, 01 Jan 2035 00:00:00 GMT; Path=/`,
      ])
      return reply(true)
    }
    if (!authenticated) {
      state.unauthenticated++
      return error(ERR.AUTH, 'Not authenticated')
    }
    if (method === 'web.connected') return reply(state.connected)
    if (method === 'web.get_host_status') {
      const host = String(params[0])
      if (state.connected && host === state.connectedHost)
        return reply([host, 'Connected', state.delugeVersion])
      if (state.hosts.includes(host)) return reply([host, 'Online', state.delugeVersion])
      return reply([host, 'Offline', ''])
    }
    if (!method.startsWith('core.')) return error(ERR.UNKNOWN, 'Unknown method')
    // Remote methods exist only while the Web UI client is connected.
    if (!state.connected) return error(ERR.UNKNOWN, 'Unknown method')
    if (method === 'core.get_libtorrent_version') return reply(state.ltVersion)
    if (method === 'core.get_torrent_status') {
      const e = state.torrents.find((x) => x.key === String(params[0]))
      if (!e) return reply({})
      if (state.oversize)
        return reply({ ...statusOf(e, params[1] as string[]), pad: 'x'.repeat(70000) })
      return reply(statusOf(e, params[1] as string[]))
    }
    if (method === 'core.get_magnet_uri') {
      const e = state.torrents.find((x) => x.key === String(params[0]))
      if (!e) return error(ERR.REMOTE, `KeyError: '${params[0]}'`)
      return reply(magnetOf(e))
    }
    if (method === 'core.add_torrent_file' || method === 'core.add_torrent_magnet') {
      state.addCalls++
      const options = (params[method === 'core.add_torrent_file' ? 2 : 1] ?? {}) as Row
      state.adds.push({
        method,
        options,
        ...(method === 'core.add_torrent_file' ? { filename: params[0] } : { uri: params[0] }),
      })
      const dir = String(options.download_location ?? '/var/lib/deluge/Downloads')
      let built: BuiltTorrent | undefined,
        hashes: { v1: string | null; v2: string | null } | undefined
      if (method === 'core.add_torrent_magnet') {
        const v1 = delugeMagnetHash(String(params[0]))
        if (!v1)
          return error(
            ERR.REMOTE,
            `AddTorrentError: Unable to add magnet, invalid magnet info: ${params[0]}`,
          )
        hashes = { v1, v2: null }
      } else {
        const bytes = Buffer.from(String(params[1]), 'base64')
        built = state.known.find((k) => k.bytes.equals(bytes))
        if (!built)
          return error(
            ERR.REMOTE,
            'AddTorrentError: Unable to add torrent, decoding filedump failed: /srv/private',
          )
        hashes = { v1: built.v1, v2: built.v2 }
      }
      const key = best(hashes)
      const existing = state.torrents.find((e) => e.key === key)
      if (existing) {
        // Duplicate: trackers from the new metainfo are merged before refusing.
        if (built && !existing.trackers.includes('http://tracker.invalid/announce'))
          existing.trackers.push('http://tracker.invalid/announce')
        return error(ERR.REMOTE, `AddTorrentError: Torrent already in session (${key}).`)
      }
      const entry = entryFor(built, hashes, dir, [DG_TRACKER])
      state.torrents.push(entry)
      if (state.dropAdd) return res.destroy()
      if (state.addResult === 'null') return reply(null)
      if (state.addResult === 'garbled') return reply({ torrent: key })
      if (state.addResult === 'other-id') return reply('e'.repeat(40))
      return reply(key)
    }
    return error(ERR.UNKNOWN, 'Unknown method')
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
  const url = `http://127.0.0.1:${port}/deluge/json`
  const options = {
    demo: true,
    allowDemoAcquisition: true,
    prowlarrUrl: `http://127.0.0.1:${port}/prowlarr/`,
    prowlarrKey: 'fixture-prowlarr-key',
    ptPtIndexerId: 99,
    downloader: 'deluge',
    delugeUrl: url,
    delugePassword: DG_PASSWORD,
    delugeHostId: DG_HOST,
    // Configured qBittorrent and Transmission must never be used as a fallback.
    qbittorrentUrl: `http://127.0.0.1:${port}/qb/`,
    qbittorrentUsername: 'fixture-user',
    qbittorrentPassword: 'fixture-qb-secret',
    transmissionUrl: `http://127.0.0.1:${port}/transmission/rpc`,
    downloadRoot: root,
    downloadClientPath: '/downloads',
  }
  const path = persistent ? join(root, 'native.sqlite') : ':memory:'
  const store = new Store(path, { ...options })
  await seedDemo(store)
  t.after(() => store.close())
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, 'demo-household')
  await selectProfile(store, device, 'pedro')
  const pedro = active(store, device)
  /** A production API request from Pedro's native session. */
  const req = (route: string, method = 'GET', payload?: unknown) =>
    new Request(`http://lantern.local/api/${route}`, {
      method,
      headers: {
        Cookie: `lantern_device=${raw}`,
        Origin: 'http://lantern.local',
        'X-Lantern-Request': '1',
        'X-Lantern-Profile': 'pedro',
        ...(['GET', 'HEAD'].includes(method) ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(payload ?? {}) }),
    })
  /** Server restart: a new Store over the same database, optionally with new configuration. */
  const reopen = (current: Store, overrides: Row = {}) => {
    current.close()
    const next = new Store(path, { ...options, ...overrides })
    t.after(() => next.close())
    return next
  }
  updateAcquisitionPolicy(store, store.one('SELECT * FROM titles WHERE id=?', 'sintel')!, {
    audioMode: 'auto',
    originalLanguage: 'en',
    minHeight: 0,
    maxHeight: null,
    note: '',
  })
  const serve = (built: BuiltTorrent) => {
    state.known.push(built)
    state.artifact = built.bytes
    state.release.mode = 'torrent'
  }
  /**
   * BEP 9 metadata arrival for a magnet-added torrent. libtorrent 2.0 sets the full
   * info hashes from the metadata; a hybrid gains its v2 hash and `get_best()` moves
   * to the truncated v2, so Deluge's alert handlers (keyed by v1) stop seeing it.
   */
  const metadata = (entry: DgEntry) => {
    const built = state.known.find((k) => k.v1 === entry.lt.v1)
    if (!built) throw new Error('unknown fixture torrent')
    entry.lt = { v1: built.v1, v2: built.v2 }
    entry.built = built
    if (best(entry.lt) !== entry.key) {
      entry.tracked = false
      return
    }
    const fresh = entryFor(built, entry.lt, entry.downloadLocation, entry.trackers)
    Object.assign(entry, { ...fresh, key: entry.key })
  }
  /** Every wanted file verified on disk; Deluge reports Seeding under the existing policy. */
  const complete = (entry: DgEntry, dir = '/downloads') => {
    if (!entry.tracked) {
      // Deluge never sees the finished alert for a re-keyed handle.
      entry.totalRemaining = 0
      return
    }
    for (const [i, f] of entry.files.entries())
      if (entry.filePriorities[i] > 0) entry.fileProgress[i] = f.size ? 1 : 0
    Object.assign(entry, {
      state: 'Seeding',
      isFinished: true,
      progress: 100,
      totalRemaining: 0,
      downloadLocation: dir,
    })
  }
  /**
   * Re-keyed magnets never saved their metadata/resume file: restart reloads
   * the stored v1 magnet without metadata, so another arrival stalls again.
   * Torrent-file entries keep their metadata and best-hash key.
   */
  const restart = () => {
    state.sessions.clear()
    for (const e of state.torrents) {
      if (!e.tracked)
        Object.assign(
          e,
          entryFor(undefined, { v1: e.lt.v1, v2: null }, e.downloadLocation, e.trackers),
        )
      e.key = best(e.lt)
    }
  }
  return {
    store,
    pedro,
    state,
    root,
    options,
    url,
    port,
    req,
    reopen,
    serve,
    metadata,
    complete,
    restart,
  }
}
