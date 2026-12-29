import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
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
import { fixture, video, torrent, hash } from './helpers/acquisition.ts'
const ptPt = JSON.parse(
  await readFile(new URL('../internal/routes/testdata/pt-pt-policy.json', import.meta.url), 'utf8'),
)
const indexerRequired = 'The configured PT-PT Prowlarr indexer is required.'
test('PT-PT title exceptions come only from configuration', async (t) => {
  const { store } = await fixture(t)
  for (const [i, c] of ptPt.titles.entries()) {
    const id = `exception-${i}`
    store.options.ptPtTitleExceptions = c.exceptions.split(',')
    store.run(
      'INSERT INTO titles (id,name,year,kind,age_rating) VALUES (?,?,2024,?,14)',
      id,
      c.name,
      c.kind,
    )
    if (c.originalName)
      store.run(
        'INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,?,?)',
        id,
        i + 1,
        c.kind,
        JSON.stringify({ originalName: c.originalName }),
      )
    const title = store.one('SELECT * FROM titles WHERE id=?', id)!
    const policy = updateAcquisitionPolicy(store, title, {
      audioMode: 'auto',
      originalLanguage: 'en',
      minHeight: 0,
      maxHeight: null,
      note: '',
    })
    assert.equal(policy.audio, c.exception ? 'pt-PT' : 'original', JSON.stringify(c))
    assert.deepEqual(
      policy.reasons,
      c.exception ? ptPt.exceptionReasons : ['Original audio required: EN.'],
    )
  }
  store.options.ptPtTitleExceptions = undefined
  const listed = ptPt.titles.findIndex((c: { exception: boolean }) => c.exception)
  const title = store.one('SELECT * FROM titles WHERE id=?', `exception-${listed}`)!
  assert.equal(acquisitionPolicy(store, title).audio, 'original')
})
test('PT-PT releases need the configured indexer ID, and its name when one is set', async (t) => {
  const { store } = await fixture(t)
  const title = store.one('SELECT * FROM titles WHERE id=?', 'caminandes')!
  const policy = acquisitionPolicy(store, title)
  for (const c of ptPt.indexers) {
    const assessed = assessRelease(
      title,
      policy,
      {
        title: 'Caminandes: Llamigos 2016 720p PT-PT',
        protocol: 'torrent',
        indexerId: c.releaseIndexerId,
      },
      c.indexer ?? undefined,
      {
        ptPtIndexerId: c.configuredId ?? undefined,
        ptPtIndexerName: c.configuredName ?? undefined,
      },
    )
    assert.equal(!assessed.rejected.includes(indexerRequired), c.accepted, c.name)
  }
})
test('PT-PT policy signatures bind the configured indexer without returning it', async (t) => {
  const { store } = await fixture(t)
  for (const [i, c] of ptPt.signatures.entries()) {
    const id = `signature-${i}`
    store.options.ptPtIndexerId = c.configuredId ?? undefined
    store.options.ptPtIndexerName = c.configuredName ?? undefined
    store.run(
      'INSERT INTO titles (id,name,year,kind,age_rating) VALUES (?,?,2024,?,14)',
      id,
      'Harbour Lights',
      c.kind,
    )
    const policy = updateAcquisitionPolicy(
      store,
      store.one('SELECT * FROM titles WHERE id=?', id)!,
      {
        audioMode: c.signed.mode,
        originalLanguage: 'en',
        minHeight: 0,
        maxHeight: null,
        note: '',
      },
    )
    const { ptPtIndexer: _, ...returned } = c.signed
    const signature = createHash('sha256').update(JSON.stringify(c.signed)).digest('hex')
    assert.deepEqual(policy, { ...returned, signature }, c.name)
  }
})
test('operator settings name the PT-PT indexer and the title exceptions', async (t) => {
  const { root } = await fixture(t)
  const server = new URL('../src/server/http.ts', import.meta.url).href
  const settings = async (env: Record<string, string>) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--experimental-strip-types',
        '--no-warnings',
        '--input-type=module',
        '--eval',
        `import { getStore } from ${JSON.stringify(server)}
        const store = await getStore()
        const { ptPtIndexerId, ptPtIndexerName, ptPtTitleExceptions } = store.options
        console.log(JSON.stringify({ ptPtIndexerId, ptPtIndexerName, ptPtTitleExceptions }))
        process.exit(0)`,
      ],
      {
        cwd: root,
        env: { PATH: process.env.PATH, LANTERN_DB: join(root, 'settings.sqlite'), ...env },
      },
    )
    return JSON.parse(stdout)
  }
  assert.deepEqual(await settings({}), {})
  assert.deepEqual(
    await settings({
      LANTERN_PT_PT_INDEXER_ID: '7',
      LANTERN_PT_PT_INDEXER_NAME: 'RegionalDub',
      LANTERN_PT_PT_TITLE_EXCEPTIONS: 'Harbour Lights,Moon Café',
    }),
    {
      ptPtIndexerId: 7,
      ptPtIndexerName: 'RegionalDub',
      ptPtTitleExceptions: ['Harbour Lights', 'Moon Café'],
    },
  )
})
test('family acquisition classification preserves missing-rating fallbacks', async (t) => {
  const { store } = await fixture(t)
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
  const unknown = acquisitionPolicy(store, store.one('SELECT * FROM titles WHERE id=?', 'unknown')!)
  assert.equal(unknown.audio, 'blocked')
  assert.deepEqual(unknown.reasons, [
    'Unrated non-family title defaults to original audio.',
    'Record the original audio language before selecting a release.',
  ])
})
test('unrated non-family classification follows requester age limits and title kind', async (t) => {
  const { store } = await fixture(t)
  const add = (id: string, kind: string, genres: string[], language?: string) => {
    store.run(
      'INSERT INTO titles (id,name,kind,year,age_rating,genres) VALUES (?,?,?,2024,NULL,?)',
      id,
      id,
      kind,
      JSON.stringify(genres),
    )
    if (language)
      store.run(
        'INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,?,?)',
        id,
        id.length,
        kind,
        JSON.stringify({ originalLanguage: language }),
      )
  }
  add('unrated', 'movie', [], 'en')
  add('family', 'movie', ['Family'], 'en')
  add('animation', 'movie', ['Animation'], 'en')
  add('restricted', 'movie', [], 'en')
  add('declined', 'movie', [], 'en')
  add('show', 'series', ['Drama'], 'en')
  add('family-show', 'series', ['Family', 'Animation'], 'en')
  add('rated', 'movie', [])
  store.run("UPDATE titles SET age_rating=6 WHERE id='rated'")
  const policy = (id: string) =>
    acquisitionPolicy(store, store.one('SELECT * FROM titles WHERE id=?', id)!)
  assert.equal(policy('unrated').audio, 'original')
  assert.deepEqual(policy('unrated').reasons, [
    'Unrated non-family title defaults to original audio.',
    'Original audio required: EN.',
  ])
  assert.equal(policy('family').audio, 'pt-PT')
  assert.equal(policy('animation').audio, 'pt-PT')
  assert.equal(policy('rated').audio, 'pt-PT')
  assert.equal(policy('show').audio, 'original')
  assert.equal(policy('family-show').audio, 'blocked')
  assert.deepEqual(policy('family-show').reasons, [
    'Classify this title before acquisition; an unknown rating is not an older-audience classification.',
  ])
  store.run("UPDATE profiles SET age_limit=13 WHERE id='kids'")
  store.run(
    "INSERT INTO interests (id,profile_id,title_id,withdrawn) VALUES ('restricted-interest','kids','restricted',0),('declined-interest','kids','declined',0)",
  )
  store.run(
    "INSERT INTO request_decisions (interest_id,state) VALUES ('declined-interest','declined')",
  )
  const restricted = policy('restricted')
  assert.equal(restricted.audio, 'blocked')
  assert.ok(
    restricted.reasons.includes(
      'Classify this title before acquisition; an unknown rating is not an older-audience classification.',
    ),
  )
  assert.equal(policy('declined').audio, 'original')
})
test('unrated requester age limits include inherited household limits', async (t) => {
  const { store } = await fixture(t)
  store.run(
    'INSERT INTO titles (id,name,kind,year,age_rating,genres) VALUES (?,?,?,2024,NULL,?)',
    'household',
    'Household Film',
    'movie',
    '[]',
  )
  store.run(
    'INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,?,?)',
    'household',
    9901,
    'movie',
    JSON.stringify({ originalLanguage: 'en' }),
  )
  store.run(
    "INSERT INTO accounts (id,username,name,password,age_limit) VALUES ('limited-home','limited-home','Limited Home','x',10)",
  )
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('limited-profile','limited-home','Limited Profile','blue',NULL)",
  )
  store.run(
    "INSERT INTO interests (id,profile_id,title_id,withdrawn) VALUES ('unrestricted-interest','pedro','household',0),('limited-interest','limited-profile','household',0)",
  )
  store.run(
    "INSERT INTO request_decisions (interest_id,state) VALUES ('unrestricted-interest','approved'),('limited-interest','approved')",
  )
  const policy = () =>
    acquisitionPolicy(store, store.one("SELECT * FROM titles WHERE id='household'")!)
  const blocked = policy()
  assert.equal(blocked.audio, 'blocked')
  assert.ok(
    blocked.reasons.includes(
      'Classify this title before acquisition; an unknown rating is not an older-audience classification.',
    ),
  )
  store.run("UPDATE request_decisions SET state='pending' WHERE interest_id='limited-interest'")
  assert.equal(policy().audio, 'blocked')
  store.run("UPDATE request_decisions SET state='declined' WHERE interest_id='limited-interest'")
  assert.equal(policy().audio, 'original')
  store.run("UPDATE request_decisions SET state='approved' WHERE interest_id='limited-interest'")
  store.run("UPDATE interests SET withdrawn=1 WHERE id='limited-interest'")
  assert.equal(policy().audio, 'original')
})
test('PT-PT search enforces both the configured indexer identity and explicit release evidence', async (t) => {
  const { store, pedro, state } = await fixture(t)
  state.releaseTitle = 'Caminandes: Llamigos 2016 720p PT-BR'
  let search = await searchReleases(store, pedro, 'caminandes')
  assert.equal(state.searchQueries[0].get('indexerIds'), '7')
  assert.match(search.results[0].rejected.join(' '), /Explicit PT-PT/)
  state.releaseTitle = 'Caminandes: Llamigos 2016 720p PT-PT'
  state.indexerId = 8
  search = await searchReleases(store, pedro, 'caminandes')
  assert.deepEqual(search.results[0].rejected, [indexerRequired])
  state.indexerId = 9
  search = await searchReleases(store, pedro, 'caminandes')
  assert.deepEqual(search.results[0].rejected, [indexerRequired])
  state.indexerId = 7
  search = await searchReleases(store, pedro, 'caminandes')
  assert.deepEqual(search.results[0].rejected, [])
  state.indexers[0].definitionName = 'Other'
  search = await searchReleases(store, pedro, 'caminandes')
  assert.deepEqual(search.results[0].rejected, [indexerRequired])
  store.options.ptPtIndexerName = undefined
  search = await searchReleases(store, pedro, 'caminandes')
  assert.deepEqual(search.results[0].rejected, [])
  store.options.ptPtIndexerId = undefined
  await assert.rejects(searchReleases(store, pedro, 'caminandes'), {
    status: 409,
    message: 'Configure the PT-PT Prowlarr indexer ID before searching PT-PT acquisitions.',
  })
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
  requestTitle(store, pedro, 'caminandes')
  state.releaseTitle = 'Caminandes: Llamigos 2016 PT-PT 720p'
  const search = await searchReleases(store, pedro, 'caminandes'),
    job = await dispatchRelease(store, pedro, 'caminandes', search.results[0].id, '', null)
  state.files = [await video(root, 'por')]
  state.torrent = { hash, progress: 1, amount_left: 0, state: 'uploading', save_path: '/downloads' }
  await assert.rejects(
    importDownload(store, pedro, job.id, [{ index: 0, audioEvidence: '' }]),
    /variant/,
  )
  assert.equal(store.one('SELECT file_id FROM download_files WHERE job_id=?', job.id), undefined)
  const evidence = 'Reviewed the release page.'
  state.indexers[0].definitionName = 'Other'
  await assert.rejects(reviewDownloadPolicy(store, pedro, job.id, evidence), {
    message: indexerRequired,
  })
  state.indexers[0].definitionName = 'RegionalDub'
  await reviewDownloadPolicy(store, pedro, job.id, evidence)
  assert.equal(
    (
      await importDownload(store, pedro, job.id, [
        { index: 0, audioEvidence: 'Manually verified Portugal Portuguese dialogue.' },
      ])
    ).state,
    'imported',
  )
})
test('a PT-PT indexer change needs a new policy review before a pending download is imported', async (t) => {
  const { store, pedro, state, root } = await fixture(t)
  requestTitle(store, pedro, 'caminandes')
  state.releaseTitle = 'Caminandes: Llamigos 2016 PT-PT 720p'
  const search = await searchReleases(store, pedro, 'caminandes'),
    job = await dispatchRelease(store, pedro, 'caminandes', search.results[0].id, '', null)
  state.files = [await video(root, 'por')]
  state.torrent = { hash, progress: 1, amount_left: 0, state: 'uploading', save_path: '/downloads' }
  const imports = () =>
    importDownload(store, pedro, job.id, [
      { index: 0, audioEvidence: 'Manually verified Portugal Portuguese dialogue.' },
    ])
  const settings = { ptPtIndexerId: 7, ptPtIndexerName: 'RegionalDub' }
  for (const change of [
    { ptPtIndexerName: 'Other' },
    { ptPtIndexerName: undefined },
    { ptPtIndexerId: 8 },
    { ptPtIndexerId: undefined },
  ]) {
    Object.assign(store.options, settings, change)
    await assert.rejects(
      imports(),
      {
        status: 409,
        message:
          'The acquisition policy changed. Review this download against the new policy before importing.',
      },
      JSON.stringify(change),
    )
  }
  assert.equal(store.one('SELECT COUNT(*) n FROM download_files')!.n, 0)
  const evidence = 'Reviewed the release page.'
  Object.assign(store.options, settings, { ptPtIndexerName: 'Other' })
  await assert.rejects(reviewDownloadPolicy(store, pedro, job.id, evidence), {
    message: indexerRequired,
  })
  Object.assign(store.options, settings, { ptPtIndexerName: 'régional dub' })
  assert.equal((await imports()).state, 'imported')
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
  state.releaseTitle = 'Caminandes: Llamigos 2016 PT-PT 720p'
  requestTitle(store, pedro, 'caminandes')
  const search = await searchReleases(store, pedro, 'caminandes')
  state.indexers[0].definitionName = 'Other'
  await assert.rejects(
    dispatchRelease(store, pedro, 'caminandes', search.results[0].id, '', null),
    /configured PT-PT Prowlarr indexer/,
  )
  assert.equal(state.addCalls, 0)
  store.options.allowDemoAcquisition = false
  assert.throws(() => acquisitionContext(store, pedro, 'caminandes'), /Demo profiles/)
  await assert.rejects(searchReleases(store, pedro, 'caminandes'), /Demo profiles/)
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
  const assessed = assessRelease(title, policy, release, state.indexers[0], store.options)
  assert.equal(assessed.rejected.length, 0)
  assert.ok(assessed.warnings.some((w) => w.includes('Original audio')))
  assert.ok(
    assessRelease(
      title,
      policy,
      { ...release, title: 'Johnny English 20030 English 720p' },
      state.indexers[0],
      store.options,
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
