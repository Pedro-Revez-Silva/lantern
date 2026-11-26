/** Actual journal/Node spawn/native rename; generated files and an isolated syscall stall. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, readFile, writeFile, rm, lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CacheLease } from '../src/server/cache-lease.ts'
import { HttpError } from '../src/server/store.ts'
import {
  MediaLifecycleJournal,
  EMPTY_LIFECYCLE_JOURNAL,
  lifecycleIdentity,
} from '../src/server/media-lifecycle-journal.ts'

const run = promisify(execFile)
async function until(check: () => Promise<boolean>) {
  const end = Date.now() + 15000
  while (!(await check())) {
    if (Date.now() > end) assert.fail('Owned filesystem-effect process did not settle.')
    await new Promise((done) => setTimeout(done, 10))
  }
}
async function alive(pid: number) {
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null)
  return !!stat && !/^\d+ \(.*\) Z /.test(stat)
}

test('journal flock survives parent SIGKILL until its native move helper actually exits', async (t) => {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp/media-effect-lifetime-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const inherited of [false, true]) {
    const dir = join(root, inherited ? 'inherited' : 'control'),
      source = join(dir, 'library'),
      quarantine = join(dir, 'quarantine')
    await mkdir(source, { recursive: true, mode: 0o700 })
    await mkdir(quarantine, { mode: 0o700 })
    const file = join(source, 'episode.bin'),
      marker = join(dir, 'at-rename'),
      release = join(dir, 'release'),
      helper = join(dir, 'helper')
    const operationId = 'b'.repeat(32),
      itemId = 'c'.repeat(32)
    await mkdir(join(quarantine, 'items', operationId, itemId), { recursive: true, mode: 0o700 })
    // Journal ownership initialization refuses pre-existing unowned data, so the
    // parent creates its item directory only AFTER the journal is initialized.
    await rm(join(quarantine, 'items'), { recursive: true })
    await writeFile(file, 'generated retained episode')
    const src = await lstat(source, { bigint: true }),
      dst = await lstat(quarantine, { bigint: true })
    const identity = lifecycleIdentity(await lstat(file, { bigint: true }))
    const shim = join(dir, 'stall.c')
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
      {
        timeout: 30000,
        env: { PATH: process.env.PATH, TMPDIR: dir },
      },
    )
    const script = join(dir, 'parent.mts'),
      plan = {
        sourceRoot: { path: source, device: String(src.dev), inode: String(src.ino) },
        destinationRoot: { path: quarantine, device: String(dst.dev), inode: String(dst.ino) },
        sourceRelative: 'episode.bin',
        destinationRelative: `items/${operationId}/${itemId}/main`,
        identity,
      }
    await writeFile(
      script,
      `
import {mkdir} from 'node:fs/promises'
import {MediaLifecycleJournal,EMPTY_LIFECYCLE_JOURNAL} from ${JSON.stringify(pathToFileURL(resolve('src/server/media-lifecycle-journal.ts')).href)}
import {moveReviewedFile} from ${JSON.stringify(pathToFileURL(resolve('src/server/media-filesystem.ts')).href)}
const check=()=>{},plan=${JSON.stringify(plan)}
const journal=await MediaLifecycleJournal.open({root:${JSON.stringify(quarantine)},sourceRoot:${JSON.stringify(source)},instance:'${'a'.repeat(32)}',library:'fixture',protectedRoots:[${JSON.stringify(source)}],witness:EMPTY_LIFECYCLE_JOURNAL},check)
await journal.intent({operationId:'${operationId}',itemId:'${itemId}',epoch:1,action:'quarantine',entries:[{slot:'main',fileId:'native-file',sourceRelative:'episode.bin',identity:plan.identity}]},journal.head(),check)
await mkdir(${JSON.stringify(join(quarantine, 'items', operationId, itemId))},{recursive:true,mode:0o700})
const lifetime=await journal.effectLease(check)
await moveReviewedFile(plan,{helper:${JSON.stringify(helper)},signal:new AbortController().signal,check,...(${inherited}?{lifetime}:{})})
await journal.close()
`,
    )
    const parent = spawn(process.execPath, ['--experimental-strip-types', script], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { PATH: process.env.PATH, TMPDIR: dir, NODE_OPTIONS: '--max-old-space-size=2048' },
    })
    let errors = ''
    parent.stderr.on('data', (b: Buffer) => {
      errors += b.toString().slice(0, 4096)
    })
    const closed = new Promise<[number | null, NodeJS.Signals | null]>((done, reject) => {
      parent.on('error', reject)
      parent.once('close', (code, signal) => done([code, signal]))
    })
    let pid = 0
    try {
      await until(async () => {
        if (parent.exitCode !== null) assert.fail(errors)
        return !!(await lstat(marker).catch(() => null))
      })
      pid = Number(await readFile(marker, 'utf8'))
      assert.ok(Number.isInteger(pid) && pid > 1 && (await alive(pid)))
      parent.kill('SIGKILL')
      assert.deepEqual(await closed, [null, 'SIGKILL'])
      if (inherited)
        assert.throws(
          () => new CacheLease(join(quarantine, '.lock')),
          (e: unknown) => e instanceof HttpError && e.status === 503,
        )
      else {
        const lost = new CacheLease(join(quarantine, '.lock'))
        lost.close()
      }
      // The helper remains live at the real rename call after its parent died.
      assert.equal(await alive(pid), true)
      assert.equal(await readFile(file, 'utf8'), 'generated retained episode')
      await writeFile(release, 'release only this owned helper')
      await until(async () => !(await alive(pid)))
      const journal = await MediaLifecycleJournal.open(
        {
          root: quarantine,
          sourceRoot: source,
          instance: 'a'.repeat(32),
          library: 'fixture',
          protectedRoots: [source],
          witness: EMPTY_LIFECYCLE_JOURNAL,
        },
        () => {},
      )
      try {
        assert.equal(journal.head().sequence, 1, 'only the durable intent survived')
        assert.equal(journal.knownItems().length, 1)
        assert.deepEqual(await journal.observe(operationId, itemId, () => {}), [
          { slot: 'main', source: 'missing', staged: 'matches' },
        ])
        await assert.rejects(
          journal.outcome(
            { operationId, itemId, epoch: 1, state: 'staged' },
            journal.head(),
            () => {},
          ),
          (e: unknown) => e instanceof HttpError && e.status === 409,
        )
        assert.equal(
          await readFile(join(quarantine, plan.destinationRelative), 'utf8'),
          'generated retained episode',
        )
      } finally {
        await journal.close()
      }
    } finally {
      await writeFile(release, 'stop owned stall').catch(() => {})
      if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL')
      await closed
      if (pid && (await alive(pid))) {
        const command = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')
        if (command.includes(helper)) process.kill(pid, 'SIGKILL')
        await until(async () => !(await alive(pid)))
      }
    }
  }
})
