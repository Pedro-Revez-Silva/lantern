import { randomInt } from 'node:crypto'
import { Store, fail, HttpError, type Row } from './store.ts'
import { checkpoint, executionSignal } from './execution.ts'
import { bounded, type DownloadArtifact } from './acquisition-connectors.ts'
import { DOWNLOADER_LABELS, endpointDigest, type AcquisitionOptions } from './acquisition-config.ts'
import { parseMagnet, type TorrentIdentity } from './torrent-identity.ts'
import type {
  AddOutcome,
  AddPlacement,
  Downloader,
  DownloaderFile,
  DownloaderTorrent,
  Located,
} from './downloaders.ts'

/**
 * Transmission adapter for the JSON-RPC 2.0 protocol introduced in Transmission
 * 4.1.0 (`rpc_version_semver` 6.0.0). Supported range: RPC semver 6.x (Transmission
 * 4.1.x and the documented 4.2 line). The deprecated pre-4.1 protocol is refused.
 *
 * Identity limits (libtransmission 4.1): torrents are keyed by the full SHA-1 v1
 * info hash (`hash_string`). v2-only metainfo is rejected ("missing v1 metadata"),
 * btmh-only magnets carry no usable hash and no v2 hash is ever reported, so only a
 * full v1 hash can prove identity here.
 *
 * Only `session_get`, `torrent_get` and a reviewed `torrent_add` are ever sent.
 */
const METHODS = new Set(['session_get', 'torrent_get', 'torrent_add'])
type Method = 'session_get' | 'torrent_get' | 'torrent_add'
const SESSION_HEADER = 'X-Transmission-Session-Id'
const TOKEN = /^[A-Za-z0-9+/=_.-]{1,128}$/
const HEX40 = /^[a-f0-9]{40}$/
const MAX_HANDSHAKES = 2
export const TRANSMISSION_SUPPORTED = 'Transmission 4.1 or newer (RPC 6.x, JSON-RPC 2.0)'
const UNSUPPORTED = `This Transmission server does not offer a supported RPC version. Lantern supports ${TRANSMISSION_SUPPORTED}. Nothing was submitted.`
const INVALID = 'Transmission returned invalid metadata.'

/** Validate the configured RPC endpoint: http(s), no embedded credentials, a path ending in `rpc`. */
export function transmissionEndpoint(value: string | undefined) {
  try {
    const u = new URL(value!)
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash)
      throw new Error()
    u.pathname = u.pathname.replace(/\/+$/, '')
    if (!/(?:^|\/)rpc$/.test(u.pathname)) throw new Error()
    return u
  } catch {
    return fail(
      503,
      'Check the Transmission RPC URL configuration: an http(s) URL ending in /rpc, without credentials.',
    )
  }
}
function config(store: Store) {
  const options = store.options as AcquisitionOptions
  const url = transmissionEndpoint(options.transmissionUrl)
  const user = options.transmissionUsername ?? '',
    password = options.transmissionPassword ?? ''
  if (
    !!user !== !!password ||
    user.includes(':') ||
    /[\0-\x1f\x7f]/.test(user) ||
    /[\0-\x1f\x7f]/.test(password)
  )
    fail(503, 'Check the Transmission RPC credentials configuration.')
  return {
    url,
    endpoint: endpointDigest('transmission', url.href),
    // HTTP Basic credentials exist only in this runtime header.
    authorization: user ? `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` : null,
  }
}

const tokens = new WeakMap<Store, Map<string, string>>()
const capabilities = new WeakMap<Store, Map<string, number>>()
type Reply = { result: Row; error?: undefined } | { error: { code: number }; result?: undefined }

/** One bounded JSON-RPC exchange, with the documented 409 session-id handshake. */
async function rpc(
  store: Store,
  method: Method,
  params: Row,
  limit = 3000000,
  beforeMutation?: () => Promise<void>,
): Promise<Reply> {
  if (!METHODS.has(method)) fail(500, 'Unsupported downloader call.')
  const { url, endpoint, authorization } = config(store)
  let session = tokens.get(store)
  if (!session) tokens.set(store, (session = new Map()))
  const id = randomInt(1, 2 ** 31 - 1)
  const body = JSON.stringify({ jsonrpc: '2.0', method, params, id })
  for (let handshake = 0; ; handshake++) {
    checkpoint(store)
    if (method === 'torrent_add') await beforeMutation?.()
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    }
    const token = session.get(endpoint)
    if (token) headers[SESSION_HEADER] = token
    if (authorization) headers.Authorization = authorization
    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body,
        redirect: 'manual',
        signal: executionSignal(store, 15000),
      })
    } catch {
      return fail(502, 'Transmission could not be reached. Refresh before retrying a dispatch.')
    }
    if (response.status === 409) {
      // The CSRF check runs before any RPC handling, so resending is safe.
      const next = response.headers.get(SESSION_HEADER)
      await response.body?.cancel()
      if (handshake >= MAX_HANDSHAKES || !next || !TOKEN.test(next) || next === token)
        return fail(502, 'Transmission rejected the RPC session handshake.')
      session.set(endpoint, next)
      continue
    }
    if (response.status !== 200) await response.body?.cancel()
    if (response.status === 401)
      return fail(502, 'Transmission sign-in failed. Check the RPC credentials.')
    if (response.status === 403)
      return fail(
        502,
        'Transmission refused this server. Check its RPC whitelist and brute-force protection.',
      )
    if (response.status === 421)
      return fail(
        502,
        'Transmission does not accept this host name. Add it to its RPC host whitelist.',
      )
    if (response.status >= 300 && response.status < 400)
      return fail(
        502,
        'Transmission redirected the RPC request. Configure the exact RPC URL; redirects are not followed.',
      )
    if (response.status !== 200) return fail(502, 'Transmission could not complete this request.')
    let reply: Row
    try {
      reply = JSON.parse((await bounded(response, limit)).toString())
    } catch (e) {
      if (e instanceof HttpError) throw e
      return fail(502, INVALID)
    }
    checkpoint(store)
    // Pre-4.1 servers answer with the deprecated bespoke envelope.
    if (!reply || typeof reply !== 'object' || reply.jsonrpc !== '2.0')
      return fail(409, UNSUPPORTED)
    if (reply.id !== id) return fail(502, INVALID)
    if (reply.error && typeof reply.error === 'object' && Number.isInteger(reply.error.code))
      // Server messages and error data are never surfaced: they may contain paths.
      return { error: { code: reply.error.code } }
    if (!reply.result || typeof reply.result !== 'object' || Array.isArray(reply.result))
      return fail(502, INVALID)
    return { result: reply.result }
  }
}

/** Confirm a supported RPC version on this endpoint; cached briefly per endpoint. */
async function requireSupported(store: Store) {
  const { endpoint } = config(store)
  let cache = capabilities.get(store)
  if (!cache) capabilities.set(store, (cache = new Map()))
  if ((cache.get(endpoint) ?? 0) > Date.now()) return
  const reply = await rpc(
    store,
    'session_get',
    { fields: ['rpc_version_semver', 'version'] },
    65536,
  )
  const semver = reply.result?.rpc_version_semver
  const match =
    typeof semver === 'string' &&
    /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?:[-+][0-9A-Za-z.-]{0,64})?$/.exec(semver)
  if (!match || Number(match[1]) !== 6) fail(409, UNSUPPORTED)
  cache.set(endpoint, Date.now() + 300000)
}

const STATES = [
  'stopped',
  'queuedVerify',
  'verifying',
  'queuedDownload',
  'downloading',
  'queuedSeed',
  'seeding',
]
const TORRENT_FIELDS = [
  'hash_string',
  'status',
  'error',
  'percent_done',
  'left_until_done',
  'metadata_percent_complete',
  'download_dir',
]
const fraction = (v: unknown) => typeof v === 'number' && v >= 0 && v <= 1
const count = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0
const text = (v: unknown, max = 4096) =>
  typeof v === 'string' && v.length <= max && !v.includes('\0')
const hashOf = (t: Row) => {
  const hash = typeof t?.hash_string === 'string' ? t.hash_string.toLowerCase() : ''
  return HEX40.test(hash) ? hash : fail(502, INVALID)
}
function torrentsOf(reply: Reply) {
  if (reply.error) fail(502, 'Transmission could not list this torrent.')
  const list = reply.result!.torrents
  if (!Array.isArray(list) || list.length > 100) fail(502, INVALID)
  return list as Row[]
}
function normalize(hash: string, t: Row): DownloaderTorrent {
  if (
    !Number.isInteger(t.status) ||
    t.status < 0 ||
    t.status > 6 ||
    !Number.isInteger(t.error) ||
    t.error < 0 ||
    t.error > 3 ||
    !fraction(t.percent_done) ||
    !fraction(t.metadata_percent_complete) ||
    !count(t.left_until_done) ||
    !text(t.download_dir)
  )
    fail(502, INVALID)
  const metadata = t.metadata_percent_complete === 1
  return {
    id: hash,
    progress: metadata ? t.percent_done : 0,
    // Stopped, queued-to-seed or seeding with every wanted byte present and verified.
    complete:
      metadata &&
      t.percent_done === 1 &&
      t.left_until_done === 0 &&
      t.error !== 3 &&
      [0, 5, 6].includes(t.status),
    // TR_STAT_LOCAL_ERROR (3). Tracker warnings/errors (1, 2) do not fail the payload,
    // and `error_string` is never read: it may contain tracker URLs or local paths.
    failed: t.error === 3,
    state: metadata ? STATES[t.status] : 'metadata',
    savePath: t.download_dir,
  }
}
const sameDir = (a: string, b: string) =>
  a.replaceAll('\\', '/').replace(/\/$/, '') === b.replaceAll('\\', '/').replace(/\/$/, '')

async function locate(store: Store, identity: TorrentIdentity): Promise<Located> {
  // Transmission stores no v2 hash; only the full v1 hash identifies a payload here.
  if (!identity.v1)
    return {
      status: 'conflict',
      reason: 'Transmission cannot verify a payload without its full BitTorrent v1 info hash.',
    }
  await requireSupported(store)
  const list = torrentsOf(
    await rpc(store, 'torrent_get', { ids: [identity.v1], fields: TORRENT_FIELDS }, 65536),
  )
  if (!list.length) return { status: 'absent' }
  const hashes = list.map(hashOf)
  if (hashes.some((h) => h !== identity.v1))
    return {
      status: 'conflict',
      reason: 'Transmission returned a different torrent for this info hash.',
    }
  if (list.length > 1)
    return {
      status: 'conflict',
      reason: 'Several downloader entries match this payload. Review the downloader.',
    }
  return {
    status: 'verified',
    learned: {},
    id: identity.v1,
    torrent: normalize(identity.v1, list[0]),
    proof: [
      {
        field: 'v1',
        value: identity.v1,
        source: 'transmission',
        verified: true,
        ...(identity.v2 || identity.claims.v2
          ? {
              note: 'Transmission reports only the full v1 hash; the v2 hash comes from the artifact and is not re-checked by this downloader.',
            }
          : {}),
      },
    ],
  }
}

/** Reasons Transmission cannot take this identity; checked before any mutation. */
function unsupportedIdentity(identity: TorrentIdentity) {
  if (identity.v1) return null
  return identity.complete
    ? 'Transmission cannot download BitTorrent v2-only torrents. Nothing was submitted.'
    : 'Transmission needs a full BitTorrent v1 info hash (btih); this release declares only a v2 identity. Nothing was submitted.'
}

async function add(
  store: Store,
  artifact: DownloadArtifact,
  tag: string,
  beforeMutation?: () => Promise<void>,
  placement?: AddPlacement,
): Promise<AddOutcome> {
  const reason = unsupportedIdentity(artifact.identity)
  if (reason) fail(409, reason)
  const v1 = artifact.identity.v1!
  // The submitted artifact itself must carry the v1 hash Transmission will key it by.
  if (artifact.magnet && parseMagnet(artifact.magnet).v1 !== v1)
    fail(409, unsupportedIdentity({ ...artifact.identity, v1: null, complete: false })!)
  await requireSupported(store)
  const options = store.options as AcquisitionOptions
  const params: Row = {
    // Only a magnet or inline metainfo: Transmission never fetches a provider URL.
    ...(artifact.magnet
      ? { filename: artifact.magnet }
      : { metainfo: Buffer.from(artifact.bytes!).toString('base64') }),
    download_dir: placement?.savePath ?? (options.downloadClientPath || options.downloadRoot!),
    labels: [tag],
  }
  const reply = await rpc(store, 'torrent_add', params, 65536, beforeMutation)
  // Every torrent_add error (corrupt metainfo, invalid params, path not absolute)
  // is returned before a torrent is created; callers still re-check by hash.
  if (reply.error) return 'rejected'
  const added = reply.result!.torrent_added,
    duplicate = reply.result!.torrent_duplicate
  const reported = added ?? duplicate
  if (!reported || typeof reported !== 'object' || (added && duplicate)) return 'uncertain'
  const hash = typeof reported.hash_string === 'string' ? reported.hash_string.toLowerCase() : ''
  if (!HEX40.test(hash)) return 'uncertain'
  if (hash !== v1)
    return {
      conflict:
        'Transmission reported a different info hash for this submission. Nothing was imported; review the downloader.',
    }
  return added ? 'accepted' : 'duplicate'
}

async function files(store: Store, torrent: DownloaderTorrent): Promise<DownloaderFile[]> {
  const list = torrentsOf(
    await rpc(store, 'torrent_get', {
      ids: [torrent.id],
      fields: ['hash_string', 'download_dir', 'files', 'file_stats'],
    }),
  )
  // Re-prove identity and location after the await; file indices are positions.
  if (list.length !== 1 || hashOf(list[0]) !== torrent.id)
    fail(409, 'The downloader no longer reports this payload by its full info hash.')
  const t = list[0]
  if (!text(t.download_dir) || !sameDir(t.download_dir, torrent.savePath))
    fail(409, 'The torrent save path changed during review. Its files were not moved.')
  const entries = t.files,
    stats = t.file_stats
  if (
    !Array.isArray(entries) ||
    !Array.isArray(stats) ||
    entries.length !== stats.length ||
    entries.length > 100000
  )
    fail(502, INVALID)
  return (entries as Row[]).map((f, index) => {
    const s = (stats as Row[])[index]
    if (
      !text(f?.name) ||
      !count(f.length) ||
      !count(f.bytes_completed) ||
      f.bytes_completed > f.length ||
      typeof s?.wanted !== 'boolean'
    )
      fail(502, INVALID)
    return {
      index,
      name: f.name,
      size: f.length,
      complete: f.bytes_completed === f.length,
      selected: s.wanted,
    }
  })
}

export function transmissionDownloader(store: Store): Downloader {
  const { endpoint } = config(store)
  return {
    kind: 'transmission',
    label: DOWNLOADER_LABELS.transmission,
    endpoint,
    preflight: async (identity) => {
      const reason = unsupportedIdentity(identity)
      if (reason) fail(409, reason)
      await requireSupported(store)
    },
    locate: (identity) => locate(store, identity),
    add: (artifact, tag, beforeMutation, placement) =>
      add(store, artifact, tag, beforeMutation, placement),
    files: (torrent) => files(store, torrent),
  }
}
