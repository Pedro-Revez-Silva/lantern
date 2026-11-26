/** Authority lost while reading a streamed confirm must pause its policy durably. */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { orphanPurgeFixture, DAY } from './helpers/recording-orphan-purge.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'
import { handleRequest } from '../src/server/http.ts'
import { id, digest } from '../src/server/store.ts'
import { attachAccount, selectProfile } from '../src/server/domain.ts'

after(releaseHelper)
for (const change of ['none', 'demote', 'disable', 'age-limit'] as const)
  test(`streamed removal confirm: ${change}`, async (t) => {
    const f = await orphanPurgeFixture(t)
    const stage = await f.ready(f.orphans.one)
    const slot = f.slotOf(stage, f.orphans.one)
    const before = await readFile(slot)
    const review = await f.rok(
      'purge-previews',
      { operationId: stage.id, hashes: [f.orphans.one] },
      201,
    )
    const raw = id() + id()
    f.store.run('INSERT INTO devices(token,expires_at) VALUES (?,?)', digest(raw), Date.now() + DAY)
    attachAccount(f.store, digest(raw), f.owner.accountId)
    await selectProfile(f.store, digest(raw), f.owner.id)
    let controller!: ReadableStreamDefaultController<Uint8Array>
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => {
      entered = resolve
    })
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
      },
    })
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      duplex: 'half',
      body: stream,
      headers: {
        Cookie: `lantern_device=${raw}`,
        'X-Lantern-Request': '1',
        'X-Lantern-Profile': f.owner.id,
        Origin: 'http://lantern.local',
        'Content-Type': 'application/json',
      },
    }
    const request = new Request(
      `http://lantern.local/api/manage/recording-orphan-purge/purge-previews/${review.id}/confirm`,
      init,
    )
    // Observe the actual body read, after opening authorization has succeeded.
    const body = request.body!
    const getReader = body.getReader.bind(body)
    body.getReader = (() => {
      const reader = getReader()
      const read = reader.read.bind(reader)
      reader.read = () => {
        entered()
        return read()
      }
      return reader
    }) as typeof body.getReader
    const work = handleRequest(f.store, request)
    await Promise.race([
      waiting,
      work.then(async (response) => {
        throw new Error(
          `Response before body read: ${response.status} ${await response.clone().text()}`,
        )
      }),
    ])
    if (change === 'demote')
      f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.owner.accountId)
    if (change === 'disable')
      f.store.run('UPDATE accounts SET disabled=1 WHERE id=?', f.owner.accountId)
    if (change === 'age-limit')
      f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', f.owner.id)
    controller.enqueue(
      new TextEncoder().encode(JSON.stringify({ digest: review.digest, acknowledge: true })),
    )
    controller.close()
    const response = await work
    if (change === 'none') {
      assert.equal(response.status, 200, await response.text())
      assert.equal((await f.removal('operations')).body.operations[0].counts.removed, 1)
      return
    }
    assert.ok([401, 403].includes(response.status), `authority refusal: ${response.status}`)
    assert.equal(
      f.store.one('SELECT state FROM recording_orphan_purge_policy')!.state,
      'paused',
      'body-time loss must persist a pause before returning',
    )
    assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_orphan_purge_operations')!.n, 0)
    assert.deepEqual(await readFile(slot), before)
    f.store.run('UPDATE accounts SET is_admin=1,disabled=0 WHERE id=?', f.owner.accountId)
    f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.owner.id)
    assert.equal((await f.removal('status')).body.policy.state, 'paused')
    assert.equal(
      (await f.rconfirm('purge', review)).status,
      409,
      'restored rights must not revive the old review',
    )
    assert.deepEqual(await readFile(slot), before)
    // Only an explicit new reviewed activation permits a fresh removal.
    await f.removalPolicy('enable')
    const retry = await f.purge(stage.id, [f.orphans.one])
    assert.equal(retry.operation.counts.removed, 1)
  })
