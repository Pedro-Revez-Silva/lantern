import { join } from 'node:path'
import { dvbWholeSource, yuv, type Color, type Cue } from './dvb-media.ts'

/** Shared DVB fixture of the web, Samsung and Android client tests (720x576 at 64:45). */
const S = 90000
const box = (region: number, x: number, y: number, color: Color) => ({
  region,
  x,
  y,
  width: 200,
  height: 60,
  color,
})
/**
 * Stream 3 (eng, titled "English"): red 2–6 s, green 9–13 s. Stream 4 (por,
 * default label): blue 3–12 s. Stream 5: English SubRip. DVB has no forced
 * marks, so Forced captions only is refused for both bitmap tracks.
 */
export const CLIENT_DVB_TRACKS: { cues: Cue[]; title?: string }[] = [
  {
    title: 'English',
    cues: [
      { ticks: 2 * S, boxes: [box(1, 100, 480, 'red')] },
      { ticks: 6 * S, boxes: [] },
      { ticks: 9 * S, boxes: [box(1, 400, 100, 'green')] },
      { ticks: 13 * S, boxes: [] },
    ],
  },
  {
    cues: [
      { ticks: 3 * S, boxes: [box(2, 200, 200, 'blue')] },
      { ticks: 12 * S, boxes: [] },
    ],
  },
]
/** film-dvb (16 s, the tracks above + text) and film-other (8 s, one DVB track). */
export async function dvbClientMedia(directory: string) {
  const a = await dvbWholeSource(join(directory, 'dvb.mkv'), {
    origin: 0,
    seconds: 16,
    sar: '64/45',
    text: true,
    tracks: CLIENT_DVB_TRACKS,
  })
  const b = await dvbWholeSource(join(directory, 'other.mkv'), {
    origin: 0,
    seconds: 8,
    tracks: [
      {
        cues: [
          {
            ticks: S,
            boxes: [{ region: 1, x: 10, y: 10, width: 100, height: 40, color: 'yellow' }],
          },
        ],
      },
    ],
  })
  return { a: a.path, b: b.path }
}
/** 720x576 at 64:45 displays 1024x576: the offered rungs' exact sizes. */
export const DVB_GEOMETRY: Record<number, [number, number]> = {
  144: [256, 144],
  240: [426, 240],
  360: [640, 360],
  480: [852, 480],
  576: [1024, 576],
}
/** Whether the decoded pixel at a coded point is that caption colour (or the grey picture). */
export function dvbPixel(
  at: (x: number, y: number) => [number, number, number],
  color: Color | 'none',
  x = 200,
  y = 510,
) {
  const got = at(x, y)
  const want = color === 'none' ? [128, 128, 128] : yuv(color)
  return got.every((v, i) => Math.abs(v - want[i]) <= 24)
}
