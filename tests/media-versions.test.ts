import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { Store, id, digest } from '../src/server/store.ts'
import {
  active,
  attachAccount,
  createAccount,
  profiles,
  saveProgress,
  selectProfile,
} from '../src/server/domain.ts'
import { playbackResource, startPlayback } from '../src/server/playback.ts'
import {
  mediaVersionAdmin,
  mediaVersionLabelSchema,
  mediaVersions,
  saveVersionProgress,
  setMediaVersionLabel,
  startVersionPlayback,
} from '../src/server/media-versions.ts'
import {
  versionResumePoint,
  versionSwitchPrompt,
  VERSION_TIMING_NOTICE,
} from '../src/lib/media-versions.ts'
import { versionVideo, versionedHandler } from './helpers/media-versions.ts'

async function fixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'media-versions-'))
  const media = join(root, 'media'),
    outside = join(root, 'outside')
  await mkdir(media, { recursive: true })
  await mkdir(outside, { recursive: true })
  const store = new Store(':memory:', { mediaRoot: media, playbackCacheRoot: join(root, 'cache') })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const account = await createAccount(store, 'versions-owner', 'public-version-fixture', 'Owner')
  const other = await createAccount(store, 'versions-guest', 'public-version-fixture', 'Guest')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  attachAccount(store, device, other)
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('child',?,'Child','blue',8)",
    account,
  )
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar) VALUES ('partner',?,'Partner','sage')",
    account,
  )
  const ownerId = store.one('SELECT id FROM profiles WHERE account_id=? AND is_manager=1', account)!
    .id as string
  const guestId = store.one('SELECT id FROM profiles WHERE account_id=?', other)!.id as string
  await selectProfile(store, device, ownerId)
  store.run(
    `INSERT INTO titles (id,name,kind,age_rating,year) VALUES
     ('film','Fixture film','movie',12,2026),('show','Fixture show','series',12,2026),
     ('other','Other film','movie',12,2026),('family','Family film','movie',6,2026)`,
  )
  store.run(
    "INSERT INTO episodes VALUES ('show-1','show',1,1,'Pilot'),('show-2','show',1,2,'Second'),('other-ep','other',1,1,'Wrong')",
  )
  const a = await versionVideo(join(media, 'film', 'a.mp4'), { audio: ['eng', 'por'] })
  const b = await versionVideo(join(media, 'film', 'b.mp4'), { size: '320x180', subtitle: 'por' })
  const s1a = await versionVideo(join(media, 'show', 's1a.mp4'), { seconds: 20 })
  const s1b = await versionVideo(join(media, 'show', 's1b.mp4'), { seconds: 24 })
  const s2a = await versionVideo(join(media, 'show', 's2a.mp4'), { seconds: 20 })
  const o = await versionVideo(join(media, 'other', 'o.mp4'), { seconds: 10 })
  const fam = await versionVideo(join(media, 'family', 'f.mp4'), { seconds: 10 })
  const escaped = await versionVideo(join(outside, 'escaped.mp4'), { seconds: 10 })
  const file = (
    fileId: string,
    titleId: string,
    episodeId: string | null,
    path: string,
    duration: number,
    resolution: string,
    present = 1,
  ) =>
    store.run(
      'INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present) VALUES (?,?,?,?,?,?,?,?)',
      fileId,
      titleId,
      episodeId,
      path,
      'video/mp4',
      duration,
      resolution,
      present,
    )
  file('film-a', 'film', null, a, 60, '90p')
  file('film-b', 'film', null, b, 60, '180p')
  file('film-gone', 'film', null, join(media, 'film', 'deleted.mp4'), 60, '90p')
  file('film-absent', 'film', null, join(media, 'film', 'absent.mp4'), 60, '90p', 0)
  file('film-escaped', 'film', null, escaped, 10, '90p')
  file('show-1-a', 'show', 'show-1', s1a, 20, '90p')
  file('show-1-b', 'show', 'show-1', s1b, 24, '90p')
  file('show-2-a', 'show', 'show-2', s2a, 20, '90p')
  file('other-a', 'other', null, o, 10, '90p')
  file('family-a', 'family', null, fam, 10, '90p')
  const sub = async (subId: string, fileId: string, language: string, label: string) => {
    const path = join(media, `${subId}.vtt`)
    await writeFile(path, 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nSidecar\n')
    store.run(
      'INSERT INTO subtitles (id,file_id,path,language,label) VALUES (?,?,?,?,?)',
      subId,
      fileId,
      path,
      language,
      label,
    )
  }
  await sub('sub-a-en', 'film-a', 'en', 'English · A')
  await sub('sub-b-pt', 'film-b', 'pt-PT', 'Português · B')
  const owner = () => active(store, device)
  const profile = (profileId: string) => profiles(store, device).find((p) => p.id === profileId)!
  return { store, device, raw, root, media, owner, profile, ownerId, guestId, account, other }
}

test('version lists expose only present authorized files of exactly one item, with source facts and no paths', async (t) => {
  const { store, owner, profile, root } = await fixture(t)
  const list = mediaVersions(store, owner(), 'film', null)
  assert.deepEqual(
    list.versions.map((v) => [v.fileId, v.ordinal, v.displayName, v.isDefault, v.selected]),
    [
      ['film-a', 1, 'Version 1', true, true],
      ['film-b', 2, 'Version 2', false, false],
    ],
  )
  assert.equal(list.defaultFileId, 'film-a')
  const [a, b] = list.versions
  assert.equal(a.label, null)
  assert.equal(a.reviewed, false)
  assert.equal(b.resolution, '180p')
  assert.equal(b.container, 'MP4')
  assert.equal(b.duration, 60)
  assert.ok(b.sizeBytes! > 0)
  assert.equal(b.origin, 'library')
  // Sidecar subtitles are isolated per file.
  assert.deepEqual(
    a.subtitles.map((s) => s.id),
    ['sub-a-en'],
  )
  assert.deepEqual(
    b.subtitles.map((s) => s.id),
    ['sub-b-pt'],
  )
  assert.equal(a.resume.basis, 'none')
  const serialized = JSON.stringify(list)
  assert.equal(serialized.includes(root), false)
  assert.equal(serialized.includes('.mp4'), false)
  assert.equal(serialized.includes('.vtt'), false)

  const episode = mediaVersions(store, owner(), 'show', 'show-1')
  assert.deepEqual(
    episode.versions.map((v) => v.fileId),
    ['show-1-a', 'show-1-b'],
  )
  assert.equal(episode.itemId, 'show-1')
  assert.deepEqual(
    mediaVersions(store, owner(), 'show', 'show-2').versions.map((v) => v.fileId),
    ['show-2-a'],
  )
  assert.throws(() => mediaVersions(store, owner(), 'show', null), /Choose an episode/)
  assert.throws(() => mediaVersions(store, owner(), 'show', 'other-ep'), /not available/)
  assert.throws(() => mediaVersions(store, owner(), 'film', 'show-1'), /not available/)
  assert.throws(() => mediaVersions(store, profile('child'), 'film', null), /not available/)
  assert.equal(mediaVersions(store, profile('child'), 'family', null).versions.length, 1)
})

test('version playback rejects wrong titles, wrong episodes, absent and unauthorized files, before and after async work', async (t) => {
  const { store, device, owner, ownerId, media } = await fixture(t)
  const start = (titleId: string, episodeId: string | null, fileId: string) =>
    startVersionPlayback(store, owner(), device, titleId, {
      episodeId,
      fileId,
      mode: 'direct',
      cap: null,
    })
  const session = await start('film', null, 'film-b')
  assert.equal(session.fileId, 'film-b')
  assert.equal(session.width, 320)
  // Embedded tracks come from the selected file only.
  assert.deepEqual(
    session.subtitles.map((s) => s.language),
    ['pt'],
  )
  assert.equal((await start('film', null, 'film-a')).subtitles.length, 0)
  await assert.rejects(start('film', null, 'other-a'), /not available for this title or episode/)
  await assert.rejects(start('show', 'show-1', 'show-2-a'), /not available for this title/)
  await assert.rejects(start('show', 'show-2', 'show-1-b'), /not available for this title/)
  await assert.rejects(start('show', null, 'show-1-a'), /Choose an episode/)
  await assert.rejects(start('film', 'show-1', 'film-a'), /not available/)
  await assert.rejects(start('other', 'other-ep', 'other-a'), /not available/)
  await assert.rejects(start('film', null, 'film-absent'), /unavailable/)
  await assert.rejects(start('film', null, 'film-gone'), /no longer available/)
  await assert.rejects(start('film', null, 'film-escaped'), /outside the configured library/)
  // Legacy playback without an expectation keeps working.
  assert.equal(
    (await startPlayback(store, owner(), device, { fileId: 'film-a', mode: 'direct' })).fileId,
    'film-a',
  )

  // Reassignment while probing: the post-probe check fails closed.
  const racing = start('show', 'show-1', 'show-1-b')
  store.run("UPDATE files SET episode_id='show-2' WHERE id='show-1-b'")
  await assert.rejects(racing, /not available for this title or episode/)
  store.run("UPDATE files SET episode_id='show-1' WHERE id='show-1-b'")

  // Profile switch while probing.
  const switching = start('film', null, 'film-b')
  await selectProfile(store, device, 'partner')
  await assert.rejects(switching, /active profile changed/)
  await selectProfile(store, device, ownerId)

  // Media-root change while probing.
  const moving = start('film', null, 'film-a')
  store.options.mediaRoot = join(media, 'film', 'nowhere')
  await assert.rejects(moving, /outside the configured library|no longer available/)
  store.options.mediaRoot = media

  // An open session dies when its file stops belonging to the requested item.
  const live = await start('show', 'show-1', 'show-1-a')
  const resource = () =>
    playbackResource(
      store,
      owner(),
      device,
      live.id,
      'original',
      new Request('http://lantern.local/x', { headers: { Range: 'bytes=0-15' } }),
    )
  assert.equal((await resource()).status, 206)
  store.run("UPDATE files SET title_id='other',episode_id=NULL WHERE id='show-1-a'")
  await assert.rejects(resource(), /not available for this title or episode/)
  store.run("UPDATE files SET title_id='show',episode_id='show-1' WHERE id='show-1-a'")
  store.run("UPDATE titles SET kind='movie' WHERE id='show'")
  await assert.rejects(resource(), /not available for this title or episode/)
})

test('per-version progress keeps each file on its own timeline while ordinary resume and history keep working', async (t) => {
  const { store, owner, profile, ownerId } = await fixture(t)
  const save = (fileId: string, position: number, completed = false, key?: string) =>
    saveVersionProgress(store, owner(), 'film', {
      itemId: 'film',
      fileId,
      position,
      duration: 60,
      completed,
      sessionKey: key,
    })
  save('film-b', 40, false, 'session-version-b-000001')
  let list = mediaVersions(store, owner(), 'film', null)
  assert.equal(list.selectedFileId, 'film-b')
  assert.deepEqual(list.versions[1].resume, {
    position: 40,
    duration: 60,
    completed: false,
    basis: 'version',
  })
  // The default file never inherits another version's position.
  assert.equal(list.versions[0].resume.basis, 'none')
  assert.equal(versionResumePoint(list.versions[0]), 0)
  assert.equal(versionResumePoint(list.versions[1]), 40)
  // Ordinary progress still powers Continue Watching and history.
  assert.equal(
    store.one("SELECT position FROM progress WHERE profile_id=? AND item_id='film'", ownerId)!
      .position,
    40,
  )
  save('film-a', 12, false, 'session-version-a-000001')
  list = mediaVersions(store, owner(), 'film', null)
  assert.equal(list.selectedFileId, 'film-a')
  assert.equal(list.versions[0].resume.position, 12)
  assert.equal(list.versions[1].resume.position, 40)
  assert.equal(
    store.one('SELECT COUNT(*) n FROM viewing_sessions WHERE profile_id=?', ownerId)!.n,
    2,
  )

  // Another profile shares nothing.
  const partner = mediaVersions(store, profile('partner'), 'film', null)
  assert.equal(partner.selectedFileId, 'film-a')
  assert.ok(partner.versions.every((v) => v.resume.basis === 'none'))

  // A version-unaware write (older client, which plays the default) supersedes.
  saveProgress(store, owner(), 'film', 'film', 5, 60, false)
  list = mediaVersions(store, owner(), 'film', null)
  assert.equal(list.selectedFileId, 'film-a')
  assert.deepEqual(list.versions[0].resume, {
    position: 5,
    duration: 60,
    completed: false,
    basis: 'legacy',
  })
  assert.equal(list.versions[1].resume.basis, 'none')

  // Wrong attribution is rejected without touching progress.
  assert.throws(() => save('other-a', 30), /not available for this title or episode/)
  assert.throws(
    () =>
      saveVersionProgress(store, owner(), 'show', {
        itemId: 'show-1',
        fileId: 'show-2-a',
        position: 3,
        duration: 20,
        completed: false,
      }),
    /not available/,
  )
  assert.throws(
    () =>
      saveVersionProgress(store, profile('child'), 'film', {
        itemId: 'film',
        fileId: 'film-a',
        position: 3,
        duration: 60,
        completed: false,
      }),
    /not available/,
  )
  assert.equal(
    store.one("SELECT position FROM progress WHERE profile_id=? AND item_id='film'", ownerId)!
      .position,
    5,
  )

  // Completed versions replay from the beginning.
  save('film-b', 60, true)
  list = mediaVersions(store, owner(), 'film', null)
  assert.equal(list.selectedFileId, 'film-b')
  assert.equal(list.versions[1].resume.completed, true)
  assert.equal(versionResumePoint(list.versions[1]), 0)

  // The remembered version disappears: fall back to the default on its own timeline.
  save('film-b', 33)
  store.run("UPDATE files SET present=0 WHERE id='film-b'")
  list = mediaVersions(store, owner(), 'film', null)
  assert.equal(list.selectedFileId, 'film-a')
  assert.equal(list.selectionUnavailable, true)
  assert.equal(list.versions.length, 1)
  assert.equal(list.versions[0].resume.basis, 'version')
  assert.equal(list.versions[0].resume.position, 12)
  // Progress for a file that vanished mid-playback is still recorded for what was watched.
  save('film-b', 34)
  store.run("UPDATE files SET present=1 WHERE id='film-b'")
  assert.equal(mediaVersions(store, owner(), 'film', null).versions[1].resume.position, 34)

  // Episodes keep independent per-version positions, and next-episode state is untouched.
  saveVersionProgress(store, owner(), 'show', {
    itemId: 'show-1',
    fileId: 'show-1-b',
    position: 24,
    duration: 24,
    completed: true,
  })
  const episode = mediaVersions(store, owner(), 'show', 'show-1')
  assert.equal(episode.selectedFileId, 'show-1-b')
  assert.equal(mediaVersions(store, owner(), 'show', 'show-2').versions[0].resume.basis, 'none')
  assert.equal(
    store.one("SELECT completed FROM progress WHERE profile_id=? AND item_id='show-1'", ownerId)!
      .completed,
    1,
  )
})

test('operator labels are reviewed, revisioned and audited without changing file identity or provenance', async (t) => {
  const { store, device, owner, profile, guestId, root } = await fixture(t)
  store.run(
    "INSERT INTO file_episode_sources (file_id,episode_id,evidence,origin) VALUES ('show-1-b','show-1','fixture evidence','library')",
  )
  mediaVersions(store, owner(), 'film', null) // lazy schema (adds files.library_id once)
  const filesBefore = JSON.stringify(store.all('SELECT * FROM files ORDER BY id'))
  const provenanceBefore = JSON.stringify(store.all('SELECT * FROM file_episode_sources'))
  const admin = mediaVersionAdmin(store, owner(), 'film')
  assert.deepEqual(
    admin.items[0].files.map((f) => [f.fileId, f.available, f.ordinal]),
    [
      ['film-a', true, 1],
      ['film-b', true, 2],
      ['film-gone', false, null],
      ['film-absent', false, null],
      ['film-escaped', false, null],
    ],
  )
  assert.equal(JSON.stringify(admin).includes(root), false)
  setMediaVersionLabel(store, owner(), 'film', 'film-b', {
    label: 'Director’s cut',
    edition: 'directors-cut',
    note: 'Restored scenes.',
    expectedRevision: 0,
  })
  let list = mediaVersions(store, owner(), 'film', null)
  assert.equal(list.versions[1].displayName, 'Director’s cut')
  assert.equal(list.versions[1].reviewed, true)
  assert.equal(list.versions[1].note, 'Restored scenes.')
  assert.equal(list.versions[0].displayName, 'Version 1')
  // Stale review.
  assert.throws(
    () =>
      setMediaVersionLabel(store, owner(), 'film', 'film-b', {
        label: 'Something else',
        edition: null,
        expectedRevision: 0,
      }),
    /changed/,
  )
  // Edition only, then clear.
  setMediaVersionLabel(store, owner(), 'film', 'film-a', {
    label: null,
    edition: 'theatrical',
    expectedRevision: 0,
  })
  assert.equal(mediaVersions(store, owner(), 'film', null).versions[0].displayName, 'Theatrical')
  setMediaVersionLabel(store, owner(), 'film', 'film-b', {
    label: null,
    edition: null,
    expectedRevision: 1,
  })
  list = mediaVersions(store, owner(), 'film', null)
  assert.equal(list.versions[1].displayName, 'Version 2')
  assert.equal(list.versions[1].reviewed, false)
  const history = mediaVersionAdmin(store, owner(), 'film').items[0].files[1].history
  assert.deepEqual(
    history.map((e) => [e.action, e.before.label, e.after.label, e.actorName]),
    [
      ['clear', 'Director’s cut', null, 'Owner'],
      ['label', null, 'Director’s cut', 'Owner'],
    ],
  )
  // Only present, authorized files of this title can be labelled.
  for (const fileId of ['film-absent', 'film-gone', 'film-escaped', 'other-a'])
    assert.throws(
      () =>
        setMediaVersionLabel(store, owner(), 'film', fileId, {
          label: 'Nope',
          edition: null,
          expectedRevision: 0,
        }),
      /not available for this title/,
    )
  // Server administrators only; no age-limited bypass either.
  await selectProfile(store, device, guestId)
  assert.throws(() => mediaVersionAdmin(store, active(store, device), 'film'), /household owner/)
  assert.throws(
    () =>
      setMediaVersionLabel(store, active(store, device), 'film', 'film-a', {
        label: 'Guest',
        edition: null,
        expectedRevision: 1,
      }),
    /household owner/,
  )
  assert.throws(() => mediaVersionAdmin(store, profile('child'), 'film'), /household owner/)
  // Strict body: no paths, no control characters.
  assert.equal(
    mediaVersionLabelSchema.safeParse({
      label: 'x',
      edition: null,
      expectedRevision: 0,
      path: '/x',
    }).success,
    false,
  )
  assert.equal(
    mediaVersionLabelSchema.safeParse({ label: 'a\u0007b', edition: null, expectedRevision: 0 })
      .success,
    false,
  )
  assert.equal(JSON.stringify(store.all('SELECT * FROM files ORDER BY id')), filesBefore)
  assert.equal(JSON.stringify(store.all('SELECT * FROM file_episode_sources')), provenanceBefore)
})

test('HTTP contract authenticates, enforces the profile header and strict bodies, and streams the chosen version', async (t) => {
  const { store, raw, ownerId } = await fixture(t)
  const handle = versionedHandler(store)
  const call = (path: string, method = 'GET', body?: unknown, profileId = ownerId) =>
    handle(
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'X-Lantern-Profile': profileId,
          'Content-Type': 'application/json',
        },
        ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
      }),
    )
  const list = await call('media-versions/film')
  assert.equal(list.status, 200)
  assert.equal((await list.json()).versions.length, 2)
  assert.equal((await call('media-versions/show?episode=show-2')).status, 200)
  assert.equal((await call('media-versions/show')).status, 400)
  assert.equal((await call('media-versions/film', 'GET', undefined, 'partner')).status, 409)
  const anonymous = await handle(new Request('http://lantern.local/api/media-versions/film'))
  assert.equal(anonymous.status, 401)
  const playback = await call('media-versions/film/playback', 'POST', {
    episodeId: null,
    fileId: 'film-b',
    mode: 'direct',
    cap: null,
  })
  assert.equal(playback.status, 200)
  const session = await playback.json()
  assert.equal(session.fileId, 'film-b')
  const media = await handle(
    new Request(`http://lantern.local${session.url}`, {
      headers: { Cookie: `lantern_device=${raw}`, Range: 'bytes=0-7' },
    }),
  )
  assert.equal(media.status, 206)
  assert.equal(
    (
      await call('media-versions/film/playback', 'POST', {
        episodeId: null,
        fileId: 'other-a',
        mode: 'direct',
        cap: null,
      })
    ).status,
    404,
  )
  assert.equal(
    (
      await call('media-versions/film/playback', 'POST', {
        episodeId: null,
        fileId: 'film-b',
        mode: 'direct',
        cap: null,
        path: '/etc/passwd',
      })
    ).status,
    400,
  )
  assert.equal(
    (
      await call('media-versions/film/progress', 'POST', {
        itemId: 'film',
        fileId: 'film-b',
        position: 20,
        duration: 60,
        completed: false,
        sessionKey: 'http-version-session-0001',
      })
    ).status,
    200,
  )
  assert.equal((await (await call('media-versions/film')).json()).selectedFileId, 'film-b')
  const forged = await handle(
    new Request('http://lantern.local/api/media-versions/film/progress', {
      method: 'POST',
      headers: { Cookie: `lantern_device=${raw}`, 'Content-Type': 'application/json' },
      body: '{}',
    }),
  )
  assert.equal(forged.status, 403)
  const label = await call('media-versions/film/labels/film-b', 'POST', {
    label: 'Extended',
    edition: 'extended',
    expectedRevision: 0,
  })
  assert.equal(label.status, 200)
  assert.equal((await call('media-versions/film/manage')).status, 200)
  assert.equal((await call('media-versions/film/unknown')).status, 404)
  assert.equal((await call('media-versions/%E0%A4%A/manage')).status, 404)
})

test('switch copy is explicit about timing and never offers a carried-over position', () => {
  const from = { displayName: 'Theatrical' }
  const to = {
    fileId: 'b',
    ordinal: 2,
    label: 'Extended',
    edition: 'extended',
    note: null,
    reviewed: true,
    displayName: 'Extended',
    isDefault: false,
    selected: false,
    duration: 9000,
    resolution: '1080p',
    container: 'MP4',
    sizeBytes: 1,
    origin: 'library',
    libraryName: 'Films',
    subtitles: [],
    resume: { position: 0, duration: 0, completed: false, basis: 'none' },
  } as const
  const fresh = versionSwitchPrompt(from, { ...to, subtitles: [] }, 1800, 0)
  assert.equal(fresh.resume, null)
  assert.match(fresh.body, new RegExp(VERSION_TIMING_NOTICE.slice(0, 40)))
  assert.match(fresh.body, /30:00/)
  assert.equal(fresh.restart, 'Start Extended from the beginning')
  const own = versionSwitchPrompt(from, { ...to, subtitles: [] }, 1800, 3725)
  assert.equal(own.resume, 'Resume Extended at 1:02:05')
})
