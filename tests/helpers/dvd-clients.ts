import {
  DVD_COLOR,
  DVD_PALETTE,
  bt601,
  image,
  type DvdCommand,
  type DvdTrack,
} from './dvd-fixture.ts'

/** Shared DVD fixture of the web and Samsung client tests (720x480 coded canvas). */
const box = image(200, 60, () => 1)
const unit = (
  at: number,
  seconds: number,
  x: number,
  y: number,
  color: number,
  start: 'start' | 'forced',
) => ({
  at,
  images: [box],
  controls: [
    {
      date: 0,
      commands: [
        { type: 'color', values: [0, color, 0, 0] },
        { type: 'alpha', values: [0, 15, 0, 0] },
        { type: 'area', x1: x, x2: x + 199, y1: y, y2: y + 59 },
        { type: 'image', image: 0 },
        { type: start },
      ] as DvdCommand[],
    },
    { date: Math.round((seconds * 90000) / 1024), commands: [{ type: 'stop' }] as DvdCommand[] },
  ],
})
/**
 * Stream 3 (eng, titled "English"): red unit 2–6 s (unforced), green FSTA_DSP
 * unit 9–13 s. Stream 4 (por, default label): blue unit 3–12 s, nothing forced.
 */
export const WEB_DVD_TRACKS: DvdTrack[] = [
  {
    size: { width: 720, height: 480 },
    palette: DVD_PALETTE,
    language: 'eng',
    title: 'English',
    packets: [
      unit(2, 4, 100, 360, DVD_COLOR.red, 'start'),
      unit(9, 4, 400, 100, DVD_COLOR.green, 'forced'),
    ],
  },
  {
    size: { width: 720, height: 480 },
    palette: DVD_PALETTE,
    language: 'por',
    packets: [unit(3, 9, 200, 200, DVD_COLOR.blue, 'start')],
  },
]

/** Whether the decoded pixel at a coded point is that caption colour (or the grey picture). */
export function webDvdPixel(
  at: (x: number, y: number) => [number, number, number],
  color: 'red' | 'green' | 'blue' | 'none',
  x = 200,
  y = 390,
) {
  const got = at(x, y)
  const want = color === 'none' ? [126, 128, 128] : bt601(DVD_PALETTE[DVD_COLOR[color]])
  return got.every((v, i) => Math.abs(v - want[i]) <= 24)
}
