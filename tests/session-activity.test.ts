import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { fork } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { Store, digest, id } from '../src/server/store.ts'
import { attachGrant, touchGrant } from '../src/server/sessions.ts'
import { handleRequest } from '../src/server/http.ts'

async function fixture(t: TestContext) {
  const base = resolve(process.env.TMPDIR || '.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'session-activity-'))
  const database = join(root, 'lantern.db')
  const store = new Store(database, { demo: false })
  const account = id(),
    profile = id(),
    raw = id() + id(),
    device = digest(raw)
  store.run(
    'INSERT INTO accounts(id,username,name,password,is_admin) VALUES(?,?,?,?,1)',
    account,
    'activity-' + account,
    'Activity fixture',
    'unused-fixture-password',
  )
  store.run(
    "INSERT INTO profiles(id,account_id,name,avatar,is_manager) VALUES(?,?,?,'amber',1)",
    profile,
    account,
    'Activity fixture',
  )
  store.run(
    'INSERT INTO devices(token,active_profile_id,expires_at) VALUES(?,?,?)',
    device,
    profile,
    Date.now() + 86400000,
  )
  attachGrant(store, device, account)
  const writers: (() => Promise<void>)[] = []
  t.after(async () => {
    try {
      for (const close of writers) await close()
    } finally {
      store.close()
      await rm(root, { recursive: true, force: true })
    }
  })
  const grant = () => store.one('SELECT * FROM account_sessions WHERE device_token=?', device)!
  const history = () =>
    handleRequest(
      store,
      new Request('http://lantern.local/api/history', {
        headers: { Cookie: `lantern_device=${raw}`, 'X-Lantern-Profile': profile },
      }),
    )
  const writer = async () => {
    const child = fork(
      fileURLToPath(new URL('./helpers/session-activity-writer.mts', import.meta.url)),
      [database, device, account],
      { execArgv: ['--experimental-strip-types'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
    )
    let stderr = ''
    child.stderr!.on('data', (part) => (stderr += part))
    const exited = new Promise<void>((accept, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) =>
        code === 0 ? accept() : reject(new Error(`Writer exit ${code}/${signal}: ${stderr}`)),
      )
    })
    // Register cleanup before waiting for the child to acquire its real lock.
    let closing: Promise<void> | undefined
    const release = (revoke = false) => {
      if (!closing) {
        if (child.connected) child.send(revoke ? 'revoke' : 'release')
        closing = exited
      }
      return closing
    }
    writers.push(release)
    await Promise.race([
      new Promise<void>((accept) => child.once('message', () => accept())),
      exited.then(() => {
        throw new Error('Writer closed before acquiring its lock.')
      }),
    ])
    const assertHeld = () => {
      const other = new DatabaseSync(database)
      try {
        other.exec('PRAGMA busy_timeout=0')
        assert.throws(
          () => other.exec('BEGIN IMMEDIATE'),
          (error: any) => error.code === 'ERR_SQLITE_ERROR' && (error.errcode & 0xff) === 5,
          'the separate process must still own the write lock',
        )
      } finally {
        if (other.isTransaction) other.exec('ROLLBACK')
        other.close()
      }
    }
    return { release, assertHeld }
  }
  return { store, device, account, profile, grant, history, writer }
}

for (const due of [false, true])
  test(`authenticated reads stay responsive behind another writer (${due ? 'due' : 'fresh'} activity)`, async (t) => {
    const f = await fixture(t)
    const stamp = Date.now() - (due ? 120000 : 0)
    f.store.run('UPDATE account_sessions SET last_seen_at=?', stamp)
    f.store.db.exec('PRAGMA busy_timeout=4321')
    const before = f.grant()
    const writer = await f.writer()
    const started = performance.now()
    let timerDelay = Infinity
    const timer = new Promise<void>((accept) =>
      setTimeout(() => {
        timerDelay = performance.now() - started
        accept()
      }, 50),
    )
    try {
      const response = await f.history()
      const body = await response.text()
      await timer
      t.diagnostic(`50 ms timer: ${Math.round(timerDelay)} ms; writer remains held`)
      assert.equal(response.status, 200, body)
      assert.ok(timerDelay < 1000, `a 50 ms timer took ${Math.round(timerDelay)} ms`)
      writer.assertHeld()
      assert.deepEqual(f.grant(), before, 'a contended activity update must leave the grant alone')
      assert.equal(f.store.one('PRAGMA busy_timeout')!.timeout, 4321)
    } finally {
      await writer.release()
      await timer
    }
    assert.equal((await f.history()).status, 200)
    const after = f.grant()
    assert.deepEqual(
      { ...after, last_seen_at: before.last_seen_at },
      { ...before },
      'activity never extends expiry or changes grant identity',
    )
    if (due) assert.ok(after.last_seen_at > before.last_seen_at)
    else assert.equal(after.last_seen_at, before.last_seen_at)
    assert.equal(f.store.one('PRAGMA busy_timeout')!.timeout, 4321)
  })

test('activity is throttled, handles a missing timestamp and respects caller rollback', async (t) => {
  const f = await fixture(t)
  f.store.db.exec(`
    CREATE TABLE activity_writes(n INTEGER);
    CREATE TRIGGER activity_count AFTER UPDATE OF last_seen_at ON account_sessions
      BEGIN INSERT INTO activity_writes VALUES(1); END;
  `)
  const before = f.grant()
  touchGrant(f.store, f.device, f.account)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM activity_writes')!.n, 0)
  f.store.run('UPDATE account_sessions SET last_seen_at=NULL')
  touchGrant(f.store, f.device, f.account)
  const updated = f.grant()
  assert.ok(updated.last_seen_at >= before.last_seen_at)
  assert.equal(updated.expires_at, before.expires_at)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM activity_writes')!.n, 2)
  f.store.run('UPDATE account_sessions SET last_seen_at=0')
  assert.throws(() =>
    f.store.transaction(() => {
      touchGrant(f.store, f.device, f.account)
      assert.ok(f.grant().last_seen_at > 0)
      throw new Error('fixture rollback')
    }),
  )
  assert.equal(f.grant().last_seen_at, 0)
  const count = f.store.one('SELECT COUNT(*) n FROM activity_writes')!.n
  touchGrant(f.store, f.device, id())
  assert.equal(f.store.one('SELECT COUNT(*) n FROM activity_writes')!.n, count)
  assert.equal(f.store.one('PRAGMA busy_timeout')!.timeout, 5000)
})

test('skipping activity under contention never caches authority or revives an expired grant', async (t) => {
  const f = await fixture(t)
  f.store.run('UPDATE account_sessions SET last_seen_at=0')
  const writer = await f.writer()
  try {
    assert.equal((await f.history()).status, 200)
    writer.assertHeld()
  } finally {
    await writer.release(true)
  }
  assert.equal(f.grant(), undefined)
  assert.equal((await f.history()).status, 403)
  assert.equal(f.grant(), undefined)
  attachGrant(f.store, f.device, f.account)
  f.store.run('UPDATE account_sessions SET expires_at=0,last_seen_at=0')
  const before = f.grant()
  assert.equal((await f.history()).status, 403)
  assert.deepEqual(f.grant(), before)
})

test('non-contention database errors still propagate and preserve the connection timeout', async (t) => {
  const f = await fixture(t)
  f.store.run('UPDATE account_sessions SET last_seen_at=0')
  f.store.db.exec(`
    PRAGMA busy_timeout=2345;
    CREATE TRIGGER activity_refusal BEFORE UPDATE OF last_seen_at ON account_sessions
      BEGIN SELECT RAISE(ABORT,'fixture activity constraint'); END;
  `)
  const before = f.grant()
  assert.throws(() => touchGrant(f.store, f.device, f.account), /fixture activity constraint/)
  assert.equal(f.store.one('PRAGMA busy_timeout')!.timeout, 2345)
  assert.deepEqual(f.grant(), before)
})
