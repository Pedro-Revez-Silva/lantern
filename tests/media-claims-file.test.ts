import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs, { type FileHandle } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { Store, HttpError, digest, id } from '../src/server/store.ts'
import { attachAccount, createAccount, selectProfile } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import { ensureLibrarySchema } from '../src/server/library-sources.ts'
import { acquireMediaClaim, mediaClaimConflict } from '../src/server/media-claims.ts'
import { requireVodSourceOwnership } from '../src/server/vod-ownership.ts'
import { snapshot, sha256 } from './helpers/file-bindings.ts'

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const turn = () => new Promise<void>((done) => setImmediate(done))
const busy = (error: unknown) => error instanceof HttpError && error.status === 409

async function fixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await fs.mkdir(base, { recursive: true })
  const root = await fs.mkdtemp(join(base, 'media-claims-file-'))
  const library = join(root, 'films')
  await fs.mkdir(library)
  const path = join(library, 'source.mp4')
  // Exact deterministic bytes test raw I/O, not container decoding.
  const bytes = Buffer.from(Array.from({ length: 3 * 65536 + 37 }, (_, i) => i % 251))
  await fs.writeFile(path, bytes)
  const database = join(root, 'state.sqlite')
  const store = new Store(database, {
    libraries: [{ id: 'films', name: 'Films', path: library, kind: 'movies' }],
  })
  ensureLibrarySchema(store)
  const account = await createAccount(store, 'reader', 'public-reader-fixture', 'Reader')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const profileId = store.one('SELECT id FROM profiles WHERE account_id=?', account)!.id
  await selectProfile(store, device, profileId)
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar) VALUES ('reader-other',?,'Other','blue')",
    account,
  )
  store.run(
    "INSERT INTO titles (id,name,kind,age_rating) VALUES ('reader-film','Source','movie',12),('reader-new','New source','movie',12)",
  )
  store.run(
    "INSERT INTO files (id,title_id,path,mime,present,source,library_id) VALUES ('reader-file','reader-film',?,'video/mp4',1,'library','films')",
    path,
  )
  const peer = new Store(database, store.options)
  t.after(async () => {
    peer.close()
    store.close()
    await fs.rm(root, { recursive: true, force: true })
  })
  const info = await fs.stat(path, { bigint: true })
  const resource = {
    kind: 'file' as const,
    id: 'reader-file',
    libraryId: 'films',
    device: String(info.dev),
    inode: String(info.ino),
  }
  const request = (
    method = 'GET',
    range?: string,
    signal?: AbortSignal,
    route = 'stream/reader-file',
  ) =>
    new Request(`http://lantern.local/api/${route}`, {
      method,
      signal,
      headers: { Cookie: `lantern_device=${raw}`, ...(range ? { Range: range } : {}) },
    })
  const count = () => store.one('SELECT COUNT(*) n FROM media_claims')!.n
  return {
    store,
    peer,
    path,
    bytes,
    database,
    account,
    device,
    profileId,
    resource,
    request,
    count,
  }
}

function intercept(
  t: TestContext,
  path: string,
  action: (file: FileHandle) => Promise<void> | void,
) {
  const original = fs.open
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const file = await original(...args)
    if (args[0] === path) await action(file)
    return file
  })
}

test('production raw GET, HEAD and ranges preserve exact bytes, protected tables and source identity', async (t) => {
  const f = await fixture(t),
    before = snapshot(f.store),
    hash = await sha256(f.path)
  const full = await handleRequest(f.store, f.request())
  assert.equal(full.status, 200)
  assert.equal(full.headers.get('content-length'), String(f.bytes.length))
  assert.equal(full.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), f.bytes)
  // A completed untracked raw read is not a complete viewing lifetime: one
  // per-source unknown-viewer fence remains (docs/playback-ownership.md).
  assert.equal(f.count(), 1)
  for (const [header, start, end] of [
    ['bytes=0-3', 0, 4],
    ['bytes=65530-65550', 65530, 65551],
    ['bytes=-7', f.bytes.length - 7, f.bytes.length],
    ['bytes=100-', 100, f.bytes.length],
  ] as const) {
    const response = await handleRequest(f.store, f.request('GET', header))
    assert.equal(response.status, 206)
    assert.equal(
      response.headers.get('content-range'),
      `bytes ${start}-${end - 1}/${f.bytes.length}`,
    )
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), f.bytes.subarray(start, end))
    assert.equal(f.count(), 1, 'the same source shares its one fence')
  }
  const head = await handleRequest(f.store, f.request('HEAD', 'bytes=3-17'))
  assert.equal(head.status, 206)
  assert.equal(head.body, null)
  assert.equal(head.headers.get('content-length'), '15')
  for (const range of ['bytes=999999-', 'bytes=3-1', 'bytes=0-1,4-5']) {
    const response = await handleRequest(f.store, f.request('GET', range))
    assert.equal(response.status, 416)
    assert.equal(response.headers.get('content-range'), `bytes */${f.bytes.length}`)
    assert.equal(f.count(), 1)
  }
  // Only the internal drained cutover releases this process's fence.
  await requireVodSourceOwnership(f.store)
  assert.equal(f.count(), 0)
  assert.deepEqual(snapshot(f.store), before)
  assert.equal(await sha256(f.path), hash)
})

test('an actual idle reader fences library and physical aliases without read-ahead; cancel closes it', async (t) => {
  const f = await fixture(t)
  let reads = 0,
    stats = 0,
    handle!: FileHandle
  intercept(t, f.path, (file) => {
    handle = file
    const original = file.read
    const stat = file.stat
    t.mock.method(file, 'stat', (...args: Parameters<FileHandle['stat']>) => {
      stats++
      return stat.apply(file, args)
    })
    t.mock.method(file, 'read', function (...args: Parameters<FileHandle['read']>) {
      reads++
      return original.apply(file, args)
    })
  })
  const response = await handleRequest(f.store, f.request())
  assert.equal(response.status, 200)
  await turn()
  assert.equal(reads, 0)
  assert.equal(stats, 1, 'only the startup fstat ran; no body pull began without demand')
  assert.throws(() => acquireMediaClaim(f.peer, 'lifecycle', [f.resource]), busy)
  assert.throws(
    () => acquireMediaClaim(f.peer, 'lifecycle', [{ kind: 'library', id: 'films' }]),
    busy,
  )
  assert.throws(
    () =>
      acquireMediaClaim(f.peer, 'lifecycle', [
        { ...f.resource, id: 'alias', libraryId: 'elsewhere' },
      ]),
    busy,
  )
  const reader = response.body!.getReader()
  const first = await reader.read()
  assert.deepEqual(Buffer.from(first.value!), f.bytes.subarray(0, 65536))
  await turn()
  assert.equal(reads, 1)
  await reader.cancel()
  assert.equal(handle.fd, -1)
  // Delivered bytes: the descriptor's claim is gone, the unknown-viewer fence is not.
  assert.equal(f.count(), 1)
  assert.throws(() => acquireMediaClaim(f.peer, 'lifecycle', [f.resource]), busy)
  await requireVodSourceOwnership(f.store)
  assert.equal(f.count(), 0)
  acquireMediaClaim(f.peer, 'lifecycle', [f.resource]).release()
})

test('cancel retains protection through a pending file read and the actual delayed descriptor close', async (t) => {
  const f = await fixture(t),
    readStarted = gate(),
    readFinish = gate(),
    closeStarted = gate(),
    closeFinish = gate()
  let handle!: FileHandle
  intercept(t, f.path, (file) => {
    handle = file
    const read = file.read,
      close = file.close
    t.mock.method(file, 'read', async function (...args: Parameters<FileHandle['read']>) {
      readStarted.resolve()
      await readFinish.promise
      return read.apply(file, args)
    })
    t.mock.method(file, 'close', async () => {
      closeStarted.resolve()
      await closeFinish.promise
      return close.call(file)
    })
  })
  try {
    const response = await handleRequest(f.store, f.request()),
      reader = response.body!.getReader()
    const pulling = reader.read()
    await readStarted.promise
    let cancelled = false
    const cancellation = reader.cancel().then(() => {
      cancelled = true
    })
    await turn()
    assert.equal(cancelled, false)
    assert.throws(() => acquireMediaClaim(f.peer, 'lifecycle', [f.resource]), busy)
    readFinish.resolve()
    await closeStarted.promise
    assert.equal(handle.fd >= 0, true)
    assert.equal(cancelled, false)
    assert.throws(() => acquireMediaClaim(f.peer, 'lifecycle', [f.resource]), busy)
    closeFinish.resolve()
    await cancellation
    assert.deepEqual(await pulling, { done: true, value: undefined })
    assert.equal(handle.fd, -1)
    assert.equal(f.count(), 0)
  } finally {
    readFinish.resolve()
    closeFinish.resolve()
  }
})

test('request cancellation during open holds ownership until the newly acquired descriptor really closes', async (t) => {
  const f = await fixture(t),
    opened = gate(),
    openFinish = gate(),
    closeStarted = gate(),
    closeFinish = gate()
  const abort = new AbortController()
  let handle!: FileHandle
  intercept(t, f.path, async (file) => {
    handle = file
    const close = file.close
    t.mock.method(file, 'close', async () => {
      closeStarted.resolve()
      await closeFinish.promise
      return close.call(file)
    })
    opened.resolve()
    await openFinish.promise
  })
  try {
    const starting = handleRequest(f.store, f.request('GET', undefined, abort.signal))
    await opened.promise
    abort.abort()
    assert.throws(() => acquireMediaClaim(f.peer, 'lifecycle', [f.resource]), busy)
    openFinish.resolve()
    await closeStarted.promise
    assert.equal(handle.fd >= 0, true)
    assert.throws(() => acquireMediaClaim(f.peer, 'lifecycle', [f.resource]), busy)
    closeFinish.resolve()
    const response = await starting
    assert.equal(response.status, 499)
    assert.equal(handle.fd, -1)
    assert.equal(f.count(), 0)
  } finally {
    openFinish.resolve()
    closeFinish.resolve()
  }
})

test('changed binding, current profile, age, source identity and ownership refuse bytes after a held read', async (t) => {
  for (const change of ['binding', 'profile', 'age', 'identity', 'claim'] as const) {
    await t.test(change, async (t) => {
      const f = await fixture(t),
        readStarted = gate(),
        readFinish = gate(),
        closed = gate()
      let handle!: FileHandle
      intercept(t, f.path, (file) => {
        handle = file
        const read = file.read,
          close = file.close
        t.mock.method(file, 'close', async () => {
          await close.call(file)
          closed.resolve()
        })
        t.mock.method(file, 'read', async function (...args: Parameters<FileHandle['read']>) {
          const result = await read.apply(file, args)
          readStarted.resolve()
          await readFinish.promise
          return result
        })
      })
      try {
        const response = await handleRequest(f.store, f.request()),
          reader = response.body!.getReader()
        const pulling = assert.rejects(reader.read())
        await readStarted.promise
        if (change === 'binding')
          f.peer.run("UPDATE files SET title_id='reader-new' WHERE id='reader-file'")
        if (change === 'profile') await selectProfile(f.store, f.device, 'reader-other')
        if (change === 'age') f.peer.run('UPDATE profiles SET age_limit=6 WHERE id=?', f.profileId)
        if (change === 'identity') await fs.writeFile(f.path, Buffer.alloc(f.bytes.length, 9))
        if (change === 'claim') f.peer.run('DELETE FROM media_claims')
        readFinish.resolve()
        await pulling
        // Readable rejection can precede asynchronous close, but its claim may
        // disappear only after the actual descriptor closed.
        await closed.promise
        await turn()
        assert.equal(handle.fd, -1)
        assert.equal(f.count(), 0)
        assert.equal(f.store.one('SELECT COUNT(*) n FROM progress')!.n, 0)
        assert.equal(f.store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n, 0)
        if (change !== 'identity') assert.equal(await sha256(f.path), digestFor(f.bytes))
      } finally {
        readFinish.resolve()
      }
    })
  }
})

test('maintenance refuses GET and HEAD before opening; replacement during open cannot hand off bytes', async (t) => {
  const f = await fixture(t)
  let opens = 0
  const opened = gate(),
    finish = gate()
  let replace = false,
    handle!: FileHandle
  intercept(t, f.path, async (file) => {
    opens++
    handle = file
    if (replace) {
      opened.resolve()
      await finish.promise
    }
  })
  const maintenance = acquireMediaClaim(f.peer, 'lifecycle', [f.resource])
  try {
    for (const method of ['GET', 'HEAD']) {
      const response = await handleRequest(f.store, f.request(method))
      assert.equal(response.status, 409)
      assert.equal(opens, 0)
    }
  } finally {
    maintenance.release()
  }
  replace = true
  try {
    const starting = handleRequest(f.store, f.request())
    await opened.promise
    await fs.rename(f.path, f.path + '.before')
    await fs.writeFile(f.path, f.bytes)
    finish.resolve()
    const response = await starting
    assert.equal(response.status, 409)
    assert.equal(handle.fd, -1)
    assert.equal(f.count(), 0)
  } finally {
    finish.resolve()
  }
})

test('I/O error closes before release; a failed close keeps unresolved protection', async (t) => {
  for (const failedClose of [false, true]) {
    await t.test(failedClose ? 'failed close' : 'read error', async (t) => {
      const f = await fixture(t),
        closed = gate()
      let handle!: FileHandle, realClose!: () => Promise<void>
      intercept(t, f.path, (file) => {
        handle = file
        realClose = file.close.bind(file)
        t.mock.method(file, 'read', async () => {
          throw new Error('synthetic disk failure')
        })
        t.mock.method(file, 'close', async () => {
          if (failedClose) {
            closed.resolve()
            throw new Error('synthetic close failure')
          }
          await realClose()
          closed.resolve()
        })
      })
      const response = await handleRequest(f.store, f.request())
      await assert.rejects(response.arrayBuffer(), /synthetic disk failure/)
      await closed.promise
      await turn()
      if (failedClose) {
        assert.equal(handle.fd >= 0, true)
        assert.equal(mediaClaimConflict(f.peer, 'lifecycle', [f.resource]), true)
        assert.throws(() => acquireMediaClaim(f.peer, 'lifecycle', [f.resource]), busy)
        await realClose()
        assert.equal(f.count(), 1, 'an unverified failed cleanup never silently releases its claim')
      } else {
        assert.equal(handle.fd, -1)
        assert.equal(f.count(), 0)
      }
    })
  }
})

test('sidecars retain text conversion and size limits, and maintenance blocks them before open', async (t) => {
  const f = await fixture(t),
    path = f.path + '.srt'
  await fs.writeFile(path, '\uFEFF1\n00:00:01,000 --> 00:00:02,000\nGenerated caption\n')
  f.store.run("INSERT INTO subtitles VALUES ('reader-sub','reader-file',?,'en','English')", path)
  const before = snapshot(f.store),
    hash = await sha256(f.path)
  const request = () => f.request('GET', undefined, undefined, 'subtitles/reader-sub')
  const response = await handleRequest(f.store, request())
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/vtt; charset=utf-8')
  assert.equal(
    await response.text(),
    'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nGenerated caption\n',
  )
  assert.equal(f.count(), 0)
  let opens = 0
  intercept(t, path, () => {
    opens++
  })
  const maintenance = acquireMediaClaim(f.peer, 'lifecycle', [f.resource])
  try {
    assert.equal((await handleRequest(f.store, request())).status, 409)
  } finally {
    maintenance.release()
  }
  assert.equal(opens, 0)
  await fs.writeFile(path, Buffer.alloc(2_000_001, 65))
  assert.equal((await handleRequest(f.store, request())).status, 400)
  assert.equal(opens, 0)
  assert.equal(f.count(), 0)
  assert.deepEqual(snapshot(f.store), before)
  assert.equal(await sha256(f.path), hash)
})

test('a held sidecar read protects its own aliases and its source, and discards a late answer after profile change', async (t) => {
  const f = await fixture(t),
    path = f.path + '.vtt'
  await fs.writeFile(path, 'WEBVTT\n\n00:01.000 --> 00:02.000\nGenerated caption\n')
  f.store.run("INSERT INTO subtitles VALUES ('reader-sub','reader-file',?,'en','English')", path)
  const info = await fs.stat(path, { bigint: true }),
    started = gate(),
    finish = gate(),
    closed = gate()
  intercept(t, path, (file) => {
    const read = file.read,
      close = file.close
    t.mock.method(file, 'read', async (...args: Parameters<FileHandle['read']>) => {
      const result = await read.apply(file, args)
      started.resolve()
      await finish.promise
      return result
    })
    t.mock.method(file, 'close', async () => {
      await close.call(file)
      closed.resolve()
    })
  })
  try {
    const starting = handleRequest(
      f.store,
      f.request('GET', undefined, undefined, 'subtitles/reader-sub'),
    )
    await started.promise
    assert.throws(() => acquireMediaClaim(f.peer, 'lifecycle', [f.resource]), busy)
    for (const resource of [
      { ...f.resource, id: 'other-source-alias', libraryId: 'other' },
      {
        ...f.resource,
        id: 'other-caption-alias',
        libraryId: 'other',
        device: String(info.dev),
        inode: String(info.ino),
      },
    ])
      assert.throws(() => acquireMediaClaim(f.peer, 'lifecycle', [resource]), busy)
    await selectProfile(f.store, f.device, 'reader-other')
    finish.resolve()
    const response = await starting
    assert.equal(response.status, 409)
    assert.equal((await response.text()).includes('Generated caption'), false)
    await closed.promise
    await turn()
    assert.equal(f.count(), 0)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM progress')!.n, 0)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n, 0)
  } finally {
    finish.resolve()
  }
})

function digestFor(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function abortIdle(t: TestContext, stopServer: boolean) {
  const f = await fixture(t),
    closed = gate(),
    abort = new AbortController()
  let handle!: FileHandle
  intercept(t, f.path, (file) => {
    handle = file
    const close = file.close
    t.mock.method(file, 'close', async () => {
      await close.call(file)
      closed.resolve()
    })
  })
  const response = await handleRequest(f.store, f.request('GET', undefined, abort.signal))
  const before = snapshot(f.peer)
  if (stopServer) f.store.close()
  else abort.abort()
  await assert.rejects(response.arrayBuffer(), /media read stopped/)
  await closed.promise
  await turn()
  assert.equal(handle.fd, -1)
  assert.deepEqual(snapshot(f.peer), before)
  if (stopServer) {
    assert.equal(f.peer.one('SELECT COUNT(*) n FROM media_claims')!.n, 1)
    f.peer.run('UPDATE media_claims SET lease_until=0')
    assert.throws(() => acquireMediaClaim(f.peer, 'lifecycle', [f.resource]), busy)
  } else assert.equal(f.count(), 0)
}

test('request abort closes an idle body and releases its source claim', async (t) =>
  abortIdle(t, false))
test('server shutdown closes an idle body and leaves its closed-database ownership unresolved', async (t) =>
  abortIdle(t, true))

test('sidecar output rechecks the current profile after the descriptor-close wait', async (t) => {
  const f = await fixture(t),
    path = f.path + '.vtt',
    closing = gate(),
    finish = gate()
  await fs.writeFile(path, 'WEBVTT\n\n00:01.000 --> 00:02.000\nGenerated caption\n')
  f.store.run("INSERT INTO subtitles VALUES ('reader-sub','reader-file',?,'en','English')", path)
  intercept(t, path, (file) => {
    const close = file.close
    t.mock.method(file, 'close', async () => {
      closing.resolve()
      await finish.promise
      return close.call(file)
    })
  })
  try {
    const pending = handleRequest(
      f.store,
      f.request('GET', undefined, undefined, 'subtitles/reader-sub'),
    )
    await closing.promise
    await selectProfile(f.store, f.device, 'reader-other')
    finish.resolve()
    const response = await pending
    assert.equal(response.status, 409)
    assert.equal((await response.text()).includes('Generated caption'), false)
    assert.equal(f.count(), 0)
  } finally {
    finish.resolve()
  }
})
