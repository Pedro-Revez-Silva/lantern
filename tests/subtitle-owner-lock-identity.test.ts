import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  LifetimeLock,
  LifetimeUnavailable,
  lifetimeQuiescent,
} from '../src/server/subtitle-owner-process.ts'

test('quiescence concerns the same lock inode, even after its holder exits', async (t) => {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'subtitle-lock-identity-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'request.lock')
  const held = new LifetimeLock(path)
  const expected = { device: held.device, inode: held.inode }
  try {
    assert.equal(lifetimeQuiescent(path, expected), false)
    await rename(path, path + '.held')
    await writeFile(path, '')
    assert.equal(
      lifetimeQuiescent(path, expected),
      false,
      'a replacement cannot retire the original holder',
    )
    held.close()
    assert.equal(
      lifetimeQuiescent(path, expected),
      false,
      'holder exit cannot attest the replacement',
    )
    await rename(path, path + '.replacement')
    await rename(path + '.held', path)
    assert.equal(lifetimeQuiescent(path, expected), true)
  } finally {
    held.close()
  }
})

test('an expected lifetime lock never creates or adopts a missing/replaced file', async (t) => {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'subtitle-lock-reopen-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'request.lock')
  const held = new LifetimeLock(path)
  const expected = { device: held.device, inode: held.inode }
  held.close()
  await rename(path, path + '.original')
  let wrong: LifetimeLock | undefined
  try {
    assert.throws(() => {
      wrong = new LifetimeLock(path, expected)
    }, LifetimeUnavailable)
    await writeFile(path, '')
    assert.throws(() => {
      wrong = new LifetimeLock(path, expected)
    }, LifetimeUnavailable)
  } finally {
    wrong?.close()
  }
})
