/** Import ownership uses the real handler, SQLite and synthetic downloader/media. */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { existsSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { digest, Store } from '../src/server/store.ts'
import { dispatchRelease, refreshJob, searchReleases } from '../src/server/acquisition.ts'
import { withExecution } from '../src/server/execution.ts'
import { fixture, hash, video } from './helpers/acquisition.ts'
import {
  countingProbe,
  lingeringProbe,
  peerOf,
  physicalKey,
  withPath,
} from './helpers/source-claims.ts'
import { handleRequest } from '../src/server/http.ts'
import { ensureCatalogueIdentitySchema } from '../src/server/catalogue-identities.ts'
import { ensureLibrarySchema } from '../src/server/library-sources.ts'

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))
async function until(check: () => Promise<boolean> | boolean) {
  const end = Date.now() + 15000
  while (!(await check())) {
    if (Date.now() > end) throw new Error('Import test did not reach its synchronization point.')
    await pause(10)
  }
}
const state = (store: Store) =>
  Object.fromEntries(
    [
      'files',
      'download_files',
      'acquisition_audit',
      'file_episode_sources',
      'catalogued_file_identities',
      'progress',
      'viewing_sessions',
      'interests',
      'request_decisions',
      'subtitles',
      'media_version_labels',
    ]
      .filter((name) => store.one('SELECT 1 FROM sqlite_master WHERE name=?', name))
      .map((name) => [
        name,
        digest(JSON.stringify(store.all(`SELECT * FROM ${name} ORDER BY rowid`))),
      ]),
  )

async function ready(t: TestContext) {
  const f = await fixture(t, true)
  f.policy('sintel')
  const search = await searchReleases(f.store, f.pedro, 'sintel')
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', search.results[0].id, '', null)
  f.state.files = [await video(f.root)]
  f.state.torrent = {
    hash,
    progress: 1,
    amount_left: 0,
    state: 'uploading',
    save_path: '/downloads',
  }
  await refreshJob(f.store, f.pedro, job.id)
  const path = join(f.root, 'payload/video.mp4')
  ensureLibrarySchema(f.store)
  ensureCatalogueIdentitySchema(f.store)
  const peer = peerOf(t, join(f.root, 'native.sqlite'))
  return {
    ...f,
    job,
    path,
    fileId: `download-${digest(path).slice(0, 24)}`,
    peer,
    async call(indices = [0]) {
      return handleRequest(
        f.store,
        f.req(`downloads/${job.id}/import`, 'POST', {
          files: indices.map((index) => ({ index, audioEvidence: '' })),
        }),
      )
    },
  }
}

test('import refuses a maintenance hold on the future file or physical alias before starting FFprobe', async (t) => {
  const f = await ready(t)
  const probe = await countingProbe(f.root)
  for (const scope of [
    { kind: 'file' as const, id: f.fileId },
    { kind: 'file' as const, id: 'another-catalogue-alias', ...(await physicalKey(f.path)) },
  ]) {
    const hold = f.peer.hold([scope])
    try {
      const response = await withPath(probe.bin, () => f.call())
      assert.equal(response.status, 409)
      assert.equal(await probe.starts(), 0)
      assert.equal(f.store.one('SELECT id FROM files WHERE id=?', f.fileId), undefined)
      assert.equal(f.store.one('SELECT 1 FROM download_files WHERE job_id=?', f.job.id), undefined)
    } finally {
      hold.release()
    }
  }
  const disjoint = f.peer.hold([{ kind: 'file', id: 'unrelated-file' }])
  try {
    const response = await withPath(probe.bin, () => f.call())
    assert.equal(response.status, 200)
    assert.equal((await response.json()).state, 'imported')
    assert.equal(await probe.starts(), 1)
  } finally {
    disjoint.release()
  }
})

test('import respects a catalogue parent hold and keeps the prior native id when maintenance releases it', async (t) => {
  const f = await ready(t)
  f.store.run(
    'INSERT INTO files (id,title_id,path,mime,duration,resolution,source,library_id) VALUES (?,?,?,?,?,?,?,?)',
    'previous-native',
    'sintel',
    f.path,
    'video/mp4',
    0.5,
    '720p',
    'library',
    'payload-library',
  )
  const probe = await countingProbe(f.root)
  const hold = f.peer.hold([{ kind: 'library', id: 'payload-library' }])
  const before = state(f.store)
  try {
    const response = await withPath(probe.bin, () => f.call())
    assert.equal(response.status, 409)
    assert.equal(await probe.starts(), 0)
    assert.deepEqual(state(f.store), before)
  } finally {
    hold.release()
  }
  const response = await f.call()
  assert.equal(response.status, 200)
  assert.equal(
    f.store.one('SELECT file_id FROM download_files WHERE job_id=?', f.job.id)!.file_id,
    'previous-native',
  )
  assert.equal(f.store.one('SELECT id FROM files WHERE id=?', f.fileId), undefined)
})

test('a paused import probe fences lifecycle work and loss refuses its whole commit', async (t) => {
  const f = await ready(t)
  const probe = await countingProbe(f.root, 0.5)
  const before = state(f.store)
  const bytes = createHash('sha256')
    .update(await readFile(f.path))
    .digest('hex')
  const initial = await stat(f.path, { bigint: true })
  await withPath(probe.bin, async () => {
    const pending = f.call()
    await until(async () => (await probe.starts()) === 1)
    assert.equal(f.peer.refused([{ kind: 'file', id: f.fileId }]), true)
    assert.equal(
      f.peer.refused([{ kind: 'file', id: 'an-alias', ...(await physicalKey(f.path)) }]),
      true,
    )
    assert.equal(f.peer.refused([{ kind: 'file', id: 'disjoint' }]), false)
    f.peer.peer.run("UPDATE media_claims SET lease_until=0 WHERE kind='import'")
    const response = await pending
    assert.equal(response.status, 409)
  })
  assert.deepEqual(state(f.store), before)
  assert.equal(
    createHash('sha256')
      .update(await readFile(f.path))
      .digest('hex'),
    bytes,
  )
  const after = await stat(f.path, { bigint: true })
  assert.deepEqual(
    [after.dev, after.ino, after.size, after.mtimeNs],
    [initial.dev, initial.ino, initial.size, initial.mtimeNs],
  )
  assert.equal(f.peer.refused([{ kind: 'file', id: f.fileId }]), false)
})

test('cancelled import waits for inherited probe output before releasing its source', async (t) => {
  const f = await ready(t)
  const probe = await lingeringProbe(f.root, 1200, 'import-cancel')
  const abort = new AbortController()
  const before = state(f.store)
  await withPath(probe.bin, async () => {
    const pending = withExecution(
      { signal: abort.signal, checkpoint() {}, linkDownload() {} },
      () => f.call(),
    )
    await probe.started()
    let finished = false
    void pending.then(() => {
      finished = true
    })
    abort.abort()
    await pause(80)
    assert.equal(probe.closedAt(), null)
    assert.equal(finished, false)
    assert.equal(f.peer.refused([{ kind: 'file', id: f.fileId }]), true)
    const response = await pending
    assert.equal(response.status, 499)
    assert.ok(probe.closedAt())
  })
  assert.equal(f.peer.refused([{ kind: 'file', id: f.fileId }]), false)
  assert.deepEqual(state(f.store), before)
})

test('the import commit observes a real competing writer expiring its ownership', async (t) => {
  const f = await ready(t)
  // Import's final transaction is deliberately delayed by another OS process.
  const dir = join(f.root, 'commit-writer')
  await mkdir(dir)
  const script = join(dir, 'writer.mjs')
  await writeFile(
    script,
    `import {DatabaseSync} from 'node:sqlite';import{existsSync,writeFileSync}from'node:fs';
const [dbPath,dir]=process.argv.slice(2);const db=new DatabaseSync(dbPath);db.exec('PRAGMA busy_timeout=5000');
const wait=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);writeFileSync(dir+'/ready','1');
const end=Date.now()+20000;while(!existsSync(dir+'/go')){if(Date.now()>end)process.exit(2);wait(5)}
db.exec('BEGIN IMMEDIATE');db.prepare("UPDATE media_claims SET lease_until=0 WHERE kind='import'").run();
writeFileSync(dir+'/locked','1');wait(250);db.exec('COMMIT');db.close();`,
  )
  const child = spawn(process.execPath, [script, join(f.root, 'native.sqlite'), dir], {
    stdio: 'ignore',
  })
  const exited = once(child, 'close')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await exited
    }
  })
  await until(() => existsSync(join(dir, 'ready')))
  const transaction = f.store.transaction.bind(f.store)
  const before = state(f.store)
  let waitMs = -1
  f.store.transaction = (fn) => {
    if (!fn.toString().includes('INSERT INTO download_files')) return transaction(fn)
    writeFileSync(join(dir, 'go'), '1')
    const limit = Date.now() + 10000
    while (!existsSync(join(dir, 'locked'))) {
      if (Date.now() > limit) throw new Error('Writer did not acquire its lock.')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    }
    const began = Date.now()
    return transaction(() => {
      waitMs = Date.now() - began
      return fn()
    })
  }
  try {
    const response = await f.call()
    assert.equal(response.status, 409)
    assert.ok(waitMs >= 150)
    assert.deepEqual(state(f.store), before)
    assert.equal(f.peer.refused([{ kind: 'file', id: f.fileId }]), false)
  } finally {
    f.store.transaction = transaction
  }
  assert.equal((await exited)[0], 0)
})

test('an import cannot cross a profile switch, demotion or lowered age limit during media inspection', async (t) => {
  const f = await ready(t)
  const probe = await countingProbe(f.root, 0.35)
  const before = state(f.store)
  for (const change of ['profile', 'manager', 'age']) {
    const started = await probe.starts()
    await withPath(probe.bin, async () => {
      const pending = f.call()
      await until(async () => (await probe.starts()) > started)
      if (change === 'profile')
        f.peer.peer.run("UPDATE devices SET active_profile_id='sofia' WHERE token=?", f.device)
      if (change === 'manager') f.peer.peer.run("UPDATE profiles SET is_manager=0 WHERE id='pedro'")
      if (change === 'age') f.peer.peer.run("UPDATE profiles SET age_limit=0 WHERE id='pedro'")
      const response = await pending
      assert.ok([403, 404, 409].includes(response.status), String(response.status))
    })
    assert.deepEqual(state(f.store), before)
    f.peer.peer.run("UPDATE devices SET active_profile_id='pedro' WHERE token=?", f.device)
    f.peer.peer.run("UPDATE profiles SET is_manager=1,age_limit=NULL WHERE id='pedro'")
  }
})

test('all prepared files stay held until the multi-file import commits or refuses as a unit', async (t) => {
  const f = await ready(t)
  f.state.files.push({ ...(await video(f.root, 'eng', 'payload/second.mp4')), index: 1 })
  const second = join(f.root, 'payload/second.mp4')
  const secondId = `download-${digest(second).slice(0, 24)}`
  const before = state(f.store)
  const probe = await countingProbe(f.root, 0.35)
  await withPath(probe.bin, async () => {
    const pending = f.call([0, 1])
    await until(async () => (await probe.starts()) === 2)
    assert.equal(f.peer.refused([{ kind: 'file', id: f.fileId }]), true)
    assert.equal(f.peer.refused([{ kind: 'file', id: secondId }]), true)
    f.peer.peer.run(
      `UPDATE media_claims SET lease_until=0 WHERE id IN
      (SELECT claim_id FROM media_claim_resources WHERE target_id=?)`,
      f.fileId,
    )
    const response = await pending
    assert.equal(response.status, 409)
  })
  assert.deepEqual(state(f.store), before)
  assert.equal(f.peer.peer.one("SELECT COUNT(*) n FROM media_claims WHERE kind='import'")!.n, 0)
})

test('closing the server waits for probe output while leaving its closed-database owner protective', async (t) => {
  const f = await ready(t)
  const probe = await lingeringProbe(f.root, 1200, 'import-store-close')
  const before = state(f.store)
  await withPath(probe.bin, async () => {
    const pending = f.call()
    await probe.started()
    f.store.close()
    await pause(80)
    assert.equal(probe.closedAt(), null)
    assert.equal(f.peer.refused([{ kind: 'file', id: f.fileId }]), true)
    const response = await pending
    assert.equal(response.status, 499)
    assert.ok(probe.closedAt())
  })
  assert.deepEqual(state(f.peer.peer), before)
  assert.equal(f.peer.refused([{ kind: 'file', id: f.fileId }]), true)
  assert.equal(f.peer.peer.one("SELECT COUNT(*) n FROM media_claims WHERE kind='import'")!.n, 1)
})
