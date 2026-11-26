/**
 * Purge crash, parent-death, private-hold, restore and reconciliation
 * (docs/library-purge.md). A separate server process is SIGKILLed at each
 * effect boundary; the survivor only observes, and only an explicit reviewed
 * reconciliation proceeds. A private syscall shim stalls the real helper just
 * before its single unlink inside the hold. Generated fixtures only.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { link, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  quarantineFixture,
  releaseHelper,
  sha256,
  type QuarantineFixture,
} from './helpers/library-quarantine.ts'
import {
  DAY,
  afterWindow,
  availability,
  enablePurge,
  itemDirectory,
  purge,
} from './helpers/library-purge.ts'
import { Store } from '../src/server/store.ts'
import { attachAccount, selectProfile, setWatched } from '../src/server/domain.ts'
import { CacheLease } from '../src/server/cache-lease.ts'
import { scanLibrary } from '../src/server/library.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { ensureQuarantineSchema } from '../src/server/media-quarantine-state.ts'
import { setPurgeClockOffset, type PurgeFaultPhase } from '../src/server/media-purge.ts'

const run = promisify(execFile)
after(releaseHelper)
const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  )
async function until(check: () => Promise<boolean>, what: string, ms = 20000) {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) assert.fail(`timed out: ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}
async function alive(pid: number) {
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null)
  return !!stat && !/^\d+ \(.*\) Z /.test(stat)
}
const lapse = (f: QuarantineFixture) =>
  // Test stand-in for a crashed owner's 30 s lease passing; never proof by itself.
  f.store.run("UPDATE media_claims SET lease_until=0 WHERE kind='lifecycle'")

async function child(
  f: QuarantineFixture,
  path: string,
  body: unknown,
  phase: PurgeFaultPhase | null,
) {
  const marker = join(f.root, `purge-child-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  await writeFile(
    `${marker}.json`,
    JSON.stringify({
      database: f.database,
      options: f.store.options,
      raw: f.raw,
      profile: f.ownerId,
      path,
      body,
      phase,
      marker,
      offset: 8 * DAY,
    }),
  )
  const process_ = spawn(
    process.execPath,
    ['--experimental-strip-types', resolve('tests/helpers/purge-child.mts'), `${marker}.json`],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
        NODE_OPTIONS: '--max-old-space-size=2048',
      },
    },
  )
  let errors = ''
  process_.stderr.on('data', (b: Buffer) => (errors += b.toString().slice(0, 4000)))
  const closed = new Promise<[number | null, NodeJS.Signals | null]>((done) =>
    process_.once('close', (code, signal) => done([code, signal])),
  )
  return { process: process_, closed, marker, errors: () => errors }
}
async function prepared(t: Parameters<typeof quarantineFixture>[0]) {
  const f = await quarantineFixture(t)
  await link(f.paths.alpha, join(f.films, 'Alias Alpha (2020).mp4'))
  await scanLibrary(f.store)
  const aliasId = f.store.one('SELECT id FROM files WHERE path LIKE ?', '%Alias Alpha%')!
    .id as string
  ensureQuarantineSchema(f.store)
  await f.enable()
  const op = (await f.quarantine([f.files.alpha.id])).receipt.operation.id as string
  enablePurge(f)
  afterWindow(f)
  const item = await itemDirectory(f, op)
  const hashes = {
    media: await sha256(join(item, 'main')),
    caption: await sha256(join(item, 'side-0')),
  }
  return { f, op, item, aliasId, hashes }
}
/** Swap the restored database into place and sign in again (the operator restore procedure). */
async function reopen(f: QuarantineFixture, restoredDirectory: string) {
  f.store.close()
  const { copyFile, rm } = await import('node:fs/promises')
  for (const suffix of ['', '-wal', '-shm']) await rm(f.database + suffix, { force: true })
  await copyFile(join(restoredDirectory, 'lantern.sqlite'), f.database)
  const store = new Store(f.database, f.store.options)
  f.state.store = store
  Object.assign(f, { store })
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', f.device, Date.now() + 86400000)
  attachAccount(store, f.device, f.account)
  attachAccount(
    store,
    f.device,
    f.store.one('SELECT account_id FROM profiles WHERE id=?', f.guestId)!.account_id,
  )
  await selectProfile(store, f.device, f.ownerId)
  setPurgeClockOffset(store, 8 * DAY)
  return store
}

for (const [phase, expected] of [
  ['before-intent', 'not-moved'],
  ['after-intent', 'not-moved'],
  ['after-removal', 'unknown'],
  ['after-receipt', 'partial'],
  ['before-projection', 'purged'],
] as const)
  test(`a server killed ${phase} stays protected until explicit reconciliation (${expected})`, async (t) => {
    const { f, op, item, hashes } = await prepared(t)
    const review = await f.ok('purge-previews', { operationId: op }, 201)
    const c = await child(
      f,
      `manage/media-lifecycle/purge-previews/${review.id}/confirm`,
      { digest: review.digest, acknowledge: true },
      phase,
    )
    const [code, signal] = await c.closed
    assert.equal(signal, 'SIGKILL', `${code} ${c.errors()}`)
    assert.equal(await readFile(c.marker, 'utf8'), phase)
    // The survivor observes only; nothing is replayed or retried.
    assert.equal(availability(f, f.files.alpha.id)!.state, 'pending')
    assert.equal((await f.api('status')).body.libraries[0].state, 'reconcile')
    assert.equal((await f.api('purge-previews', { operationId: op })).status, 409)
    assert.equal((await f.api('recovery-previews', { operationId: op })).status, 409)
    const early = await f.api('reconciliation-previews', { libraryId: 'films' })
    assert.equal(early.status, 409, early.text)
    assert.match(early.body.error, /still renews/)
    lapse(f)
    const { review: reconcile, receipt } = await f.reconcile()
    const own = reconcile.items.find((i: { action: string }) => i.action === 'purge')
    assert.ok(own, JSON.stringify(reconcile))
    assert.equal(own.observed, expected)
    assert.equal(own.retiresOwner, true)
    assert.ok(receipt.items.some((i: { state: string }) => i.state === expected))
    assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
    const purgeOp = f.store.one("SELECT * FROM media_quarantine_operations WHERE action='purge'")!
    assert.equal(purgeOp.state, expected)
    const tombstones = f.store.one('SELECT COUNT(*) n FROM media_purge_tombstones')!.n
    const names = (await readdir(item)).sort()
    if (expected === 'not-moved') {
      assert.deepEqual(names, ['alias-0', 'main', 'side-0'])
      assert.equal(tombstones, 0)
      assert.equal(await sha256(join(item, 'main')), hashes.media)
      if (phase === 'before-intent')
        assert.equal(
          availability(f, f.files.alpha.id)!.operation_id,
          op,
          'an unwritten effect restores the prior owner',
        )
      assert.equal(
        (await f.api('purge-previews', { operationId: op })).status,
        201,
        'a new review is possible without moving files again',
      )
      const back = await f.recover(op)
      assert.equal(back.receipt.operation.state, 'recovered')
      assert.equal(await sha256(f.paths.alpha), hashes.media)
    } else if (expected === 'unknown') {
      // A verified removal whose report was lost stays unconfirmed, never success.
      assert.deepEqual(names, ['alias-0', 'side-0'])
      assert.equal(tombstones, 0)
      assert.equal(await sha256(join(item, 'alias-0')), hashes.media)
      assert.equal(await sha256(join(item, 'side-0')), hashes.caption)
      assert.equal((await f.api('purge-previews', { operationId: op })).status, 409)
      assert.equal((await f.api('recovery-previews', { operationId: op })).status, 409)
      assert.equal((await f.api(`stream/${f.files.alpha.id}`)).status, 404)
      // Reconciling again observes the same truth; it never repeats a removal.
      const again = await f.api('reconciliation-previews', { libraryId: 'films' })
      assert.equal(again.status, 201, again.text)
      assert.equal(
        again.body.items.find((i: { action: string }) => i.action === 'purge').observed,
        'unknown',
      )
      assert.deepEqual((await readdir(item)).sort(), ['alias-0', 'side-0'])
    } else if (expected === 'partial') {
      assert.deepEqual(names, ['alias-0', 'side-0'])
      assert.equal(tombstones, 1)
      // An explicit follow-up of only what remains.
      const follow = await purge(f, op)
      assert.equal(follow.review.alreadyRemoved, 1)
      assert.equal(follow.receipt.operation.state, 'purged', JSON.stringify(follow.receipt))
      assert.deepEqual(await readdir(item), [])
    } else {
      assert.deepEqual(names, [])
      assert.equal(tombstones, 3)
      assert.equal(availability(f, f.files.alpha.id)!.state, 'purged')
    }
    assert.equal(
      (await f.api('status')).body.libraries[0].state,
      expected === 'unknown' ? 'reconcile' : 'ready',
    )
  })

/** The real helper, stalled just before its single unlink inside the private hold. */
async function stallHelper(dir: string) {
  const marker = join(dir, 'at-unlink'),
    release = join(dir, 'release'),
    shim = join(dir, 'stall.c'),
    helper = join(dir, 'helper')
  await writeFile(
    shim,
    `#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
int __real_unlinkat(int,const char*,int);
int __wrap_unlinkat(int d,const char*p,int f){
  if(!strcmp(p,"entry")&&!f){
    int fd=open(${JSON.stringify(marker)},O_WRONLY|O_CREAT|O_EXCL,0600);if(fd<0)_exit(81);
    char pid[32];int n=snprintf(pid,sizeof(pid),"%d",(int)getpid());if(write(fd,pid,n)!=n||close(fd))_exit(82);
    while(access(${JSON.stringify(release)},F_OK))usleep(10000);
  }
  return __real_unlinkat(d,p,f);
}
`,
  )
  await run(
    'cc',
    [
      '-std=gnu11',
      '-O2',
      '-Wall',
      '-Wextra',
      '-Werror',
      resolve('src/native/media-fs.c'),
      shim,
      '-Wl,--wrap=unlinkat',
      '-o',
      helper,
    ],
    { timeout: 30000, env: { PATH: process.env.PATH, TMPDIR: dir } },
  )
  return { marker, release, helper }
}

for (const killHelper of [false, true])
  test(`parent death while the real helper is at the private hold${killHelper ? ', helper killed too' : ''}: held, then unknown`, async (t) => {
    const { f, op, item, aliasId, hashes } = await prepared(t)
    const dir = join(f.root, 'stall')
    await mkdir(dir)
    const stall = await stallHelper(dir)
    f.store.options.mediaFilesystemHelper = stall.helper
    const review = await f.ok('purge-previews', { operationId: op }, 201)
    const c = await child(
      f,
      `manage/media-lifecycle/purge-previews/${review.id}/confirm`,
      { digest: review.digest, acknowledge: true },
      null,
    )
    let pid = 0
    try {
      await until(async () => {
        if (c.process.exitCode !== null)
          assert.fail(
            `${c.errors()} ${await readFile(`${c.marker}.response`, 'utf8').catch(() => '')}`,
          )
        return exists(stall.marker)
      }, 'helper at unlink')
      pid = Number(await readFile(stall.marker, 'utf8'))
      const purgeOp = f.store.one(
        "SELECT id FROM media_quarantine_operations WHERE action='purge'",
      )!.id
      const hold = join(item, `.hold-${purgeOp}-main`)
      // The entry is now the hold's single name; nothing has been removed yet.
      assert.equal(await sha256(join(hold, 'entry')), hashes.media)
      c.process.kill('SIGKILL')
      assert.deepEqual(await c.closed, [null, 'SIGKILL'])
      assert.equal(await alive(pid), true, 'the helper outlives its parent')
      // The inherited flock is still held: every action is refused, never retried.
      assert.throws(() => new CacheLease(join(f.q, '.lock')))
      lapse(f)
      const held = await f.api('reconciliation-previews', { libraryId: 'films' })
      assert.equal(held.status, 503, held.text)
      if (killHelper) {
        process.kill(pid, 'SIGKILL')
        await until(async () => !(await alive(pid)), 'helper killed')
      } else {
        await writeFile(stall.release, 'release only this owned helper')
        await until(async () => !(await alive(pid)), 'helper exit')
      }
      pid = 0
      f.store.options.mediaFilesystemHelper = f.helper
      const { review: reconcile } = await f.reconcile()
      const own = reconcile.items.find((i: { action: string }) => i.action === 'purge')
      assert.equal(own.observed, 'unknown')
      assert.equal(f.store.one('SELECT COUNT(*) n FROM media_purge_tombstones')!.n, 0)
      if (killHelper) {
        // Killed in the hold: the bytes stay there, exactly; nothing removed them.
        assert.equal(await sha256(join(hold, 'entry')), hashes.media)
      } else {
        // The orphan completed its verified removal, but its report was lost: unknown.
        assert.equal(await exists(hold), false)
        assert.equal(await exists(join(item, 'main')), false)
      }
      assert.equal(await sha256(join(item, 'alias-0')), hashes.media)
      assert.equal(await sha256(join(item, 'side-0')), hashes.caption)
      // The held/removed entry's file is unknown. Alpha's own entries: in the
      // hold case the held name still accounts for its link count, so they are
      // exactly retained; after the orphan's unreported removal they are not.
      const mainFile = (
        JSON.parse(
          f.store.one('SELECT snapshot FROM media_quarantine_operations WHERE id=?', op)!.snapshot,
        ).entries as { slot: string; fileId: string }[]
      ).find((e) => e.slot === 'main')!.fileId
      assert.equal(availability(f, mainFile)!.state, 'unknown')
      const other = mainFile === f.files.alpha.id ? aliasId : f.files.alpha.id
      assert.equal(availability(f, other)!.state, killHelper ? 'quarantined' : 'unknown')
      assert.equal((await f.api('recovery-previews', { operationId: op })).status, 409)
    } finally {
      await writeFile(stall.release, 'stop owned stall').catch(() => {})
      if (c.process.exitCode === null && c.process.signalCode === null) c.process.kill('SIGKILL')
      await c.closed
      if (pid && (await alive(pid))) {
        const command = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')
        if (command.includes(stall.helper)) process.kill(pid, 'SIGKILL')
      }
    }
  })

test('restores from before and after a purge: no file returns, tombstones come back from evidence, purge turns off', async (t) => {
  const { f, op, item } = await prepared(t)
  const early = join(f.root, 'backup-before')
  await createBackup({ database: f.database, destination: early })
  const { receipt } = await purge(f, op)
  assert.equal(receipt.operation.state, 'purged')
  const late = join(f.root, 'backup-after')
  await createBackup({ database: f.database, destination: late })
  // (1) A database from before the purge still believes the files are retained.
  const one = join(f.root, 'restored-before')
  await restoreBackup({ source: early, destination: one })
  const restored = await reopen(f, one)
  assert.equal(restored.one('SELECT state FROM media_purge_policy')!.state, 'off')
  assert.equal(
    restored.one("SELECT COUNT(*) n FROM media_purge_policy_events WHERE action='restored'")!.n,
    1,
  )
  assert.equal(availability(f, f.files.alpha.id)!.state, 'quarantined')
  assert.equal((await f.api('status')).body.libraries[0].state, 'reconcile')
  // Nothing can be recovered or removed before reconciliation.
  assert.equal((await f.api('recovery-previews', { operationId: op })).status, 409)
  const { review } = await f.reconcile()
  assert.ok(review.reasons.includes('journal-ahead'))
  assert.ok(review.reasons.includes('restored-database'))
  const own = review.items.find((i: { action: string }) => i.action === 'purge')
  assert.equal(own.recorded, null)
  assert.equal(own.observed, 'purged')
  assert.equal(own.mapped, true)
  assert.equal(availability(f, f.files.alpha.id)!.state, 'purged')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_purge_tombstones')!.n, 3)
  assert.equal((await f.api(`operations/${op}`)).body.recoverable, false)
  assert.equal((await f.api('recovery-previews', { operationId: op })).status, 409)
  assert.deepEqual(await readdir(item), [])
  // (2) A database from after the purge keeps its tombstones; purge is off again.
  const two = join(f.root, 'restored-after')
  await restoreBackup({ source: late, destination: two })
  const again = await reopen(f, two)
  assert.equal(again.one('SELECT state FROM media_purge_policy')!.state, 'off')
  assert.equal(again.one('SELECT COUNT(*) n FROM media_purge_tombstones')!.n, 3)
  await f.reconcile()
  assert.equal(availability(f, f.files.alpha.id)!.state, 'purged')
  assert.deepEqual(await readdir(item), [])
  // A new purge needs a new reviewed enablement.
  assert.equal((await f.api('purge-previews', { operationId: op })).status, 409)
})

test('a backup from before its quarantine adopts later purge receipts without replaying deletion', async (t) => {
  const f = await quarantineFixture(t)
  await link(f.paths.alpha, join(f.films, 'Alias Alpha (2020).mp4'))
  await scanLibrary(f.store)
  const aliasId = String(f.store.one('SELECT id FROM files WHERE path LIKE ?', '%Alias Alpha%')!.id)
  ensureQuarantineSchema(f.store)
  await f.enable()
  setWatched(f.store, f.owner(), f.files.beta.title_id as string, true)
  const native = () =>
    JSON.stringify(
      ['files', 'titles', 'episodes', 'progress', 'viewing_sessions', 'catalogue_observations']
        .filter((name) =>
          f.store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name),
        )
        .map((name) => {
          const rows = f.store.all(`SELECT * FROM ${name} ORDER BY rowid`)
          return name === 'files'
            ? rows.map(({ present: _present, ...identity }) => identity)
            : rows
        }),
    )
  const original = native()
  const backup = join(f.root, 'before-any-quarantine')
  await createBackup({ database: f.database, destination: backup })
  const op = (await f.quarantine([f.files.alpha.id])).receipt.operation.id as string
  enablePurge(f)
  afterWindow(f)
  const item = await itemDirectory(f, op)
  assert.equal((await purge(f, op)).receipt.operation.state, 'purged')
  assert.deepEqual(await readdir(item), [])
  const restored = join(f.root, 'restored-before-any-quarantine')
  await restoreBackup({ source: backup, destination: restored })
  await reopen(f, restored)
  assert.equal(native(), original)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_quarantine_operations')!.n, 0)
  const { review } = await f.reconcile()
  const adopted = review.items.filter((i: { action: string }) => i.action === 'purge')
  assert.equal(adopted.length, 1)
  assert.equal(
    adopted[0].mapped,
    true,
    'a mapping just proven from quarantine evidence also proves its purge',
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_purge_tombstones')!.n, 3)
  for (const id of [f.files.alpha.id as string, aliasId]) {
    assert.equal(availability(f, id)!.state, 'purged')
    assert.equal(f.store.one('SELECT present FROM files WHERE id=?', id)!.present, 0)
    assert.equal((await f.request(`stream/${id}`)).status, 404)
  }
  assert.deepEqual(await readdir(item), [], 'reconciliation performs no filesystem effect')
  assert.equal(native(), original, 'catalogue and personal state preserved')
  const again = await f.api('reconciliation-previews', { libraryId: 'films' })
  assert.equal(again.status, 409)
  assert.match(again.body.error, /does not need reconciliation/)
})
