import { createHash } from 'node:crypto'
import { Store, fail, HttpError, type Row } from './store.ts'
import { checkpoint, executionSignal } from './execution.ts'

export function serviceBase(value: string | undefined) {
  try {
    const u = new URL(value!)
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash)
      throw new Error()
    u.pathname = u.pathname.replace(/\/?$/, '/')
    return u
  } catch {
    return fail(503, 'Check the acquisition service URL configuration.')
  }
}
export async function bounded(response: Response, maximum = 3000000) {
  if (Number(response.headers.get('Content-Length')) > maximum) {
    await response.body?.cancel()
    return fail(502, 'The acquisition service response is too large.')
  }
  const reader = response.body?.getReader()
  if (!reader) return Buffer.alloc(0)
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const r = await reader.read()
    if (r.done) break
    size += r.value.length
    if (size > maximum) {
      await reader.cancel()
      return fail(502, 'The acquisition service response is too large.')
    }
    chunks.push(r.value)
  }
  return Buffer.concat(chunks)
}
async function request(store: Store, url: URL, init: RequestInit) {
  checkpoint(store)
  try {
    return await fetch(url, { ...init, redirect: 'manual', signal: executionSignal(store, 15000) })
  } catch {
    return fail(
      502,
      'The acquisition service could not be reached. Refresh before retrying a dispatch.',
    )
  }
}
export async function prowlarr(store: Store, path: string) {
  if (!store.options.prowlarrKey) return fail(503, 'Prowlarr is not configured.')
  const response = await request(store, new URL(path, serviceBase(store.options.prowlarrUrl)), {
    headers: { 'X-Api-Key': store.options.prowlarrKey, Accept: 'application/json' },
  })
  if (!response.ok) {
    await response.body?.cancel()
    return fail(
      502,
      'Prowlarr could not complete this request. Check its configuration and indexer health.',
    )
  }
  try {
    return JSON.parse((await bounded(response)).toString()) as Row | Row[]
  } catch (e) {
    if (e instanceof HttpError) throw e
    return fail(502, 'Prowlarr returned invalid metadata.')
  }
}
type Login = { cookie: string; expires: number }
const sessions = new WeakMap<Store, Promise<Login>>()
async function login(store: Store) {
  const response = await request(
    store,
    new URL('api/v2/auth/login', serviceBase(store.options.qbittorrentUrl)),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: serviceBase(store.options.qbittorrentUrl).href,
      },
      body: new URLSearchParams({
        username: store.options.qbittorrentUsername || '',
        password: store.options.qbittorrentPassword || '',
      }),
    },
  )
  const cookie = response.headers.get('Set-Cookie')?.match(/(?:^|,\s*)SID=([^;\s,]+)/)?.[1]
  const result = (await bounded(response, 4096)).toString().trim()
  if (!response.ok || !cookie || result !== 'Ok.')
    return fail(502, 'qBittorrent sign-in failed. Check the server credentials.')
  return { cookie: `SID=${cookie}`, expires: Date.now() + 600000 }
}
export async function qbittorrent(store: Store, path: string, body?: BodyInit) {
  let pending = sessions.get(store)
  if (!pending) {
    pending = login(store)
    sessions.set(store, pending)
  }
  let session: Login
  try {
    session = await pending
  } catch (e) {
    sessions.delete(store)
    throw e
  }
  if (session.expires < Date.now()) {
    sessions.delete(store)
    return qbittorrent(store, path, body)
  }
  const send = () =>
    request(store, new URL(`api/v2/${path}`, serviceBase(store.options.qbittorrentUrl)), {
      method: body ? 'POST' : 'GET',
      headers: { Cookie: session.cookie, Referer: serviceBase(store.options.qbittorrentUrl).href },
      ...(body ? { body } : {}),
    })
  let response = await send()
  if (response.status === 403) {
    await response.body?.cancel()
    sessions.delete(store)
    const next = login(store)
    sessions.set(store, next)
    try {
      session = await next
    } catch (e) {
      sessions.delete(store)
      throw e
    }
    response = await send()
  }
  if (!response.ok) {
    await response.body?.cancel()
    return fail(502, 'qBittorrent could not complete this request.')
  }
  return response
}
export async function qbJson(store: Store, path: string) {
  const response = await qbittorrent(store, path)
  try {
    const value = JSON.parse((await bounded(response)).toString())
    if (!Array.isArray(value)) throw new Error()
    return value as Row[]
  } catch (e) {
    if (e instanceof HttpError) throw e
    return fail(502, 'qBittorrent returned invalid metadata.')
  }
}
function magnetHash(url: string) {
  const u = new URL(url)
  if (u.protocol !== 'magnet:') return fail(502, 'Unsupported download artifact.')
  const value = u.searchParams
    .getAll('xt')
    .find((x) => /^urn:btih:/i.test(x))
    ?.slice(9)
  if (value && /^[a-f0-9]{40}$/i.test(value)) return value.toLowerCase()
  if (value && /^[a-z2-7]{32}$/i.test(value)) {
    let bits = 0,
      acc = 0
    const bytes: number[] = []
    for (const c of value.toUpperCase()) {
      acc = (acc << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c)
      bits += 5
      if (bits >= 8) {
        bits -= 8
        bytes.push((acc >> bits) & 255)
      }
    }
    return Buffer.from(bytes).toString('hex')
  }
  return fail(502, 'A BitTorrent v1/hybrid info hash is required for tracked dispatch.')
}
export function torrentHash(bytes: Buffer) {
  let offset = 0,
    nodes = 0,
    info: Buffer | undefined,
    pieces = false
  const string = () => {
    const start = offset
    while (offset < bytes.length && bytes[offset] >= 48 && bytes[offset] <= 57) offset++
    if (offset === start || bytes[offset] !== 58) fail(502, 'Invalid torrent metadata.')
    const length = Number(bytes.subarray(start, offset).toString())
    offset++
    if (!Number.isSafeInteger(length) || length < 0 || offset + length > bytes.length)
      fail(502, 'Invalid torrent metadata.')
    const value = bytes.subarray(offset, offset + length)
    offset += length
    return value
  }
  const walk = (depth: number, parent = ''): void => {
    if (depth > 30 || ++nodes > 100000 || offset >= bytes.length)
      fail(502, 'Invalid torrent metadata.')
    const ch = bytes[offset]
    if (ch >= 48 && ch <= 57) {
      string()
      return
    }
    if (ch === 105) {
      const end = bytes.indexOf(101, ++offset)
      if (end < 0 || !/^-?\d{1,20}$/.test(bytes.subarray(offset, end).toString()))
        fail(502, 'Invalid torrent metadata.')
      offset = end + 1
      return
    }
    if (ch !== 100 && ch !== 108) fail(502, 'Invalid torrent metadata.')
    offset++
    while (offset < bytes.length && bytes[offset] !== 101) {
      const key = ch === 100 ? string().toString() : ''
      const begin = offset
      walk(depth + 1, key)
      if (depth === 0 && key === 'info') {
        if (info) fail(502, 'Duplicate torrent info dictionary.')
        info = bytes.subarray(begin, offset)
      }
      if (depth === 1 && parent === 'info' && key === 'pieces') pieces = true
    }
    if (bytes[offset++] !== 101) fail(502, 'Invalid torrent metadata.')
  }
  if (bytes[0] !== 100) fail(502, 'Invalid torrent metadata.')
  walk(0)
  if (offset !== bytes.length || !info || info[0] !== 100 || !pieces)
    fail(502, 'A BitTorrent v1/hybrid torrent is required for tracked dispatch.')
  return createHash('sha1').update(info!).digest('hex')
}
export async function downloadArtifact(store: Store, release: Row) {
  const address = release.downloadUrl || release.magnetUrl
  if (typeof address !== 'string') return fail(502, 'This release has no downloadable artifact.')
  let bytes: Buffer | undefined, magnet: string | undefined
  if (address.startsWith('magnet:')) magnet = address
  else {
    let url: URL
    try {
      url = new URL(address)
    } catch {
      return fail(502, 'Invalid provider download address.')
    }
    const base = serviceBase(store.options.prowlarrUrl)
    const paths = [
      `${base.pathname}${release.indexerId}/download`,
      `${base.pathname}api/v1/indexer/${release.indexerId}/download`,
    ]
    if (url.origin !== base.origin || !paths.includes(url.pathname) || url.username || url.password)
      return fail(502, 'The download must use the configured Prowlarr proxy.')
    const response = await request(store, url, {
      headers: { 'X-Api-Key': store.options.prowlarrKey! },
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('Location')
      await response.body?.cancel()
      if (!location?.startsWith('magnet:'))
        return fail(
          502,
          'Configure this Prowlarr indexer to proxy torrent downloads; external HTTP redirects are not followed.',
        )
      magnet = location
    } else {
      if (!response.ok) {
        await response.body?.cancel()
        return fail(502, 'Prowlarr could not retrieve this release.')
      }
      bytes = await bounded(response, 4000000)
      if (bytes.subarray(0, 7).toString() === 'magnet:') {
        magnet = bytes.toString().trim()
        bytes = undefined
      }
    }
  }
  const hash = magnet ? magnetHash(magnet) : torrentHash(bytes!)
  if (
    release.infoHash &&
    /^[a-f0-9]{40}$/i.test(release.infoHash) &&
    release.infoHash.toLowerCase() !== hash
  )
    fail(502, 'The downloaded torrent hash does not match the selected release.')
  return { hash, bytes, magnet }
}
export async function addTorrent(
  store: Store,
  artifact: Awaited<ReturnType<typeof downloadArtifact>>,
  tag: string,
) {
  const body = new FormData()
  if (artifact.magnet) body.set('urls', artifact.magnet)
  else
    body.set(
      'torrents',
      new Blob([new Uint8Array(artifact.bytes!)], { type: 'application/x-bittorrent' }),
      'release.torrent',
    )
  body.set('savepath', store.options.downloadClientPath || store.options.downloadRoot!)
  body.set('autoTMM', 'false')
  body.set('skip_checking', 'false')
  body.set('tags', tag)
  const response = await qbittorrent(store, 'torrents/add', body)
  return (await bounded(response, 4096)).toString().trim() === 'Ok.'
}
