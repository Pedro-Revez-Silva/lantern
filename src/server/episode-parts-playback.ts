import { requireNodeVodAdmission } from './file-record-owner.ts'
/**
 * One checked Auto playback of a reviewed multipart episode (docs/episode-parts.md).
 *
 * A session owns every member file (native id, parent library, device/inode)
 * with ONE durable VOD owner from before its first probe until every admitted
 * read, process and output has closed. The episode clock is the exact
 * cumulative rational clock of episode-parts-clock.ts: every cut belongs to one
 * member, every join belongs to the following member and seeks are on total
 * episode time. Audio and captions follow the reviewed explicit mapping; a
 * member without the mapped audio plays reviewed silence. Bitmap captions are
 * composed on each member's own whole-file frame grid before the cut moves to
 * the episode clock; text captions are clipped to their member and shifted
 * once. Nothing here serves original bytes, remuxes or concatenates files.
 *
 * Every request rechecks the active profile, title access, the whole set's
 * validity (all members attested) and the session's owner. Shared cut work is
 * owned by the cache with that member's own claim and published only after
 * its decoded pictures match the episode clock (inside the build's slot).
 */
import { readFile, stat } from 'node:fs/promises'
import { createHmac } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import type { PlaybackLevel, PlaybackSession, PlaybackTrack, Profile } from '../lib/types.ts'
import { Store, digest, fail, id, HttpError, type Row } from './store.ts'
import { active, titleRow, writeProgress } from './domain.ts'
import { fileIdLibraryAllowed } from './library-access.ts'
import { mediaPath } from './media-paths.ts'
import { claimedFileBody } from './media-file-reader.ts'
import type { MediaClaimResource } from './media-claims.ts'
import {
  VOD_HEARTBEAT_SECONDS,
  VOD_OWNERSHIP_PROTOCOL,
  VOD_TRACKED_LEASE_MS,
  admitVodRead,
  endVodOwner,
  openVodOwner,
  trackVodOwner,
  type VodOwner,
  type VodRead,
} from './vod-ownership.ts'
import {
  playbackInternals as internals,
  playbackLevels,
  registerPlaybackInvolvement,
  type PlaybackBitmapFormat,
  type PlaybackSourceRef,
  type PlaybackTarget,
} from './playback.ts'
import {
  episodePartsClock,
  EPISODE_PARTS_CLOCK_VERSION,
  type EpisodePartsClock,
} from './episode-parts-clock.ts'
import {
  EPISODE_PARTS_RENDER_VERSION,
  checkEpisodePartFrames,
  episodePartRender,
  partsFit,
} from './episode-parts-render.ts'
import type { WholeVodClock } from './vod-clock.ts'
import { HELD_PICTURE_LOG_ARGS, heldPictureCheck, VOD_TS_VERSION } from './vod-ts.ts'
import { encoderFor, ENCODER_CHANGED, sameEncoder, type EncoderChoice } from './vod-encoder.ts'
import {
  BITMAP_FRAME_RENDERER,
  PGS_RENDERER,
  chunkCaptions,
  chunkHasCaptions,
  type PgsSelection,
} from './pgs-captions.ts'
import { DVB_FORCED_UNAVAILABLE, dvbCapability } from './dvb-captions.ts'
import { dvdCapability } from './dvd-captions.ts'
import { burnInCapability } from './pgs-captions.ts'
import { wholeVodPlan } from './vod-clock.ts'
import { parseCaptions } from './episode-segments.ts'
import {
  AUTO_AUDIO,
  CAPABILITY_CONTRACT,
  autoLevelFacts,
  decideAuto,
  evidenceProblem,
  type CapabilityEvidence,
} from '../lib/playback-capabilities.ts'
import {
  PARTS_CONTRACT,
  PARTS_MODE_REASON,
  PARTS_TIMELINE,
  partsVersionKey,
  type PartsCaptionRef,
} from '../lib/episode-parts.ts'
import {
  PARTS_STORAGE_CONTRACT,
  ensurePartsSchema,
  issuePartsGrant,
  partsGrantFor,
  partsMembers,
  partsSetById,
  partsSetValid,
  viewingParts,
} from './episode-parts-store.ts'

const TTL = 18e5
const GONE = 'This playback session is no longer available. Reopen the player.'
const SOURCE_CHANGED = 'The source file changed. Reopen the player.'
const WRONG_ITEM = 'This version is not available for this title or episode.'
export const PARTS_CLIENT_REFUSAL =
  'This episode is joined from separate files. Update Lantern on this device to play it as one episode.'
const PROFILE_CHANGED = 'The active profile changed. Reopen playback.'

// ------------------------------------------------------- reviewed facts

/** Immutable per-member media facts recorded at confirmation. */
export type PartsMemberFact = {
  ordinal: number
  fileId: string
  clock: WholeVodClock
  fpsNum: number
  fpsDen: number
  /** Container start_time (seconds), the member's source-clock zero. */
  origin: number
  transport: boolean
  formatName: string
  video: { index: number; codec: string; width: number; height: number }
  display: { width: number; height: number }
  audio: {
    index: number
    codec: string
    channels: number | null
    language: string
    label: string
  }[]
  text: { index: number; codec: string; language: string; label: string }[]
  bitmap: {
    index: number
    codec: string
    format: PlaybackBitmapFormat
    language: string
    label: string
    canvas: { width: number; height: number } | null
    /** Why this stream cannot be burned in for this file (not part of the identity). */
    unavailable?: string | null
  }[]
  sidecars: { id: string; language: string; label: string }[]
}
export type PartsTimeline = {
  version: 1
  clock: typeof EPISODE_PARTS_CLOCK_VERSION
  duration: number
  durationTicks: number
  members: PartsMemberFact[]
  /** Episode picture: the reference member's display geometry. */
  output: { width: number; height: number; reference: number }
  maxFps: number
}
export type PartsMapping = {
  audio: { label: string; language: string; members: (number | null)[] }[]
  captions: {
    kind: 'text' | 'bitmap'
    label: string
    language: string
    members: (PartsCaptionRef | null)[]
  }[]
}

/** The clock inputs of reviewed facts, in reviewed order (never a filename or path). */
export const clockInputs = (t: PartsTimeline) =>
  t.members.map((m) => ({ fileId: m.fileId, clock: m.clock, fpsNum: m.fpsNum, fpsDen: m.fpsDen }))

const clockSeconds = internals.clockSeconds
/**
 * Measured facts of one member from its probe and bounded clock read, owned by
 * the caller's claim. Used by review and, unchanged, to re-verify at start.
 */
export async function memberFacts(
  store: Store,
  ref: PlaybackSourceRef,
  key: string,
  file: Row,
  ordinal: number,
): Promise<{
  fact: PartsMemberFact
  metadata: Row
  hdr: boolean
  problems: string[]
  lastFrame?: number
}> {
  const metadata = await internals.probe(store, ref, key),
    streams: Row[] = metadata.streams || []
  const video =
    streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic) ??
    fail(409, 'A chosen file has no video stream.')
  const rate = String(video.avg_frame_rate || video.r_frame_rate || '24/1')
    .split('/')
    .map(Number)
  let fpsNum = Math.round(rate[0]),
    fpsDen = Math.round(rate[1] || 1)
  if (!(fpsNum > 0 && fpsDen > 0) || !Number.isSafeInteger(fpsNum) || !Number.isSafeInteger(fpsDen))
    fail(409, 'A chosen file has no usable frame rate.')
  // Same 60 fps cap as whole-file Auto; the cap is part of the reviewed shape.
  if (fpsNum > 60 * fpsDen) {
    fpsNum = 60
    fpsDen = 1
  }
  if (fpsNum < fpsDen) {
    fpsNum = 1
    fpsDen = 1
  }
  const { lastFrame, ...clock } = await internals.videoClock(store, ref, key, metadata, video)
  const display = internals.dimensions(video)
  const tracks = internals.tracks(streams, 'audio')
  const subtitles = internals.tracks(streams, 'subtitle')
  const problems: string[] = []
  const hdr = internals.isHdr(video)
  if (hdr) problems.push('HDR files cannot be joined into one episode yet.')
  if (clock.phase < 0)
    problems.push(
      'This file’s first picture starts before its container clock, which joined episodes do not support yet.',
    )
  const bitmap: PartsMemberFact['bitmap'] = []
  for (const s of streams.filter((x) => x.codec_type === 'subtitle')) {
    const codec = String(s.codec_name ?? '')
    const format: PlaybackBitmapFormat | null =
      codec === 'hdmv_pgs_subtitle'
        ? 'pgs'
        : codec === 'dvd_subtitle'
          ? 'dvd'
          : codec === 'dvb_subtitle'
            ? 'dvb'
            : null
    if (!format) continue
    const t = subtitles.find((x) => x.index === s.index)!
    const duration = wholeVodPlan(clock, fpsNum / fpsDen).duration
    const capability =
      format === 'dvd'
        ? dvdCapability(s, video, duration, metadata.format?.start_time)
        : format === 'dvb'
          ? dvbCapability(s, video, duration, metadata.format?.start_time)
          : burnInCapability(s, video, duration)
    bitmap.push({
      unavailable:
        capability && !capability.available ? (capability.reason ?? 'unavailable') : null,
      index: s.index,
      codec,
      format,
      language: t.language,
      label: t.label,
      canvas:
        format === 'dvd' && Number(s.width) > 0 && Number(s.height) > 0
          ? { width: Number(s.width), height: Number(s.height) }
          : null,
    })
  }
  return {
    metadata,
    hdr,
    problems,
    lastFrame,
    fact: {
      ordinal,
      fileId: file.id,
      clock,
      fpsNum,
      fpsDen,
      origin: clockSeconds(metadata.format?.start_time) ?? 0,
      transport: String(metadata.format?.format_name).split(',').includes('mpegts'),
      formatName: String(metadata.format?.format_name ?? ''),
      video: {
        index: video.index,
        codec: String(video.codec_name),
        width: Number(video.width),
        height: Number(video.height),
      },
      display,
      audio: tracks.map((a) => ({
        index: a.index,
        codec: a.codec,
        channels: Number(streams.find((s) => s.index === a.index)?.channels) || null,
        language: a.language,
        label: a.label,
      })),
      text: subtitles
        .filter((t) => t.supported)
        .map((t) => ({ index: t.index, codec: t.codec, language: t.language, label: t.label })),
      bitmap,
      sidecars: store
        .all('SELECT id,language,label FROM subtitles WHERE file_id=? ORDER BY rowid', file.id)
        .map((r) => ({
          id: r.id as string,
          language: r.language as string,
          label: r.label as string,
        })),
    },
  }
}
/** Facts that must be identical at every start; probe noise outside them is ignored. */
export const factIdentity = (f: PartsMemberFact) =>
  JSON.stringify([
    f.ordinal,
    f.fileId,
    f.clock,
    f.fpsNum,
    f.fpsDen,
    f.origin,
    f.transport,
    f.video,
    f.display,
    f.audio.map((a) => [a.index, a.codec]),
    f.text.map((t) => [t.index, t.codec]),
    f.bitmap.map((b) => [b.index, b.codec, b.format, b.canvas]),
  ])

/** Episode picture and cadence: the largest member picture; nothing is cropped. */
export function partsOutput(members: PartsMemberFact[]) {
  let reference = 0
  members.forEach((m, i) => {
    const r = members[reference].display
    if (m.display.height * m.display.width > r.height * r.width) reference = i
  })
  return {
    output: { ...members[reference].display, reference: reference + 1 },
    maxFps: Math.max(...members.map((m) => m.fpsNum / m.fpsDen)),
  }
}
/** Exact normalisation lines shown in the review (empty when every member already matches). */
export function partsNormalization(t: Pick<PartsTimeline, 'members' | 'output' | 'maxFps'>) {
  const lines: string[] = []
  for (const m of t.members) {
    const fit = partsFit(m.display, t.output)
    if (fit.width !== t.output.width || fit.height !== t.output.height)
      lines.push(
        `File ${m.ordinal} (${m.display.width}×${m.display.height}) is shown whole inside the episode’s ${t.output.width}×${t.output.height} picture, with black bars; nothing is cropped.`,
      )
    else if (m.display.width !== t.output.width || m.display.height !== t.output.height)
      lines.push(
        `File ${m.ordinal} (${m.display.width}×${m.display.height}) is scaled to the episode’s ${t.output.width}×${t.output.height} picture.`,
      )
  }
  const rates = [...new Set(t.members.map((m) => `${m.fpsNum}/${m.fpsDen}`))]
  if (rates.length > 1)
    lines.push(
      'Each file keeps its own frame rate; every original picture plays once, on one episode clock.',
    )
  return lines
}

// ------------------------------------------------------------- sessions

type Member = {
  row: Row
  fact: PartsMemberFact
  ref: PlaybackSourceRef
  path: string
  fingerprint: string
  metadata: Row
}
type PartsSession = {
  dto: PlaybackSession
  device: string
  profile: string
  titleId: string
  episodeId: string
  set: Row
  timeline: PartsTimeline
  mapping: PartsMapping
  plan: EpisodePartsClock
  members: Member[]
  /** Logical audio track, or null when the reviewed episode has none. */
  audio: number | null
  /** Logical bitmap caption burned in, its selection, and each member's stream. */
  burnIn: number | null
  burnInMode: PgsSelection | null
  encoder: EncoderChoice
  offered: PlaybackLevel[]
  negotiated: boolean
  owner: VodOwner
  last: number
}
type Registry = {
  sessions: Map<string, PartsSession>
  pending: Map<string, PlaybackTarget[]>
  draining: Map<VodOwner, PlaybackTarget[]>
}
const registries = new WeakMap<Store, Registry>()
function registry(store: Store) {
  let r = registries.get(store)
  if (!r) {
    r = { sessions: new Map(), pending: new Map(), draining: new Map() }
    registries.set(store, r)
    const value = r
    const timer = setInterval(() => {
      for (const [key, s] of value.sessions) if (s.dto.expiresAt < Date.now()) retire(store, key)
    }, 500)
    timer.unref()
    store.disposers.add(() => {
      clearInterval(timer)
      value.sessions.clear()
      value.pending.clear()
    })
  }
  return r
}
const targetsOf = (set: Row, members: Row[], paths: string[]): PlaybackTarget[] =>
  members.map((m, i) => ({
    fileId: m.file_id as string,
    path: paths[i] ?? (m.path as string),
    titleId: set.title_id as string,
    episodeId: set.episode_id as string,
  }))
// Registration eligibility (ranges and parts) sees multipart starts and sessions too.
registerPlaybackInvolvement((store, test) => {
  const r = registries.get(store)
  if (!r) return false
  for (const s of r.sessions.values())
    if (
      s.dto.expiresAt >= Date.now() &&
      targetsOf(
        s.set,
        s.members.map((m) => m.row),
        s.members.map((m) => m.path),
      ).some(test)
    )
      return true
  for (const targets of r.pending.values()) if (targets.some(test)) return true
  for (const [owner, targets] of r.draining) if (!owner.finished && targets.some(test)) return true
  return false
})
function retire(store: Store, sessionId: string, explicit = false) {
  const s = registries.get(store)?.sessions.get(sessionId)
  if (s) endVodOwner(store, s.owner, explicit)
}
/** True when `sessionId` is a multipart session of this store (HTTP dispatch). */
export function isPartsSession(store: Store, sessionId: string) {
  return !!registries.get(store)?.sessions.has(sessionId)
}

const memberScope = (ref: PlaybackSourceRef): MediaClaimResource => internals.sourceScope(ref)
const memberFingerprint = (set: Row, member: Row, identity: BigIntStats) =>
  digest(
    [
      'episode-parts-member-v1',
      set.id,
      member.ordinal,
      member.path,
      identity.dev,
      identity.ino,
      identity.size,
      identity.mtimeNs,
    ].join('|'),
  )

/** The set, members and attested paths, after fresh access to the title and episode. */
function resolveSet(
  store: Store,
  profile: Profile,
  setId: string,
  titleId: string,
  episodeId: string,
) {
  ensurePartsSchema(store)
  const set = partsSetById(store, setId) ?? fail(404, WRONG_ITEM)
  if (set.title_id !== titleId || set.episode_id !== episodeId) fail(404, WRONG_ITEM)
  const title = titleRow(store, profile, titleId)
  if (title.kind !== 'series') fail(404, WRONG_ITEM)
  if (!store.one('SELECT id FROM episodes WHERE id=? AND title_id=?', episodeId, titleId))
    fail(404, WRONG_ITEM)
  if (!partsSetValid(store, set))
    fail(404, 'This version is no longer available. Choose another version.')
  const members = partsMembers(store, set.id)
  if (!members.every((m) => fileIdLibraryAllowed(store, profile, m.file_id))) fail(404, WRONG_ITEM)
  return { set, members, paths: members.map((m) => mediaPath(store, m.path)) }
}

export type PartsStartInput = {
  episodeId: string | null
  fileId: string
  mode: 'auto' | 'direct' | 'remux'
  audioTrack?: number
  cap?: number | null
  startTime?: number
  burnInSubtitleTrack?: number | null
  burnInSubtitleMode?: 'all' | 'forced-only' | null
  partsId: string
  partsContract?: number | null
}

/**
 * Starts one checked multipart session. The contract must be offered
 * explicitly; Auto only; the reviewed anchor id, title and episode must match.
 * Owns every member before probing; rechecks profile, access, membership and
 * physical identity after every wait and immediately before publishing.
 */
export async function startPartsPlayback(
  store: Store,
  profile: Profile,
  device: string,
  titleId: string,
  input: PartsStartInput,
): Promise<PlaybackSession> {
  requireNodeVodAdmission(store)
  if (input.partsContract !== PARTS_CONTRACT) fail(409, PARTS_CLIENT_REFUSAL)
  if (input.mode !== 'auto') fail(409, PARTS_MODE_REASON)
  if (active(store, device).id !== profile.id) fail(409, PROFILE_CHANGED)
  if (!input.episodeId) fail(404, WRONG_ITEM)
  const first = resolveSet(store, profile, input.partsId, titleId, input.episodeId!)
  if (first.members[0].file_id !== input.fileId) fail(404, WRONG_ITEM)
  const burnIn = input.burnInSubtitleTrack ?? null
  const requestedMode: unknown = input.burnInSubtitleMode ?? null
  if (requestedMode !== null && requestedMode !== 'all' && requestedMode !== 'forced-only')
    fail(400, 'Choose All captions or Forced captions only.')
  if (requestedMode !== null && burnIn === null)
    fail(400, 'Choose a burned-in caption track before choosing which of its captions to show.')
  const burnInMode: PgsSelection | null =
    burnIn === null ? null : ((requestedMode as PgsSelection | null) ?? 'all')
  const timeline = JSON.parse(first.set.timeline) as PartsTimeline,
    mapping = JSON.parse(first.set.mapping) as PartsMapping
  if (burnIn !== null) {
    const caption = mapping.captions[burnIn]
    if (!Number.isSafeInteger(burnIn) || !caption)
      fail(400, 'Choose a caption track in this episode.')
    if (caption.kind !== 'bitmap')
      fail(400, 'This caption track is shown as text. Choose it as a caption instead.')
    // DVB has no per-caption forced mark: refused before any extraction or session.
    if (
      burnInMode === 'forced-only' &&
      caption.members.some(
        (ref, p) =>
          ref?.kind === 'bitmap' &&
          timeline.members[p].bitmap.find((b) => b.index === ref.index)?.format === 'dvb',
      )
    )
      fail(409, DVB_FORCED_UNAVAILABLE)
  }
  const r = registry(store),
    reservation = id()
  // Registered synchronously, before the first await, so reviews see this start.
  r.pending.set(reservation, targetsOf(first.set, first.members, first.paths))
  let owner: VodOwner | undefined,
    published = false
  try {
    const refs = first.members.map((m, i) =>
      internals.memberRef(
        store.one('SELECT * FROM files WHERE id=?', m.file_id)!,
        first.paths[i],
        first.set.id,
      ),
    )
    // Durable owner of EVERY member before the first probe, slot or read.
    owner = openVodOwner(store, refs.map(memberScope))
    // The acquisition may have waited for another process: fresh actor, set and identities.
    const current = active(store, device)
    if (current.id !== profile.id) fail(409, PROFILE_CHANGED)
    const held = resolveSet(store, current, input.partsId, titleId, input.episodeId!)
    if (held.set.id !== first.set.id || JSON.stringify(held.paths) !== JSON.stringify(first.paths))
      fail(409, 'The source changed. Reopen playback.')
    for (const ref of refs) internals.verifySource(store, ref)
    const members: Member[] = [],
      lastFrames: (number | undefined)[] = []
    for (const [i, row] of held.members.entries()) {
      const ref = refs[i],
        fingerprint = memberFingerprint(held.set, row, ref.identity)
      const file = store.one('SELECT * FROM files WHERE id=?', row.file_id)!
      const measured = await memberFacts(store, ref, fingerprint, file, i + 1)
      // The probed streams and clock must still be the reviewed ones.
      if (factIdentity(measured.fact) !== factIdentity(timeline.members[i]) || measured.hdr)
        fail(409, 'The source changed. Reopen playback.')
      lastFrames.push(measured.lastFrame)
      members.push({
        row,
        fact: timeline.members[i],
        ref,
        path: first.paths[i],
        fingerprint,
        metadata: measured.metadata,
      })
    }
    const plan = episodePartsClock(
      clockInputs(timeline).map((part, i) => ({
        ...part,
        clock: { ...part.clock, lastFrame: lastFrames[i] },
      })),
    )
    if (plan.durationTicks !== timeline.durationTicks)
      fail(409, 'The source changed. Reopen playback.')
    const dto = await openPartsSession(store, current, device, input, {
      set: held.set,
      timeline,
      mapping,
      plan,
      members,
      burnIn,
      burnInMode,
      owner,
    })
    published = true
    return dto
  } finally {
    r.pending.delete(reservation)
    if (owner && !published) endVodOwner(store, owner)
  }
}

function logicalAudio(mapping: PartsMapping): PlaybackTrack[] {
  return mapping.audio.map((a, n) => ({
    id: `parts-audio-${n}`,
    index: n,
    language: a.language,
    label: a.label,
    role: 'main',
    codec: 'aac',
    supported: true,
  }))
}

async function openPartsSession(
  store: Store,
  profile: Profile,
  device: string,
  input: PartsStartInput,
  state: {
    set: Row
    timeline: PartsTimeline
    mapping: PartsMapping
    plan: EpisodePartsClock
    members: Member[]
    burnIn: number | null
    burnInMode: PgsSelection | null
    owner: VodOwner
  },
) {
  const { set, timeline, mapping, plan, members, burnIn, burnInMode, owner } = state
  const audio = logicalAudio(mapping)
  const preferences = JSON.parse(
    store.one('SELECT preferences FROM profiles WHERE id=?', profile.id)!.preferences,
  )
  const titleMetadata = store.one(
    'SELECT details FROM title_metadata WHERE title_id=?',
    set.title_id,
  )
  const wanted =
    preferences.audioLanguage === 'original'
      ? titleMetadata
        ? JSON.parse(titleMetadata.details).originalLanguage
        : ''
      : preferences.audioLanguage
  const chosen =
    input.audioTrack != null
      ? (audio.find((a) => a.index === input.audioTrack) ??
        fail(400, 'Choose an audio track in this episode.'))
      : (audio.find((a) => a.language === wanted) ?? audio[0])
  // Every mapped bitmap member track is indexed before any session exists:
  // canvas, size and (for Forced) the reviewed selection's evidence.
  if (burnIn !== null) {
    let forced = 0
    for (const [p, ref] of mapping.captions[burnIn].members.entries()) {
      if (ref?.kind !== 'bitmap') continue
      const member = members[p],
        fact = member.fact.bitmap.find((b) => b.index === ref.index) ?? fail(409, SOURCE_CHANGED)
      const track = await internals.pgsTrack(
        store,
        member.ref,
        member.fingerprint,
        ref.index,
        false,
        fact.format,
        fact.canvas,
        internals.bitmapOrigin(fact.format, member.metadata),
      )
      if (
        (fact.format !== 'pgs' || track.screens.some((s) => s.objects.length)) &&
        (track.width !== member.fact.video.width || track.height !== member.fact.video.height)
      )
        fail(
          409,
          "These captions can't be shown: a file's caption canvas does not match its picture.",
        )
      forced += track.forcedObjects
    }
    if (burnInMode === 'forced-only' && !forced)
      fail(
        409,
        'No file of this episode marks any of this track’s captions as forced, so Forced captions only has nothing to show. Choose All captions or turn captions off.',
      )
  }
  const cap = input.cap === void 0 ? (preferences.qualityCap ?? null) : input.cap
  const levels = playbackLevels(timeline.output.width, timeline.output.height, cap)
  if (!levels.length) fail(400, 'Choose a cap that includes a usable source quality.')
  // Software only: each join is verified on the software clock.
  const encoder = encoderFor(store, {
    hdr: false,
    burnIn: burnIn !== null,
    segment: false,
    parts: true,
  })
  if (encoder.backend !== 'software') fail(503, ENCODER_CHANGED)
  const sessionId = id(),
    query = `?profile=${encodeURIComponent(profile.id)}`,
    fps = timeline.maxFps
  const facts = {
    contract: PARTS_CONTRACT,
    count: members.length,
    digest: String(set.timeline_digest).slice(0, 32),
    members: plan.parts.map((p, i) => ({ ordinal: i + 1, start: p.start, duration: p.duration })),
  }
  const dto: PlaybackSession = {
    id: sessionId,
    startTime: 0,
    frameRate: fps,
    fileId: members[0].row.file_id,
    mode: 'adaptive',
    url: `/api/playback/${sessionId}/master.m3u8${query}`,
    duration: plan.duration,
    width: timeline.output.width,
    height: timeline.output.height,
    audio,
    selectedAudio: chosen?.index ?? null,
    subtitles: mapping.captions.map((c, n) => ({
      // Session-scoped logical ids, in the generic `embedded-<index>` shape clients select by.
      id: `embedded-${n}`,
      index: n,
      language: c.language,
      label: c.label,
      role: 'main' as const,
      codec: c.kind === 'text' ? 'webvtt' : 'bitmap',
      supported: c.kind === 'text',
      url: c.kind === 'text' ? `/api/playback/${sessionId}/subtitle/${n}.vtt${query}` : null,
      burnIn: c.kind === 'bitmap' ? { available: true, reason: null } : null,
    })),
    burnInSubtitleTrack: burnIn,
    burnInSubtitleMode: burnInMode,
    levels,
    sourceCodec: 'parts',
    hdr: false,
    expiresAt: Date.now() + TTL,
    mediaOwnership: {
      protocol: VOD_OWNERSHIP_PROTOCOL,
      state: 'offered',
      heartbeatSeconds: VOD_HEARTBEAT_SECONDS,
    },
    capabilities: {
      contract: CAPABILITY_CONTRACT,
      output: 'adaptive',
      state: 'offered',
      container: 'mpegts',
      binding: createHmac('sha256', internals.capabilityKey(store))
        .update(
          JSON.stringify([
            CAPABILITY_CONTRACT,
            'episode-parts',
            PARTS_STORAGE_CONTRACT,
            profile.id,
            set.id,
            set.timeline_digest,
            members.map((m) => m.fingerprint),
            chosen?.index ?? null,
            burnIn,
            burnInMode,
            encoder,
            EPISODE_PARTS_RENDER_VERSION,
            fps,
          ]),
        )
        .digest('hex')
        .slice(0, 32),
      audio: chosen ? { ...AUTO_AUDIO } : null,
      levels: levels.map((l) =>
        autoLevelFacts(l, fps, internals.h264Codec(l.height, fps), !!chosen),
      ),
      decision: null,
    },
    sourceKind: 'parts',
    partsId: set.id,
    versionKey: partsVersionKey(set.id),
    timeline: PARTS_TIMELINE,
    allowedModes: ['auto'],
    parts: facts,
  }
  const r = registry(store)
  for (const [key, s] of r.sessions) if (s.dto.expiresAt < Date.now()) retire(store, key)
  const own = [...r.sessions]
    .filter(([, s]) => s.device === device)
    .sort((a, b) => a[1].last - b[1].last)
  while (own.length >= 4) retire(store, own.shift()![0])
  if (r.sessions.size >= 64) fail(503, 'The playback session limit is reached. Try again shortly.')
  // Final checks immediately before publishing, after every wait above.
  const live = active(store, device)
  if (live.id !== profile.id) fail(409, PROFILE_CHANGED)
  const recheck = resolveSet(store, live, set.id, set.title_id, set.episode_id)
  if (JSON.stringify(recheck.paths) !== JSON.stringify(members.map((m) => m.path)))
    fail(409, 'The source changed. Reopen playback.')
  for (const m of members) internals.verifySource(store, m.ref)
  if (
    !sameEncoder(
      encoderFor(store, { hdr: false, burnIn: burnIn !== null, segment: false, parts: true }),
      encoder,
    )
  )
    fail(409, ENCODER_CHANGED)
  if (owner.closed) fail(499, 'The server is stopping.')
  owner.claim.check()
  dto.progressGrant = issuePartsGrant(store, { profileId: profile.id, device, set })
  const session: PartsSession = {
    dto,
    device,
    profile: profile.id,
    titleId: set.title_id,
    episodeId: set.episode_id,
    set,
    timeline,
    mapping,
    plan,
    members,
    audio: chosen?.index ?? null,
    burnIn,
    burnInMode,
    encoder,
    offered: levels.map((l) => ({ ...l })),
    negotiated: false,
    owner,
    last: Date.now(),
  }
  r.sessions.set(sessionId, session)
  const targets = targetsOf(
    set,
    members.map((m) => m.row),
    members.map((m) => m.path),
  )
  owner.ended = () => {
    if (r.sessions.get(sessionId)?.owner === owner) r.sessions.delete(sessionId)
    if (!owner.finished) {
      r.draining.set(owner, targets)
      void owner.settled.then(() => r.draining.delete(owner))
    }
  }
  return dto
}

/**
 * The session, after fresh checks: same device and profile, not expired or
 * closed, the device's active profile, title access, the whole set valid
 * (every member attested) and every owned identity unchanged.
 */
function authorized(store: Store, profile: Profile, device: string, sessionId: string) {
  const s = registries.get(store)?.sessions.get(sessionId)
  if (!s || s.device !== device || s.profile !== profile.id) return fail(404, GONE)
  if (s.dto.expiresAt < Date.now() || s.owner.closed) {
    retire(store, sessionId)
    return fail(404, GONE)
  }
  // A lost owner (its claim row gone or expired) ends the session now.
  try {
    s.owner.claim.check()
  } catch {
    retire(store, sessionId)
    return fail(404, GONE)
  }
  const live = active(store, device)
  if (live.id !== s.profile) fail(409, PROFILE_CHANGED)
  const set = partsSetById(store, s.set.id)
  if (!set || set.timeline_digest !== s.set.timeline_digest || !partsSetValid(store, set))
    fail(409, SOURCE_CHANGED)
  titleRow(store, live, s.titleId)
  if (!s.members.every((m) => fileIdLibraryAllowed(store, live, m.ref.fileId)))
    fail(409, SOURCE_CHANGED)
  for (const m of s.members) {
    try {
      internals.verifySource(store, m.ref)
    } catch {
      fail(409, SOURCE_CHANGED)
    }
  }
  s.last = Date.now()
  if (!s.owner.tracked) s.dto.expiresAt = Date.now() + TTL
  return s
}

export function negotiatePartsPlayback(
  store: Store,
  profile: Profile,
  device: string,
  sessionId: string,
  evidence: CapabilityEvidence,
) {
  const s = authorized(store, profile, device, sessionId)
  const offer = s.dto.capabilities
  if (offer?.output !== 'adaptive')
    return fail(409, 'Only Auto playback has qualities to check against this device.')
  if (s.negotiated || offer.state !== 'offered')
    return fail(409, 'This playback was already checked against this device. Reopen playback.')
  if (evidenceProblem(offer.levels, evidence))
    return fail(400, 'The device check does not match this playback’s qualities. Reopen playback.')
  const outcome = decideAuto(offer.levels, evidence)
  if (outcome.refused) {
    retire(store, sessionId)
    return fail(
      422,
      'This device reported it cannot decode any Auto quality for this title. Nothing was opened.',
    )
  }
  const allowed = new Set(outcome.decision.allowed)
  s.negotiated = true
  s.dto.levels = s.offered.filter((l) => allowed.has(l.id)).map((l) => ({ ...l }))
  s.dto.capabilities = { ...offer, state: 'negotiated', decision: outcome.decision }
  return s.dto
}
export function confirmPartsOwnership(
  store: Store,
  profile: Profile,
  device: string,
  sessionId: string,
) {
  const s = authorized(store, profile, device, sessionId)
  if (s.owner.tracked) return s.dto
  try {
    s.owner.claim.renew()
    authorized(store, profile, device, sessionId)
    trackVodOwner(s.owner)
  } catch (error) {
    retire(store, sessionId)
    throw error
  }
  s.dto.mediaOwnership = {
    protocol: VOD_OWNERSHIP_PROTOCOL,
    state: 'tracked',
    heartbeatSeconds: VOD_HEARTBEAT_SECONDS,
  }
  s.dto.expiresAt = Date.now() + VOD_TRACKED_LEASE_MS
  return s.dto
}
export function renewPartsOwnership(
  store: Store,
  profile: Profile,
  device: string,
  sessionId: string,
) {
  const s = authorized(store, profile, device, sessionId)
  if (!s.owner.tracked) fail(409, 'This playback has not confirmed its ownership. Reopen playback.')
  try {
    s.owner.claim.renew()
  } catch (error) {
    retire(store, sessionId)
    throw error
  }
  authorized(store, profile, device, sessionId)
  s.dto.expiresAt = Date.now() + VOD_TRACKED_LEASE_MS
  return s.dto
}
export function stopPartsPlayback(
  store: Store,
  profile: Profile,
  device: string,
  sessionId: string,
) {
  authorized(store, profile, device, sessionId)
  retire(store, sessionId, true)
}
export function recordPartsMetrics(
  store: Store,
  profile: Profile,
  device: string,
  sessionId: string,
  metrics: {
    firstFrameMs: number | null
    stalls: number
    bandwidth: number
    buffer: number
    quality: number
    droppedFrames: number
    position: number
  },
) {
  const s = authorized(store, profile, device, sessionId)
  // Diagnostics only. The anchor id is the catalogue reference; mode names the source.
  store.run(
    `INSERT INTO playback_metrics (session_id,profile_id,title_id,file_id,mode,first_frame_ms,stalls,bandwidth,buffer_seconds,quality,dropped_frames,position) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
 ON CONFLICT(session_id) DO UPDATE SET first_frame_ms=COALESCE(playback_metrics.first_frame_ms,excluded.first_frame_ms),stalls=MAX(playback_metrics.stalls,excluded.stalls),bandwidth=excluded.bandwidth,buffer_seconds=excluded.buffer_seconds,quality=excluded.quality,dropped_frames=MAX(playback_metrics.dropped_frames,excluded.dropped_frames),position=excluded.position,updated_at=CURRENT_TIMESTAMP`,
    sessionId,
    profile.id,
    s.titleId,
    s.dto.fileId,
    'adaptive-parts',
    metrics.firstFrameMs,
    metrics.stalls,
    metrics.bandwidth,
    metrics.buffer,
    metrics.quality,
    metrics.droppedFrames,
    Math.min(metrics.position, s.dto.duration),
  )
}

function headers(type: string) {
  return {
    'Content-Type': type,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  }
}

/** Per-member geometry of one rung: plain scale when the aspect matches, else a centred fit. */
function geometry(s: PartsSession, member: Member, level: PlaybackLevel) {
  const frame = { width: level.width, height: level.videoHeight },
    fit = partsFit(member.fact.display, frame)
  return fit.width === frame.width && fit.height === frame.height ? null : fit
}

export async function partsPlaybackResource(
  store: Store,
  profile: Profile,
  device: string,
  sessionId: string,
  resource: string,
  request: Request,
) {
  const s = authorized(store, profile, device, sessionId),
    q = `?profile=${encodeURIComponent(profile.id)}`,
    head = request.method === 'HEAD'
  const text = (value: string, type = 'application/vnd.apple.mpegurl') =>
    new Response(head ? null : value, { headers: headers(type) })
  // Checked before any matching: no raw, copied or single-member stream.
  if (resource === 'original' || resource === 'remux.mp4' || resource.startsWith('sidecar/'))
    fail(404, 'Episodes joined from separate files play in Auto only.')
  if (resource === 'master.m3u8') {
    const cap = Number(new URL(request.url).searchParams.get('cap')) || null
    const permitted = s.dto.levels.filter((l) => cap == null || l.height <= cap)
    if (!permitted.length) fail(400, 'The quality cap excludes all variants.')
    const facts = s.dto.capabilities?.output === 'adaptive' ? s.dto.capabilities.levels : []
    return text(
      '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n' +
        permitted
          .map(
            (l) =>
              `#EXT-X-STREAM-INF:BANDWIDTH=${Math.ceil((l.bitrate + (s.audio == null ? 0 : 128e3)) * 1.15)},AVERAGE-BANDWIDTH=${l.bitrate + (s.audio == null ? 0 : 128e3)},RESOLUTION=${l.width}x${l.videoHeight},FRAME-RATE=${s.dto.frameRate.toFixed(3)},CODECS="${facts.find((f) => f.id === l.id)?.videoCodec ?? internals.h264Codec(l.height, s.dto.frameRate)}${s.audio == null ? '' : ',mp4a.40.2'}"\nlevel/${l.id}.m3u8${q}\n`,
          )
          .join(''),
    )
  }
  const levelMatch = /^level\/(\d+)\.m3u8$/.exec(resource)
  if (levelMatch) {
    const level =
      s.dto.levels.find((l) => l.id === levelMatch[1]) ?? fail(404, 'This quality is unavailable.')
    return text(
      `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:${s.plan.targetDuration}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-INDEPENDENT-SEGMENTS\n` +
        Array.from(
          { length: s.plan.count },
          (_, i) =>
            `#EXTINF:${s.plan.chunk(i).duration.toFixed(6)},\n../segment/${level.id}/${i}.ts${q}\n`,
        ).join('') +
        '#EXT-X-ENDLIST\n',
    )
  }
  const subtitle = /^subtitle\/(\d+)\.vtt$/.exec(resource)
  if (subtitle)
    return partsCaptions(store, profile, device, sessionId, s, request, Number(subtitle[1]))
  const segment = /^segment\/(\d+)\/(\d+)\.ts$/.exec(resource)
  if (!segment) fail(404, 'Playback resource unavailable.')
  let read: VodRead | undefined,
    handed = false,
    releaseCaptions = () => {}
  try {
    read = admitVodRead(store, s.owner, head)
    checkEncoder(store, s)
    const level =
        s.dto.levels.find((l) => l.id === segment![1]) ?? fail(404, 'This quality is unavailable.'),
      index = Number(segment![2])
    if (!Number.isSafeInteger(index) || index < 0 || index >= s.plan.count)
      fail(404, 'This segment is unavailable.')
    const cut = s.plan.chunk(index),
      member = s.members[cut.part]
    const stream = s.audio === null ? null : s.mapping.audio[s.audio].members[cut.part]
    const fit = geometry(s, member, level)
    const fps = s.dto.frameRate
    const renderInput = {
      path: member.path,
      origin: member.fact.origin,
      transport: member.fact.transport,
      video: member.fact.video.index,
      audio: stream ?? null,
      silence: s.audio !== null && stream === null,
      width: level.width,
      height: level.videoHeight,
      bitrate: level.bitrate,
      level: (internals.h264Level(level.height, fps) / 10).toFixed(1),
      fit,
    }
    // Full immutable identity: membership, timeline, member bytes, part,
    // audio mapping, rung, geometry and caption output. No whole-file, range
    // or other-order key has this shape.
    let key = [
      'episode-parts-cut',
      PARTS_STORAGE_CONTRACT,
      EPISODE_PARTS_CLOCK_VERSION,
      EPISODE_PARTS_RENDER_VERSION,
      member.fact.transport ? VOD_TS_VERSION : 'mp4',
      s.set.id,
      s.set.timeline_digest,
      member.fingerprint,
      cut.part,
      index,
      stream === null ? (s.audio === null ? 'no-audio' : 'silence') : `audio:${stream}`,
      `${level.id}:${level.width}x${level.videoHeight}:${level.bitrate}`,
      fit ? `fit:${fit.width}x${fit.height}+${fit.x}+${fit.y}` : 'scale',
      fps,
    ].join('|')
    let render = () => ({
      ...episodePartRender(s.plan, index, renderInput),
      input: undefined as Buffer | undefined,
    })
    if (s.burnIn !== null) {
      const ref = s.mapping.captions[s.burnIn].members[cut.part]
      if (ref?.kind === 'bitmap') {
        const fact =
          member.fact.bitmap.find((b) => b.index === ref.index) ?? fail(409, SOURCE_CHANGED)
        const held = await internals.pgsTrack(
          store,
          member.ref,
          member.fingerprint,
          ref.index,
          true,
          fact.format,
          fact.canvas,
          internals.bitmapOrigin(fact.format, member.metadata),
        )
        releaseCaptions = held.release
        const track = held.track
        // Loading may have waited for extraction; re-check before any encoding.
        authorized(store, profile, device, sessionId)
        read.check()
        const selection = s.burnInMode ?? 'all'
        // Composed on this member's own source grid; a cut drawing nothing is its Off output.
        if (chunkHasCaptions(track, cut.sourceStart, cut.sourceDuration, selection)) {
          key += `|${internals.bitmapRenderer(fact.format, selection)}:${ref.index}|${BITMAP_FRAME_RENDERER}|${PGS_RENDERER}`
          render = () => {
            const captions =
              chunkCaptions(track, cut.sourceStart, cut.sourceDuration, selection) ??
              fail(409, 'The caption state changed. Reopen playback.')
            return {
              ...episodePartRender(s.plan, index, {
                ...renderInput,
                captions: {
                  overlays: captions.overlays,
                  width: captions.width,
                  height: captions.height,
                },
              }),
              input: captions.atlas,
            }
          }
        }
      }
    }
    const estimate = Math.ceil((((level.bitrate + 128e3) * cut.duration) / 8) * 1.8) + 1048576
    const cache = internals.cache(store),
      admitted = read
    const current = () => {
      admitted.check()
      authorized(store, profile, device, sessionId)
    }
    const signal = AbortSignal.any([request.signal, admitted.signal])
    const entry = await cache.get(
      digest(key),
      'ts',
      estimate,
      (path, signal) => {
        checkEncoder(store, s)
        const work = render()
        return internals
          .processFile(
            'ffmpeg',
            [
              '-hide_banner',
              ...(work.heldPicture === undefined ? ['-loglevel', 'error'] : HELD_PICTURE_LOG_ARGS),
              '-nostdin',
              ...work.args,
              'pipe:1',
            ],
            signal,
            6e4,
            2e6,
            { path, maximum: Math.floor(estimate / 4096) * 4096 },
            work.input,
            heldPictureCheck(work.heldPicture, renderInput.video),
          )
          .then(async () => {
            // Publication gate inside this build's slot and claim: taking
            // another queued slot would deadlock at concurrency one.
            const output = await internals.processFile(
              'ffprobe',
              [
                '-v',
                'error',
                '-protocol_whitelist',
                'file,pipe',
                '-f',
                'mpegts',
                '-select_streams',
                'v:0',
                '-show_frames',
                '-show_entries',
                'frame=best_effort_timestamp',
                '-of',
                'json',
                path,
              ],
              signal,
              15000,
              4e6,
            )
            checkEpisodePartFrames(output, s.plan, index)
          })
      },
      signal,
      internals.sourceOwner(store, member.ref),
      current,
    )
    try {
      current()
    } catch (error) {
      cache.releaseEntry(entry)
      throw error
    }
    handed = true
    const body = await cache.body(entry, head, signal, current, {
      delivered: admitted.delivered,
      closed: admitted.done,
    })
    return new Response(body, {
      headers: {
        ...headers('video/mp2t'),
        'Content-Length': String(entry.size),
        'X-Lantern-Cache': 'derived',
      },
    })
  } finally {
    releaseCaptions()
    if (!handed) read?.done()
  }
}

function checkEncoder(store: Store, s: PartsSession) {
  const now = encoderFor(store, {
    hdr: false,
    burnIn: s.burnIn !== null,
    segment: false,
    parts: true,
  })
  if (!sameEncoder(now, s.encoder)) fail(409, ENCODER_CHANGED)
}

// ----------------------------------------------------------------- captions

const stamp = (value: number) => {
  const ms = Math.max(0, Math.round(value * 1000))
  return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0')}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`
}
/**
 * One logical text caption of the whole episode. Each member's mapped text
 * (an embedded text stream or a catalogued sidecar of that member) is read on
 * that member's own clock, clipped to [0, member duration) and shifted ONCE
 * by the member's exact episode start. No cue crosses a join.
 */
export function mergePartsCaptions(
  pieces: { start: number; duration: number; text: string | null; format: 'srt' | 'vtt' }[],
) {
  const out = ['WEBVTT', '']
  let header = false
  for (const piece of pieces) {
    if (piece.text === null) continue
    const parsed = parseCaptions(piece.text, piece.format)
    if (!header && parsed.header.length) {
      out.push(...parsed.header.flatMap((h) => [h, '']))
      header = true
    }
    for (const cue of parsed.cues) {
      const from = Math.max(0, cue.start),
        to = Math.min(piece.duration, cue.end)
      if (Math.round(to * 1000) <= Math.round(from * 1000)) continue
      const a = piece.start + from,
        b = piece.start + to
      // Millisecond output: never round an end past the following join.
      const end = Math.min(b, Math.floor((piece.start + piece.duration) * 1000) / 1000)
      if (Math.round(end * 1000) <= Math.round(a * 1000)) continue
      out.push(
        `${stamp(a)} --> ${stamp(end)}${cue.settings ? ` ${cue.settings}` : ''}`,
        ...cue.text,
        '',
      )
    }
  }
  return out.join('\n') + '\n'
}

async function partsCaptions(
  store: Store,
  profile: Profile,
  device: string,
  sessionId: string,
  s: PartsSession,
  request: Request,
  logical: number,
) {
  const caption = s.mapping.captions[logical]
  if (!caption || caption.kind !== 'text')
    fail(404, 'This subtitle format requires a different renderer.')
  const read = admitVodRead(store, s.owner, request.method === 'HEAD')
  const current = () => {
    read.check()
    authorized(store, profile, device, sessionId)
  }
  const signal = AbortSignal.any([request.signal, read.signal])
  try {
    const pieces: Parameters<typeof mergePartsCaptions>[0] = []
    for (const [p, ref] of caption.members.entries()) {
      const member = s.members[p],
        clock = s.plan.parts[p]
      if (!ref) {
        pieces.push({ start: clock.start, duration: clock.duration, text: null, format: 'vtt' })
        continue
      }
      if (ref.kind === 'sidecar') {
        const row =
          store.one(
            'SELECT * FROM subtitles WHERE id=? AND file_id=?',
            ref.id,
            member.row.file_id,
          ) ?? fail(409, 'A caption file of this episode changed. Reopen playback.')
        const path = mediaPath(store, row.path)
        const info = await stat(path, { bigint: true })
        if (!info.isFile()) fail(409, 'A caption file of this episode changed. Reopen playback.')
        if (info.size > 2_000_000n) fail(409, 'This caption file is too large to show safely.')
        current()
        const body = await claimedFileBody(
          store,
          [
            memberScope(member.ref),
            {
              kind: 'file',
              id: `subtitle:${row.id}`,
              ...(member.ref.libraryId ? { libraryId: member.ref.libraryId } : {}),
              device: String(info.dev),
              inode: String(info.ino),
            },
          ],
          path,
          info,
          signal,
          () => {
            read.check()
            const now = store.one('SELECT file_id,path FROM subtitles WHERE id=?', row.id)
            if (!now || now.file_id !== row.file_id || now.path !== row.path)
              fail(409, 'A caption file of this episode changed. Reopen playback.')
          },
          null,
        )
        const contents = await new Response(body).text()
        current()
        pieces.push({
          start: clock.start,
          duration: clock.duration,
          text: contents,
          format: /\.srt$/i.test(path) ? 'srt' : 'vtt',
        })
        continue
      }
      if (ref.kind !== 'text') fail(409, SOURCE_CHANGED)
      if (!member.fact.text.some((t) => t.index === ref.index)) fail(409, SOURCE_CHANGED)
      const cache = internals.cache(store),
        estimate = 3145728
      const entry = await cache.get(
        digest(`episode-parts-subtitle-v1|${member.fingerprint}|${ref.index}`),
        'vtt',
        estimate,
        (path, signal) =>
          internals
            .processFile(
              'ffmpeg',
              [
                '-hide_banner',
                '-loglevel',
                'error',
                '-nostdin',
                '-protocol_whitelist',
                'file,pipe',
                '-i',
                member.path,
                '-map',
                `0:${ref.index}`,
                '-vn',
                '-an',
                '-c:s',
                'webvtt',
                '-f',
                'webvtt',
                'pipe:1',
              ],
              signal,
              6e4,
              2e6,
              { path, maximum: Math.floor(estimate / 4096) * 4096 },
            )
            .then(() => {}),
        signal,
        internals.sourceOwner(store, member.ref),
        current,
      )
      let contents: string
      try {
        contents = await readFile(entry.path, 'utf8')
      } finally {
        cache.releaseEntry(entry)
      }
      current()
      pieces.push({ start: clock.start, duration: clock.duration, text: contents, format: 'vtt' })
    }
    current()
    if (request.method !== 'HEAD') read.delivered()
    return new Response(request.method === 'HEAD' ? null : mergePartsCaptions(pieces), {
      headers: headers('text/vtt; charset=utf-8'),
    })
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(409, 'A caption of this episode could not be read. Reopen playback.')
  } finally {
    read.done()
  }
}

// ----------------------------------------------------------------- progress

/**
 * Progress of the complete multipart episode. Requires the grant issued when
 * this profile and device opened this exact source, the total duration, and a
 * history key no other source uses. Completion only at the logical end.
 */
export function savePartsProgress(
  store: Store,
  profile: Profile,
  titleId: string,
  input: {
    itemId: string
    fileId: string
    position: number
    duration: number
    completed: boolean
    sessionKey?: string
    partsId: string
    grant?: string
  },
  device: string | undefined,
  isSegmentKey: (key: string) => boolean,
) {
  ensurePartsSchema(store)
  const set = partsSetById(store, input.partsId)
  const members = set ? partsMembers(store, set.id) : []
  if (
    !set ||
    set.title_id !== titleId ||
    set.episode_id !== input.itemId ||
    members[0]?.file_id !== input.fileId
  )
    fail(404, WRONG_ITEM)
  if (
    !device ||
    !input.grant ||
    !partsGrantFor(store, input.grant, { profileId: profile.id, device, set: set! })
  )
    fail(409, 'This episode’s progress needs the playback that opened it. Reopen playback.')
  const duration = Number((JSON.parse(set!.timeline) as PartsTimeline).duration)
  if (Math.abs(input.duration - duration) > 0.5)
    fail(400, 'This progress does not describe this episode.')
  const position = Math.max(0, Math.min(input.position, duration))
  if (input.completed && position < duration - 3)
    fail(400, 'This episode is completed only at its end.')
  const key = input.sessionKey ?? fail(400, 'Choose a viewing session for this episode.')
  if (isSegmentKey(key)) fail(409, 'This viewing session belongs to another version.')
  store.transaction(() => {
    // BEGIN may wait for another process. Re-read the exact grant with the
    // current clock before writing either progress or viewing history.
    if (!partsGrantFor(store, input.grant!, { profileId: profile.id, device: device!, set: set! }))
      fail(409, 'This episode’s progress needs the playback that opened it. Reopen playback.')
    const bound = viewingParts(store, profile.id, key)
    if (
      (bound && bound !== set!.id) ||
      (!bound &&
        store.one(
          'SELECT 1 FROM viewing_sessions WHERE profile_id=? AND session_key=?',
          profile.id,
          key,
        ))
    )
      fail(409, 'This viewing session belongs to another version.')
    writeProgress(store, profile, titleId, input.itemId, position, duration, input.completed, key)
    if (
      !bound &&
      store.one(
        'SELECT 1 FROM viewing_sessions WHERE profile_id=? AND session_key=?',
        profile.id,
        key,
      )
    )
      store.run(
        'INSERT INTO episode_part_viewings (profile_id,session_key,set_id,title_id,item_id,at) VALUES (?,?,?,?,?,?)',
        profile.id,
        key,
        set!.id,
        titleId,
        input.itemId,
        Date.now(),
      )
    const order =
      store.one(
        'SELECT activity_order FROM progress WHERE profile_id=? AND item_id=?',
        profile.id,
        input.itemId,
      )?.activity_order ?? 0
    store.run(
      `INSERT INTO episode_part_progress (profile_id,set_id,title_id,item_id,position,duration,completed,progress_order,updated_at) VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(profile_id,set_id) DO UPDATE SET position=excluded.position,duration=excluded.duration,completed=excluded.completed,progress_order=excluded.progress_order,updated_at=excluded.updated_at`,
      profile.id,
      set!.id,
      titleId,
      input.itemId,
      position,
      duration,
      input.completed ? 1 : 0,
      order,
      Date.now(),
    )
  })
  return { ok: true as const }
}

/** Diagnostic counts for focused tests; no tokens or physical keys. */
export function partsPlaybackState(store: Store) {
  const r = registries.get(store)
  return {
    sessions: r?.sessions.size ?? 0,
    pending: r?.pending.size ?? 0,
    draining: r ? [...r.draining.keys()].filter((o) => !o.finished).length : 0,
  }
}
