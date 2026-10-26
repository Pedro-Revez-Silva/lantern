import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Store, seedDemo, id, digest, type Row } from '../src/server/store.ts'
import {
  active,
  profiles,
  attachAccount,
  selectProfile,
  requestTitle,
  requestDetails,
  setRequestPolicy,
  reviewRequest,
} from '../src/server/domain.ts'
import {
  acquisitionPolicy,
  assessRelease,
  updateAcquisitionPolicy,
} from '../src/server/acquisition-policy.ts'
import {
  acquisitionContext,
  searchReleases,
  dispatchRelease,
  refreshJob,
  reviewDownloadPolicy,
  downloadDetails,
  importDownload,
} from '../src/server/acquisition.ts'
import { torrentHash, downloadArtifact } from '../src/server/acquisition-connectors.ts'
import { handleRequest } from '../src/server/http.ts'
const run = promisify(execFile)
const torrent = Buffer.from(
  'd4:infod6:lengthi1e4:name9:movie.mp412:piece lengthi16384e6:pieces20:01234567890123456789ee',
)
const hash = torrentHash(torrent)
async function fixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'acquisition-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const state = {
    releaseTitle: 'Sintel 2010 English 720p',
    indexerId: 7,
    protocol: 'torrent',
    tmdbId: 0,
    torrent: null as Row | null,
    files: [] as Row[],
    addCalls: 0,
    dropAdd: false,
    rejectAdd: false,
    searchQueries: [] as URLSearchParams[],
    requests: [] as string[],
    posts: [] as string[],
    indexers: [
      { id: 7, name: 'PT-PT Indexer', definitionName: 'PT-PT Indexer', enable: true, protocol: 'torrent' },
      { id: 8, name: 'Public', definitionName: 'Other', enable: true, protocol: 'torrent' },
      { id: 9, name: 'PT-PT Indexer', definitionName: 'Other', enable: true, protocol: 'torrent' },
    ],
  }
  const server = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://fixture')
    state.requests.push(u.pathname)
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c)
    const body = Buffer.concat(chunks).toString()
    if (
      u.pathname.startsWith('/prowlarr/') &&
      req.headers['x-api-key'] !== 'fixture-prowlarr-key'
    ) {
      res.statusCode = 401
      res.end('fixture-prowlarr-key')
      return
    }
    res.setHeader('Content-Type', 'application/json')
    if (u.pathname === '/prowlarr/api/v1/indexer') {
      res.end(JSON.stringify(state.indexers))
      return
    }
    if (u.pathname === '/prowlarr/api/v1/search') {
      state.searchQueries.push(u.searchParams)
      res.end(
        JSON.stringify([
          {
            guid: 'private-guid',
            title: state.releaseTitle,
            indexerId: state.indexerId,
            tmdbId: state.tmdbId,
            size: 1000000,
            seeders: 5,
            protocol: state.protocol,
            infoHash: hash,
            downloadUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/prowlarr/${state.indexerId}/download?apikey=fixture-prowlarr-key&link=private`,
          },
        ]),
      )
      return
    }
    if (/^\/prowlarr\/\d+\/download$/.test(u.pathname)) {
      res.setHeader('Content-Type', 'application/x-bittorrent')
      res.end(torrent)
      return
    }
    if (u.pathname === '/qb/api/v2/auth/login') {
      assert.equal(new URLSearchParams(body).get('username'), 'fixture-user')
      assert.equal(new URLSearchParams(body).get('password'), 'fixture-password')
      res.setHeader('Set-Cookie', 'SID=fixture-session; HttpOnly; Path=/')
      res.end('Ok.')
      return
    }
    if (req.headers.cookie !== 'SID=fixture-session') {
      res.statusCode = 403
      res.end()
      return
    }
    if (u.pathname === '/qb/api/v2/torrents/info') {
      res.end(JSON.stringify(state.torrent ? [state.torrent] : []))
      return
    }
    if (u.pathname === '/qb/api/v2/torrents/files') {
      res.end(JSON.stringify(state.files))
      return
    }
    if (u.pathname === '/qb/api/v2/torrents/add') {
      state.addCalls++
      state.posts.push(body)
      if (state.rejectAdd) {
        res.end('Fails.')
        return
      }
      state.torrent = {
        hash,
        progress: 0.25,
        amount_left: 750000,
        state: 'downloading',
        save_path: '/downloads',
      }
      if (state.dropAdd) {
        res.destroy()
        return
      }
      res.end('Ok.')
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  )
  const port = (server.address() as { port: number }).port
  const store = new Store(':memory:', {
    demo: true,
    allowDemoAcquisition: true,
    prowlarrUrl: `http://127.0.0.1:${port}/prowlarr/`,
    prowlarrKey: 'fixture-prowlarr-key',
    ptPtIndexerId: 7,
    qbittorrentUrl: `http://127.0.0.1:${port}/qb/`,
    qbittorrentUsername: 'fixture-user',
    qbittorrentPassword: 'fixture-password',
    downloadRoot: root,
    downloadClientPath: '/downloads',
  })
  await seedDemo(store)
  t.after(() => store.close())
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, 'demo-household')
  await selectProfile(store, device, 'pedro')
  const pedro = active(store, device),
    sofia = profiles(store, device).find((p) => p.id === 'sofia')!
  const req = (path: string, method = 'GET', body?: unknown, profile = 'pedro') =>
    new Request(`http://lantern.local/api/${path}`, {
      method,
      headers: {
        Cookie: `lantern_device=${raw}`,
        Origin: 'http://lantern.local',
        'X-Lantern-Request': '1',
        'X-Lantern-Profile': profile,
      },
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
    })
  const policy = (titleId: string, language = 'en', minHeight = 0) =>
    updateAcquisitionPolicy(store, store.one('SELECT * FROM titles WHERE id=?', titleId)!, {
      audioMode: 'auto',
      originalLanguage: language,
      minHeight,
      maxHeight: null,
      note: '',
    })
  return { store, pedro, sofia, state, root, req, policy }
}
async function video(
  root: string,
  language = 'eng',
  name = 'payload/video.mp4',
  size = '1280x720',
) {
  const path = join(root, name)
  await mkdir(resolve(path, '..'), { recursive: true })
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    `color=c=black:s=${size}:d=0.5`,
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=48000:cl=stereo',
    '-t',
    '0.5',
    '-c:v',
    'libx264',
    '-threads',
    '1',
    '-c:a',
    'aac',
    '-metadata:s:a:0',
    `language=${language}`,
    '-y',
    path,
  ])
  return { index: 0, name, size: (await stat(path)).size, progress: 1, priority: 1 }
}
test('family acquisition classification preserves missing-rating fallbacks and named exceptions', async (t) => {
  const { store } = await fixture(t)
  for (const name of ['Sample Family Film', 'Sample Family Film 2', 'Sample Family Film 3']) {
    store.run('INSERT INTO titles (id,name,year,kind) VALUES (?,?,2024,?)', name, name, 'movie')
    assert.equal(
      acquisitionPolicy(store, store.one('SELECT * FROM titles WHERE id=?', name)!).audio,
      'pt-PT',
    )
  }
  store.run(
    'INSERT INTO titles (id,name,genres) VALUES (?,?,?)',
    'family',
    'New family film',
    JSON.stringify(['Family']),
  )
  assert.equal(
    acquisitionPolicy(store, store.one('SELECT * FROM titles WHERE id=?', 'family')!).audio,
    'pt-PT',
  )
  store.run('INSERT INTO titles (id,name) VALUES (?,?)', 'unknown', 'Unknown')
  assert.equal(
    acquisitionPolicy(store, store.one('SELECT * FROM titles WHERE id=?', 'unknown')!).audio,
    'blocked',
  )
})
test('PT-PT search enforces both trusted PT-PT indexer identity and explicit release evidence', async (t) => {
  const { store, pedro, state } = await fixture(t)
  state.releaseTitle = 'Wing It! 2023 720p PT-BR'
  let search = await searchReleases(store, pedro, 'wing-it')
  assert.equal(state.searchQueries[0].get('indexerIds'), '7')
  assert.match(search.results[0].rejected.join(' '), /Explicit PT-PT/)
  state.releaseTitle = 'Wing It! 2023 720p PT-PT'
  state.indexerId = 8
  search = await searchReleases(store, pedro, 'wing-it')
  assert.match(search.results[0].rejected.join(' '), /PT-PT/)
  state.indexerId = 9
  search = await searchReleases(store, pedro, 'wing-it')
  assert.match(search.results[0].rejected.join(' '), /PT-PT/)
  state.indexerId = 7
  search = await searchReleases(store, pedro, 'wing-it')
  assert.deepEqual(search.results[0].rejected, [])
  const serialized = JSON.stringify(search)
  for (const secret of ['fixture-prowlarr-key', 'private-guid', 'downloadUrl', 'magnetUrl'])
    assert.equal(serialized.includes(secret), false)
})
test('original audio, quality limits and stable title evidence are checked again before dispatch', async (t) => {
  const { store, pedro, state, policy } = await fixture(t)
  policy('sintel', 'en', 720)
  const first = await searchReleases(store, pedro, 'sintel')
  assert.deepEqual(first.results[0].rejected, [])
  policy('sintel', 'en', 1080)
  await assert.rejects(
    dispatchRelease(store, pedro, 'sintel', first.results[0].id, '', null),
    /policy changed/,
  )
  assert.equal(state.addCalls, 0)
  state.releaseTitle = 'Different Film 2010 English 2160p'
  let search = await searchReleases(store, pedro, 'sintel')
  assert.match(search.results[0].rejected.join(' '), /identity|title\/year/)
  state.releaseTitle = 'Sintel 2010 English HDCAM 2160p'
  search = await searchReleases(store, pedro, 'sintel')
  assert.match(search.results[0].rejected.join(' '), /Camera/)
})
test('dispatch is admin-only, requires approved interest and coalesces concurrent submissions', async (t) => {
  const { store, pedro, sofia, state, policy, req } = await fixture(t)
  policy('sintel')
  await assert.rejects(searchReleases(store, sofia, 'sintel'), /household owner/)
  assert.equal(
    (
      await handleRequest(
        store,
        req('acquisition/sintel/dispatch', 'POST', { candidateId: 'x' }, 'sofia'),
      )
    ).status,
    409,
  )
  const search = await searchReleases(store, pedro, 'sintel')
  const result = await Promise.all([
    dispatchRelease(store, pedro, 'sintel', search.results[0].id, '', null),
    dispatchRelease(store, pedro, 'sintel', search.results[0].id, '', null),
  ])
  assert.equal(result[0].id, result[1].id)
  assert.equal(state.addCalls, 1)
  for (const post of state.posts) {
    assert.equal(post.includes('ratioLimit'), false)
    assert.equal(post.includes('seedingTimeLimit'), false)
    assert.equal(post.includes('skip_checking'), true)
  }
  assert.equal(
    state.requests.some((p) => /delete|pause|stop|setShareLimits/.test(p)),
    false,
  )
  const detail = requestDetails(store, pedro, 'sintel')
  assert.equal(detail.simulated, false)
  assert.equal(detail.status, 'downloading')
  assert.equal(detail.canSimulate, false)
})
test('uncertain dispatch reconciles the exact torrent hash without resubmitting or altering existing payloads', async (t) => {
  const { store, pedro, state, policy } = await fixture(t)
  policy('sintel')
  state.dropAdd = true
  const search = await searchReleases(store, pedro, 'sintel'),
    candidate = search.results[0].id
  const job = await dispatchRelease(store, pedro, 'sintel', candidate, '', null)
  assert.equal(job.state, 'unknown')
  assert.equal(state.addCalls, 1)
  assert.equal(
    (await dispatchRelease(store, pedro, 'sintel', candidate, '', null)).state,
    'unknown',
  )
  assert.equal(state.addCalls, 1)
  const reconciled = await refreshJob(store, pedro, job.id)
  assert.equal(reconciled.state, 'downloading')
  assert.equal(reconciled.progress, 25)
  assert.equal(state.addCalls, 1)
})
test('existing payloads are adopted without downloader mutations and partial downloads cannot be imported', async (t) => {
  const { store, pedro, state, policy } = await fixture(t)
  policy('sintel')
  state.torrent = {
    hash,
    progress: 0.5,
    amount_left: 500,
    state: 'downloading',
    save_path: '/downloads',
  }
  const search = await searchReleases(store, pedro, 'sintel'),
    job = await dispatchRelease(store, pedro, 'sintel', search.results[0].id, '', null)
  assert.equal(state.addCalls, 0)
  assert.match(job.message, /existing payload/)
  await assert.rejects(
    importDownload(store, pedro, job.id, [{ index: 0, audioEvidence: '' }]),
    /completion/,
  )
})
test('completed media is probed, imported into stable native identity and streamed without moving or modifying the payload', async (t) => {
  const { store, pedro, state, root, policy, req } = await fixture(t)
  policy('sintel')
  const search = await searchReleases(store, pedro, 'sintel'),
    job = await dispatchRelease(store, pedro, 'sintel', search.results[0].id, '', null)
  state.files = [await video(root)]
  state.torrent = { hash, progress: 1, amount_left: 0, state: 'uploading', save_path: '/downloads' }
  assert.equal((await refreshJob(store, pedro, job.id)).state, 'validating')
  const files = await downloadDetails(store, pedro, job.id)
  assert.equal(files.files![0].name, 'payload/video.mp4')
  const imported = await importDownload(store, pedro, job.id, [{ index: 0, audioEvidence: '' }])
  assert.equal(imported.state, 'imported')
  const request = requestDetails(store, pedro, 'sintel')
  assert.equal(request.status, 'ready')
  assert.equal(request.title.id, 'sintel')
  const response = await handleRequest(store, req(`stream/${request.title.fileId}`))
  assert.equal(response.status, 200)
  assert.ok((await response.arrayBuffer()).byteLength > 100)
  assert.equal(
    store.one('SELECT source FROM files WHERE id=?', request.title.fileId!)!.source,
    'download',
  )
  assert.match(
    store.one('SELECT evidence FROM download_files WHERE job_id=?', job.id)!.evidence,
    /eng/,
  )
})
test('generic Portuguese audio tags require explicit variant verification even after a PT-PT-labelled release', async (t) => {
  const { store, pedro, state, root } = await fixture(t)
  requestTitle(store, pedro, 'wing-it')
  state.releaseTitle = 'Wing It! 2023 PT-PT 720p'
  const search = await searchReleases(store, pedro, 'wing-it'),
    job = await dispatchRelease(store, pedro, 'wing-it', search.results[0].id, '', null)
  state.files = [await video(root, 'por')]
  state.torrent = { hash, progress: 1, amount_left: 0, state: 'uploading', save_path: '/downloads' }
  await assert.rejects(
    importDownload(store, pedro, job.id, [{ index: 0, audioEvidence: '' }]),
    /variant/,
  )
  assert.equal(store.one('SELECT file_id FROM download_files WHERE job_id=?', job.id), undefined)
  assert.equal(
    (
      await importDownload(store, pedro, job.id, [
        { index: 0, audioEvidence: 'Manually verified Portugal Portuguese dialogue.' },
      ])
    ).state,
    'imported',
  )
})
test('episode import requires an explicit native mapping and keeps scene/broadcast numbers independent', async (t) => {
  const { store, pedro, state, root, policy } = await fixture(t)
  policy('film-club')
  store.run(
    'INSERT INTO episodes (id,title_id,season,number,name) VALUES (?,?,?,?,?)',
    'scene-mapped',
    'film-club',
    5,
    13,
    'Yanni-style mapping fixture',
  )
  requestTitle(store, pedro, 'film-club', [5])
  state.releaseTitle = 'Blender Film Club 2026 S06E13 English 720p'
  const search = await searchReleases(store, pedro, 'film-club')
  const job = await dispatchRelease(
    store,
    pedro,
    'film-club',
    search.results[0].id,
    'Source scene S06E13 is native season 5 episode 13.',
    [5],
  )
  state.files = [await video(root, 'eng', 'payload/Show.S06E13.mp4')]
  state.torrent = { hash, progress: 1, amount_left: 0, state: 'uploading', save_path: '/downloads' }
  await assert.rejects(
    importDownload(store, pedro, job.id, [{ index: 0, audioEvidence: '' }]),
    /exact native episode/,
  )
  await importDownload(store, pedro, job.id, [
    { index: 0, episodeId: 'scene-mapped', audioEvidence: '' },
  ])
  assert.equal(store.one('SELECT season FROM episodes WHERE id=?', 'scene-mapped')!.season, 5)
  assert.equal(
    store.one('SELECT episode_id FROM files WHERE source=?', 'download')!.episode_id,
    'scene-mapped',
  )
  assert.equal(requestDetails(store, pedro, 'film-club').availability, 'ready')
})
test('torrent parsing verifies raw info bytes, rejects malformed/v2-only artifacts and constrains download origins', async (t) => {
  const { store } = await fixture(t)
  const start = torrent.indexOf(Buffer.from('d6:length'))
  assert.equal(
    hash,
    createHash('sha1')
      .update(torrent.subarray(start, torrent.length - 1))
      .digest('hex'),
  )
  assert.throws(() => torrentHash(Buffer.from('d4:infod4:name1:xeee')), /torrent|v1/)
  assert.throws(() => torrentHash(Buffer.from('garbage')), /Invalid torrent/)
  await assert.rejects(
    downloadArtifact(store, { downloadUrl: 'https://elsewhere.example/7/download', indexerId: 7 }),
    /configured Prowlarr/,
  )
})

test('pending and declined interests cannot dispatch; approval enables acquisition without losing attribution', async (t) => {
  const { store, pedro, sofia, state, policy } = await fixture(t)
  store.run(
    'INSERT INTO titles (id,name,year,age_rating) VALUES (?,?,?,?)',
    'pending',
    'Pending Story',
    2025,
    16,
  )
  policy('pending')
  setRequestPolicy(store, pedro, sofia.accountId, true)
  requestTitle(store, sofia, 'pending')
  state.releaseTitle = 'Pending Story 2025 English 720p'
  const search = await searchReleases(store, pedro, 'pending'),
    candidate = search.results[0].id
  await assert.rejects(
    dispatchRelease(store, pedro, 'pending', candidate, '', null),
    /approved request/,
  )
  assert.equal(state.addCalls, 0)
  const own = requestDetails(store, sofia, 'pending')
  reviewRequest(store, pedro, own.id, 'declined', 'No suitable source yet.')
  await assert.rejects(
    dispatchRelease(store, pedro, 'pending', candidate, '', null),
    /approved request/,
  )
  reviewRequest(store, pedro, own.id, 'approved', 'Suitable release found.')
  await dispatchRelease(store, pedro, 'pending', candidate, '', null)
  assert.equal(state.addCalls, 1)
  assert.equal(requestDetails(store, sofia, 'pending').id, own.id)
})
test('configured services reject public demo access and source identity changes cannot bypass the policy', async (t) => {
  const { store, pedro, state } = await fixture(t)
  state.releaseTitle = 'Wing It! 2023 PT-PT 720p'
  requestTitle(store, pedro, 'wing-it')
  const search = await searchReleases(store, pedro, 'wing-it')
  state.indexers[0].definitionName = 'Other'
  await assert.rejects(
    dispatchRelease(store, pedro, 'wing-it', search.results[0].id, '', null),
    /PT-PT/,
  )
  assert.equal(state.addCalls, 0)
  store.options.allowDemoAcquisition = false
  assert.throws(() => acquisitionContext(store, pedro, 'wing-it'), /Demo profiles/)
  await assert.rejects(searchReleases(store, pedro, 'wing-it'), /Demo profiles/)
})
test('changed policies require explicit release review and imported paths remain inside the mapped root', async (t) => {
  const { store, pedro, state, policy } = await fixture(t)
  policy('sintel')
  const search = await searchReleases(store, pedro, 'sintel'),
    job = await dispatchRelease(store, pedro, 'sintel', search.results[0].id, '', null)
  updateAcquisitionPolicy(store, store.one('SELECT * FROM titles WHERE id=?', 'sintel')!, {
    audioMode: 'auto',
    originalLanguage: 'en',
    minHeight: 0,
    maxHeight: 1080,
    note: 'Limit this title to 1080p.',
  })
  state.torrent = { hash, progress: 1, amount_left: 0, state: 'uploading', save_path: '/downloads' }
  await assert.rejects(
    importDownload(store, pedro, job.id, [{ index: 0, audioEvidence: '' }]),
    /policy changed/,
  )
  const reviewed = await reviewDownloadPolicy(
    store,
    pedro,
    job.id,
    'The English 720p release meets the revised cap.',
  )
  assert.equal(reviewed.policy.maxHeight, 1080)
  assert.deepEqual(
    store
      .all('SELECT action FROM acquisition_audit WHERE job_id=? ORDER BY rowid', job.id)
      .map((a) => a.action),
    ['dispatch', 'policy-review'],
  )
  state.files = [{ index: 0, name: '../outside.mp4', size: 1, progress: 1, priority: 1 }]
  await assert.rejects(
    importDownload(store, pedro, job.id, [{ index: 0, audioEvidence: '' }]),
    /outside/,
  )
  state.torrent.save_path = '/unmapped'
  await assert.rejects(downloadDetails(store, pedro, job.id), /save path/)
  assert.equal(store.one('SELECT COUNT(*) n FROM download_files')!.n, 0)
})

test('a removed payload can be requested again without exposing partial files or losing request identity', async (t) => {
  const { store, pedro, state, root, policy } = await fixture(t)
  policy('sintel')
  const search = await searchReleases(store, pedro, 'sintel'),
    candidate = search.results[0].id,
    job = await dispatchRelease(store, pedro, 'sintel', candidate, '', null)
  state.files = [await video(root)]
  state.torrent = { hash, progress: 1, amount_left: 0, state: 'uploading', save_path: '/downloads' }
  await importDownload(store, pedro, job.id, [{ index: 0, audioEvidence: '' }])
  const before = requestDetails(store, pedro, 'sintel')
  assert.equal(before.status, 'ready')
  await rm(join(root, state.files[0].name))
  state.torrent = null
  const retry = await dispatchRelease(store, pedro, 'sintel', candidate, '', null)
  assert.equal(retry.id, job.id)
  assert.equal(state.addCalls, 2)
  await writeFile(join(root, state.files[0].name), 'incomplete bytes')
  const during = requestDetails(store, pedro, 'sintel')
  assert.equal(during.id, before.id)
  assert.equal(during.title.available, false)
  assert.equal((await downloadDetails(store, pedro, job.id)).files![0].imported, false)
  state.files = [await video(root)]
  state.torrent = { hash, progress: 1, amount_left: 0, state: 'uploading', save_path: '/downloads' }
  await importDownload(store, pedro, job.id, [{ index: 0, audioEvidence: '' }])
  assert.equal(requestDetails(store, pedro, 'sintel').status, 'ready')
})

test('actual video quality is validated against the release label before the file becomes available', async (t) => {
  const { store, pedro, state, root, policy } = await fixture(t)
  policy('sintel')
  const search = await searchReleases(store, pedro, 'sintel'),
    job = await dispatchRelease(store, pedro, 'sintel', search.results[0].id, '', null)
  state.files = [await video(root, 'eng', 'payload/video.mp4', '320x180')]
  state.torrent = { hash, progress: 1, amount_left: 0, state: 'uploading', save_path: '/downloads' }
  await assert.rejects(
    importDownload(store, pedro, job.id, [{ index: 0, audioEvidence: '' }]),
    /actual video resolution/,
  )
  assert.equal(store.one('SELECT COUNT(*) n FROM download_files')!.n, 0)
  const { resolutionHeight } = await import('../src/server/media-quality.ts')
  assert.equal(resolutionHeight(1920, 800), 1080)
  assert.equal(resolutionHeight(720, 1280), 720)
})

test('title words do not count as audio evidence and title/year matching has real token boundaries', async (t) => {
  const { store, state } = await fixture(t)
  const title = {
    id: 'edge',
    name: 'Johnny English',
    year: 2003,
    kind: 'movie',
    genres: '[]',
    age_rating: 12,
    external_ids: '{}',
  }
  const policy = {
    ...acquisitionPolicy(store, { ...title, id: 'sintel' }),
    audio: 'original' as const,
    originalLanguage: 'en',
  }
  const release = { title: 'Johnny English 2003 720p', indexerId: 7, protocol: 'torrent', size: 1 }
  const assessed = assessRelease(title, policy, release, state.indexers[0], 7)
  assert.equal(assessed.rejected.length, 0)
  assert.ok(assessed.warnings.some((w) => w.includes('Original audio')))
  assert.ok(
    assessRelease(
      title,
      policy,
      { ...release, title: 'Johnny English 20030 English 720p' },
      state.indexers[0],
      7,
    ).rejected.some((r) => r.includes('title/year')),
  )
})
test('library discovery excludes active downloader roots so partial payloads cannot bypass import review', async (t) => {
  const { store, state, root } = await fixture(t)
  const file = await video(root)
  state.files = [file]
  store.options.mediaRoot = root
  const { scanLibrary } = await import('../src/server/library.ts')
  assert.equal((await scanLibrary(store)).files, 0)
  assert.equal(store.one("SELECT COUNT(*) n FROM files WHERE source='library'")!.n, 0)
})
