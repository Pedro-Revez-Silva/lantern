/** Synthetic files only. These tests enable no application cleanup consumer. */
import { after, before, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { buildMediaFilesystem } from '../scripts/build-media-fs.mts'
import {
  moveReviewedFile,
  ReviewedMoveError,
  type ReviewedMovePlan,
} from '../src/server/media-filesystem.ts'

let root: string, helper: string
const run = promisify(execFile)
const digest = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
const check = () => {}
const unchanged = (e: unknown) => e instanceof ReviewedMoveError && e.effect === 'not-started'
const unknown = (e: unknown) => e instanceof ReviewedMoveError && e.effect === 'unconfirmed'
before(async () => {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  root = await realpath(await mkdtemp(resolve('.data/test-tmp/media-filesystem-')))
  helper = await buildMediaFilesystem(join(root, 'tools'))
})
after(async () => {
  if (root) await rm(root, { recursive: true, force: true })
})

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(root, 'fixture-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sourceRoot = join(dir, 'library'),
    destinationRoot = join(dir, 'quarantine')
  await mkdir(join(sourceRoot, 'season'), { recursive: true })
  await mkdir(join(destinationRoot, 'item'), { recursive: true, mode: 0o700 })
  const source = join(sourceRoot, 'season/episode.bin'),
    destination = join(destinationRoot, 'item/main')
  await writeFile(source, Buffer.from('generated episode bytes\0\xff', 'latin1'))
  const src = await lstat(sourceRoot, { bigint: true }),
    dst = await lstat(destinationRoot, { bigint: true })
  const identity = async () => {
    const s = await lstat(source, { bigint: true })
    return {
      device: String(s.dev),
      inode: String(s.ino),
      size: String(s.size),
      mtime: String(s.mtimeNs),
      links: Number(s.nlink),
    }
  }
  const plan: ReviewedMovePlan = {
    sourceRoot: { path: sourceRoot, device: String(src.dev), inode: String(src.ino) },
    destinationRoot: { path: destinationRoot, device: String(dst.dev), inode: String(dst.ino) },
    sourceRelative: 'season/episode.bin',
    destinationRelative: 'item/main',
    identity: await identity(),
  }
  const move = (p = plan, opts: Partial<Parameters<typeof moveReviewedFile>[1]> = {}) =>
    moveReviewedFile(p, { helper, signal: new AbortController().signal, check, ...opts })
  return { dir, source, destination, sourceRoot, destinationRoot, plan, move, identity }
}

function nativeArgs(p: ReviewedMovePlan) {
  return [
    'move-v1',
    p.sourceRoot.path,
    p.destinationRoot.path,
    p.sourceRelative,
    p.destinationRelative,
    p.sourceRoot.device,
    p.sourceRoot.inode,
    p.destinationRoot.device,
    p.destinationRoot.inode,
    p.identity.device,
    p.identity.inode,
    p.identity.size,
    p.identity.mtime,
    String(p.identity.links),
  ]
}
async function native(p: ReviewedMovePlan, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(helper, nativeArgs(p), { env, stdio: ['pipe', 'pipe', 'pipe'] })
  const closed = new Promise<[number | null, NodeJS.Signals | null]>((done, reject) => {
    child.on('error', reject)
    child.on('close', (code, signal) => done([code, signal]))
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const line = async () => {
    const next = await lines.next()
    assert.equal(next.done, false)
    return JSON.parse(next.value!)
  }
  return { child, closed, line }
}

test('real no-clobber quarantine and recovery preserve inode, bytes and exact negative mtime', async (t) => {
  const f = await fixture(t)
  await utimes(f.source, new Date('1960-01-01T00:00:00.500Z'), new Date('1960-01-01T00:00:00.500Z'))
  f.plan.identity = await f.identity()
  assert.match(f.plan.identity.mtime, /^-/)
  const hash = await digest(f.source)
  assert.deepEqual(await f.move(), { outcome: 'moved', reason: 'complete', attempted: true })
  await assert.rejects(lstat(f.source), { code: 'ENOENT' })
  const moved = await lstat(f.destination, { bigint: true })
  assert.equal(String(moved.ino), f.plan.identity.inode)
  assert.equal(String(moved.mtimeNs), f.plan.identity.mtime)
  assert.equal(await digest(f.destination), hash)
  assert.deepEqual(
    await f.move({
      ...f.plan,
      sourceRoot: f.plan.destinationRoot,
      destinationRoot: f.plan.sourceRoot,
      sourceRelative: f.plan.destinationRelative,
      destinationRelative: f.plan.sourceRelative,
    }),
    { outcome: 'moved', reason: 'complete', attempted: true },
  )
  assert.equal(await digest(f.source), hash)
})

test('occupied files, directories and dangling links are never replaced', async (t) => {
  for (const kind of ['file', 'directory', 'symlink']) {
    const f = await fixture(t),
      hash = await digest(f.source)
    if (kind === 'file') await writeFile(f.destination, 'keep occupant')
    if (kind === 'directory') await mkdir(f.destination)
    if (kind === 'symlink') await symlink('absent', f.destination)
    assert.deepEqual(await f.move(), { outcome: 'refused', reason: 'occupied', attempted: false })
    assert.equal(await digest(f.source), hash)
    if (kind === 'file') assert.equal(await readFile(f.destination, 'utf8'), 'keep occupant')
    else assert.equal((await lstat(f.destination)).isSymbolicLink(), kind === 'symlink')
  }
})

test('unchanged write-only media is held by identity and can move without reading bytes', async (t) => {
  const f = await fixture(t),
    hash = await digest(f.source)
  await chmod(f.source, 0o200)
  f.plan.identity = await f.identity()
  assert.deepEqual(await f.move(), { outcome: 'moved', reason: 'complete', attempted: true })
  await chmod(f.destination, 0o600)
  assert.equal(await digest(f.destination), hash)
})

test('real distinct bind mounts refuse before readiness while a common mount works', async (t) => {
  try {
    await run('unshare', ['-rm', '--', 'true'], { timeout: 5000 })
  } catch {
    t.skip('Private user/mount namespaces are unavailable.')
    return
  }
  const f = await fixture(t),
    script = join(f.dir, 'mount-check.mts')
  const wrapper = pathToFileURL(resolve('src/server/media-filesystem.ts')).href
  await writeFile(
    script,
    `
import assert from 'node:assert/strict'
import {mkdir,lstat,readFile,writeFile} from 'node:fs/promises'
import {execFileSync} from 'node:child_process'
import {moveReviewedFile} from ${JSON.stringify(wrapper)}
const [base,helper]=process.argv.slice(2),source=base+'/library',destination=base+'/quarantine'
await mkdir(base+'/mounted-source');await mkdir(base+'/mounted-destination')
execFileSync('mount',['--bind',source,base+'/mounted-source'])
execFileSync('mount',['--bind',destination,base+'/mounted-destination'])
const root=async(path)=>{const s=await lstat(path,{bigint:true});return{path,device:String(s.dev),inode:String(s.ino)}}
async function move(a,b,name){const s=await lstat(a+'/season/'+name,{bigint:true});return moveReviewedFile({sourceRoot:await root(a),destinationRoot:await root(b),sourceRelative:'season/'+name,destinationRelative:'item/'+name,identity:{device:String(s.dev),inode:String(s.ino),size:String(s.size),mtime:String(s.mtimeNs),links:Number(s.nlink)}},{helper,signal:new AbortController().signal,check:()=>{}})}
const before=await readFile(source+'/season/episode.bin')
const bound=await move(base+'/mounted-source',base+'/mounted-destination','episode.bin')
assert.deepEqual(bound,{outcome:'refused',reason:'cross-device-or-mount',attempted:false})
assert.deepEqual(await readFile(source+'/season/episode.bin'),before)
await writeFile(source+'/season/common.bin',before)
assert.equal((await move(source,destination,'common.bin')).outcome,'moved')
await writeFile(source+'/season/nested.bin',before)
await mkdir(base+'/other')
execFileSync('mount',['--bind',base+'/other',destination+'/item'])
const nested=await move(source,destination,'nested.bin')
assert.deepEqual(nested,{outcome:'refused',reason:'cross-device-or-mount',attempted:false})
assert.deepEqual(await readFile(source+'/season/nested.bin'),before)
console.log(JSON.stringify({separateBindMounts:bound,commonMount:'moved',nestedBindMount:nested}))
`,
  )
  const result = await run(
    'unshare',
    ['-rm', '--', process.execPath, '--experimental-strip-types', script, f.dir, helper],
    {
      timeout: 15000,
      env: { PATH: process.env.PATH, TMPDIR: f.dir, NODE_OPTIONS: '--max-old-space-size=2048' },
      maxBuffer: 16384,
    },
  )
  assert.equal(JSON.parse(result.stdout).commonMount, 'moved')
})

test('two ready contenders have exactly one winner without a copy or overwrite', async (t) => {
  const f = await fixture(t),
    hash = await digest(f.source)
  const a = await native(f.plan),
    b = await native(f.plan)
  assert.equal((await a.line()).stage, 'ready')
  assert.equal((await b.line()).stage, 'ready')
  a.child.stdin.end('go\n')
  b.child.stdin.end('go\n')
  const results = await Promise.all([a.line(), b.line()])
  assert.equal(results.filter((v) => v.outcome === 'moved').length, 1)
  assert.equal(results.filter((v) => v.outcome !== 'moved').length, 1)
  assert.deepEqual(await a.closed, [0, null])
  assert.deepEqual(await b.closed, [0, null])
  assert.equal(await digest(f.destination), hash)
})

test('an occupant appearing after readiness is refused atomically with both files intact', async (t) => {
  const f = await fixture(t),
    hash = await digest(f.source),
    a = await native(f.plan)
  assert.equal((await a.line()).stage, 'ready')
  await writeFile(f.destination, 'created while waiting')
  a.child.stdin.end('go\n')
  const result = await a.line()
  assert.equal(result.outcome, 'uncertain')
  assert.equal(result.reason, 'occupied')
  assert.equal(result.attempted, true)
  assert.deepEqual(await a.closed, [0, null])
  assert.equal(await digest(f.source), hash)
  assert.equal(await readFile(f.destination, 'utf8'), 'created while waiting')
})

test('source, parent and root replacements during review refuse before attempting', async (t) => {
  for (const change of ['source', 'parent', 'root']) {
    const f = await fixture(t),
      a = await native(f.plan)
    assert.equal((await a.line()).stage, 'ready')
    const target =
      change === 'source'
        ? f.source
        : change === 'parent'
          ? join(f.sourceRoot, 'season')
          : f.sourceRoot
    await rename(target, `${target}-old`)
    if (change === 'source') await writeFile(f.source, 'replacement is never moved')
    else await mkdir(target)
    a.child.stdin.end('go\n')
    assert.deepEqual(await a.line(), {
      contract: 'lantern.media-move',
      version: 1,
      stage: 'done',
      outcome: 'refused',
      reason: 'source-changed',
      attempted: false,
    })
    assert.deepEqual(await a.closed, [0, null])
    await assert.rejects(lstat(f.destination), { code: 'ENOENT' })
    if (change === 'source')
      assert.equal(await readFile(f.source, 'utf8'), 'replacement is never moved')
  }
})

test('no symlink component, escape coordinate or unreviewed identity is followed', async (t) => {
  const f = await fixture(t),
    hash = await digest(f.source)
  await symlink(join(f.sourceRoot, 'season'), join(f.sourceRoot, 'alias'))
  assert.equal(
    (await f.move({ ...f.plan, sourceRelative: 'alias/episode.bin' })).outcome,
    'refused',
  )
  await symlink(f.sourceRoot, join(f.dir, 'root-alias'))
  assert.equal(
    (
      await f.move({
        ...f.plan,
        sourceRoot: { ...f.plan.sourceRoot, path: join(f.dir, 'root-alias') },
      })
    ).outcome,
    'refused',
  )
  assert.equal(
    (await f.move({ ...f.plan, identity: { ...f.plan.identity, size: '999' } })).reason,
    'source-changed',
  )
  for (const path of [
    '../episode.bin',
    '/episode.bin',
    'season//episode.bin',
    'season/./episode.bin',
    'x\0y',
  ])
    await assert.rejects(f.move({ ...f.plan, sourceRelative: path }), unchanged)
  assert.equal(await digest(f.source), hash)
  await assert.rejects(lstat(f.destination), { code: 'ENOENT' })
})

test('fresh authority or ownership loss at ready prevents the effect', async (t) => {
  const f = await fixture(t),
    hash = await digest(f.source)
  let checks = 0
  await assert.rejects(
    f.move(f.plan, {
      check: () => {
        if (++checks === 3) throw new Error('lost')
      },
    }),
    unchanged,
  )
  assert.ok(checks >= 3)
  assert.equal(await digest(f.source), hash)
  await assert.rejects(lstat(f.destination), { code: 'ENOENT' })
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(f.move(f.plan, { signal: aborted.signal }), unchanged)
  await assert.rejects(f.move(f.plan, { check: async () => {} }), unchanged)
  await assert.rejects(
    f.move(f.plan, {
      check: async () => {
        throw new Error('delayed refusal')
      },
    }),
    unchanged,
  )
})

test('abandoning before go has no effect; killing after the syscall leaves evidence, never retries', async (t) => {
  const f = await fixture(t),
    a = await native(f.plan)
  assert.equal((await a.line()).stage, 'ready')
  a.child.stdin.end()
  assert.equal((await a.line()).attempted, false)
  assert.deepEqual(await a.closed, [0, null])
  assert.equal((await lstat(f.source)).isFile(), true)
  // A separate helper models a lost reply after a successful move. It intentionally
  // has the same wire protocol, not the production implementation's source code.
  const lost = join(f.dir, 'lost-helper.cjs')
  // Node argv: executable, script, then move-v1/source-root/destination-root/rel/rel.
  await writeFile(
    lost,
    `#!${process.execPath}\nconst fs=require('node:fs');\nconsole.log('${JSON.stringify({ contract: 'lantern.media-move', version: 1, stage: 'ready' })}');\nprocess.stdin.once('data',()=>{fs.renameSync(process.argv[3]+'/'+process.argv[5],process.argv[4]+'/'+process.argv[6]);process.kill(process.pid,'SIGKILL')});\n`,
  )
  await chmod(lost, 0o700)
  await assert.rejects(f.move(f.plan, { helper: lost }), unknown)
  assert.equal((await lstat(f.destination)).isFile(), true)
  await assert.rejects(lstat(f.source), { code: 'ENOENT' })
})

test('malformed, duplicate, oversized and unknown protocol answers are bounded refusals', async (t) => {
  const f = await fixture(t)
  const ready = JSON.stringify({ contract: 'lantern.media-move', version: 1, stage: 'ready' })
  for (const reply of [
    '{broken}',
    'x'.repeat(5000),
    JSON.stringify({ contract: 'lantern.media-move', version: 2, stage: 'ready' }),
    `${ready}\n${ready}`,
  ]) {
    const bad = join(f.dir, 'bad-helper')
    await writeFile(
      bad,
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(`${reply}\n`)});setInterval(()=>{},1000)\n`,
    )
    await chmod(bad, 0o700)
    await assert.rejects(
      f.move(f.plan, { helper: bad }),
      (e: unknown) => e instanceof ReviewedMoveError,
    )
  }
  assert.equal((await lstat(f.source)).isFile(), true)
})

test('cancellation waits for inherited output to close before caller ownership may be released', async (t) => {
  const f = await fixture(t),
    hold = join(f.dir, 'held-output.cjs')
  await writeFile(
    hold,
    `#!${process.execPath}
const {spawn}=require('node:child_process');
spawn(process.execPath,['-e','setTimeout(()=>{},300)'],{stdio:['ignore',1,'ignore']});
console.log(${JSON.stringify(JSON.stringify({ contract: 'lantern.media-move', version: 1, stage: 'ready' }))});
setInterval(()=>{},1000);
`,
  )
  await chmod(hold, 0o700)
  const cancel = new AbortController()
  let checks = 0,
    atReady = 0
  const moving = f.move(f.plan, {
    helper: hold,
    signal: cancel.signal,
    check: () => {
      if (++checks === 3) {
        atReady = performance.now()
        cancel.abort()
      }
    },
  })
  await assert.rejects(moving, unchanged)
  assert.ok(atReady > 0)
  assert.ok(
    performance.now() - atReady >= 200,
    'must not settle on helper exit before inherited stdout closes',
  )
  assert.equal((await lstat(f.source)).isFile(), true)
  await assert.rejects(lstat(f.destination), { code: 'ENOENT' })
})

test('post-check replacement, sync failure, cross-device errno and a killed syscall reply remain uncertain', async (t) => {
  const tools = await mkdtemp(join(root, 'fault-tools-'))
  t.after(() => rm(tools, { recursive: true, force: true }))
  const shim = join(tools, 'fault.so'),
    source = join(tools, 'fault.c')
  await writeFile(
    source,
    `#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
int renameat2(int a,const char *x,int b,const char *y,unsigned int f) {
  const char *mode=getenv("MOVE_TEST_FAULT");
  if(mode && !strcmp(mode,"cross")){errno=EXDEV;return -1;}
  if(mode && !strcmp(mode,"replace")){
    if(renameat(a,x,a,"saved-original"))_exit(91);
    int fd=openat(a,x,O_WRONLY|O_CREAT|O_EXCL,0600);
    if(fd<0 || write(fd,"replacement",11)!=11 || close(fd))_exit(92);
  }
  int (*next)(int,const char*,int,const char*,unsigned int)=dlsym(RTLD_NEXT,"renameat2");
  int result=next(a,x,b,y,f);
  if(mode && !strcmp(mode,"kill") && !result)kill(getpid(),SIGKILL);
  return result;
}
int fsync(int fd){
  const char *mode=getenv("MOVE_TEST_FAULT");
  if(mode && !strcmp(mode,"sync")){errno=EIO;return -1;}
  int (*next)(int)=dlsym(RTLD_NEXT,"fsync");return next(fd);
}
`,
  )
  await run('cc', ['-shared', '-fPIC', '-include', 'stdio.h', source, '-o', shim, '-ldl'], {
    timeout: 30000,
    env: { PATH: process.env.PATH, TMPDIR: tools },
  })
  for (const mode of ['replace', 'sync', 'cross', 'kill']) {
    const f = await fixture(t),
      hash = await digest(f.source)
    const a = await native(f.plan, { LD_PRELOAD: shim, MOVE_TEST_FAULT: mode })
    assert.equal((await a.line()).stage, 'ready')
    a.child.stdin.end('go\n')
    if (mode === 'kill') {
      assert.deepEqual(await a.closed, [null, 'SIGKILL'])
      assert.equal(await digest(f.destination), hash)
      await assert.rejects(lstat(f.source), { code: 'ENOENT' })
      continue
    }
    const result = await a.line()
    assert.equal(result.outcome, 'uncertain')
    assert.equal(result.attempted, true)
    assert.deepEqual(await a.closed, [0, null])
    if (mode === 'replace') {
      assert.equal(result.reason, 'source-changed')
      assert.equal(await readFile(f.destination, 'utf8'), 'replacement')
      assert.equal(await digest(join(f.sourceRoot, 'season/saved-original')), hash)
    } else if (mode === 'sync') {
      assert.equal(result.reason, 'sync-failed')
      assert.equal(await digest(f.destination), hash)
    } else {
      assert.equal(result.reason, 'cross-device-or-mount')
      assert.equal(await digest(f.source), hash)
      await assert.rejects(lstat(f.destination), { code: 'ENOENT' })
    }
  }
})
