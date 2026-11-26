/** Regressions from the independent mounted quarantine review, with the real helper. */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { access, chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  mediaHelper,
  quarantineFixture,
  releaseHelper,
  sha256,
} from './helpers/library-quarantine.ts'
import { keepMedia } from '../src/server/media-keep.ts'
import { id } from '../src/server/store.ts'

after(releaseHelper)

async function reportShim(t: Parameters<typeof quarantineFixture>[0], mode: 'hold' | 'lose') {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const dir = await realpath(await mkdtemp(resolve('.data/test-tmp/quarantine-projection-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const real = (await mediaHelper()).helper
  const helper = join(dir, 'helper.py')
  // Relay the real protocol and fd3 unchanged, except one delayed or lost done
  // message. The real native helper performs every move, with no syscall shim.
  await writeFile(
    helper,
    `#!/usr/bin/python3 -I
import os, subprocess, sys, time
root = ${JSON.stringify(dir)}
once = os.path.join(root, 'once')
first = not os.path.exists(once)
if first: open(once, 'w').close()
p = subprocess.Popen([${JSON.stringify(real)}] + sys.argv[1:], stdout=subprocess.PIPE, pass_fds=(3,))
for line in p.stdout:
    if first and b'"stage":"done"' in line:
        open(os.path.join(root, 'done-held'), 'w').close()
        if ${JSON.stringify(mode)} == 'lose': continue
        deadline = time.monotonic() + 10
        while not os.path.exists(os.path.join(root, 'release')) and time.monotonic() < deadline: time.sleep(0.01)
    sys.stdout.buffer.write(line)
    sys.stdout.buffer.flush()
sys.exit(p.wait())
`,
  )
  await chmod(helper, 0o700)
  return { dir, helper, real }
}

async function untilFile(path: string) {
  const deadline = Date.now() + 15000
  while (
    !(await access(path).then(
      () => true,
      () => false,
    ))
  ) {
    if (Date.now() > deadline) assert.fail('The owned helper did not reach its completion report.')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('a completed helper report survives a later guard refusal as an exact partial observation', async (t) => {
  const shim = await reportShim(t, 'hold')
  const f = await quarantineFixture(t, { helper: shim.helper })
  await f.enable()
  const hashes = [await sha256(f.paths.alpha), await sha256(f.caption)]
  const review = await f.ok('quarantine-previews', { fileIds: [f.files.alpha.id] }, 201)
  const pending = f.api(`quarantine-previews/${review.id}/confirm`, {
    digest: review.digest,
    acknowledge: true,
  })
  await untilFile(join(shim.dir, 'done-held'))
  keepMedia(f.store, f.owner, {
    scope: { kind: 'file', id: f.files.beta.id },
    expectedRevision: 0,
    requestId: id(),
  })
  await writeFile(join(shim.dir, 'release'), '')
  const done = await pending
  assert.equal(done.status, 200, done.text)
  assert.equal(done.body.operation.state, 'partial', done.text)
  assert.deepEqual(done.body.operation.entries, { total: 2, moved: 1, original: 1, unknown: 0 })
  assert.equal((await f.api('status')).body.libraries[0].state, 'ready')
  f.store.options.mediaFilesystemHelper = shim.real
  assert.equal((await f.recover(done.body.operation.id)).receipt.operation.state, 'recovered')
  assert.deepEqual([await sha256(f.paths.alpha), await sha256(f.caption)], hashes)
})

for (const laterQuarantine of [false, true]) {
  test(`a recovered unknown operation cannot rewrite history or ${laterQuarantine ? 'take over a newer quarantine' : 'reopen reconciliation'}`, async (t) => {
    const shim = await reportShim(t, 'lose')
    const f = await quarantineFixture(t, { helper: shim.helper })
    await f.enable()
    const hashes = [await sha256(f.paths.alpha), await sha256(f.caption)]
    const { receipt } = await f.quarantine([f.files.alpha.id])
    const oldId = receipt.operation.id
    assert.equal(
      receipt.operation.state,
      'unknown',
      'a truly lost report still needs reconciliation',
    )
    assert.equal((await f.api('status')).body.libraries[0].state, 'reconcile')
    const historical = f.store.one(
      'SELECT state,message,result FROM media_quarantine_operations WHERE id=?',
      oldId,
    )
    f.store.options.mediaFilesystemHelper = shim.real
    assert.equal((await f.recover(oldId)).receipt.operation.state, 'recovered')
    let latestId: string | null = null
    if (laterQuarantine) latestId = (await f.quarantine([f.files.alpha.id])).receipt.operation.id
    assert.equal((await f.api('status')).body.libraries[0].state, 'ready')
    const projection = f.store.one(
      'SELECT * FROM media_file_availability WHERE file_id=?',
      f.files.alpha.id,
    )
    assert.ok(projection)
    const recon = await f.api('reconciliation-previews', { libraryId: 'films' })
    if (recon.status === 201) {
      await f.ok(
        `reconciliation-previews/${recon.body.id}/confirm`,
        {
          digest: recon.body.digest,
          acknowledge: true,
        },
        200,
      )
    }
    assert.deepEqual(
      f.store.one('SELECT * FROM media_file_availability WHERE file_id=?', f.files.alpha.id),
      projection,
    )
    assert.deepEqual(
      f.store.one('SELECT state,message,result FROM media_quarantine_operations WHERE id=?', oldId),
      historical,
    )
    assert.equal(recon.status, 409, recon.text)
    assert.equal((await f.api(`operations/${oldId}`)).body.recoverable, false)
    if (latestId) {
      assert.equal(projection.operation_id, latestId)
      assert.equal(projection.state, 'quarantined')
      assert.equal((await f.api(`operations/${latestId}`)).body.recoverable, true)
      assert.equal((await f.recover(latestId)).receipt.operation.state, 'recovered')
    }
    assert.deepEqual([await sha256(f.paths.alpha), await sha256(f.caption)], hashes)
  })
}
