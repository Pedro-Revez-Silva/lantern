/** Synthetic RFC 8216 whole-resource encryption, independent of product crypto helpers. */
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { createCipheriv, createHash } from 'node:crypto'
import { join } from 'node:path'
import { tvFixture } from './tv.ts'
import { fmp4Provider, type Fmp4Media } from './provider-fmp4.ts'
import { cacheFiles } from './provider-hls-timeshift.ts'
import { handleRequest } from '../../src/server/http.ts'
import { classifyChannel, refreshTv } from '../../src/server/tv.ts'
import { liveManager, settleLiveStreams } from '../../src/server/tv-sessions.ts'
import type { ProviderTimeshift } from '../../src/server/provider-hls-timeshift.ts'
import { setWatched } from '../../src/server/domain.ts'

export const AES_SEQUENCE = 2 ** 33 + 7
export const publicKey = (kind: 'map' | 'media', n: number) =>
  createHash('sha256').update(`public fMP4 AES fixture ${kind} ${n}`).digest().subarray(0, 16)
export const publicIv = (kind: 'map' | 'media', n: number, implicit = false) => {
  const iv = Buffer.alloc(16, implicit ? 0 : kind === 'map' ? 0x31 : 0x72)
  iv.writeBigUInt64BE(BigInt(implicit ? AES_SEQUENCE + n : n + 1), 8)
  return iv
}
export const encryptResource = (
  bytes: Buffer,
  kind: 'map' | 'media',
  n: number,
  implicit = false,
) => {
  const cipher = createCipheriv('aes-128-cbc', publicKey(kind, n), publicIv(kind, n, implicit))
  return Buffer.concat([cipher.update(bytes), cipher.final()])
}
export async function until(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeout = 20000,
) {
  const end = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() >= end) assert.fail(`Timed out: ${label}`)
    await new Promise((r) => setTimeout(r, 30))
  }
}
export async function encryptedFmp4(
  t: TestContext,
  media: Fmp4Media,
  options: {
    mixed?: boolean
    sameUri?: boolean
    clear?: boolean
    bframes?: boolean
  } = {},
) {
  const f = await tvFixture(t)
  const p = await fmp4Provider(t, { media, sequence: AES_SEQUENCE, window: 16 })
  p.state.frozen = 0
  const mapEncrypted = (n: number) =>
    !options.clear && (!options.mixed || n % 4 === 1 || n % 4 === 2)
  const mediaEncrypted = (n: number) => !options.clear && (!options.mixed || n % 4 < 2)
  const mapName = (n: number) => (options.sameUri ? 'current' : `p${n}`)
  for (let n = 0; n < media.segments.length; n++) p.fmp4.maps.set(mapName(n), media.init)
  const keyPath = (kind: 'map' | 'media', n: number) =>
    `/aes-${kind}/${options.sameUri ? 'current' : n}.bin`
  const keyTag = (kind: 'map' | 'media', n: number, encrypted: boolean) =>
    encrypted
      ? `#EXT-X-KEY:METHOD=AES-128,URI="${keyPath(kind, n)}"${kind === 'map' || n % 2 ? `,IV=0x${publicIv(kind, n).toString('hex')}` : ''}\n`
      : '#EXT-X-KEY:METHOD=NONE\n'
  p.fmp4.playlist = (text) =>
    text
      .replace(/^#EXT-X-MAP:[^\n]*\n/gm, '')
      .replace(/(#EXTINF:[^\n]+\n\/seg\/(\d+)\.ts[^\n]*\n)/g, (block, _all, digits) => {
        const n = Number(digits)
        return (
          keyTag('map', n, mapEncrypted(n)) +
          `#EXT-X-MAP:URI="/init/${mapName(n)}.mp4?token=public-init"\n` +
          keyTag('media', n, mediaEncrypted(n)) +
          block
        )
      })
  p.state.content = (n) =>
    mediaEncrypted(n)
      ? encryptResource(media.segments[n], 'media', n, n % 2 === 0)
      : media.segments[n]
  p.fmp4.mapHook = (_name, _req, res, bytes) => {
    const n = p.state.segmentRequests.at(-1)!
    const body = mapEncrypted(n) ? encryptResource(bytes, 'map', n) : bytes
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(body.length) })
    res.end(body)
    return true
  }
  const original = p.state.resource!
  const keyReads: { kind: 'map' | 'media'; n: number }[] = []
  p.state.resource = (req, res) => {
    const m = /^\/aes-(map|media)\/(current|\d+)\.bin$/.exec(new URL(req.url!, p.origin).pathname)
    if (!m) return original(req, res)
    const kind = m[1] as 'map' | 'media',
      n = m[2] === 'current' ? p.state.segmentRequests.at(-1)! : Number(m[2])
    keyReads.push({ kind, n })
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'private, no-store',
    })
    const key = publicKey(kind, n)
    res.write(key.subarray(0, 7))
    res.end(key.subarray(7))
    return true
  }
  Object.assign(f.store.options, {
    iptvCacheRoot: join(f.root, 'live-cache'),
    iptvCacheBytes: 512 * 1048576,
    iptvTimeshiftMinutes: '1',
    iptvAllowedOrigins: [p.origin],
  })
  f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="guide-family",AES fMP4 fixture\n${p.root()}`
  await refreshTv(f.store, true)
  const channel = String(f.store.one('SELECT id FROM tv_channels WHERE present=1 AND sample=0')!.id)
  classifyChannel(f.store, f.owner, channel, 6)
  f.store.run(
    'INSERT INTO titles(id,name,age_rating) VALUES(?,?,?)',
    'aes-fmp4-protected',
    'Preserved fixture',
    6,
  )
  setWatched(f.store, f.owner, 'aes-fmp4-protected', true)
  const protectedState = () =>
    JSON.stringify(
      [
        'titles',
        'files',
        'progress',
        'viewing_sessions',
        'dvr_recordings',
        'dvr_fragments',
        'favorites',
        'watchlist',
      ].map((name) => f.store.all(`SELECT * FROM ${name} ORDER BY rowid`)),
    )
  const native = protectedState(),
    sourceHashes = [media.init, ...media.segments].map((b) =>
      createHash('sha256').update(b).digest('hex'),
    )
  const get = (path: string, method = 'GET', body?: unknown) =>
    handleRequest(f.store, f.request(path.replace(/^\/api\//, ''), method, body))
  const json = async (path: string, method = 'GET', body?: unknown) => {
    const response = await get(path, method, body),
      value = await response.json()
    assert.equal(response.status, 200, value.error)
    return value
  }
  let lease: { id: string; streamUrl: string }
  const start = async () => {
    lease = await json(`tv/playback/${channel}?clock=1`, 'POST', {})
    const response = await get(lease.streamUrl)
    assert.equal(response.status, 200)
    await response.text()
    return lease
  }
  const archive = () =>
    liveManager(f.store).slots.values().next().value?.archive as ProviderTimeshift | undefined
  const advance = async (n: number) => {
    p.state.frozen = n
    if (options.bframes && n === 0)
      await until(() => {
        if (archive()) assert.ok(archive()!.active, archive()!.message ?? 'active archive')
        return archive()?.lookahead === 1
      }, 'first held B-frame fragment')
    else {
      const local = n - (options.bframes ? 1 : 0)
      await until(async () => {
        if (archive()) assert.ok(archive()!.active, archive()!.message ?? 'active archive')
        return (await cacheFiles(f.store.options.iptvCacheRoot!)).some((file) =>
          file.endsWith(`seg0-${String(local).padStart(9, '0')}.ts`),
        )
      }, `segment ${local} published`)
    }
    assert.ok(archive()?.active, archive()?.message ?? 'active archive')
  }
  const finish = async (alreadyStopped = false) => {
    assert.equal(protectedState(), native)
    assert.deepEqual(
      [media.init, ...media.segments].map((b) => createHash('sha256').update(b).digest('hex')),
      sourceHashes,
    )
    if (!alreadyStopped) await json(`tv/session/${lease.id}`, 'DELETE', {})
    await settleLiveStreams(f.store)
    assert.equal(liveManager(f.store).cache?.reservedBytes ?? 0, 0)
    assert.deepEqual(await cacheFiles(f.store.options.iptvCacheRoot!), [])
  }
  return {
    ...f,
    p,
    media,
    channel,
    keyReads,
    keyPath,
    mapEncrypted,
    mediaEncrypted,
    start,
    get,
    json,
    advance,
    archive,
    finish,
    status: () => json(`tv/timeshift/${lease.id}`),
  }
}
