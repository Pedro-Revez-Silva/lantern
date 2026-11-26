import type { TestContext } from 'node:test'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { Store, seedDemo, id, digest, type Row } from '../../src/server/store.ts'
import { active, attachAccount, selectProfile } from '../../src/server/domain.ts'
import { updateAcquisitionPolicy } from '../../src/server/acquisition-policy.ts'
import { bdecode } from '../../src/server/torrent-identity.ts'
import type { BuiltTorrent } from './bittorrent-v2.ts'

/** One Transmission torrent as libtransmission 4.1 stores it. */
export type TrEntry = {
  id: number
  hash_string: string
  name: string
  status: number
  error: number
  error_string: string
  percent_done: number
  left_until_done: number
  metadata_percent_complete: number
  download_dir: string
  labels: string[]
  files: { name: string; length: number; bytes_completed: number }[]
  wanted: boolean[]
  seed_ratio_mode: number
  seed_ratio_limit: number
  seed_idle_mode: number
  upload_ratio: number
}
export const TR_USER = 'fixture-tr-user'
export const TR_PASSWORD = 'fixture-tr-secret'
/** Error codes from libtransmission/rpcimpl.h (4.1.4). */
const ERR = { METHOD_NOT_FOUND: -32601, INVALID_REQUEST: -32600, PATH_NOT_ABSOLUTE: 3, CORRUPT: 9 }

/** v1 file list as libtransmission parses it: BEP 47 pad files stay ordinary entries. */
function v1Files(built: BuiltTorrent) {
  const root = bdecode(built.bytes) as { v: Map<string, Row> }
  const info = root.v.get('info')! as { v: Map<string, Row> }
  const name = (info.v.get('name') as { v: Buffer }).v.toString()
  const length = info.v.get('length') as { v: bigint } | undefined
  if (length) return [{ name, length: Number(length.v) }]
  return (info.v.get('files') as { v: { v: Map<string, Row> }[] }).v.map((f) => ({
    name: [name, ...(f.v.get('path') as { v: { v: Buffer }[] }).v.map((p) => p.v.toString())].join(
      '/',
    ),
    length: Number((f.v.get('length') as { v: bigint }).v),
  }))
}
function btih(magnet: string) {
  for (const xt of new URL(magnet).searchParams.getAll('xt'))
    if (/^urn:btih:[a-f0-9]{40}$/i.test(xt)) return xt.slice(9).toLowerCase()
  return ''
}

/**
 * Isolated Prowlarr + Transmission 4.1 JSON-RPC model:
 * - 409 + `X-Transmission-Session-Id` until the current token is sent; tokens rotate on restart.
 * - HTTP Basic authentication; 401 otherwise.
 * - Torrents keyed only by the SHA-1 v1 hash; v2-only metainfo and btmh-only magnets fail
 *   with "invalid or corrupt torrent file"; duplicates return `torrent_duplicate`.
 * - Numeric IDs are positional and renumbered on restart.
 * Also serves a qBittorrent stub that records any request, to prove no fallback.
 */
export async function transmissionFixture(t: TestContext, persistent = false) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'transmission-'))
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
    torrents: [] as TrEntry[],
    nextId: 1,
    sessionId: 'fixture-session-token-1',
    rpcVersion: '6.0.1',
    legacy: false,
    always409: false,
    reject401: false,
    redirect: false,
    dropAdd: false,
    addResult: 'normal' as 'normal' | 'mismatch' | 'garbled',
    getMismatch: false,
    wrongId: false,
    /** Every JSON-RPC method that reached the daemon, in order. */
    methods: [] as string[],
    adds: [] as Row[],
    addCalls: 0,
    handshakes: 0,
    unauthorized: 0,
    redirectHits: 0,
    qbRequests: [] as string[],
    beforeRpc: null as null | ((method: string, params: Row) => Promise<void> | void),
    before409: null as null | (() => Promise<void> | void),
  }
  const view = (e: TrEntry, fields: string[]) => {
    const out: Row = {}
    for (const f of fields) {
      if (f === 'files') out.files = e.files.map((x) => ({ ...x, begin_piece: 0, end_piece: 0 }))
      else if (f === 'file_stats')
        out.file_stats = e.files.map((x, i) => ({
          bytes_completed: x.bytes_completed,
          wanted: e.wanted[i],
          priority: 0,
        }))
      else if (f in e) out[f] = (e as Row)[f]
    }
    return out
  }
  const entryFor = (
    built: BuiltTorrent | undefined,
    hash: string,
    dir: string,
    labels: string[],
  ) => {
    const files = built ? v1Files(built) : []
    const entry: TrEntry = {
      id: state.nextId++,
      hash_string: hash,
      name: files[0]?.name.split('/')[0] ?? hash,
      status: 4,
      error: 0,
      error_string: '',
      percent_done: built ? 0.25 : 0,
      left_until_done: files.reduce((n, f) => n + f.length, 0),
      metadata_percent_complete: built ? 1 : 0,
      download_dir: dir,
      labels,
      files: files.map((f) => ({ ...f, bytes_completed: 0 })),
      wanted: files.map(() => true),
      seed_ratio_mode: 0,
      seed_ratio_limit: 2,
      seed_idle_mode: 0,
      upload_ratio: 0.5,
    }
    return entry
  }
  const server = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://fixture')
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c)
    const body = Buffer.concat(chunks)
    const port = (server.address() as { port: number }).port
    if (u.pathname.startsWith('/qb/')) {
      state.qbRequests.push(u.pathname)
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
    if (u.pathname === '/elsewhere/rpc') {
      state.redirectHits++
      return res.end('{}')
    }
    if (u.pathname !== '/transmission/rpc' && u.pathname !== '/second/transmission/rpc') {
      res.statusCode = 404
      return res.end()
    }
    // rpc-server.cc order: authentication, then the CSRF session id, then RPC handling.
    const expected = `Basic ${Buffer.from(`${TR_USER}:${TR_PASSWORD}`).toString('base64')}`
    if (state.reject401 || req.headers.authorization !== expected) {
      state.unauthorized++
      res.statusCode = 401
      res.setHeader('WWW-Authenticate', 'Basic realm="Transmission"')
      return res.end('<h1>401: Unauthorized</h1>')
    }
    if (state.redirect) {
      res.statusCode = 301
      res.setHeader('Location', `http://127.0.0.1:${port}/elsewhere/rpc`)
      return res.end()
    }
    if (state.always409 || req.headers['x-transmission-session-id'] !== state.sessionId) {
      await state.before409?.()
      state.handshakes++
      const token = state.always409 ? `rotating-${state.handshakes}` : state.sessionId
      res.statusCode = 409
      res.setHeader('X-Transmission-Session-Id', token)
      res.setHeader('X-Transmission-Rpc-Version', state.rpcVersion)
      return res.end(`<p>Your request had an invalid session_id header.</p><code>${token}</code>`)
    }
    res.setHeader('Content-Type', 'application/json; charset=UTF-8')
    let request: Row
    try {
      request = JSON.parse(body.toString())
    } catch {
      return res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700 }, id: null }))
    }
    if (state.legacy)
      // Transmission 4.0 does not know snake_case JSON-RPC methods.
      return res.end(JSON.stringify({ arguments: {}, result: 'method name not recognized' }))
    const reply = (result: Row) =>
      res.end(
        JSON.stringify({ jsonrpc: '2.0', result, id: state.wrongId ? request.id + 1 : request.id }),
      )
    const error = (code: number, message: string) =>
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          error: { code, message, data: { error_string: `/srv/private/${state.sessionId}` } },
          id: request.id,
        }),
      )
    if (request.jsonrpc !== '2.0') return error(ERR.INVALID_REQUEST, 'Invalid Request')
    const method = String(request.method),
      params: Row = request.params ?? {}
    state.methods.push(method)
    await state.beforeRpc?.(method, params)
    if (method === 'session_get')
      return reply({
        rpc_version_semver: state.rpcVersion,
        version: '4.1.4 (fixture)',
        session_id: state.sessionId,
      })
    if (method === 'torrent_get') {
      const ids: unknown[] = Array.isArray(params.ids) ? params.ids : []
      const list = state.torrents.filter((e) =>
        ids.some((x) =>
          typeof x === 'number' ? x === e.id : String(x).toLowerCase() === e.hash_string,
        ),
      )
      const fields: string[] = params.fields ?? []
      return reply({
        torrents: list.map((e) => {
          const v = view(e, fields)
          if (state.getMismatch && 'hash_string' in v) v.hash_string = 'f'.repeat(40)
          return v
        }),
      })
    }
    if (method === 'torrent_add') {
      state.addCalls++
      state.adds.push({ ...params, metainfo: params.metainfo ? '<metainfo>' : undefined })
      const dir = String(params.download_dir ?? '/var/lib/transmission/Downloads')
      if (!dir.startsWith('/'))
        return error(ERR.PATH_NOT_ABSOLUTE, 'download directory path is not absolute')
      let built: BuiltTorrent | undefined,
        hash = ''
      if (typeof params.filename === 'string' && params.filename.startsWith('magnet:')) {
        hash = btih(params.filename)
      } else if (typeof params.metainfo === 'string') {
        const bytes = Buffer.from(params.metainfo, 'base64')
        built = state.known.find((k) => k.bytes.equals(bytes))
        hash = built?.v1 ?? ''
      }
      if (!hash) return error(ERR.CORRUPT, 'invalid or corrupt torrent file')
      const existing = state.torrents.find((e) => e.hash_string === hash)
      if (existing)
        return reply({
          torrent_duplicate: { id: existing.id, name: existing.name, hash_string: hash },
        })
      const entry = entryFor(built, hash, dir, params.labels ?? [])
      state.torrents.push(entry)
      if (state.dropAdd) return res.destroy()
      if (state.addResult === 'garbled') return reply({})
      return reply({
        torrent_added: {
          id: entry.id,
          name: entry.name,
          hash_string: state.addResult === 'mismatch' ? 'e'.repeat(40) : hash,
        },
      })
    }
    return error(ERR.METHOD_NOT_FOUND, 'Method not found')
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
  const url = `http://127.0.0.1:${port}/transmission/rpc`
  const options = {
    demo: true,
    allowDemoAcquisition: true,
    prowlarrUrl: `http://127.0.0.1:${port}/prowlarr/`,
    prowlarrKey: 'fixture-prowlarr-key',
    ptPtIndexerId: 99,
    downloader: 'transmission',
    transmissionUrl: url,
    transmissionUsername: TR_USER,
    transmissionPassword: TR_PASSWORD,
    // A configured qBittorrent must never be used as a fallback.
    qbittorrentUrl: `http://127.0.0.1:${port}/qb/`,
    qbittorrentUsername: 'fixture-user',
    qbittorrentPassword: 'fixture-qb-secret',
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
  /** BEP 9 metadata arrival for a magnet: same v1 key, file list appears. */
  const metadata = (entry: TrEntry) => {
    const built = state.known.find((k) => k.v1 === entry.hash_string)
    if (!built) throw new Error('unknown fixture torrent')
    const fresh = entryFor(built, entry.hash_string, entry.download_dir, entry.labels)
    Object.assign(entry, { ...fresh, id: entry.id })
  }
  /** Every wanted file verified on disk; the torrent seeds under its existing policy. */
  const complete = (entry: TrEntry, dir = '/downloads') => {
    for (const [i, f] of entry.files.entries()) if (entry.wanted[i]) f.bytes_completed = f.length
    Object.assign(entry, {
      percent_done: 1,
      left_until_done: 0,
      metadata_percent_complete: 1,
      status: 6,
      download_dir: dir,
    })
  }
  /** Daemon restart: new CSRF token and renumbered (unstable) numeric IDs. */
  const restart = () => {
    state.sessionId = `fixture-session-token-${state.nextId + 100}`
    state.torrents.reverse().forEach((e, i) => (e.id = 1000 + i))
  }
  return {
    store,
    pedro,
    state,
    root,
    options,
    url,
    port,
    reopen,
    serve,
    metadata,
    complete,
    restart,
  }
}
