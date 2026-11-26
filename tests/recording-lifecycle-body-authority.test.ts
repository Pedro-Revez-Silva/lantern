/** Metadata-only HTTP consent boundary: no native helper, probe or media decoding. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, id, digest } from '../src/server/store.ts'
import { attachAccount, selectProfile } from '../src/server/domain.ts'
import { recordingStorage } from '../src/server/dvr-storage.ts'
import { handleRequest } from '../src/server/http.ts'
async function fixture(t: import('node:test').TestContext) {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(join(resolve('.data/test-tmp'), 'metadata-'))
  const store = new Store(':memory:', { demo: false, recordingsRoot: join(root, 'archive') })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const account = id(),
    profile = id(),
    raw = id() + id()
  store.run(
    'INSERT INTO accounts(id,username,name,password,is_admin) VALUES(?,?,?,?,1)',
    account,
    'fixture',
    'Fixture',
    'unused-test-only',
  )
  store.run(
    'INSERT INTO profiles(id,account_id,name,avatar,is_manager) VALUES(?,?,?,?,1)',
    profile,
    account,
    'Fixture',
    'blue',
  )
  store.run('INSERT INTO devices(token,expires_at) VALUES(?,?)', digest(raw), Date.now() + 86400000)
  attachAccount(store, digest(raw), account)
  await selectProfile(store, digest(raw), profile)
  const storage = recordingStorage(store),
    hash = await storage.put(Buffer.from('synthetic browser metadata fixture'))
  const request = (path: string, method = 'GET', input?: unknown) =>
    handleRequest(
      store,
      new Request('http://lantern.local/api/manage/' + path, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          'X-Lantern-Profile': profile,
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
          Origin: 'http://lantern.local',
        },
        ...(method === 'GET' ? {} : { body: JSON.stringify(input) }),
      }),
    )
  const call = async (path: string, method = 'GET', input?: unknown) => {
    const response = await request(path, method, input)
    return { status: response.status, body: (await response.json()) as any }
  }
  const activate = async (name: string) => {
    const status = await call(name + '/status')
    const review = await call(name + '/policy-previews', 'POST', {
      action: name === 'recording-retention' ? 'configure' : 'enable',
      expectedRevision: status.body.policy.revision,
      ...(name === 'recording-retention'
        ? { basis: 'completion', days: 30, mode: 'propose', owners: [profile] }
        : {}),
    })
    assert.equal(review.status, 201, JSON.stringify(review))
    const done = await call(name + '/policy-previews/' + review.body.id + '/confirm', 'POST', {
      digest: review.body.digest,
      acknowledge: true,
    })
    assert.equal(done.status, 200, JSON.stringify(done))
  }
  return { store, root, account, profile, raw, hash, call, activate }
}

for (const change of ['none', 'demote', 'disable', 'age-limit'] as const)
  test(`recording lifecycle streamed-body authority: ${change}`, async (t) => {
    const f = await fixture(t)
    await f.activate('recording-lifecycle')
    const source = join(f.root, 'archive', 'assets', f.hash + '.bin'),
      before = await readFile(source)
    const revision = f.store.one('SELECT revision FROM recording_lifecycle_policy')!.revision
    let controller!: ReadableStreamDefaultController<Uint8Array>, entered!: () => void
    const waiting = new Promise<void>((r) => {
      entered = r
    })
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
      },
    })
    const req = new Request('http://lantern.local/api/manage/recording-lifecycle/policy-previews', {
      method: 'POST',
      headers: {
        Cookie: `lantern_device=${f.raw}`,
        'X-Lantern-Profile': f.profile,
        'X-Lantern-Request': '1',
        'Content-Type': 'application/json',
        Origin: 'http://lantern.local',
      },
      body: stream,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' })
    const body = req.body!,
      original = body.getReader.bind(body)
    body.getReader = (() => {
      const r = original(),
        read = r.read.bind(r)
      r.read = () => {
        entered()
        return read()
      }
      return r
    }) as typeof body.getReader
    const work = handleRequest(f.store, req)
    await Promise.race([
      waiting,
      work.then(async (response) => {
        throw new Error('early response ' + response.status + ' ' + (await response.clone().text()))
      }),
    ])
    if (change === 'demote') f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.account)
    if (change === 'disable') f.store.run('UPDATE accounts SET disabled=1 WHERE id=?', f.account)
    if (change === 'age-limit')
      f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', f.profile)
    controller.enqueue(
      new TextEncoder().encode(JSON.stringify({ action: 'disable', expectedRevision: revision })),
    )
    controller.close()
    const response = await work
    if (change === 'none') {
      assert.equal(response.status, 201, await response.clone().text())
      assert.equal(f.store.one('SELECT state FROM recording_lifecycle_policy')!.state, 'active')
    } else {
      assert.ok([401, 403].includes(response.status), String(response.status))
      assert.equal(
        f.store.one('SELECT state FROM recording_lifecycle_policy')!.state,
        'paused',
        'body-time loss must be persisted on the policy row',
      )
      f.store.run('UPDATE accounts SET is_admin=1,disabled=0 WHERE id=?', f.account)
      f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.profile)
      assert.equal(
        (await f.call('recording-lifecycle/status')).body.policy.state,
        'paused',
        'rights returning must not resume retention',
      )
      await f.activate('recording-lifecycle')
      assert.equal(
        (await f.call('recording-lifecycle/status')).body.policy.state,
        'active',
        'explicit reviewed activation is required',
      )
    }
    assert.equal(f.store.one('SELECT count(*) n FROM recording_lifecycle_reviews')!.n, 0)
    assert.deepEqual(await readFile(source), before)
  })

for (const method of ['GET', 'POST'] as const)
  test(`recording lifecycle early authority refusal persists a pause: ${method}`, async (t) => {
    const f = await fixture(t)
    await f.activate('recording-lifecycle')
    const revision = f.store.one('SELECT revision FROM recording_lifecycle_policy')!.revision
    f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.account)
    const response = await f.call(
      'recording-lifecycle/' + (method === 'GET' ? 'status' : 'policy-previews?x=1'),
      method,
      method === 'POST' ? { action: 'disable', expectedRevision: revision } : undefined,
    )
    assert.equal(response.status, 403)
    assert.equal(f.store.one('SELECT state FROM recording_lifecycle_policy')!.state, 'paused')
    f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.account)
    const current = await f.call('recording-lifecycle/status')
    assert.equal(current.body.policy.state, 'paused')
    assert.equal(current.body.policy.revision, revision + 1)
  })

test('an off-default refused recording-lifecycle request creates no workflow schema', async (t) => {
  const f = await fixture(t)
  const schema = () =>
    f.store.all("SELECT name FROM sqlite_master WHERE name LIKE 'recording_lifecycle%'")
  assert.deepEqual(schema(), [])
  f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.account)
  const response = await f.call('recording-lifecycle/policy-previews?x=1', 'POST', {
    invalid: true,
  })
  assert.equal(response.status, 403)
  assert.deepEqual(schema(), [])
})

test('an observed lifecycle authority loss survives a failed pause write and rights returning', async (t) => {
  const f = await fixture(t)
  await f.activate('recording-lifecycle')
  const revision = f.store.one('SELECT revision FROM recording_lifecycle_policy')!.revision
  f.store.db
    .exec(`CREATE TEMP TRIGGER refuse_pause BEFORE UPDATE OF state ON recording_lifecycle_policy
    WHEN NEW.state='paused' BEGIN SELECT RAISE(FAIL,'fixture pause write failure'); END`)
  f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.account)
  assert.equal((await f.call('recording-lifecycle/status')).status, 403)
  assert.equal(f.store.one('SELECT state FROM recording_lifecycle_policy')!.state, 'active')
  f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.account)
  f.store.db.exec('DROP TRIGGER refuse_pause')
  const current = await f.call('recording-lifecycle/status')
  assert.equal(current.status, 200)
  assert.equal(
    current.body.policy.state,
    'paused',
    'the observed loss cannot disappear with the failed write',
  )
  assert.equal(current.body.policy.revision, revision + 1)
})

test('a failed observation never pauses a newer lifecycle policy revision', async (t) => {
  const f = await fixture(t)
  await f.activate('recording-lifecycle')
  const revision = f.store.one('SELECT revision FROM recording_lifecycle_policy')!.revision
  f.store.db
    .exec(`CREATE TEMP TRIGGER refuse_pause BEFORE UPDATE OF state ON recording_lifecycle_policy
    WHEN NEW.state='paused' BEGIN SELECT RAISE(FAIL,'fixture pause write failure'); END`)
  f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.account)
  assert.equal((await f.call('recording-lifecycle/status')).status, 403)
  f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.account)
  f.store.db.exec('DROP TRIGGER refuse_pause')
  // Emulates another process committing a later activation while this Store
  // still remembers the older failed observation. No lease deadline is edited.
  f.store.run('UPDATE recording_lifecycle_policy SET revision=revision+1')
  const current = await f.call('recording-lifecycle/status')
  assert.equal(current.status, 200)
  assert.equal(current.body.policy.state, 'active')
  assert.equal(current.body.policy.revision, revision + 1)
})
