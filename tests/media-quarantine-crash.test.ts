/**
 * Crash, parent-death, journal and backup/restore reconciliation for reviewed
 * library quarantine (docs/library-quarantine.md). A separate server process
 * is SIGKILLed at each effect boundary; the surviving server only observes,
 * and only an explicit reviewed reconciliation or recovery proceeds. Bytes are
 * generated fixtures; a private syscall shim stalls the real helper at rename.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { appendFile, lstat, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { snapshot } from './helpers/file-bindings.ts'
import {
  quarantineFixture,
  releaseHelper,
  sha256,
  type QuarantineFixture,
} from './helpers/library-quarantine.ts'
import { Store } from '../src/server/store.ts'
import { attachAccount, selectProfile } from '../src/server/domain.ts'
import { CacheLease } from '../src/server/cache-lease.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { ensureQuarantineSchema } from '../src/server/media-quarantine-state.ts'
import { applyLifecyclePolicyAtStartup } from '../src/server/media-lifecycle-policy.ts'
import type { QuarantineFaultPhase } from '../src/server/media-quarantine.ts'

const run = promisify(execFile)
after(releaseHelper)
const HISTORY = [
  'progress',
  'viewing_sessions',
  'titles',
  'episodes',
  'subtitles',
  'library_probes',
  'catalogued_file_identities',
]

async function until(check: () => Promise<boolean>, what: string, ms = 20000) {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) assert.fail(`timed out: ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}
const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  )
async function alive(pid: number) {
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null)
  return !!stat && !/^\d+ \(.*\) Z /.test(stat)
}

/** Confirms `path` in a separate server process, optionally SIGKILLed at `phase`. */
async function child(
  f: QuarantineFixture,
  path: string,
  body: unknown,
  phase: QuarantineFaultPhase | null,
  options = f.store.options,
) {
  const marker = join(f.root, `child-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  const config = `${marker}.json`
  await writeFile(
    config,
    JSON.stringify({
      database: f.database,
      options,
      raw: f.raw,
      profile: f.ownerId,
      path,
      body,
      phase,
      marker,
    }),
  )
  const process_ = spawn(
    process.execPath,
    ['--experimental-strip-types', resolve('tests/helpers/quarantine-child.mts'), config],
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

async function prepared(t: Parameters<typeof quarantineFixture>[0], helper?: string) {
  const f = await quarantineFixture(t, helper ? { helper } : {})
  ensureQuarantineSchema(f.store)
  await f.enable()
  return f
}
/** Restored databases drop device sessions; the operator signs in again. */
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
  return store
}
async function streamStatusOf(f: QuarantineFixture, fileId: string) {
  const response = await f.request(`stream/${fileId}`)
  await response.arrayBuffer().catch(() => {})
  return response.status
}
const lapse = (f: QuarantineFixture) =>
  // Test stand-in for the passage of a crashed owner's 30 s lease. It is not
  // proof of anything: the held journal flock and the immutable evidence are.
  f.store.run("UPDATE media_claims SET lease_until=0 WHERE kind='lifecycle'")

for (const [phase, expected] of [
  ['before-intent', 'not-moved'],
  ['after-intent', 'not-moved'],
  ['after-move', 'partial'],
  ['before-projection', 'quarantined'],
] as const)
  test(`a server killed ${phase} stays protected until explicit reconciliation (${expected})`, async (t) => {
    const f = await prepared(t)
    const hashes = { media: await sha256(f.paths.alpha), caption: await sha256(f.caption) }
    const history = snapshot(f.store, HISTORY)
    const review = await f.ok('quarantine-previews', { fileIds: [f.files.alpha.id] }, 201)
    const c = await child(
      f,
      `manage/media-lifecycle/quarantine-previews/${review.id}/confirm`,
      { digest: review.digest, acknowledge: true },
      phase,
    )
    const [code, signal] = await c.closed
    assert.equal(signal, 'SIGKILL', `${code} ${c.errors()}`)
    assert.equal(await readFile(c.marker, 'utf8'), phase)
    // The survivor observes only: files stay unavailable, nothing is replayed.
    const restarted = new Store(f.database, f.store.options)
    applyLifecyclePolicyAtStartup(restarted)
    restarted.close()
    assert.equal(
      f.store.one('SELECT state FROM media_file_availability WHERE file_id=?', f.files.alpha.id)!
        .state,
      'pending',
    )
    const status = await f.api('status')
    assert.equal(status.body.libraries[0].state, 'reconcile', status.text)
    const refused = await f.api('quarantine-previews', { fileIds: [f.files.beta.id] })
    assert.equal(refused.status, 409)
    assert.equal(
      await exists(f.paths.alpha),
      phase !== 'before-projection' && phase !== 'after-move',
    )
    // The crashed owner's renewing lease is never treated as proof; first it refuses.
    const early = await f.api('reconciliation-previews', { libraryId: 'films' })
    assert.equal(early.status, 409, early.text)
    assert.match(early.body.error, /still renews/)
    lapse(f)
    const { review: reconcile, receipt } = await f.reconcile()
    assert.equal(reconcile.items.length, 1)
    assert.equal(reconcile.items[0].observed, expected)
    assert.equal(reconcile.items[0].retiresOwner, true)
    assert.ok(reconcile.reasons.includes('unfinished-operation'))
    assert.deepEqual(
      receipt.items.map((i: { state: string }) => i.state),
      [expected],
    )
    assert.equal(
      f.store.one('SELECT COUNT(*) n FROM media_claims')!.n,
      0,
      'only that exact owner retired',
    )
    const op = f.store.one('SELECT * FROM media_quarantine_operations')!
    assert.equal(op.state, expected)
    assert.equal((await f.api('status')).body.libraries[0].state, 'ready')
    if (expected !== 'not-moved') {
      assert.equal(await exists(f.paths.alpha), false)
      const back = await f.recover(op.id)
      assert.equal(back.receipt.operation.state, 'recovered')
    } else
      assert.equal(
        f.store.one('SELECT state FROM media_file_availability WHERE file_id=?', f.files.alpha.id)!
          .state,
        'available',
      )
    assert.equal(await sha256(f.paths.alpha), hashes.media)
    assert.equal(await sha256(f.caption), hashes.caption)
    assert.deepEqual(snapshot(f.store, HISTORY), history)
    assert.equal(f.store.one('SELECT present FROM files WHERE id=?', f.files.alpha.id)!.present, 1)
  })

test('parent death while the real helper holds fd 3: held until it exits, then reconciled', async (t) => {
  const base = await quarantineFixture(t, { caption: false })
  const dir = join(base.root, 'stall')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(dir)
  const marker = join(dir, 'at-rename'),
    release = join(dir, 'release'),
    shim = join(dir, 'stall.c'),
    helper = join(dir, 'helper')
  await writeFile(
    shim,
    `#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <unistd.h>
int __real_renameat2(int,const char*,int,const char*,unsigned int);
int __wrap_renameat2(int a,const char*x,int b,const char*y,unsigned int f){
  int fd=open(${JSON.stringify(marker)},O_WRONLY|O_CREAT|O_EXCL,0600);if(fd<0)_exit(81);
  char pid[32];int n=snprintf(pid,sizeof(pid),"%d",(int)getpid());if(write(fd,pid,n)!=n||close(fd))_exit(82);
  while(access(${JSON.stringify(release)},F_OK))usleep(10000);
  return __real_renameat2(a,x,b,y,f);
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
      '-Wl,--wrap=renameat2',
      '-o',
      helper,
    ],
    { timeout: 30000, env: { PATH: process.env.PATH, TMPDIR: dir } },
  )
  const f = base
  // The helper is part of the reviewed configuration: review and confirm use the same one.
  f.store.options.mediaFilesystemHelper = helper
  ensureQuarantineSchema(f.store)
  await f.enable()
  const hash = await sha256(f.paths.beta)
  const review = await f.ok('quarantine-previews', { fileIds: [f.files.beta.id] }, 201)
  const c = await child(
    f,
    `manage/media-lifecycle/quarantine-previews/${review.id}/confirm`,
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
      return exists(marker)
    }, 'helper at rename')
    pid = Number(await readFile(marker, 'utf8'))
    assert.ok(await alive(pid))
    c.process.kill('SIGKILL')
    assert.deepEqual(await c.closed, [null, 'SIGKILL'])
    assert.equal(await alive(pid), true, 'the helper outlives its parent at the real rename')
    // The inherited flock is still held: an explicit held state, never a retry.
    assert.throws(() => new CacheLease(join(f.q, '.lock')))
    lapse(f)
    const held = await f.api('reconciliation-previews', { libraryId: 'films' })
    assert.equal(held.status, 503, held.text)
    assert.match(held.body.error, /held by another server process or an unfinished file move/)
    assert.equal(await sha256(f.paths.beta), hash)
    await writeFile(release, 'release only this owned helper')
    await until(async () => !(await alive(pid)), 'helper exit')
    pid = 0
    const { review: reconcile } = await f.reconcile()
    assert.equal(reconcile.items[0].observed, 'quarantined')
    assert.ok(reconcile.reasons.includes('unfinished-operation'))
    const op = f.store.one('SELECT id FROM media_quarantine_operations')!.id as string
    // The stall helper now exits before renaming: the unconfirmed effect is unknown, never success.
    const lost = await f.recover(op)
    assert.equal(lost.receipt.operation.state, 'unknown')
    // Unknown protects exactly its own files; unrelated media stays reviewable.
    assert.equal((await f.api('quarantine-previews', { fileIds: [f.files.beta.id] })).status, 404)
    assert.equal(await streamStatusOf(f, f.files.beta.id), 404)
    assert.equal((await f.api('quarantine-previews', { fileIds: [f.files.alpha.id] })).status, 201)
    f.store.options.mediaFilesystemHelper = base.helper
    const { review: observed } = await f.reconcile()
    assert.ok(observed.reasons.includes('unknown-operation'))
    assert.equal(observed.items.length, 1)
    assert.equal(observed.items[0].action, 'recover')
    assert.equal(observed.items[0].observed, 'not-moved')
    assert.equal((await f.recover(op)).receipt.operation.state, 'recovered')
    assert.equal(await sha256(f.paths.beta), hash)
  } finally {
    await writeFile(release, 'stop owned stall').catch(() => {})
    if (c.process.exitCode === null && c.process.signalCode === null) c.process.kill('SIGKILL')
    await c.closed
    if (pid && (await alive(pid))) {
      const command = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')
      if (command.includes(helper)) process.kill(pid, 'SIGKILL')
    }
  }
})

test('restores from before and after quarantine reconcile the journal ahead with a fresh nonce', async (t) => {
  const f = await prepared(t)
  const hashes = { media: await sha256(f.paths.alpha), caption: await sha256(f.caption) }
  const early = join(f.root, 'backup-before')
  await createBackup({ database: f.database, destination: early })
  const { receipt } = await f.quarantine([f.files.alpha.id])
  const late = join(f.root, 'backup-after')
  await createBackup({ database: f.database, destination: late })
  const nonce = f.store.one(
    "SELECT value FROM settings WHERE key='media_lifecycle_restored'",
  )!.value
  // (1) The database is restored from before the quarantine: it has no witness.
  const one = join(f.root, 'restored-before')
  await restoreBackup({ source: early, destination: one })
  {
    const store = new Store(join(one, 'lantern.sqlite'), f.store.options)
    t.after(() => store.close())
    assert.notEqual(
      store.one("SELECT value FROM settings WHERE key='media_lifecycle_restored'")!.value,
      nonce,
    )
    assert.equal(store.one('SELECT COUNT(*) n FROM media_quarantine_operations')?.n ?? 0, 0)
  }
  // (2) The database is restored from after it; the original then recovers, so the journal leads.
  await f.recover(receipt.operation.id)
  assert.equal(await sha256(f.paths.alpha), hashes.media)
  const two = join(f.root, 'restored-after')
  await restoreBackup({ source: late, destination: two })
  // Swap the restored database into place and reopen (the operator restore procedure).
  const restored = await reopen(f, two)
  assert.equal(restored.one('SELECT state FROM media_lifecycle_policy')!.state, 'off')
  assert.equal(
    restored.one('SELECT state FROM media_file_availability WHERE file_id=?', f.files.alpha.id)!
      .state,
    'quarantined',
    'the restored database still believes the file is retained',
  )
  const status = await f.api('status')
  assert.equal(status.body.libraries[0].state, 'reconcile')
  const refused = await f.api('recovery-previews', { operationId: receipt.operation.id })
  assert.equal(refused.status, 409)
  const { review } = await f.reconcile()
  assert.ok(review.reasons.includes('restored-database'))
  assert.ok(review.reasons.includes('journal-ahead'))
  const recover = review.items.find((i: { action: string }) => i.action === 'recover')
  assert.ok(recover)
  assert.equal(recover.recorded, null)
  assert.equal(recover.observed, 'recovered')
  assert.equal(recover.mapped, true)
  assert.equal(
    restored.one('SELECT state FROM media_file_availability WHERE file_id=?', f.files.alpha.id)!
      .state,
    'available',
  )
  assert.equal(await sha256(f.paths.alpha), hashes.media)
  assert.equal(await sha256(f.caption), hashes.caption)
  // Restore turned the policy off; new moves need a new reviewed enablement.
  assert.equal((await f.api('quarantine-previews', { fileIds: [f.files.beta.id] })).status, 409)
})

test('a database restored from before the first move adopts provable journal evidence only', async (t) => {
  const f = await prepared(t)
  const hash = await sha256(f.paths.alpha)
  const early = join(f.root, 'backup-before')
  await createBackup({ database: f.database, destination: early })
  await f.quarantine([f.files.alpha.id])
  const one = join(f.root, 'restored')
  await restoreBackup({ source: early, destination: one })
  await reopen(f, one)
  assert.equal((await f.api('status')).body.libraries[0].state, 'reconcile')
  const { review } = await f.reconcile()
  assert.deepEqual(review.reasons.includes('journal-ahead'), true)
  assert.equal(review.items[0].recorded, null)
  assert.equal(review.items[0].observed, 'quarantined')
  assert.equal(review.items[0].mapped, true)
  const ops = f.store.all('SELECT id,state FROM media_quarantine_operations')
  assert.equal(ops.length, 1)
  assert.equal(
    f.store.one('SELECT state FROM media_file_availability WHERE file_id=?', f.files.alpha.id)!
      .state,
    'quarantined',
  )
  assert.equal((await f.recover(ops[0].id)).receipt.operation.state, 'recovered')
  assert.equal(await sha256(f.paths.alpha), hash)
})

test('torn, foreign or unwitnessed journals stay protected; nothing is reset or adopted silently', async (t) => {
  const f = await prepared(t)
  const { receipt } = await f.quarantine([f.files.alpha.id])
  const log = join(f.q, 'journal-v1.jsonl')
  const intact = await readFile(log)
  await appendFile(log, '{"torn"')
  const torn = await f.api('reconciliation-previews', { libraryId: 'films' })
  assert.equal(torn.status, 503)
  const recover = await f.api('recovery-previews', { operationId: receipt.operation.id })
  assert.equal(recover.status, 503)
  assert.equal((await readFile(log)).length, intact.length + 7, 'the torn record is preserved')
  await writeFile(log, intact)
  // A database witness the journal does not contain (a rolled-back journal) is held.
  f.store.run(
    "UPDATE media_quarantine_journals SET hash=? WHERE library_id='films'",
    'e'.repeat(64),
  )
  const rolled = await f.api('recovery-previews', { operationId: receipt.operation.id })
  assert.equal(rolled.status, 503)
  assert.match(rolled.body.error, /saved position/)
  const items = await readdir(join(f.q, 'items', receipt.operation.id))
  assert.equal(items.length, 1)
})
