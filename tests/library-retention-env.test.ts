import test from 'node:test'
import assert from 'node:assert/strict'
import { libraryRetentionFixture } from './helpers/library-retention.ts'

test('library retention accepts the same raw JSON configuration advertised by library browsing', async (t) => {
  const f = await libraryRetentionFixture(t)
  await f.addFile('alpha')
  f.everyone('alpha')
  f.store.options.libraries = JSON.stringify(f.store.options.libraries)
  const choices = f.ok(await f.ret('libraries'))
  assert.equal(choices.libraries.find((l: { id: string }) => l.id === 'films')?.online, true)
  assert.equal(choices.libraries.find((l: { id: string }) => l.id === 'films')?.recovery, true)
  await f.enableLifecycle()
  const receipt = await f.configure(['films'], 30)
  assert.equal(receipt.policy.state, 'active')
  assert.equal((await f.pass()).outcome, 'complete')
  assert.deepEqual(await f.proposed(), ['file-alpha'])
})

test('raw JSON library configuration fails closed when malformed or ambiguous', async (t) => {
  const f = await libraryRetentionFixture(t)
  await f.enableLifecycle()
  const configured = f.store.options.libraries
  assert.equal(Array.isArray(configured), true)
  const films = (configured as { id: string; path: string }[])[0]
  for (const raw of [
    'not-json',
    JSON.stringify({ libraries: configured }),
    JSON.stringify([films, films]),
    JSON.stringify([{ ...films, quarantine: 'relative-recovery' }]),
  ]) {
    f.store.options.libraries = raw
    const reply = await f.ret('policy-previews', 'POST', {
      action: 'configure',
      expectedRevision: 0,
      libraries: ['films'],
      basis: 'all-visible-profiles-completed',
      days: 30,
      mode: 'propose',
    })
    assert.equal(reply.status, 409)
    assert.equal(
      f.store.one("SELECT COUNT(*) n FROM sqlite_master WHERE name='library_retention_policy'")!.n,
      0,
      'invalid configuration cannot initialize or enable retention',
    )
  }
})
