import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PendingStore, type PendingEntry } from '../clients/tizen/recording-pending.ts'
import { readLifecycleAnswer } from '../clients/tizen/recording-lifecycle.ts'
import type { KeyManager } from '../clients/tizen/credentials.ts'

const A = 'a'.repeat(32),
  B = 'b'.repeat(32),
  C = 'c'.repeat(32)
const D = 'd'.repeat(64)
function entry(id = A, profile = A): PendingEntry {
  return {
    id,
    origin: 'http://lantern.local',
    account: A,
    profile,
    kind: 'lifecycle-policy',
    path: `manage/recording-lifecycle/policy-previews/${id}/confirm`,
    body: JSON.stringify({ digest: D, acknowledge: true }),
    target: id,
    action: 'enable',
    items: [],
    recording: null,
    createdAt: 1,
  }
}
function keyManager() {
  const data = new Map<string, string>()
  let failSave = false
  const missing = () => Object.assign(new Error('missing'), { name: 'NotFoundError' })
  const api: KeyManager = {
    getData: ({ name }) => {
      if (!data.has(name)) throw missing()
      return data.get(name)!
    },
    removeData: ({ name }) => {
      if (!data.delete(name)) throw missing()
    },
    saveData: (name, value, _password, ok, fail) => {
      if (failSave || data.has(name)) return fail(new Error('save failed'))
      data.set(name, value)
      ok()
    },
  }
  return {
    data,
    api,
    failSave: () => {
      failSave = true
    },
  }
}

test('discarding unreadable portions preserves valid pending changes for every actor after reload', async () => {
  const k = keyManager(),
    initial = new PendingStore(k.api)
  await initial.add(entry(A, A))
  await initial.add(entry(B, B))
  const used = [...k.data.keys()][0]
  const other = used.endsWith('.a') ? used.slice(0, -1) + 'b' : used.slice(0, -1) + 'a'
  k.data.set(other, '{unreadable')
  const broken = new PendingStore(k.api)
  assert.equal(broken.state(), 'unreadable')
  assert.equal(await broken.discardUnreadable(), true)
  const reloaded = new PendingStore(k.api)
  assert.equal(reloaded.state(), 'ok')
  assert.deepEqual(reloaded.list(entry(A, A)), [entry(A, A)])
  assert.deepEqual(reloaded.list(entry(B, B)), [entry(B, B)])
})

test('a healthy store cannot be discarded and a failed recovery save preserves its valid records', async () => {
  const k = keyManager(),
    s = new PendingStore(k.api)
  await s.add(entry())
  assert.equal(await s.discardUnreadable(), false)
  assert.deepEqual(new PendingStore(k.api).list(entry()), [entry()])
  k.data.set('lantern.tv.recording-pending.v1.b', '{broken')
  const broken = new PendingStore(k.api)
  assert.equal(broken.state(), 'unreadable')
  k.failSave()
  assert.equal(await broken.discardUnreadable(), false)
  assert.deepEqual(new PendingStore(k.api).list(entry()), [entry()])
})

test('an entirely unreadable store can recover without touching credentials or unrelated aliases', async () => {
  const k = keyManager()
  k.data.set('lantern.tv.recording-pending.v1.a', '{broken')
  k.data.set('lantern.tv.recording-pending.v1.b', '{also broken')
  k.data.set('unrelated', 'preserve')
  const s = new PendingStore(k.api)
  assert.equal(await s.discardUnreadable(), true)
  assert.equal(new PendingStore(k.api).state(), 'ok')
  assert.equal(k.data.get('unrelated'), 'preserve')
})

const policy = {
  state: 'active',
  revision: 1,
  changedAt: 1,
  reason: 'enable',
  localCutover: 'complete',
  strictAdmission: true,
}
const policyReceipt = {
  reviewId: A,
  digest: D,
  action: 'enable',
  appliedRevision: 1,
  replayed: true,
  superseded: false,
  policy,
}
const mediaEntry = {
  ...entry(),
  kind: 'lifecycle-hide' as const,
  action: null,
  items: [C],
  path: `manage/recording-lifecycle/hide-previews/${A}/confirm`,
}
const mediaReceipt = {
  reviewId: A,
  digest: D,
  replayed: true,
  operation: {
    id: B,
    action: 'hide',
    fromOperationId: null,
    createdAt: 1,
    note: '',
    superseded: false,
    items: [
      { recordingId: C, title: 'Fixture', applied: 'hidden', current: 'hidden', superseded: false },
    ],
  },
}

for (const [name, pending, good] of [
  ['policy', entry(), policyReceipt],
  ['hide', mediaEntry, mediaReceipt],
] as const)
  test(`${name}: same-shaped crossed or anonymous receipts cannot settle an exact pending review`, () => {
    assert.equal(typeof readLifecycleAnswer(pending, good), 'string', 'matching control')
    for (const bad of [
      { ...good, reviewId: B },
      { ...good, digest: 'e'.repeat(64) },
      Object.fromEntries(
        Object.entries(good).filter(([key]) => key !== 'reviewId' && key !== 'digest'),
      ),
    ])
      assert.throws(() => readLifecycleAnswer(pending, bad), 'a different review must stay unknown')
  })
