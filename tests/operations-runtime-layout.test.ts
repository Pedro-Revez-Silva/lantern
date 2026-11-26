/** Exercise the offline CLI using only files copied into the runtime image. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/server/store.ts'
import { ensureSubtitleOwnerSchema } from '../src/server/subtitle-owner.ts'
import { ensureRecordingOrphanPurgeSchema } from '../src/server/recording-orphan-purge.ts'

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const contentId = (bytes: Buffer) => hash(Buffer.from(bytes.toString('base64')))

test('runtime COPY layout runs backup/verify/restore/status without app sources or dependencies', async (t) => {
  const preferred = process.env.LANTERN_TEST_TMP ?? process.env.TMPDIR
  const ram =
    preferred &&
    ['/tmp', '/dev/shm'].some((path) => preferred === path || preferred.startsWith(path + '/'))
  const base = resolve(preferred && !ram ? preferred : '.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'operations-runtime-layout-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = join(root, 'image-app')
  await mkdir(app)
  const dockerfile = await readFile(resolve('Dockerfile'), 'utf8')
  const runtime = dockerfile.split(/^FROM .* AS runtime\s*$/im)[1]
  assert.ok(runtime, 'the Dockerfile has a named runtime stage')
  const copied: string[] = []
  for (const line of runtime.split('\n')) {
    if (!line.startsWith('COPY ') || /\s--from=/.test(line)) continue
    // Current Dockerfile uses plain local file COPY directives; fail rather
    // than invent a layout if this syntax changes to JSON, variables or globs.
    const words = line
      .slice(5)
      .trim()
      .split(/\s+/)
      .filter((word) => !word.startsWith('--'))
    const destination = words.pop()!
    assert.match(destination, /^\.\/(?:[a-z/-]+\/)?$/)
    for (const source of words) {
      assert.match(source, /^[a-zA-Z0-9._/-]+$/)
      assert.ok(!source.split('/').includes('..'))
      const target = join(app, destination, basename(source))
      await mkdir(dirname(target), { recursive: true })
      await copyFile(resolve(source), target)
      copied.push(source)
    }
  }
  assert.ok(copied.includes('scripts/operations.mts'))
  assert.ok(
    !copied.includes('src/server/store.ts'),
    'the actual CLI has no application Store available',
  )
  const pkg = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'))
  const command = (pkg.scripts.ops as string).split(' ')
  assert.equal(command.shift(), 'node')
  // The fixture can live beneath a checkout with node_modules. Constrain
  // actual module resolution, so no dependency or missing app source can be
  // borrowed from any parent directory during the child CLI journeys.
  const guard = join(root, 'runtime-module-boundary.mjs')
  await writeFile(
    guard,
    `
import { isBuiltin, registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { sep } from 'node:path'
const root = ${JSON.stringify(app)} + sep
registerHooks({ resolve(specifier, context, next) {
  if (!isBuiltin(specifier) && !specifier.startsWith('file:') && !specifier.startsWith('.') && !specifier.startsWith('/'))
    throw new Error('Runtime CLI attempted an external dependency')
  const answer = next(specifier, context)
  if (answer.url.startsWith('file:') && !fileURLToPath(answer.url).startsWith(root))
    throw new Error('Runtime CLI escaped the copied layout')
  return answer
} })
`,
  )
  const cli = (args: string[]) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((accept, reject) => {
      const child = spawn(process.execPath, ['--import', guard, ...command, ...args], {
        cwd: app,
        env: { PATH: process.env.PATH, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TMPDIR: root },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = '',
        stderr = ''
      const timeout = setTimeout(() => child.kill('SIGKILL'), 15000)
      child.stdout.on('data', (data) => {
        stdout += data
      })
      child.stderr.on('data', (data) => {
        stderr += data
      })
      child.once('error', (error) => {
        clearTimeout(timeout)
        reject(error)
      })
      child.once('close', (code) => {
        clearTimeout(timeout)
        accept({ code, stdout, stderr })
      })
    })
  const run = async (args: string[]) => {
    const result = await cli(args)
    assert.equal(result.code, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const database = join(root, 'source.sqlite')
  const archive = join(root, 'archive')
  for (const folder of ['assets', 'staging'])
    await mkdir(join(archive, folder), { recursive: true })
  const identity = 'a'.repeat(32)
  await writeFile(
    join(archive, '.owner'),
    JSON.stringify({ format: 'lantern-recordings-v1', id: identity }),
  )
  const bytes = [
    Buffer.from('shared synthetic fixture'),
    Buffer.from('synthetic init'),
    Buffer.alloc(16, 0x12),
    Buffer.from('unreferenced synthetic fixture'),
  ]
  const ids = bytes.map(contentId)
  for (const [index, payload] of bytes.entries())
    await writeFile(join(archive, 'assets', ids[index] + '.bin'), payload)
  const store = new Store(database, { recordingsRoot: archive })
  try {
    store.run(
      "INSERT INTO accounts(id,username,name,password,is_admin) VALUES('fixture','fixture','Fixture','unused-fixture-only',1)",
    )
    store.run(
      "INSERT INTO profiles(id,account_id,name,avatar,is_manager) VALUES('viewer','fixture','Viewer','blue',1)",
    )
    store.run("INSERT INTO settings(key,value) VALUES('recording_storage_id',?)", identity)
    store.run(
      "INSERT INTO tv_channels(id,name,number,guide_id) VALUES('channel','Fixture',1,'fixture-guide')",
    )
    for (const [index, recording] of ['available', 'hidden', 'purged'].entries()) {
      store.run(
        "INSERT INTO dvr_recordings(id,profile_id,channel_id,title,starts_at,ends_at,source_key,state,master,created_at,updated_at) VALUES(?,'viewer','channel',?,0,8000,'fixture','complete','#EXTM3U',0,0)",
        recording,
        recording,
      )
      store.run(
        "INSERT INTO dvr_tracks VALUES(?,?,0,'video','{}')",
        `track-${recording}`,
        recording,
      )
      store.run(
        'INSERT INTO dvr_fragments VALUES(?,?,?,?,?,8,0,0,?,?,NULL,0)',
        `fragment-${recording}`,
        `track-${recording}`,
        'fixture',
        'fixture',
        index === 2 ? 'f'.repeat(64) : ids[0],
        ids[1],
        ids[2],
      )
    }
    store.db.exec(
      "CREATE TABLE dvr_recording_media(recording_id TEXT PRIMARY KEY REFERENCES dvr_recordings(id),state TEXT NOT NULL); INSERT INTO dvr_recording_media VALUES('hidden','hidden'),('purged','purged')",
    )
    store.run("INSERT INTO dvr_progress VALUES('hidden','viewer',8,8,1,1000)")
    ensureSubtitleOwnerSchema(store)
    store.run(
      "INSERT INTO subtitle_owner_policy(id,state,revision,owner_revision,profile_id,account_id,updated_at) VALUES(1,'on',1,?,'viewer','fixture',1000)",
      'b'.repeat(64),
    )
    ensureRecordingOrphanPurgeSchema(store)
    store.run(
      "UPDATE recording_orphan_purge_policy SET state='active',revision=1,profile_id='viewer',account_id='fixture'",
    )
  } finally {
    store.close()
  }
  const sourceHash = hash(await readFile(database))
  const assetHashes = await Promise.all(
    ids.map(async (id) => hash(await readFile(join(archive, 'assets', id + '.bin')))),
  )
  const backup = join(root, 'backup')
  await run(['backup', '--database', database, '--recordings', archive, '--destination', backup])
  const verified = await run(['verify', '--source', backup])
  assert.equal(verified.verified, true)
  assert.equal(
    verified.assets,
    3,
    'hidden/shared assets remain; only purged-exclusive references and unused bytes are omitted',
  )
  const restored = await run([
    'restore',
    '--source',
    backup,
    '--destination',
    join(root, 'restored'),
  ])
  const db = new DatabaseSync(restored.database, { readOnly: true })
  try {
    assert.equal(
      db.prepare("SELECT completed FROM dvr_progress WHERE recording_id='hidden'").get()!.completed,
      1,
    )
    assert.deepEqual(
      db
        .prepare('SELECT recording_id,state FROM dvr_recording_media ORDER BY recording_id')
        .all()
        .map((row) => ({ ...row })),
      [
        { recording_id: 'hidden', state: 'hidden' },
        { recording_id: 'purged', state: 'purged' },
      ],
    )
    assert.equal(db.prepare('SELECT state FROM subtitle_owner_policy').get()!.state, 'off')
    assert.equal(db.prepare('SELECT state FROM recording_orphan_purge_policy').get()!.state, 'off')
    assert.ok(
      db.prepare("SELECT value FROM settings WHERE key='recording_orphan_purge_restored'").get(),
    )
  } finally {
    db.close()
  }
  for (const index of [0, 1, 2])
    assert.deepEqual(
      await readFile(join(restored.recordingsRoot, 'assets', ids[index] + '.bin')),
      bytes[index],
    )
  const status = await run([
    'status',
    '--database',
    database,
    '--recordings',
    archive,
    '--source',
    backup,
  ])
  assert.equal(status.database, 'ok')
  assert.equal(status.healthy, true)
  assert.equal(status.archive.missing.length, 0)
  assert.equal(status.archive.damaged.length, 0)
  assert.equal(hash(await readFile(database)), sourceHash)
  assert.deepEqual(
    await Promise.all(
      ids.map(async (id) => hash(await readFile(join(archive, 'assets', id + '.bin')))),
    ),
    assetHashes,
  )
  const entry = join(app, 'scripts/operations.mts')
  const originalEntry = await readFile(entry, 'utf8')
  await writeFile(entry, "import 'zod'\n" + originalEntry)
  const external = await cli(['status', '--database', database, '--recordings', archive])
  assert.notEqual(external.code, 0)
  assert.match(external.stderr, /Runtime CLI attempted an external dependency/)
  await writeFile(entry, originalEntry)
  // Negative control: a source module omitted from a release must fail in this
  // minimal layout, instead of being found through the full working checkout.
  await unlink(join(app, 'src/server/recording-media.ts'))
  const missing = await cli(['status', '--database', database, '--recordings', archive])
  assert.notEqual(missing.code, 0)
  assert.match(missing.stderr, /ERR_MODULE_NOT_FOUND|Cannot find module/)
})
