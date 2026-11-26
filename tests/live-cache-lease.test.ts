import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink, link } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { Store } from '../src/server/store.ts'
import { LiveCache } from '../src/server/tv-transport.ts'

async function fixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'live-cache-lease-'))
  const store = new Store(':memory:', { demo: false, iptvCacheRoot: join(root, 'live') })
  const caches: LiveCache[] = []
  t.after(async () => {
    for (const cache of caches) cache.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const open = () => {
    const cache = new LiveCache(store)
    caches.push(cache)
    return cache
  }
  return { root, store, open }
}

test('a crash-released lease recovers despite an apparently live reused PID', async (t) => {
  const f = await fixture(t)
  await mkdir(f.store.options.iptvCacheRoot!, { recursive: true })
  await writeFile(join(f.store.options.iptvCacheRoot!, '.owner'), 'lantern-live-cache-v1\n')
  await writeFile(
    join(f.store.options.iptvCacheRoot!, '.lock'),
    JSON.stringify({ version: 2, pid: process.pid, nonce: 'a'.repeat(32) }),
  )
  const cache = f.open()
  assert.equal(cache.reservedBytes, 0)
  assert.equal(await readFile(join(cache.root, '.lock'), 'utf8'), '')
  assert.throws(() => f.open(), /Another server/)
  cache.close()
  f.open().close()
})

test('an actual process owns the cache until abrupt exit; recovery cleans only owned output', async (t) => {
  const f = await fixture(t)
  const child = spawn(
    process.execPath,
    [
      '--experimental-strip-types',
      resolve('tests/helpers/live-cache-owner.mts'),
      f.store.options.iptvCacheRoot!,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  t.after(() => {
    if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL')
  })
  await new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error('Cache owner did not become ready')), 10000)
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('READY')) {
        clearTimeout(timer)
        resolveReady()
      }
    })
    child.once('error', reject)
    child.once('exit', () => {
      clearTimeout(timer)
      reject(new Error('Cache owner exited before readiness'))
    })
  })
  assert.throws(() => f.open(), /Another server/)
  const exited = once(child, 'exit')
  child.kill('SIGKILL')
  await exited
  const cache = f.open()
  assert.deepEqual((await readdir(cache.root)).sort(), ['.lock', '.owner'])
  assert.equal(cache.reservedBytes, 0)
})

test('closing with retained allocations keeps ownership until the last release', async (t) => {
  const f = await fixture(t)
  const cache = f.open()
  const allocation = cache.allocate(4096)
  cache.close()
  assert.throws(() => f.open(), /Another server/)
  cache.release(allocation.key)
  f.open().close()
})

test('legacy PID records are refused across namespaces even for locally dead PIDs; unknown data stays intact', async (t) => {
  const f = await fixture(t)
  const root = f.store.options.iptvCacheRoot!
  await mkdir(root)
  await writeFile(join(root, '.owner'), 'lantern-live-cache-v1\n')
  const live = JSON.stringify({ pid: process.pid, nonce: 'b'.repeat(32) })
  await writeFile(join(root, '.lock'), live)
  assert.throws(() => f.open(), /Legacy live cache ownership is uncertain/)
  assert.equal(await readFile(join(root, '.lock'), 'utf8'), live)
  await writeFile(join(root, '.lock'), 'unknown data')
  assert.throws(() => f.open(), /lock is invalid/)
  assert.equal(await readFile(join(root, '.lock'), 'utf8'), 'unknown data')
  const unknownV2 = '{"version":2,"operatorData":"keep"}'
  await writeFile(join(root, '.lock'), unknownV2)
  assert.throws(() => f.open(), /lock is invalid/)
  assert.equal(await readFile(join(root, '.lock'), 'utf8'), unknownV2)
  // A real exited process supplies a known dead PID, without assuming a magic PID.
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'])
  const pid = child.pid!
  await once(child, 'exit')
  const dead = JSON.stringify({ pid, nonce: 'c'.repeat(32) })
  await writeFile(join(root, '.lock'), dead)
  assert.throws(() => f.open(), /Legacy live cache ownership is uncertain/)
  assert.equal(await readFile(join(root, '.lock'), 'utf8'), dead)
})

test('torn earlier flock metadata recovers to an immutable empty guard without changing its inode', async (t) => {
  const f = await fixture(t)
  const root = f.store.options.iptvCacheRoot!
  await mkdir(root)
  await writeFile(join(root, '.owner'), 'lantern-live-cache-v1\n')
  const old = JSON.stringify({ version: 2, pid: 1234567, nonce: 'a'.repeat(32) })
  const next = JSON.stringify({ version: 2, pid: 1, nonce: 'b'.repeat(32) })
  await writeFile(join(root, '.lock'), next + old.slice(next.length))
  const { stat } = await import('node:fs/promises')
  const before = await stat(join(root, '.lock'), { bigint: true })
  f.open().close()
  const after = await stat(join(root, '.lock'), { bigint: true })
  assert.equal(after.ino, before.ino)
  assert.equal(after.size, 0n)
  for (let i = 0; i < 3; i++) f.open().close()
  assert.equal((await stat(join(root, '.lock'), { bigint: true })).mtimeNs, after.mtimeNs)
})

test('foreign files and symlink locks remain untouched, and a failed startup releases its lease', async (t) => {
  const f = await fixture(t)
  const cache = f.open()
  cache.close()
  const keep = join(cache.root, 'keep')
  await writeFile(keep, 'preserve me')
  assert.throws(() => f.open(), /unrecognised data/)
  assert.equal(await readFile(keep, 'utf8'), 'preserve me')
  await rm(keep)
  f.open().close()
  await rm(join(cache.root, '.lock'))
  await writeFile(keep, 'do not follow')
  await symlink(keep, join(cache.root, '.lock'))
  assert.throws(() => f.open(), /ownership|lock.*invalid/)
  assert.equal(await readFile(keep, 'utf8'), 'do not follow')
})

test('nonregular and hard-linked ownership markers are refused without changing their targets', async (t) => {
  const f = await fixture(t)
  const root = f.store.options.iptvCacheRoot!
  await mkdir(join(root, '.owner'), { recursive: true })
  assert.throws(() => f.open(), /ownership/)
  await rm(join(root, '.owner'), { recursive: true })
  const target = join(f.root, 'marker-target')
  await writeFile(target, 'lantern-live-cache-v1\n')
  await link(target, join(root, '.owner'))
  assert.throws(() => f.open(), /ownership/)
  assert.equal(await readFile(target, 'utf8'), 'lantern-live-cache-v1\n')
})
