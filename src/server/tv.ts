import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { gunzipSync } from 'node:zlib'
import type {
  Profile,
  TvManagement,
  TvChannel,
  TvGuide,
  TvProgramme,
  TvTimeshift,
  TvTimeshiftReason,
  TvTimeshiftView,
} from '../lib/types.ts'
import { Store, digest, fail, HttpError, id as newId } from './store.ts'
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
  channelClassificationKey,
  refreshRecordingClassifications,
  tvManagement,
  type GuideDocument,
} from './tv-guide.ts'
import {
  effectiveProgramme,
  programmeFingerprint,
  programmeBinding,
  programmeProviderMessage,
  programmeSelectionEntry,
  programmeSelectionPolicy,
  programmeSelectionState,
  programmeSourceRevision,
} from './tv-program-selection.ts'
import type { ProgrammeOption } from './tv-transport.ts'
export { xmltvTime, parseXmltv } from './tv-guide.ts'
import {
  capturePurpose,
  liveManager,
  liveDto,
  liveTunerLimit,
  timeshiftOwner,
  type LiveSession,
  type LiveView,
} from './tv-sessions.ts'
import { admitLiveTuner, tunerPolicyMode, type TunerRuntime } from './dvr-tuner-policy.ts'
import { timeshiftSeconds, timeshiftSetting, type TimeshiftBlock } from './tv-timeshift.ts'
import { ArchiveIdle, ProviderTimeshift } from './provider-hls-timeshift.ts'
import {
  requestedQualityCap,
  capPlaylist,
  withQualityCap,
  type CappedPlaylist,
} from './hls-quality.ts'
import { liveModeFingerprint, liveVideoMode } from './tv-remux.ts'
import {
  assignTunerGroup,
  tunerGroupFingerprint,
  tunerGroupPolicy,
  tunerGroupState,
} from './tv-tuner-groups.ts'
import {
  pooledProviderRead,
  ProviderPoolOverflow,
  type ProviderResult,
} from './provider-hls-pool.ts'
import { catchupHint, type CatchupHint } from './tv-catchup-template.ts'
import { requireNodeTVTuners } from './tv-tuner-owner.ts'

type PlaylistChannel = {
  guideId: string
  name: string
  group: string
  number: number
  url: string
  /** Provider catch-up declarations: a server-only candidate (docs/provider-catchup.md). */
  catchup?: CatchupHint
}
type Runtime = {
  resources: Map<string, { token: string; expires: number }>
  streams: Map<string, string>
  /** Catch-up candidates of the loaded playlist, by channel. Never returned. */
  catchup?: Map<string, CatchupHint>
  catchupRevision?: string
  catchupLiveRevision?: string
  key: Buffer
  loadedAt: number
  loadedKey: string
  attemptedAt: number
  attemptedKey: string
  warning: string | null
  guideBridge?: boolean
  guideGeneration: string | null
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
      guideGeneration: null,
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
function catchupCatalogDigest(hints: Map<string, CatchupHint>) {
  return digest(
    JSON.stringify([...hints].sort().map(([id, hint]) => [id, hint.mode, hint.source, hint.days])),
  )
}

function catchupCatalogRevision(store: Store) {
  return store.one("SELECT value FROM settings WHERE key='tv_catchup_catalog_revision'")?.value
}

function liveCatalogRevision(store: Store) {
  return store.one("SELECT value FROM settings WHERE key='tv_playback_catalog_revision'")?.value
}

export async function prepareCatchupRuntime(store: Store) {
  if (!store.options.nativeTVGuide) return refreshTv(store)
  const source = store.options.iptvPlaylist
  const revision = catchupCatalogRevision(store)
  const live = liveCatalogRevision(store)
  const state = runtime(store)
  const signature = sourceSignature(store)
  if (!source || !revision || !live) return
  if (
    state.catchupRevision === revision &&
    state.catchupLiveRevision === live &&
    state.loadedKey === signature
  )
    return
  if (state.loading) return state.loading
  state.loading = (async () => {
    try {
      const listing = await readSource(store, source, 8_000_000)
      const streams = new Map<string, string>()
      const hints = new Map<string, CatchupHint>()
      for (const item of parseM3u(listing.text, listing.base)) {
        const channel = `tv-${digest(`${item.guideId}:${item.name}`).slice(0, 24)}`
        streams.set(channel, item.url)
        if (item.catchup) hints.set(channel, item.catchup)
      }
      if (
        sourceSignature(store) !== signature ||
        catchupCatalogDigest(hints) !== revision ||
        catchupCatalogRevision(store) !== revision ||
        liveCatalogRevision(store) !== live ||
        digest(JSON.stringify([...streams].sort())) !== live
      )
        return
      state.streams = streams
      state.catchup = hints
      state.catchupRevision = revision
      state.catchupLiveRevision = live
      state.loadedKey = signature
    } catch {
    } finally {
      state.loading = undefined
    }
  })()
  return state.loading
}
/**
 * Live source binding: configuration, channel address, the operator video mode
 * and the provider tuner-group identity. Adaptive mode, an absent group setting
 * and unmatched channels contribute nothing, so existing bindings are unchanged;
 * a mode or group-assignment change invalidates live leases, in-flight requests
 * and resource tokens. Group budgets and names are not bound.
 */
function channelSourceKey(store: Store, channel: string) {
  const address = runtime(store).streams.get(channel)
  return digest(
    `${sourceSignature(store)}:${address}${liveModeFingerprint(store)}${tunerGroupFingerprint(store, address)}${programmeFingerprint(store, channel, address)}`,
  )
}
/**
 * Live admission policy: tuner groups and programme selections. Either
 * setting being invalid refuses every live open and capture before any
 * provider work; neither falls back to unconstrained or unselected playback.
 */
function livePolicy(store: Store) {
  tunerGroupPolicy(store)
  programmeSelectionPolicy(store)
}
/**
 * Effective explicit programme of a channel (docs/tv-program-selection.md):
 * null when unselected; a stale revision or invalid setting fails.
 */
function channelProgramme(store: Store, channel: string) {
  return effectiveProgramme(store, channel, runtime(store).streams.get(channel))
}
/** Pipeline option for a selected channel, re-read after every pipeline wait. */
function programmeOption(store: Store, channel: string): ProgrammeOption | undefined {
  const programme = channelProgramme(store, channel)
  return programme == null
    ? undefined
    : { programme, current: () => channelProgramme(store, channel) }
}
/**
 * Server-owned tuner group of a channel, from the origin of its ORIGINAL
 * configured playlist address only. Redirect targets, playlist resources,
 * display groups and request parameters never select a group.
 */
function channelTunerGroup(store: Store, channel: string) {
  const current = tunerGroupState(store)
  return current.state === 'configured'
    ? assignTunerGroup(current.policy, runtime(store).streams.get(channel))
    : null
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
      const catchup = catchupHint(attributes)
      pending = {
        guideId: attributes['tvg-id'] || name,
        name: name.slice(0, 200),
        group: (attributes['group-title'] || 'Other').slice(0, 100),
        number: channels.length + 1,
        ...(catchup ? { catchup } : {}),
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
  assertCurrent?: () => void,
): Promise<{ response: Response; url: string }> {
  const allowed = allowedOrigins(store)
  let current = httpUrl(address)
  for (let redirects = 0; redirects < 4; redirects++) {
    // Media callers bind admission to the original channel/source. Recheck
    // before every hop, including after awaiting cancellation of a redirect.
    // Playlist/guide refreshes intentionally have no media admission callback.
    assertCurrent?.()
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
    try {
      assertCurrent?.()
    } catch (error) {
      await response.body?.cancel().catch(() => {})
      throw error
    }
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
/**
 * Source-only validation bound to (channel, source). Shared provider reads run
 * it before every redirect hop, so it never depends on a viewer or capture;
 * each subscriber's own check runs alongside it.
 */
function sourceValidator(store: Store, channel: string, source: string) {
  return () => {
    livePolicy(store)
    if (
      runtime(store).loadedKey !== sourceSignature(store) ||
      channelSourceKey(store, channel) !== source
    )
      fail(409, 'The channel source changed. Reload the channel.')
  }
}
/**
 * A provider read that may join an overlapping identical read (same channel,
 * source binding, raw URL, range and kind). `direct` is the caller's unchanged
 * direct fetch, used whenever the read cannot be shared.
 */
function providerRead(
  store: Store,
  read: {
    channel: string
    source: string
    url: string
    range: string | null
    kind: 'root' | 'resource'
    check: () => void
    signal: AbortSignal
    cancel?: AbortSignal
  },
  direct: () => Promise<ProviderResult>,
) {
  const forwarded = read.range
    ? new Request('http://lantern-provider.invalid/', { headers: { Range: read.range } })
    : undefined
  return pooledProviderRead(
    store,
    {
      ...read,
      validate: sourceValidator(store, read.channel, read.source),
      // Derived from (url, range) only: never a subscriber's signal or validator.
      open: (signal, assertCurrent) =>
        sourceFetch(store, read.url, forwarded, signal, assertCurrent),
    },
    direct,
  )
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
  if (!store.options.iptvPlaylist || store.options.nativeTVGuide) return
  store.options.tvGuideLock?.assertHeld()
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
      const streams = new Map<string, string>(),
        catchups = new Map<string, CatchupHint>()
      checkpoint(store)
      if (sourceSignature(store) !== signature)
        fail(409, 'The IPTV configuration changed during refresh.')
      for (const c of channels)
        streams.set(`tv-${digest(`${c.guideId}:${c.name}`).slice(0, 24)}`, c.url)
      const playbackRevision = digest(JSON.stringify([...streams].sort()))
      store.options.tvGuideLock?.assertHeld()
      const generation = state.guideBridge ? newId() : null
      store.transaction(() => {
        if (guide) saveGuideDocument(store, guide)
        store.run('UPDATE tv_channels SET present=0 WHERE sample=0')
        for (const c of channels) {
          const id = `tv-${digest(`${c.guideId}:${c.name}`).slice(0, 24)}`
          if (c.catchup) catchups.set(id, c.catchup)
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
          "INSERT INTO settings (key,value) VALUES ('tv_playback_catalog_revision',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          playbackRevision,
        )
        store.run(
          "INSERT INTO settings (key,value) VALUES ('tv_catchup_catalog_revision',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          catchupCatalogDigest(catchups),
        )
        store.run(
          "INSERT INTO settings (key,value) VALUES ('tv_updated_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          new Date().toISOString(),
        )
        if (generation)
          store.run(
            "INSERT INTO settings (key,value) VALUES ('tv_native_refresh_generation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            generation,
          )
      })
      state.streams = streams
      state.catchup = catchups
      state.loadedAt = Date.now()
      state.loadedKey = signature
      state.warning = warning
      state.guideGeneration = generation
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
  // A stale or invalid programme selection never plays the source unselected.
  if (playback && !row!.sample) channelProgramme(store, id)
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
    ...(profile.accountId !== 'demo-household' &&
    store.one(
      'SELECT 1 FROM accounts a JOIN profiles p ON p.account_id=a.id WHERE p.id=? AND a.disabled=0 AND p.disabled=0 AND p.is_manager=1 AND a.is_admin=1',
      profile.id,
    )
      ? { classificationRevision: channelClassificationRevision(store, row.id) }
      : {}),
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
    .all('SELECT * FROM tv_channels WHERE present=1 ORDER BY number,name,rowid')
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
      (!filters.q || r.name.toLowerCase().includes(filters.q.toLowerCase())) &&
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
export function enableTvGuideBridge(store: Store) {
  runtime(store).guideBridge = true
}
export async function tvGuideFacts(
  store: Store,
  device: string,
  profileId: string,
  channel: string | null,
  programmes = false,
) {
  const current = () => {
    const profile = active(store, device)
    if (profile.id !== profileId)
      fail(
        409,
        programmes
          ? 'The active profile changed.'
          : 'The active profile changed. Reload the channel.',
      )
    return profile
  }
  current()
  if (!programmes) ensureDemo(store)
  await refreshTv(store)
  const profile = current()
  const administrator =
    !programmes &&
    profile.accountId !== 'demo-household' &&
    !!store.one(
      'SELECT 1 FROM accounts a JOIN profiles p ON p.account_id=a.id WHERE p.id=? AND a.disabled=0 AND p.disabled=0 AND p.is_manager=1 AND a.is_admin=1',
      profile.id,
    )
  const state = runtime(store)
  const loaded = state.loadedKey === sourceSignature(store)
  const origins = allowedOrigins(store)
  const search = programmes ? programmeSearchRuntime(store) : null
  const savedSalt =
    administrator &&
    store.one("SELECT value FROM settings WHERE key='tv_programme_source_salt'")?.value
  const reviewed = typeof savedSalt === 'string' && /^[0-9a-f]{64}$/.test(savedSalt)
  const channels = Object.fromEntries(
    [...state.streams]
      .filter(([id]) => channel === null || id === channel)
      .map(([id, stream]) => [
        id,
        {
          available: loaded && origins.has(httpUrl(stream).origin),
          format: /\.mp4(?:\?|$)/i.test(stream)
            ? 'file'
            : /\.ts(?:\?|$)/i.test(stream)
              ? 'transport'
              : 'hls',
          ...(reviewed ? { revision: channelClassificationRevision(store, id) } : {}),
          ...(search?.channel(id) ? { configuration: recordingConfigurationKey(store, id) } : {}),
        },
      ]),
  )
  const selection = programmeSelectionState(store)
  const bindings = Object.fromEntries(
    selection.state === 'configured'
      ? [...selection.entries.keys()].map((id) => [id, programmeBinding(store, id)])
      : [],
  )
  const withoutStream = administrator
    ? Object.fromEntries(
        store
          .all('SELECT id FROM tv_channels WHERE present=1')
          .filter(({ id }) => !state.streams.has(id) && (channel === null || channel === id))
          .map(({ id }) => [id, channelClassificationRevision(store, id)]),
      )
    : {}
  return {
    version: 1,
    configured: !!store.options.iptvPlaylist,
    demo: !!store.options.demo,
    playlistKey: playlistKey(store),
    guideKey: digest(store.options.iptvGuide ?? 'no-guide'),
    generation: state.guideGeneration,
    warning: state.warning,
    invalidSelection: selection.state === 'invalid',
    administrator,
    bindings,
    channels,
    withoutStream,
    programmeSource: search ? { loaded: search.loaded, problem: !!search.problem } : null,
  }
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
/** Source shown when a rating is chosen. No address or configuration leaves the server. */
export function channelClassificationRevision(store: Store, id: string) {
  return digest(
    JSON.stringify([
      id,
      channelClassificationKey(store, id),
      sourceSignature(store),
      programmeSourceRevision(store, id, runtime(store).streams.get(id)),
    ]),
  ).slice(0, 32)
}
export function classifyChannel(
  store: Store,
  profile: Profile,
  id: string,
  age: number | null,
  revision?: string,
) {
  store.transaction(() => {
    requireManager(store, profile, true)
    channelRow(store, profile, id)
    if (store.options.iptvPlaylist && runtime(store).loadedKey !== sourceSignature(store))
      fail(409, 'Refresh the current IPTV source before classifying channels.')
    // Selected programmes always require an explicit reviewed source, including
    // dialogs left open across a server restart. Unselected legacy callers work.
    if (
      (programmeSelectionEntry(store, id) && !revision) ||
      (revision !== undefined && revision !== channelClassificationRevision(store, id))
    )
      fail(
        409,
        'The channel source changed. Reload the channel and review its classification again.',
      )
    store.run(
      'UPDATE tv_channels SET age_rating=?,source_key=? WHERE id=?',
      age,
      channelClassificationKey(store, id),
      id,
    )
    refreshRecordingClassifications(store, id)
  })
}
/**
 * Native-administrator TV settings: guide management plus programme selection
 * status. Reads configuration and already-loaded runtime state only; it never
 * probes a source, opens a provider, claims a tuner or creates a pipeline.
 * Revisions are opaque keyed digests; no address or raw setting is returned.
 */
export function tvSettings(
  store: Store,
  profile: Profile,
  filters: Record<string, string> = {},
): TvManagement {
  const base = tvManagement(store, profile, filters),
    state = runtime(store),
    loaded = state.loadedKey === sourceSignature(store),
    selection = programmeSelectionState(store)
  const source = (channel: string) => {
    const address = loaded ? state.streams.get(channel) : undefined,
      revision = programmeSourceRevision(store, channel, address),
      entry = programmeSelectionEntry(store, channel)
    return {
      revision,
      programme: entry?.programmeId ?? null,
      state:
        selection.state === 'invalid'
          ? ('invalid' as const)
          : !entry
            ? ('unselected' as const)
            : entry.sourceRevision === revision
              ? ('active' as const)
              : ('stale' as const),
    }
  }
  const entries = selection.state === 'configured' ? [...selection.entries.values()] : []
  const present = new Set(
    store.all('SELECT id FROM tv_channels WHERE present=1 AND sample=0').map((r) => r.id),
  )
  return {
    ...base,
    channels: base.channels.map((c) => ({ ...c, programmeSource: source(c.id) })),
    programmeSelection: {
      state: selection.state,
      error: selection.state === 'invalid' ? `Problem: ${selection.reason}.` : null,
      selections: entries.length,
      unknownChannels: entries.filter((e) => !present.has(e.channelId)).length,
      staleChannels: entries.filter(
        (e) => present.has(e.channelId) && source(e.channelId).state === 'stale',
      ).length,
    },
  }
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
  const sourceKey = channelSourceKey(store, channel)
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
    source: channelSourceKey(store, channel),
    group: channelTunerGroup(store, channel),
  }
}
function sessionCheck(store: Store, profile: Profile, channel: string, device: string) {
  const expected = sessionIdentity(store, profile, channel, device)
  return () => {
    livePolicy(store)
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
  clock = 0,
) {
  requireNodeTVTuners(store)
  await refreshTv(store)
  profile = currentViewer(store, profile, device)
  const row = channelRow(store, profile, channel, true)
  if (row.sample) fail(409, 'Demo channels do not use provider tuners.')
  livePolicy(store)
  // Raw TS channels use the operator video mode; an invalid mode fails visibly.
  if (/\.ts(?:\?|$)/i.test(runtime(store).streams.get(channel) ?? '')) liveVideoMode(store)
  const check = sessionCheck(store, profile, channel, device)
  await liveManager(store).retry(sessionIdentity(store, profile, channel, device), true)
  const identity = sessionIdentity(store, profile, channel, device)
  const session = liveManager(store).claim(identity, check, false, {
    admit: () => admitLiveTuner(store, liveManager(store), identity, tunerRuntime(store)),
  })
  advertiseClock(session, clock)
  return { ...liveDto(session), timeshift: timeshiftDto(store, session, device) }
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
    if (stop) {
      // The viewer acknowledged its stopped lease: forget the private reason.
      manager.forget(token, profile.id, device)
      return { ok: true }
    }
    // A recording stopped this lease: say so to its own profile and device only.
    manager.preempted(token, profile.id, device)
    return fail(410, 'This live session has expired. Reload the channel.')
  }
  if (session.identity.device !== device || session.identity.profile !== profile.id)
    fail(403, 'This live session belongs to another viewer.')
  if (stop) {
    manager.release(token)
    return { ok: true }
  }
  try {
    livePolicy(store)
  } catch (error) {
    manager.release(token)
    throw error
  }
  const used = manager.use(token, sessionIdentity(store, profile, session.identity.channel, device))
  return { ...liveDto(used), timeshift: timeshiftDto(store, used, device) }
}

// ---------------------------------------------------------------------------
// Opt-in pause/rewind (docs/live-timeshift.md). The extended window is for
// effectively unrestricted profiles only: retained bytes may hold an earlier
// programme another viewer was entitled to, and historical classification of
// those bytes is not inferred here. Every check re-reads the device's active
// profile; nothing here refreshes the source or contacts a provider.

/** Snapshot clock contracts this server implements (docs/provider-bframes.md). */
export const timeshiftClock = 1
/** Record a client's explicit clock advertisement; a lease's contract never falls. */
function advertiseClock(session: LiveSession, clock: number) {
  if (clock === timeshiftClock) session.clock = Math.max(session.clock ?? 0, clock)
}
const timeshiftMessages: Record<TvTimeshiftReason, string> = {
  off: 'Pause and rewind are not turned on for this server.',
  invalid:
    'Pause and rewind are unavailable because of a server setting. Ask the server owner to check it.',
  restricted:
    'Pause and rewind are available only on profiles without content limits. Live TV still works.',
  provider:
    'Pause and rewind are not available for this channel’s stream type. Live TV still works.',
  starting: 'Pause and rewind become available a few seconds after the channel starts playing.',
  capacity:
    'The live cache is too full to keep a pause buffer for this channel. Live TV still works.',
  restart:
    'Pause and rewind start the next time this channel is tuned while no one else is watching or recording it.',
  interrupted: 'The pause buffer for this channel was interrupted. Live TV continues.',
  stopped: 'This channel stopped. Retry the stream.',
  update:
    'Pause and rewind for this channel need an updated Lantern app. Update the app, then tune the channel again. Live TV still works.',
}
/** Setting and the device's effective profile: the viewer side of the gate. */
function viewerGate(store: Store, profile: string, device: string): TvTimeshiftReason | null {
  const setting = timeshiftSetting(store)
  if (setting.error) return 'invalid'
  if (!setting.minutes) return 'off'
  let viewer: Profile
  try {
    viewer = active(store, device)
  } catch {
    return 'restricted'
  }
  // Effective limits combine the profile and its household (profileDto).
  if (viewer.id !== profile || viewer.ageLimit != null) return 'restricted'
  return null
}
/**
 * Why this lease cannot use pause/rewind now, from the slot's single archive
 * owner (native pipeline or provider sampler). Never creates anything.
 */
function timeshiftBlock(store: Store, session: LiveSession, device: string): TimeshiftBlock | null {
  const viewer = viewerGate(store, session.identity.profile, device)
  if (viewer) return { reason: viewer }
  const slot = session.slot
  if (slot.closing) return { reason: 'stopped' }
  const owner = timeshiftOwner(slot)
  // A provider HLS slot may still gain a buffer from this viewer's own play request.
  if (!owner) return { reason: slot.provider && !slot.providerHls ? 'provider' : 'starting' }
  const block = owner.block()
  // A reordered buffer's snapshots use clock contract 1: a client that did
  // not advertise it is never handed that clock silently.
  if (!block && (owner.presentationDelay ?? 0) > 0 && (session.clock ?? 0) < 1)
    return { reason: 'update' }
  return block
}
function timeshiftGate(store: Store, session: LiveSession, device: string) {
  return timeshiftBlock(store, session, device)?.reason ?? null
}
const blockMessage = (block: TimeshiftBlock) => block.message ?? timeshiftMessages[block.reason]
function timeshiftRefusal(block: TimeshiftBlock): never {
  return fail(block.reason === 'restricted' ? 403 : 409, blockMessage(block))
}
function timeshiftDto(store: Store, session: LiveSession, device: string): TvTimeshift {
  const block: TimeshiftBlock | null = session.implicit
    ? { reason: 'off' }
    : timeshiftBlock(store, session, device)
  // Revocation is immediate: a lease that lost entitlement loses its snapshot.
  if (block) session.view = null
  const view = session.view
  return {
    available: !block,
    reason: block?.reason ?? null,
    message: block ? blockMessage(block) : null,
    maximumSeconds: timeshiftSetting(store).minutes * 60,
    window: block ? null : timeshiftOwner(session.slot)!.bounds(),
    view: view ? { id: view.id, start: view.start, end: view.end } : null,
  }
}
/** The caller's own explicit lease, validated exactly like a heartbeat. */
function ownLease(store: Store, profile: Profile, token: string, device: string) {
  const manager = liveManager(store),
    found = manager.sessions.get(token)
  if (!found) manager.preempted(token, profile.id, device)
  const session = found ?? fail(410, 'This live session has expired. Reload the channel.')
  if (session.identity.device !== device || session.identity.profile !== profile.id)
    fail(403, 'This live session belongs to another viewer.')
  if (session.implicit)
    fail(409, 'Pause and rewind need a current Lantern app. Reload the channel.')
  return manager.use(token, sessionIdentity(store, profile, session.identity.channel, device))
}
export function timeshiftStatus(
  store: Store,
  profile: Profile,
  token: string,
  device: string,
  clock = 0,
) {
  const session = ownLease(store, profile, token, device)
  advertiseClock(session, clock)
  return timeshiftDto(store, session, device)
}
export function clearTimeshiftView(store: Store, profile: Profile, token: string, device: string) {
  const session = liveManager(store).sessions.get(token)
  if (!session) return { ok: true }
  if (session.identity.device !== device || session.identity.profile !== profile.id)
    fail(403, 'This live session belongs to another viewer.')
  session.view = null
  return { ok: true }
}
/**
 * Build an immutable snapshot for the caller's own lease from the pipeline it
 * already shares. This never opens a provider, tuner, encoder or cache: with
 * no running native pipeline the request is refused.
 */
export function createTimeshiftView(
  store: Store,
  profile: Profile,
  token: string,
  device: string,
  input: { at?: number; behind?: number; oldest?: boolean },
  clock = 0,
): TvTimeshiftView {
  const session = ownLease(store, profile, token, device)
  advertiseClock(session, clock)
  const block = timeshiftBlock(store, session, device)
  if (block) {
    session.view = null
    timeshiftRefusal(block)
  }
  const owner = timeshiftOwner(session.slot)!,
    generation = owner.generation!,
    bounds = owner.bounds()!
  const snapshot = owner.snapshot(
    input.oldest ? 'oldest' : (input.at ?? bounds.live - (input.behind ?? 0)),
  )
  const view: LiveView = {
    id: newId(),
    owner,
    generation,
    // A snapshot cannot outlive the window it describes.
    expires: Date.now() + (owner.retainSeconds + 120) * 1000,
    ...snapshot,
    allowed: () =>
      timeshiftGate(store, session, device) === null &&
      timeshiftOwner(session.slot) === owner &&
      owner.generation === generation,
  }
  session.view = view
  return {
    id: view.id,
    streamUrl: `${liveDto(session).streamUrl}&view=${view.id}`,
    start: view.start,
    end: view.end,
    position: view.position,
    clamped: view.clamped,
    oldest: view.oldest,
    live: view.live,
    leaseSeconds: 45,
    presentationDelay: view.presentationDelay ?? 0,
  }
}
/**
 * Snapshot resources for the lease's own current view. Playlists are the
 * immutable snapshot; segments must be named by it and still be retained by
 * the same pipeline index. Entitlement, lease and view identity are verified
 * before and after every await, for GET and HEAD alike.
 */
async function timeshiftResource(
  store: Store,
  session: LiveSession,
  viewId: string,
  name: string,
  request: Request,
  device: string,
  cap: number | null,
) {
  if (!/^(?:master\.m3u8|stream\d+\.m3u8|seg\d+-\d+\.ts)$/.test(name))
    fail(404, 'Unknown live resource.')
  const verify = () => {
    if (store.closed) fail(410, 'This live session has ended.')
    const manager = liveManager(store)
    if (
      manager.sessions.get(session.id) !== session ||
      !session.slot.viewers.has(session.id) ||
      session.slot.controller.signal.aborted ||
      Date.now() - session.last > 45000
    ) {
      if (!manager.sessions.has(session.id))
        manager.preempted(session.id, session.identity.profile, session.identity.device)
      fail(410, 'This live session has ended. Return to live to continue watching.')
    }
    // A response can outlive its initial dispatch. Check the current source
    // and lease on both sides of every local file read, without renewing it.
    session.check()
    const block = timeshiftBlock(store, session, device)
    if (block) {
      session.view = null
      timeshiftRefusal(block)
    }
    const view = session.view
    if (
      !view ||
      view.id !== viewId ||
      view.expires < Date.now() ||
      view.owner !== timeshiftOwner(session.slot) ||
      view.generation !== view.owner.generation
    )
      return fail(410, 'This paused range has ended. Return to live or choose a point again.')
    return view
  }
  const view = verify(),
    variant = /^stream(\d+)\.m3u8$/.exec(name),
    hls = name.endsWith('.m3u8')
  if (variant && view.playlists[Number(variant[1])] == null) fail(404, 'Unknown live resource.')
  if (!hls && !view.names.has(name)) fail(404, 'This resource is not part of the paused range.')
  const current = () => {
    if (verify() !== view)
      fail(410, 'This paused range has ended. Return to live or choose a point again.')
  }
  let capped: CappedPlaylist | null = null
  if (cap != null) {
    // Same cap rule as ordinary output, against the owner's frozen top-level
    // playlist: a provider media root without a master stays refused (422).
    capped = capPlaylist((await view.owner.master(view)).toString(), cap, {
      top: true,
      subject: 'channel',
    })
    current()
    const rung = /^seg(\d+)-/.exec(name)
    if (name !== 'master.m3u8' && !capped.allowed.has(rung ? `stream${rung[1]}.m3u8` : name))
      fail(403, 'This live version is above the selected quality cap. Reload the channel.')
  }
  const data =
    name === 'master.m3u8'
      ? capped
        ? Buffer.from(capped.text)
        : await view.owner.master(view)
      : variant
        ? Buffer.from(view.playlists[Number(variant[1])])
        : await view.owner.segment(view.generation, name, current, request.method === 'HEAD')
  try {
    current()
  } catch (error) {
    if (data instanceof ReadableStream) await data.cancel().catch(() => {})
    throw error
  }
  liveManager(store).use(session.id, session.identity)
  const result = hls
    ? rewriteHls(data!.toString(), 'http://lantern-live.invalid/', (target) => {
        const url = new URL(target),
          part = url.pathname.slice(1)
        if (
          url.origin !== 'http://lantern-live.invalid' ||
          url.search ||
          !/^(?:stream\d+\.m3u8|seg\d+-\d+\.ts)$/.test(part)
        )
          fail(502, 'The live encoder produced an invalid resource.')
        return withQualityCap(
          `${liveDto(session).streamUrl}&view=${view.id}&native=${encodeURIComponent(part)}`,
          cap,
        )
      })
    : data
  if (request.method === 'HEAD' && result instanceof ReadableStream)
    await result.cancel().catch(() => {})
  // A streamed retained segment stays charged to the slot until it ends.
  const body =
    request.method !== 'HEAD' && result instanceof ReadableStream
      ? fencedBody(store, session, result)
      : result
  return new Response(request.method === 'HEAD' ? null : (body as BodyInit | null), {
    headers: {
      'Content-Type': hls ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
/**
 * At least one current explicit lease of this slot whose device's effective
 * profile may use pause/rewind and whose own live checks still pass.
 */
function eligibleViewer(store: Store, slot: LiveSession['slot']) {
  const manager = liveManager(store)
  for (const token of slot.viewers) {
    const s = manager.sessions.get(token)
    if (!s || s.implicit || s.slot !== slot || Date.now() - s.last > 45000) continue
    try {
      s.check()
      if (!viewerGate(store, s.identity.profile, s.identity.device)) return true
    } catch {}
  }
  return false
}
/**
 * Start (at most once per slot) the provider-HLS pause buffer from the root
 * manifest this viewer has just read. Admission failures are recorded on the
 * archive and never affect ordinary live (docs/provider-hls-timeshift.md).
 */
function startProviderArchive(
  store: Store,
  session: LiveSession,
  device: string,
  channel: string,
  sourceKey: string,
  address: string,
  url: string,
  manifest: string,
) {
  if (session.implicit || viewerGate(store, session.identity.profile, device)) return
  const slot = session.slot,
    source = sourceValidator(store, channel, sourceKey)
  // Source binding plus the dynamic set of currently eligible explicit viewers;
  // the creator leaving does not matter while an eligible peer remains.
  const check = () => {
    source()
    if (!eligibleViewer(store, slot)) throw new ArchiveIdle()
  }
  try {
    liveManager(store).providerArchive(
      session,
      (cache) =>
        new ProviderTimeshift({
          store,
          cache,
          retainSeconds: timeshiftSeconds(store),
          window: () => timeshiftSeconds(store),
          validators: () => liveTunerLimit(store),
          root: { address, url, text: manifest },
          check,
          // Transient identity keys bypass all sharing/caching. sourceFetch
          // enforces the existing origin policy and rechecks every redirect hop.
          readKey: (target, signal) => sourceFetch(store, target, undefined, signal, check),
          // Joins only overlapping identical reads (same channel, source, raw
          // URL, kind, no range); otherwise reads directly. Every hop runs check.
          read: (target, kind, signal) =>
            providerRead(
              store,
              { channel, source: sourceKey, url: target, range: null, kind, check, signal },
              () => sourceFetch(store, target, undefined, signal, check),
            ),
        }),
    )
  } catch {
    // The live cache could not be opened: ordinary live is unaffected.
  }
}
export function recordingSourceKey(store: Store, channel: string) {
  return channelSourceKey(store, channel)
}
export function recordingConfigurationKey(store: Store, channel: string) {
  const address = runtime(store).streams.get(channel)
  // DVR rules/schedules bind to this key, so a video mode change requires review.
  // Provider tuner-group identity is bound the same way; budgets and names are not.
  // A programme selection (and its stale state) is bound the same way.
  return digest(
    `${sourceSignature(store)}:${channel}:${address ? httpUrl(address).origin : ''}${liveModeFingerprint(store)}${tunerGroupFingerprint(store, address)}${programmeFingerprint(store, channel, address)}`,
  )
}
/**
 * Current tuner group of a capture bound to `bound`, from runtime state only:
 * never refreshes or contacts a provider. Null when the current source is not
 * loaded, the channel is absent, or the capture's binding is stale, because
 * its group cannot then be trusted.
 */
export function recordingTunerAssignment(
  store: Store,
  channel: string,
  bound: string,
): { group: string | null } | null {
  const state = runtimes.get(store)
  if (!state || state.loadedKey !== sourceSignature(store) || !state.streams.has(channel))
    return null
  try {
    if (recordingConfigurationKey(store, channel) !== bound) return null
  } catch {
    return null
  }
  return { group: channelTunerGroup(store, channel) }
}
export async function recordingChannel(store: Store, profile: Profile, channel: string) {
  await refreshTv(store)
  // Schedules and rules bind the current group identity; none is trusted while invalid.
  livePolicy(store)
  const row = channelRow(store, profile, channel)
  // Schedules and rules are never created against a stale programme selection.
  if (!row.sample) channelProgramme(store, channel)
  return row
}
/**
 * Runtime facts for programme search/review (docs/programme-search.md): read
 * from already-loaded state only. Never refreshes, probes or opens a provider.
 * `problem` is set while tuner-group or programme-selection settings are
 * invalid; `channel(id)` is true only for a loaded current source whose
 * programme selection (if any) is current.
 */
export function programmeSearchRuntime(store: Store) {
  const state = runtime(store),
    loaded = !!store.options.iptvPlaylist && state.loadedKey === sourceSignature(store)
  let problem: string | null = null
  try {
    livePolicy(store)
  } catch (error) {
    problem = error instanceof HttpError ? error.message : 'Live TV settings are invalid.'
  }
  return {
    loaded,
    problem,
    warning: state.warning,
    channel(id: string) {
      if (!loaded || problem || !state.streams.has(id)) return false
      try {
        channelProgramme(store, id)
        return true
      } catch {
        return false
      }
    },
  }
}
/**
 * Provider-free runtime facts for the tuner policy (docs/dvr-tuner-policy.md):
 * the ACTUAL live identity (channelSourceKey and server group) a capture bound
 * to `row.source_key` (its recordingConfigurationKey) would claim. The two keys
 * differ; a stale binding, unloaded source, absent channel, stale programme
 * selection or a channel the owner may not watch yields null. Never refreshes.
 */
export function tunerRuntime(store: Store): TunerRuntime {
  return {
    capture(row, owner, due) {
      const state = runtimes.get(store)
      const channel = String(row.channel_id)
      if (!state || state.loadedKey !== sourceSignature(store) || !state.streams.has(channel))
        return null
      if (recordingConfigurationKey(store, channel) !== row.source_key) return null
      // Presence, age access and the programme selection; due captures also
      // need the current programme to be watchable, exactly as capture start.
      const found = channelRow(store, owner, channel, due)
      if (found.sample) return null
      channelProgramme(store, channel)
      return {
        sourceKey: channelSourceKey(store, channel),
        group: channelTunerGroup(store, channel),
      }
    },
  }
}
/**
 * Runtime facts and the existing hardened provider HTTP path for provider
 * catch-up (docs/provider-catchup.md). Reads already-loaded state only and
 * never refreshes, probes or opens a provider by itself. `fetch` is
 * sourceFetch (allowed origins, manual redirects with `check` before every
 * hop, runtime Basic authentication). `channel` checks presence and the
 * profile's channel classification only: never current-live permission.
 */
export function catchupRuntime(store: Store) {
  const state = runtime(store)
  const loaded = () =>
    !!store.options.iptvPlaylist &&
    state.loadedKey === sourceSignature(store) &&
    (!store.options.nativeTVGuide ||
      (state.catchupRevision === catchupCatalogRevision(store) &&
        state.catchupLiveRevision === liveCatalogRevision(store)))
  return {
    loaded,
    policy: () => livePolicy(store),
    address: (channel: string) => (loaded() ? state.streams.get(channel) : undefined),
    hint: (channel: string) => (loaded() ? state.catchup?.get(channel) : undefined),
    sourceKey: (channel: string) => channelSourceKey(store, channel),
    group: (channel: string) => channelTunerGroup(store, channel),
    selected: (channel: string) => programmeSelectionEntry(store, channel) != null,
    allowed(url: string) {
      try {
        return allowedOrigins(store).has(httpUrl(url).origin)
      } catch {
        return false
      }
    },
    channel: (profile: Profile, id: string) => channelRow(store, profile, id),
    fetch: (url: string, request: Request | undefined, signal: AbortSignal, check: () => void) =>
      sourceFetch(store, url, request, signal, check),
    admit: (identity: Parameters<typeof admitLiveTuner>[2]) =>
      admitLiveTuner(store, liveManager(store), identity, tunerRuntime(store)),
    fence: (session: LiveSession, body: ReadableStream<Uint8Array> | null) =>
      fencedBody(store, session, body),
  }
}
/** A streamed provider/local body charged to the lease's slot until it settles. */
function fencedBody(store: Store, session: LiveSession, body: ReadableStream<Uint8Array> | null) {
  try {
    return liveManager(store).fenceBody(session.slot, body)
  } catch (error) {
    void body?.cancel().catch(() => {})
    throw error
  }
}
/**
 * `lease` is the DVR worker's DB lease of a due capture: only it may ask the
 * `preempt` tuner policy to stop live-only channels. Without it the capture is
 * still a protected recording subscriber but never displaces anyone.
 */
export async function openRecordingSource(
  store: Store,
  channel: string,
  profileId: string,
  recordingId: string,
  expected: string,
  checkOwner: () => Profile,
  signal: AbortSignal,
  beforeAcquire?: () => void,
  lease?: { endsAt: number; verify: () => void },
) {
  requireNodeTVTuners(store)
  await refreshTv(store)
  // An invalid tuner-group setting blocks the capture before any provider open.
  livePolicy(store)
  const manager = liveManager(store)
  const sourceKey = recordingSourceKey(store, channel)
  const identity = {
    channel,
    profile: profileId,
    device: `recording:${recordingId}`,
    source: sourceKey,
    group: channelTunerGroup(store, channel),
  }
  const check = () => {
    livePolicy(store)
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
  // Capture policy must see guide corrections that completed during refresh
  // or previous-transport cleanup. This synchronous gate precedes admission;
  // it is deliberately separate from checks used throughout a started capture.
  beforeAcquire?.()
  const purpose = capturePurpose(recordingId, lease?.endsAt ?? 0)
  let session: LiveSession
  if (lease && tunerPolicyMode(store) === 'preempt') {
    // Serialized recording-first admission: lease, owner, source, guide and
    // native identity are rechecked before every decision, release and wait.
    session = await manager.admitCapture(identity, check, purpose, {
      verify: () => {
        lease.verify()
        check()
        beforeAcquire?.()
      },
      preempt: () => tunerPolicyMode(store) === 'preempt',
      signal,
    })
    try {
      // After any cleanup wait, and immediately before the provider open.
      lease.verify()
      beforeAcquire?.()
    } catch (error) {
      manager.release(session.id)
      throw error
    }
  } else session = manager.claim(identity, check, false, { capture: purpose })
  // This capture's own subscriber check for shared provider reads: owner,
  // permission, source binding, its live slot lease and its stop signal.
  const owned = () => {
    check()
    if (signal.aborted) fail(499, 'Recording stopped.')
    if (manager.sessions.get(session.id) !== session)
      fail(409, 'The recording source changed or no viewer remains.')
  }
  const fetchSource = async (sourceSignal: AbortSignal, share = false) => {
    check()
    const address = runtime(store).streams.get(channel)!
    const direct = () => sourceFetch(store, address, undefined, sourceSignal, check)
    const result = share
      ? await providerRead(
          store,
          {
            channel,
            source: sourceKey,
            url: address,
            range: null,
            kind: 'root',
            check: owned,
            signal: sourceSignal,
          },
          direct,
        )
      : await direct()
    // Report the current owner/lease decision before sweeping a revoked viewer
    // out of the shared slot, so permission loss remains a blocked recording.
    try {
      check()
    } catch (error) {
      await result.response.body?.cancel().catch(() => {})
      throw error
    }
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
      const result = await fetchSource(
        AbortSignal.any([signal, session.slot.controller.signal]),
        true,
      )
      if (!result.response.ok) {
        await result.response.body?.cancel()
        fail(502, 'The recording source is unavailable.')
      }
      if (/(?:mp2t|mpegts)/i.test(result.response.headers.get('Content-Type') || '')) {
        native = true
        try {
          manager.transport(session, async () => result.response, programmeOption(store, channel))
        } catch (error) {
          // An invalid video mode must not leave the provider response open.
          await result.response.body?.cancel()
          throw error
        }
      } else {
        if (channelProgramme(store, channel) != null) {
          await result.response.body?.cancel()
          fail(409, programmeProviderMessage)
        }
        root = result.url
        initial = await boundedBuffer(result.response, 4_000_000)
      }
    }
    const output = native
      ? manager.transport(
          session,
          async (s) => (await fetchSource(s)).response,
          programmeOption(store, channel),
        )
      : null
    const opened = {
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
          const header = range ? `bytes=${range.offset}-${range.offset + range.length - 1}` : null
          const fetchResource = async (share: boolean) => {
            const request = new Request('http://lantern-recording.invalid/', {
              headers: header ? { Range: header } : undefined,
            })
            const readSignal = AbortSignal.any([signal, session.slot.controller.signal])
            const direct = () => sourceFetch(store, uri, request, readSignal, check)
            const result = share
              ? await providerRead(
                  store,
                  {
                    channel,
                    source: sourceKey,
                    url: uri,
                    range: header,
                    kind: 'resource',
                    check: owned,
                    signal: readSignal,
                  },
                  direct,
                )
              : await direct()
            if (!result.response.ok || (range && result.response.status !== 206)) {
              await result.response.body?.cancel()
              fail(502, 'A recording resource is unavailable or does not support its byte range.')
            }
            const bytes = await boundedBuffer(result.response, 24 * 1048576)
            if (range && bytes.length !== range.length)
              fail(502, 'A recording resource returned an incomplete byte range.')
            return bytes
          }
          try {
            data = await fetchResource(true)
          } catch (error) {
            // A shared playlist of unknown length is bounded by the live 4 MB
            // playlist limit; this capture's own 24 MiB bound reads it directly.
            if (!(error instanceof ProviderPoolOverflow)) throw error
            data = await fetchResource(false)
          }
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
    // Each owned read keeps the capture's slot charged until it settles.
    return {
      ...opened,
      read: (uri: string, range?: { length: number; offset: number } | null) =>
        manager.fenceRead(session.slot, () => opened.read(uri, range)),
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
  cap: number | null = null,
) {
  if (!/^(?:master\.m3u8|stream\d+\.m3u8|seg\d+-\d+\.ts)$/.test(name))
    fail(404, 'Unknown live resource.')
  const transport = liveManager(store).transport(
    session,
    fetchSource,
    programmeOption(store, session.identity.channel),
  )
  let data = await transport.resource(name)
  const hls = name.endsWith('.m3u8')
  if (cap != null) {
    // Lantern's own encoder ladder declares RESOLUTION for every video rung.
    // Child playlists and segments are checked against the capped master so a
    // capped player cannot be handed a larger rung by a guessed name.
    const master = capPlaylist(
      (name === 'master.m3u8' ? data : await transport.resource('master.m3u8')).toString(),
      cap,
      { top: true, subject: 'channel' },
    )
    if (name === 'master.m3u8') data = Buffer.from(master.text)
    else {
      const variant = /^seg(\d+)-/.exec(name)
      if (!master.allowed.has(variant ? `stream${variant[1]}.m3u8` : name))
        fail(403, 'This live version is above the selected quality cap. Reload the channel.')
    }
  }
  liveManager(store).use(session.id, session.identity)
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
        return withQualityCap(
          `${liveDto(session).streamUrl}&native=${encodeURIComponent(part)}`,
          cap,
        )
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
    cap = requestedQualityCap(incoming),
    state = runtime(store)
  const sourceKey = channelSourceKey(store, id)
  const assertSource = () => {
    livePolicy(store)
    if (state.loadedKey !== sourceSignature(store) || sourceKey !== channelSourceKey(store, id))
      fail(409, 'The channel source changed. Reload the channel.')
  }
  if (row.sample)
    return streamFile(
      store,
      profile,
      id === 'demo-family' ? 'demo-big-buck-bunny' : 'demo-sintel',
      request,
    )
  requireNodeTVTuners(store)
  // Invalid tuner groups refuse explicit, implicit and resource requests alike.
  livePolicy(store)
  let address = state.streams.get(id)
  if (token) {
    const parsed = unseal(state, token)
    if (
      parsed.profile !== profile.id ||
      parsed.channel !== id ||
      parsed.expires < Date.now() ||
      parsed.sourceKey !== channelSourceKey(store, id)
    )
      fail(403, 'This stream address is invalid or expired. Reload the channel.')
    address = parsed.url
  }
  if (!address) fail(503, 'Refresh the IPTV source before playing this channel.')
  if (state.loadedKey !== sourceSignature(store))
    fail(503, 'Refresh the current IPTV source before playback.')
  const views = incoming.searchParams.getAll('view')
  if (
    views.length &&
    (views.length !== 1 || !incoming.searchParams.get('session') || token || !views[0])
  )
    fail(403, 'A paused range requires its own live session.')
  const manager = liveManager(store),
    identity = sessionIdentity(store, profile, id, device),
    // Bound before the retry wait so a source or group change during it is refused.
    check = sessionCheck(store, profile, id, device)
  if (!incoming.searchParams.get('session')) await manager.retry(identity)
  const sessionId = incoming.searchParams.get('session'),
    native = incoming.searchParams.get('native')
  // Implicit (legacy/HEAD/query) admission obeys the same tuner policy gate.
  const session = sessionId
    ? manager.use(sessionId, identity)
    : manager.claim(identity, check, true, {
        admit: () => admitLiveTuner(store, manager, identity, tunerRuntime(store)),
      })
  const settleLive = async (result: ProviderResult) => {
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
  const fetchLiveResult = async (signal: AbortSignal, forwarded?: Request) => {
    assertSource()
    return settleLive(
      await sourceFetch(store, state.streams.get(id)!, forwarded, signal, assertSource),
    )
  }
  const fetchLive = async (signal: AbortSignal) => (await fetchLiveResult(signal)).response
  if (views.length)
    return timeshiftResource(
      store,
      session,
      views[0],
      native || 'master.m3u8',
      request,
      device,
      cap,
    )
  if (native && (!sessionId || token)) fail(403, 'A native resource requires its own live session.')
  // A provider slot has no Lantern pipeline: a guessed native name outside its
  // own view never starts raw FFmpeg on an HLS root.
  if (native && !session.slot.transport && (session.slot.provider || session.slot.archive))
    fail(404, 'Unknown live resource.')
  if (native || session.slot.transport || (!token && /\.ts(?:\?|$)/i.test(address!)))
    return nativeTvResource(store, session, native || 'master.m3u8', request, fetchLive, cap)
  // Provider reads are owned by the slot (docs/dvr-tuner-policy.md): a released
  // slot stays charged until they settle, and its abort cancels them.
  let settled!: () => void
  void manager.fenceRead(session.slot, () => new Promise<void>((done) => (settled = done)))
  try {
    if (token) assertSource()
    const range = request.headers.get('Range')
    // HEAD and malformed ranges keep the direct path (including its 416 refusal).
    const share = request.method === 'GET' && (!range || /^bytes=\d*-\d*$/.test(range))
    const tokenCheck = () => {
      assertSource()
      channelRow(store, viewer(), id, true)
    }
    // Each viewer's own subscriber check: profile, permission, source and lease.
    const viewerCheck = () => {
      tokenCheck()
      if (manager.sessions.get(session.id) !== session || !session.slot.viewers.has(session.id))
        fail(499, 'Live playback was cancelled.')
    }
    const root = state.streams.get(id)!
    // Resource reads also end with the slot, so its teardown is real.
    const owned = token
      ? new Request(request.url, {
          headers: request.headers,
          signal: AbortSignal.any([request.signal, session.slot.controller.signal]),
        })
      : request
    const { response, url } = token
      ? share
        ? await providerRead(
            store,
            {
              channel: id,
              source: sourceKey,
              url: address!,
              range,
              kind: 'resource',
              check: viewerCheck,
              // The signal a direct resource fetch would use, ended with the slot.
              signal: AbortSignal.any([owned.signal, executionSignal(store, 20000)]),
            },
            () => sourceFetch(store, address!, owned, undefined, tokenCheck),
          )
        : await sourceFetch(store, address!, owned, undefined, tokenCheck)
      : share
        ? await settleLive(
            await providerRead(
              store,
              {
                channel: id,
                source: sourceKey,
                url: root,
                range,
                kind: 'root',
                check: viewerCheck,
                // A handed-off root response stays governed by the slot, as before.
                signal: session.slot.controller.signal,
                cancel: request.signal,
              },
              () => {
                assertSource()
                return sourceFetch(
                  store,
                  root,
                  request,
                  session.slot.controller.signal,
                  assertSource,
                )
              },
            ),
          )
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
    // A selected channel plays only through the selected-programme pipeline.
    if (!token && (hls || !/(?:mp2t|mpegts)/i.test(type)) && channelProgramme(store, id) != null) {
      await response.body?.cancel()
      fail(409, programmeProviderMessage)
    }
    if (!token && !hls && /(?:mp2t|mpegts)/i.test(type)) {
      try {
        liveVideoMode(store)
      } catch (error) {
        await response.body?.cancel()
        throw error
      }
      return await nativeTvResource(
        store,
        session,
        'master.m3u8',
        request,
        async () => response,
        cap,
      )
    }
    if (cap != null && !token && !hls) {
      await response.body?.cancel()
      fail(
        422,
        `This channel offers a single version without a declared resolution, so Lantern cannot keep it within ${cap}p. Choose Auto or watch at source quality.`,
      )
    }
    const headers = new Headers({
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Type': hls ? 'application/vnd.apple.mpegurl' : type,
    })
    // This slot is served by the provider's own stream: no native pause buffer exists.
    if (!token) session.slot.provider = true
    if (hls) {
      const manifest = await boundedText(response, 4_000_000)
      if (!manifest.trimStart().startsWith('#EXTM3U'))
        fail(502, 'The channel returned an invalid HLS playlist.')
      // Filter before rewriting so removed variants never receive a resource token.
      const capped =
        cap == null
          ? manifest
          : capPlaylist(manifest, cap, { top: !token, subject: 'channel' }).text
      const rewritten = rewriteHls(capped, url, (target) => {
        if (!allowedOrigins(store).has(httpUrl(target).origin))
          fail(403, 'The playlist references a stream host that is not allowed.')
        return withQualityCap(
          `/api/tv/stream/${encodeURIComponent(id)}?profile=${encodeURIComponent(profile.id)}&session=${session.id}&resource=${resourceToken(store, state, target, id, profile.id)}`,
          cap,
        )
      })
      assertSource()
      channelRow(store, viewer(), id, true)
      if (!token) session.slot.providerHls = true
      // Only a successful ordinary GET of the channel root by an explicit lease
      // may start the slot's provider buffer, after every check above.
      if (!token && request.method === 'GET' && response.status === 200 && sessionId)
        startProviderArchive(store, session, device, id, sourceKey, root, url, manifest)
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
    return new Response(fencedBody(store, session, response.body), {
      status: response.status,
      headers,
    })
  } catch (error) {
    assertSource()
    channelRow(store, viewer(), id, true)
    if (error instanceof HttpError) throw error
    return fail(502, 'The channel could not be opened. Check the source or try again.')
  } finally {
    settled()
  }
}
