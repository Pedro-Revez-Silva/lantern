import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseTorrent } from '../src/server/torrent-identity.ts'
import { buildTorrent, type BValue } from './helpers/bittorrent-v2.ts'

const content = (size: number, seed = 1) => {
  const b = Buffer.alloc(size)
  for (let i = 0; i < size; i++) b[i] = (i * 31 + seed * 7) & 255
  return b
}
const files = [
  { path: 'video.mp4', content: content(40000) },
  { path: 'extras/readme.txt', content: content(30, 2) },
]

test('multi-file v2 trees are rooted at the torrent name, as libtorrent 2.0 reads them', () => {
  // The layout libtorrent create_torrent writes (and libtorrent 2.0.13 accepted in the
  // isolated Deluge acceptance run): tree keys are relative to the torrent directory.
  const hybrid = buildTorrent('hybrid', files, { name: 'payload' })
  const parsed = parseTorrent(hybrid.bytes)
  assert.equal(parsed.version, 'hybrid')
  assert.deepEqual([parsed.identity.v1, parsed.identity.v2], [hybrid.v1, hybrid.v2])
  assert.deepEqual(
    parsed.files.map((f) => f.path.join('/')),
    ['payload/extras/readme.txt', 'payload/video.mp4'],
  )
  const v2 = parseTorrent(buildTorrent('v2', files, { name: 'payload' }).bytes)
  assert.deepEqual(
    v2.files.map((f) => f.path.join('/')),
    ['payload/extras/readme.txt', 'payload/video.mp4'],
  )
  // Single-file torrents keep the file name itself as the path.
  const single = parseTorrent(
    buildTorrent('hybrid', [{ path: 'Sintel.2010.mkv', content: content(40000) }]).bytes,
  )
  assert.deepEqual(
    single.files.map((f) => f.path.join('/')),
    ['Sintel.2010.mkv'],
  )
})

test('a hybrid whose tree repeats the torrent name is inconsistent, as libtorrent rejects it', () => {
  // libtorrent: "the v1 and v2 file metadata does not match" (torrent_inconsistent_files).
  const nested = buildTorrent('hybrid', files, {
    name: 'payload',
    mutateInfo: (info) => (info['file tree'] = { payload: info['file tree'] as BValue }),
  })
  assert.throws(() => parseTorrent(nested.bytes), /hybrid v1 and v2 file descriptions differ/)
})
