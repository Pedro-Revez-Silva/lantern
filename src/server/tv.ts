import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { gunzipSync } from 'node:zlib'
import type { Profile, TvChannel, TvGuide, TvProgramme } from '../lib/types.ts'
import { Store, digest, fail, HttpError } from './store.ts'
import { requireManager, active } from './domain.ts'
import { streamFile } from './library.ts'
import { checkpoint, executionSignal } from './execution.ts'
import {
  parseXmltvDocument,
  playlistKey,
  saveGuideDocument,
  rebuildGuide,
  guideState,
  classifyProgramme,
  channelProgrammes,
  playbackPolicy,
  classificationAge,
  refreshRecordingClassifications,
  type GuideDocument,
} from './tv-guide.ts'
export { xmltvTime, parseXmltv } from './tv-guide.ts'
import { liveManager, liveDto, type LiveSession } from './tv-sessions.ts'

type PlaylistChannel = { guideId: string; name: string; group: string; number: number; url: string }
type Runtime = {
  resources: Map<string, { token: string; expires: number }>
  streams: Map<string, string>
  key: Buffer
  loadedAt: number
  loadedKey: string
  attemptedAt: number
  attemptedKey: string
  warning: string | null
  loading?: Promise<void>
}
const runtimes = new WeakMap<Store, Runtime>()
function runtime(store: Store) {
  let value = runtimes.get(store)
  if (!value) {
    value = {
      streams: new Map(),
      resources: new Map(),
      key: randomBytes(32),
      loadedAt: 0,
      loadedKey: '',
      attemptedAt: 0,
      attemptedKey: '',
      warning: null,
    }
    runtimes.set(store, value)
  }
  return value
}
function httpUrl(value: string, base?: string) {
  let url: URL
  try {
    url = new URL(value, base)
  } catch {
    return fail(400, 'The IPTV source contains an invalid address.')
  }
  if (!['http:', 'https:'].includes(url.protocol))
    fail(400, 'Only HTTP and HTTPS IPTV streams are supported.')
  return url
}
function sourceSignature(store: Store) {
  return digest(
    JSON.stringify([
      store.options.iptvPlaylist,
      store.options.iptvGuide,
      store.options.iptvAllowedOrigins,
    ]),
  )
}
export function parseM3u(contents: string, base?: string): PlaylistChannel[] {
  if (
    contents.length > 8_000_000 ||
    !contents
      .trimStart()
      .replace(/^\uFEFF/, '')
      .startsWith('#EXTM3U')
  )
    fail(400, 'Use an extended M3U playlist smaller than 8 MB.')
  const channels: PlaylistChannel[] = []
  let pending: Omit<PlaylistChannel, 'url'> | null = null
  for (const raw of contents.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('#EXTINF:')) {
      let quoted = '',
        comma = -1
      for (let i = 8; i < line.length; i++) {
        const c = line[i]
        if ((c === '"' || c === "'") && (!quoted || quoted === c)) quoted = quoted ? '' : c
        if (c === ',' && !quoted) {
          comma = i
          break
        }
      }
      const attributes = Object.fromEntries(
        [
          ...line
            .slice(0, comma < 0 ? undefined : comma)
            .matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g),
        ].map((m) => [m[1], m[2] ?? m[3]]),
      )
      const name =
        (comma >= 0 ? line.slice(comma + 1).trim() : '') ||
        attributes['tvg-name'] ||
        `Channel ${channels.length + 1}`
      pending = {
        guideId: attributes['tvg-id'] || name,
        name: name.slice(0, 200),
        group: (attributes['group-title'] || 'Other').slice(0, 100),
        number: channels.length + 1,
      }
      if (pending.guideId.length > 512)
        fail(400, 'An IPTV channel identifier exceeds 512 characters.')
    } else if (line.startsWith('#EXTGRP:') && pending)
      pending.group = line.slice(8).trim().slice(0, 100)
    else if (line && !line.startsWith('#')) {
      if (!pending) continue
      try {
        channels.push({ ...pending, url: httpUrl(line, base).href })
      } catch {
        /* Unsupported tuner protocols are not exposed as playable channels. */
      }
      pending = null
      if (channels.length > 5000) fail(400, 'This IPTV playlist exceeds the 5,000-channel limit.')
    }
  }
  if (!channels.length) fail(400, 'No supported HTTP channels were found in the playlist.')
  return channels
}
function allowedOrigins(store: Store) {
  const origins = new Set<string>()
  for (const value of [
    ...(store.options.iptvAllowedOrigins ?? []),
    store.options.iptvPlaylist,
    store.options.iptvGuide,
  ]) {
    if (value && /^https?:\/\//.test(value)) {
      try {
        origins.add(httpUrl(value).origin)
      } catch {}
    }
  }
  return origins
}
async function sourceFetch(
  store: Store,
  address: string,
  request?: Request,
  signal?: AbortSignal,
): Promise<{ response: Response; url: string }> {
  const allowed = allowedOrigins(store)
  let current = httpUrl(address)
  for (let redirects = 0; redirects < 4; redirects++) {
    if (!allowed.has(current.origin))
      fail(403, 'This stream host is not allowed by the IPTV configuration.')
    const headers = new Headers(),
      target = new URL(current)
    if (current.username || current.password) {
      headers.set(
        'Authorization',
        `Basic ${Buffer.from(`${decodeURIComponent(current.username)}:${decodeURIComponent(current.password)}`).toString('base64')}`,
      )
      target.username = ''
      target.password = ''
    }
    const range = request?.headers.get('Range')
    if (range) {
      if (!/^bytes=\d*-\d*$/.test(range)) fail(416, 'Invalid byte range.')
      headers.set('Range', range)
    }
    checkpoint(store)
    const headerAbort = new AbortController()
    const headerTimer = signal ? setTimeout(() => headerAbort.abort(), 10000) : null
    const response = await fetch(target, {
      headers,
      redirect: 'manual',
      signal: signal
        ? AbortSignal.any([signal, headerAbort.signal, store.lifecycle.signal])
        : request
          ? AbortSignal.any([request.signal, executionSignal(store, 20000)])
          : executionSignal(store, 20000),
    }).finally(() => {
      if (headerTimer) clearTimeout(headerTimer)
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('Location')
      await response.body?.cancel()
      if (!location) return fail(502, 'The IPTV source returned an invalid redirect.')
      current = httpUrl(location, current.href)
      continue
    }
    return { response, url: current.href }
  }
  return fail(502, 'The IPTV source redirected too many times.')
}
async function boundedBuffer(response: Response, limit: number): Promise<Buffer> {
  if (Number(response.headers.get('Content-Length')) > limit) {
    await response.body?.cancel()
    fail(400, 'The IPTV source exceeds its size limit.')
  }
  const reader = response.body?.getReader()
  if (!reader) return Buffer.alloc(0)
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const part = await reader.read()
    if (part.done) break
    size += part.value.length
    if (size > limit) {
      await reader.cancel()
      fail(400, 'The IPTV source exceeds its size limit.')
    }
    chunks.push(part.value)
  }
  return Buffer.concat(chunks)
}
async function boundedText(response: Response, limit: number) {
  return (await boundedBuffer(response, limit)).toString('utf8')
}
function decodeSource(data: Buffer, limit: number) {
  if (data.length > limit) fail(400, 'The IPTV source exceeds its size limit.')
  if (data[0] === 0x1f && data[1] === 0x8b) {
    try {
      return gunzipSync(data, { maxOutputLength: limit }).toString('utf8')
    } catch {
      return fail(400, 'The compressed IPTV source is invalid or too large.')
    }
  }
  return data.toString('utf8')
}
async function readSource(store: Store, source: string, limit: number) {
  if (isAbsolute(source)) {
    if ((await stat(source)).size > limit) fail(400, 'The IPTV source exceeds its size limit.')
    return { text: decodeSource(await readFile(source), limit), base: undefined }
  }
  const { response, url } = await sourceFetch(store, source)
  if (!response.ok) {
    await response.body?.cancel()
    fail(502, 'The IPTV source could not be refreshed.')
  }
  return { text: decodeSource(await boundedBuffer(response, limit), limit), base: url }
}
export async function refreshTv(store: Store, force = false) {
  const state = runtime(store),
    signature = sourceSignature(store)
  if (!store.options.iptvPlaylist) return
  if (state.loading) return state.loading
  if (
    !force &&
    ((state.loadedKey === signature && Date.now() - state.loadedAt < 3600000) ||
      (state.attemptedKey === signature && Date.now() - state.attemptedAt < 60000))
  )
    return
  state.attemptedAt = Date.now()
  state.attemptedKey = signature
  state.loading = (async () => {
    try {
      const playlist = await readSource(store, store.options.iptvPlaylist!, 8_000_000)
      const channels = parseM3u(playlist.text, playlist.base)
      let guide: GuideDocument | null = { channels: [], programmes: [] },
        warning: string | null = null
      if (store.options.iptvGuide) {
        try {
          guide = parseXmltvDocument(
            (await readSource(store, store.options.iptvGuide, 40_000_000)).text,
          )
        } catch {
          guide = null
          warning =
            'Channels refreshed, but the programme guide could not be refreshed. Previous guide data is retained.'
        }
      }
      const streams = new Map<string, string>()
      checkpoint(store)
      if (sourceSignature(store) !== signature)
        fail(409, 'The IPTV configuration changed during refresh.')
      store.transaction(() => {
        if (guide) saveGuideDocument(store, guide)
        store.run('UPDATE tv_channels SET present=0 WHERE sample=0')
        for (const c of channels) {
          const id = `tv-${digest(`${c.guideId}:${c.name}`).slice(0, 24)}`
          streams.set(id, c.url)
          store.run(
            `INSERT INTO tv_channels (id,guide_id,name,number,channel_group,source_key) VALUES (?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET guide_id=excluded.guide_id,name=excluded.name,number=excluded.number,channel_group=excluded.channel_group,present=1`,
            id,
            c.guideId,
            c.name,
            c.number,
            c.group,
            playlistKey(store),
          )
        }
        rebuildGuide(store)
        store.run(
          "INSERT INTO settings (key,value) VALUES ('tv_updated_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          new Date().toISOString(),
        )
      })
      state.streams = streams
      state.loadedAt = Date.now()
      state.loadedKey = signature
      state.warning = warning
    } catch {
      state.warning =
        'IPTV could not be refreshed. Check the server’s playlist, guide and allowed stream hosts. Previous channel data is retained.'
    }
  })().finally(() => {
    state.loading = undefined
  })
  return state.loading
}
export async function scheduledTvRefresh(store: Store) {
  if (!store.options.iptvPlaylist)
    fail(409, 'Configure an IPTV playlist before scheduling refresh.')
  await refreshTv(store, true)
  checkpoint(store)
  if (runtime(store).warning) fail(502, runtime(store).warning!)
}
function ensureDemo(store: Store) {
  if (!store.options.demo || store.options.iptvPlaylist) return
  for (const [id, name, number, age] of [
    ['demo-cinema', 'Lantern Cinema', 1, 12],
    ['demo-family', 'Lantern Family', 2, 6],
  ] as const)
    store.run(
      'INSERT OR IGNORE INTO tv_channels (id,guide_id,name,number,channel_group,age_rating,sample) VALUES (?,?,?,?,?,?,1)',
      id,
      id,
      name,
      number,
      'Demo channels',
      age,
    )
}
function channelRow(store: Store, profile: Profile, id: string, playback = false) {
  const row = store.one('SELECT * FROM tv_channels WHERE id=? AND present=1', id)
  if (
    !row ||
    (row.sample && (!store.options.demo || store.options.iptvPlaylist)) ||
    (!row.sample && !store.options.iptvPlaylist) ||
    (profile.ageLimit != null &&
      (classificationAge(store, row) == null || classificationAge(store, row)! > profile.ageLimit))
  )
    fail(404, 'This channel is unavailable for this profile.')
  if (playback && !playbackPolicy(store, profile, row!).allowed)
    fail(403, 'The current programme is unavailable for this profile.')
  return row!
}
function channelDto(
  store: Store,
  profile: Profile,
  row: Record<string, any>,
  at: number,
): TvChannel {
  const evaluatedAt = Date.now()
  let programmes: TvProgramme[]
  if (row.sample) {
    const start = Math.floor(at / 1800000) * 1800000
    programmes = Array.from({ length: 8 }, (_, i) => ({
      id: `${row.id}-${start + i * 1800000}`,
      title: row.id === 'demo-family' ? 'Big Buck Bunny · trailer loop' : 'Sintel · trailer loop',
      description:
        'Demonstration schedule. This channel repeats an official trailer; it is not a live broadcast.',
      start: new Date(start + i * 1800000).toISOString(),
      end: new Date(start + (i + 1) * 1800000).toISOString(),
      category: 'Demo',
      ratings: [],
      ageRating: row.age_rating,
      restricted: false,
    })).map((p) => classifyProgramme(store, profile, row, p))
  } else programmes = channelProgrammes(store, profile, row, at)
  const stream = runtime(store).streams.get(row.id)
  const demoFile = store.one(
    'SELECT id FROM files WHERE id=? AND present=1',
    row.id === 'demo-family' ? 'demo-big-buck-bunny' : 'demo-sintel',
  )
  let available = Boolean(
    row.sample ? demoFile : stream && runtime(store).loadedKey === sourceSignature(store),
  )
  if (stream) {
    try {
      available = available && allowedOrigins(store).has(httpUrl(stream).origin)
    } catch {
      available = false
    }
  }
  const format =
    row.sample || (stream && /\.mp4(?:\?|$)/i.test(stream))
      ? 'file'
      : stream && /\.ts(?:\?|$)/i.test(stream)
        ? 'transport'
        : 'hls'
  const policy = playbackPolicy(store, profile, row, evaluatedAt)
  const current = programmes.filter(
    (p) => Date.parse(p.start) <= at && (p.end == null || Date.parse(p.end) > at),
  )
  return {
    id: row.id,
    name: row.name,
    number: row.number,
    group: row.channel_group,
    ageRating: classificationAge(store, row),
    sample: Boolean(row.sample),
    favorite: Boolean(
      store.one(
        'SELECT channel_id FROM tv_favorites WHERE profile_id=? AND channel_id=?',
        profile.id,
        row.id,
      ),
    ),
    available,
    playbackAllowed: policy.allowed,
    accessChangeAt: policy.changeAt,
    serverTime: new Date(evaluatedAt).toISOString(),
    guideStatus: guideState(store, row).status,
    format,
    programmes,
    now: current.find((p) => p.restricted) ?? current[0] ?? null,
    next: programmes.find((p) => Date.parse(p.start) > at) ?? null,
  }
}
export async function tvGuide(
  store: Store,
  profile: Profile,
  filters: Record<string, string> = {},
  device?: string,
): Promise<TvGuide> {
  ensureDemo(store)
  await refreshTv(store)
  profile = currentViewer(store, profile, device)
  const at = filters.at ? Date.parse(filters.at) : Date.now()
  if (!Number.isFinite(at) || Math.abs(at - Date.now()) > 7 * 86400000)
    fail(400, 'Choose a guide time within seven days.')
  const rows = store
    .all('SELECT * FROM tv_channels WHERE present=1 ORDER BY number,name')
    .filter((r) =>
      r.sample
        ? !store.options.iptvPlaylist && store.options.demo
        : Boolean(store.options.iptvPlaylist),
    )
    .filter(
      (r) =>
        profile.ageLimit == null ||
        (classificationAge(store, r) != null && classificationAge(store, r)! <= profile.ageLimit),
    )
  const groups = [...new Set(rows.map((r) => String(r.channel_group)))].sort()
  const filtered = rows.filter(
    (r) =>
      (!filters.q || r.name.toLocaleLowerCase().includes(filters.q.toLocaleLowerCase())) &&
      (!filters.group || r.channel_group === filters.group) &&
      (filters.favorite !== 'true' ||
        Boolean(
          store.one(
            'SELECT channel_id FROM tv_favorites WHERE profile_id=? AND channel_id=?',
            profile.id,
            r.id,
          ),
        )),
  )
  const limit = Math.min(500, Math.max(1, Number(filters.limit) || 60))
  return {
    channels: filtered
      .slice(0, limit)
      .map((r) => ({ ...channelDto(store, profile, r, at), programmes: [] })),
    groups,
    total: filtered.length,
    more: filtered.length > limit,
    source: store.options.iptvPlaylist
      ? 'configured'
      : store.options.demo
        ? 'demo'
        : 'not-configured',
    updatedAt: store.one("SELECT value FROM settings WHERE key='tv_updated_at'")?.value ?? null,
    warning: runtime(store).warning,
  }
}
function currentViewer(store: Store, profile: Profile, device?: string) {
  if (!device) return profile
  const live = active(store, device)
  if (live.id !== profile.id) fail(409, 'The active profile changed. Reload the channel.')
  return live
}
export async function tvChannel(store: Store, profile: Profile, id: string, device?: string) {
  ensureDemo(store)
  await refreshTv(store)
  profile = currentViewer(store, profile, device)
  return channelDto(store, profile, channelRow(store, profile, id), Date.now())
}
export function favoriteChannel(store: Store, profile: Profile, id: string, favorite: boolean) {
  channelRow(store, profile, id)
  if (favorite) store.run('INSERT OR IGNORE INTO tv_favorites VALUES (?,?)', profile.id, id)
  else store.run('DELETE FROM tv_favorites WHERE profile_id=? AND channel_id=?', profile.id, id)
}
export function classifyChannel(store: Store, profile: Profile, id: string, age: number | null) {
  requireManager(store, profile, true)
  channelRow(store, profile, id)
  if (store.options.iptvPlaylist && runtime(store).loadedKey !== sourceSignature(store))
    fail(409, 'Refresh the current IPTV source before classifying channels.')
  store.run(
    'UPDATE tv_channels SET age_rating=?,source_key=? WHERE id=?',
    age,
    playlistKey(store),
    id,
  )
  refreshRecordingClassifications(store, id)
}
function seal(state: Runtime, value: object) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', state.key, iv)
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url')
}
function resourceToken(
  store: Store,
  state: Runtime,
  url: string,
  channel: string,
  profile: string,
) {
  const sourceKey = digest(`${sourceSignature(store)}:${state.streams.get(channel)}`)
  const key = digest(`${profile}:${channel}:${sourceKey}:${url}`),
    cached = state.resources.get(key)
  if (cached && cached.expires > Date.now() + 60000) return cached.token
  const expires = Date.now() + 6 * 3600000,
    token = seal(state, { url, channel, profile, expires, sourceKey })
  if (state.resources.size >= 10000) state.resources.delete(state.resources.keys().next().value!)
  state.resources.set(key, { token, expires })
  return token
}
function unseal(
  state: Runtime,
  value: string,
): { url: string; channel: string; profile: string; expires: number; sourceKey: string } {
  try {
    if (value.length > 12000) throw new Error()
    const data = Buffer.from(value, 'base64url'),
      decipher = createDecipheriv('aes-256-gcm', state.key, data.subarray(0, 12))
    decipher.setAuthTag(data.subarray(12, 28))
    return JSON.parse(
      Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString(),
    )
  } catch {
    return fail(403, 'This stream address is invalid or expired. Reload the channel.')
  }
}
export function rewriteHls(contents: string, base: string, link: (url: string) => string) {
  return contents
    .split(/\r?\n/)
    .map((line) =>
      line.trim().startsWith('#')
        ? line.replace(
            /URI="([^"]+)"/g,
            (_, uri: string) => `URI="${link(httpUrl(uri, base).href)}"`,
          )
        : line.trim()
          ? link(httpUrl(line.trim(), base).href)
          : line,
    )
    .join('\n')
}
function sessionIdentity(store: Store, profile: Profile, channel: string, device: string) {
  return {
    channel,
    profile: profile.id,
    device,
    source: digest(`${sourceSignature(store)}:${runtime(store).streams.get(channel)}`),
  }
}
function sessionCheck(store: Store, profile: Profile, channel: string, device: string) {
  const expected = sessionIdentity(store, profile, channel, device)
  return () => {
    const live = currentViewer(store, profile, device)
    channelRow(store, live, channel, true)
    if (
      runtime(store).loadedKey !== sourceSignature(store) ||
      expected.source !== sessionIdentity(store, live, channel, device).source
    )
      fail(409, 'The channel source changed. Reload the channel.')
  }
}
export async function startTvPlayback(
  store: Store,
  profile: Profile,
  channel: string,
  device: string,
) {
  await refreshTv(store)
  profile = currentViewer(store, profile, device)
  const row = channelRow(store, profile, channel, true)
  if (row.sample) fail(409, 'Demo channels do not use provider tuners.')
  const check = sessionCheck(store, profile, channel, device)
  await liveManager(store).retry(sessionIdentity(store, profile, channel, device))
  return liveDto(liveManager(store).claim(sessionIdentity(store, profile, channel, device), check))
}
export function touchTvPlayback(
  store: Store,
  profile: Profile,
  token: string,
  device: string,
  stop = false,
) {
  const manager = liveManager(store),
    session = manager.sessions.get(token)
  if (!session) {
    if (stop) return { ok: true }
    return fail(410, 'This live session has expired. Reload the channel.')
  }
  if (session.identity.device !== device || session.identity.profile !== profile.id)
    fail(403, 'This live session belongs to another viewer.')
  if (stop) {
    manager.release(token)
    return { ok: true }
  }
  return liveDto(
    manager.use(token, sessionIdentity(store, profile, session.identity.channel, device)),
  )
}
export function recordingSourceKey(store: Store, channel: string) {
  return digest(`${sourceSignature(store)}:${runtime(store).streams.get(channel)}`)
}
export function recordingConfigurationKey(store: Store, channel: string) {
  const address = runtime(store).streams.get(channel)
  return digest(`${sourceSignature(store)}:${channel}:${address ? httpUrl(address).origin : ''}`)
}
export async function recordingChannel(store: Store, profile: Profile, channel: string) {
  await refreshTv(store)
  return channelRow(store, profile, channel)
}
export async function openRecordingSource(
  store: Store,
  channel: string,
  profileId: string,
  recordingId: string,
  expected: string,
  checkOwner: () => Profile,
  signal: AbortSignal,
) {
  await refreshTv(store)
  const manager = liveManager(store)
  const sourceKey = recordingSourceKey(store, channel)
  const identity = {
    channel,
    profile: profileId,
    device: `recording:${recordingId}`,
    source: sourceKey,
  }
  const check = () => {
    const actor = checkOwner()
    channelRow(store, actor, channel, true)
    if (
      runtime(store).loadedKey !== sourceSignature(store) ||
      recordingConfigurationKey(store, channel) !== expected ||
      recordingSourceKey(store, channel) !== sourceKey
    )
      fail(409, 'The recording source changed. Schedule it again after reviewing the source.')
  }
  await manager.retry(identity)
  const session = manager.claim(identity, check)
  const fetchSource = async (sourceSignal: AbortSignal) => {
    const result = await sourceFetch(
      store,
      runtime(store).streams.get(channel)!,
      undefined,
      sourceSignal,
    )
    manager.sweep()
    if (
      !session.slot.viewers.size ||
      recordingConfigurationKey(store, channel) !== expected ||
      recordingSourceKey(store, channel) !== sourceKey
    ) {
      await result.response.body?.cancel()
      fail(409, 'The recording source changed or no viewer remains.')
    }
    return result
  }
  try {
    let native =
        !!session.slot.transport || /\.ts(?:\?|$)/i.test(runtime(store).streams.get(channel)!),
      root = 'master.m3u8',
      initial: Buffer | null = null
    if (!native) {
      const result = await fetchSource(AbortSignal.any([signal, session.slot.controller.signal]))
      if (!result.response.ok) {
        await result.response.body?.cancel()
        fail(502, 'The recording source is unavailable.')
      }
      if (/(?:mp2t|mpegts)/i.test(result.response.headers.get('Content-Type') || '')) {
        native = true
        manager.transport(session, async () => result.response)
      } else {
        root = result.url
        initial = await boundedBuffer(result.response, 4_000_000)
      }
    }
    const output = native
      ? manager.transport(session, async (s) => (await fetchSource(s)).response)
      : null
    return {
      root,
      touch: () => manager.use(session.id, identity),
      close: () => manager.release(session.id),
      read: async (uri: string, range?: { length: number; offset: number } | null) => {
        check()
        if (signal.aborted) fail(499, 'Recording stopped.')
        let data: Buffer
        if (output) data = await output.resource(uri)
        else if (uri === root && initial) {
          data = initial
          initial = null
        } else {
          const headers = range
            ? { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` }
            : undefined
          const request = new Request('http://lantern-recording.invalid/', { headers })
          const result = await sourceFetch(
            store,
            uri,
            request,
            AbortSignal.any([signal, session.slot.controller.signal]),
          )
          if (!result.response.ok || (range && result.response.status !== 206)) {
            await result.response.body?.cancel()
            fail(502, 'A recording resource is unavailable or does not support its byte range.')
          }
          data = await boundedBuffer(result.response, 24 * 1048576)
          if (range && data.length !== range.length)
            fail(502, 'A recording resource returned an incomplete byte range.')
        }
        manager.use(session.id, identity)
        return data
      },
      resolve: (uri: string, base: string) => {
        if (native) {
          if (!/^(?:master\.m3u8|stream\d+\.m3u8|seg\d+-\d+\.ts)$/.test(uri))
            fail(502, 'Invalid native recording resource.')
          return uri
        }
        return httpUrl(uri, base).href
      },
    }
  } catch (e) {
    manager.release(session.id)
    throw e
  }
}
async function nativeTvResource(
  store: Store,
  session: LiveSession,
  name: string,
  request: Request,
  fetchSource: (signal: AbortSignal) => Promise<Response>,
) {
  if (!/^(?:master\.m3u8|stream\d+\.m3u8|seg\d+-\d+\.ts)$/.test(name))
    fail(404, 'Unknown live resource.')
  const transport = liveManager(store).transport(session, fetchSource)
  const data = await transport.resource(name)
  liveManager(store).use(session.id, session.identity)
  const hls = name.endsWith('.m3u8')
  const result = hls
    ? rewriteHls(data.toString(), 'http://lantern-live.invalid/', (target) => {
        const url = new URL(target),
          part = url.pathname.slice(1)
        if (
          url.origin !== 'http://lantern-live.invalid' ||
          url.search ||
          !/^(?:stream\d+\.m3u8|seg\d+-\d+\.ts)$/.test(part)
        )
          fail(502, 'The live encoder produced an invalid resource.')
        return `${liveDto(session).streamUrl}&native=${encodeURIComponent(part)}`
      })
    : data
  return new Response(request.method === 'HEAD' ? null : result, {
    headers: {
      'Content-Type': hls ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
export async function streamChannel(
  store: Store,
  profile: Profile,
  id: string,
  request: Request,
  device: string,
) {
  ensureDemo(store)
  await refreshTv(store)
  const viewer = () => {
    const live = active(store, device)
    if (live.id !== profile.id) fail(409, 'The active profile changed. Reload the channel.')
    return live
  }
  const row = channelRow(store, viewer(), id, true),
    incoming = new URL(request.url),
    token = incoming.searchParams.get('resource'),
    state = runtime(store)
  const sourceKey = digest(`${sourceSignature(store)}:${state.streams.get(id)}`)
  const assertSource = () => {
    if (
      state.loadedKey !== sourceSignature(store) ||
      sourceKey !== digest(`${sourceSignature(store)}:${state.streams.get(id)}`)
    )
      fail(409, 'The channel source changed. Reload the channel.')
  }
  if (row.sample)
    return streamFile(
      store,
      profile,
      id === 'demo-family' ? 'demo-big-buck-bunny' : 'demo-sintel',
      request,
    )
  let address = state.streams.get(id)
  if (token) {
    const parsed = unseal(state, token)
    if (
      parsed.profile !== profile.id ||
      parsed.channel !== id ||
      parsed.expires < Date.now() ||
      parsed.sourceKey !== digest(`${sourceSignature(store)}:${state.streams.get(id)}`)
    )
      fail(403, 'This stream address is invalid or expired. Reload the channel.')
    address = parsed.url
  }
  if (!address) fail(503, 'Refresh the IPTV source before playing this channel.')
  if (state.loadedKey !== sourceSignature(store))
    fail(503, 'Refresh the current IPTV source before playback.')
  const manager = liveManager(store),
    identity = sessionIdentity(store, profile, id, device)
  if (!incoming.searchParams.get('session')) await manager.retry(identity)
  const sessionId = incoming.searchParams.get('session'),
    native = incoming.searchParams.get('native')
  const session = sessionId
    ? manager.use(sessionId, identity)
    : manager.claim(identity, sessionCheck(store, profile, id, device), true)
  const fetchLiveResult = async (signal: AbortSignal, forwarded?: Request) => {
    const result = await sourceFetch(store, state.streams.get(id)!, forwarded, signal)
    try {
      assertSource()
      manager.sweep()
      if (!session.slot.viewers.size) fail(499, 'Live playback was cancelled.')
    } catch (e) {
      await result.response.body?.cancel()
      throw e
    }
    return result
  }
  const fetchLive = async (signal: AbortSignal) => (await fetchLiveResult(signal)).response
  if (native && (!sessionId || token)) fail(403, 'A native resource requires its own live session.')
  if (native || session.slot.transport || (!token && /\.ts(?:\?|$)/i.test(address!)))
    return nativeTvResource(store, session, native || 'master.m3u8', request, fetchLive)
  try {
    const { response, url } = token
      ? await sourceFetch(store, address!, request)
      : await fetchLiveResult(session.slot.controller.signal, request)
    try {
      assertSource()
      channelRow(store, viewer(), id, true)
    } catch (error) {
      await response.body?.cancel()
      throw error
    }
    if (response.status === 416) {
      await response.body?.cancel()
      return new Response(null, {
        status: 416,
        headers: {
          'Content-Range': response.headers.get('Content-Range') ?? 'bytes */*',
          'Cache-Control': 'private, no-store',
        },
      })
    }
    if (!response.ok && response.status !== 206) {
      await response.body?.cancel()
      fail(502, 'The channel source is unavailable. Try again later.')
    }
    const type = response.headers.get('Content-Type')?.split(';')[0] ?? 'application/octet-stream'
    const hls = /mpegurl/i.test(type) || /\.m3u8$/i.test(new URL(url).pathname)
    if (!token && !hls && /(?:mp2t|mpegts)/i.test(type))
      return await nativeTvResource(store, session, 'master.m3u8', request, async () => response)
    const headers = new Headers({
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Type': hls ? 'application/vnd.apple.mpegurl' : type,
    })
    if (hls) {
      const manifest = await boundedText(response, 4_000_000)
      if (!manifest.trimStart().startsWith('#EXTM3U'))
        fail(502, 'The channel returned an invalid HLS playlist.')
      const rewritten = rewriteHls(manifest, url, (target) => {
        if (!allowedOrigins(store).has(httpUrl(target).origin))
          fail(403, 'The playlist references a stream host that is not allowed.')
        return `/api/tv/stream/${encodeURIComponent(id)}?profile=${encodeURIComponent(profile.id)}&session=${session.id}&resource=${resourceToken(store, state, target, id, profile.id)}`
      })
      assertSource()
      channelRow(store, viewer(), id, true)
      return new Response(request.method === 'HEAD' ? null : rewritten, { headers })
    }
    if (!/^(video\/|audio\/|text\/vtt|application\/(octet-stream|mp4|ttml\+xml))/i.test(type)) {
      await response.body?.cancel()
      fail(502, 'The channel returned an unsupported media response.')
    }
    for (const key of ['Content-Length', 'Content-Range', 'Accept-Ranges']) {
      const value = response.headers.get(key)
      if (value) headers.set(key, value)
    }
    if (request.method === 'HEAD') {
      await response.body?.cancel()
      return new Response(null, { status: response.status, headers })
    }
    return new Response(response.body, { status: response.status, headers })
  } catch (error) {
    assertSource()
    channelRow(store, viewer(), id, true)
    if (error instanceof HttpError) throw error
    return fail(502, 'The channel could not be opened. Check the source or try again.')
  }
}
