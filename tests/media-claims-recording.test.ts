import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Store, HttpError, id, digest } from '../src/server/store.ts'
import { acquireMediaClaim, mediaClaimConflict } from '../src/server/media-claims.ts'
import { ARCHIVE_MEDIA_SCOPE } from '../src/server/archive-claims.ts'
import { recordingStorage } from '../src/server/dvr-storage.ts'
import { DvrWorker } from '../src/server/dvr.ts'
import { recordingConfigurationKey, refreshTv } from '../src/server/tv.ts'
import {
  createRecordingEdit,
  previewRecordingEdit,
  recordingEditJob,
  setDvrEditHooks,
  settleDvrEdits,
} from '../src/server/dvr-edits.ts'
import { tvFixture } from './helpers/tv.ts'
import { capturedFixture, frameNumbers, generateSource, waitFor } from './helpers/dvr-edits.ts'

const busy = (e: unknown) => e instanceof HttpError && e.status === 409
const protectedRows = (store: Store) =>
  digest(
    JSON.stringify(
      [
        'titles',
        'files',
        'progress',
        'viewing_sessions',
        'interests',
        'request_events',
        'dvr_progress',
      ].map((table) => store.all(`SELECT * FROM ${table} ORDER BY rowid`)),
    ),
  )

test('asset publication pins survive put completion, deduplication and competing connections until reference publication', async (t) => {
  const f = await tvFixture(t, true)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  const peer = new Store(f.path, f.store.options)
  t.after(() => peer.close())
  const storage = recordingStorage(f.store),
    bytes = Buffer.from('generated-publication-fixture')
  const first = await storage.putHeld(bytes, 'capture'),
    second = await storage.putHeld(bytes, 'trim')
  const target = { kind: 'asset' as const, id: first.hash }
  try {
    assert.equal(first.hash, second.hash)
    assert.equal(
      mediaClaimConflict(peer, 'lifecycle', [target]),
      true,
      'put finished, reference still pending',
    )
    assert.throws(() => acquireMediaClaim(peer, 'lifecycle', [target]), busy)
    assert.throws(() => acquireMediaClaim(peer, 'lifecycle', [ARCHIVE_MEDIA_SCOPE]), busy)
    first.release()
    assert.equal(
      mediaClaimConflict(peer, 'lifecycle', [target]),
      true,
      'the other publisher still owns a pin',
    )
    second.check()
    second.release()
    const archive = acquireMediaClaim(peer, 'lifecycle', [ARCHIVE_MEDIA_SCOPE])
    try {
      await assert.rejects(storage.get(first.hash), busy)
      await assert.rejects(storage.put(bytes), busy)
    } finally {
      archive.release()
    }
    const cleanup = acquireMediaClaim(peer, 'lifecycle', [target])
    try {
      await assert.rejects(storage.get(first.hash), busy)
      await assert.rejects(storage.put(bytes), busy)
    } finally {
      cleanup.release()
    }
    assert.deepEqual(await storage.get(first.hash), bytes)
    assert.deepEqual(await readFile(join(f.root, 'archive', 'assets', first.hash + '.bin')), bytes)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
  } finally {
    first.release()
    second.release()
  }
})

test('cancellation after staging releases the archive quota for another publication', async (t) => {
  const f = await tvFixture(t, true)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  f.store.options.recordingsBytes = 8192
  const storage = recordingStorage(f.store)
  const first = Buffer.from('published fragment')
  await storage.put(first)
  const before = await storage.usage()
  const staging = join(storage.root, 'staging')
  const cancelled = new Error('publication cancelled')
  const abandoned = Buffer.from('cancelled fragment')
  const hash = digest(abandoned.toString('base64'))
  await assert.rejects(
    storage['write'](abandoned, hash, () => {
      if (readdirSync(staging).length > 0) throw cancelled
    }),
    (error) => error === cancelled,
  )
  assert.deepEqual(readdirSync(staging), [])
  assert.deepEqual(await storage.usage(), before)
  const replacement = Buffer.from('replacement fragment')
  assert.deepEqual(await storage.get(await storage.put(replacement)), replacement)
})

test('a lost asset pin cannot validate a reference even though the bytes were already written', async (t) => {
  const f = await tvFixture(t, true)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  const storage = recordingStorage(f.store),
    bytes = Buffer.from('generated-lost-publication')
  const ticket = await storage.putHeld(bytes, 'capture')
  f.store.run(
    "DELETE FROM media_claims WHERE id IN (SELECT claim_id FROM media_claim_resources WHERE scope='asset' AND target_id=?)",
    ticket.hash,
  )
  assert.throws(ticket.check, busy)
  assert.deepEqual(await readFile(join(f.root, 'archive', 'assets', ticket.hash + '.bin')), bytes)
  assert.equal(ticket.release(), true)
})

test(
  'the actual capture worker respects maintenance before provider open and refuses publication after losing ownership',
  { timeout: 60000 },
  async (t) => {
    const f = await tvFixture(t, true)
    f.store.options.recordingsRoot = join(f.root, 'archive')
    f.store.options.iptvGuide = undefined
    const source = await generateSource(join(f.root, 'generated'), { muxed: true, seconds: 8 })
    for (const [name, bytes] of source.files)
      if (name !== 'master.m3u8') f.state.resources.set('/' + name, bytes)
    f.state.resources.set('/media.m3u8', source.files.get('p0.m3u8')!)
    await refreshTv(f.store, true)
    const peer = new Store(f.path, f.store.options),
      worker = new DvrWorker(f.store)
    t.after(() => peer.close())
    const schedule = () => {
      const recording = id(),
        now = Date.now()
      f.store.run(
        `INSERT INTO dvr_recordings(id,profile_id,channel_id,title,starts_at,ends_at,age_rating,source_key,state,created_at,updated_at)
      VALUES (?,?,?,'Synthetic recording',?,?,6,?,'scheduled',?,?)`,
        recording,
        f.owner.id,
        f.channel.id,
        now - 1000,
        now + 60000,
        recordingConfigurationKey(f.store, f.channel.id),
        now,
        now,
      )
      return recording
    }
    const recording = schedule(),
      target = { kind: 'recording' as const, id: recording }
    const before = protectedRows(f.store),
      requests = f.state.requests.length
    const maintenance = acquireMediaClaim(peer, 'lifecycle', [target])
    try {
      await worker.tick()
    } finally {
      maintenance.release()
    }
    assert.equal(
      f.store.one('SELECT state FROM dvr_recordings WHERE id=?', recording)!.state,
      'scheduled',
    )
    assert.equal(f.state.requests.length, requests, 'no provider open while the source is held')
    f.store.run('UPDATE dvr_recordings SET retry_at=0 WHERE id=?', recording)
    let release: () => void = () => {},
      entered = false
    const gate = new Promise<void>((done) => {
      release = done
    })
    f.state.beforeManifest = async () => {
      entered = true
      await gate
    }
    try {
      await worker.tick()
      await waitFor(() => entered, 10000, 'capture root request')
      assert.equal(mediaClaimConflict(peer, 'lifecycle', [target]), true)
      assert.throws(() => acquireMediaClaim(peer, 'lifecycle', [target]), busy)
      // Models an explicit restore/loss of this old worker, not TTL-based pruning.
      peer.run(
        "DELETE FROM media_claims WHERE id IN (SELECT claim_id FROM media_claim_resources WHERE scope='recording' AND target_id=?)",
        recording,
      )
      release()
      await worker.settled()
      assert.equal(
        f.store.one('SELECT state FROM dvr_recordings WHERE id=?', recording)!.state,
        'failed',
      )
      assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_fragments')!.n, 0)
      assert.equal(protectedRows(f.store), before)
      f.state.beforeManifest = null
      const next = schedule()
      await worker.tick()
      await worker.settled()
      assert.ok(
        ['complete', 'partial'].includes(
          f.store.one('SELECT state FROM dvr_recordings WHERE id=?', next)!.state,
        ),
      )
      const asset = f.store.one(
        'SELECT f.asset FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=? ORDER BY f.rowid LIMIT 1',
        next,
      )!.asset
      const path = join(f.root, 'decoded.ts')
      await writeFile(path, await recordingStorage(f.store).get(asset))
      const frames = await frameNumbers(path)
      assert.equal(frames[0], 0)
      assert.equal(frames.at(-1), 47)
      assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
      assert.equal(protectedRows(f.store), before)
    } finally {
      release()
      f.state.beforeManifest = null
      worker.stop()
      await worker.settled()
    }
  },
)

test(
  'trim analysis and the real worker hold source/copy claims and refuse an invalid asset reference',
  { timeout: 120000 },
  async (t) => {
    const f = await capturedFixture(t, { muxed: true, seconds: 8 })
    const peer = new Store(f.path, f.store.options)
    t.after(() => peer.close())
    const before = protectedRows(f.store),
      original = digest(
        JSON.stringify(f.store.one('SELECT * FROM dvr_recordings WHERE id=?', f.recording)),
      )
    const source = { kind: 'recording' as const, id: f.recording }
    const maintenance = acquireMediaClaim(peer, 'lifecycle', [source])
    try {
      await assert.rejects(
        previewRecordingEdit(f.store, f.owner, { recordingId: f.recording, start: 1, end: 4 }),
        busy,
      )
    } finally {
      maintenance.release()
    }
    const preview = await previewRecordingEdit(f.store, f.owner, {
      recordingId: f.recording,
      start: 1,
      end: 4,
    })
    let release: () => void = () => {},
      entered = false
    const gate = new Promise<void>((done) => {
      release = done
    })
    setDvrEditHooks(f.store, {
      beforePhase: async (phase) => {
        if (phase === 'checking') {
          entered = true
          await gate
        }
      },
    })
    const storage = recordingStorage(f.store),
      putHeld = storage.putHeld.bind(storage)
    let invalidated = false
    storage.putHeld = async (bytes, kind) => {
      const ticket = await putHeld(bytes, kind)
      if (!invalidated) {
        invalidated = true
        peer.run(
          "DELETE FROM media_claims WHERE id IN (SELECT claim_id FROM media_claim_resources WHERE scope='asset' AND target_id=?)",
          ticket.hash,
        )
      }
      return ticket
    }
    try {
      const job = await createRecordingEdit(f.store, f.owner, {
        recordingId: f.recording,
        start: 1,
        end: 4,
        confirmation: preview.confirmation,
      })
      await waitFor(() => entered, 10000, 'trim checking phase')
      assert.equal(mediaClaimConflict(peer, 'lifecycle', [source]), true)
      const claimed = f.store.all(
        "SELECT r.target_id FROM media_claim_resources r JOIN media_claims c ON c.id=r.claim_id WHERE c.kind='trim' AND r.scope='recording'",
      )
      assert.equal(claimed.length, 2, 'the worker holds both source and unpublished copy')
      const copy = claimed.find((r) => r.target_id !== f.recording)!.target_id
      assert.equal(mediaClaimConflict(peer, 'lifecycle', [{ kind: 'recording', id: copy }]), true)
      release()
      await settleDvrEdits(f.store)
      assert.equal(invalidated, true)
      assert.equal(recordingEditJob(f.store, f.owner, job.id).state, 'failed')
      assert.equal(
        f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n,
        1,
        'an unpinned asset cannot be published as a new recording',
      )
      assert.equal(
        digest(JSON.stringify(f.store.one('SELECT * FROM dvr_recordings WHERE id=?', f.recording))),
        original,
      )
      assert.equal(protectedRows(f.store), before)
      assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
    } finally {
      release()
      setDvrEditHooks(f.store, null)
      storage.putHeld = putHeld
      await settleDvrEdits(f.store)
    }
  },
)
