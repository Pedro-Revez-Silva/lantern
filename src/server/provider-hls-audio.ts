/** Explicit, bounded external AAC groups. Ordinary live remains provider-owned. */
import { createHash } from 'node:crypto'
import { attributeList } from './hls-quality.ts'
import { ProviderLadder } from './provider-hls-ladder.ts'
import {
  ArchiveRefusal,
  ProviderRendition,
  inspectTs,
  parseProviderMaster,
  parseProviderMedia,
  parseProviderVariants,
  providerReservation,
  providerTimeshiftLimits as L,
  type ProviderArchiveOptions,
  type ProviderMaster,
  type ProviderMedia,
  type ProviderSegment,
} from './provider-hls-timeshift.ts'
import { ProviderAudioTs, ProviderAudioTsError } from './provider-hls-audio-ts.ts'
import { ProviderFmp4Error } from './provider-fmp4.ts'
import { primaryLanguageCode } from '../lib/language-code.ts'
import type { TimeshiftSnapshot } from './tv-timeshift.ts'

const shape =
  'its external audio needs one video version and two aligned clear AAC-LC transport-stream renditions'
const changed = 'the channel’s playlist changed its renditions or segment addresses'
const readFailure = 'the channel could not be read in time'
const refuse = (reason = shape): never => {
  throw new ArchiveRefusal(reason)
}
const quoted = new Set([
  'GROUP-ID',
  'NAME',
  'LANGUAGE',
  'ASSOC-LANGUAGE',
  'CHANNELS',
  'CHARACTERISTICS',
  'URI',
  'CODECS',
  'STABLE-VARIANT-ID',
])
const mediaKeys = new Set([
  'TYPE',
  'GROUP-ID',
  'NAME',
  'LANGUAGE',
  'ASSOC-LANGUAGE',
  'CHANNELS',
  'CHARACTERISTICS',
  'URI',
  'DEFAULT',
  'AUTOSELECT',
])
const attributes = (values: Map<string, string>) =>
  [...values].map(([k, v]) => `${k}=${quoted.has(k) ? `"${v}"` : v}`).join(',')
type AudioTrack = { uri: string; declared: Map<string, string> }
export type ProviderAudioMaster = {
  video: ProviderMaster
  tracks: AudioTrack[]
  variant: string
  header: string
}

/** No in-band inference, automatic language selection or partial-group admission. */
export function parseProviderAudioMaster(text: string, base: string): ProviderAudioMaster {
  if (text.length > L.manifestBytes) refuse()
  const tracks: AudioTrack[] = [],
    stripped: string[] = []
  let group: string | null = null,
    variant: string | null = null,
    metadata = 0
  for (const line of text.split(/\r?\n/)) {
    const value = line.trim()
    if (value.startsWith('#EXT')) {
      metadata += value.length
      if (metadata > L.metadataBytes) refuse()
    }
    if (value.startsWith('#EXT-X-MEDIA:')) {
      if (tracks.length >= 2) refuse()
      const d = attributeList(value.slice('#EXT-X-MEDIA:'.length)) ?? refuse()
      for (const [key, val] of d) {
        if (
          !mediaKeys.has(key) ||
          /[\u0000-\u001f\u007f"\\]/.test(val) ||
          val.length > (key === 'URI' ? L.uriLength : 128)
        )
          refuse()
      }
      if (
        d.get('TYPE') !== 'AUDIO' ||
        !d.get('GROUP-ID') ||
        !d.get('NAME') ||
        !d.get('URI') ||
        !['YES', 'NO'].includes(d.get('DEFAULT') ?? 'NO') ||
        !['YES', 'NO'].includes(d.get('AUTOSELECT') ?? 'NO') ||
        (d.get('DEFAULT') === 'YES' && d.has('AUTOSELECT') && d.get('AUTOSELECT') !== 'YES') ||
        (d.has('LANGUAGE') && !/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(d.get('LANGUAGE')!)) ||
        (d.has('ASSOC-LANGUAGE') &&
          !/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(d.get('ASSOC-LANGUAGE')!)) ||
        (d.has('CHANNELS') && !/^[1-6]$/.test(d.get('CHANNELS')!))
      )
        refuse()
      if (group != null && group !== d.get('GROUP-ID')) refuse()
      group = d.get('GROUP-ID')!
      let uri: URL
      try {
        uri = new URL(d.get('URI')!, base)
      } catch {
        return refuse()
      }
      if (!['http:', 'https:'].includes(uri.protocol)) refuse()
      if (tracks.some((t) => t.uri === uri.href || t.declared.get('NAME') === d.get('NAME')))
        refuse()
      tracks.push({ uri: uri.href, declared: d })
    } else if (value.startsWith('#EXT-X-STREAM-INF:')) {
      if (variant != null) refuse()
      variant = value.slice('#EXT-X-STREAM-INF:'.length)
      const d = attributeList(variant) ?? refuse()
      if (!d.has('AUDIO')) refuse()
      const withoutAudio = new Map(d)
      withoutAudio.delete('AUDIO')
      stripped.push('#EXT-X-STREAM-INF:' + attributes(withoutAudio))
    } else stripped.push(line)
  }
  if (
    tracks.length !== 2 ||
    variant == null ||
    tracks.filter((t) => t.declared.get('DEFAULT') === 'YES').length > 1 ||
    attributeList(variant)?.get('AUDIO') !== group
  )
    refuse()
  // Reuse every existing video declaration and unsupported-tag check.
  const video = parseProviderMaster(stripped.join('\n'), base)
  if (tracks.some((t) => t.uri === video.variant)) refuse()
  return {
    video,
    tracks,
    variant: variant!,
    header: JSON.stringify([video.header, variant, tracks.map((t) => [t.uri, [...t.declared]])]),
  }
}

const acceptedVary = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'authorization',
  'range',
  'user-agent',
])
/** Consume only authorized, bounded responses; cancellation waits for the real reader. */
async function bytes(
  options: ProviderArchiveOptions,
  url: string,
  kind: 'root' | 'resource',
  signal: AbortSignal,
  media: boolean,
) {
  options.check()
  signal.throwIfAborted()
  const result = await options.read(url, kind, signal),
    response = result.response,
    h = response.headers
  const length = h.get('Content-Length'),
    encoding = (h.get('Content-Encoding') ?? '').trim().toLowerCase(),
    limit = media ? L.segmentBytes : L.manifestBytes,
    type = (h.get('Content-Type') ?? '').split(';')[0].trim()
  const invalid =
    response.status !== 200 ||
    (encoding && encoding !== 'identity') ||
    (length != null && (!/^\d{1,15}$/.test(length.trim()) || Number(length) > limit)) ||
    (media &&
      ((type &&
        !/^(?:video\/|audio\/|application\/octet-stream$|binary\/octet-stream$)/i.test(type)) ||
        h.has('Set-Cookie') ||
        /(?:^|[\s,])(?:no-store|private)(?:$|[\s,=])/i.test(h.get('Cache-Control') ?? '') ||
        (h.get('Vary') ?? '')
          .split(',')
          .some((v) => v.trim() && !acceptedVary.has(v.trim().toLowerCase()))))
  if (invalid) {
    await response.body?.cancel().catch(() => {})
    refuse(response.status !== 200 ? readFailure : shape)
  }
  const reader = response.body?.getReader() ?? refuse(readFailure)
  const chunks: Uint8Array[] = []
  let size = 0,
    complete = false
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (true) {
      options.check()
      signal.throwIfAborted()
      const part = await reader.read()
      options.check()
      signal.throwIfAborted()
      if (part.done) {
        complete = true
        break
      }
      size += part.value.length
      if (size > limit) refuse()
      chunks.push(part.value)
    }
    if (length != null && size !== Number(length)) refuse(readFailure)
    return { data: Buffer.concat(chunks, size), url: result.url }
  } finally {
    signal.removeEventListener('abort', cancel)
    if (!complete) await reader.cancel().catch(() => {})
  }
}
function current(previous: ProviderMedia | null, next: ProviderMedia) {
  if (next.segments.some((s) => s.map || s.encryption)) refuse()
  if (new Set(next.segments.map((s) => s.uri)).size !== next.segments.length) refuse()
  if (!previous) return next
  if (
    next.header !== previous.header ||
    next.sequence < previous.sequence ||
    next.discontinuitySequence < previous.discontinuitySequence ||
    next.segments.at(-1)!.seq < previous.segments.at(-1)!.seq
  )
    refuse(changed)
  const old = new Map(previous.segments.map((s) => [s.seq, s]))
  for (const s of next.segments) {
    const before = old.get(s.seq)
    if (before && JSON.stringify(before) !== JSON.stringify(s)) refuse(changed)
  }
  return next
}
function playlist(video: ProviderMedia, segments: ProviderSegment[]) {
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${video.target}`,
    `#EXT-X-MEDIA-SEQUENCE:${segments[0].seq}`,
    `#EXT-X-DISCONTINUITY-SEQUENCE:${segments[0].epoch}`,
    ...segments.flatMap((s, i) => [
      ...(i && s.epoch !== segments[i - 1].epoch ? ['#EXT-X-DISCONTINUITY'] : []),
      `#EXTINF:${s.duration.toFixed(6)},`,
      s.uri,
    ]),
    '',
  ].join('\n')
}

/**
 * Three fully reserved/validated members: video with the declared default
 * audio, and the two explicit audio-only outputs. They share one cohort,
 * source video hash, frame/audio grid, lease, reader limit and shutdown.
 */
export class ProviderAudioGroup extends ProviderLadder {
  private audioMaster: ProviderAudioMaster
  constructor(options: ProviderArchiveOptions, master: ProviderAudioMaster) {
    const defaultTrack = Math.max(
      0,
      master.tracks.findIndex((t) => t.declared.get('DEFAULT') === 'YES'),
    )
    const trackIndexes = [defaultTrack, 0, 1]
    const uris = [master.video.variant, ...master.tracks.map((t) => t.uri)]
    const synthetic =
      '#EXTM3U\n#EXT-X-VERSION:6\n' +
      uris.map((uri) => `#EXT-X-STREAM-INF:${master.video.attributes}\n${uri}\n`).join('')
    const members = parseProviderVariants(synthetic, options.root.url)
    const topology = JSON.stringify(members.map((m) => m.header))
    const hashes = new Map<number, string>()
    super(
      options,
      members,
      providerReservation(options.retainSeconds),
      (member, index, cohort) => {
        const track = master.tracks[trackIndexes[index]],
          muxer = new ProviderAudioTs()
        let oldVideo: ProviderMedia | null = null,
          oldAudio: ProviderMedia | null = null
        let videoUrl: string | null = null,
          audioUrl: string | null = null
        let admittedEpoch: number | null = null
        const paired = new Map<string, { video: ProviderSegment; audio: ProviderSegment }>()
        const read: ProviderArchiveOptions['read'] = async (url, kind, signal) => {
          if (kind === 'root' && url === options.root.address) {
            const root = await bytes(options, url, kind, signal, false)
            if (
              parseProviderAudioMaster(root.data.toString('utf8'), root.url).header !==
              master.header
            )
              refuse(changed)
            return { response: new Response(synthetic), url: root.url }
          }
          if (url === member.variant) {
            const v = await bytes(options, master.video.variant, 'resource', signal, false),
              a = await bytes(options, track.uri, 'resource', signal, false)
            if (
              (videoUrl != null && videoUrl !== v.url) ||
              (audioUrl != null && audioUrl !== a.url)
            )
              refuse(changed)
            videoUrl = v.url
            audioUrl = a.url
            oldVideo = current(oldVideo, parseProviderMedia(v.data.toString('utf8'), v.url))
            oldAudio = current(oldAudio, parseProviderMedia(a.data.toString('utf8'), a.url))
            const audio = new Map(oldAudio.segments.map((s) => [s.seq, s]))
            const selected = oldVideo.segments.filter((s) => audio.has(s.seq))
            if (!selected.length) refuse()
            paired.clear()
            for (const s of selected) {
              const companion = audio.get(s.seq)!
              if (companion.epoch !== s.epoch || Math.abs(companion.duration - s.duration) > 0.05)
                refuse()
              paired.set(s.uri, { video: s, audio: companion })
            }
            return { response: new Response(playlist(oldVideo, selected)), url: member.variant }
          }
          const pair = paired.get(url) ?? refuse(changed)
          const video = await bytes(options, pair.video.uri, 'resource', signal, true),
            audio = await bytes(options, pair.audio.uri, 'resource', signal, true)
          const hash = createHash('sha256').update(video.data).digest('hex'),
            before = hashes.get(pair.video.seq)
          if (before != null && before !== hash) refuse(changed)
          hashes.set(pair.video.seq, hash)
          while (hashes.size > L.manifestSegments) hashes.delete(hashes.keys().next().value!)
          let data: Buffer
          try {
            data = muxer.combine(video.data, audio.data, admittedEpoch !== pair.video.epoch)
          } catch (error) {
            if (error instanceof ProviderAudioTsError || error instanceof ProviderFmp4Error)
              return refuse(error.message)
            throw error
          }
          const facts = inspectTs(data, { initialDiscontinuity: true })
          if (
            (track.declared.has('CHANNELS') &&
              Number(track.declared.get('CHANNELS')) !== facts.audio.channels) ||
            (track.declared.has('LANGUAGE') &&
              facts.audio.language !== 'und' &&
              primaryLanguageCode(track.declared.get('LANGUAGE')!) !==
                primaryLanguageCode(facts.audio.language))
          )
            refuse()
          options.check()
          signal.throwIfAborted()
          admittedEpoch = pair.video.epoch
          return {
            response: new Response(data as BodyInit, {
              headers: { 'Content-Type': 'video/mp2t', 'Content-Length': String(data.length) },
            }),
            url: video.url,
          }
        }
        return new ProviderRendition({
          ...options,
          read,
          member: { master: member, topology, index, cohort, audioOnly: index > 0 },
        })
      },
      true,
    )
    this.audioMaster = master
  }
  override async master(view: Pick<TimeshiftSnapshot, 'playlists'>) {
    if (view.playlists.length !== 3) return refuse()
    const master = this.audioMaster
    return Buffer.from(
      [
        '#EXTM3U',
        '#EXT-X-VERSION:6',
        ...master.tracks.map((t, i) => {
          const d = new Map(t.declared)
          d.set('URI', `stream${i + 1}.m3u8`)
          return '#EXT-X-MEDIA:' + attributes(d)
        }),
        `#EXT-X-STREAM-INF:${master.variant}`,
        'stream0.m3u8',
        '',
      ].join('\n'),
    )
  }
}
