/**
 * Cache, remux and PGS source ownership (docs/playback-ownership.md) with the
 * production handler, real SQLite, actual FFmpeg/FFprobe outputs and decoded
 * media. A PATH stand-in that leaves a descendant holding FFmpeg's output
 * exercises inherited-output close ordering, not codec behaviour.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs, { type FileHandle } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { digest } from '../src/server/store.ts'
import { active, selectProfile } from '../src/server/domain.ts'
import { playbackStats, startPlayback, withProcessingSlot } from '../src/server/playback.ts'
import { vodOwnershipState } from '../src/server/vod-ownership.ts'
import type { PlaybackSession } from '../src/lib/types.ts'
import { snapshot, sha256 } from './helpers/file-bindings.ts'
import { withPath } from './helpers/source-claims.ts'
import {
  bytes,
  decodedFrames,
  gate,
  sleep,
  turn,
  until,
  vodFixture,
  type VodFixture,
} from './helpers/vod-ownership.ts'

const direct = (f: VodFixture, body: Record<string, unknown> = {}, device: 0 | 1 = 0) =>
  startPlayback(f.store, active(f.store, f.devices[device].token), f.devices[device].token, {
    fileId: 'film-file',
    mode: 'auto',
    ...body,
  } as Parameters<typeof startPlayback>[3])
const segment = (s: PlaybackSession, profile = 'viewer', index = 0, level = s.levels[0].id) =>
  `playback/${s.id}/segment/${level}/${index}.ts?profile=${profile}`
/** FFmpeg behind a stand-in whose descendant keeps only its stdout open for `holdMs`. */
async function lingeringFfmpeg(root: string, holdMs: number) {
  const real = execFileSync('sh', ['-c', 'command -v ffmpeg']).toString().trim()
  const bin = join(root, 'lingering-ffmpeg')
  await fs.mkdir(bin, { recursive: true })
  await fs.writeFile(
    join(bin, 'ffmpeg'),
    // Only stdout is inherited: stderr closes with FFmpeg, so the hold is the output's.
    `#!/bin/sh\n(sleep ${holdMs / 1000}) 2>/dev/null &\nexec "${real}" "$@"\n`,
  )
  await fs.chmod(join(bin, 'ffmpeg'), 0o755)
  return bin
}
/** FFmpeg delayed only for PGS extraction (`-f sup`), recording each start. */
async function slowExtraction(root: string, delaySeconds: number) {
  const real = execFileSync('sh', ['-c', 'command -v ffmpeg']).toString().trim()
  const bin = join(root, 'slow-sup'),
    log = join(root, 'sup-starts.log')
  await fs.mkdir(bin, { recursive: true })
  await fs.writeFile(log, '')
  await fs.writeFile(
    join(bin, 'ffmpeg'),
    `#!/bin/sh\ncase "$*" in *"-f sup"*) echo start >> "${log}"; sleep ${delaySeconds};; esac\nexec "${real}" "$@"\n`,
  )
  await fs.chmod(join(bin, 'ffmpeg'), 0o755)
  return {
    bin,
    starts: async () => (await fs.readFile(log, 'utf8')).split('\n').filter(Boolean).length,
  }
}

test('a shared build survives its creator being revoked while queued; its own claim spans the slot wait', async (t) => {
  const f = await vodFixture(t, { concurrency: 1 })
  await selectProfile(f.store, f.devices[1].token, 'other')
  const creator = await direct(f)
  const follower = await direct(f, {}, 1)
  await f.own(creator)
  await f.own(follower, 1)
  const before = snapshot(f.store),
    hash = await sha256(f.path)
  const slot = gate()
  const held = withProcessingSlot(f.store, () => slot.promise)
  try {
    const first = f.request(segment(creator, 'viewer', 1))
    await until(() => playbackStats(f.store).queued === 1, 15000, 'queued work')
    assert.equal(f.claims('cache'), 1, 'shared work owns its source before the slot')
    const second = f.request(segment(follower, 'other', 1), { device: 1, profile: 'other' })
    await sleep(50)
    assert.equal(playbackStats(f.store).queued, 1, 'the follower joined the same work')
    // Only the creator loses access while it waits.
    f.store.run("UPDATE profiles SET age_limit=6 WHERE id='viewer'")
    slot.resolve()
    await held
    const refused = await first
    assert.ok([404, 409].includes(refused.status), `creator: ${refused.status}`)
    await refused.arrayBuffer()
    const served = await second
    assert.equal(served.status, 200, await served.clone().text())
    const body = await bytes(served)
    assert.ok((await decodedFrames(body, 'mpegts')) > 0, 'the follower decodes real frames')
    assert.equal(playbackStats(f.store).renders, 1)
    const cached = await f.cacheFiles()
    assert.equal(cached.length, 1)
    assert.deepEqual(
      await fs.readFile(join(f.cacheRoot, cached[0])),
      body,
      'the follower receives the shared published bytes',
    )
    await until(() => f.claims('cache') === 0, 5000, 'build claim release')
  } finally {
    slot.resolve()
  }
  f.store.run("UPDATE profiles SET age_limit=16 WHERE id='viewer'")
  assert.deepEqual(snapshot(f.store), before)
  assert.equal(await sha256(f.path), hash)
})

test('the last subscriber leaving stops queued and running builds; ownership waits for actual output close', async (t) => {
  await t.test('queued', async (t) => {
    const f = await vodFixture(t, { concurrency: 1 })
    const s = await direct(f)
    await f.own(s)
    const slot = gate()
    const held = withProcessingSlot(f.store, () => slot.promise)
    const abort = new AbortController()
    const pending = f.request(segment(s), { signal: abort.signal })
    await until(() => playbackStats(f.store).queued === 1, 15000, 'queued')
    assert.equal(f.claims('cache'), 1)
    abort.abort()
    const response = await pending
    assert.equal(response.status, 499)
    await until(() => f.claims('cache') === 0, 5000, 'queued claim release')
    slot.resolve()
    await held
    assert.equal(playbackStats(f.store).renders, 0)
    assert.deepEqual(await f.cacheFiles(), [])
  })
  await t.test('running, stopped by a verified stop', async (t) => {
    const f = await vodFixture(t)
    const bin = await lingeringFfmpeg(f.root, 1200)
    await withPath(bin, async () => {
      const s = await direct(f)
      await f.own(s)
      const pending = f.request(segment(s, 'viewer', 1))
      await until(
        async () => (await fs.readdir(f.cacheRoot)).some((n) => n.startsWith('.part-')),
        15000,
        'a running encoder',
      )
      assert.equal((await f.stop(s)).status, 200)
      const response = await pending
      assert.ok([404, 499].includes(response.status), `stopped: ${response.status}`)
      await sleep(400)
      assert.equal(f.claims('cache'), 1, 'killed, but its inherited output is still open')
      assert.equal(f.fenced(), true)
      await until(() => f.claims() === 0, 10000, 'actual close')
      assert.equal(playbackStats(f.store).active, 0)
      assert.equal(
        (await fs.readdir(f.cacheRoot)).filter((n) => n.startsWith('.part-')).length,
        0,
        'the partial output was cleaned up',
      )
      assert.equal(playbackStats(f.store).renders, 0)
    })
  })
})

test('a cache hit holds its session through actual descriptor close, reads only on demand, and discards revoked bytes', async (t) => {
  const f = await vodFixture(t)
  f.store.run("INSERT INTO titles (id,name,kind,age_rating) VALUES ('moved','Moved','movie',12)")
  const s = await direct(f)
  await f.own(s)
  const built = await bytes(await f.request(segment(s)))
  assert.ok(built.length > 65536, 'more than one bounded chunk')
  let reads = 0
  const closeFinish = gate(),
    closeStarted = gate()
  let handle: FileHandle | undefined,
    gateClose = false
  const open = fs.open
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const file = await open(...args)
    if (String(args[0]).startsWith(f.cacheRoot)) {
      handle = file
      const read = file.read,
        close = file.close
      t.mock.method(file, 'read', function (...a: Parameters<FileHandle['read']>) {
        reads++
        return read.apply(file, a)
      })
      t.mock.method(file, 'close', async () => {
        if (gateClose) {
          closeStarted.resolve()
          await closeFinish.promise
        }
        return close.call(file)
      })
    }
    return file
  })
  await t.test('per-pull revocation', async () => {
    const hit = await f.request(segment(s))
    assert.equal(hit.headers.get('x-lantern-cache'), 'derived')
    await turn()
    assert.equal(reads, 0, 'no read without demand')
    const reader = hit.body!.getReader()
    const first = await reader.read()
    assert.deepEqual(Buffer.from(first.value!), built.subarray(0, 65536))
    await turn()
    assert.equal(reads, 1, 'no read-ahead')
    f.peer.run("UPDATE files SET title_id='moved' WHERE id='film-file'")
    await assert.rejects(reader.read())
    assert.equal(reads, 1, 'revoked: nothing further was read or delivered')
    await until(() => handle?.fd === -1, 5000, 'close')
    f.peer.run("UPDATE files SET title_id='film' WHERE id='film-file'")
  })
  await t.test('stop drains an open body before release', async () => {
    gateClose = true
    const hit = await f.request(segment(s))
    const reader = hit.body!.getReader()
    await reader.read()
    assert.equal((await f.stop(s)).status, 200)
    await assert.rejects(reader.read())
    await closeStarted.promise
    await sleep(100)
    assert.equal(f.claims('playback'), 1, 'the stopped session waits for the descriptor')
    assert.equal(vodOwnershipState(f.store).reads, 1)
    closeFinish.resolve()
    await until(() => f.claims() === 0, 5000, 'release')
    assert.equal(f.fenced(), false)
  })
})

test('remux holds its source, slot and session after cancellation until the child and its output close', async (t) => {
  const f = await vodFixture(t)
  const r = await direct(f, { mode: 'remux' })
  await f.own(r)
  const whole = await bytes(await f.request(f.media(r.url)))
  assert.ok((await decodedFrames(whole, 'mp4')) > 200, 'a complete decodable remux')
  const bin = await lingeringFfmpeg(f.root, 1200)
  await withPath(bin, async () => {
    const response = await f.request(f.media(r.url))
    const reader = response.body!.getReader()
    assert.equal((await reader.read()).done, false)
    assert.equal(playbackStats(f.store).active, 1)
    assert.equal(f.claims('cache'), 1)
    await reader.cancel()
    await sleep(400)
    assert.equal(playbackStats(f.store).active, 1, 'the slot is held until close')
    assert.equal(f.claims('cache'), 1, 'its own source claim too')
    assert.equal(vodOwnershipState(f.store).reads, 1, 'and the session read')
    await until(() => f.claims('cache') === 0, 10000, 'child close')
    assert.equal(playbackStats(f.store).active, 0)
    assert.equal(vodOwnershipState(f.store).reads, 0)
    assert.equal(f.claims('playback'), 1, 'the live session itself stays owned')
  })
  assert.equal((await f.stop(r)).status, 200)
  await until(() => f.claims() === 0, 5000, 'release')
})

test('PGS extraction keeps its own source claim after its requester is refused, and is reused', async (t) => {
  const f = await vodFixture(t)
  await selectProfile(f.store, f.devices[1].token, 'other')
  const slow = await slowExtraction(f.root, 1)
  await withPath(slow.bin, async () => {
    const pending = direct(f, { burnInSubtitleTrack: 3 })
    await until(async () => (await slow.starts()) === 1, 15000, 'extraction start')
    assert.equal(f.claims('cache') >= 1, true, 'the extraction owns its source')
    assert.equal(f.claims('playback'), 1, 'and the start its own')
    // The requester's profile changes during extraction: its start is refused.
    await selectProfile(f.store, f.devices[0].token, 'other')
    await assert.rejects(pending, /active profile changed/)
    await until(() => f.claims() === 0, 5000, 'settled')
    const reused = await direct(f, { burnInSubtitleTrack: 3 }, 1)
    assert.equal(reused.burnInSubtitleTrack, 3)
    assert.equal(await slow.starts(), 1, 'the published extraction is reused')
    const supKey = (await f.cacheFiles()).filter((n) => n.endsWith('.sup'))
    const info = statSync(realpathSync(f.path))
    const fingerprint = digest(
      `${realpathSync(f.path)}|${info.dev}|${info.ino}|${info.size}|${info.mtimeMs}`,
    )
    assert.deepEqual(supKey, [`${digest(`pgs-track-v1|${fingerprint}|3`)}.sup`], 'unchanged key')
    await f.own(reused, 1)
    const served = await f.request(segment(reused, 'other', 0), { device: 1, profile: 'other' })
    assert.equal(served.status, 200)
    assert.ok((await decodedFrames(await bytes(served), 'mpegts')) > 0)
  })
})
