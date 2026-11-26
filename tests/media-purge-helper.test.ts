/**
 * The native helper's purge-v1 protocol and its private-hold boundary
 * (docs/library-purge.md), on generated files: move-v1/--version compatibility,
 * refusals before permission, exact removal, link counts, and targeted
 * source-name races that must preserve every unexpected inode. The race is a
 * private syscall shim that swaps the entry name just before the real rename.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  mediaHelper,
  quarantineFixture,
  releaseHelper,
  sha256,
} from './helpers/library-quarantine.ts'
import { afterWindow, availability, enablePurge, itemDirectory } from './helpers/library-purge.ts'
import { ensureQuarantineSchema } from '../src/server/media-quarantine-state.ts'

const run = promisify(execFile)
after(releaseHelper)
const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  )
type Done = { contract: string; outcome: string; reason: string; attempted: boolean }
/** Runs purge-v1 directly; `go` decides whether permission is sent after "ready". */
function helper(path: string, args: string[], go = true) {
  return new Promise<{ lines: Done[]; code: number | null }>((done, fail) => {
    const child = spawn(path, ['purge-v1', ...args], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { LANG: 'C', LC_ALL: 'C' },
    })
    let out = ''
    child.stdout.on('data', (b: Buffer) => {
      out += b.toString()
      if (out.includes('"stage":"ready"') && !child.stdin.writableEnded)
        child.stdin.end(go ? 'go\n' : 'no\n')
    })
    child.on('error', fail)
    child.on('close', (code) =>
      done({
        lines: out
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l)),
        code,
      }),
    )
  })
}
async function scratch() {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await realpath(await mkdtemp(resolve('.data/test-tmp/purge-helper-')))
  const q = join(root, 'q')
  const item = join(q, 'items', 'a'.repeat(32), 'b'.repeat(32))
  await mkdir(item, { recursive: true, mode: 0o700 })
  for (const d of [q, join(q, 'items'), join(q, 'items', 'a'.repeat(32)), item])
    await chmod(d, 0o700)
  return { root, q, item, rel: `items/${'a'.repeat(32)}/${'b'.repeat(32)}` }
}
async function identity(path: string) {
  const s = await lstat(path, { bigint: true })
  return [String(s.dev), String(s.ino), String(s.size), String(s.mtimeNs), String(s.nlink)]
}
async function rootArgs(q: string) {
  const s = await lstat(q, { bigint: true })
  return [q, String(s.dev), String(s.ino)]
}

test('purge-v1: compatibility, refusals before permission, exact removal and link counts', async () => {
  const { helper: path } = await mediaHelper()
  // move-v1's contract and --version are unchanged; purge has its own contract.
  assert.equal((await run(path, ['--version'])).stdout, 'lantern.media-move 1\n')
  assert.equal((await run(path, ['--purge-version'])).stdout, 'lantern.media-purge 1\n')
  const s = await scratch()
  try {
    await writeFile(join(s.item, 'main'), 'retained bytes')
    await link(join(s.item, 'main'), join(s.item, 'alias-0'))
    const hold = '.hold-' + 'c'.repeat(32) + '-main'
    const id = await identity(join(s.item, 'main'))
    const base = [...(await rootArgs(s.q)), s.rel]
    const refuse = async (
      args: string[],
      reason: string,
      go = true,
      names = ['alias-0', 'main'],
    ) => {
      const r = await helper(path, args, go)
      const done = r.lines.at(-1)!
      assert.equal(done.contract, 'lantern.media-purge')
      assert.deepEqual([done.outcome, done.reason, done.attempted], ['refused', reason, false])
      assert.equal(await sha256(join(s.item, 'main')), await sha256(join(s.item, 'alias-0')))
      assert.deepEqual((await readdir(s.item)).sort(), names)
    }
    await refuse(['x'], 'invalid-plan')
    await refuse([...base, '../main', hold, ...id], 'invalid-plan')
    await refuse([...base, 'main', 'hold', ...id], 'invalid-plan')
    await refuse([...base.slice(0, 3), '../escape', 'main', hold, ...id], 'invalid-plan')
    // Wrong link count (another name exists): refused, nothing truncated.
    await refuse([...base, 'main', hold, ...id.slice(0, 4), '1'], 'source-changed')
    await refuse(
      [...base, 'main', hold, ...id.slice(0, 2), '999', ...id.slice(3)],
      'source-changed',
    )
    // No permission after "ready": nothing happens.
    await refuse([...base, 'main', hold, ...id], 'cancelled', false)
    // An occupied hold name refuses.
    await mkdir(join(s.item, hold), { mode: 0o700 })
    await refuse([...base, 'main', hold, ...id], 'occupied', true, [hold, 'alias-0', 'main'])
    await rm(join(s.item, hold), { recursive: true })
    // Exact removal of one name: the sibling remains with one link.
    const ok = await helper(path, [...base, 'main', hold, ...id])
    assert.deepEqual(
      ok.lines.map((l) => (l as { stage?: string }).stage),
      ['ready', 'done'],
    )
    assert.deepEqual(
      [ok.lines[1].outcome, ok.lines[1].reason, ok.lines[1].attempted],
      ['purged', 'complete', true],
    )
    assert.deepEqual(await readdir(s.item), ['alias-0'])
    assert.equal((await lstat(join(s.item, 'alias-0'))).nlink, 1)
    // The last name: expected links 1, then the inode has no name left.
    const last = await identity(join(s.item, 'alias-0'))
    const done = await helper(path, [
      ...base,
      'alias-0',
      '.hold-' + 'c'.repeat(32) + '-alias-0',
      ...last,
    ])
    assert.equal(done.lines.at(-1)!.outcome, 'purged')
    assert.deepEqual(await readdir(s.item), [])
    // A non-private item directory refuses before permission.
    await writeFile(join(s.item, 'main'), 'x')
    await chmod(s.item, 0o755)
    const open = await helper(path, [
      ...base,
      'main',
      hold,
      ...(await identity(join(s.item, 'main'))),
    ])
    assert.deepEqual(
      [open.lines.at(-1)!.outcome, open.lines.at(-1)!.reason],
      ['refused', 'unsafe-storage'],
    )
    assert.equal(await exists(join(s.item, 'main')), true)
  } finally {
    await rm(s.root, { recursive: true, force: true })
  }
})

/** The real helper with the entry name swapped just before its real rename. */
async function racingHelper(dir: string) {
  const shim = join(dir, 'race.c'),
    path = join(dir, 'helper')
  await writeFile(
    shim,
    `#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
int __real_renameat2(int,const char*,int,const char*,unsigned int);
int __wrap_renameat2(int a,const char*x,int b,const char*y,unsigned int f){
  if(!strcmp(y,"entry")){
    /* Another writer moves the verified entry away and puts a new file there. */
    if(renameat(a,x,a,"moved-away"))_exit(91);
    int fd=openat(a,x,O_WRONLY|O_CREAT|O_EXCL,0600);if(fd<0)_exit(92);
    if(write(fd,"intruder",8)!=8||close(fd))_exit(93);
  }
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
      path,
    ],
    { timeout: 30000, env: { PATH: process.env.PATH, TMPDIR: dir } },
  )
  return path
}

test('a source-name race during purge preserves every unexpected inode in the hold and reports unknown', async (t) => {
  const f = await quarantineFixture(t, { caption: false })
  ensureQuarantineSchema(f.store)
  await f.enable()
  const op = (await f.quarantine([f.files.alpha.id])).receipt.operation.id as string
  enablePurge(f)
  afterWindow(f)
  const item = await itemDirectory(f, op)
  const hash = await sha256(join(item, 'main'))
  const dir = join(f.root, 'race')
  await mkdir(dir)
  f.store.options.mediaFilesystemHelper = await racingHelper(dir)
  const review = await f.ok('purge-previews', { operationId: op }, 201)
  const receipt = await f.ok(
    `purge-previews/${review.id}/confirm`,
    { digest: review.digest, acknowledge: true },
    200,
  )
  assert.equal(receipt.operation.state, 'unknown', JSON.stringify(receipt.operation))
  assert.equal(receipt.operation.entries.removed, 0)
  // Both inodes survive: the intruder stayed in the hold, the verified entry where it was moved.
  const purgeOp = receipt.operation.id
  const hold = join(item, `.hold-${purgeOp}-main`)
  assert.equal(await readFile(join(hold, 'entry'), 'utf8'), 'intruder')
  assert.equal(await sha256(join(item, 'moved-away')), hash)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_purge_tombstones')!.n, 0)
  assert.equal(availability(f, f.files.alpha.id)!.state, 'unknown')
  // Reconciliation observes the same and removes nothing.
  f.store.options.mediaFilesystemHelper = f.helper
  const { review: observed } = await f.reconcile()
  assert.equal(
    observed.items.find((i: { action: string }) => i.action === 'purge').observed,
    'unknown',
  )
  assert.equal(await sha256(join(item, 'moved-away')), hash)
  assert.equal(await exists(join(hold, 'entry')), true)
})
