import { fail, type Store, type StoreOptions } from './store.ts'
import type { TvTimeshiftReason } from '../lib/types.ts'

// Opt-in indexed pause/rewind for Lantern's own native MPEG-TS pipelines.
//
// FFmpeg keeps writing its ordinary six-entry live playlists, which ordinary
// viewers and DVR captures read unchanged. With retention enabled FFmpeg no
// longer deletes old segments itself: this index records every complete
// segment of every rendition in order, prunes by window and bytes, and builds
// immutable range snapshots for an entitled viewer. Nothing is written to disk
// except FFmpeg's own outputs; the index lives in memory with its pipeline.
//
// Playback clock: seconds of encoded media since this pipeline produced its
// first segment, summed from the encoder's segment durations. It is not wall
// time, broadcast time or guide time. See docs/live-timeshift.md.

export type TimeshiftOptions = {
  /** `LANTERN_IPTV_TIMESHIFT_MINUTES`: unset/empty/0 is off; 1-30 whole minutes. */
  iptvTimeshiftMinutes?: string
}
export const timeshiftLimits = {
  maxMinutes: 30,
  /** Segments FFmpeg's own deletion would keep after leaving its playlist. */
  liveSlack: 2,
  /** A snapshot never starts closer than this to the newest complete segment. */
  liveGuardSeconds: 4,
  /** Fraction of the pipeline's reservation that retained segments may occupy. */
  budgetFraction: 0.8,
}
export const invalidTimeshiftMessage =
  'LANTERN_IPTV_TIMESHIFT_MINUTES has an unsupported value. Use a whole number of minutes from 0 (off) to 30, then restart Lantern. Pause and rewind stay off until then.'

export function timeshiftSetting(store: Store): { minutes: number; error: string | null } {
  const raw = (store.options as StoreOptions & TimeshiftOptions).iptvTimeshiftMinutes
  if (raw == null || raw.trim() === '') return { minutes: 0, error: null }
  const value = raw.trim()
  if (!/^(?:0|[1-9]\d?)$/.test(value) || Number(value) > timeshiftLimits.maxMinutes)
    return { minutes: 0, error: invalidTimeshiftMessage }
  return { minutes: Number(value), error: null }
}
/** Retention a new pipeline should reserve, in seconds. Invalid or off is 0. */
export const timeshiftSeconds = (store: Store) => timeshiftSetting(store).minutes * 60

type Entry = { seq: number; name: string; duration: number; start: number; bytes: number }
type Rendition = {
  entries: Entry[]
  /** Next expected media sequence number. */
  next: number
  /** End of the last indexed segment on the playback clock. */
  clock: number
  /** First media sequence of the newest FFmpeg playlist seen. */
  floor: number
}
export type TimeshiftSnapshot = {
  start: number
  end: number
  position: number
  live: number
  oldest: number
  clamped: boolean
  playlists: string[]
  names: Set<string>
  /**
   * Seconds by which each served segment's first picture is presented after
   * its first decode timestamp: 0 (or absent) without reordered video. Part
   * of snapshot clock contract 1 (docs/provider-bframes.md).
   */
  presentationDelay?: number
}
const segment = /^seg(\d+)-(\d+)\.ts$/

/** Why an archive owner cannot serve snapshots now; `message` overrides the default text. */
export type TimeshiftBlock = { reason: TvTimeshiftReason; message?: string }
/** Safe admin facts about one pause buffer: no names, paths or addresses. */
export type TimeshiftFacts = {
  state: 'off' | 'capacity' | 'recording' | 'interrupted'
  reservedSeconds: number
  retainedSeconds: number
  retainedBytes: number
}
/**
 * The single archive owner of a live slot: Lantern's native pipeline index or
 * the provider-HLS sampler (docs/provider-hls-timeshift.md). A view belongs
 * to exactly one owner and generation; a new generation never matches.
 */
export interface TimeshiftOwner {
  readonly kind: 'native' | 'provider'
  /** Identity of the index views are built from; null when none exists. */
  readonly generation: object | null
  readonly retainSeconds: number
  /** Reordered provider video only: see TimeshiftSnapshot.presentationDelay. */
  readonly presentationDelay?: number
  block(): TimeshiftBlock | null
  bounds(): { oldest: number; live: number } | null
  snapshot(target: number | 'oldest'): TimeshiftSnapshot
  /** Immutable top-level playlist of a view. */
  master(view: Pick<TimeshiftSnapshot, 'playlists'>): Promise<Buffer>
  /**
   * A retained segment of the given generation. `verify` re-checks the
   * viewer's lease/view entitlement (streamed owners call it on every pull).
   * HEAD may return null after authorization and retention checks.
   */
  segment(
    generation: object,
    name: string,
    verify: () => void,
    head: boolean,
  ): Promise<Buffer | ReadableStream<Uint8Array> | null>
  facts(): TimeshiftFacts
}

export class TimeshiftIndex {
  readonly retainSeconds: number
  /** Monotonic pipeline-unique identity; views from another index never match. */
  readonly identity = Symbol('timeshift')
  state: 'recording' | 'interrupted' = 'recording'
  reason: string | null = null
  revision = 0
  private renditions: Rendition[]
  private independent: boolean
  constructor(playlists: number, retainSeconds: number, independent: boolean) {
    this.retainSeconds = retainSeconds
    this.independent = independent
    this.renditions = Array.from({ length: playlists }, () => ({
      entries: [],
      next: 0,
      clock: 0,
      floor: 0,
    }))
  }
  get renditionCount() {
    return this.renditions.length
  }
  /** Sum of encoder progress across renditions; changes only on a new segment. */
  get progress() {
    let n = 0
    for (const r of this.renditions) n += r.next
    return n
  }
  get bytes() {
    let total = 0
    for (const r of this.renditions) for (const e of r.entries) total += e.bytes
    return total
  }
  interrupt(reason: string) {
    if (this.state === 'interrupted') return
    this.state = 'interrupted'
    this.reason = reason
    this.revision++
  }
  /** Raise the ordinary-live floor from a playlist read through the ordinary path. */
  floorFrom(index: number, text: string) {
    const r = this.renditions[index],
      m = /#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)
    if (r && m) r.floor = Math.max(r.floor, Number(m[1]))
  }
  /**
   * Index one FFmpeg media playlist. Names appear there only after FFmpeg
   * renamed the completed file, so every indexed entry is a whole segment.
   * `size` returns allocated bytes, or null when the file is missing.
   */
  observe(index: number, text: string, size: (name: string) => number | null) {
    const r = this.renditions[index]
    if (!r) return
    let sequence: number | null = null,
      duration: number | null = null,
      k = 0,
      discontinuity = false
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim()
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) sequence = Number(line.slice(22))
      else if (line === '#EXT-X-DISCONTINUITY') discontinuity = true
      else if (line.startsWith('#EXTINF:')) duration = Number.parseFloat(line.slice(8))
      else if (line && !line.startsWith('#')) {
        if (sequence == null || duration == null) return
        const seq = sequence + k++,
          m = segment.exec(line)
        if (
          !m ||
          Number(m[1]) !== index ||
          Number(m[2]) !== seq ||
          !Number.isFinite(duration) ||
          duration <= 0 ||
          duration > 60
        ) {
          this.interrupt('The encoder produced an unexpected segment.')
          return
        }
        if (seq >= r.next) {
          if (discontinuity && this.state === 'recording')
            this.interrupt('The channel timeline changed.')
          if (seq > r.next) {
            // Missed names are recorded so pruning still deletes their files.
            for (let missing = r.next; missing < seq; missing++)
              r.entries.push({
                seq: missing,
                name: `seg${index}-${String(missing).padStart(9, '0')}.ts`,
                duration: 0,
                start: r.clock,
                bytes: 0,
              })
            this.interrupt('Part of the pause buffer was missed.')
          }
          const bytes = size(line)
          if (bytes == null) this.interrupt('A buffered segment is missing.')
          r.entries.push({ seq, name: line, duration, start: r.clock, bytes: bytes ?? 0 })
          r.clock += duration
          r.next = seq + 1
          this.revision++
        }
        duration = null
        discontinuity = false
      }
    }
    if (sequence != null) r.floor = Math.max(r.floor, sequence)
  }
  /** A segment the ordinary short live window may serve (FFmpeg's own semantics). */
  live(name: string) {
    const m = segment.exec(name)
    const r = m ? this.renditions[Number(m[1])] : undefined
    return !!r && Number(m![2]) >= r.floor - timeshiftLimits.liveSlack
  }
  /** Indexed, still-retained entry of a valid recording window. */
  retained(name: string) {
    if (this.state !== 'recording') return null
    const m = segment.exec(name)
    const r = m ? this.renditions[Number(m[1])] : undefined
    if (!r || !r.entries.length) return null
    const seq = Number(m![2]),
      e = r.entries[seq - r.entries[0].seq]
    return e && e.seq === seq && e.name === name ? e : null
  }
  /**
   * Delete segments outside the window or byte budget. The ordinary short
   * live set is never deleted, so ordinary viewers and DVR keep FFmpeg's
   * historical behaviour. Returns deleted names.
   */
  prune(windowSeconds: number, budget: number, unlink: (name: string) => void) {
    const removed: string[] = []
    const window = this.state === 'recording' ? windowSeconds : 0
    const protectedFrom = (r: Rendition) => r.floor - timeshiftLimits.liveSlack
    const drop = (r: Rendition) => {
      const e = r.entries.shift()!
      unlink(e.name)
      removed.push(e.name)
    }
    for (const r of this.renditions)
      while (
        r.entries.length &&
        r.entries[0].seq < protectedFrom(r) &&
        // The retained range never exceeds the configured window.
        r.entries[0].start < r.clock - window - 0.001
      )
        drop(r)
    let total = this.bytes
    while (total > budget) {
      let oldest: Rendition | null = null
      for (const r of this.renditions)
        if (
          r.entries.length &&
          r.entries[0].seq < protectedFrom(r) &&
          (!oldest || r.entries[0].start < oldest.entries[0].start)
        )
          oldest = r
      if (!oldest) break
      total -= oldest.entries[0].bytes
      drop(oldest)
    }
    if (removed.length) this.revision++
    return removed
  }
  /** Available range on the playback clock, aligned across every rendition. */
  bounds(): { oldest: number; live: number } | null {
    if (this.state !== 'recording' || this.renditions.some((r) => !r.entries.length)) return null
    let floor = 0,
      live = Infinity
    for (const r of this.renditions) {
      floor = Math.max(floor, r.entries[0].start)
      live = Math.min(live, r.clock)
    }
    // Snap to a reference video segment start: a keyframe in both modes.
    const first = this.renditions[0].entries.find((e) => e.start >= floor - 0.05)
    if (!first || first.start >= live) return null
    return { oldest: round(first.start), live: round(live) }
  }
  /**
   * An immutable VOD snapshot of the whole current window for every rendition,
   * starting playback at the reference segment containing `target`. Nothing
   * outside the window, and nothing newer than the aligned tail, is listed.
   */
  snapshot(target: number | 'oldest'): TimeshiftSnapshot {
    const bounds =
      this.bounds() ?? fail(409, 'The pause buffer is not ready yet. Try again in a few seconds.')
    const reference = this.renditions[0].entries,
      startable = reference.filter(
        (e) => e.start >= bounds.oldest - 0.001 && e.start + e.duration <= bounds.live + 0.001,
      )
    const guard = Math.max(
      timeshiftLimits.liveGuardSeconds,
      startable.at(-1)?.duration ?? timeshiftLimits.liveGuardSeconds,
    )
    let at = target === 'oldest' ? bounds.oldest : target,
      clamped = false
    if (at < bounds.oldest - 0.001)
      fail(
        410,
        'That point is no longer in the pause buffer. Choose the oldest available point or return to live.',
      )
    if (at > bounds.live - guard) {
      at = bounds.live - guard
      clamped = true
    }
    const chosen = [...startable].reverse().find((e) => e.start <= at + 0.001) ?? startable[0]
    if (!chosen || chosen.start + chosen.duration > bounds.live + 0.001)
      fail(409, 'The pause buffer is not ready yet. Try again in a few seconds.')
    const names = new Set<string>(),
      playlists: string[] = []
    let end = bounds.live
    for (const r of this.renditions) {
      // Each rendition covers the whole window: from the entry that overlaps
      // its start to the aligned tail. Audio may begin slightly earlier.
      const list = r.entries.filter(
        (e) => e.start + e.duration > bounds.oldest + 0.05 && e.start < bounds.live - 0.05,
      )
      if (!list.length) fail(409, 'The pause buffer is not ready yet. Try again in a few seconds.')
      end = Math.min(end, list.at(-1)!.start + list.at(-1)!.duration)
      for (const e of list) names.add(e.name)
      playlists.push(
        [
          '#EXTM3U',
          '#EXT-X-VERSION:3',
          `#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...list.map((e) => e.duration)))}`,
          `#EXT-X-MEDIA-SEQUENCE:${list[0].seq}`,
          '#EXT-X-PLAYLIST-TYPE:VOD',
          ...(this.independent ? ['#EXT-X-INDEPENDENT-SEGMENTS'] : []),
          ...list.flatMap((e) => [`#EXTINF:${e.duration.toFixed(6)},`, e.name]),
          '#EXT-X-ENDLIST',
          '',
        ].join('\n'),
      )
    }
    return {
      start: bounds.oldest,
      end: round(end),
      position: round(chosen.start),
      live: bounds.live,
      oldest: bounds.oldest,
      clamped,
      playlists,
      names,
    }
  }
}
const round = (n: number) => Math.round(n * 1000) / 1000
