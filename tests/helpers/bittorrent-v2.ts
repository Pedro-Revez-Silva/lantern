import type { TestContext } from 'node:test'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { Store, seedDemo, id, digest, type Row } from '../../src/server/store.ts'
import { active, attachAccount, selectProfile } from '../../src/server/domain.ts'
import { updateAcquisitionPolicy } from '../../src/server/acquisition-policy.ts'

// ------------------------------------------------------------- bencode / torrent builders

export type BValue = number | bigint | string | Buffer | BValue[] | { [key: string]: BValue }
/** Canonical bencode. `unsorted` keeps insertion order to produce non-canonical dictionaries. */
export function bencode(value: BValue, unsorted = false): Buffer {
  if (typeof value === 'number' || typeof value === 'bigint') return Buffer.from(`i${value}e`)
  if (typeof value === 'string') value = Buffer.from(value)
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(`${value.length}:`), value])
  if (Array.isArray(value))
    return Buffer.concat([
      Buffer.from('l'),
      ...value.map((v) => bencode(v, unsorted)),
      Buffer.from('e'),
    ])
  const keys = Object.keys(value).map((k) => Buffer.from(k, 'latin1'))
  if (!unsorted) keys.sort(Buffer.compare)
  return Buffer.concat([
    Buffer.from('d'),
    ...keys.flatMap((k) => [bencode(k), bencode(value[k.toString('latin1')], unsorted)]),
    Buffer.from('e'),
  ])
}
const sha256 = (...parts: Buffer[]) => {
  const h = createHash('sha256')
  for (const p of parts) h.update(p)
  return h.digest()
}
const sha1 = (b: Buffer) => createHash('sha1').update(b).digest()
const BLOCK = 16384
/** BEP 52 Merkle tree for one file: pieces root and piece layer. */
export function merkle(content: Buffer, pieceLength: number) {
  const leaves: Buffer[] = []
  for (let i = 0; i < content.length; i += BLOCK)
    leaves.push(sha256(content.subarray(i, i + BLOCK)))
  let width = 1
  while (width < leaves.length) width *= 2
  const zero = Buffer.alloc(32)
  while (leaves.length < width) leaves.push(zero)
  let level = leaves,
    height = 0
  let layer: Buffer | undefined
  const perPiece = Math.log2(pieceLength / BLOCK)
  while (true) {
    if (height === perPiece && content.length > pieceLength)
      layer = Buffer.concat(level.slice(0, Math.ceil(content.length / pieceLength)))
    if (level.length === 1) break
    const next: Buffer[] = []
    for (let i = 0; i < level.length; i += 2) next.push(sha256(level[i], level[i + 1]))
    level = next
    height++
  }
  return { root: level[0], layer }
}
export type BuiltTorrent = {
  bytes: Buffer
  info: Buffer
  v1: string | null
  v2: string | null
  name: string
  files: { path: string; content: Buffer }[]
}
/**
 * Build a v1, v2 or hybrid torrent with real piece hashes. Multi-file hybrids get
 * BEP 47 pad files so v1 and v2 piece alignment match, as libtorrent creates them.
 */
export function buildTorrent(
  version: 'v1' | 'v2' | 'hybrid',
  files: { path: string; content: Buffer }[],
  options: {
    pieceLength?: number
    name?: string
    mutateInfo?: (info: Row) => void
    outer?: Row
  } = {},
): BuiltTorrent {
  const pieceLength = options.pieceLength ?? BLOCK
  // v2 file trees are ordered by raw key bytes; hybrids list v1 files in that same order.
  if (version !== 'v1' && files.length > 1) {
    const order = (a: string, b: string) => {
      const x = a.split('/'),
        y = b.split('/')
      for (let i = 0; i < Math.min(x.length, y.length); i++) {
        const c = Buffer.compare(Buffer.from(x[i]), Buffer.from(y[i]))
        if (c) return c
      }
      return x.length - y.length
    }
    files = [...files].sort((a, b) => order(a.path, b.path))
  }
  const name = options.name ?? (files.length === 1 ? files[0].path : 'payload')
  const info: Row = { name, 'piece length': pieceLength }
  const layers: Row = {}
  if (version !== 'v1') {
    info['meta version'] = 2
    const tree: Row = {}
    for (const f of files) {
      // BEP 52 / libtorrent: multi-file tree paths are relative to the torrent directory.
      const parts = files.length === 1 ? [name] : f.path.split('/')
      let node = tree
      for (const p of parts.slice(0, -1)) node = node[p] ??= {}
      const { root, layer } = merkle(f.content, pieceLength)
      node[parts.at(-1)!] = {
        '': f.content.length ? { length: f.content.length, 'pieces root': root } : { length: 0 },
      }
      if (layer) layers[root.toString('latin1')] = layer
    }
    info['file tree'] = tree
  }
  if (version !== 'v2') {
    const chunks: Buffer[] = []
    if (files.length === 1) {
      info.length = files[0].content.length
      chunks.push(files[0].content)
    } else {
      const list: Row[] = []
      files.forEach((f, i) => {
        list.push({ length: f.content.length, path: f.path.split('/') })
        chunks.push(f.content)
        const rem = f.content.length % pieceLength
        if (version === 'hybrid' && i < files.length - 1 && rem) {
          list.push({
            attr: 'p',
            length: pieceLength - rem,
            path: ['.pad', String(pieceLength - rem)],
          })
          chunks.push(Buffer.alloc(pieceLength - rem))
        }
      })
      info.files = list
    }
    const data = Buffer.concat(chunks),
      pieces: Buffer[] = []
    for (let i = 0; i < data.length; i += pieceLength)
      pieces.push(sha1(data.subarray(i, i + pieceLength)))
    info.pieces = Buffer.concat(pieces)
  }
  options.mutateInfo?.(info)
  const encodedInfo = bencode(info as BValue)
  const outer: Row = {
    announce: 'http://tracker.invalid/announce',
    info: '__INFO__',
    ...options.outer,
  }
  if (version !== 'v1' && Object.keys(layers).length && !options.outer?.['piece layers'])
    outer['piece layers'] = layers
  const keys = Object.keys(outer).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  const bytes = Buffer.concat([
    Buffer.from('d'),
    ...keys.flatMap((k) => [bencode(k), k === 'info' ? encodedInfo : bencode(outer[k] as BValue)]),
    Buffer.from('e'),
  ])
  return {
    bytes,
    info: encodedInfo,
    v1: version === 'v2' ? null : sha1(encodedInfo).toString('hex'),
    v2: version === 'v1' ? null : sha256(encodedInfo).toString('hex'),
    name,
    files,
  }
}
export const magnetFor = (
  t: { v1: string | null; v2: string | null },
  kinds: ('btih' | 'btmh')[],
) =>
  'magnet:?' +
  kinds.map((k) => (k === 'btih' ? `xt=urn:btih:${t.v1}` : `xt=urn:btmh:1220${t.v2}`)).join('&') +
  '&dn=release'

// ------------------------------------------------------------- isolated Prowlarr / qBittorrent

export type QbEntry = Row & {
  hash: string
  infohash_v1: string
  infohash_v2: string
  progress: number
  amount_left: number
  state: string
  save_path: string
}
/**
 * qBittorrent 5.x / libtorrent 2 model:
 * - TorrentID (`hash`) = truncated v2 when a v2 hash exists, else v1 (`get_best()`).
 * - `torrents/info?hashes=` matches TorrentIDs only (`TorrentFilter::matchHash`).
 * - A hybrid added from a v1 magnet is re-keyed to the truncated v2 once metadata arrives.
 * - Duplicate adds (by v1, v2 or hybrid alternate ID) are rejected.
 */
export async function v2Fixture(t: TestContext, persistent = false) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'bittorrent-v2-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const state = {
    release: {
      title: 'Sintel 2010 English 720p',
      infoHash: undefined as string | undefined,
      mode: 'torrent' as 'torrent' | 'redirect-magnet' | 'body-magnet' | 'magnet-url',
    },
    artifact: Buffer.alloc(0) as Buffer,
    magnet: '',
    /** Registry: uploaded bytes or magnet hashes → full identity, as libtorrent would compute. */
    known: [] as BuiltTorrent[],
    torrents: [] as QbEntry[],
    files: [] as Row[],
    addCalls: 0,
    addMode: 'text' as 'text' | 'json',
    dropAdd: false,
    infoFields: true,
    libtorrent: '2.0.11.0',
    infoQueries: [] as URLSearchParams[],
    fileQueries: [] as string[],
    requests: [] as string[],
    posts: [] as Row[],
    beforeAdd: null as null | (() => void),
  }
  const idOf = (v1: string, v2: string) => (v2 ? v2.slice(0, 40) : v1)
  const view = (e: QbEntry) => {
    if (state.infoFields) return e
    const { infohash_v1, infohash_v2, ...rest } = e
    return rest
  }
  const find = (v1: string, v2: string) =>
    state.torrents.find((e) => (v1 && e.infohash_v1 === v1) || (v2 && e.infohash_v2 === v2))
  const server = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://fixture')
    state.requests.push(u.pathname + u.search)
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c)
    const body = Buffer.concat(chunks)
    if (
      u.pathname.startsWith('/prowlarr/') &&
      req.headers['x-api-key'] !== 'fixture-prowlarr-key'
    ) {
      res.statusCode = 401
      return res.end()
    }
    res.setHeader('Content-Type', 'application/json')
    const port = (server.address() as { port: number }).port
    if (u.pathname === '/prowlarr/api/v1/indexer')
      return res.end(
        JSON.stringify([
          { id: 7, name: 'Public', definitionName: 'Other', enable: true, protocol: 'torrent' },
        ]),
      )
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
      return res.end(JSON.stringify([release]))
    }
    if (u.pathname === '/prowlarr/7/download') {
      if (state.release.mode === 'redirect-magnet') {
        res.statusCode = 302
        res.setHeader('Location', state.magnet)
        return res.end()
      }
      res.setHeader('Content-Type', 'application/x-bittorrent')
      return res.end(
        state.release.mode === 'body-magnet' ? Buffer.from(state.magnet) : state.artifact,
      )
    }
    if (u.pathname === '/qb/api/v2/auth/login') {
      res.setHeader('Set-Cookie', 'SID=fixture-session; HttpOnly; Path=/')
      return res.end('Ok.')
    }
    if (req.headers.cookie !== 'SID=fixture-session') {
      res.statusCode = 403
      return res.end()
    }
    if (u.pathname === '/qb/api/v2/app/buildInfo')
      return res.end(JSON.stringify({ qt: '6.8.0', libtorrent: state.libtorrent, bitness: 64 }))
    if (u.pathname === '/qb/api/v2/torrents/info') {
      state.infoQueries.push(u.searchParams)
      const hashes = u.searchParams.get('hashes')
      let list = state.torrents
      if (hashes) {
        // TorrentID::fromString accepts exactly 40 hex characters.
        const ids = hashes
          .split('|')
          .filter((h) => /^[a-f0-9]{40}$/i.test(h))
          .map((h) => h.toLowerCase())
        list = list.filter((e) => ids.includes(e.hash))
      }
      const offset = Number(u.searchParams.get('offset') || 0),
        limit = Number(u.searchParams.get('limit') || 0)
      list = list.slice(offset, limit > 0 ? offset + limit : undefined)
      return res.end(JSON.stringify(list.map(view)))
    }
    if (u.pathname === '/qb/api/v2/torrents/files') {
      const hash = u.searchParams.get('hash') ?? ''
      state.fileQueries.push(hash)
      if (!state.torrents.some((e) => e.hash === hash.toLowerCase())) {
        res.statusCode = 404
        return res.end()
      }
      return res.end(JSON.stringify(state.files))
    }
    if (u.pathname === '/qb/api/v2/torrents/add') {
      state.addCalls++
      state.beforeAdd?.()
      const form = await new Request('http://fixture/add', {
        method: 'POST',
        headers: { 'content-type': String(req.headers['content-type']) },
        body,
      }).formData()
      state.posts.push(Object.fromEntries([...form.keys()].map((k) => [k, String(form.get(k))])))
      let v1 = '',
        v2 = '',
        metadata = true
      const urls = form.get('urls'),
        file = form.get('torrents')
      if (typeof urls === 'string') {
        const params = new URL(urls).searchParams.getAll('xt')
        v1 =
          params
            .find((x) => x.startsWith('urn:btih:'))
            ?.slice(9)
            .toLowerCase() ?? ''
        v2 =
          params
            .find((x) => x.startsWith('urn:btmh:1220'))
            ?.slice(13)
            .toLowerCase() ?? ''
        metadata = false
      } else if (file && typeof file !== 'string') {
        const bytes = Buffer.from(await file.arrayBuffer())
        const built = state.known.find((k) => k.bytes.equals(bytes))
        if (!built) {
          res.statusCode = 415
          return res.end('Fails.')
        }
        v1 = built.v1 ?? ''
        v2 = built.v2 ?? ''
      }
      if (v2 && !/^2\./.test(state.libtorrent)) {
        // libtorrent 1.2 cannot load v2-only metadata; hybrids are handled as v1.
        if (!v1) {
          res.statusCode = state.addMode === 'json' ? 409 : 200
          return res.end(state.addMode === 'json' ? '' : 'Fails.')
        }
        v2 = ''
      }
      if (find(v1, v2) || (!v2 && state.torrents.some((e) => e.infohash_v1 === v1))) {
        if (state.addMode === 'json') {
          res.statusCode = 409
          return res.end()
        }
        return res.end('Fails.')
      }
      const entry: QbEntry = {
        hash: idOf(v1, v2),
        infohash_v1: v1,
        infohash_v2: v2,
        name: 'release',
        progress: metadata ? 0.25 : 0,
        amount_left: metadata ? 750000 : 0,
        state: metadata ? 'downloading' : 'metaDL',
        save_path: String(form.get('savepath') ?? ''),
        tags: String(form.get('tags') ?? ''),
      }
      state.torrents.push(entry)
      if (state.dropAdd) return res.destroy()
      if (state.addMode === 'json')
        return res.end(
          JSON.stringify({
            success_count: 1,
            failure_count: 0,
            pending_count: 0,
            added_torrent_ids: [entry.hash],
          }),
        )
      return res.end('Ok.')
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
  const options = {
    demo: true,
    allowDemoAcquisition: true,
    prowlarrUrl: `http://127.0.0.1:${port}/prowlarr/`,
    prowlarrKey: 'fixture-prowlarr-key',
    ptPtIndexerId: 99,
    qbittorrentUrl: `http://127.0.0.1:${port}/qb/`,
    qbittorrentUsername: 'fixture-user',
    qbittorrentPassword: 'fixture-password',
    downloadRoot: root,
    downloadClientPath: '/downloads',
  }
  const store = new Store(persistent ? join(root, 'native.sqlite') : ':memory:', options)
  await seedDemo(store)
  t.after(() => store.close())
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, 'demo-household')
  await selectProfile(store, device, 'pedro')
  const pedro = active(store, device)
  updateAcquisitionPolicy(store, store.one('SELECT * FROM titles WHERE id=?', 'sintel')!, {
    audioMode: 'auto',
    originalLanguage: 'en',
    minHeight: 0,
    maxHeight: null,
    note: '',
  })
  /** Serve a built torrent as the Prowlarr artifact and register it with the qB model. */
  const serve = (built: BuiltTorrent) => {
    state.known.push(built)
    state.artifact = built.bytes
    state.release.mode = 'torrent'
  }
  /** Simulate BEP 9 metadata arrival: hybrids added by v1 are re-keyed to truncated v2. */
  const metadata = (entry: QbEntry) => {
    const built = state.known.find(
      (k) =>
        (entry.infohash_v1 && k.v1 === entry.infohash_v1) ||
        (entry.infohash_v2 && k.v2 === entry.infohash_v2),
    )
    if (!built) throw new Error('unknown fixture torrent')
    entry.infohash_v1 = built.v1 ?? ''
    entry.infohash_v2 = built.v2 ?? ''
    entry.hash = idOf(entry.infohash_v1, entry.infohash_v2)
    Object.assign(entry, { state: 'downloading', progress: 0.25, amount_left: 750000 })
  }
  const complete = (entry: QbEntry) =>
    Object.assign(entry, {
      progress: 1,
      amount_left: 0,
      state: 'uploading',
      save_path: '/downloads',
    })
  return { store, pedro, state, root, options, serve, metadata, complete }
}
