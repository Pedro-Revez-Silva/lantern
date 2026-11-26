import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Store, HttpError } from '../src/server/store.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import {
  acquireMediaClaim,
  MEDIA_CLAIMS_RESTORE_SQL,
  ensureMediaClaimSchema,
  mediaClaimConflict,
  withMediaClaim,
  RECORDING_ARCHIVE_SCOPE_ID,
  type MediaClaimResource,
} from '../src/server/media-claims.ts'
import { probe, scanLibrary } from '../src/server/library.ts'
import { withExecution } from '../src/server/execution.ts'
import { bindingFixture, snapshot, sha256 } from './helpers/file-bindings.ts'

const conflict = (e: unknown) => e instanceof HttpError && e.status === 409
const film: MediaClaimResource = {
  kind: 'file',
  id: 'file-a',
  libraryId: 'films',
  device: '1',
  inode: '23',
}

test('renewal rechecks lease expiry after a competing process releases the SQLite write lock', async (t) => {
  const f = await fixture(t),
    work = acquireMediaClaim(f.store, 'playback', [film], 120000)
  const script = join(f.root, 'renew-lock.mts')
  await writeFile(
    script,
    `
import { Store } from ${JSON.stringify(pathToFileURL(resolve('src/server/store.ts')).href)}
const store = new Store(process.argv[2])
store.transaction(() => {
  const deadline = Date.now() + 1500
  store.run('UPDATE media_claims SET lease_until=?', deadline)
  process.send({locked:true,deadline})
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2200)
})
store.close()
`,
  )
  const child = spawn(process.execPath, ['--experimental-strip-types', script, f.database], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const closed = once(child, 'close')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
    work.release()
  })
  const [message] = (await once(child, 'message')) as [{ locked: boolean; deadline: number }]
  assert.equal(message.locked, true)
  assert.equal(Date.now() < message.deadline, true, 'renew starts before the uncommitted deadline')
  assert.throws(work.renew, conflict)
  await closed
  assert.equal(mediaClaimConflict(f.store, 'lifecycle', [film]), true, 'expiry is still protective')
  assert.throws(work.check, conflict)
})
async function fixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'media-claims-'))
  const database = join(root, 'state.sqlite'),
    store = new Store(database)
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  return { root, database, store }
}

test('claim reads create no schema; shared work and unrelated sources coexist while cleanup fences parents and physical aliases', async (t) => {
  const { store } = await fixture(t)
  const before = store.all('SELECT name,sql FROM sqlite_master ORDER BY name')
  assert.equal(mediaClaimConflict(store, 'lifecycle', [film]), false)
  assert.deepEqual(store.all('SELECT name,sql FROM sqlite_master ORDER BY name'), before)
  const scan = acquireMediaClaim(store, 'scan', [{ kind: 'library', id: 'films' }])
  const playing = acquireMediaClaim(store, 'playback', [film])
  try {
    assert.throws(() => acquireMediaClaim(store, 'lifecycle', [film]), conflict)
    assert.throws(
      () =>
        acquireMediaClaim(store, 'lifecycle', [{ ...film, id: 'new-alias', libraryId: 'other' }]),
      conflict,
    )
    const other = acquireMediaClaim(store, 'lifecycle', [
      { ...film, id: 'independent', libraryId: 'other', inode: '24' },
    ])
    assert.throws(
      () => acquireMediaClaim(store, 'scan', [{ kind: 'library', id: 'other' }]),
      conflict,
    )
    assert.equal(other.release(), true)
    assert.throws(
      () => acquireMediaClaim(store, 'lifecycle', [{ kind: 'library', id: 'films' }]),
      conflict,
    )
  } finally {
    scan.release()
    playing.release()
  }
  const cleanup = acquireMediaClaim(store, 'lifecycle', [film])
  assert.throws(
    () => acquireMediaClaim(store, 'scan', [{ kind: 'library', id: 'films' }]),
    conflict,
  )
  assert.throws(
    () => acquireMediaClaim(store, 'playback', [{ ...film, id: 'hardlink', libraryId: 'other' }]),
    conflict,
  )
  assert.equal(cleanup.release(), true)
  assert.equal(cleanup.release(), true)
  assert.equal(store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
  assert.equal(store.one('SELECT COUNT(*) n FROM media_claim_resources')!.n, 0)
})

test('expired or lost owners cannot commit or renew, and expiry never silently permits cleanup', async (t) => {
  const { store } = await fixture(t)
  const work = acquireMediaClaim(store, 'cache', [film])
  store.run('UPDATE media_claims SET lease_until=0')
  assert.throws(work.check, conflict)
  assert.throws(work.renew, conflict)
  assert.equal(mediaClaimConflict(store, 'lifecycle', [film]), true)
  assert.throws(() => acquireMediaClaim(store, 'lifecycle', [film]), conflict)
  assert.equal(work.release(), true, 'the owner releases only after its I/O has settled')
  const cleanup = acquireMediaClaim(store, 'lifecycle', [film])
  assert.throws(work.check, conflict)
  assert.throws(work.renew, conflict)
  assert.equal(mediaClaimConflict(store, 'playback', [film]), true)
  cleanup.release()
  await assert.rejects(
    withMediaClaim(store, 'import', [film], async () => {
      throw new Error('fixture failure')
    }),
    /fixture failure/,
  )
  assert.equal(store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
})

test('untagged historical archive owners still fence the archive parent without rewriting evidence', async (t) => {
  const f = await fixture(t)
  for (const kind of ['recording', 'asset'] as const) {
    const work = acquireMediaClaim(f.store, 'playback', [{ kind, id: `old-${kind}` }])
    const before = f.store.all('SELECT * FROM media_claim_resources ORDER BY rowid')
    const archive = { kind: 'library' as const, id: RECORDING_ARCHIVE_SCOPE_ID }
    assert.equal(mediaClaimConflict(f.store, 'lifecycle', [archive]), true)
    assert.throws(() => acquireMediaClaim(f.store, 'lifecycle', [archive]), conflict)
    assert.deepEqual(f.store.all('SELECT * FROM media_claim_resources ORDER BY rowid'), before)
    const unrelated = acquireMediaClaim(f.store, 'lifecycle', [{ kind: 'library', id: 'films' }])
    unrelated.release()
    work.release()
    assert.equal(mediaClaimConflict(f.store, 'lifecycle', [archive]), false)
  }
})

test('schema setup refuses an uncommitted first use; invalid and partial claims never survive', async (t) => {
  const { store } = await fixture(t)
  assert.throws(
    () => store.transaction(() => ensureMediaClaimSchema(store)),
    (e: unknown) => e instanceof HttpError && e.status === 503,
  )
  assert.equal(store.one("SELECT 1 FROM sqlite_master WHERE name='media_claims'"), undefined)
  ensureMediaClaimSchema(store)
  for (const targets of [
    [],
    [film, film],
    [{ ...film, inode: undefined }],
    [{ ...film, id: '/a/path' }],
    Array.from({ length: 65 }, (_, i) => ({ ...film, id: `file-${i}` })),
  ])
    assert.throws(() => acquireMediaClaim(store, 'scan', targets))
  const initial = acquireMediaClaim(store, 'lifecycle', [film])
  assert.throws(
    () => acquireMediaClaim(store, 'scan', [{ ...film, id: 'other', inode: '99' }, film]),
    conflict,
  )
  assert.equal(
    store.one('SELECT COUNT(*) n FROM media_claims')!.n,
    1,
    'a conflicting batch creates nothing',
  )
  initial.release()
})

test('a closed owner leaves unresolved work protected until explicit reconciliation', async (t) => {
  const { store, database } = await fixture(t)
  const owner = new Store(database),
    peer = new Store(database)
  t.after(() => {
    owner.close()
    peer.close()
  })
  const work = acquireMediaClaim(owner, 'trim', [{ kind: 'recording', id: 'recording-a' }])
  owner.close()
  assert.equal(work.signal.aborted, true)
  assert.equal(work.release(), false, 'closing SQLite is not evidence that an owned process ended')
  peer.run('UPDATE media_claims SET lease_until=0')
  assert.throws(
    () => acquireMediaClaim(peer, 'lifecycle', [{ kind: 'recording', id: 'recording-a' }]),
    conflict,
  )
  assert.equal(store.one('SELECT COUNT(*) n FROM media_claims')!.n, 1)
})

test(
  'separate processes see the same claim, and a crashed expired owner stays protective',
  { timeout: 20000 },
  async (t) => {
    const f = await fixture(t)
    ensureMediaClaimSchema(f.store)
    const script = join(f.root, 'owner.mts')
    await writeFile(
      script,
      `
import { Store } from ${JSON.stringify(pathToFileURL(resolve('src/server/store.ts')).href)}
import { acquireMediaClaim } from ${JSON.stringify(pathToFileURL(resolve('src/server/media-claims.ts')).href)}
const store = new Store(process.argv[2])
let claim
process.on('message', (message) => {
  try {
    if (message === 'release') { claim.release(); process.send({ok:true}) }
    else { claim = acquireMediaClaim(store, 'scan', [{kind:'library',id:'films'}]); process.send({ok:true}) }
  } catch (e) { process.send({ok:false,status:e.status}) }
})
process.send({ready:true})
`,
    )
    const child = spawn(
      process.execPath,
      ['--experimental-strip-types', '--max-old-space-size=2048', script, f.database],
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
    )
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const ended = once(child, 'close')
        child.kill('SIGKILL')
        await ended
      }
    })
    assert.deepEqual((await once(child, 'message'))[0], { ready: true })
    const send = async (message: string) => {
      const reply = once(child, 'message')
      child.send(message)
      return (await reply)[0]
    }
    assert.deepEqual(await send('acquire'), { ok: true })
    assert.throws(() => acquireMediaClaim(f.store, 'lifecycle', [film]), conflict)
    assert.deepEqual(await send('release'), { ok: true })
    const cleanup = acquireMediaClaim(f.store, 'lifecycle', [film])
    assert.deepEqual(await send('acquire'), { ok: false, status: 409 })
    cleanup.release()
    assert.deepEqual(await send('acquire'), { ok: true })
    const ended = once(child, 'close')
    child.kill('SIGKILL')
    await ended
    f.store.run('UPDATE media_claims SET lease_until=0')
    assert.throws(() => acquireMediaClaim(f.store, 'lifecycle', [film]), conflict)
  },
)

test('actual library scans hold a parent fence and refuse a lost claim inside the commit without changing media', async (t) => {
  const f = await bindingFixture(t, { persistent: true })
  const peer = new Store(f.database, f.storeOptions)
  t.after(() => peer.close())
  const hash = await sha256(f.paths.alpha),
    before = snapshot(f.store)
  const blocked = acquireMediaClaim(peer, 'lifecycle', [
    { kind: 'file', id: f.files.alpha.id, libraryId: 'films' },
  ])
  await assert.rejects(scanLibrary(f.store, { libraryId: 'films' }), conflict)
  assert.deepEqual(snapshot(f.store), before)
  blocked.release()
  let checked = false
  await withExecution(
    {
      signal: new AbortController().signal,
      linkDownload() {},
      checkpoint() {
        if (checked) return
        checked = true
        assert.throws(
          () =>
            acquireMediaClaim(peer, 'lifecycle', [
              { kind: 'file', id: f.files.alpha.id, libraryId: 'films' },
            ]),
          conflict,
        )
      },
    },
    () => scanLibrary(f.store, { libraryId: 'films' }),
  )
  assert.equal(checked, true)
  const newPath = join(f.films, 'New film (2026).mp4')
  await copyFile(f.paths.alpha, newPath)
  const state = snapshot(f.store),
    transaction = f.store.transaction.bind(f.store)
  let expiredAtCommit = false
  f.store.transaction = (fn) => {
    if (f.store.one("SELECT 1 FROM media_claims WHERE kind='scan'")) {
      peer.run("UPDATE media_claims SET lease_until=0 WHERE kind='scan'")
      expiredAtCommit = true
    }
    return transaction(fn)
  }
  await assert.rejects(scanLibrary(f.store, { libraryId: 'films' }), conflict)
  f.store.transaction = transaction
  assert.equal(expiredAtCommit, true)
  assert.deepEqual(
    snapshot(f.store),
    state,
    'no catalogue/probe/presence/personal changes after lost ownership',
  )
  assert.equal(f.store.one('SELECT id FROM files WHERE path=?', newPath), undefined)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
  await scanLibrary(f.store, { libraryId: 'films' })
  assert.equal(f.store.one('SELECT present FROM files WHERE path=?', newPath)!.present, 1)
  assert.equal(await sha256(f.paths.alpha), hash)
})

test(
  'an aborted probe keeps its claim until the child and its owned output actually close',
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t),
      bin = join(f.root, 'bin'),
      marker = join(f.root, 'started')
    await mkdir(bin)
    const executable = join(bin, 'ffprobe')
    // Test stand-in: a killed probe's inherited stdout remains open briefly.
    // This exercises real child-process close ordering, not codec acceptance.
    await writeFile(
      executable,
      `#!${process.execPath}
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 1200)'], {stdio:['ignore',1,2]})
writeFileSync(${JSON.stringify(marker)}, String(child.pid))
setInterval(() => {}, 1000)
`,
    )
    await chmod(executable, 0o700)
    const abort = new AbortController()
    const result = withMediaClaim(
      f.store,
      'scan',
      [{ kind: 'library', id: 'films' }],
      async (claim) => {
        const previous = process.env.PATH
        let pending: ReturnType<typeof probe>
        try {
          process.env.PATH = bin + ':' + previous
          pending = probe('synthetic-probe', AbortSignal.any([abort.signal, claim.signal]))
        } finally {
          process.env.PATH = previous
        }
        return pending
      },
    )
    const deadline = Date.now() + 5000
    while (true) {
      try {
        await readFile(marker)
        break
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || Date.now() > deadline) throw e
        await new Promise((done) => setTimeout(done, 10))
      }
    }
    abort.abort()
    await new Promise((done) => setTimeout(done, 40))
    const protectedWhileClosing = mediaClaimConflict(f.store, 'lifecycle', [film])
    const info = await result
    assert.equal(
      protectedWhileClosing,
      true,
      'sending SIGKILL is not proof that owned I/O has closed',
    )
    assert.equal(info.ok, false)
    assert.equal(mediaClaimConflict(f.store, 'lifecycle', [film]), false)
  },
)

test('production restore drops old worker claims while preserving source state and pre-feature backups', async (t) => {
  const f = await fixture(t)
  const old = join(f.root, 'old-backup')
  await createBackup({ database: f.database, destination: old })
  const legacy = await restoreBackup({ source: old, destination: join(f.root, 'old-restored') })
  const legacyStore = new Store(legacy.database)
  assert.equal(legacyStore.one("SELECT 1 FROM sqlite_master WHERE name='media_claims'"), undefined)
  legacyStore.close()
  const work = acquireMediaClaim(f.store, 'scan', [{ kind: 'library', id: 'films' }])
  const protectedRows = (store: Store) =>
    JSON.stringify(
      ['titles', 'files', 'progress', 'viewing_sessions'].map((table) =>
        store.all(`SELECT * FROM ${table} ORDER BY rowid`),
      ),
    )
  try {
    const before = protectedRows(f.store),
      saved = join(f.root, 'with-claim')
    await createBackup({ database: f.database, destination: saved })
    const result = await restoreBackup({ source: saved, destination: join(f.root, 'restored') })
    const restored = new Store(result.database)
    try {
      assert.equal(restored.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
      assert.equal(restored.one('SELECT COUNT(*) n FROM media_claim_resources')!.n, 0)
      assert.equal(protectedRows(restored), before)
      assert.equal(
        f.store.one('SELECT COUNT(*) n FROM media_claims')!.n,
        1,
        'the source worker remains fenced',
      )
      work.check()
      const source = await readFile(new URL('../src/server/operations.ts', import.meta.url), 'utf8')
      assert.ok(source.includes(MEDIA_CLAIMS_RESTORE_SQL))
    } finally {
      restored.close()
    }
  } finally {
    work.release()
  }
})
