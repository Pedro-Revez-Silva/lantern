import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '../src/server/store.ts'
import { startBackgroundJobs } from '../src/server/jobs.ts'
import {
  checkNodeDVRCaptureRoute,
  checkNodeTVCatchupRoute,
  tvOwnership,
} from '../src/server/tv-tuner-owner.ts'

const entrypoint = fileURLToPath(new URL('../scripts/serve.mjs', import.meta.url))
const storeModule = new URL('../src/server/http.ts', import.meta.url).href

test('TV route groups agree with the tuner owner', () => {
  for (const [selection, nativeGuide] of [
    ['tv-dvr', true],
    ['tv-playback', false],
    ['tv-playback,tv-dvr', true],
  ] as const) {
    assert.deepEqual(
      tvOwnership({
        LANTERN_NATIVE_ROUTES: selection,
        LANTERN_TV_TUNER_OWNER: 'lanternd',
      }),
      { tuner: 'lanternd', guide: nativeGuide },
    )
    assert.throws(() => tvOwnership({ LANTERN_NATIVE_ROUTES: selection }), /TV ownership conflict/)
  }
  assert.deepEqual(tvOwnership({ LANTERN_NATIVE_ROUTES: 'all' }), {
    tuner: 'node',
    guide: false,
  })
  for (const selection of ['all', 'tv-dvr,tv-guide']) {
    assert.throws(
      () =>
        tvOwnership({
          LANTERN_NATIVE_ROUTES: selection,
          LANTERN_TV_TUNER_OWNER: 'lanternd',
        }),
      /TV ownership conflict/,
    )
  }
})

test(
  'production startup keeps exclusive TV writers and accepts a Node follower',
  {
    skip: process.platform !== 'linux',
    timeout: 90_000,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'lantern-tv-owner-'))
    await mkdir(join(root, 'dist/server'), { recursive: true })
    await writeFile(
      join(root, 'dist/server/server.js'),
      `
import { getStore } from ${JSON.stringify(storeModule)}
export default { fetch: async () => {
  await getStore()
  return new Response('ok')
} }
`,
    )
    const children: { child: ReturnType<typeof spawn>; stopped: Promise<unknown> }[] = []
    t.after(async () => {
      for (const { child, stopped } of children) {
        child.kill()
        await stopped
      }
      await rm(root, { recursive: true, force: true })
    })
    const start = (owner: string, routes: string, database = 'db.sqlite', recordings?: string) => {
      const child = spawn(process.execPath, [entrypoint], {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          TMPDIR: root,
          HOST: '127.0.0.1',
          PORT: '0',
          LANTERN_DEMO: 'false',
          LANTERN_DB: join(root, database),
          LANTERN_TV_TUNER_OWNER: owner,
          LANTERN_NATIVE_ROUTES: routes,
          ...(recordings ? { LANTERN_RECORDINGS_ROOT: recordings } : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let errors = ''
      child.stderr.on('data', (bytes) => {
        errors += bytes.toString()
      })
      const stopped = once(child, 'close')
      const ready = async () => {
        const event = await Promise.race([once(child.stdout, 'data'), stopped])
        assert.match(event[0]?.toString() ?? '', /Lantern is running/, errors)
      }
      children.push({ child, stopped })
      return { child, stopped, ready, errors: () => errors }
    }
    const inconsistent = start('lanternd', 'all')
    assert.deepEqual(await inconsistent.stopped, [1, null])
    assert.match(inconsistent.errors(), /TV ownership conflict/)

    const primary = start('node', 'none')
    await primary.ready()
    await symlink('db.sqlite', join(root, 'alias.sqlite'))
    const duplicate = start('node', 'none', 'alias.sqlite')
    assert.deepEqual(await duplicate.stopped, [1, null])
    assert.match(duplicate.errors(), /TV ownership conflict: cannot acquire the live TV tuner lock/)
    await link(join(root, 'db.sqlite'), join(root, 'hardlink.sqlite'))
    const hardlink = start('node', 'none', 'hardlink.sqlite')
    assert.deepEqual(await hardlink.stopped, [1, null])
    assert.match(hardlink.errors(), /physical TV database path could not be verified/)
    await rm(join(root, 'hardlink.sqlite'))

    await symlink('missing.sqlite', join(root, 'dangling.sqlite'))
    const dangling = start('node', 'none', 'dangling.sqlite')
    assert.deepEqual(await dangling.stopped, [1, null])
    assert.match(dangling.errors(), /physical TV database path could not be verified/)

    const guideWriter = start('lanternd', 'tv-playback')
    assert.deepEqual(await guideWriter.stopped, [1, null])
    assert.match(
      guideWriter.errors(),
      /TV ownership conflict: cannot acquire the TV guide writer lock/,
    )
    primary.child.kill()
    await primary.stopped

    const replacement = start('lanternd', 'tv-playback')
    await replacement.ready()
    replacement.child.kill()
    await replacement.stopped
    const follower = start('lanternd', 'tv-playback,tv-dvr')
    await follower.ready()
    follower.child.kill()
    await follower.stopped

    const recordings = join(root, 'archive')
    const missingCaptureOwner = start('lanternd', 'tv-playback,tv-dvr', 'db.sqlite', recordings)
    assert.deepEqual(await missingCaptureOwner.stopped, [1, null])
    assert.match(
      missingCaptureOwner.errors(),
      /recording storage requires explicit dvr-hls-capture/,
    )

    const db = new DatabaseSync(join(root, 'db.sqlite'))
    try {
      db.exec(`
        INSERT INTO accounts (id,username,name,password) VALUES ('home','owner','Home','fixture');
        INSERT INTO profiles (id,account_id,name,avatar) VALUES ('owner','home','Owner','amber');
        INSERT INTO tv_channels (id,guide_id,name,number) VALUES ('channel','guide','Fixture',1);
        INSERT INTO dvr_recordings (id,profile_id,channel_id,title,source_key,starts_at,ends_at,created_at,updated_at)
          VALUES ('capture','owner','channel','Fixture','fixture',1,2,1,1);
      `)
      const unownedCapture = start('lanternd', 'tv-playback,tv-dvr')
      assert.deepEqual(await unownedCapture.stopped, [1, null])
      assert.match(unownedCapture.errors(), /pending recordings requires explicit dvr-hls-capture/)
      const captureFollower = start(
        'lanternd',
        'tv-playback,tv-dvr,dvr-hls-capture',
        'db.sqlite',
        recordings,
      )
      await captureFollower.ready()
      assert.equal(
        db.prepare("SELECT state FROM dvr_recordings WHERE id='capture'").get()?.state,
        'scheduled',
      )
    } finally {
      db.close()
    }
  },
)

test('an HLS capture follower does not accept DVR mutations or compete for capture ownership', () => {
  const env = {
    LANTERN_NATIVE_ROUTES: 'tv-dvr,dvr-hls-capture',
    LANTERN_TV_TUNER_OWNER: 'lanternd',
    LANTERN_RECORDINGS_ROOT: 'fixture-recordings',
  }
  assert.deepEqual(tvOwnership(env), { tuner: 'lanternd', guide: true, capture: true })
  assert.deepEqual(
    tvOwnership({
      ...env,
      LANTERN_IPTV_PROGRAM_SELECTIONS:
        '[{"channelId":"tv-000000000000000000000001","sourceRevision":"23000000000000000000000000000000","programmeId":7}]',
    }),
    { tuner: 'lanternd', guide: true, capture: true },
  )

  assert.throws(
    () => tvOwnership({ ...env, LANTERN_TV_TUNER_OWNER: 'node' }),
    /TV ownership conflict/,
  )
  assert.throws(
    () => tvOwnership({ ...env, LANTERN_NATIVE_ROUTES: 'tv-playback,dvr-hls-capture' }),
    /requires explicit tv-dvr/,
  )
  assert.throws(
    () => tvOwnership({ ...env, LANTERN_RECORDINGS_ROOT: undefined }),
    /configured recordings root/,
  )
  const store = new Store(':memory:', {
    nativeTVGuide: true,
    nativeDVRCapture: true,
    tvTunerOwner: 'lanternd',
  })
  try {
    for (const path of [
      'recordings/channel/schedule',
      'recordings/recording/control',
      'recordings/recording/priority',
      'recordings/recording/metadata',
      'recording-edits/preview',
      'dvr-rules/rule/evaluate',
      'dvr-episodes/rules/previews',
      'manage/tuner-policy/previews',
    ])
      assert.throws(() => checkNodeDVRCaptureRoute(store, path, 'POST'), /owned by lanternd/)
    checkNodeDVRCaptureRoute(store, 'recordings/recording/master.m3u8', 'GET')
    for (const path of [
      'manage/tuner-policy',
      'manage/tuner-policy//',
      'dvr-rules',
      'recording-edits',
      'recording-edits/job',
      'tv/programmes',
      'tv/programmes/channel/airing',
    ]) {
      assert.throws(() => checkNodeDVRCaptureRoute(store, path, 'GET'), /owned by lanternd/)
    }
    startBackgroundJobs(store)
    assert.equal(
      store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='dvr_edit_jobs'"),
      undefined,
    )
  } finally {
    store.close()
  }
})

test('native playback leaves catch-up review rows and viewer state to lanternd', () => {
  const store = new Store(':memory:', {
    nativeTVCatchup: true,
    tvTunerOwner: 'lanternd',
  })
  try {
    assert.throws(() => checkNodeTVCatchupRoute(store), /Live TV catch-up is owned by lanternd/)
    store.options.nativeTVCatchup = false
    checkNodeTVCatchupRoute(store)
  } finally {
    store.close()
  }
})
