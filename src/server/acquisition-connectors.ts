import { Store, fail, HttpError, type Row } from './store.ts'
import { checkpoint, executionSignal } from './execution.ts'
import {
  parseTorrent,
  parseMagnet,
  applyReleaseClaim,
  artifactEvidence,
  expectedDownloaderId,
  primaryKey,
} from './torrent-identity.ts'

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
export async function qbittorrent(
  store: Store,
  path: string,
  body?: BodyInit,
  beforeMutation?: () => Promise<void>,
) {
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
    return qbittorrent(store, path, body, beforeMutation)
  }
  const send = async () => {
    await beforeMutation?.()
    return request(store, new URL(`api/v2/${path}`, serviceBase(store.options.qbittorrentUrl)), {
      method: body ? 'POST' : 'GET',
      headers: { Cookie: session.cookie, Referer: serviceBase(store.options.qbittorrentUrl).href },
      ...(body ? { body } : {}),
    })
  }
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
/** Primary key of a .torrent (v1 SHA-1 for v1/hybrid, full SHA-256 for v2-only). */
export function torrentHash(bytes: Buffer) {
  return primaryKey(parseTorrent(bytes).identity)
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
  const parsed = magnet ? undefined : parseTorrent(bytes!)
  const declared = magnet ? parseMagnet(magnet) : parsed!.identity
  const claimed = applyReleaseClaim(declared, release.infoHash)
  const identity = claimed.identity
  return {
    hash: primaryKey(identity),
    identity,
    version: parsed?.version,
    evidence: [
      ...artifactEvidence(identity, magnet ? 'magnet' : 'torrent-file'),
      ...claimed.evidence,
    ],
    bytes,
    magnet,
  }
}
export type DownloadArtifact = Awaited<ReturnType<typeof downloadArtifact>>
/**
 * libtorrent 1.2 builds of qBittorrent cannot download v2-only torrents. Hybrids
 * still work there through their v1 description.
 */
export async function requireV2Client(store: Store) {
  const response = await qbittorrent(store, 'app/buildInfo')
  let info: Row
  try {
    info = JSON.parse((await bounded(response, 65536)).toString())
  } catch (e) {
    if (e instanceof HttpError) throw e
    return fail(502, 'qBittorrent returned invalid build information.')
  }
  const major = Number(/^(\d+)\./.exec(String(info?.libtorrent ?? ''))?.[1])
  if (!(major >= 2))
    fail(
      409,
      'This qBittorrent build uses libtorrent 1.x and cannot download BitTorrent v2-only torrents.',
    )
}
export async function addTorrent(
  store: Store,
  artifact: DownloadArtifact,
  tag: string,
  beforeMutation?: () => Promise<void>,
  savePath?: string,
): Promise<'accepted' | 'rejected' | 'uncertain'> {
  const body = new FormData()
  if (artifact.magnet) body.set('urls', artifact.magnet)
  else
    body.set(
      'torrents',
      new Blob([new Uint8Array(artifact.bytes!)], { type: 'application/x-bittorrent' }),
      'release.torrent',
    )
  body.set(
    'savepath',
    savePath ?? (store.options.downloadClientPath || store.options.downloadRoot!),
  )
  body.set('autoTMM', 'false')
  body.set('skip_checking', 'false')
  body.set('tags', tag)
  const response = await qbittorrent(store, 'torrents/add', body, beforeMutation)
  const text = (await bounded(response, 65536)).toString().trim()
  if (text === 'Ok.') return 'accepted'
  if (text === 'Fails.') return 'rejected'
  // qBittorrent API >= 2.13 (master) answers with JSON and 409 when nothing was added.
  try {
    const result = JSON.parse(text)
    const ids = Array.isArray(result?.added_torrent_ids)
      ? result.added_torrent_ids.map((x: unknown) => String(x).toLowerCase())
      : []
    const expected = expectedDownloaderId(artifact.identity)
    if (expected && ids.includes(expected)) return 'accepted'
    if (artifact.identity.v1 && ids.includes(artifact.identity.v1)) return 'accepted'
    if (!ids.length && !Number(result?.pending_count) && Number(result?.failure_count) > 0)
      return 'rejected'
  } catch {}
  return 'uncertain'
}
