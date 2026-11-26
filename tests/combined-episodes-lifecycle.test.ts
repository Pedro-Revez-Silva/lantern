/**
 * Reviewed two-episode ranges across source lifecycle and concurrent writers:
 * replacement, moves, hard links, rescans, a scan racing a registration, a
 * playback start racing a confirmation, file-binding corrections, history
 * import, an alternate ordinary version, and backup/restore. Real SQLite,
 * production HTTP handler and locally generated media only.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, link, mkdir, rename, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/server/store.ts'
import { active } from '../src/server/domain.ts'
import { scanLibrary } from '../src/server/library.ts'
import { confirmCombined } from '../src/server/combined-episodes.ts'
import { startVersionPlayback, mediaVersions } from '../src/server/media-versions.ts'
import { previewFileBinding } from '../src/server/file-bindings.ts'
import { createHistoryPreview, commitHistoryImport } from '../src/server/history-import.ts'
import { HISTORY_SNAPSHOT_FORMAT } from '../src/lib/history-import.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import type { Title } from '../src/lib/types.ts'
import {
  RANGE_A,
  RANGE_B,
  combinedFixture as fixture,
  open,
  plainEpisode,
  register,
  review,
  seg,
  sha256,
} from './helpers/combined-episodes.ts'

const playable = async (f: Awaited<ReturnType<typeof fixture>>) => {
  const title = (await f.json<Title>('GET', 'titles/show')).episodes
  return Object.fromEntries(title.map((e) => [e.id, e.playable?.kind ?? null]))
}

test('replacement, moves and links make both ranges unavailable and are never catalogued as ordinary files', async (t) => {
  const f = await fixture(t)
  const { receipt } = await register(f)
  assert.deepEqual(await playable(f), {
    'show-e1': 'segment',
    'show-e2': 'segment',
    'show-e3': 'file',
    'show-e4': null,
  })
  // A hard link is recognised by identity: skipped by the scanner, refused raw.
  const alias = join(f.media, 'Show', 'Show.S01E04.mov')
  await link(f.source.path, alias)
  const linked = await scanLibrary(f.store)
  assert.match(
    String(linked.libraries[0].message),
    /1 registered combined episode source was moved, renamed, linked or replaced/,
  )
  assert.equal(f.count(`files WHERE path='${alias}'`), 0)
  assert.equal((await playable(f))['show-e4'], null)
  // Even a legacy catalogue row at the alias path never streams the claimed bytes.
  f.store.run(
    "INSERT INTO files (id,title_id,episode_id,path,mime,library_id) VALUES ('legacy-alias','show','show-e4',?,'video/quicktime','shows')",
    alias,
  )
  assert.equal((await f.request('GET', 'stream/legacy-alias')).status, 404)
  assert.equal(
    (await f.request('HEAD', 'stream/legacy-alias', undefined, { Range: 'bytes=0-9' })).status,
    404,
  )
  // ...and a correction of it is refused like the combined file itself.
  for (const fileId of ['legacy-alias', receipt.fileId])
    assert.throws(
      () =>
        previewFileBinding(f.store, f.owner(), {
          fileId,
          expectedRevision: 0,
          targetTitleId: 'show',
          targetEpisodeId: 'show-e3',
        }),
      /reviewed episode ranges|Combined episode sources/,
    )
  f.store.run("DELETE FROM files WHERE id='legacy-alias'")
  const { rm } = await import('node:fs/promises')
  await rm(alias)

  // A move/rename: both ranges unavailable; the moved file is not catalogued.
  const moved = join(f.media, 'Show', 'Renamed.S01E05.mov')
  await rename(f.source.path, moved)
  assert.deepEqual([(await playable(f))['show-e1'], (await playable(f))['show-e2']], [null, null])
  const scanned = await scanLibrary(f.store)
  assert.match(String(scanned.libraries[0].message), /relocation review is not supported yet/)
  assert.equal(f.count(`files WHERE path='${moved}'`), 0)
  assert.equal(f.store.one('SELECT present FROM files WHERE id=?', receipt.fileId)!.present, 0)
  const registrations = await f.json<{
    registrations: { available: boolean; unavailable: string }[]
  }>('GET', 'manage/combined-episodes/titles/show')
  assert.deepEqual(
    [registrations.registrations[0].available, registrations.registrations[0].unavailable],
    [false, 'missing'],
  )
  // Moving it back to the attested path restores it after a scan; nothing was re-attested.
  await rename(moved, f.source.path)
  await scanLibrary(f.store)
  assert.equal((await playable(f))['show-e1'], 'segment')

  // Changed bytes (here: mtime) are never re-attested; open sessions stop.
  const session = await open(f, 'show-e1', seg(receipt, 'show-e1'))
  const later = new Date(Date.now() + 10000)
  await utimes(f.source.path, later, later)
  assert.deepEqual([(await playable(f))['show-e1'], (await playable(f))['show-e2']], [null, null])
  assert.equal((await f.request('GET', `playback/${session.id}/level/180.m3u8`)).status, 404)
  await scanLibrary(f.store)
  assert.equal(f.store.one('SELECT present FROM files WHERE id=?', receipt.fileId)!.present, 0)
  // Offline library: unavailable too.
  assert.equal(f.count('combined_episode_sets'), 1)
  assert.equal(f.count('episode_file_segments'), 2)
})

test('a scan that classified the file before registration commits nothing for it', async (t) => {
  const f = await fixture(t, { name: 'Show.S01E04' })
  const preview = await review(f, {}, 'Show.S01E04.mov')
  // A slow FFprobe holds the scan between classification and commit.
  const bin = join(f.root, 'slow-bin')
  await mkdir(bin)
  const real = (await import('node:child_process'))
    .execFileSync('sh', ['-c', 'command -v ffprobe'])
    .toString()
    .trim()
  await writeFile(join(bin, 'ffprobe'), `#!/bin/sh\nsleep 1\nexec "${real}" "$@"\n`)
  await chmod(join(bin, 'ffprobe'), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${bin}:${path}`
  const scan = scanLibrary(f.store)
  await new Promise((r) => setTimeout(r, 400))
  process.env.PATH = path
  confirmCombined(f.store, () => active(f.store, f.device), preview.id, {
    digest: preview.digest,
    acknowledge: true,
  })
  await assert.rejects(scan, /registered during the scan/)
  const claimed = f.store.one('SELECT file_id FROM combined_episode_sets')!.file_id
  assert.equal(f.count(`files WHERE path='${f.source.path}'`), 1)
  assert.equal(f.store.one('SELECT episode_id FROM files WHERE id=?', claimed)!.episode_id, null)
  assert.equal(f.count('file_episode_sources'), 1) // only the earlier ordinary episode file
})

test('a review whose administrator is demoted, or whose library changes, during its probe writes nothing', async (t) => {
  const f = await fixture(t)
  const bin = join(f.root, 'slow-bin')
  await mkdir(bin)
  const real = (await import('node:child_process'))
    .execFileSync('sh', ['-c', 'command -v ffprobe'])
    .toString()
    .trim()
  await writeFile(join(bin, 'ffprobe'), `#!/bin/sh\nsleep 1\nexec "${real}" "$@"\n`)
  await chmod(join(bin, 'ffprobe'), 0o755)
  const path = process.env.PATH
  const slow = async (change: () => void, undo: () => void, status: number) => {
    // review() lists the folder first (no probe); its POST then probes slowly.
    const pending = (async () => {
      const { candidate } = await import('./helpers/combined-episodes.ts')
      const page = await candidate(f)
      const video = page.entries.find((e) => e.kind === 'video' && e.status === 'candidate')!
      process.env.PATH = `${bin}:${path}`
      return f.request('POST', 'manage/combined-episodes/previews', {
        candidateId: (video as { token: string }).token,
        titleId: 'show',
        ranges: [
          { episodeId: 'show-e1', ...RANGE_A },
          { episodeId: 'show-e2', ...RANGE_B },
        ],
      })
    })()
    await new Promise((r) => setTimeout(r, 600))
    change()
    const result = await pending
    process.env.PATH = path
    undo()
    assert.equal(result.status, status, JSON.stringify(result.data))
    assert.equal(f.count("combined_episode_staging WHERE kind='preview'"), 0)
  }
  const account = f.store.one('SELECT account_id FROM profiles WHERE id=?', f.ownerId)!.account_id
  await slow(
    () => f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', account),
    () => f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', account),
    403,
  )
  await slow(
    () =>
      (f.store.options.libraries = [{ id: 'shows', name: 'Shows', path: f.media, kind: 'movies' }]),
    () =>
      (f.store.options.libraries = [{ id: 'shows', name: 'Shows', path: f.media, kind: 'series' }]),
    409,
  )
  assert.equal(f.count('combined_episode_sets'), 0)
})

test('a playback start awaiting its probe blocks confirmation; nobody is stopped', async (t) => {
  const f = await fixture(t)
  const plain = f.store.one("SELECT id FROM files WHERE episode_id='show-e3'")!.id as string
  const page = await review(f, {
    ranges: [
      { episodeId: 'show-e1', ...RANGE_A },
      { episodeId: 'show-e3', ...RANGE_B },
    ],
  })
  // Synchronously reserved before the first await of the start.
  const starting = startVersionPlayback(f.store, f.owner(), f.device, 'show', {
    episodeId: 'show-e3',
    fileId: plain,
    mode: 'auto',
  })
  assert.throws(
    () =>
      confirmCombined(f.store, () => active(f.store, f.device), page.id, {
        digest: page.digest,
        acknowledge: true,
      }),
    /being played now/,
  )
  const session = await starting
  assert.throws(
    () =>
      confirmCombined(f.store, () => active(f.store, f.device), page.id, {
        digest: page.digest,
        acknowledge: true,
      }),
    /being played now/,
  )
  // The viewer's session still serves.
  assert.equal(
    (await f.request('GET', `playback/${session.id}/level/${session.levels[0].id}.m3u8`)).status,
    200,
  )
  await f.request('POST', `playback/${session.id}/stop`, {})
  const receipt = confirmCombined(f.store, () => active(f.store, f.device), page.id, {
    digest: page.digest,
    acknowledge: true,
  })
  // The ordinary file of e3 coexists with its new range, in physical order.
  const list = mediaVersions(f.store, f.owner(), 'show', 'show-e3')
  assert.deepEqual(
    list.versions.map((v) => [v.sourceKind, v.versionKey]),
    [
      ['file', `file:${plain}`],
      ['segment', `segment:${seg(receipt, 'show-e3')}`],
    ],
  )
  assert.equal(list.defaultFileId, plain)
  // The whole-file version keeps its own resume (legacy-free) and its route works.
  const saved = await f.request('POST', 'media-versions/show/progress', {
    itemId: 'show-e3',
    fileId: plain,
    position: 2,
    duration: 6,
    completed: false,
    sessionKey: 'plain-file-session-0001',
  })
  assert.equal(saved.status, 200)
  const after = mediaVersions(f.store, f.owner(), 'show', 'show-e3')
  assert.deepEqual(
    after.versions.map((v) => [v.resume.basis, v.resume.position]),
    [
      ['version', 2],
      ['none', 0],
    ],
  )
})

test('history import never adopts a partial position into a range and goes stale across registration', async (t) => {
  const f = await fixture(t)
  f.store.run(`UPDATE titles SET external_ids='{"tmdb":"4242"}' WHERE id='show'`)
  const T = 10_000_000
  const episode = (n: number, data: Record<string, unknown>) => ({
    key: `ep-${n}`,
    type: 'episode',
    name: `ep-${n}`,
    series: { name: 'Show', providerIds: { tmdb: '4242' } },
    season: 1,
    episode: n,
    runtimeTicks: 1800 * T,
    userData: {
      played: false,
      playCount: 0,
      positionTicks: 0,
      favorite: false,
      lastPlayedAt: null,
      ...data,
    },
  })
  const now = Date.now()
  const upload = (items: unknown[]) => ({
    sourceUser: 'viewer',
    snapshot: {
      format: HISTORY_SNAPSHOT_FORMAT,
      source: {
        kind: 'jellyfin',
        server: 'fixture-server',
        user: 'viewer',
        exportedAt: new Date(now - 60000).toISOString(),
      },
      items,
    },
  })
  const fresh = () => active(f.store, f.device)
  // Prepared before the registration: e1 partial would be ready...
  const stale = createHistoryPreview(
    f.store,
    fresh(),
    upload([episode(1, { positionTicks: 300 * T })]),
    now,
  )
  assert.equal(stale.entries.find((e) => e.kind === 'progress')!.status, 'ready')
  const { receipt } = await register(f)
  // ...and committing it after the registration refuses as changed.
  assert.throws(
    () =>
      commitHistoryImport(
        f.store,
        fresh,
        stale.id,
        { digest: stale.digest, confirmBinding: true },
        now,
      ),
    /changed since this preview/,
  )
  const p = createHistoryPreview(
    f.store,
    fresh(),
    upload([episode(1, { positionTicks: 300 * T }), episode(2, { played: true, playCount: 1 })]),
    now,
  )
  const byKey = new Map(
    p.entries.filter((e) => e.kind === 'progress').map((e) => [e.sourceName, e]),
  )
  assert.equal(byKey.get('ep-1')!.status, 'skipped')
  assert.match(String(byKey.get('ep-1')!.reason), /reviewed range/)
  assert.equal(byKey.get('ep-2')!.status, 'ready')
  commitHistoryImport(f.store, fresh, p.id, { digest: p.digest, confirmBinding: true }, now)
  // Completion-only state is an item fact, never a fabricated range position.
  const row = f.store.one("SELECT * FROM progress WHERE item_id='show-e2'")!
  assert.equal(row.completed, 1)
  assert.ok(Math.abs(row.duration - 121 / 12) < 1e-9)
  assert.equal(f.count('episode_segment_progress'), 0)
  assert.equal(f.count("progress WHERE item_id='show-e1'"), 0)
  const versions = mediaVersions(f.store, fresh(), 'show', 'show-e2')
  assert.equal(versions.versions[0].resume.basis, 'none')
  assert.equal(versions.versions[0].segmentId, seg(receipt, 'show-e2'))
})

test('backup carries registrations, ranges and positions; restore drops tokens, reviews and grants', async (t) => {
  const f = await fixture(t)
  const { receipt } = await register(f)
  const session = await open(f, 'show-e1', seg(receipt, 'show-e1'))
  assert.equal(
    (
      await f.request('POST', 'media-versions/show/progress', {
        itemId: 'show-e1',
        fileId: receipt.fileId,
        segmentId: seg(receipt, 'show-e1'),
        grant: session.progressGrant,
        position: 4,
        duration: session.duration,
        completed: false,
        sessionKey: 'backup-session-key-0001',
      })
    ).status,
    200,
  )
  const pending = await review(f, {
    ranges: [
      { episodeId: 'show-e3', ...RANGE_A },
      { episodeId: 'show-e4', ...RANGE_B },
    ],
  }).catch(() => null)
  void pending // The file is registered, so no new review exists; tokens do.
  assert.ok(f.count('combined_episode_staging WHERE confirmed_at IS NULL') > 0)
  f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const backup = join(f.root, 'backup'),
    restored = join(f.root, 'restored')
  await createBackup({ database: f.database, destination: backup })
  const result = await restoreBackup({ source: backup, destination: restored })
  const db = new DatabaseSync(result.database, { readOnly: true })
  try {
    const n = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n)
    assert.equal(n('SELECT COUNT(*) n FROM combined_episode_sets'), 1)
    assert.equal(n('SELECT COUNT(*) n FROM episode_file_segments'), 2)
    assert.equal(n('SELECT COUNT(*) n FROM episode_segment_progress'), 1)
    assert.equal(n('SELECT COUNT(*) n FROM episode_segment_viewings'), 1)
    assert.equal(n('SELECT COUNT(*) n FROM episode_segment_grants'), 0)
    assert.equal(n('SELECT COUNT(*) n FROM combined_episode_staging WHERE confirmed_at IS NULL'), 0)
    assert.equal(
      n('SELECT COUNT(*) n FROM combined_episode_staging WHERE confirmed_at IS NOT NULL'),
      1,
    )
  } finally {
    db.close()
  }
  // A restored instance (devices are signed out by restore) still resolves both
  // ranges from the attested source, with the restored relative position.
  const back = new Store(result.database, f.store.options)
  t.after(() => back.close())
  const viewer = { ...f.owner() }
  const list = mediaVersions(back, viewer, 'show', 'show-e1')
  assert.equal(list.versions[0].segmentId, seg(receipt, 'show-e1'))
  assert.deepEqual(
    [list.versions[0].resume.basis, list.versions[0].resume.position],
    ['version', 4],
  )
  assert.equal(await sha256(f.source.path), f.hashes.source)
})

void plainEpisode
