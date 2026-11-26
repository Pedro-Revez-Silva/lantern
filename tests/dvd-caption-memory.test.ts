import { test } from 'node:test'
import assert from 'node:assert/strict'
import { indexDvd } from '../src/server/dvd-captions.ts'

const number = (value: number) => {
  const text = value.toString(16)
  return Buffer.from(text.length % 2 ? '0' + text : text, 'hex')
}
function element(id: number, value: Buffer) {
  let width = 1
  while (value.length >= 2 ** (7 * width) - 1) width++
  const size = Buffer.alloc(width)
  let remaining = value.length
  for (let n = width - 1; n >= 0; n--) {
    size[n] = remaining & 255
    remaining = Math.floor(remaining / 256)
  }
  size[0] |= 1 << (8 - width)
  return Buffer.concat([number(id), size, value])
}
function extracted(commands: number) {
  // One valid 1x2 bitmap, then many repeated colour commands. They do not
  // create extra screens or images, but still require command storage.
  const body = Buffer.concat([
    Buffer.from([4, 0xff, 0xff, 5, 0, 0, 0, 0, 0, 1, 6, 0, 4, 0, 5, 1]),
    Buffer.from(Array.from({ length: commands }, () => [3, 0x11, 0x11]).flat()),
    Buffer.from([0xff]),
  ])
  const spu = Buffer.concat([
    Buffer.alloc(4),
    Buffer.from([0x50, 0x50]),
    Buffer.from([0, 0, 0, 6]),
    body,
  ])
  spu.writeUInt16BE(spu.length, 0)
  spu.writeUInt16BE(6, 2)
  const privateData = Buffer.from(
    'size: 720x576\npalette: ' + Array(16).fill('808080').join(', ') + '\n',
  )
  const tracks = element(
    0x1654ae6b,
    element(
      0xae,
      Buffer.concat([
        element(0xd7, number(1)),
        element(0x83, number(0x11)),
        element(0x86, Buffer.from('S_VOBSUB')),
        element(0x63a2, privateData),
      ]),
    ),
  )
  const cluster = element(
    0x1f43b675,
    Buffer.concat([
      element(0xe7, number(1000)),
      element(0xa3, Buffer.concat([Buffer.from([0x81, 0, 0, 0x80]), spu])),
    ]),
  )
  return Buffer.concat([
    element(0x1a45dfa3, element(0x4282, Buffer.from('matroska'))),
    element(
      0x18538067,
      Buffer.concat([element(0x1549a966, element(0x2ad7b1, number(1000000))), tracks, cluster]),
    ),
  ])
}

test('command-heavy DVD units cannot evade the index budget through repeated invisible controls', () => {
  const data = extracted(3000)
  assert.throws(() => indexDvd(data, data.length + 8192), /index exceeds its memory budget/)
  const valid = indexDvd(data)
  assert.equal(valid.objects.length, 1)
  assert.equal(valid.screens.length, 1)
  const pixels = new Uint8Array(2)
  valid.objects[0].decode!(pixels)
  assert.deepEqual(pixels, new Uint8Array([1, 1]))
})
