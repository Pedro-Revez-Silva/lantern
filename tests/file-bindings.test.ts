/**
 * Reviewed single-file binding correction: real SQLite, the production HTTP
 * handler, synthetic ffmpeg media inside the fixture's own library roots.
 * Assertions compare small primitives and per-table digests only.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, rename, rm, symlink, utimes } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { HttpError, Store } from '../src/server/store.ts'
import { requestTitle, saveProgress, titleDto } from '../src/server/domain.ts'
import { scanLibrary } from '../src/server/library.ts'
import {
  confirmFileBinding,
  fileBindingSources,
  previewFileBinding,
} from '../src/server/file-bindings.ts'
import {
  mediaVersions,
  saveVersionProgress,
  setMediaVersionLabel,
  startVersionPlayback,
} from '../src/server/media-versions.ts'
import { playbackResource, startPlayback } from '../src/server/playback.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import type { Profile } from '../src/lib/types.ts'
import { bindingFixture, bindings, corrections, sha256, snapshot } from './helpers/file-bindings.ts'

const acknowledge = (digest: string) => ({ digest, acknowledge: true as const })
const status = (fn: () => unknown) => {
  try {
    fn()
    return 0
  } catch (error) {
    if (error instanceof HttpError) return error.status
    throw error
  }
}
const noLeak = (root: string, text: string) => {
  assert.equal(text.includes(root), false, 'response leaks a filesystem path')
  assert.equal(/\.mp4/i.test(text), false, 'response leaks a filename')
}

test('film → exact series episode: preview is read-only, confirm changes only the binding and audit, rescan/restart keep it', async (t) => {
  const f = await bindingFixture(t, { persistent: true })
  const { store, files, paths, owner, call, root } = f
  const alpha = files.alpha.title_id
  // Private state attached to the old identity.
  saveProgress(store, owner(), alpha, alpha, 30, 60, false, 'session-key-alpha-0001')
  saveVersionProgress(store, owner(), alpha, {
    itemId: alpha,
    fileId: files.alpha.id,
    position: 31,
    duration: 60,
    completed: false,
  })
  setMediaVersionLabel(store, owner(), alpha, files.alpha.id, {
    label: 'Theatrical',
    edition: null,
    expectedRevision: 0,
  })
  requestTitle(store, owner(), alpha, null)
  store.run('INSERT INTO watchlist VALUES (?,?)', f.ownerId, alpha)
  store.run('INSERT INTO favorites VALUES (?,?)', f.ownerId, alpha)
  const hash = await sha256(paths.alpha),
    inode = statSync(paths.alpha).ino
  const before = snapshot(store),
    boundBefore = bindings(store)

  const sources = await call(`manage/file-bindings/titles/${alpha}`)
  assert.equal(sources.status, 200)
  noLeak(root, sources.text)
  assert.equal(sources.body.files.length, 1)
  assert.equal(sources.body.files[0].available, true)
  assert.equal(sources.body.files[0].revision, 0)
  assert.equal(sources.body.files[0].displayName, 'Theatrical')
  const search = await call('manage/file-bindings/targets?q=del')
  assert.deepEqual(
    search.body.titles.map((x: { id: string }) => x.id),
    ['delta'],
  )
  const target = await call('manage/file-bindings/targets/delta')
  assert.equal(target.body.seasons[0].loaded, false)
  assert.equal(target.body.seasons[0].episodeCount, 3)
  assert.equal(target.body.seasons[0].episodes.length, 2)

  const preview = await call('manage/file-bindings/previews', 'POST', {
    fileId: files.alpha.id,
    expectedRevision: 0,
    targetTitleId: 'delta',
    targetEpisodeId: 'delta-2',
    note: 'Mislabelled rip',
  })
  assert.equal(preview.status, 201)
  noLeak(root, preview.text)
  const p = preview.body
  assert.equal(p.change, 'movie-to-series')
  assert.equal(p.from.titleId, alpha)
  assert.equal(p.to.episodeId, 'delta-2')
  assert.equal(p.effects.source.itemUnavailableAfter, true)
  assert.equal(p.effects.source.titleUnavailableAfter, true)
  assert.equal(p.effects.source.activeRequests, 1)
  assert.equal(p.effects.target.versionsBefore, 0)
  assert.equal(p.effects.target.becomesDefault, true)
  assert.equal(p.effects.retained.label, 'Theatrical')
  // Read-only before confirmation.
  assert.deepEqual(snapshot(store), before)
  assert.equal(bindings(store), boundBefore)
  assert.equal(corrections(store), 0)

  const confirmed = await call(
    `manage/file-bindings/previews/${p.id}/confirm`,
    'POST',
    acknowledge(p.digest),
  )
  assert.equal(confirmed.status, 200)
  noLeak(root, confirmed.text)
  assert.equal(confirmed.body.replayed, false)
  assert.equal(confirmed.body.revision, 1)
  assert.equal(confirmed.body.current.item.episodeId, 'delta-2')
  assert.equal(confirmed.body.current.superseded, false)
  // Everything except this one file's binding is unchanged.
  assert.deepEqual(snapshot(store), before)
  const row = store.one('SELECT * FROM files WHERE id=?', files.alpha.id)!
  assert.equal(row.title_id, 'delta')
  assert.equal(row.episode_id, 'delta-2')
  assert.equal(corrections(store), 1)
  const audit = store.one('SELECT * FROM file_binding_corrections')!
  assert.equal(audit.action, 'correct')
  assert.equal(audit.from_title_id, alpha)
  assert.equal(audit.to_episode_id, 'delta-2')
  assert.equal(audit.actor_id, f.ownerId)
  assert.equal(audit.inode, String(inode))
  assert.equal(audit.note, 'Mislabelled rip')
  assert.equal(JSON.parse(audit.provenance).overridesEpisodeSource, false)
  assert.equal(await sha256(paths.alpha), hash)
  assert.equal(statSync(paths.alpha).ino, inode)
  // Derived views follow the binding; old progress stays with the old identity.
  const alphaTitle = titleDto(store, owner(), store.one('SELECT * FROM titles WHERE id=?', alpha)!)
  assert.equal(alphaTitle.available, false)
  assert.equal(alphaTitle.position, 31)
  const deltaTitle = titleDto(
    store,
    owner(),
    store.one('SELECT * FROM titles WHERE id=?', 'delta')!,
  )
  assert.equal(deltaTitle.episodes.find((e) => e.id === 'delta-2')!.fileId, files.alpha.id)
  assert.equal(deltaTitle.episodes.find((e) => e.id === 'delta-2')!.position, 0)
  const newVersions = mediaVersions(store, owner(), 'delta', 'delta-2')
  assert.equal(newVersions.versions[0].resume.basis, 'none')
  assert.equal(newVersions.versions[0].displayName, 'Theatrical')
  assert.equal(mediaVersions(store, owner(), alpha, null).selectionUnavailable, true)

  // Same review again: the original receipt, nothing applied twice.
  const replay = await call(
    `manage/file-bindings/previews/${p.id}/confirm`,
    'POST',
    acknowledge(p.digest),
  )
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.correctionId, confirmed.body.correctionId)
  assert.equal(corrections(store), 1)

  // Rescans keep the reviewed binding although the filename still says film.
  const titles = store.one('SELECT COUNT(*) n FROM titles')!.n,
    episodes = store.one('SELECT COUNT(*) n FROM episodes')!.n
  await scanLibrary(store)
  assert.equal(
    store.one('SELECT episode_id FROM files WHERE id=?', files.alpha.id)!.episode_id,
    'delta-2',
  )
  assert.equal(store.one('SELECT COUNT(*) n FROM titles')!.n, titles)
  assert.equal(store.one('SELECT COUNT(*) n FROM episodes')!.n, episodes)

  // Restart on the same database: the correction, audit and rescan behaviour persist.
  f.state.store.close()
  f.state.store = new Store(f.database, f.storeOptions)
  const restarted = f.state.store
  await scanLibrary(restarted)
  assert.equal(
    restarted.one('SELECT title_id FROM files WHERE id=?', files.alpha.id)!.title_id,
    'delta',
  )
  const history = await call('manage/file-bindings/titles/delta')
  assert.equal(history.status, 200)
  const entry = history.body.files.find((x: { fileId: string }) => x.fileId === files.alpha.id)
  assert.equal(entry.revision, 1)
  assert.equal(entry.history.length, 1)
  assert.equal(entry.history[0].actorName, 'Owner')
  assert.equal(entry.history[0].from.titleId, alpha)
  assert.equal(entry.history[0].to.episodeId, 'delta-2')
  noLeak(root, history.text)
})

test('same-series episode correction and series → film keep filename-shaped files on rescan without fake episodes', async (t) => {
  const { store, files, owner } = await bindingFixture(t)
  const gamma = files.gamma1.title_id,
    beta = files.beta.title_id
  const e2 = files.gamma2.episode_id!
  const fes = store.one('SELECT * FROM file_episode_sources WHERE file_id=?', files.gamma1.id)!
  const same = previewFileBinding(store, owner(), {
    fileId: files.gamma1.id,
    expectedRevision: 0,
    targetTitleId: gamma,
    targetEpisodeId: e2,
  })
  assert.equal(same.change, 'same-title-episode')
  assert.equal(same.effects.source.titleUnavailableAfter, false)
  assert.equal(same.effects.target.versionsAfter, 2)
  confirmFileBinding(store, owner, same.id, acknowledge(same.digest))
  const audit = store.one(
    'SELECT provenance FROM file_binding_corrections WHERE file_id=?',
    files.gamma1.id,
  )!
  assert.equal(JSON.parse(audit.provenance).overridesEpisodeSource, true)
  // The original numbering snapshot is history, never rewritten.
  assert.deepEqual(
    store.one('SELECT * FROM file_episode_sources WHERE file_id=?', files.gamma1.id),
    fes,
  )
  const toFilm = previewFileBinding(store, owner(), {
    fileId: files.gamma2.id,
    expectedRevision: 0,
    targetTitleId: beta,
    targetEpisodeId: null,
  })
  assert.equal(toFilm.change, 'series-to-movie')
  confirmFileBinding(store, owner, toFilm.id, acknowledge(toFilm.digest))
  const episodes = store.one('SELECT COUNT(*) n FROM episodes')!.n,
    titles = store.one('SELECT COUNT(*) n FROM titles')!.n,
    sources = store.one('SELECT COUNT(*) n FROM file_episode_sources')!.n
  await scanLibrary(store)
  await scanLibrary(store)
  assert.equal(
    store.one('SELECT episode_id FROM files WHERE id=?', files.gamma1.id)!.episode_id,
    e2,
  )
  const film = store.one('SELECT title_id,episode_id FROM files WHERE id=?', files.gamma2.id)!
  assert.equal(film.title_id, beta)
  assert.equal(film.episode_id, null)
  assert.equal(store.one('SELECT COUNT(*) n FROM episodes')!.n, episodes)
  assert.equal(store.one('SELECT COUNT(*) n FROM episodes WHERE title_id=?', beta)!.n, 0)
  assert.equal(store.one('SELECT COUNT(*) n FROM titles')!.n, titles)
  assert.equal(store.one('SELECT COUNT(*) n FROM file_episode_sources')!.n, sources)
  assert.equal(store.one('SELECT kind FROM titles WHERE id=?', beta)!.kind, 'movie')
  // Beta now has two film versions; Gamma keeps its two native episodes.
  assert.equal(mediaVersions(store, owner(), beta, null).versions.length, 2)
  assert.equal(mediaVersions(store, owner(), gamma, files.gamma1.episode_id).versions.length, 0)
})

test('previews refuse wrong targets, stale revisions and missing authority without writing', async (t) => {
  const { store, files, owner, profile, call, root } = await bindingFixture(t)
  const before = snapshot(store),
    bound = bindings(store)
  const preview = (body: Record<string, unknown>, as: Profile = owner()) =>
    status(() =>
      previewFileBinding(store, as, {
        fileId: files.alpha.id,
        expectedRevision: 0,
        targetTitleId: 'delta',
        targetEpisodeId: 'delta-1',
        ...body,
      }),
    )
  assert.equal(preview({ expectedRevision: 1 }), 409)
  assert.equal(preview({ targetEpisodeId: files.gamma1.episode_id }), 404)
  assert.equal(preview({ targetEpisodeId: 'delta-3' }), 404)
  assert.equal(preview({ targetEpisodeId: null }), 400)
  assert.equal(preview({ targetTitleId: files.beta.title_id }), 400)
  assert.equal(preview({ targetTitleId: files.alpha.title_id, targetEpisodeId: null }), 400)
  assert.equal(preview({ targetTitleId: 'missing-title' }), 404)
  assert.equal(preview({ fileId: 'missing-file' }), 404)
  assert.equal(preview({ unexpected: true }), 400)
  assert.equal(preview({ note: 'line\nbreak' }), 400)
  assert.equal(preview({}, profile(f_guest(store))), 403)
  assert.equal(preview({}, { ...owner(), accountId: 'demo-household' }), 403)
  // Restricted source and target titles reveal nothing to an age-limited administrator.
  assert.equal(preview({}, profile('limited')), 404)
  assert.equal(
    status(() => fileBindingSources(store, profile('limited'), files.alpha.title_id)),
    404,
  )
  assert.equal(preview({ targetTitleId: 'adult', targetEpisodeId: null }), 0)
  store.run('UPDATE titles SET age_rating=6 WHERE id=?', files.alpha.title_id)
  assert.equal(preview({ targetTitleId: 'adult', targetEpisodeId: null }, profile('limited')), 404)
  store.run('UPDATE titles SET age_rating=12 WHERE id=?', files.alpha.title_id)
  const http = await call('manage/file-bindings/previews', 'POST', {
    fileId: files.alpha.id,
    expectedRevision: 0,
    targetTitleId: 'delta',
    targetEpisodeId: 'delta-1',
    extra: 1,
  })
  assert.equal(http.status, 400)
  assert.equal((await call('manage/file-bindings/nope')).status, 404)
  assert.equal(
    (await call(`manage/file-bindings/titles/${files.alpha.title_id}`, 'POST', {})).status,
    404,
  )
  noLeak(root, http.text)
  assert.deepEqual(snapshot(store), before)
  assert.equal(bindings(store), bound)
  assert.equal(corrections(store), 0)
})
function f_guest(store: Store) {
  return store.one(
    "SELECT p.id FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE a.username='binding-guest'",
  )!.id as string
}

test('confirmation rechecks the file, binding, authority and target at commit and refuses with no writes', async (t) => {
  const f = await bindingFixture(t)
  const { store, files, paths, owner, profile, films } = f
  const review = (as: Profile = owner(), episode = 'delta-1', fileId = files.alpha.id) =>
    previewFileBinding(store, as, {
      fileId,
      expectedRevision: Number(
        store.one('SELECT revision FROM file_binding_current WHERE file_id=?', fileId)?.revision ??
          0,
      ),
      targetTitleId: 'delta',
      targetEpisodeId: episode,
    })
  const refused = (
    p: { id: string; digest: string },
    fresh: () => Profile = owner,
    now?: number,
    digest = p.digest,
  ) => {
    const before = snapshot(store),
      bound = bindings(store),
      count = corrections(store)
    const code = status(() => confirmFileBinding(store, fresh, p.id, acknowledge(digest), now))
    assert.deepEqual(snapshot(store), before)
    assert.equal(bindings(store), bound)
    assert.equal(corrections(store), count)
    return code
  }
  // Digest, expiry.
  let p = review()
  assert.equal(refused(p, owner, undefined, 'f'.repeat(64)), 409)
  assert.equal(refused(p, owner, Date.now() + 11 * 60000), 409)
  // A nanosecond-scale mtime change is a different physical state.
  p = review()
  const info = statSync(paths.alpha, { bigint: true })
  const seconds = Number(info.mtimeNs / 1000n) / 1e6
  await utimes(paths.alpha, Number(info.atimeMs) / 1000, seconds + 0.000002)
  const changed = statSync(paths.alpha, { bigint: true })
  assert.notEqual(changed.mtimeNs, info.mtimeNs)
  assert.equal(refused(p), 409)
  // A different file (new inode) under the same name.
  p = review()
  await copyFile(paths.alpha, `${paths.alpha}.copy`)
  await rename(`${paths.alpha}.copy`, paths.alpha)
  assert.equal(refused(p), 409)
  // A symlink in place of the regular file.
  p = review()
  await rename(paths.alpha, join(films, 'moved.bin'))
  await symlink(join(films, 'moved.bin'), paths.alpha)
  assert.equal(refused(p), 409)
  await rm(paths.alpha)
  // Missing file.
  assert.equal(refused(p), 404)
  await rename(join(films, 'moved.bin'), paths.alpha)
  // Offline library.
  p = review()
  await rename(films, `${films}-offline`)
  assert.ok([404, 409].includes(refused(p)))
  await rename(`${films}-offline`, films)
  // Authority revoked, age limit applied, profile switched.
  p = review()
  store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.account)
  assert.equal(refused(p), 403)
  assert.equal(refused(p), 403) // A refused retry stays refused.
  store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.account)
  store.run('UPDATE profiles SET age_limit=8 WHERE id=?', f.ownerId)
  assert.equal(refused(p), 404)
  store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.ownerId)
  assert.equal(
    refused(p, () => {
      throw new HttpError(409, 'The active profile changed.')
    }),
    409,
  )
  // Another administrator's review cannot be confirmed by this profile.
  assert.equal(
    refused(p, () => profile('deputy')),
    404,
  )
  // Target restricted after review.
  const deputy = review(profile('deputy'))
  store.run("UPDATE titles SET age_rating=16 WHERE id='delta'")
  store.run("UPDATE profiles SET age_limit=12 WHERE id='deputy'")
  assert.equal(
    refused(deputy, () => profile('deputy')),
    404,
  )
  store.run("UPDATE titles SET age_rating=12 WHERE id='delta'")
  store.run("UPDATE profiles SET age_limit=NULL WHERE id='deputy'")
  // Concurrent edit: two administrators reviewed the same file.
  const a = review(owner(), 'delta-1'),
    b = review(profile('deputy'), 'delta-2')
  const receiptB = confirmFileBinding(store, () => profile('deputy'), b.id, acknowledge(b.digest))
  assert.equal(receiptB.revision, 1)
  assert.equal(refused(a), 409)
  // Later correction: replaying the first review tells the truth about now.
  const c = review(owner(), 'delta-1')
  assert.equal(c.baseRevision, 1)
  const receiptC = confirmFileBinding(store, owner, c.id, acknowledge(c.digest))
  assert.equal(receiptC.revision, 2)
  const replay = confirmFileBinding(store, () => profile('deputy'), b.id, acknowledge(b.digest))
  assert.equal(replay.replayed, true)
  assert.equal(replay.revision, 1)
  assert.equal(replay.current.revision, 2)
  assert.equal(replay.current.superseded, true)
  assert.equal(replay.current.item!.episodeId, 'delta-1')
  assert.equal(replay.to!.episodeId, 'delta-2')
  assert.equal(corrections(store), 2)
  // Audit rows are append-only.
  assert.throws(() => store.run('UPDATE file_binding_corrections SET note=?', 'x'), /append-only/)
  assert.throws(() => store.run('DELETE FROM file_binding_corrections'), /append-only/)
})

test('a slow request body cannot carry a stale profile or age into a preview or confirmation', async (t) => {
  const { store, files, raw, device, ownerId } = await bindingFixture(t)
  const { handleRequest } = await import('../src/server/http.ts')
  const slow = async (path: string, body: unknown, during: () => void) => {
    const text = JSON.stringify(body),
      encoder = new TextEncoder()
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(text.slice(0, 10)))
        await gate
        controller.enqueue(encoder.encode(text.slice(10)))
        controller.close()
      },
    })
    const pending = handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        method: 'POST',
        body: stream,
        // @ts-expect-error Node's fetch Request needs duplex for streamed bodies.
        duplex: 'half',
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
        },
      }),
    )
    await new Promise((r) => setTimeout(r, 30))
    during()
    release()
    return (await pending).status
  }
  const proposal = {
    fileId: files.alpha.id,
    expectedRevision: 0,
    targetTitleId: 'delta',
    targetEpisodeId: 'delta-1',
  }
  assert.equal(
    await slow('manage/file-bindings/previews', proposal, () =>
      store.run("UPDATE devices SET active_profile_id='deputy' WHERE token=?", device),
    ),
    409,
  )
  store.run('UPDATE devices SET active_profile_id=? WHERE token=?', ownerId, device)
  assert.equal(store.one('SELECT COUNT(*) n FROM file_binding_previews')!.n, 0)
  const owner = (await import('../src/server/domain.ts')).active(store, device)
  const p = previewFileBinding(store, owner, proposal)
  assert.equal(
    await slow(`manage/file-bindings/previews/${p.id}/confirm`, acknowledge(p.digest), () =>
      store.run('UPDATE profiles SET age_limit=8 WHERE id=?', ownerId),
    ),
    404,
  )
  store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', ownerId)
  assert.equal(corrections(store), 0)
  assert.equal(
    store.one('SELECT title_id FROM files WHERE id=?', files.alpha.id)!.title_id,
    files.alpha.title_id,
  )
})

test('an in-flight library scan cannot overwrite or synthesize a binding corrected during it', async (t) => {
  const { store, files, owner, paths } = await bindingFixture(t)
  const gammaPath = paths.gamma1
  const p = previewFileBinding(store, owner(), {
    fileId: files.gamma1.id,
    expectedRevision: 0,
    targetTitleId: 'delta',
    targetEpisodeId: 'delta-1',
  })
  const original = store.all.bind(store)
  let fired = false
  ;(store as unknown as { all: Store['all'] }).all = ((sql: string, ...values: never[]) => {
    const rows = original(sql, ...values)
    // The scanner has just read the old binding; the correction lands now.
    if (!fired && sql.includes('LEFT JOIN file_binding_current') && values[0] === gammaPath) {
      fired = true
      confirmFileBinding(store, owner, p.id, acknowledge(p.digest))
    }
    return rows
  }) as Store['all']
  const episodes = store.one('SELECT COUNT(*) n FROM episodes')!.n,
    probes = snapshot(store, ['library_probes', 'file_episode_sources'])
  await assert.rejects(scanLibrary(store, { libraryId: 'shows' }), (error: HttpError) => {
    assert.equal(error.status, 409)
    assert.match(error.message, /corrected during the scan/)
    return true
  })
  ;(store as unknown as { all: Store['all'] }).all = original
  assert.equal(fired, true)
  assert.equal(
    store.one('SELECT title_id FROM files WHERE id=?', files.gamma1.id)!.title_id,
    'delta',
  )
  assert.equal(store.one('SELECT COUNT(*) n FROM episodes')!.n, episodes)
  assert.deepEqual(snapshot(store, ['library_probes', 'file_episode_sources']), probes)
  assert.equal(
    store.one("SELECT state FROM library_sources WHERE id='shows'")?.state ?? 'failed',
    'failed',
  )
  // A fresh scan then succeeds and keeps the reviewed binding.
  await scanLibrary(store, { libraryId: 'shows' })
  assert.equal(
    store.one('SELECT episode_id FROM files WHERE id=?', files.gamma1.id)!.episode_id,
    'delta-1',
  )
  assert.equal(store.one('SELECT COUNT(*) n FROM episodes')!.n, episodes)
})

test('a same-name move inside the library carries the reviewed binding to the new file id', async (t) => {
  const { store, files, paths, shows, owner } = await bindingFixture(t)
  const p = previewFileBinding(store, owner(), {
    fileId: files.gamma1.id,
    expectedRevision: 0,
    targetTitleId: 'delta',
    targetEpisodeId: 'delta-2',
  })
  confirmFileBinding(store, owner, p.id, acknowledge(p.digest))
  const { mkdir } = await import('node:fs/promises')
  await mkdir(join(shows, 'moved'))
  await rename(paths.gamma1, join(shows, 'moved', 'Gamma S01E01.mp4'))
  const episodes = store.one('SELECT COUNT(*) n FROM episodes')!.n
  await scanLibrary(store, { libraryId: 'shows' })
  const moved = store.one(
    'SELECT * FROM files WHERE path=?',
    join(shows, 'moved', 'Gamma S01E01.mp4'),
  )!
  assert.notEqual(moved.id, files.gamma1.id)
  assert.equal(moved.episode_id, 'delta-2')
  assert.equal(store.one('SELECT present FROM files WHERE id=?', files.gamma1.id)!.present, 0)
  assert.equal(
    store.one('SELECT action FROM file_binding_corrections WHERE file_id=?', moved.id)!.action,
    'carry',
  )
  await scanLibrary(store, { libraryId: 'shows' })
  assert.equal(
    store.one('SELECT episode_id FROM files WHERE id=?', moved.id)!.episode_id,
    'delta-2',
  )
  assert.equal(store.one('SELECT COUNT(*) n FROM episodes')!.n, episodes)
})

test('returning a reviewed physical file to an old path keeps its latest correction across restart', async (t) => {
  const f = await bindingFixture(t, { persistent: true })
  let store = f.state.store
  const movedPath = join(f.shows, 'returned', 'Gamma S01E01.mp4')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(join(f.shows, 'returned'))
  const originalHash = await sha256(f.paths.gamma1)
  const episodeCount = store.one('SELECT COUNT(*) n FROM episodes')!.n
  const correct = async (fileId: string, targetTitleId: string, targetEpisodeId: string | null) => {
    const expectedRevision =
      store.one('SELECT revision FROM file_binding_current WHERE file_id=?', fileId)?.revision ?? 0
    const preview = await f.call('manage/file-bindings/previews', 'POST', {
      fileId,
      expectedRevision,
      targetTitleId,
      targetEpisodeId,
    })
    assert.equal(preview.status, 201)
    const confirmed = await f.call(
      `manage/file-bindings/previews/${preview.body.id}/confirm`,
      'POST',
      acknowledge(preview.body.digest),
    )
    assert.equal(confirmed.status, 200)
  }
  await correct(f.files.gamma1.id, 'delta', 'delta-2')
  await rename(f.paths.gamma1, movedPath)
  await scanLibrary(store, { libraryId: 'shows' })
  const movedId = store.one('SELECT id FROM files WHERE path=?', movedPath)!.id as string
  await correct(movedId, 'delta', 'delta-1')
  store.close()
  f.state.store = store = new Store(f.database, f.storeOptions)
  await rename(movedPath, f.paths.gamma1)
  await scanLibrary(store, { libraryId: 'shows' })
  assert.equal(
    store.one('SELECT episode_id FROM files WHERE id=?', f.files.gamma1.id)!.episode_id,
    'delta-1',
  )
  assert.equal(
    store.one('SELECT revision FROM file_binding_current WHERE file_id=?', f.files.gamma1.id)!
      .revision,
    2,
  )
  const returnedAudit = store.one(
    'SELECT from_episode_id,to_episode_id,base_revision,revision FROM file_binding_corrections WHERE file_id=? ORDER BY rowid DESC LIMIT 1',
    f.files.gamma1.id,
  )!
  assert.equal(returnedAudit.from_episode_id, 'delta-2')
  assert.equal(returnedAudit.to_episode_id, 'delta-1')
  assert.equal(returnedAudit.base_revision, 1)
  assert.equal(returnedAudit.revision, 2)
  // Both paths now have history. Another round trip must carry a later cross-kind correction too.
  await rename(f.paths.gamma1, movedPath)
  await scanLibrary(store, { libraryId: 'shows' })
  await correct(movedId, f.files.beta.title_id, null)
  await rename(movedPath, f.paths.gamma1)
  await scanLibrary(store, { libraryId: 'shows' })
  const current = store.one(
    'SELECT title_id,episode_id,present FROM files WHERE id=?',
    f.files.gamma1.id,
  )!
  assert.equal(current.title_id, f.files.beta.title_id)
  assert.equal(current.episode_id, null)
  assert.equal(current.present, 1)
  await scanLibrary(store, { libraryId: 'shows' })
  assert.equal(store.one('SELECT COUNT(*) n FROM episodes')!.n, episodeCount)
  assert.equal(await sha256(f.paths.gamma1), originalHash)
  assert.equal(
    store.one(
      'SELECT from_episode_id,to_episode_id,action FROM file_binding_corrections WHERE file_id=? ORDER BY rowid DESC LIMIT 1',
      f.files.gamma1.id,
    )!.action,
    'carry',
  )
})

test('removing a hard-linked alias does not replace the reviewed binding at a continuously present path', async (t) => {
  const f = await bindingFixture(t)
  const { link, mkdir, unlink } = await import('node:fs/promises')
  const alias = join(f.shows, 'alias', 'Gamma S01E01.mp4')
  const first = previewFileBinding(f.store, f.owner(), {
    fileId: f.files.gamma1.id,
    expectedRevision: 0,
    targetTitleId: 'delta',
    targetEpisodeId: 'delta-2',
  })
  confirmFileBinding(f.store, f.owner, first.id, acknowledge(first.digest))
  await mkdir(join(f.shows, 'alias'))
  await link(f.paths.gamma1, alias)
  await scanLibrary(f.store, { libraryId: 'shows' })
  const aliasId = f.store.one('SELECT id FROM files WHERE path=?', alias)!.id as string
  const second = previewFileBinding(f.store, f.owner(), {
    fileId: aliasId,
    expectedRevision: 0,
    targetTitleId: 'delta',
    targetEpisodeId: 'delta-1',
  })
  confirmFileBinding(f.store, f.owner, second.id, acknowledge(second.digest))
  await unlink(alias)
  await scanLibrary(f.store, { libraryId: 'shows' })
  assert.equal(
    f.store.one('SELECT episode_id FROM files WHERE id=?', f.files.gamma1.id)!.episode_id,
    'delta-2',
  )
  assert.equal(
    f.store.one('SELECT revision FROM file_binding_current WHERE file_id=?', f.files.gamma1.id)!
      .revision,
    1,
  )
})

test('open playback under the old identity ends; old version progress cannot rebind or reveal the corrected file', async (t) => {
  const { store, files, owner, device, profile, call } = await bindingFixture(t)
  const beta = files.beta.title_id
  store.run('UPDATE titles SET age_rating=6 WHERE id=?', beta)
  const plain = await startPlayback(store, owner(), device, {
    fileId: files.beta.id,
    mode: 'direct',
  })
  const versioned = await startVersionPlayback(store, owner(), device, beta, {
    episodeId: null,
    fileId: files.beta.id,
    mode: 'direct',
  })
  const resource = (id: string) =>
    playbackResource(store, owner(), device, id, 'original', new Request('http://lantern.local/'))
      .then((r) => r.status)
      .catch((e: HttpError) => e.status)
  assert.equal(await resource(plain.id), 200)
  assert.equal(await resource(versioned.id), 200)
  const p = previewFileBinding(store, owner(), {
    fileId: files.beta.id,
    expectedRevision: 0,
    targetTitleId: 'adult',
    targetEpisodeId: null,
  })
  confirmFileBinding(store, owner, p.id, acknowledge(p.digest))
  assert.equal(await resource(plain.id), 409)
  assert.equal(await resource(versioned.id), 404)
  await assert.rejects(
    startVersionPlayback(store, owner(), device, beta, {
      episodeId: null,
      fileId: files.beta.id,
      mode: 'direct',
    }),
    (e: HttpError) => e.status === 404,
  )
  assert.equal(
    status(() =>
      saveVersionProgress(store, owner(), beta, {
        itemId: beta,
        fileId: files.beta.id,
        position: 10,
        duration: 60,
        completed: false,
      }),
    ),
    404,
  )
  const fresh = await startVersionPlayback(store, owner(), device, 'adult', {
    episodeId: null,
    fileId: files.beta.id,
    mode: 'direct',
  })
  assert.equal(await resource(fresh.id), 200)
  // The age-limited profile could stream it under the family-rated film; not now.
  store.run('UPDATE devices SET active_profile_id=? WHERE token=?', 'limited', device)
  const limited = profile('limited')
  assert.equal(
    status(() => mediaVersions(store, limited, 'adult', null)),
    404,
  )
  const stream = await call(`stream/${files.beta.id}`)
  assert.equal(stream.status, 404)
})

test('backup and restore keep the current binding and its append-only audit', async (t) => {
  const f = await bindingFixture(t, { persistent: true })
  const { files, owner, root } = f
  const p = previewFileBinding(f.state.store, owner(), {
    fileId: files.alpha.id,
    expectedRevision: 0,
    targetTitleId: 'delta',
    targetEpisodeId: 'delta-1',
  })
  confirmFileBinding(f.state.store, owner, p.id, acknowledge(p.digest))
  const current = JSON.stringify(f.state.store.all('SELECT * FROM file_binding_current'))
  const audit = JSON.stringify(f.state.store.all('SELECT * FROM file_binding_corrections'))
  f.state.store.close()
  await createBackup({ database: f.database, destination: join(root, 'backup') })
  const restored = await restoreBackup({
    source: join(root, 'backup'),
    destination: join(root, 'restored'),
  })
  f.state.store = new Store(restored.database, f.storeOptions)
  const store = f.state.store
  assert.equal(JSON.stringify(store.all('SELECT * FROM file_binding_current')), current)
  assert.equal(JSON.stringify(store.all('SELECT * FROM file_binding_corrections')), audit)
  assert.throws(() => store.run('DELETE FROM file_binding_corrections'), /append-only/)
  await scanLibrary(store)
  assert.equal(
    store.one('SELECT episode_id FROM files WHERE id=?', files.alpha.id)!.episode_id,
    'delta-1',
  )
})

test('rate limits apply per device to binding writes', async (t) => {
  const { call, files } = await bindingFixture(t)
  let last = 0
  for (let i = 0; i < 21; i++)
    last = (
      await call('manage/file-bindings/previews', 'POST', {
        fileId: files.alpha.id,
        expectedRevision: 99,
        targetTitleId: 'delta',
        targetEpisodeId: 'delta-1',
      })
    ).status
  assert.equal(last, 429)
})
