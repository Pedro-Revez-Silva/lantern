import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Store, id, digest } from '../../src/server/store.ts'
import { createAccount, attachAccount, selectProfile, active } from '../../src/server/domain.ts'
import { ensureSegmentSchema } from '../../src/server/episode-segments.ts'
import { ensurePartsSchema } from '../../src/server/episode-parts-store.ts'
import { handleRequest } from '../../src/server/http.ts'

export async function catalogueFixture(t: TestContext) {
  const base = join(homedir(), '.cache', 'agent-tmp')
  mkdirSync(base, { recursive: true })
  const root = await mkdtemp(join(base, 'lantern-feed-test-'))
  const media = join(root, 'media')
  mkdirSync(media)
  writeFileSync(join(media, 'seed.mp4'), 'readiness fixture')
  writeFileSync(join(media, 'subtitles.vtt'), 'WEBVTT\n\n')
  const store = new Store(join(root, 'lantern.sqlite'), {
    libraries: [{ id: 'fixture', name: 'Fixture', kind: 'mixed', path: media }],
    playbackCacheRoot: join(root, 'vod-cache'),
    iptvCacheRoot: join(root, 'live-cache'),
  })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  ensureSegmentSchema(store)
  ensurePartsSchema(store)
  const account = await createAccount(
    store,
    'feed-fixture',
    'public-feed-fixture-password',
    'Fixture',
  )
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = store.one('SELECT id FROM profiles WHERE account_id=?', account)!.id as string
  await selectProfile(store, device, owner)
  store.transaction(() => {
    for (let i = 0; i < 120; i++) {
      const titleId = `title-${String(i).padStart(3, '0')}`,
        series = i >= 20
      store.run(
        'INSERT INTO titles (id,name,kind,year,age_rating) VALUES (?,?,?,?,16)',
        titleId,
        titleId,
        series ? 'series' : 'movie',
        series ? 2010 : 2030,
      )
      for (let n = 0; n < (series ? 40 : 1); n++) {
        const fileId = `${titleId}-file-${n}`,
          episodeId = series ? `${titleId}-episode-${n}` : null
        const path = join(media, fileId + '.mp4')
        linkSync(join(media, 'seed.mp4'), path)
        if (episodeId)
          store.run(
            'INSERT INTO episodes VALUES (?,?,?,?,?)',
            episodeId,
            titleId,
            1,
            n + 1,
            `Episode ${n + 1}`,
          )
        store.run(
          "INSERT INTO files (id,title_id,episode_id,path,mime,duration,source,library_id) VALUES (?,?,?,?,'video/mp4',100,'library','fixture')",
          fileId,
          titleId,
          episodeId,
          path,
        )
        store.run(
          "INSERT INTO subtitles VALUES (?,?,?,'en','English')",
          fileId + '-sub',
          fileId,
          join(media, 'subtitles.vtt'),
        )
      }
    }
  })
  const request = async (path = 'catalogue/page') =>
    handleRequest(
      store,
      new Request('http://lantern.local/api/' + path, {
        headers: { Cookie: `lantern_device=${raw}`, 'X-Lantern-Profile': active(store, device).id },
      }),
    )
  const get = async (path = 'catalogue/page') => {
    const response = await request(path)
    assert.equal(response.status, 200)
    return await response.json()
  }
  return { root, media, store, get, request, owner, account, device, raw }
}
