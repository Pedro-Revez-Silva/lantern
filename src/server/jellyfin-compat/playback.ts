import { saveVersionProgress, startVersionPlayback } from '../media-versions.ts'
import { playbackResource, stopPlayback } from '../playback.ts'
import { partsPlaybackResource, stopPartsPlayback } from '../episode-parts-playback.ts'
import { subtitleFile } from '../library.ts'
import { PARTS_CONTRACT } from '../../lib/episode-parts.ts'
import { HttpError, fail, type Row, type Store } from '../store.ts'
import type { MediaVersion } from '../../lib/media-versions.ts'
import type { PlaybackSession, Profile } from '../../lib/types.ts'
import { contextForDevice, type CompatContext } from './auth.ts'
import { normalizeGuid } from './config.ts'
import { TICKS } from './items.ts'
import {
  autoOnly,
  chooseSource,
  fileContainer,
  itemVersionsFor,
  mediaStream,
  type ItemVersions,
  type PlayableRef,
  type VersionSource,
} from './versions.ts'

type SubtitleRoute = { kind: 'session'; resource: string } | { kind: 'sidecar'; id: string }
export type CompatPlay = {
  id: string
  device: string
  profileId: string
  itemId: string
  compatItemId: string
  titleId: string
  nativeItemId: string
  fileId: string
  segmentId: string | null
  partsId: string | null
  progressGrant: string | null
  joined: boolean
  wholeFile: boolean
  mediaSourceId: string
  sourceIds: string[]
  mode: PlaybackSession['mode']
  duration: number
  subtitles: Map<number, SubtitleRoute>
  started: boolean
  lastPosition: number | null
}

type Direct = { container: string; video: string; audio: string | null }
type DeviceProfile = {
  DirectPlayProfiles?: {
    Container?: string
    VideoCodec?: string
    AudioCodec?: string
    Type?: string
  }[]
  TranscodingProfiles?: {
    Container?: string
    VideoCodec?: string
    AudioCodec?: string
    Type?: string
    Protocol?: string
  }[]
}
export type PlaybackRequest = {
  mediaSourceId?: string | null
  audioStreamIndex?: number | null
  subtitleStreamIndex?: number | null
  maxStreamingBitrate?: number | null
  startTimeTicks?: number | null
  enableDirectPlay?: boolean
  enableTranscoding?: boolean
  deviceProfile?: DeviceProfile | null
}

const PROFILE_FIELDS = ['Container', 'VideoCodec', 'AudioCodec', 'Type', 'Protocol'] as const

function profileEntries(value: unknown, name: string) {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.length > 200)
    return fail(400, `DeviceProfile.${name} must be a list.`)
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      return fail(400, `DeviceProfile.${name} entries must be objects.`)
    const parsed: Record<string, string> = {}
    for (const field of PROFILE_FIELDS) {
      const raw = (entry as Record<string, unknown>)[field]
      if (raw === undefined || raw === null) continue
      if (typeof raw !== 'string' || raw.length > 500)
        return fail(400, `DeviceProfile.${name}.${field} must be text.`)
      parsed[field] = raw
    }
    return parsed
  })
}

export function parseDeviceProfile(value: unknown): DeviceProfile | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object' || Array.isArray(value))
    return fail(400, 'DeviceProfile must be an object.')
  const profile = value as Record<string, unknown>
  return {
    DirectPlayProfiles: profileEntries(profile.DirectPlayProfiles, 'DirectPlayProfiles'),
    TranscodingProfiles: profileEntries(profile.TranscodingProfiles, 'TranscodingProfiles'),
  }
}

const registries = new WeakMap<Store, Map<string, CompatPlay>>()
const COMPLETED_FRACTION = 0.9
const RANGE_END_SLACK = 3

export function plays(store: Store) {
  const existing = registries.get(store)
  if (existing) return existing
  const created = new Map<string, CompatPlay>()
  registries.set(store, created)
  return created
}

const list = (value: string | undefined) =>
  (value ?? '')
    .toLowerCase()
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

const codecName = (codec: string) =>
  codec === 'h264' ? ['h264', 'avc'] : codec === 'hevc' ? ['hevc', 'h265'] : [codec]

const containerNames = (container: string) =>
  container === 'mp4'
    ? ['mp4', 'm4v']
    : container === 'mkv'
      ? ['mkv', 'matroska']
      : container === 'ts'
        ? ['ts', 'mpegts']
        : [container]

function directAllowed(profile: DeviceProfile | null | undefined, source: Direct) {
  if (!profile?.DirectPlayProfiles) return true
  return profile.DirectPlayProfiles.some((candidate) => {
    if (candidate.Type && candidate.Type.toLowerCase() !== 'video') return false
    const containers = list(candidate.Container)
    const videos = list(candidate.VideoCodec)
    const audios = list(candidate.AudioCodec)
    return (
      (!containers.length ||
        containerNames(source.container).some((c) => containers.includes(c))) &&
      (!videos.length || codecName(source.video).some((c) => videos.includes(c))) &&
      (!source.audio || !audios.length || codecName(source.audio).some((c) => audios.includes(c)))
    )
  })
}

function hlsAllowed(profile: DeviceProfile | null | undefined) {
  if (!profile?.TranscodingProfiles) return true
  return profile.TranscodingProfiles.some((candidate) => {
    if (candidate.Type && candidate.Type.toLowerCase() !== 'video') return false
    if ((candidate.Protocol ?? '').toLowerCase() !== 'hls') return false
    const containers = list(candidate.Container)
    const videos = list(candidate.VideoCodec)
    const audios = list(candidate.AudioCodec)
    return (
      (!containers.length || containers.includes('ts')) &&
      (!videos.length || videos.includes('h264')) &&
      (!audios.length || audios.includes('aac'))
    )
  })
}

function bitrateCap(bitrate: number | null | undefined) {
  if (!bitrate || !Number.isFinite(bitrate) || bitrate <= 0) return undefined
  if (bitrate < 1_500_000) return 480
  if (bitrate < 4_000_000) return 720
  if (bitrate < 10_000_000) return 1080
  return undefined
}

type StreamLayout = {
  video: number
  audio: Map<number, number>
  subtitles: Map<number, number>
}

function streamLayout(dto: PlaybackSession): StreamLayout {
  const audio = dto.audio.map((a) => a.index)
  const subtitles = dto.subtitles.map((s) => s.index)
  const native = new Set([...audio, ...subtitles])
  if (native.size === audio.length + subtitles.length) {
    let video = 0
    while (native.has(video)) video++
    return {
      video,
      audio: new Map(audio.map((i) => [i, i])),
      subtitles: new Map(subtitles.map((i) => [i, i])),
    }
  }
  return {
    video: 0,
    audio: new Map(audio.map((i, n) => [1 + n, i])),
    subtitles: new Map(subtitles.map((i, n) => [1 + audio.length + n, i])),
  }
}

const compatIndex = (map: Map<number, number>, native: number | null) => {
  for (const [compat, value] of map) if (value === native) return compat
  return undefined
}

function nativeAudio(layout: StreamLayout, requested: number | null | undefined) {
  if (requested == null) return null
  return layout.audio.get(requested) ?? fail(400, 'Choose an audio stream in this media source.')
}

function nativeBurnIn(
  layout: StreamLayout,
  dto: PlaybackSession,
  requested: number | null | undefined,
) {
  if (requested == null || requested < 0) return null
  const native = layout.subtitles.get(requested)
  const track = native == null ? undefined : dto.subtitles.find((s) => s.index === native)
  if (!track || track.supported) return null
  if (!track.burnIn?.available) fail(400, 'This subtitle stream cannot be shown by this server.')
  return track.index
}

function keepAlive(store: Store, profile: Profile, play: CompatPlay) {
  return nativeResource(
    store,
    profile,
    play,
    play.mode === 'adaptive' ? 'master.m3u8' : 'original',
    new Request('http://lantern.invalid/keepalive', { method: 'HEAD' }),
  )
}

function nativeResource(
  store: Store,
  profile: Profile,
  play: CompatPlay,
  resource: string,
  request: Request,
) {
  return play.joined
    ? partsPlaybackResource(store, profile, play.device, play.id, resource, request)
    : playbackResource(store, profile, play.device, play.id, resource, request)
}

export function retirePlay(store: Store, profile: Profile, play: CompatPlay) {
  plays(store).delete(play.id)
  safeStop(store, profile, play.device, play.id, play.joined)
}

export function stopDevicePlays(store: Store, profile: Profile, device: string) {
  for (const play of [...plays(store).values()])
    if (play.device === device) retirePlay(store, profile, play)
}

function mediaStreams(
  dto: PlaybackSession,
  version: MediaVersion,
  compatItemId: string,
  mediaSourceId: string,
  routes: Map<number, SubtitleRoute>,
) {
  const layout = streamLayout(dto)
  const subtitleUrl = (index: number) =>
    `/Videos/${compatItemId}/${mediaSourceId}/Subtitles/${index}/0/Stream.vtt?PlaySessionId=${dto.id}`
  const streams: Row[] = [
    mediaStream({
      Type: 'Video',
      Index: layout.video,
      Codec: dto.sourceCodec,
      Width: dto.width,
      Height: dto.height,
      AverageFrameRate: dto.frameRate,
      RealFrameRate: dto.frameRate,
      IsAVC: dto.sourceCodec === 'h264',
      IsDefault: true,
      IsExternal: false,
      IsInterlaced: false,
      VideoRange: dto.hdr ? 'HDR' : 'SDR',
      VideoRangeType: dto.hdr ? 'HDR10' : 'SDR',
      DisplayTitle: `${dto.height}p ${dto.sourceCodec.toUpperCase()}`,
    }),
    ...dto.audio.map((audio) =>
      mediaStream({
        Type: 'Audio',
        Index: compatIndex(layout.audio, audio.index),
        Codec: audio.codec,
        Language: audio.language || undefined,
        Title: audio.label,
        DisplayTitle: audio.label,
        IsDefault: audio.index === dto.selectedAudio,
      }),
    ),
  ]
  for (const subtitle of dto.subtitles) {
    const index = compatIndex(layout.subtitles, subtitle.index)!
    routes.set(index, { kind: 'session', resource: `subtitle/${subtitle.index}.vtt` })
    streams.push(
      mediaStream({
        Type: 'Subtitle',
        Index: index,
        Codec: subtitle.codec,
        Language: subtitle.language || undefined,
        Title: subtitle.label,
        DisplayTitle: subtitle.label,
        IsDefault: false,
        IsForced: false,
        IsExternal: false,
        IsTextSubtitleStream: subtitle.supported,
        SupportsExternalStream: subtitle.supported,
        DeliveryMethod: subtitle.supported
          ? 'External'
          : subtitle.burnIn?.available
            ? 'Encode'
            : 'Drop',
        DeliveryUrl: subtitle.supported ? subtitleUrl(index) : undefined,
      }),
    )
  }
  let next = Math.max(layout.video, ...layout.audio.keys(), ...layout.subtitles.keys()) + 1
  const external = (route: SubtitleRoute, sidecar: { language: string; label: string }) => {
    const index = next++
    routes.set(index, route)
    streams.push(
      mediaStream({
        Type: 'Subtitle',
        Index: index,
        Codec: 'webvtt',
        Language: sidecar.language || undefined,
        Title: sidecar.label,
        DisplayTitle: sidecar.label,
        IsDefault: false,
        IsForced: false,
        IsExternal: true,
        IsTextSubtitleStream: true,
        SupportsExternalStream: true,
        DeliveryMethod: 'External',
        DeliveryUrl: subtitleUrl(index),
      }),
    )
  }
  for (const sidecar of version.subtitles) external({ kind: 'sidecar', id: sidecar.id }, sidecar)
  for (const sidecar of dto.sidecars ?? [])
    external({ kind: 'session', resource: sessionResource(dto.id, sidecar.url) }, sidecar)
  return { streams, layout }
}

function sessionResource(sessionId: string, url: string) {
  const prefix = `/api/playback/${sessionId}/`
  const path = new URL(url, 'http://lantern.invalid').pathname
  if (!path.startsWith(prefix))
    return fail(502, 'This caption is not part of the playback session.')
  return path.slice(prefix.length)
}

const noCompatibleStream = () => ({
  MediaSources: [],
  PlaySessionId: null,
  ErrorCode: 'NoCompatibleStream',
})

export async function playbackInfo(
  context: CompatContext,
  ref: PlayableRef,
  input: PlaybackRequest,
  requestedItemId?: string,
) {
  const { store, profile, device } = context
  const item = itemVersionsFor(context, ref, requestedItemId)
  const source = chooseSource(item, input.mediaSourceId)
  const { version } = source
  const joined = !!version.partsId
  const cap = bitrateCap(input.maxStreamingBitrate) ?? null
  const hls = input.enableTranscoding !== false && hlsAllowed(input.deviceProfile)
  const open = (
    mode: 'auto' | 'direct',
    choice: { audioTrack?: number; burnInSubtitleTrack?: number | null } = {},
  ) =>
    startVersionPlayback(store, profile, device, item.titleId, {
      episodeId: item.episodeId,
      fileId: version.fileId,
      mode,
      segmentId: version.segmentId ?? null,
      partsId: version.partsId ?? null,
      partsContract: joined ? PARTS_CONTRACT : null,
      ...(mode === 'auto' ? { cap } : {}),
      ...choice,
    })
  let opened: string | null = null
  const close = (id: string) => {
    opened = null
    safeStop(store, profile, device, id, joined)
  }
  try {
    if (autoOnly(version)) {
      if (!hls) return noCompatibleStream()
      let dto = await open('auto')
      opened = dto.id
      const layout = streamLayout(dto)
      const audio = nativeAudio(layout, input.audioStreamIndex)
      const burnIn = nativeBurnIn(layout, dto, input.subtitleStreamIndex)
      if ((audio != null && audio !== dto.selectedAudio) || burnIn != null) {
        close(dto.id)
        dto = await open('auto', { audioTrack: audio ?? undefined, burnInSubtitleTrack: burnIn })
        opened = dto.id
      }
      const response = publish(context, item, source, dto, null)
      opened = null
      return response
    }
    const container = fileContainer(
      store.one<{ mime: string }>('SELECT mime FROM files WHERE id=?', version.fileId)?.mime,
    )
    const probe = await open('direct')
    opened = probe.id
    const layout = streamLayout(probe)
    const audio = nativeAudio(layout, input.audioStreamIndex) ?? probe.selectedAudio
    const selectedAudio = probe.audio.find((a) => a.index === audio)
    const burnIn = nativeBurnIn(layout, probe, input.subtitleStreamIndex)
    const direct =
      input.enableDirectPlay !== false &&
      burnIn == null &&
      audio === probe.selectedAudio &&
      directAllowed(input.deviceProfile, {
        container,
        video: probe.sourceCodec,
        audio: selectedAudio?.codec ?? null,
      })
    let dto = probe
    if (!direct) {
      close(probe.id)
      if (!hls) return noCompatibleStream()
      dto = await open('auto', { audioTrack: selectedAudio?.index, burnInSubtitleTrack: burnIn })
      opened = dto.id
    }
    const response = publish(context, item, source, dto, container)
    opened = null
    return response
  } catch (error) {
    if (opened) safeStop(store, profile, device, opened, joined)
    throw error
  }
}

function publish(
  context: CompatContext,
  item: ItemVersions,
  source: VersionSource,
  dto: PlaybackSession,
  container: string | null,
) {
  const { store, profile, device } = context
  const { version } = source
  const routes = new Map<number, SubtitleRoute>()
  const { streams } = mediaStreams(dto, version, item.compatItemId, source.id, routes)
  const play: CompatPlay = {
    id: dto.id,
    device,
    profileId: profile.id,
    itemId: item.ref.nativeId,
    compatItemId: item.compatItemId,
    titleId: item.titleId,
    nativeItemId: item.list.itemId,
    fileId: version.fileId,
    segmentId: version.segmentId ?? null,
    partsId: version.partsId ?? null,
    progressGrant: dto.progressGrant ?? null,
    joined: !!version.partsId,
    wholeFile: !autoOnly(version),
    mediaSourceId: source.id,
    sourceIds: [...new Set([source.id, source.versionId])],
    mode: dto.mode,
    duration: dto.duration,
    subtitles: routes,
    started: false,
    lastPosition: null,
  }
  for (const earlier of devicePlays(context, item.compatItemId))
    if (earlier.mode === 'direct') retirePlay(store, profile, earlier)
  plays(store).set(play.id, play)
  return playbackInfoResponse(item, source, dto, streams, container)
}

function safeStop(
  store: Store,
  profile: Profile,
  device: string,
  sessionId: string,
  joined: boolean,
) {
  try {
    if (joined) stopPartsPlayback(store, profile, device, sessionId)
    else stopPlayback(store, profile, device, sessionId)
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
  }
}

function playbackInfoResponse(
  item: ItemVersions,
  source: VersionSource,
  dto: PlaybackSession,
  streams: Row[],
  container: string | null,
) {
  const adaptive = dto.mode === 'adaptive'
  const { compatItemId } = item
  return {
    MediaSources: [
      {
        Protocol: 'File',
        Id: source.id,
        Type: 'Default',
        Container: adaptive ? 'ts' : container,
        Size: adaptive ? undefined : (source.version.sizeBytes ?? undefined),
        Name: source.version.displayName,
        IsRemote: false,
        ETag: dto.id,
        RunTimeTicks: Math.round(dto.duration * TICKS),
        ReadAtNativeFramerate: false,
        IgnoreDts: false,
        IgnoreIndex: false,
        GenPtsInput: false,
        SupportsTranscoding: adaptive,
        SupportsDirectStream: false,
        SupportsDirectPlay: !adaptive,
        IsInfiniteStream: false,
        UseMostCompatibleTranscodingProfile: false,
        RequiresOpening: false,
        RequiresClosing: false,
        RequiresLooping: false,
        SupportsProbing: true,
        VideoType: 'VideoFile',
        MediaStreams: streams,
        MediaAttachments: [],
        Formats: [],
        RequiredHttpHeaders: {},
        DirectStreamUrl: adaptive
          ? undefined
          : `/Videos/${compatItemId}/stream?Static=true&MediaSourceId=${source.id}&PlaySessionId=${dto.id}`,
        TranscodingUrl: adaptive
          ? `/Videos/${compatItemId}/lantern/${dto.id}/master.m3u8?PlaySessionId=${dto.id}`
          : undefined,
        TranscodingSubProtocol: adaptive ? 'hls' : 'http',
        TranscodingContainer: adaptive ? 'ts' : undefined,
        DefaultAudioStreamIndex:
          dto.selectedAudio == null
            ? undefined
            : compatIndex(streamLayout(dto).audio, dto.selectedAudio),
        DefaultSubtitleStreamIndex: -1,
        HasSegments: false,
      },
    ],
    PlaySessionId: dto.id,
  }
}

export function playForRequest(
  context: CompatContext,
  playSessionId: unknown,
  compatItemId?: string,
) {
  const play =
    typeof playSessionId === 'string'
      ? plays(context.store).get(playSessionId.toLowerCase())
      : undefined
  if (!play || play.device !== context.device || play.profileId !== context.profile.id)
    return fail(404, 'This playback session is no longer available.')
  if (compatItemId && compatItemId !== play.compatItemId)
    return fail(404, 'This playback session belongs to another item.')
  return play
}

async function reportedPlay(
  context: CompatContext,
  body: { PlaySessionId?: unknown; ItemId?: unknown; MediaSourceId?: unknown },
) {
  if (typeof body.PlaySessionId === 'string' && body.PlaySessionId !== '')
    return playForRequest(context, body.PlaySessionId)
  const itemId = normalizeGuid(body.ItemId)
  const open: CompatPlay[] = []
  const candidates = itemId ? devicePlays(context, itemId) : []
  for (const play of candidates.filter((p) => namesSource(p, body.MediaSourceId)))
    if (await playAlive(context, play)) open.push(play)
    else plays(context.store).delete(play.id)
  if (open.length > 1)
    fail(409, 'Several playback sessions of this item are open. Report its PlaySessionId.')
  return open[0] ?? fail(404, 'This playback session is no longer available.')
}

function devicePlays(context: CompatContext, compatItemId: string) {
  return [...plays(context.store).values()].filter(
    (p) =>
      p.device === context.device &&
      p.profileId === context.profile.id &&
      p.compatItemId === compatItemId,
  )
}

export function playsMediaSource(play: CompatPlay, value: unknown) {
  const source = normalizeGuid(value)
  return !!source && play.sourceIds.includes(source)
}

const namesSource = (play: CompatPlay, mediaSourceId: unknown) =>
  mediaSourceId == null || mediaSourceId === '' || playsMediaSource(play, mediaSourceId)

export function latestPlay(context: CompatContext, compatItemId: string, mediaSourceId?: unknown) {
  return devicePlays(context, compatItemId)
    .reverse()
    .find((p) => namesSource(p, mediaSourceId))
}

export async function playResource(
  context: CompatContext,
  play: CompatPlay,
  resource: string,
  request: Request,
) {
  const expected = new URL(request.url).searchParams.get('profile')
  if (expected && expected !== context.profile.id) fail(409, 'The active profile changed.')
  try {
    return await nativeResource(context.store, context.profile, play, resource, request)
  } catch (error) {
    if (error instanceof HttpError && error.status === 404 && !(await playAlive(context, play)))
      plays(context.store).delete(play.id)
    throw error
  }
}

async function playAlive(context: CompatContext, play: CompatPlay) {
  try {
    await keepAlive(context.store, context.profile, play)
    return true
  } catch {
    return false
  }
}

export async function subtitleResource(
  context: CompatContext,
  play: CompatPlay,
  index: number,
  request: Request,
) {
  const route = play.subtitles.get(index) ?? fail(404, 'Subtitle unavailable.')
  if (route.kind === 'session') return playResource(context, play, route.resource, request)
  await requireNative(context, play)
  const response = await subtitleFile(
    context.store,
    revalidate(context, play).profile,
    route.id,
    request,
    () => revalidate(context, play).profile,
  )
  await requireNative(context, play)
  revalidate(context, play)
  return response
}

export async function subtitleTrackEvents(
  context: CompatContext,
  play: CompatPlay,
  response: Response,
) {
  if (response.status !== 200) return response
  const text = await boundedText(response, TRACK_EVENTS_MAX_BYTES)
  await requireNative(context, play)
  revalidate(context, play)
  return new Response(JSON.stringify({ TrackEvents: trackEventsFromWebVtt(text) }), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

const TRACK_EVENTS_MAX_BYTES = 4_194_304

export async function boundedText(response: Response, maxBytes: number) {
  const declared = Number(response.headers.get('Content-Length'))
  if (declared > maxBytes) {
    await response.body?.cancel()
    return fail(413, 'These captions are too large.')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body!.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      return fail(413, 'These captions are too large.')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const CUE_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&nbsp;': '\u00a0',
  '&lrm;': '\u200e',
  '&rlm;': '\u200f',
}
const ALLOWED_CUE_TAG = /^<\/?[ibu]>$/i

function escapeMarkup(text: string) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function cueText(text: string) {
  return escapeMarkup(text.replace(/&(amp|lt|gt|nbsp|lrm|rlm);/g, (entity) => CUE_ENTITIES[entity]))
}

function trackEventText(cue: string) {
  const parts: string[] = []
  let textStart = 0
  let index = 0
  while (index < cue.length) {
    if (cue[index] !== '<') {
      index++
      continue
    }
    let end = index + 1
    while (end < cue.length && cue[end] !== '>' && cue[end] !== '<') end++
    if (cue[end] !== '>') {
      index = end
      continue
    }
    parts.push(cueText(cue.slice(textStart, index)))
    const tag = cue.slice(index, end + 1)
    if (ALLOWED_CUE_TAG.test(tag)) parts.push(tag.toLowerCase())
    index = end + 1
    textStart = index
  }
  parts.push(cueText(cue.slice(textStart)))
  return parts.join('')
}

const CUE_TIMING =
  /^((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})\s+-->\s+((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})/

function ticksOf(timestamp: string) {
  const [clock, fraction] = timestamp.replace(',', '.').split('.')
  const seconds = clock
    .split(':')
    .map(Number)
    .reduce((total, part) => total * 60 + part, 0)
  return Math.round((seconds + Number(`0.${fraction}`)) * TICKS)
}

export function trackEventsFromWebVtt(text: string) {
  const events: {
    Id: string
    Text: string
    StartPositionTicks: number
    EndPositionTicks: number
  }[] = []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  for (let index = 0; index < lines.length; index++) {
    const timing = CUE_TIMING.exec(lines[index].trim())
    if (!timing) continue
    const body: string[] = []
    while (index + 1 < lines.length && lines[index + 1].trim() !== '') body.push(lines[++index])
    events.push({
      Id: String(events.length + 1),
      Text: trackEventText(body.join('\n')),
      StartPositionTicks: ticksOf(timing[1]),
      EndPositionTicks: ticksOf(timing[2]),
    })
  }
  return events
}

export function revalidate(context: CompatContext, play: CompatPlay) {
  const fresh = contextForDevice(context.store, context.config, context.ids, play.device)
  if (fresh.profile.id !== play.profileId || plays(context.store).get(play.id) !== play)
    return fail(404, 'This playback session is no longer available.')
  return fresh
}

async function requireNative(context: CompatContext, play: CompatPlay) {
  try {
    await keepAlive(context.store, context.profile, play)
  } catch (error) {
    plays(context.store).delete(play.id)
    throw error
  }
}

const positionOf = (ticks: unknown) =>
  typeof ticks === 'number' && Number.isFinite(ticks) && ticks >= 0 ? ticks / TICKS : null

function completedAt(play: CompatPlay, seconds: number) {
  if (!(play.duration > 0) || seconds < play.duration * COMPLETED_FRACTION) return false
  return play.wholeFile || seconds >= play.duration - RANGE_END_SLACK
}

function writePosition(
  context: CompatContext,
  play: CompatPlay,
  seconds: number,
  completed: boolean,
) {
  const duration = play.duration > 0 ? play.duration : seconds
  if (!(duration > 0)) return
  saveVersionProgress(
    context.store,
    context.profile,
    play.titleId,
    {
      itemId: play.nativeItemId,
      fileId: play.fileId,
      position: Math.min(seconds, duration),
      duration,
      completed,
      sessionKey: `jellyfin:${play.id}`,
      segmentId: play.segmentId,
      partsId: play.partsId,
      grant: play.progressGrant ?? undefined,
    },
    play.device,
  )
  play.lastPosition = seconds
}

export async function reportPlayback(
  context: CompatContext,
  phase: 'start' | 'progress' | 'stop' | 'ping',
  body: {
    PlaySessionId?: unknown
    ItemId?: unknown
    MediaSourceId?: unknown
    PositionTicks?: unknown
  },
) {
  const play = await reportedPlay(context, body)
  if (
    body.ItemId != null &&
    String(body.ItemId).replace(/-/g, '').toLowerCase() !== play.compatItemId
  )
    fail(400, 'The reported item does not match this playback session.')
  if (!namesSource(play, body.MediaSourceId))
    fail(400, 'The reported media source does not match this playback session.')
  await requireNative(context, play)
  const live = revalidate(context, play)
  const seconds = positionOf(body.PositionTicks)
  if (phase === 'stop') {
    try {
      if (seconds != null && (seconds > 0 || play.started))
        writePosition(live, play, seconds, completedAt(play, seconds))
    } finally {
      retirePlay(live.store, live.profile, play)
    }
    return
  }
  if (phase === 'start') play.started = true
  if (phase === 'ping') return
  if (seconds != null && seconds !== play.lastPosition && seconds > 0)
    writePosition(live, play, seconds, false)
}
