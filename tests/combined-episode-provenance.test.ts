import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, rename, stat, link, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { combinedFixture, register, candidate } from './helpers/combined-episodes.ts'
import { requestTitle } from '../src/server/domain.ts'
import { torrentHash } from '../src/server/acquisition-connectors.ts'

// Run from a UNIQUE directory under /path/to/scratch. No network:
// fetch throws unless a synthetic downloader/indexer endpoint is intercepted.
test('production downloader import, rename, then registration provenance', async (t) => {
  const f = await combinedFixture(t)
  f.store.run("UPDATE titles SET year=2020 WHERE id='show'")
  const downloaded = join(f.root, 'downloads')
  await mkdir(downloaded)
  const old = join(downloaded, 'payload.mov')
  await rename(f.source.path, old)
  Object.assign(f.store.options, {
    downloadRoot: downloaded,
    downloadClientPath: '/downloads',
    prowlarrUrl: 'http://127.0.0.1:19421/prowlarr/',
    prowlarrKey: 'synthetic',
    qbittorrentUrl: 'http://127.0.0.1:19421/qb/',
    qbittorrentUsername: 'synthetic',
    qbittorrentPassword: 'synthetic',
  })
  const torrent = Buffer.from(
    'd4:infod6:lengthi1e4:name9:movie.mp412:piece lengthi16384e6:pieces20:01234567890123456789ee',
  )
  const hash = torrentHash(torrent)
  const priorFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    assert.equal(u.origin, 'http://127.0.0.1:19421')
    const json = (v: unknown) => Response.json(v)
    if (u.pathname.endsWith('/indexer'))
      return json([{ id: 7, name: 'Public', protocol: 'torrent', enable: true }])
    if (u.pathname.endsWith('/search'))
      return json([
        {
          guid: 'synthetic',
          title: 'Show 2020 S01E04 English',
          indexerId: 7,
          protocol: 'torrent',
          infoHash: hash,
          size: 1000000,
          seeders: 5,
          downloadUrl: 'http://127.0.0.1:19421/prowlarr/7/download',
        },
      ])
    if (u.pathname.endsWith('/download')) return new Response(torrent)
    if (u.pathname.endsWith('/auth/login'))
      return new Response('Ok.', { headers: { 'Set-Cookie': 'SID=synthetic; Path=/' } })
    if (u.pathname.endsWith('/torrents/info'))
      return json([
        { hash, progress: 1, amount_left: 0, state: 'uploading', save_path: '/downloads' },
      ])
    if (u.pathname.endsWith('/torrents/files'))
      return json([
        { index: 0, name: 'payload.mov', size: (await stat(old)).size, progress: 1, priority: 1 },
      ])
    throw Error('Unmocked synthetic endpoint ' + u.pathname)
  }
  t.after(() => {
    globalThis.fetch = priorFetch
  })
  await f.json('POST', 'acquisition/show/policy', {
    audioMode: 'auto',
    originalLanguage: 'en',
    minHeight: 0,
    maxHeight: null,
    note: '',
  })
  requestTitle(f.store, f.owner(), 'show', [1])
  const search: any = await f.json('POST', 'acquisition/show/search', {})
  assert.equal(search.results[0].rejected.length, 0, JSON.stringify(search.results[0].rejected))
  const job: any = await f.json('POST', 'acquisition/show/dispatch', {
    candidateId: search.results[0].id,
    seasons: [1],
    evidence: 'Synthetic release language and native season verified.',
  })
  const imported: any = await f.json('POST', `downloads/${job.id}/import`, {
    files: [{ index: 0, episodeId: 'show-e4', audioEvidence: '' }],
  })
  assert.equal(imported.state, 'imported')
  const original = f.store.one('SELECT id,episode_id,source FROM files WHERE path=?', old)!
  assert.equal(original.source, 'download')
  assert.equal(original.episode_id, 'show-e4')
  // Ordinary operator filesystem move; preserves physical identity and one link.
  await rename(old, f.source.path)
  const page = await candidate(f)
  const entry: any = page.entries.find((e) => e.name.endsWith('E02.mov'))
  console.log('renamed imported source candidate status:', entry.status)
  assert.equal(
    entry.status,
    'catalogued',
    'import provenance survives an ordinary filesystem rename',
  )
  assert.equal(f.count('combined_episode_sets'), 0)
})

test('a claimed inode is never an ordinary version through another catalogue pathname', async (t) => {
  const f = await combinedFixture(t)
  const { receipt } = await register(f)
  const ordinary = f.store.one("SELECT id,path FROM files WHERE episode_id='show-e3'")!
  await rm(ordinary.path)
  await link(f.source.path, ordinary.path)
  for (const method of ['GET', 'HEAD']) {
    assert.equal(
      (await f.request(method, `stream/${ordinary.id}`, undefined, { Range: 'bytes=0-1023' }))
        .status,
      404,
    )
  }
  assert.equal(
    (
      await f.request('POST', 'media-versions/show/playback', {
        fileId: ordinary.id,
        episodeId: 'show-e3',
        mode: 'auto',
      })
    ).status,
    404,
  )
  assert.equal(
    (await f.request('POST', 'playback', { fileId: ordinary.id, mode: 'auto' })).status,
    404,
  )
  const versions: any = await f.json('GET', 'media-versions/show?episode=show-e3')
  assert.equal(versions.versions.length, 0)
  const title: any = await f.json('GET', 'titles/show')
  const third = title.episodes.find((e: any) => e.id === 'show-e3')
  assert.equal(third.playable, null)
  assert.equal(third.fileId, null)
  assert.equal(f.count('combined_episode_sets'), 1)
  assert.equal(f.count('episode_file_segments'), 2)
  assert.ok(receipt.setId)
})
