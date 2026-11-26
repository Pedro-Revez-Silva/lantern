/**
 * Production-handler preview authority fixture. The downloader and torrent are
 * real loopback models; source bytes and FFprobe replies are synthetic. This
 * tests metadata authority/expiry across actual SQLite waits, not media truth.
 * No FFmpeg or native decoder runs, and no real service or media is used.
 */
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { requestTitle } from '../../src/server/domain.ts'
import { updateAcquisitionPolicy } from '../../src/server/acquisition-policy.ts'
import { dispatchRelease, refreshJob, searchReleases } from '../../src/server/acquisition.ts'
import { buildTorrent } from './bittorrent-v2.ts'
import { upgradeFixture, sha256 } from './acquisition-upgrades.ts'

export const PREVIEW_BASE = 'manage/combined-downloads'
export const PREVIEW_RANGES = [
  { episodeId: 'preview-e1', start: 0, end: 2 },
  { episodeId: 'preview-e2', start: 2, end: 4 },
]
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const CHILD = fileURLToPath(new URL('./combined-download-preview-writer.mts', import.meta.url))

export async function previewFixture(t: TestContext) {
  const children = new Map<ChildProcess, Promise<void>>()
  t.after(async () => {
    for (const [child, done] of children) {
      if (child.exitCode === null) child.kill('SIGKILL')
      await done.catch(() => {})
    }
  })
  const f = await upgradeFixture(t)
  const { store, root, state } = f
  const tools = join(root, 'preview-tools')
  const log = join(tools, 'probe-calls.jsonl')
  await mkdir(tools)
  const info = {
    format: { duration: '4', start_time: '0', format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
    streams: [
      {
        index: 0,
        codec_type: 'video',
        codec_name: 'h264',
        width: 320,
        height: 180,
        r_frame_rate: '12/1',
        avg_frame_rate: '12/1',
        time_base: '1/12000',
        field_order: 'progressive',
        sample_aspect_ratio: '1:1',
      },
      {
        index: 1,
        codec_type: 'audio',
        codec_name: 'aac',
        sample_rate: '48000',
        channels: 2,
        time_base: '1/48000',
        tags: { language: 'eng' },
      },
    ],
  }
  await writeFile(
    join(tools, 'ffprobe'),
    `#!${process.execPath}
import { appendFileSync } from 'node:fs'
const args=process.argv.slice(2)
const kind=args.includes('-show_streams')?'streams':args[args.indexOf('-show_entries')+1]
appendFileSync(${JSON.stringify(log)},JSON.stringify({kind})+'\\n')
if(kind==='streams') console.log(${JSON.stringify(JSON.stringify(info))})
else if(kind==='packet=pts,duration') console.log('0,192000')
else if(kind==='packet=pts'||kind==='frame=pts')
  console.log(Array.from({length:48},(_,n)=>String(n*1000)).join('\\n'))
else process.exitCode=2
`,
    { mode: 0o700 },
  )
  const previousPath = process.env.PATH
  process.env.PATH = `${tools}:${previousPath ?? ''}`
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
  })

  store.run(
    "INSERT INTO titles(id,name,kind,year,age_rating) VALUES('preview','Preview Show','series',2026,12)",
  )
  store.run(`INSERT INTO episodes VALUES
    ('preview-e1','preview',1,1,'One'),('preview-e2','preview',1,2,'Two'),
    ('preview-e3','preview',1,3,'Three'),('preview-e4','preview',1,4,'Four'),
    ('preview-e5','preview',1,5,'Five')`)
  updateAcquisitionPolicy(store, store.one("SELECT * FROM titles WHERE id='preview'")!, {
    audioMode: 'auto',
    originalLanguage: 'en',
    minHeight: 0,
    maxHeight: null,
    note: '',
  })
  requestTitle(store, f.owner(), 'preview', [1])
  const pack = 'Preview.Show.S01'
  const name = `${pack}/Preview.Show.S01E01-E04.mov`
  const other = `${pack}/Preview.Show.S01E05.mp4`
  const bytes = Buffer.alloc(10003, 0x63)
  const otherBytes = Buffer.alloc(4099, 0x6f)
  const built = buildTorrent(
    'v1',
    [
      { path: name, content: bytes },
      { path: other, content: otherBytes },
    ],
    { name: pack },
  )
  state.known.push(built)
  state.artifacts.set(String(state.releases.length), built.bytes)
  state.releases.push({ title: 'Preview Show 2026 S01E01-E05 English WEB' })
  const releases = await searchReleases(store, f.owner(), 'preview')
  assert.equal(releases.results.length, 1)
  assert.deepEqual(releases.results[0].rejected, [])
  const job = await dispatchRelease(
    store,
    f.owner(),
    'preview',
    releases.results[0].id,
    'Explicitly reviewed synthetic fixture for metadata authority.',
    [1],
  )
  assert.equal(state.adds.length, 1)
  const path = join(f.downloads, name)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, bytes)
  await writeFile(join(f.downloads, other), otherBytes)
  const torrent = state.torrents[0]
  Object.assign(torrent, { progress: 1, amount_left: 0, state: 'uploading' })
  torrent.fileList = torrent.fileList.map((file) => ({ ...file, progress: 1 }))
  assert.equal((await refreshJob(store, f.owner(), job.id)).state, 'validating')
  const index = torrent.fileList.find((file) => file.name === name)!.index
  const inspect = () => f.call(`${PREVIEW_BASE}/jobs/${job.id}/candidates/${index}`)
  const propose = (candidateId: string) =>
    f.call(`${PREVIEW_BASE}/reviews`, 'POST', {
      candidateId,
      ranges: PREVIEW_RANGES,
      evidence: 'Synthetic probe replies for authority testing, not verified media.',
    })
  const sourceHash = await sha256(path)
  const previewCount = () =>
    store.one("SELECT COUNT(*) n FROM combined_download_staging WHERE kind='preview'")!.n as number
  const candidateCount = () =>
    store.one("SELECT COUNT(*) n FROM combined_download_staging WHERE kind='candidate'")!
      .n as number

  /** Place a real external writer immediately before the metadata transaction. */
  const duringWrite = async (
    operation: () => ReturnType<typeof f.call>,
    statements: string[],
    beforeLock?: () => void,
  ) => {
    const transaction = store.transaction.bind(store)
    const ready = join(root, 'writer-ready-' + Date.now())
    const outcome = ready + '-outcome'
    let started = 0,
      entered = 0
    let child: ChildProcess | undefined
    let done: Promise<void> | undefined
    store.transaction = <T>(fn: () => T): T => {
      // This hook aligns the real writer with the final staging write. It does
      // not replace authorization, the transaction or any query under test.
      if (!child && /prune\(store,/.test(String(fn))) {
        beforeLock?.()
        child = spawn(
          process.execPath,
          [
            '--experimental-strip-types',
            CHILD,
            f.database,
            ready,
            outcome,
            '1200',
            JSON.stringify(statements),
          ],
          { stdio: ['ignore', 'ignore', 'pipe'] },
        )
        let stderr = ''
        child.stderr!.on('data', (part) => (stderr += part))
        done = new Promise<void>((accept, reject) => {
          child!.once('error', reject)
          child!.once('close', (code) =>
            code === 0 ? accept() : reject(new Error(`Writer ${code}: ${stderr}`)),
          )
        })
        void done.catch(() => {})
        children.set(child, done)
        const deadline = Date.now() + 10000
        while (!existsSync(ready) && Date.now() < deadline) sleep(10)
        assert.ok(existsSync(ready), 'the external writer acquired its real SQLite lock')
        started = Date.now()
        return transaction(() => {
          entered = Date.now()
          return fn()
        })
      }
      return transaction(fn)
    }
    try {
      const result = await operation()
      assert.ok(child, 'the operation reached the final metadata write')
      await done
      const receipt = JSON.parse(await readFile(outcome, 'utf8'))
      assert.ok(
        entered - started >= 900,
        `final metadata transaction waited ${entered - started} ms`,
      )
      assert.ok(entered >= receipt.committingAt, 'the write callback entered after COMMIT began')
      return result
    } finally {
      store.transaction = transaction
      if (done) await done.catch(() => {})
    }
  }
  const unchanged = async () => {
    assert.equal(await sha256(path), sourceHash)
    assert.equal(store.one('SELECT COUNT(*) n FROM combined_download_imports')!.n, 0)
    assert.equal(store.one('SELECT COUNT(*) n FROM files')!.n, 0)
    assert.equal(store.one('SELECT COUNT(*) n FROM download_files')!.n, 0)
    assert.equal(state.adds.length, 1)
    assert.ok(existsSync(log), 'the production probe path used the synthetic executable')
    for (const line of readFileSync(log, 'utf8').trim().split('\n'))
      assert.ok(
        ['streams', 'packet=pts', 'packet=pts,duration', 'frame=pts'].includes(
          JSON.parse(line).kind,
        ),
      )
  }
  return { ...f, job, path, inspect, propose, duringWrite, unchanged, previewCount, candidateCount }
}
