/**
 * Existing-file range conversion across eligibility, stale reviews, concurrent
 * writers and restore (docs/existing-file-range-conversion.md): history in any
 * profile, open and still-probing playback, links, moves, replacements,
 * unscanned records, permissions, stale bindings/labels/sidecars/episodes,
 * pending file-binding corrections and history imports, a scan racing the
 * confirmation, competing confirmations from separate processes, and
 * backup/restore. Production handler, real SQLite, generated media only.
 * Test-only SQL inserts history rows to prove refusals and removes them again;
 * production code never deletes anything to create eligibility.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { link, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/server/store.ts'
import { active, selectProfile } from '../src/server/domain.ts'
import { scanLibrary } from '../src/server/library.ts'
import { confirmConversion } from '../src/server/combined-conversion.ts'
import { startVersionPlayback } from '../src/server/media-versions.ts'
import { confirmFileBinding, previewFileBinding } from '../src/server/file-bindings.ts'
import {
  commitHistoryImport,
  createHistoryPreview,
  ensureHistoryImportSchema,
} from '../src/server/history-import.ts'
import { HISTORY_SNAPSHOT_FORMAT } from '../src/lib/history-import.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import type { PlaybackSession } from '../src/lib/types.ts'
import type { CombinedConversionPreview } from '../src/lib/combined-conversion.ts'
import { open, sha256 } from './helpers/combined-episodes.ts'
import { databaseState, stateChanges } from './helpers/segment-storage.ts'
import {
  BASE,
  FILE,
  confirmBody,
  convert,
  conversionFixture,
  conversionToken,
  entryOf,
  fourRanges,
  inspect,
  physical,
  reviewConversion,
  segmentOf,
  type ConversionFixture,
} from './helpers/combined-conversion.ts'

type Reply = { status: number; data: unknown }
const message = (reply: Reply) => String((reply.data as { error?: string })?.error ?? '')
/** Refused with this status and wording; nothing changes except staging tokens. */
async function refused(
  f: ConversionFixture,
  status: number,
  pattern: RegExp,
  act: () => Promise<Reply>,
) {
  const before = databaseState(f.store.db)
  const reply = await act()
  assert.equal(reply.status, status, JSON.stringify(reply.data))
  assert.match(message(reply), pattern)
  // Aggregate reasons never name a profile or a position.
  for (const secret of ['Dormant', 'Guest', 'Child', 'dormant', '12.5'])
    assert.equal(message(reply).includes(secret), false, message(reply))
  const changed = stateChanges(before, databaseState(f.store.db)).tables
  assert.deepEqual(
    changed.filter((t) => t !== 'combined_episode_staging'),
    [],
    `${pattern}: ${changed.join(',')}`,
  )
  assert.equal(f.count('combined_episode_sets'), 0)
  assert.equal(
    f.store.one('SELECT episode_id FROM files WHERE id=?', f.fileId)!.episode_id !== null,
    true,
  )
}
const confirmRequest = (f: ConversionFixture, preview: CombinedConversionPreview, headers = {}) =>
  f.request('POST', `${BASE}/${preview.id}/confirm`, confirmBody(preview), headers)
const preview = (f: ConversionFixture, token: string, ranges = fourRanges()) =>
  f.request('POST', BASE, { candidateId: token, titleId: 'show', ranges })

test('eligibility refuses history in any profile, playback, links and unscanned records without changing anything', async (t) => {
  const f = await conversionFixture(t)
  await f.json('GET', 'media-versions/show?episode=show-e1') // version tables exist
  const token = await conversionToken(f)
  const history = /viewing history, progress or imported history/
  const cases: [string, string][] = [
    // A reset-to-zero progress row of the FORMER episode in a disabled profile.
    [
      "INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES ('dormant','show-e1','show',0,0,0)",
      "DELETE FROM progress WHERE profile_id='dormant'",
    ],
    // A per-version position of this very file in another profile, recorded
    // under an item that is neither the former nor a chosen episode.
    [
      `INSERT INTO media_version_progress (profile_id,file_id,title_id,item_id,position,duration,completed,progress_order,updated_at) VALUES ('${f.guestId}','${f.fileId}','show','show-e7',12.5,30,0,1,1)`,
      'DELETE FROM media_version_progress',
    ],
  ]
  for (const [insert, remove] of cases) {
    f.store.run(insert)
    await refused(f, 409, history, () => f.request('GET', `${BASE}/${token}`))
    f.store.run(remove)
  }
  // Chosen episodes (not the former one): a manual watched mark in a disabled
  // profile, and an imported-history mapping.
  await inspect(f, token)
  f.store.run(
    "INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed) VALUES ('manual','dormant','show','show-e5','manual-key-000000000001','manual',0,0,1)",
  )
  await refused(f, 409, history, () => preview(f, token))
  f.store.run("DELETE FROM viewing_sessions WHERE id='manual'")
  ensureHistoryImportSchema(f.store)
  f.store.run(
    `INSERT INTO history_import_mappings VALUES ('${f.guestId}','source','item-4','show-e4',1)`,
  )
  await refused(f, 409, history, () => preview(f, token))
  f.store.run('DELETE FROM history_import_mappings')

  // An open ordinary whole-file playback of this file.
  const playing = await f.json<PlaybackSession>('POST', 'playback', { fileId: f.fileId })
  await refused(f, 409, /being played now/, () => f.request('GET', `${BASE}/${token}`))
  await f.request('POST', `playback/${playing.id}/stop`, {})
  // A still-probing start of the former episode blocks confirmation; nobody is stopped.
  const review = await reviewConversion(f, {}, token)
  const starting = startVersionPlayback(f.store, f.owner(), f.device, 'show', {
    episodeId: 'show-e1',
    fileId: f.fileId,
    mode: 'auto',
  })
  await refused(f, 409, /being played now/, async () => {
    try {
      confirmConversion(f.store, () => active(f.store, f.device), review.id, confirmBody(review))
      return { status: 200, data: null }
    } catch (error) {
      return {
        status: (error as { status: number }).status,
        data: { error: (error as Error).message },
      }
    }
  })
  const started = await starting
  assert.equal(
    (await f.request('GET', `playback/${started.id}/level/${started.levels[0].id}.m3u8`)).status,
    200,
  )
  await f.request('POST', `playback/${started.id}/stop`, {})

  // A second hard link: the catalogued file cannot be proven unambiguous.
  const alias = join(f.media, 'Show', 'Show.S01E07.mov')
  await link(f.source.path, alias)
  await refused(f, 409, /another hard link/, () => f.request('GET', `${BASE}/${token}`))
  const linked = await entryOf(f, 'Show.S01E07.mov')
  assert.deepEqual(
    [linked.status, linked.token, linked.conversionToken ?? null],
    ['catalogued', null, null],
  )
  await rm(alias)
  // A record that is not an ordinary library-scan record.
  f.store.run("UPDATE files SET source='download' WHERE id=?", f.fileId)
  await refused(f, 409, /ordinary scan of this library/, () => f.request('GET', `${BASE}/${token}`))
  f.store.run("UPDATE files SET source='library' WHERE id=?", f.fileId)
  // Administrators only, with fresh age access and the current profile.
  await refused(f, 409, /profile/i, () =>
    confirmRequest(f, review, { 'X-Lantern-Profile': f.guestId }),
  )
  await selectProfile(f.store, f.device, f.guestId)
  await refused(f, 403, /owner|administrator/i, () => confirmRequest(f, review))
  await refused(f, 403, /owner|administrator/i, () => f.request('GET', `${BASE}/${token}`))
  await selectProfile(f.store, f.device, 'child')
  const child = await confirmRequest(f, review)
  assert.notEqual(child.status, 200)
  await selectProfile(f.store, f.device, f.ownerId)
  // Bodies are strict; tokens are opaque and profile-bound.
  for (const body of [
    { candidateId: token, titleId: 'show', ranges: fourRanges().slice(0, 1) },
    { candidateId: token, titleId: 'show', ranges: fourRanges(), path: f.source.path },
    { candidateId: f.fileId, titleId: 'show', ranges: fourRanges() },
  ])
    assert.equal((await f.request('POST', BASE, body)).status, 400)
  assert.equal((await f.request('GET', `${BASE}/${'0'.repeat(32)}`)).status, 404)
  assert.equal(
    (await preview(f, token, fourRanges(['show-e1', 'show-e2', 'show-e4', 'other-e1']))).status,
    404,
  )

  // Nothing was deleted by production code: the same review now confirms.
  const receipt = confirmConversion(
    f.store,
    () => active(f.store, f.device),
    review.id,
    confirmBody(review),
  )
  assert.equal(receipt.fileId, f.fileId)
  assert.equal(await sha256(f.source.path), f.hashes.source)
})

test('moved and replaced sources are refused, also after a rescan; nothing is written', async (t) => {
  const f = await conversionFixture(t)
  const token = await conversionToken(f)
  // Bytes replaced in place (new nanosecond mtime) after the token was issued.
  const original = await physical(f.source.path)
  await utimes(f.source.path, new Date(), new Date(Date.now() - 5000))
  await refused(f, 409, /changed since you chose it/, () => f.request('GET', `${BASE}/${token}`))
  // After an ordinary rescan the record has observed other bytes: still refused.
  await scanLibrary(f.store)
  const replaced = await conversionToken(f)
  await refused(f, 409, /cannot convert it unambiguously/, () =>
    f.request('GET', `${BASE}/${replaced}`),
  )
  assert.notDeepEqual(await physical(f.source.path), original)

  // A moved source (same inode, new name) keeps its old record's observation.
  const g = await conversionFixture(t)
  const moved = join(g.media, 'Show', 'Show.S01E06.mov')
  await rename(g.source.path, moved)
  await scanLibrary(g.store)
  const movedToken = await conversionToken(g, 'Show.S01E06.mov')
  const reply = await g.request('GET', `${BASE}/${movedToken}`)
  assert.equal(reply.status, 409)
  assert.match(message(reply), /cannot convert it unambiguously/)
  assert.equal(g.count('combined_episode_sets'), 0)
})

test('a review goes stale when the record, its provenance or an episode changes; pending corrections and imports cannot undo a conversion', async (t) => {
  const f = await conversionFixture(t)
  const fresh = () => active(f.store, f.device)
  const stale = /changed since this review|changed since you chose it|episode changed/
  // One token for every review (requests share the per-device rate limit).
  const token = await conversionToken(f)
  const again = (extra: Record<string, unknown> = {}) => reviewConversion(f, extra, token)
  // Former episode not chosen: renaming it after the review is caught.
  const notFormer = fourRanges(['show-e2', 'show-e4', 'show-e5', 'show-e6'])
  let review = await again({ ranges: notFormer })
  f.store.run("UPDATE episodes SET name='Renamed' WHERE id='show-e1'")
  await refused(f, 409, stale, () => confirmRequest(f, review))
  f.store.run("UPDATE episodes SET name='Pilot' WHERE id='show-e1'")
  // A chosen episode renamed.
  review = await again()
  f.store.run("UPDATE episodes SET name='Renamed' WHERE id='show-e5'")
  await refused(f, 409, stale, () => confirmRequest(f, review))
  f.store.run("UPDATE episodes SET name='Fifth' WHERE id='show-e5'")
  // The version label changed through its API.
  review = await again()
  await f.json('POST', `media-versions/show/labels/${f.fileId}`, {
    label: 'Relabelled',
    edition: null,
    expectedRevision: 0,
  })
  await refused(f, 409, stale, () => confirmRequest(f, review))
  // A new sidecar picked up by an ordinary rescan.
  review = await again()
  await writeFile(
    join(f.media, 'Show', 'Show.S01E01.eng.srt'),
    '1\n00:00:01,000 --> 00:00:02,000\nNEW\n',
  )
  await scanLibrary(f.store)
  await refused(f, 409, stale, () => confirmRequest(f, review))
  // A binding correction confirmed after the review.
  review = await again()
  const correction = previewFileBinding(f.store, fresh(), {
    fileId: f.fileId,
    expectedRevision: 0,
    targetTitleId: 'show',
    targetEpisodeId: 'show-e3',
  })
  confirmFileBinding(f.store, fresh, correction.id, confirmBody(correction))
  await refused(f, 409, stale, () => confirmRequest(f, review))
  // An expired review.
  review = await again()
  assert.throws(
    () =>
      confirmConversion(f.store, fresh, review.id, confirmBody(review), Date.now() + 11 * 60000),
    /expired/,
  )

  // Prepared before the conversion: a correction back to e1 and a history
  // import of a partial e1 position. Both refuse once the file is converted.
  review = await again()
  const pendingCorrection = previewFileBinding(f.store, fresh(), {
    fileId: f.fileId,
    expectedRevision: 1,
    targetTitleId: 'show',
    targetEpisodeId: 'show-e1',
  })
  f.store.run(`UPDATE titles SET external_ids='{"tmdb":"4242"}' WHERE id='show'`)
  const T = 10_000_000,
    now = Date.now()
  const upload = {
    sourceUser: 'viewer',
    snapshot: {
      format: HISTORY_SNAPSHOT_FORMAT,
      source: {
        kind: 'jellyfin',
        server: 'fixture-server',
        user: 'viewer',
        exportedAt: new Date(now - 60000).toISOString(),
      },
      items: [
        {
          key: 'ep-1',
          type: 'episode',
          name: 'ep-1',
          series: { name: 'Show', providerIds: { tmdb: '4242' } },
          season: 1,
          episode: 1,
          runtimeTicks: 1800 * T,
          userData: {
            played: false,
            playCount: 0,
            positionTicks: 300 * T,
            favorite: false,
            lastPlayedAt: null,
          },
        },
      ],
    },
  }
  const importing = createHistoryPreview(f.store, fresh(), upload, now)
  assert.equal(importing.entries.find((e) => e.kind === 'progress')!.status, 'ready')
  review = await again() // the import preview wrote no history
  const receipt = confirmConversion(f.store, fresh, review.id, confirmBody(review))
  const converted = databaseState(f.store.db)
  assert.throws(() =>
    confirmFileBinding(f.store, fresh, pendingCorrection.id, confirmBody(pendingCorrection)),
  )
  assert.throws(
    () =>
      commitHistoryImport(
        f.store,
        fresh,
        importing.id,
        { digest: importing.digest, confirmBinding: true },
        now,
      ),
    /changed since this preview/,
  )
  assert.deepEqual(
    stateChanges(converted, databaseState(f.store.db)).tables.filter(
      (name) => !['file_binding_previews', 'history_import_previews'].includes(name),
    ),
    [],
  )
  assert.equal(f.store.one('SELECT episode_id FROM files WHERE id=?', f.fileId)!.episode_id, null)
  assert.equal(f.count('episode_segment_progress'), 0)
  assert.equal(f.count("progress WHERE item_id='show-e1'"), 0)
  // A new preview of the same import skips the partial position (no timeline proof).
  const later = createHistoryPreview(f.store, fresh(), upload, now)
  assert.equal(later.entries.find((e) => e.kind === 'progress')!.status, 'skipped')
  assert.equal(receipt.replayed, false)
})

/** A separate process confirming a review; with `pause` it holds its write transaction that long. */
async function confirmer(
  f: ConversionFixture,
  review: CombinedConversionPreview,
  pause = 0,
  barrier?: { start: string; locked: string },
) {
  const script = join(f.root, 'confirm-conversion.mts')
  const url = (p: string) => JSON.stringify(pathToFileURL(resolve(p)).href)
  await writeFile(
    script,
    `import { writeSync, existsSync, writeFileSync } from 'node:fs'
import { Store } from ${url('src/server/store.ts')}
import { active } from ${url('src/server/domain.ts')}
import { confirmConversion } from ${url('src/server/combined-conversion.ts')}
const [database, device, previewId, digest, options, pause, start, locked] = process.argv.slice(2)
const store = new Store(database, JSON.parse(options))
const run = store.run.bind(store)
store.run = (sql, ...values) => {
  const result = run(sql, ...values)
  if (Number(pause) && String(sql).startsWith('INSERT INTO combined_episode_conversions')) {
    if (locked) writeFileSync(locked, 'locked')
    writeSync(1, 'IN_TRANSACTION\\n')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(pause))
  }
  return result
}
try {
  const deadline = Date.now() + 15000
  while (start && !existsSync(start)) {
    if (Date.now() > deadline) throw new Error('The fixture confirmation barrier timed out.')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
  const r = confirmConversion(store, () => active(store, device), previewId, { digest, acknowledge: true })
  writeSync(1, JSON.stringify({ ok: true, replayed: r.replayed, setId: r.setId, fileId: r.fileId }) + '\\n')
} catch (error) {
  writeSync(1, JSON.stringify({ ok: false, status: error.status, message: error.message }) + '\\n')
} finally {
  store.close()
}
`,
  )
  const proc = spawn(
    process.execPath,
    [
      '--experimental-strip-types',
      '--max-old-space-size=2048',
      script,
      f.database,
      f.device,
      review.id,
      review.digest,
      JSON.stringify(f.store.options),
      String(pause),
      barrier?.start ?? '',
      barrier?.locked ?? '',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let out = '',
    err = '',
    signal: () => void = () => {}
  const inTransaction = new Promise<void>((done) => (signal = done))
  proc.stdout.on('data', (d) => {
    out += d
    if (out.includes('IN_TRANSACTION')) signal()
  })
  proc.stderr.on('data', (d) => (err += d))
  const result = new Promise<{ ok: boolean; replayed?: boolean; setId?: string; fileId?: string }>(
    (done, fail) =>
      proc.on('close', () => {
        try {
          done(JSON.parse(out.trim().split('\n').at(-1)!))
        } catch {
          fail(new Error(`${out}${err}`))
        }
      }),
  )
  // A child that ends before pausing fails the wait instead of hanging it.
  const paused = () =>
    Promise.race([
      inTransaction,
      result.then((r) => {
        throw new Error(`The confirming process ended before pausing: ${JSON.stringify(r)}`)
      }),
    ])
  return { paused, result }
}

test('a scan that classified the file before the conversion committed refuses its whole commit', async (t) => {
  const f = await conversionFixture(t)
  const review = await reviewConversion(f)
  const barrier = { start: join(f.root, 'confirm-start'), locked: join(f.root, 'confirm-locked') }
  const converting = await confirmer(f, review, 2000, barrier)
  const transaction = f.store.transaction.bind(f.store)
  let synchronized = false
  f.store.transaction = (fn) => {
    // The scan first acquires its durable claim. Start the competing writer only
    // at the next transaction, after classification and before its commit lock.
    if (!synchronized && f.store.one("SELECT 1 FROM media_claims WHERE kind='scan'")) {
      synchronized = true
      writeFileSync(barrier.start, 'go')
      const deadline = Date.now() + 10000
      while (!existsSync(barrier.locked) && Date.now() < deadline)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
      assert.equal(existsSync(barrier.locked), true, 'the separate writer holds its transaction')
      assert.equal(f.count('combined_episode_sets'), 0, 'not committed yet')
    }
    return transaction(fn)
  }
  try {
    await assert.rejects(scanLibrary(f.store), /registered during the scan/)
  } finally {
    f.store.transaction = transaction
    writeFileSync(barrier.start, 'go')
    await converting.result
  }
  assert.equal(synchronized, true)
  const outcome = await converting.result
  assert.deepEqual([outcome.ok, outcome.replayed, outcome.fileId], [true, false, f.fileId])
  const record = f.store.one('SELECT * FROM files WHERE id=?', f.fileId)!
  assert.deepEqual([record.title_id, record.episode_id, record.present], ['show', null, 1])
  assert.equal(f.count('combined_episode_conversions'), 1)
  assert.equal(f.count(`library_probes WHERE path='${f.source.path}'`), 1)
  // The next scan recognises the registration first and keeps it.
  await scanLibrary(f.store)
  assert.equal(f.store.one('SELECT episode_id FROM files WHERE id=?', f.fileId)!.episode_id, null)
  assert.equal(f.count(`library_probes WHERE path='${f.source.path}'`), 1)
})

test('competing confirmations from separate processes convert once and replay the same outcome', async (t) => {
  const f = await conversionFixture(t)
  const review = await reviewConversion(f)
  const first = await confirmer(f, review, 1500)
  await first.paused()
  const second = await confirmer(f, review)
  const results = [await first.result, await second.result]
  assert.ok(
    results.every((r) => r.ok),
    JSON.stringify(results),
  )
  assert.deepEqual(
    results.map((r) => r.replayed),
    [false, true],
  )
  assert.equal(results[0].setId, results[1].setId)
  assert.equal(f.count('combined_episode_sets'), 1)
  assert.equal(f.count('combined_episode_conversions'), 1)
  assert.equal(f.count('episode_file_segments'), 4)
  // A lost reply in this process: the same review replays here too, after current checks.
  const replay = await confirmRequest(f, review)
  assert.equal(replay.status, 200)
  assert.deepEqual(
    [(replay.data as { replayed: boolean }).replayed, (replay.data as { setId: string }).setId],
    [true, results[0].setId],
  )
  await selectProfile(f.store, f.device, f.guestId)
  assert.equal((await confirmRequest(f, review)).status, 403)
  await selectProfile(f.store, f.device, f.ownerId)
})

test('backup keeps the conversion, ranges and positions; restore drops pending reviews, tokens and grants', async (t) => {
  const f = await conversionFixture(t)
  const { receipt } = await convert(f)
  const e4 = segmentOf(receipt, 'show-e4')
  const session = await open(f, 'show-e4', e4)
  assert.equal(
    (
      await f.request('POST', 'media-versions/show/progress', {
        itemId: 'show-e4',
        fileId: f.fileId,
        segmentId: e4,
        grant: session.progressGrant,
        position: 5,
        duration: session.duration,
        completed: false,
        sessionKey: 'conv-backup-session-01',
      })
    ).status,
    200,
  )
  // A pending conversion review of the other catalogued (plain e3) file.
  const plainToken = await conversionToken(f, 'Show.S01E03.mp4')
  const pending = await f.json<CombinedConversionPreview>(
    'POST',
    BASE,
    {
      candidateId: plainToken,
      titleId: 'show',
      ranges: [
        { episodeId: 'show-e6', start: 0.5, end: 2 },
        { episodeId: 'show-e7', start: 3, end: 5 },
      ],
    },
    201,
  )
  assert.equal(pending.conversion.before.episodeId, 'show-e3')
  assert.ok(f.count('combined_episode_staging WHERE confirmed_at IS NULL') > 0)
  f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const backup = join(f.root, 'backup'),
    restored = join(f.root, 'restored')
  await createBackup({ database: f.database, destination: backup })
  const result = await restoreBackup({ source: backup, destination: restored })
  const db = new DatabaseSync(result.database, { readOnly: true })
  try {
    const n = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n)
    assert.equal(n('SELECT COUNT(*) n FROM combined_episode_conversions'), 1)
    assert.equal(n('SELECT COUNT(*) n FROM combined_episode_sets'), 1)
    assert.equal(n('SELECT COUNT(*) n FROM episode_file_segments'), 4)
    assert.equal(n('SELECT COUNT(*) n FROM episode_segment_progress'), 1)
    assert.equal(n('SELECT COUNT(*) n FROM episode_segment_grants'), 0)
    assert.equal(n('SELECT COUNT(*) n FROM combined_episode_staging WHERE confirmed_at IS NULL'), 0)
    assert.equal(
      n('SELECT COUNT(*) n FROM combined_episode_staging WHERE confirmed_at IS NOT NULL'),
      1,
    )
    assert.equal(n(`SELECT COUNT(*) n FROM files WHERE id='${f.fileId}' AND episode_id IS NULL`), 1)
    assert.equal(n("SELECT COUNT(*) n FROM files WHERE episode_id='show-e3'"), 1)
    assert.ok(
      n(`SELECT COUNT(*) n FROM catalogued_file_identities WHERE file_id='${f.fileId}'`) > 0,
    )
  } finally {
    db.close()
  }
  const back = new Store(result.database, f.store.options)
  t.after(() => back.close())
  const viewer = { ...f.owner() }
  // The dropped review cannot be confirmed; the conversion still resolves its ranges.
  assert.throws(
    () => confirmConversion(back, () => viewer, pending.id, confirmBody(pending)),
    /unavailable/,
  )
  const { mediaVersions } = await import('../src/server/media-versions.ts')
  const list = mediaVersions(back, viewer, 'show', 'show-e4')
  assert.deepEqual(
    [list.versions[0].segmentId, list.versions[0].resume.basis, list.versions[0].resume.position],
    [e4, 'version', 5],
  )
  assert.equal(await sha256(f.source.path), f.hashes.source)
  void FILE
})
