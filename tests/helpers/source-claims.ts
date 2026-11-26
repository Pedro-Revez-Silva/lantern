/**
 * Owner-claim fixtures for the reviewed binding, registration and conversion
 * flows (docs/media-work-claims.md). Everything is local: a second SQLite
 * connection or process on the fixture database, and PATH stand-ins that wrap
 * the real FFprobe (counting or delaying it) or simulate a probe whose
 * inherited output outlives its termination. The stand-ins exercise process
 * close ordering, not codec behaviour.
 */
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { HttpError, Store } from '../../src/server/store.ts'
import {
  acquireMediaClaim,
  mediaClaimConflict,
  type MediaClaim,
  type MediaClaimResource,
} from '../../src/server/media-claims.ts'

export const conflict = (e: unknown) => e instanceof HttpError && e.status === 409
export const LOST = 'Media operation protection was lost. Nothing further may be committed.'
export const HELD =
  'This media has a conflicting operation or unresolved protection. Try again after it finishes.'

/** Device and inode of a file, as claim resources carry them. */
export async function physicalKey(path: string) {
  const info = await stat(path, { bigint: true })
  return { device: String(info.dev), inode: String(info.ino) }
}

/** A peer connection that can hold lifecycle claims the owner must respect. */
export function peerOf(t: TestContext, database: string) {
  const peer = new Store(database)
  t.after(() => peer.close())
  const held: MediaClaim[] = []
  return {
    peer,
    /** A maintenance-style lifecycle hold on these resources. */
    hold(resources: MediaClaimResource[]) {
      const claim = acquireMediaClaim(peer, 'lifecycle', resources)
      held.push(claim)
      return claim
    },
    /** Whether exclusive lifecycle work on these resources would be refused now. */
    refused: (resources: MediaClaimResource[]) => mediaClaimConflict(peer, 'lifecycle', resources),
    /** Owner claims of this kind, as rows (for counting what remains). */
    owners: () =>
      Number(
        peer.one("SELECT COUNT(*) n FROM sqlite_master WHERE name='media_claims'")!.n
          ? peer.one("SELECT COUNT(*) n FROM media_claims WHERE kind='conversion'")!.n
          : 0,
      ),
    releaseAll() {
      while (held.length) assert.equal(held.pop()!.release(), true)
    },
  }
}

const realFfprobe = () => execFileSync('sh', ['-c', 'command -v ffprobe']).toString().trim()

/** Run `work` with an FFprobe stand-in first on PATH; always restores PATH. */
export async function withPath<T>(bin: string, work: () => Promise<T>) {
  const previous = process.env.PATH
  process.env.PATH = `${bin}:${previous}`
  try {
    return await work()
  } finally {
    process.env.PATH = previous
  }
}

/** Real FFprobe behind a wrapper that records every start (optionally delayed). */
export async function countingProbe(root: string, delaySeconds = 0) {
  const bin = join(root, `counting-bin-${delaySeconds}`),
    log = join(root, `probe-starts-${delaySeconds}.log`)
  await mkdir(bin, { recursive: true })
  await writeFile(log, '')
  await writeFile(
    join(bin, 'ffprobe'),
    `#!/bin/sh\necho start >> "${log}"\n${delaySeconds ? `sleep ${delaySeconds}\n` : ''}exec "${realFfprobe()}" "$@"\n`,
  )
  await chmod(join(bin, 'ffprobe'), 0o755)
  return {
    bin,
    starts: async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).length,
  }
}

/**
 * A probe stand-in that never answers: it hands its stdout to a descendant
 * which keeps it open for `holdMs` and then records when it closed. Killing the
 * stand-in therefore does not close the owner's output pipe.
 */
export async function lingeringProbe(root: string, holdMs: number, name = 'lingering') {
  const bin = join(root, `${name}-bin`),
    started = join(root, `${name}-started`),
    closed = join(root, `${name}-closed`)
  await mkdir(bin, { recursive: true })
  await writeFile(
    join(bin, 'ffprobe'),
    `#!${process.execPath}
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const child = spawn(process.execPath, ['-e', ${JSON.stringify(
      `setTimeout(() => { require('node:fs').writeFileSync(${JSON.stringify(closed)}, String(Date.now())); process.exit(0) }, ${holdMs})`,
    )}], { stdio: ['ignore', 1, 'ignore'] })
writeFileSync(${JSON.stringify(started)}, String(child.pid))
setInterval(() => {}, 1000)
`,
  )
  await chmod(join(bin, 'ffprobe'), 0o700)
  return {
    bin,
    async started() {
      const deadline = Date.now() + 10000
      while (!existsSync(started)) {
        if (Date.now() > deadline) throw new Error('The probe stand-in did not start.')
        await new Promise((done) => setTimeout(done, 10))
      }
    },
    /** When the descendant closed the inherited output (ms), or null while open. */
    closedAt: () => (existsSync(closed) ? Number(readFileSync(closed, 'utf8')) : null),
  }
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/**
 * A separate process that, when the owner's commit transaction is about to
 * begin, takes the SQLite write lock first, optionally expires every
 * `conversion` owner claim, holds the lock for `holdMs` and commits. The owner's
 * BEGIN IMMEDIATE really waits for it (busy timeout). Returns the observed wait.
 */
export async function commitRacer(
  t: TestContext,
  store: Store,
  database: string,
  root: string,
  options: { expire: boolean; holdMs?: number },
) {
  const dir = join(root, `racer-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  await mkdir(dir)
  const script = join(dir, 'racer.mts')
  await writeFile(
    script,
    `import { DatabaseSync } from 'node:sqlite'
import { existsSync, writeFileSync } from 'node:fs'
const [database, dir, expire, hold] = process.argv.slice(2)
const db = new DatabaseSync(database)
db.exec('PRAGMA busy_timeout = 5000')
const wait = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
writeFileSync(dir + '/ready', '1')
const deadline = Date.now() + 30000
while (!existsSync(dir + '/go')) {
  if (Date.now() > deadline) process.exit(2)
  wait(5)
}
db.exec('BEGIN IMMEDIATE')
const changed = expire === '1'
  ? Number(db.prepare("UPDATE media_claims SET lease_until=0 WHERE kind='conversion'").run().changes)
  : 0
writeFileSync(dir + '/locked', String(changed))
wait(Number(hold))
db.exec('COMMIT')
db.close()
`,
  )
  const child = spawn(
    process.execPath,
    [
      '--experimental-strip-types',
      '--max-old-space-size=2048',
      script,
      database,
      dir,
      options.expire ? '1' : '0',
      String(options.holdMs ?? 400),
    ],
    { stdio: 'ignore' },
  )
  const exited = once(child, 'close')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await exited
    }
  })
  const deadline = Date.now() + 15000
  while (!existsSync(join(dir, 'ready'))) {
    if (Date.now() > deadline) throw new Error('The racing writer did not start.')
    await new Promise((done) => setTimeout(done, 10))
  }
  const original = store.transaction.bind(store)
  const result = { armed: true, expired: -1, waitedMs: -1 }
  store.transaction = <T>(fn: () => T): T => {
    // The owner's commit: its claim already exists, outside any transaction.
    if (
      !result.armed ||
      !store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_claims'") ||
      !store.one("SELECT 1 FROM media_claims WHERE kind='conversion'")
    )
      return original(fn)
    result.armed = false
    writeFileSync(join(dir, 'go'), '1')
    const until = Date.now() + 15000
    while (!existsSync(join(dir, 'locked'))) {
      if (Date.now() > until) throw new Error('The racing writer never took the lock.')
      pause(5)
    }
    result.expired = Number(readFileSync(join(dir, 'locked'), 'utf8'))
    const began = Date.now()
    try {
      return original(() => {
        result.waitedMs = Date.now() - began
        return fn()
      })
    } finally {
      store.transaction = original
    }
  }
  return {
    result,
    async done() {
      store.transaction = original
      const [code] = await exited
      assert.equal(code, 0, 'the racing writer committed')
    },
  }
}

/**
 * Real FFprobe for stream metadata, but a packet listing whose first line has
 * no timestamp ("N/A"), after which the stand-in keeps running and hands its
 * output to a descendant for `holdMs`. Exercises a refusal raised while
 * parsing probe output, and closure after it.
 */
export async function refusingProbe(root: string, holdMs: number) {
  const bin = join(root, 'refusing-bin'),
    closed = join(root, 'refusing-closed')
  await mkdir(bin, { recursive: true })
  await writeFile(
    join(bin, 'ffprobe'),
    `#!${process.execPath}
import { spawn, spawnSync } from 'node:child_process'
const args = process.argv.slice(2)
if (!args.includes('packet=pts')) {
  const result = spawnSync(${JSON.stringify(realFfprobe())}, args, { stdio: 'inherit' })
  process.exit(result.status ?? 1)
}
spawn(process.execPath, ['-e', ${JSON.stringify(
      `setTimeout(() => { require('node:fs').writeFileSync(${JSON.stringify(closed)}, String(Date.now())); process.exit(0) }, ${holdMs})`,
    )}], { stdio: ['ignore', 1, 'ignore'] })
process.stdout.write('N/A\\n')
setInterval(() => {}, 1000)
`,
  )
  await chmod(join(bin, 'ffprobe'), 0o700)
  return {
    bin,
    closedAt: () => (existsSync(closed) ? Number(readFileSync(closed, 'utf8')) : null),
  }
}
