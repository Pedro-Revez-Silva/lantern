import { createHash, randomInt } from 'node:crypto'
import { isIP } from 'node:net'
import { Store, fail, HttpError, type Row } from './store.ts'
import { checkpoint, executionSignal } from './execution.ts'
import { bounded, type DownloadArtifact } from './acquisition-connectors.ts'
import { DOWNLOADER_LABELS, endpointDigest, type AcquisitionOptions } from './acquisition-config.ts'
import {
  candidateIds,
  classify,
  expectedDownloaderId,
  parseMagnet,
  type ProvenanceEntry,
  type TorrentIdentity,
} from './torrent-identity.ts'
import { NotSubmitted, notSubmitted } from './downloader-outcomes.ts'
import type {
  AddOutcome,
  AddPlacement,
  Downloader,
  DownloaderFile,
  DownloaderTorrent,
  Located,
} from './downloaders.ts'

/**
 * Deluge adapter over the Deluge Web UI JSON-RPC endpoint (`/json`), pinned to the
 * deluge-2.1.1 and deluge-2.2.0 sources (`deluge/ui/web/json_api.py`, `auth.py`,
 * `deluge/ui/hostlist.py`, `deluge/core/core.py`, `torrent.py`, `torrentmanager.py`)
 * and libtorrent 2.0.x (`src/magnet_uri.cpp`, `info_hash.hpp`).
 *
 * Supported range: a Deluge 2.1.x/2.2.x daemon running libtorrent 2.0.5 or newer 2.0.x,
 * reached through a Deluge 2.x Web UI that the operator has already connected to the
 * configured Connection Manager host. Lantern never calls `web.connect`.
 *
 * Identity (libtorrent 2.0): Deluge keys torrents by `str(handle.info_hash())`, the
 * deprecated `info_hash_t::get_best()`: the *truncated v2* hash for v2 and hybrid
 * payloads, v1 otherwise. That 40-character TorrentID is only an address. Full typed
 * identity comes from `core.get_magnet_uri`, which is `lt.make_magnet_uri(handle)`:
 * `xt=urn:btih:<v1>` when the handle has a v1 hash and `xt=urn:btmh:1220<v2>` when it has
 * a v2 hash. Only those exact topics are read; names, trackers and web seeds are
 * discarded and never stored.
 *
 * Deluge parses magnets itself and keeps only the `btih` topic, so btmh-only magnets
 * cannot be added and a hybrid added from a magnet is keyed by its v1 hash; after
 * metadata libtorrent re-keys it to the truncated v2 hash while Deluge's own key stays
 * v1, so Deluge stops tracking it. Hybrid and v2 payloads are therefore supported only
 * as `.torrent` metainfo; declared-hybrid magnets are refused before any add.
 *
 * Only read calls and one reviewed `core.add_torrent_file` / `core.add_torrent_magnet`
 * are ever sent.
 */
const READS = new Set([
  'auth.login',
  'web.connected',
  'web.get_host_status',
  'core.get_libtorrent_version',
  'core.get_torrent_status',
  'core.get_magnet_uri',
])
const ADDS = new Set(['core.add_torrent_file', 'core.add_torrent_magnet'])
const HOST_ID = /^[a-f0-9]{32}$/
const HEX40 = /^[a-f0-9]{40}$/
const SESSION = /^_session_id=([a-f0-9]{64}\d{1,5})(?:;|$)/
/** Deluge Web JSON error codes (json_api.py): 1 not authenticated, 2 unknown method. */
const NOT_AUTHENTICATED = 1,
  UNKNOWN_METHOD = 2,
  REMOTE_FAILURE = 4
export const DELUGE_SUPPORTED =
  'Deluge 2.1 or 2.2 with libtorrent 2.0.5 or newer 2.0.x, through its Web UI'
const UNSUPPORTED = `This Deluge daemon is not a supported version. Lantern supports ${DELUGE_SUPPORTED}. Nothing was submitted.`
const INVALID = 'Deluge returned invalid metadata.'
const UNREACHABLE = 'Deluge could not be reached. Refresh before retrying a dispatch.'
const SIGN_IN = 'Deluge Web UI sign-in failed. Check the Web UI password.'
const NOT_CONNECTED =
  'The Deluge Web UI is not connected to a daemon. Connect it to the configured daemon in its Connection Manager; Lantern never connects or switches it.'
const WRONG_DAEMON =
  'The Deluge Web UI is not connected to the configured daemon host. Lantern never connects or switches it, and nothing was submitted, refreshed or imported.'
const BTMH_ONLY =
  'Deluge adds magnet links by their BitTorrent v1 (btih) hash only; this release declares only a v2 identity. Nothing was submitted.'
const HYBRID_MAGNET =
  'Deluge with libtorrent 2.0 loses track of a hybrid torrent added from a magnet link. Use the release .torrent file instead. Nothing was submitted.'

// ---------------------------------------------------------------- configuration

/** Loopback, private and link-local literals or service-style names that plain http may use. */
function privateServiceHost(hostname: string) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const family = isIP(host)
  if (family === 4) {
    const [a, b] = host.split('.').map(Number)
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254)
    )
  }
  if (family === 6)
    return host === '::1' || /^f[cd][0-9a-f]{0,2}:/.test(host) || /^fe[89ab][0-9a-f]?:/.test(host)
  return (
    !host.includes('.') ||
    host === 'localhost' ||
    /\.(?:localhost|internal|lan|local|home\.arpa)$/.test(host)
  )
}
/**
 * Validate the Web UI JSON endpoint: https (plain http only for a loopback/private
 * service address), no embedded credentials, query or fragment, a path ending in `json`.
 */
export function delugeEndpoint(value: string | undefined) {
  try {
    const u = new URL(value!)
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash)
      throw new Error()
    if (u.protocol === 'http:' && !privateServiceHost(u.hostname)) throw new Error()
    u.pathname = u.pathname.replace(/\/+$/, '')
    if (!/(?:^|\/)json$/.test(u.pathname)) throw new Error()
    return u
  } catch {
    return fail(
      503,
      'Check the Deluge Web UI URL configuration: an https URL ending in /json (plain http only for a loopback or private service address), without credentials.',
    )
  }
}
/** Endpoint identity: Web UI address plus the Connection Manager host it must be connected to. */
export function delugeTarget(options: AcquisitionOptions) {
  const url = delugeEndpoint(options.delugeUrl)
  const hostId = String(options.delugeHostId ?? '')
    .trim()
    .toLowerCase()
  if (!HOST_ID.test(hostId))
    fail(
      503,
      'Check the Deluge daemon host ID configuration: the 32-character Connection Manager host ID.',
    )
  return { url, hostId, endpoint: endpointDigest('deluge', `${url.href}\n${hostId}`) }
}
/** Full runtime configuration; the password exists only in memory and the login request body. */
export function delugeConfig(options: AcquisitionOptions) {
  const target = delugeTarget(options)
  const password = options.delugePassword ?? ''
  if (!password || password.length > 1024 || password.includes('\0'))
    fail(503, 'Check the Deluge Web UI password configuration.')
  return { ...target, password }
}
type Config = ReturnType<typeof delugeConfig>

// ---------------------------------------------------------------- transport

type Session = { cookie: string; expires: number }
type Entry = { pending: Promise<Session> }
const sessions = new WeakMap<Store, Map<string, Entry>>()
type Reply = { result: unknown; error?: undefined } | { error: number; result?: undefined }
/** Session cache key: endpoint and credential digest. Cookies stay in this process only. */
const sessionKey = (config: Config) =>
  createHash('sha256')
    .update(`lantern-deluge-session\n${config.url.href}\n${config.password}`)
    .digest('hex')

/** One bounded Web UI JSON-RPC exchange. Server messages are never read or surfaced. */
async function exchange(
  store: Store,
  config: Config,
  method: string,
  params: unknown[],
  cookie: string | null,
  limit: number,
) {
  if (!READS.has(method) && !ADDS.has(method)) fail(500, 'Unsupported downloader call.')
  checkpoint(store)
  const id = randomInt(1, 2 ** 31 - 1)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  if (cookie) headers.Cookie = cookie
  let response: Response
  try {
    response = await fetch(config.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ method, params, id }),
      redirect: 'manual',
      signal: executionSignal(store, 15000),
    })
  } catch {
    return fail(502, UNREACHABLE)
  }
  if (response.status !== 200) {
    await response.body?.cancel()
    if (response.status >= 300 && response.status < 400)
      return fail(
        502,
        'Deluge redirected the Web UI request. Configure the exact /json URL; redirects are not followed.',
      )
    return fail(502, 'Deluge could not complete this request.')
  }
  let raw: Row
  try {
    raw = JSON.parse((await bounded(response, limit)).toString())
  } catch (e) {
    if (e instanceof HttpError) throw e
    return fail(502, INVALID)
  }
  checkpoint(store)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.id !== id || !('result' in raw))
    return fail(502, INVALID)
  if (raw.error != null) {
    if (typeof raw.error !== 'object' || !Number.isInteger(raw.error.code))
      return fail(502, INVALID)
    return { response, reply: { error: raw.error.code as number } as Reply }
  }
  return { response, reply: { result: raw.result } as Reply }
}
async function login(store: Store, config: Config): Promise<Session> {
  const { response, reply } = await exchange(
    store,
    config,
    'auth.login',
    [config.password],
    null,
    4096,
  )
  let value: string | undefined
  for (const header of response.headers.getSetCookie()) value = SESSION.exec(header)?.[1] ?? value
  if (reply.error !== undefined || reply.result !== true || !value) return fail(502, SIGN_IN)
  // Deluge renews its own session on every call; a local bound forces periodic re-login.
  return { cookie: `_session_id=${value}`, expires: Date.now() + 600000 }
}
async function session(store: Store, config: Config): Promise<{ entry: Entry; value: Session }> {
  let map = sessions.get(store)
  if (!map) sessions.set(store, (map = new Map()))
  const key = sessionKey(config)
  let entry = map.get(key)
  if (!entry) {
    entry = { pending: login(store, config) }
    map.set(key, entry)
    while (map.size > 8) map.delete(map.keys().next().value!)
  }
  let value: Session
  try {
    value = await entry.pending
  } catch (e) {
    if (map.get(key) === entry) map.delete(key)
    throw e
  }
  if (value.expires < Date.now()) {
    if (map.get(key) === entry) map.delete(key)
    return session(store, config)
  }
  return { entry, value }
}
function drop(store: Store, config: Config, entry: Entry) {
  const map = sessions.get(store),
    key = sessionKey(config)
  if (map?.get(key) === entry) map.delete(key)
}
/** A read call with at most one re-login after Deluge reports an expired session. */
async function call(
  store: Store,
  config: Config,
  method: string,
  params: unknown[],
  limit = 65536,
) {
  if (!READS.has(method) || method === 'auth.login') fail(500, 'Unsupported downloader call.')
  for (let attempt = 0; ; attempt++) {
    const { entry, value } = await session(store, config)
    const { reply } = await exchange(store, config, method, params, value.cookie, limit)
    if (reply.error === NOT_AUTHENTICATED) {
      drop(store, config, entry)
      if (attempt === 0) continue
      return fail(502, SIGN_IN)
    }
    // Core methods are registered only while the Web UI is connected to a daemon.
    if (reply.error === UNKNOWN_METHOD) return fail(409, NOT_CONNECTED)
    return reply
  }
}

// ---------------------------------------------------------------- daemon identity

const supportedDeluge = (v: unknown) =>
  typeof v === 'string' && /^2\.[12]\.\d{1,4}(?:[.+-][0-9A-Za-z.+-]{0,64})?$/.test(v)
function supportedLibtorrent(v: unknown) {
  const match = typeof v === 'string' && /^2\.0\.(\d{1,4})(?:\.\d{1,4})?$/.exec(v)
  return !!match && Number(match[1]) >= 5
}
/**
 * The Web UI must already be connected to the configured Connection Manager host.
 * `web.get_host_status` reports `Connected` only for the host entry matching the
 * Web UI's current daemon connection; versions are checked on the same daemon.
 */
async function requireDaemon(store: Store, config: Config, versions = true) {
  const connected = await call(store, config, 'web.connected', [], 4096)
  if (connected.error !== undefined) fail(502, 'Deluge could not report its daemon connection.')
  if (connected.result !== true) fail(409, NOT_CONNECTED)
  const host = await call(store, config, 'web.get_host_status', [config.hostId], 4096)
  if (host.error !== undefined) fail(502, 'Deluge could not report its daemon connection.')
  const status = host.result as unknown[]
  if (!Array.isArray(status) || status.length < 3 || status[0] !== config.hostId) fail(502, INVALID)
  if (status[1] !== 'Connected') fail(409, WRONG_DAEMON)
  if (!versions) return
  if (!supportedDeluge(status[2])) fail(409, UNSUPPORTED)
  const lt = await call(store, config, 'core.get_libtorrent_version', [], 4096)
  if (lt.error !== undefined || !supportedLibtorrent(lt.result)) fail(409, UNSUPPORTED)
}

// ---------------------------------------------------------------- status

const STATUS_KEYS = [
  'hash',
  'state',
  'progress',
  'is_finished',
  'total_wanted',
  'total_remaining',
  'download_location',
  'num_pieces',
]
const FILE_KEYS = ['hash', 'download_location', 'files', 'file_progress', 'file_priorities']
const STATES = new Set([
  'Checking',
  'Downloading',
  'Seeding',
  'Allocating',
  'Error',
  'Moving',
  'Queued',
  'Paused',
])
/** States in which a finished payload is at rest: never checking, allocating or moving. */
const AT_REST = new Set(['Seeding', 'Paused', 'Queued'])
const count = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0
const text = (v: unknown, max = 4096) =>
  typeof v === 'string' && v.length <= max && !v.includes('\0')
const sameDir = (a: string, b: string) =>
  a.replaceAll('\\', '/').replace(/\/$/, '') === b.replaceAll('\\', '/').replace(/\/$/, '')

/** Fresh status for one TorrentID (`core.get_torrent_status` refreshes libtorrent status). */
async function status(
  store: Store,
  config: Config,
  id: string,
  keys: string[],
  limit = 65536,
): Promise<Row | null> {
  const reply = await call(store, config, 'core.get_torrent_status', [id, keys], limit)
  if (reply.error !== undefined) fail(502, 'Deluge could not list this torrent.')
  const value = reply.result
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(502, INVALID)
  // Unknown TorrentIDs answer with an empty status.
  if (!Object.keys(value).length) return null
  if ((value as Row).hash !== id) fail(502, INVALID)
  return value as Row
}
/** Typed full hashes from the core-generated magnet URI. A TorrentID alone is never proof. */
async function typedHashes(store: Store, config: Config, id: string) {
  const reply = await call(store, config, 'core.get_magnet_uri', [id], 262144)
  if (reply.error !== undefined)
    fail(502, 'Deluge could not report the full info hash of this torrent.')
  if (typeof reply.result !== 'string' || !reply.result.startsWith('magnet:?')) fail(502, INVALID)
  let parsed: TorrentIdentity
  try {
    parsed = parseMagnet(reply.result as string)
  } catch {
    return fail(502, INVALID)
  }
  return { v1: parsed.v1, v2: parsed.v2 }
}
type Typed = Awaited<ReturnType<typeof typedHashes>>
const verifiedHashes = new WeakMap<DownloaderTorrent, Typed>()

function normalize(id: string, t: Row): DownloaderTorrent {
  if (
    !text(t.state, 40) ||
    typeof t.progress !== 'number' ||
    !(t.progress >= 0 && t.progress <= 100) ||
    typeof t.is_finished !== 'boolean' ||
    !count(t.total_wanted) ||
    !count(t.total_remaining) ||
    t.total_remaining > t.total_wanted ||
    !count(t.num_pieces) ||
    !text(t.download_location)
  )
    fail(502, INVALID)
  const metadata = t.num_pieces > 0 && t.total_wanted > 0
  const state = STATES.has(t.state) ? t.state : 'Unknown'
  return {
    id,
    // Byte progress of the wanted files; Deluge's own `progress` is the current task's.
    progress: metadata ? (t.total_wanted - t.total_remaining) / t.total_wanted : 0,
    // Finished (and moved, when move-completed applies), every wanted byte verified,
    // and at rest: not checking, allocating, moving or in error.
    complete:
      metadata &&
      t.is_finished === true &&
      t.total_remaining === 0 &&
      t.progress === 100 &&
      AT_REST.has(state),
    // The torrent `message` is never read: it may contain local paths or tracker text.
    failed: state === 'Error',
    state: metadata ? state.toLowerCase() : 'metadata',
    savePath: t.download_location,
  }
}

async function locate(store: Store, identity: TorrentIdentity): Promise<Located> {
  const config = delugeConfig(store.options as AcquisitionOptions)
  await requireDaemon(store, config)
  // Deluge's key depends on the hashes available when the entry was created:
  // check both the truncated v2 address and full v1, proving identity separately.
  const rows: Row[] = []
  const found = new Map<string, { status: Row; typed: Typed }>()
  for (const id of candidateIds(identity)) {
    const current = await status(store, config, id, STATUS_KEYS)
    if (!current) continue
    const typed = await typedHashes(store, config, id)
    rows.push({ hash: id, infohash_v1: typed.v1 ?? '', infohash_v2: typed.v2 ?? '' })
    found.set(id, { status: current, typed })
  }
  // The answers must come from the configured daemon from start to end.
  await requireDaemon(store, config, false)
  const match = classify(identity, rows)
  if (match.status === 'conflict' || match.status === 'absent') return match
  if (match.status === 'truncated') return { status: 'truncated', id: match.id }
  const entry = found.get(match.id)!
  const torrent = normalize(match.id, entry.status)
  verifiedHashes.set(torrent, entry.typed)
  const proof: Omit<ProvenanceEntry, 'at'>[] = []
  for (const field of ['v1', 'v2'] as const)
    if (entry.typed[field])
      proof.push({
        field,
        value: entry.typed[field]!,
        source: 'deluge',
        verified: true,
        note: 'Full hash from the Deluge core magnet URI (libtorrent make_magnet_uri).',
      })
  if (identity.v2 && !entry.typed.v2)
    proof.push({
      field: 'v2',
      value: identity.v2,
      source: 'deluge',
      verified: false,
      note: 'Deluge has not reported a v2 hash for this payload; the v2 hash comes from the artifact.',
    })
  return { status: 'verified', learned: match.learned, id: match.id, torrent, proof }
}

/** Reasons Deluge cannot take this identity; checked before any mutation. */
function unsupportedIdentity(identity: TorrentIdentity, magnet: boolean) {
  if (!magnet) return null
  if (!identity.v1) return BTMH_ONLY
  if (identity.v2 || identity.claims.v2) return HYBRID_MAGNET
  return null
}

async function add(
  store: Store,
  artifact: DownloadArtifact,
  beforeMutation?: () => Promise<void>,
  placement?: AddPlacement,
): Promise<AddOutcome> {
  const identity = artifact.identity
  const reason = unsupportedIdentity(identity, !!artifact.magnet)
  if (reason) throw new NotSubmitted(409, reason)
  // The submitted magnet itself must carry the v1 hash Deluge will key it by.
  if (artifact.magnet && parseMagnet(artifact.magnet).v1 !== identity.v1)
    throw new NotSubmitted(409, BTMH_ONLY)
  let config: Config
  try {
    config = delugeConfig(store.options as AcquisitionOptions)
  } catch (e) {
    return notSubmitted(e)
  }
  const options = store.options as AcquisitionOptions
  // Only the save location is set; every other option keeps the daemon's defaults.
  const torrentOptions = {
    download_location: placement?.savePath ?? (options.downloadClientPath || options.downloadRoot!),
  }
  const [method, params] = artifact.magnet
    ? ['core.add_torrent_magnet', [artifact.magnet, torrentOptions]]
    : [
        'core.add_torrent_file',
        ['lantern.torrent', Buffer.from(artifact.bytes!).toString('base64'), torrentOptions],
      ]
  const expected = expectedDownloaderId(identity)
  for (let attempt = 0; attempt < 2; attempt++) {
    let current: Awaited<ReturnType<typeof session>>
    try {
      current = await session(store, config)
      await requireDaemon(store, config)
    } catch (e) {
      return notSubmitted(e)
    }
    // Authority, approval, policy, endpoint and storage are rechecked after every
    // wait, immediately before each add attempt.
    await beforeMutation?.()
    try {
      checkpoint(store)
    } catch (e) {
      return notSubmitted(e)
    }
    let reply: Reply
    try {
      ;({ reply } = await exchange(
        store,
        config,
        method as string,
        params as unknown[],
        current.value.cookie,
        65536,
      ))
    } catch {
      // Sent, but the outcome is unknown: never repeated.
      return 'uncertain'
    }
    // Deluge checks the session before dispatching any remote method, so nothing ran.
    if (reply.error === NOT_AUTHENTICATED) {
      drop(store, config, current.entry)
      continue
    }
    if (reply.error === UNKNOWN_METHOD) throw new NotSubmitted(409, NOT_CONNECTED)
    // The Web UI must still be connected to the configured daemon after the add.
    try {
      await requireDaemon(store, config, false)
    } catch {
      return 'uncertain'
    }
    // Daemon-side add errors (invalid metainfo, already in session): callers re-check
    // by full hash and adopt only after proof.
    if (reply.error === REMOTE_FAILURE) return 'rejected'
    if (reply.error !== undefined) return 'uncertain'
    const id = typeof reply.result === 'string' ? reply.result.toLowerCase() : ''
    if (!HEX40.test(id)) return 'uncertain'
    if (id !== expected)
      return {
        conflict:
          'Deluge reported a different torrent ID for this submission. Nothing was imported; review the downloader.',
      }
    return 'accepted'
  }
  throw new NotSubmitted(502, SIGN_IN)
}

async function files(store: Store, torrent: DownloaderTorrent): Promise<DownloaderFile[]> {
  const config = delugeConfig(store.options as AcquisitionOptions)
  const expected = verifiedHashes.get(torrent)
  if (!expected) fail(409, 'The downloader has not confirmed this payload.')
  await requireDaemon(store, config, false)
  const t = await status(store, config, torrent.id, FILE_KEYS, 3000000)
  if (!t) fail(409, 'The downloader no longer reports this payload.')
  // Re-prove the full identity and location after the awaits; indices are positions.
  const typed = await typedHashes(store, config, torrent.id)
  if (typed.v1 !== expected!.v1 || typed.v2 !== expected!.v2)
    fail(409, 'The downloader no longer reports this payload by its full info hash.')
  if (!text(t!.download_location) || !sameDir(t!.download_location, torrent.savePath))
    fail(409, 'The torrent save path changed during review. Its files were not moved.')
  const entries = t!.files,
    progress = t!.file_progress,
    priorities = t!.file_priorities
  if (
    !Array.isArray(entries) ||
    !Array.isArray(progress) ||
    !Array.isArray(priorities) ||
    entries.length !== progress.length ||
    entries.length !== priorities.length ||
    entries.length > 100000
  )
    fail(502, INVALID)
  const list = (entries as Row[]).map((f, index) => {
    const p = progress[index],
      priority = priorities[index]
    if (
      !f ||
      f.index !== index ||
      !text(f.path) ||
      !count(f.size) ||
      typeof p !== 'number' ||
      !(p >= 0 && p <= 1) ||
      !Number.isInteger(priority) ||
      priority < 0 ||
      priority > 7
    )
      fail(502, INVALID)
    return {
      index,
      name: f.path as string,
      size: f.size as number,
      // Downloaded block progress; fresh torrent-level completion supplies the
      // hash-verification gate before import, not this per-file counter alone.
      complete: f.size > 0 && p === 1,
      selected: priority > 0,
    }
  })
  await requireDaemon(store, config, false)
  return list
}

export function delugeDownloader(store: Store): Downloader {
  const { endpoint } = delugeConfig(store.options as AcquisitionOptions)
  return {
    kind: 'deluge',
    label: DOWNLOADER_LABELS.deluge,
    endpoint,
    preflight: async (identity) => {
      // Incomplete identities come from magnet links.
      const reason = unsupportedIdentity(identity, !identity.complete)
      if (reason) fail(409, reason)
      await requireDaemon(store, delugeConfig(store.options as AcquisitionOptions))
    },
    locate: (identity) => locate(store, identity),
    // Deluge has no tags without its Label plugin; the job tag is not sent.
    add: (artifact, _tag, beforeMutation, placement) =>
      add(store, artifact, beforeMutation, placement),
    files: (torrent) => files(store, torrent),
  }
}
