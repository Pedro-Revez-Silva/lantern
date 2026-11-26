import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { parseProviderMedia } from '../src/server/provider-hls-timeshift.ts'
import { encryptedFmp4, until, publicKey, encryptResource } from './helpers/provider-fmp4-aes.ts'
import {
  aacUnits,
  encodeFmp4,
  syncOffsets,
  withFile,
  type Fmp4Media,
} from './helpers/provider-fmp4.ts'
import { cacheFiles, frameIds, run } from './helpers/provider-hls-timeshift.ts'

let clear: Fmp4Media, reordered: Fmp4Media
before(async () => {
  clear = await encodeFmp4({ seconds: 20, bframes: 0 })
  reordered = await encodeFmp4({ seconds: 20, bframes: 2 })
})

const base = 'https://provider.invalid/live/index.m3u8'
const playlist = (tags: string) =>
  `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:8589934599\n${tags}`

test('fMP4 maps retain their declaring key and explicit IV independently of subsequent segment keys', () => {
  const parsed = parseProviderMedia(
    playlist(
      '#EXT-X-KEY:METHOD=AES-128,URI="map.key",IV=0x1234\n' +
        '#EXT-X-MAP:URI="init.mp4"\n' +
        '#EXT-X-KEY:METHOD=AES-128,URI="media.key"\n#EXTINF:1,\na.m4s\n' +
        '#EXT-X-KEY:METHOD=NONE\n#EXTINF:1,\nb.m4s\n' +
        '#EXT-X-MAP:URI="clear.mp4"\n' +
        '#EXT-X-KEY:METHOD=AES-128,URI="later.key",IV=0xabcd\n#EXTINF:1,\nc.m4s\n',
    ),
    base,
  )
  const [a, b, c] = parsed.segments
  assert.equal(a.encryption?.uri, 'https://provider.invalid/live/media.key')
  assert.equal(a.encryption?.iv, null)
  assert.equal(a.map?.encryption?.uri, 'https://provider.invalid/live/map.key')
  assert.equal(a.map?.encryption?.iv, '00000000000000000000000000001234')
  assert.deepEqual(b.map, a.map, 'NONE changes media encryption, not a previously declared map')
  assert.equal(b.encryption, undefined)
  assert.equal(c.map?.encryption, undefined, 'a clear map stays clear after a later media key')
  assert.equal(c.encryption?.iv, '0000000000000000000000000000abcd')
  assert.equal(a.seq, 8589934599)
})

test('encrypted maps require an explicit IV at their own declaration', () => {
  assert.throws(
    () =>
      parseProviderMedia(
        playlist(
          '#EXT-X-KEY:METHOD=AES-128,URI="map.key"\n#EXT-X-MAP:URI="init.mp4"\n' +
            '#EXT-X-KEY:METHOD=AES-128,URI="media.key",IV=0x1\n#EXTINF:1,\na.m4s\n',
        ),
        base,
      ),
    /initialization.*explicit.*IV/,
  )
})

const urls = (text: string) => text.split('\n').filter((line) => line.startsWith('/api/'))
async function snapshot(
  s: Awaited<ReturnType<typeof encryptedFmp4>>,
  lease: { id: string },
  tag: string,
) {
  const view = await s.json(`tv/timeshift/${lease.id}`, 'POST', { oldest: true })
  const response = await s.get(view.streamUrl)
  assert.equal(response.status, 200)
  const text = await response.text()
  assert.doesNotMatch(text, /EXT-X-MAP|EXT-X-KEY|aes-|init\/|127\.0\.0\.1|public-init/)
  const segments: Buffer[] = []
  for (const url of urls(text)) {
    const r = await s.get(url)
    assert.equal(r.status, 200)
    segments.push(Buffer.from(await r.arrayBuffer()))
  }
  const path = join(s.root, `${tag}.ts`)
  await writeFile(path, Buffer.concat(segments))
  assert.deepEqual(
    await frameIds(path),
    Array.from({ length: segments.length * 25 }, (_, k) => k),
  )
  const audio = await aacUnits(path)
  const original = await withFile(
    'source.mp4',
    Buffer.concat([s.media.init, ...s.media.segments]),
    aacUnits,
  )
  const start = original.indexOf(audio[0])
  assert.ok(start >= 0)
  assert.deepEqual(
    audio,
    original.slice(start, start + audio.length),
    'AAC units are a consecutive source run',
  )
  for (const point of await syncOffsets(path, 25)) assert.ok(Math.abs(point.offset) < 0.002)
  return segments
}

test('AES fMP4 rotates independent map/media keys and clear resets; decoded snapshots equal the clear-source control', async (t) => {
  for (const bframes of [false, true])
    await t.test(
      bframes ? 'B-frame same-address rotation' : 'mixed clear/encrypted resources',
      async (t) => {
        const media = bframes ? reordered : clear
        const s = await encryptedFmp4(t, media, { mixed: !bframes, sameUri: bframes, bframes })
        // Exactly 64 KiB of valid init data needs a complete extra padding block.
        if (!bframes) {
          const free = Buffer.alloc(65536 - media.init.length)
          free.writeUInt32BE(free.length)
          free.write('free', 4, 'latin1')
          s.p.fmp4.maps.set('p1', Buffer.concat([media.init, free]))
        }
        const lease = await s.start()
        for (let n = 0; n <= 10; n++) await s.advance(n)
        assert.equal((await s.status()).available, true)
        const encrypted = await snapshot(s, lease, 'encrypted')
        const expected = Array.from({ length: 11 }, (_, n) => [
          ...(s.mediaEncrypted(n) ? [{ kind: 'media', n }] : []),
          ...(s.mapEncrypted(n) ? [{ kind: 'map', n }] : []),
        ]).flat()
        assert.deepEqual(
          s.keyReads,
          expected,
          'fresh independent keys for every encrypted resource',
        )
        const database = JSON.stringify(
          s.store
            .all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
            .map(({ name }) =>
              s.store.all(`SELECT * FROM "${String(name).replaceAll('"', '""')}"`),
            ),
        )
        assert.doesNotMatch(
          database,
          /aes-map|aes-media|\/init\/p\d+\.mp4/,
          'private resource declarations never enter SQLite',
        )
        for (const file of await cacheFiles(s.store.options.iptvCacheRoot!)) {
          assert.match(file, /\/seg0-\d+\.ts$/)
          const bytes = await readFile(join(s.store.options.iptvCacheRoot!, file))
          assert.ok(!bytes.includes(media.init), 'provider init is never cached')
          for (const { kind, n } of expected)
            assert.ok(!bytes.includes(publicKey(kind as 'map' | 'media', n)))
        }
        await s.finish()
        const control = await encryptedFmp4(t, media, { clear: true, bframes })
        const plainLease = await control.start()
        for (let n = 0; n <= 10; n++) await control.advance(n)
        const plain = await snapshot(control, plainLease, 'plain')
        const hashes = (segments: Buffer[]) =>
          segments.map((b) => createHash('sha256').update(b).digest('hex'))
        assert.deepEqual(
          hashes(encrypted),
          hashes(plain),
          'encryption changes no normalized media bytes',
        )
        await control.finish()
      },
    )
})

test('a previously seen map cannot be relabelled with another key or IV', async (t) => {
  for (const field of ['key', 'iv'])
    await t.test(field, async (t) => {
      const s = await encryptedFmp4(t, clear)
      await s.start()
      await s.advance(0)
      const original = s.p.fmp4.playlist!
      s.p.fmp4.playlist = (text) => {
        const value = original(text)
        return field === 'key'
          ? value.replace('/aes-map/0.bin', '/aes-map/999.bin')
          : value.replace(/(URI="\/aes-map\/0.bin",IV=0x)[a-f0-9]+/, '$1ff')
      }
      await until(
        () => s.archive()?.state === 'interrupted',
        'map declaration change is refused',
        5000,
      )
      assert.match(s.archive()!.message!, /changed/)
      assert.ok(!s.keyReads.some((r) => r.n === 999))
      await s.finish()
    })
})

test('encrypted initialization padding and ciphertext bounds refuse before any MP4 decoder or key read', async (t) => {
  for (const kind of ['partial-block', 'bad-padding', 'too-large', 'unsupported-init'])
    await t.test(kind, async (t) => {
      const s = await encryptedFmp4(t, clear)
      const bin = join(s.root, 'probe-bin'),
        log = join(bin, 'runs')
      await mkdir(bin)
      const real = (await run('sh', ['-c', 'command -v ffprobe'])).stdout.trim()
      await writeFile(
        join(bin, 'ffprobe'),
        `#!/bin/sh\necho run >> '${log}'\nexec '${real}' "$@"\n`,
        { mode: 0o755 },
      )
      const path = process.env.PATH
      t.after(() => {
        process.env.PATH = path
      })
      process.env.PATH = `${bin}:${path}`
      s.p.fmp4.mapHook = (_name, _req, res, bytes) => {
        let body = encryptResource(bytes, 'map', 0)
        if (kind === 'unsupported-init') {
          const changed = Buffer.from(bytes)
          changed.write('encv', changed.indexOf('avc1'), 'latin1')
          body = encryptResource(changed, 'map', 0)
        }
        if (kind === 'partial-block') body = body.subarray(0, body.length - 1)
        if (kind === 'bad-padding') body[body.length - 17] ^= 16 - (bytes.length % 16)
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Length': kind === 'too-large' ? String(8 * 1048576) : String(body.length),
        })
        res.end(body)
        return true
      }
      await s.start()
      await until(() => !!s.archive() && !s.archive()!.active, 'invalid map refused')
      assert.equal(s.archive()!.diagnostics.entries, 0)
      assert.equal(await readFile(log, 'utf8').catch(() => ''), '', 'no MP4 demux or decode ran')
      if (kind === 'partial-block' || kind === 'too-large')
        assert.ok(
          !s.keyReads.some((r) => r.kind === 'map'),
          'invalid ciphertext rejected before key fetch',
        )
      assert.doesNotMatch(s.archive()!.message!, /aes-map|127\.0\.0\.1|Error:|OpenSSL/i)
      await s.finish()
    })
})

test('stopping or restricting the last viewer cancels a held initialization-key read without publishing', async (t) => {
  for (const action of ['stop', 'restrict'])
    await t.test(action, async (t) => {
      const s = await encryptedFmp4(t, clear)
      const resource = s.p.state.resource!
      let held = false,
        closed = false
      s.p.state.resource = (req, res) => {
        if (!req.url!.startsWith('/aes-map/0.bin')) return resource(req, res)
        held = true
        res.on('close', () => {
          closed = true
        })
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '16' })
        res.write(publicKey('map', 0).subarray(0, 7))
        return true // The rest of this private fixture's key never arrives.
      }
      const lease = await s.start()
      await until(() => held, 'map key is held')
      assert.equal(s.archive()!.diagnostics.entries, 0)
      if (action === 'stop') await s.json(`tv/session/${lease.id}`, 'DELETE', {})
      else s.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', s.owner.id)
      await until(() => closed && !s.archive()?.active, 'held key request cancelled')
      await s.finish(action === 'stop')
    })
})

test('an initialization key HTTP failure is an interrupted read, not an unsupported format', async (t) => {
  const s = await encryptedFmp4(t, clear)
  const resource = s.p.state.resource!
  s.p.state.resource = (req, res) => {
    if (!req.url!.startsWith('/aes-map/0.bin')) return resource(req, res)
    res.writeHead(503)
    res.end('generated outage')
    return true
  }
  await s.start()
  await until(() => !!s.archive() && !s.archive()!.active, 'map key outage refused')
  assert.equal(s.archive()!.state, 'interrupted')
  assert.match(s.archive()!.message!, /could not be read/)
  assert.doesNotMatch(s.archive()!.message!, /16 bytes|aes-map|127\.0\.0\.1/)
  await s.finish()
})
