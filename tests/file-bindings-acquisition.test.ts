/**
 * Reviewed file-binding corrections versus the original acquisition: the
 * import proof is kept as history, and neither a later re-import nor an import
 * racing the correction can undo it or record the corrected file as its own.
 * Fixture downloader/indexer only (no live providers); synthetic ffmpeg media.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Store, id, digest } from '../src/server/store.ts'
import {
  active,
  attachAccount,
  createAccount,
  requestDetails,
  selectProfile,
} from '../src/server/domain.ts'
import { dispatchRelease, importDownload, searchReleases } from '../src/server/acquisition.ts'
import { confirmFileBinding, previewFileBinding } from '../src/server/file-bindings.ts'
import { fixture, hash, video } from './helpers/acquisition.ts'
import { bindings, snapshot } from './helpers/file-bindings.ts'

async function imported(t: TestContext) {
  const f = await fixture(t)
  const { store, pedro, state, root, policy } = f
  policy('sintel')
  const search = await searchReleases(store, pedro, 'sintel'),
    job = await dispatchRelease(store, pedro, 'sintel', search.results[0].id, '', null)
  state.files = [await video(root)]
  state.torrent = { hash, progress: 1, amount_left: 0, state: 'uploading', save_path: '/downloads' }
  await importDownload(store, pedro, job.id, [{ index: 0, audioEvidence: '' }])
  const fileId = store.one('SELECT file_id FROM download_files WHERE job_id=?', job.id)!
    .file_id as string
  // Corrections need a native administrator; the demo household never qualifies.
  const account = await createAccount(store, 'native-admin', 'public-binding-fixture', 'Admin')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  await selectProfile(
    store,
    device,
    store.one('SELECT id FROM profiles WHERE account_id=?', account)!.id as string,
  )
  const admin = () => active(store, device)
  const review = () =>
    previewFileBinding(store, admin(), {
      fileId,
      expectedRevision: 0,
      targetTitleId: 'big-buck-bunny',
      targetEpisodeId: null,
    })
  const history = (s: Store) =>
    snapshot(s, ['download_files', 'acquisition_audit', 'file_episode_sources'])
  return { ...f, job, fileId, admin, review, history }
}

test('a corrected downloaded file keeps its import proof and a re-import cannot take it back', async (t) => {
  const { store, pedro, job, fileId, admin, review, history } = await imported(t)
  const p = review()
  assert.equal(p.effects.retained.downloadImports, 1)
  assert.equal(p.effects.source.activeRequests, 1)
  const proof = history(store)
  confirmFileBinding(store, admin, p.id, { digest: p.digest, acknowledge: true })
  assert.equal(
    store.one('SELECT title_id FROM files WHERE id=?', fileId)!.title_id,
    'big-buck-bunny',
  )
  assert.deepEqual(history(store), proof)
  assert.equal(
    JSON.parse(store.one('SELECT provenance FROM file_binding_corrections')!.provenance)
      .downloadImports.length,
    1,
  )
  // The original job keeps its imported proof; the source request is no longer ready.
  assert.equal(store.one('SELECT state FROM download_jobs WHERE id=?', job.id)!.state, 'imported')
  assert.equal(requestDetails(store, pedro, 'sintel').title.available, false)
  // Retrying the original import refuses instead of reverting the correction.
  store.run("UPDATE download_jobs SET state='validating' WHERE id=?", job.id)
  const bound = bindings(store)
  await assert.rejects(
    importDownload(store, pedro, job.id, [{ index: 0, audioEvidence: '' }]),
    /already mapped to a different title/,
  )
  assert.equal(bindings(store), bound)
  assert.deepEqual(history(store), proof)
})

test('an import racing a correction refuses at commit and records nothing for the corrected file', async (t) => {
  const { store, pedro, job, fileId, admin, review, history } = await imported(t)
  const p = review()
  store.run("UPDATE download_jobs SET state='validating' WHERE id=?", job.id)
  const proof = history(store)
  const transaction = store.transaction.bind(store)
  let fired = false
  ;(store as unknown as { transaction: Store['transaction'] }).transaction = ((
    fn: () => unknown,
  ) => {
    // The import has validated the old binding; the correction commits first.
    if (!fired && fn.toString().includes('INSERT INTO download_files')) {
      fired = true
      confirmFileBinding(store, admin, p.id, { digest: p.digest, acknowledge: true })
    }
    return transaction(fn)
  }) as Store['transaction']
  await assert.rejects(
    importDownload(store, pedro, job.id, [{ index: 0, audioEvidence: '' }]),
    /already mapped to a different title/,
  )
  ;(store as unknown as { transaction: Store['transaction'] }).transaction = transaction
  assert.equal(fired, true)
  assert.equal(
    store.one('SELECT title_id FROM files WHERE id=?', fileId)!.title_id,
    'big-buck-bunny',
  )
  assert.deepEqual(history(store), proof)
})
