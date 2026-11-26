/**
 * Writes real joined-episode replies (docs/episode-parts.md) for the Android
 * JVM tests: `app/src/test/resources/contract/{versions,session,title}-parts.json`.
 * Every reply comes from the production `handleRequest` over SQLite with
 * generated, scanned media and a reviewed registration. The exact media URL in
 * the session sample is fetched and every cut decoded, proving which pictures
 * the URL Android would open carries. No device token, cookie, password or PIN
 * is written (asserted before saving).
 *
 *   cd <owned scratch> && node --experimental-strip-types <repo>/clients/android/fixtures/parts-samples.mts [evidence.json]
 */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const repo = resolve(import.meta.dirname, '..', '..', '..')
const { partsFixture, partsVideo, frameIds, cut } = await import(
  join(repo, 'tests/helpers/episode-parts.ts')
)
const cleanups: (() => Promise<void> | void)[] = []
try {
  const f = await partsFixture({
    after: (fn: () => Promise<void> | void) => cleanups.push(fn),
  } as never)
  const a = await partsVideo(join(f.shows, 'a', 'Gamma S01E03.mp4'), {
    frames: 36,
    rate: '12',
    base: 0,
  })
  const b = await partsVideo(join(f.shows, 'b', 'Gamma S01E03.mp4'), {
    frames: 60,
    rate: '12',
    base: 2000,
    audio: [660],
  })
  await f.rescan()
  const rows = [a, b].map((v) => f.episodeOf(v.path))
  const reg = await f.register(
    rows[0].title_id,
    rows[0].episode_id,
    rows.map((r) => r.id),
    { audio: [{ members: [1, 1] }] },
  )
  const versions = await f.versions(rows[0].title_id, rows[0].episode_id)
  const title = (await f.call(`titles/${rows[0].title_id}`)).body
  const session = await f.open(rows[0].title_id, rows[0].episode_id, versions.versions[0])
  // Exact URLs of this sample: every cut decodes to the reviewed 96 pictures.
  const level = session.levels.at(-1).id
  const master = await f.fetchBytes(session.url)
  assert.equal(master.status, 200)
  const dir = join(f.root, 'android-samples')
  await mkdir(dir, { recursive: true })
  const pictures: number[] = []
  for (let i = 0; i < 2; i++)
    pictures.push(...(await frameIds(await cut(f, session, level, i, dir))))
  assert.deepEqual(pictures, [
    ...Array.from({ length: 36 }, (_, i) => i),
    ...Array.from({ length: 60 }, (_, i) => 2000 + i),
  ])
  const out = join(repo, 'clients/android/app/src/test/resources/contract')
  const samples = { 'versions-parts': versions, 'session-parts': session, 'title-parts': title }
  for (const [name, value] of Object.entries(samples)) {
    const text = JSON.stringify(value, null, 2)
    assert.ok(
      !text.includes(f.raw) &&
        !text.includes(f.device) &&
        !/lantern_device|password|pin/i.test(text),
    )
    await writeFile(join(out, `${name}.json`), text + '\n')
  }
  const evidence = process.argv[2]
  if (evidence)
    await writeFile(
      evidence,
      JSON.stringify(
        {
          partsAndroidSamples: true,
          partsId: reg.receipt.partsId,
          url: session.url.replace(/\?.*/, ''),
          decodedPictures: pictures.length,
          files: Object.keys(samples),
        },
        null,
        2,
      ) + '\n',
    )
  console.log(JSON.stringify({ partsAndroidSamples: true, decodedPictures: pictures.length }))
} finally {
  for (const fn of cleanups.reverse()) await fn()
}
