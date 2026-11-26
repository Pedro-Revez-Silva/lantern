/** Real parent death and orphaned native move; no policy/API/restore claim. */
import { before, after, test } from 'node:test'
import assert from 'node:assert/strict'
import { fork, type ChildProcess } from 'node:child_process'
import { readlinkSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { buildMediaFilesystem } from '../scripts/build-media-fs.mts'
import { RecordingArchiveLock } from '../src/server/recording-archive-lock.ts'
import { mediaClaimConflict } from '../src/server/media-claims.ts'
import { archiveAssetScope } from '../src/server/archive-claims.ts'
import { readOrphanJournal } from '../src/server/recording-orphan-journal.ts'
import { purgePaths } from '../src/server/recording-purge-fs.ts'
import { observeReturnItem } from '../src/server/recording-purge-return-fs.ts'
import { orphanFixture } from './helpers/recording-orphans.ts'

let directory: string | undefined, helper: string
before(async () => {
  if (process.env.LANTERN_TEST_MEDIA_FS_HELPER) {
    helper = process.env.LANTERN_TEST_MEDIA_FS_HELPER
    return
  }
  const root = process.env.TMPDIR ?? resolve('.data/test-tmp')
  await mkdir(root, { recursive: true })
  directory = await mkdtemp(join(root, 'orphan-crash-tools-'))
  helper = await buildMediaFilesystem(directory)
})
after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true })
})
const childPath = resolve(import.meta.dirname, 'helpers/recording-orphan-effects-child.mts')
const alive = async (pid: number) => {
  try {
    return !(await readFile(`/proc/${pid}/stat`, 'utf8')).split(') ')[1]?.startsWith('Z')
  } catch {
    return false
  }
}
async function until<T>(read: () => Promise<T | null | false>, message: string): Promise<T> {
  const end = Date.now() + 20000
  while (Date.now() < end) {
    const value = await read()
    if (value) return value
    await delay(5)
  }
  throw Error(message)
}
function child(
  f: Awaited<ReturnType<typeof orphanFixture>>,
  hash: string,
  point: string,
  binary = helper,
) {
  const process = fork(childPath, [f.database, f.recordingsRoot, binary, hash, point], {
    execArgv: ['--experimental-strip-types', '--no-warnings'],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { PATH: globalThis.process.env.PATH, NODE_OPTIONS: '--max-old-space-size=96' },
  })
  let data: any,
    errors = ''
  process.stderr!.on('data', (b: Buffer) => {
    errors += b.toString().slice(0, 4096)
  })
  process.on('message', (message) => {
    data = message
  })
  const closed = new Promise<[number | null, NodeJS.Signals | null]>((r) =>
    process.once('close', (code, signal) => r([code, signal])),
  )
  return { process, closed, message: () => data, errors: () => errors }
}
async function stop(process: ChildProcess) {
  if (process.exitCode === null && process.signalCode === null) process.kill('SIGKILL')
}

test('hard kill at each fsynced boundary leaves exact evidence and protective dead ownership; nothing replays', async (t) => {
  const f = await orphanFixture(t),
    native = f.native()
  for (const point of ['begin', 'intent', 'receipt', 'outcome']) {
    const bytes = Buffer.from('generated crash boundary ' + point),
      hash = await f.storage.put(bytes)
    const c = child(f, hash, point)
    try {
      const [code, signal] = await c.closed
      assert.equal(code, null, c.errors())
      assert.equal(signal, 'SIGKILL', c.errors())
      const { plan, reference } = c.message()
      const guard = new RecordingArchiveLock(f.recordingsRoot, f.identity(), 'removal')
      try {
        const state = await readOrphanJournal(
          purgePaths(f.recordingsRoot),
          f.identity(),
          plan.operation,
        )
        const moved = point === 'receipt' || point === 'outcome'
        assert.equal(state.records, ['begin', 'intent', 'receipt', 'outcome'].indexOf(point) + 1)
        assert.equal(
          await observeReturnItem(purgePaths(f.recordingsRoot), plan.items[0]),
          moved ? 'staged' : 'returned',
        )
        const path = moved
          ? join(f.recordingsRoot, 'lifecycle', 'items', plan.operation, plan.items[0].item, 'main')
          : f.file(hash)
        assert.ok((await readFile(path)).equals(bytes))
        assert.deepEqual(state.begin.claim, reference)
        f.store.run(
          'UPDATE media_claims SET lease_until=1 WHERE id=? AND owner=?',
          reference.id,
          reference.owner,
        )
        assert.ok(
          mediaClaimConflict(f.store, 'lifecycle', [archiveAssetScope(hash)]),
          'expiry alone never retires a filesystem owner',
        )
        const journal = await readFile(
          join(f.recordingsRoot, 'lifecycle', 'journal', plan.operation + '.jsonl'),
        )
        await readOrphanJournal(purgePaths(f.recordingsRoot), f.identity(), plan.operation)
        assert.ok(
          (
            await readFile(
              join(f.recordingsRoot, 'lifecycle', 'journal', plan.operation + '.jsonl'),
            )
          ).equals(journal),
          'observation never retries an effect',
        )
      } finally {
        guard.close()
      }
    } finally {
      await stop(c.process)
      await c.closed
    }
  }
  assert.equal(f.native(), native)
})

test('a real native move inherits fd3 after coordinator death and blocks replacement owners until actual exit', async (t) => {
  const f = await orphanFixture(t),
    proxy = join(f.root, 'pause-native.mjs'),
    marker = join(f.root, 'native-pids.json')
  await writeFile(
    proxy,
    `#!${process.execPath}\nimport {spawn} from 'node:child_process'\nimport {writeFileSync} from 'node:fs'\nconst c=spawn(${JSON.stringify(helper)},process.argv.slice(2),{stdio:['pipe','pipe','ignore',3],env:{LANG:'C',LC_ALL:'C'}})\nlet text='';c.stdout.on('data',b=>{text+=b;while(text.includes('\\n')){const at=text.indexOf('\\n'),line=text.slice(0,at);text=text.slice(at+1);if(JSON.parse(line).stage==='ready')process.kill(c.pid,'SIGSTOP');process.stdout.write(line+'\\n')}})\nprocess.stdin.once('data',b=>{c.stdin.end(b);writeFileSync(${JSON.stringify(marker)},JSON.stringify({proxy:process.pid,native:c.pid}))})\nc.on('close',()=>process.stdout.end())\n`,
  )
  await chmod(proxy, 0o700)
  const c = child(f, f.hash, 'none', proxy)
  let pids: { proxy: number; native: number } | undefined
  try {
    const owned = await until<{ proxy: number; native: number }>(
      async () => JSON.parse(await readFile(marker, 'utf8').catch(() => 'null')),
      'native helper did not reach ready/go',
    )
    pids = owned
    c.process.kill('SIGKILL')
    // The proxy keeps pipes open; kill only this owned proxy, leaving the actual native process.
    process.kill(owned.proxy, 'SIGKILL')
    await c.closed
    assert.equal(readlinkSync(`/proc/${owned.native}/fd/3`), join(f.recordingsRoot, '.owner'))
    for (const mode of ['backup', 'removal'] as const)
      assert.throws(
        () => new RecordingArchiveLock(f.recordingsRoot, f.identity(), mode),
        (e: any) => e.code === 'busy',
      )
    process.kill(owned.native, 'SIGCONT')
    await until(async () => !(await alive(owned.native)), 'native helper did not close')
    const guard = new RecordingArchiveLock(f.recordingsRoot, f.identity(), 'removal')
    try {
      const { plan } = c.message()
      const state = await readOrphanJournal(
        purgePaths(f.recordingsRoot),
        f.identity(),
        plan.operation,
      )
      assert.equal(state.intents.has(f.hash), true)
      assert.equal(state.receipts.size, 0, 'no helper result was received by the dead coordinator')
      const observation = await observeReturnItem(purgePaths(f.recordingsRoot), plan.items[0])
      assert.ok(['staged', 'returned'].includes(observation))
      const path =
        observation === 'staged'
          ? join(f.recordingsRoot, 'lifecycle', 'items', plan.operation, plan.items[0].item, 'main')
          : f.file(f.hash)
      assert.ok((await readFile(path)).equals(f.data))
      assert.equal(
        (await lstat(path, { bigint: true })).ino.toString(),
        plan.items[0].identity.inode,
      )
    } finally {
      guard.close()
    }
  } finally {
    for (const pid of pids ? [pids.proxy, pids.native] : []) {
      try {
        process.kill(pid, 'SIGCONT')
        process.kill(pid, 'SIGKILL')
      } catch {}
    }
    await stop(c.process)
    await c.closed
  }
})
