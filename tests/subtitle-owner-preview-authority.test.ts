import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, digest, id } from '../src/server/store.ts'
import { attachAccount, createAccount, profiles, selectProfile } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'

const OWNER = resolve('tests/helpers/fake-subtitle-owner.mjs')
const WRITER = resolve('tests/helpers/subtitle-owner-review-writer.mts')
const realNow = Date.now
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

async function fixture(t: TestContext) {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp/subtitle-review-authority-'))
  const mediaRoot = join(root, 'media')
  await mkdir(mediaRoot)
  const config = join(root, 'owner.json')
  const log = join(root, 'owner.log')
  await writeFile(
    config,
    JSON.stringify({ state: join(root, 'owner-state.json'), log, revision: 'a'.repeat(64) }),
  )
  const database = join(root, 'state.sqlite')
  const store = new Store(database, {
    mediaRoot,
    playbackCacheRoot: join(root, 'cache'),
    subtitleOwner: { command: OWNER, config, state: join(root, 'locks') },
  })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const account = await createAccount(store, 'review-authority', 'public-fixture-only', 'Household')
  const token = id() + id()
  const device = digest(token)
  store.run('INSERT INTO devices(token,expires_at) VALUES (?,?)', device, realNow() + 86400000)
  attachAccount(store, device, account)
  const admin = profiles(store, device)[0]
  await selectProfile(store, device, admin.id)
  store.run(
    "INSERT INTO titles(id,name,kind,age_rating,year) VALUES('film','Fixture film','movie',12,2026)",
  )
  const media = join(mediaRoot, 'Film.mkv')
  const bytes = Buffer.from('synthetic source bytes, no decoding')
  await writeFile(media, bytes)
  store.run(
    "INSERT INTO files(id,title_id,path,mime,duration) VALUES('film-a','film',?,'video/x-matroska',60)",
    media,
  )
  const requestId = createHash('sha256').update(id()).digest('hex').slice(0, 32)
  const call = (path: string, body?: unknown) =>
    handleRequest(
      store,
      new Request(`http://lantern.local/api/manage/subtitle-owner${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Cookie: `lantern_device=${token}`,
          Origin: 'http://lantern.local',
          'Content-Type': 'application/json',
          'X-Lantern-Request': '1',
          'X-Lantern-Profile': admin.id,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
  const status = await call('')
  assert.equal(status.status, 200)
  const initial = await status.json()
  const enabled = await call('/policy', { state: 'on', expectedRevision: initial.policy.revision })
  assert.equal(enabled.status, 200, await enabled.text())
  const preview = () =>
    call('/reviews', {
      requestId,
      titleId: 'film',
      episodeId: null,
      fileId: 'film-a',
      captionId: null,
      action: 'generate',
      language: 'pt-PT',
      reason: 'missing',
      methods: ['existing', 'providers'],
      paid: { allowed: false, ceilingMicrousd: '0' },
    })
  return { root, media, bytes, database, store, admin, log, requestId, preview }
}

type Case = {
  name: string
  change: (fx: Awaited<ReturnType<typeof fixture>>) => string[]
  expire?: boolean
  expected: number
}
const cases: Case[] = [
  {
    name: 'demotion',
    change: (fx) => [`UPDATE profiles SET is_manager=0 WHERE id='${fx.admin.id}'`],
    expected: 409,
  },
  {
    name: 'source rebinding',
    change: () => ["UPDATE files SET path=path||'.replaced' WHERE id='film-a'"],
    expected: 409,
  },
  {
    name: 'policy turned off',
    change: () => ["UPDATE subtitle_owner_policy SET state='off',revision=revision+1"],
    expected: 409,
  },
  { name: 'claim retired', change: () => ['DELETE FROM media_claims'], expected: 409 },
  {
    name: 'review expired',
    change: () => [`UPDATE media_claims SET lease_until=${realNow() + 1200000}`],
    expire: true,
    expected: 409,
  },
  { name: 'unchanged control', change: () => [], expected: 201 },
]

for (const scenario of cases)
  test(`subtitle preview final write rechecks ${scenario.name}`, async (t) => {
    const fx = await fixture(t)
    const transaction = fx.store.transaction.bind(fx.store)
    const ready = join(fx.root, 'writer-ready')
    const outcome = join(fx.root, 'writer-outcome')
    let child: ChildProcess | undefined
    let done: Promise<void> | undefined
    let waitingAt = 0
    let enteredAt = 0
    fx.store.transaction = <T>(fn: () => T): T => {
      // Align only the final review-row write. Authorization, queries, the real
      // SQLite transaction and lock acquisition all retain their production code.
      if (!child && String(fn).includes("SET state='reviewed'")) {
        child = spawn(
          process.execPath,
          [
            '--experimental-strip-types',
            WRITER,
            fx.database,
            ready,
            outcome,
            JSON.stringify(scenario.change(fx)),
          ],
          { stdio: ['ignore', 'ignore', 'pipe'] },
        )
        let stderr = ''
        child.stderr!.on('data', (part) => {
          stderr += part
        })
        done = new Promise<void>((accept, reject) => {
          child!.once('error', reject)
          child!.once('close', (code) =>
            code === 0 ? accept() : reject(new Error(`Writer ${code}: ${stderr}`)),
          )
        })
        void done.catch(() => {})
        const deadline = realNow() + 5000
        while (!existsSync(ready) && realNow() < deadline) sleep(10)
        assert.ok(existsSync(ready), 'separate process acquired the real database write lock')
        if (scenario.expire) Date.now = () => realNow() + 11 * 60000
        waitingAt = realNow()
        return transaction(() => {
          enteredAt = realNow()
          return fn()
        })
      }
      return transaction(fn)
    }
    try {
      const response = await fx.preview()
      const text = await response.text()
      assert.ok(child, 'preview reached its final metadata write')
      await done
      const timing = JSON.parse(readFileSync(outcome, 'utf8'))
      assert.ok(enteredAt - waitingAt >= 250, 'final write really waited on the competing writer')
      assert.ok(
        enteredAt >= timing.committingAt,
        'callback entered after the competing commit began',
      )
      assert.equal(response.status, scenario.expected, text)
      const row = fx.store.one(
        'SELECT state,digest FROM subtitle_owner_requests WHERE id=?',
        fx.requestId,
      )!
      assert.equal(row.state, scenario.expected === 201 ? 'reviewed' : 'refused')
      if (scenario.expected !== 201)
        assert.equal(row.digest, null, 'stale facts never become a review digest')
      assert.equal(
        fx.store.one('SELECT COUNT(*) n FROM media_claims')!.n,
        0,
        'closed fake preview leaves no claim',
      )
      assert.deepEqual(await readFile(fx.media), fx.bytes)
      const calls = (await readFile(fx.log, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      assert.equal(calls.filter((c) => c.op === 'preview' && c.request).length, 1)
      assert.equal(calls.filter((c) => c.op === 'run').length, 0, 'no subtitle generation ran')
    } finally {
      Date.now = realNow
      fx.store.transaction = transaction
      if (done) await done.catch(() => {})
    }
  })
