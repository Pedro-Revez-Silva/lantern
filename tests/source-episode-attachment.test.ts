import test from 'node:test'
import assert from 'node:assert/strict'
import {
  access,
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JF, LOOSE_EPISODES, migrationFixture } from './helpers/jellyfin-migration.ts'
import { h264Movie } from './helpers/jellyfin-compat-media.ts'
import { Store } from '../src/server/store.ts'
import { scanLibrary } from '../src/server/library.ts'
import { acquireMediaClaim } from '../src/server/media-claims.ts'

type Fixture = Awaited<ReturnType<typeof migrationFixture>>
const LOOSE_SERIES = JF.loose

async function looseFixture(t: Parameters<typeof migrationFixture>[0]) {
  const scratch = await mkdtemp(join(tmpdir(), 'source-attachment-media-'))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const sample = join(scratch, 'sample.mkv')
  h264Movie(sample, 2)
  const f = await migrationFixture(t, { loose: true, media: (path) => copyFile(sample, path) })
  return { f, sample }
}

const loose = (f: Fixture) =>
  f.store.one("SELECT title_id FROM files WHERE path LIKE '%Loose.S01E01.mkv'")!.title_id as string
const looseFile = (f: Fixture, file: string) => join(f.series, 'Loose', 'Season 1', file)

async function review(f: Fixture) {
  const started = await f.call(`${f.base}/migrations`, 'POST', { libraries: ['films', 'series'] })
  assert.equal(started.status, 201, JSON.stringify(started.body))
  return f.drive(started.body.id)
}

async function looseItems(f: Fixture, migrationId: string) {
  const items = (await f.call(`${f.base}/migrations/${migrationId}/items?kind=episode`)).body.items
  return items.filter((i: any) => i.seriesName === 'Loose')
}

const refOf = (items: any[], number: number | null) =>
  items.find((i) => i.episode === number && (number !== null || i.episodeEnd === null)).ref

const preview = (f: Fixture, migrationId: string, refs: string[]) =>
  f.call(`${f.base}/migrations/${migrationId}/attachments/preview`, 'POST', { refs })
const confirm = (f: Fixture, migrationId: string, refs: string[], digest: string) =>
  f.call(`${f.base}/migrations/${migrationId}/attachments`, 'POST', { refs, digest })

const bound = (f: Fixture) =>
  f.store
    .all(
      `SELECT f.id,f.path,f.title_id,e.season,e.number,f.present FROM files f JOIN episodes e ON e.id=f.episode_id
       WHERE f.path LIKE '%/Loose/%' ORDER BY e.season,e.number`,
    )
    .map((r) => [r.path.split('/').pop(), r.title_id, r.season, r.number, r.present])

test('uncatalogued single episodes join their Lantern series through a reviewed batch and stay bound', async (t) => {
  const { f } = await looseFixture(t)
  const title = loose(f)
  f.store.run(
    "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('metadata-loose-2',?,1,2,'Second, from metadata')",
    title,
  )
  await scanLibrary(f.store)
  assert.deepEqual(bound(f), [['Loose.S01E01.mkv', title, 1, 1, 1]])

  const first = await review(f)
  const items = await looseItems(f, first.id)
  assert.deepEqual(
    items.map((i: any) => [i.episode, i.episodeEnd, i.match, i.attachable ?? false]),
    [
      [1, null, 'exact', false],
      [2, null, 'unmatched', true],
      [3, null, 'unmatched', true],
      [4, null, 'unmatched', true],
      [5, 6, 'unmatched', false],
      [null, null, 'unmatched', false],
    ],
  )
  const wanted = [2, 3, 4].map((n) => refOf(items, n))
  const refused = (await preview(f, first.id, [...wanted, refOf(items, 5), refOf(items, null)]))
    .body
  assert.equal(refused.canConfirm, false)
  assert.deepEqual(
    refused.entries.map((e: any) => [
      e.episode,
      e.target?.episodeId ?? null,
      e.target?.creates ?? null,
      e.refusal,
    ]),
    [
      [2, 'metadata-loose-2', false, null],
      [3, `${title}-s1e3`, true, null],
      [4, `${title}-s1e4`, true, null],
      [
        5,
        null,
        null,
        'Jellyfin treats this file as several episodes. Review its boundaries instead.',
      ],
      [
        null,
        null,
        null,
        'Jellyfin gives this item no single season and episode number. Lantern does not guess one.',
      ],
    ],
  )
  const plan = (await preview(f, first.id, wanted)).body
  assert.equal(plan.canConfirm, true, JSON.stringify(plan.entries))
  assert.ok(plan.entries.every((e: any) => e.duration > 0))
  const jellyfinBefore = f.jellyfin.log.length
  const applied = await confirm(f, first.id, wanted, plan.digest)
  assert.equal(applied.status, 200, JSON.stringify(applied.body))
  assert.equal(applied.body.attached.length, 3)
  const again = await confirm(f, first.id, wanted, plan.digest)
  assert.deepEqual(
    [again.status, again.body.alreadyApplied, again.body.id],
    [200, true, applied.body.id],
  )
  const expected = [
    ['Loose.S01E01.mkv', title, 1, 1, 1],
    ['Loose - Pilot Part Two.mkv', title, 1, 2, 1],
    ['S01E03 - Loose.mkv', title, 1, 3, 1],
    ['Loose 004.mkv', title, 1, 4, 1],
  ]
  assert.deepEqual(bound(f), expected)
  assert.equal(
    f.store.one('SELECT id FROM episodes WHERE title_id=? AND season=1 AND number=2', title)!.id,
    'metadata-loose-2',
  )
  assert.deepEqual(
    f.store
      .all(
        'SELECT COUNT(*) n FROM catalogued_file_identities c JOIN source_episode_attachments a ON a.file_id=c.file_id',
      )
      .map((r) => r.n),
    [3],
  )

  const fileId = applied.body.attached[1].fileId
  const playback = await f.call('playback', 'POST', { fileId, mode: 'direct' })
  assert.equal(playback.status, 200, JSON.stringify(playback.body))
  const stream = await f.call(playback.body.url.replace(/^\/api\//, ''))
  assert.equal(stream.status, 200)
  await stream.response.body?.cancel()
  assert.ok(f.jellyfin.log.slice(jellyfinBefore).every((r) => r.method === 'GET'))
  const jellyfinAfterApply = f.jellyfin.log.length
  await f.call('playback', 'POST', { fileId, mode: 'direct' })
  assert.equal(f.jellyfin.log.length, jellyfinAfterApply)

  await scanLibrary(f.store)
  assert.deepEqual(bound(f), expected)
  await appendFile(looseFile(f, 'S01E03 - Loose.mkv'), Buffer.alloc(16))
  await scanLibrary(f.store)
  assert.deepEqual(bound(f), expected)
  f.store.run(
    "INSERT INTO titles (id,name,kind,year) VALUES ('second-loose','Loose','series',2021)",
  )
  await scanLibrary(f.store)
  assert.deepEqual(bound(f), expected)
  await copyFile(looseFile(f, 'Loose.S01E01.mkv'), looseFile(f, 'Loose.S01E09.mkv'))
  await assert.rejects(scanLibrary(f.store), {
    status: 409,
    message: /Ambiguous library match for Loose/,
  })
  assert.equal(f.store.one("SELECT 1 FROM files WHERE path LIKE '%Loose.S01E09.mkv'"), undefined)
  await unlink(looseFile(f, 'Loose.S01E09.mkv'))
  await scanLibrary(f.store)
  assert.deepEqual(bound(f), expected)
  f.store.db.exec('PRAGMA wal_checkpoint(FULL)')
  const reopened = new Store(join(f.root, 'lantern.sqlite'), f.store.options)
  t.after(() => reopened.close())
  await scanLibrary(reopened)
  assert.deepEqual(
    reopened
      .all(
        `SELECT f.path,e.season,e.number FROM files f JOIN episodes e ON e.id=f.episode_id WHERE f.path LIKE '%/Loose/%' ORDER BY e.number`,
      )
      .map((r) => [r.path.split('/').pop(), r.season, r.number]),
    expected.map(([file, , season, number]) => [file, season, number]),
  )

  const consolidate = await f.call('manage/title-consolidations/preview', 'POST', {
    survivorId: f.titles.show,
    absorbedIds: [title],
  })
  assert.equal(consolidate.status, 200, JSON.stringify(consolidate.body))
  assert.ok(
    consolidate.body.conflicts.every((c: any) => c.code !== 'unknown-reference'),
    JSON.stringify(consolidate.body.conflicts),
  )

  const stale = (await f.call(`${f.base}/migrations/${first.id}`)).body
  assert.equal(stale.canConfirm, false)
  assert.match(stale.blockers.join(' '), /Files were added to Lantern from this review/)
  assert.equal((await f.call(`${f.base}/migrations/${first.id}/cancel`, 'POST', {})).status, 200)
  const second = await review(f)
  assert.deepEqual(
    (await looseItems(f, second.id)).map((i: any) => [i.episode, i.match]),
    [
      [1, 'exact'],
      [2, 'exact'],
      [3, 'exact'],
      [4, 'exact'],
      [5, 'unmatched'],
      [null, 'unmatched'],
    ],
  )
})

test('attachment refuses changes, races, foreign paths and occupied episodes without writing', async (t) => {
  const { f, sample } = await looseFixture(t)
  const title = loose(f)
  await copyFile(sample, looseFile(f, 'Loose.S01E07.mkv'))
  f.jellyfin.items.push({
    Id: '000000000000000000000000000001a8',
    Type: 'Episode',
    Name: 'Loose part 7',
    SeriesId: LOOSE_SERIES,
    SeriesName: 'Loose',
    ParentIndexNumber: 1,
    IndexNumber: 7,
    Path: '/media/Shows/Loose/Season 1/Loose.S01E07.mkv',
    ServerId: f.jellyfin.serverId,
  })
  const first = await review(f)
  const scannable = refOf(await looseItems(f, first.id), 7)
  assert.equal(
    (await preview(f, first.id, [scannable])).body.entries[0].refusal,
    'Lantern can number this file from its name. Scan the library and start again.',
  )
  const items = await looseItems(f, first.id)
  const two = refOf(items, 2),
    three = refOf(items, 3),
    four = refOf(items, 4)
  const nothing = () => assert.deepEqual(bound(f).length, 1)

  const plan = (await preview(f, first.id, [two])).body
  await appendFile(looseFile(f, 'Loose - Pilot Part Two.mkv'), Buffer.alloc(8))
  const changed = await confirm(f, first.id, [two], plan.digest)
  assert.equal(changed.status, 409)
  nothing()

  const sourcePlan = (await preview(f, first.id, [three])).body
  const item = f.jellyfin.items.find((i) => i.Id === LOOSE_EPISODES[2].id)!
  item.Name = 'Renamed in Jellyfin'
  const sourceChanged = await confirm(f, first.id, [three], sourcePlan.digest)
  assert.equal(sourceChanged.status, 409)
  assert.deepEqual(
    (await preview(f, first.id, [three])).body.entries[0].refusal,
    'This item changed in Jellyfin after the review. Start a new migration.',
  )
  nothing()

  await unlink(looseFile(f, 'Loose 004.mkv'))
  await symlink(sample, looseFile(f, 'Loose 004.mkv'))
  assert.equal(
    (await preview(f, first.id, [four])).body.entries[0].refusal,
    'The file is missing, not a regular file, or a link. Nothing is attached.',
  )

  f.store.run(
    "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('taken-loose-2',?,1,2,'Taken')",
    title,
  )
  f.store.run(
    "INSERT INTO files (id,title_id,episode_id,path,mime,present,source,library_id) VALUES ('other-version',?,'taken-loose-2','/elsewhere/other.mkv','video/x-matroska',1,'library','series')",
    title,
  )
  assert.equal(
    (await preview(f, first.id, [two])).body.entries[0].refusal,
    'That Lantern episode already has a file. Adding another version is a separate review.',
  )
  f.store.run("DELETE FROM files WHERE id='other-version'")

  assert.equal(
    (
      await f.call(`${f.base}/migrations/${first.id}/attachments/preview`, 'POST', {
        refs: Array.from({ length: 26 }, (_, i) => i.toString(16).padStart(32, '0')),
      })
    ).status,
    400,
  )
  const member = await f.session(f.accountId, f.member)
  assert.equal(
    (
      await f.callAs(
        member,
        f.member,
        `${f.base}/migrations/${first.id}/attachments/preview`,
        'POST',
        { refs: [two] },
      )
    ).status,
    403,
  )
  nothing()
})

test('a Jellyfin series whose files belong to more than one Lantern series attaches nothing', async (t) => {
  const { f, sample } = await looseFixture(t)
  await mkdir(join(f.series, 'Other Show', 'Season 2'), { recursive: true })
  await copyFile(sample, join(f.series, 'Other Show', 'Season 2', 'Other.Show.S02E01.mkv'))
  await scanLibrary(f.store)
  f.jellyfin.items.push({
    Id: '000000000000000000000000000001a9',
    Type: 'Episode',
    Name: 'Borrowed',
    SeriesId: LOOSE_SERIES,
    SeriesName: 'Loose',
    ParentIndexNumber: 2,
    IndexNumber: 1,
    Path: '/media/Shows/Other Show/Season 2/Other.Show.S02E01.mkv',
    ServerId: f.jellyfin.serverId,
    MediaSources: [{ Id: '000000000000000000000000000001a9', MediaStreams: [] }],
  })
  const first = await review(f)
  const plan = (await preview(f, first.id, [refOf(await looseItems(f, first.id), 2)])).body
  assert.deepEqual(
    [plan.canConfirm, plan.entries[0].refusal],
    [
      false,
      'Jellyfin’s series does not match exactly one Lantern series through files both hold. Consolidate it, or attach after its first episode is catalogued.',
    ],
  )
  assert.equal(f.store.one("SELECT COUNT(*) n FROM files WHERE path LIKE '%/Loose/%'")!.n, 1)
})

test('several batches from one review attach in turn, retries are safe, and one fresh migration then matches them all', async (t) => {
  const { f } = await looseFixture(t)
  const title = loose(f)
  const first = await review(f)
  const items = await looseItems(f, first.id)
  const batchOne = [refOf(items, 2)],
    batchTwo = [refOf(items, 3), refOf(items, 4)]

  const planOne = (await preview(f, first.id, batchOne)).body
  const one = await confirm(f, first.id, batchOne, planOne.digest)
  assert.equal(one.status, 200, JSON.stringify(one.body))
  const blocked = (await f.call(`${f.base}/migrations/${first.id}`)).body
  assert.equal(blocked.state, 'review')
  assert.equal(blocked.canConfirm, false)
  assert.match(blocked.blockers.join(' '), /Files were added to Lantern from this review/)
  const refused = await f.call(`${f.base}/migrations/${first.id}/confirm`, 'POST', {
    digest: blocked.digest,
    acknowledge: true,
  })
  assert.equal(refused.status, 409)

  const planTwo = (await preview(f, first.id, batchTwo)).body
  assert.equal(planTwo.canConfirm, true, JSON.stringify(planTwo.entries))
  const two = await confirm(f, first.id, batchTwo, planTwo.digest)
  assert.equal(two.status, 200, JSON.stringify(two.body))
  assert.notEqual(two.body.id, one.body.id)

  const retry = await confirm(f, first.id, batchOne, planOne.digest)
  assert.deepEqual(
    [retry.status, retry.body.alreadyApplied, retry.body.id],
    [200, true, one.body.id],
  )
  const again = (await preview(f, first.id, batchOne)).body
  assert.equal(
    again.entries[0].refusal,
    'That Lantern episode already has a file. Adding another version is a separate review.',
  )
  assert.deepEqual(
    bound(f).map(([file, owner, season, number]) => [file, owner === title, season, number]),
    [
      ['Loose.S01E01.mkv', true, 1, 1],
      ['Loose - Pilot Part Two.mkv', true, 1, 2],
      ['S01E03 - Loose.mkv', true, 1, 3],
      ['Loose 004.mkv', true, 1, 4],
    ],
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM source_episode_attachment_batches')!.n, 2)

  assert.equal((await f.call(`${f.base}/migrations/${first.id}/cancel`, 'POST', {})).status, 200)
  const fresh = await review(f)
  assert.equal(fresh.canConfirm, true, JSON.stringify(fresh.blockers))
  assert.deepEqual(
    (await looseItems(f, fresh.id))
      .filter((i: any) => i.match === 'exact')
      .map((i: any) => i.episode),
    [1, 2, 3, 4],
  )
})

test('invalid source items, changed series proof and lifecycle work refuse attachment without writing', async (t) => {
  const { f } = await looseFixture(t)
  f.jellyfin.items.find((i) => i.Id === LOOSE_EPISODES[1].id)!.ServerId =
    'ffffffffffffffffffffffffffffffff'
  const first = await review(f)
  const items = await looseItems(f, first.id)
  assert.equal(items.find((i: any) => i.episode === 2).attachable ?? false, false)
  assert.equal(
    (await preview(f, first.id, [refOf(items, 2)])).body.entries[0].refusal,
    'Jellyfin’s answer for this item was incomplete. Nothing is attached.',
  )

  const three = [refOf(items, 3)]
  const claim = acquireMediaClaim(f.store, 'lifecycle', [{ kind: 'library', id: 'series' }])
  try {
    assert.equal((await preview(f, first.id, three)).status, 409)
  } finally {
    claim.release()
  }

  const planned = (await preview(f, first.id, three)).body
  assert.equal(planned.canConfirm, true, JSON.stringify(planned.entries))
  const anchor = f.store.one("SELECT * FROM files WHERE path LIKE '%Loose.S01E01.mkv'")!
  const target = f.store.one(
    'SELECT * FROM episodes WHERE title_id=? ORDER BY number LIMIT 1',
    f.titles.show,
  )!
  const binding = await f.call('manage/file-bindings/previews', 'POST', {
    fileId: anchor.id,
    expectedRevision: 0,
    targetTitleId: target.title_id,
    targetEpisodeId: target.id,
  })
  assert.equal(binding.status, 201, JSON.stringify(binding.body))
  const corrected = await f.call(
    `manage/file-bindings/previews/${binding.body.id}/confirm`,
    'POST',
    {
      digest: binding.body.digest,
      acknowledge: true,
    },
  )
  assert.equal(corrected.status, 200, JSON.stringify(corrected.body))
  const stale = await confirm(f, first.id, three, planned.digest)
  assert.equal(stale.status, 409)
  assert.equal(
    (await preview(f, first.id, three)).body.entries[0].refusal,
    'The files that prove this series changed in Lantern after the review. Start a new migration.',
  )
  assert.deepEqual(
    bound(f).map(([file]) => file),
    ['Loose.S01E01.mkv'],
  )
})

test('a library scan that is running refuses an attachment, which then succeeds after it', async (t) => {
  const { f } = await looseFixture(t)
  const first = await review(f)
  const refs = [refOf(await looseItems(f, first.id), 2)]
  const planned = (await preview(f, first.id, refs)).body
  const gate = join(f.root, 'probe-gate'),
    release = join(f.root, 'probe-release'),
    bin = join(f.root, 'bin')
  await mkdir(bin)
  const slow = join(f.series, 'Show One', 'Season 1', 'Show.One.S01E01.mkv')
  await appendFile(slow, Buffer.alloc(8))
  await writeFile(
    join(bin, 'ffprobe'),
    `#!/bin/sh
for last; do :; done
if [ "$last" = '${slow}' ]; then
  : > '${gate}'
  i=0
  while [ ! -e '${release}' ] && [ $i -lt 800 ]; do sleep 0.01; i=$((i + 1)); done
fi
exec /usr/bin/ffprobe "$@"
`,
    { mode: 0o700 },
  )
  const path = process.env.PATH
  process.env.PATH = `${bin}:${path}`
  let scan: Promise<unknown> | undefined
  try {
    scan = scanLibrary(f.store, { libraryId: 'series' })
    let paused = false
    for (let i = 0; i < 500 && !paused; i++) {
      paused = await access(gate).then(
        () => true,
        () => false,
      )
      if (!paused) await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(paused, true)
    const refused = await confirm(f, first.id, refs, planned.digest)
    assert.deepEqual(
      [refused.status, refused.body.error],
      [409, 'A library scan is running. Add these files after it finishes.'],
    )
    await writeFile(release, 'go')
    await scan
  } finally {
    await writeFile(release, 'go')
    await scan?.catch(() => {})
    process.env.PATH = path
  }
  assert.equal(bound(f).length, 1)
  const again = (await preview(f, first.id, refs)).body
  const added = await confirm(f, first.id, refs, again.digest)
  assert.equal(added.status, 200, JSON.stringify(added.body))
  await scanLibrary(f.store)
  assert.equal(
    f.store.one('SELECT present FROM files WHERE id=?', added.body.attached[0].fileId)!.present,
    1,
  )
})
