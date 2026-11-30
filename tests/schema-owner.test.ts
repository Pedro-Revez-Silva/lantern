import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { lockDatabaseDirectory } from '../src/server/database-owner.ts'
import { Store } from '../src/server/store.ts'

test('Node cannot open the main database while Go owns its schema', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lantern-schema-owner-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'lantern.sqlite')
  const owner = process.env.LANTERN_SCHEMA_OWNER
  t.after(() => {
    if (owner === undefined) delete process.env.LANTERN_SCHEMA_OWNER
    else process.env.LANTERN_SCHEMA_OWNER = owner
  })

  process.env.LANTERN_SCHEMA_OWNER = 'lanternd'
  assert.throws(() => new Store(path), /requires Node to be stopped/)
  assert.equal(existsSync(path), false)

  process.env.LANTERN_SCHEMA_OWNER = 'node'
  const lock = new DatabaseSync(`${path}.schema-lock`)
  lock.exec('BEGIN EXCLUSIVE')
  try {
    assert.throws(() => new Store(path), /Could not lock schema ownership/)
    assert.equal(existsSync(path), false)
  } finally {
    lock.close()
  }

  const store = new Store(path)
  try {
    const reader = new Store(path)
    reader.close()
    assert.equal(store.one('SELECT count(*) AS count FROM accounts')?.count, 0)
  } finally {
    store.close()
  }
  const next = new DatabaseSync(`${path}.schema-lock`)
  try {
    next.exec('BEGIN EXCLUSIVE')
  } finally {
    next.close()
  }
})

test('Node keeps a shared schema lease after removing the sidecar', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lantern-schema-owner-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'lantern.sqlite')
  const store = new Store(path)
  try {
    rmSync(`${path}.schema-lock`)
    assert.throws(() => lockDatabaseDirectory(path, '.schema-lock')(), /holds the database lock/)
    new Store(path).close()
  } finally {
    store.close()
  }
  lockDatabaseDirectory(path, '.schema-lock')()
})
