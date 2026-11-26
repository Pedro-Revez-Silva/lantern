import { test } from 'node:test'
import assert from 'node:assert/strict'
import { id } from '../src/server/store.ts'
import { saveSeriesSource } from '../src/server/series-matching.ts'
import { updateAcquisitionPolicy } from '../src/server/acquisition-policy.ts'
import { mediaVersions } from '../src/server/media-versions.ts'
import { combinedFixture, register, sha256 } from './helpers/combined-episodes.ts'
import { attempt, qualityIntent, upgradeFixture, work } from './helpers/acquisition-upgrades.ts'

const HD = { size: '1920x1080', color: 'blue', frequency: 880 }

/** Reviewed ranges (combined-episodes fixture) plus the loopback acquisition services. */
async function episodes(t: Parameters<typeof combinedFixture>[0]) {
  const services = await upgradeFixture(t)
  const c = await combinedFixture(t)
  const { receipt } = await register(c)
  Object.assign(c.store.options, services.storeOptions)
  c.store.run("UPDATE titles SET year=2020 WHERE id='show'")
  const show = () => c.store.one("SELECT * FROM titles WHERE id='show'")!
  saveSeriesSource(c.store, show(), c.ownerId, {
    kind: 'prowlarr',
    indexerId: 7,
    group: '',
    name: 'Synthetic numbering',
    mode: 'native',
    evidence: 'Reviewed: this indexer uses native numbering.',
  })
  updateAcquisitionPolicy(c.store, show(), {
    audioMode: 'auto',
    originalLanguage: 'en',
    minHeight: 0,
    maxHeight: null,
    note: '',
  })
  c.store.run(
    "INSERT INTO settings (key,value) VALUES ('automation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    JSON.stringify({
      acquisition: true,
      library: false,
      iptv: false,
      searchMinutes: 30,
      libraryMinutes: 60,
      iptvMinutes: 360,
      actorId: c.ownerId,
      revision: id(),
    }),
  )
  const confirm = async (episodeId: string, intent = qualityIntent(1080)) => {
    const review = await c.json<Record<string, any>>(
      'POST',
      'manage/acquisition-upgrades/reviews',
      { titleId: 'show', episodeId, intent },
      201,
    )
    await c.json('POST', `manage/acquisition-upgrades/reviews/${review.id}/confirm`, {
      digest: review.digest,
      acknowledge: true,
    })
    return review
  }
  return { services, c, receipt, confirm }
}

test('an exact episode whose default is a reviewed range is upgraded; the range, its neighbours and the source stay', async (t) => {
  const { services, c, receipt, confirm } = await episodes(t)
  const before = {
    source: await sha256(c.source.path),
    segments: JSON.stringify(c.store.all('SELECT * FROM episode_file_segments ORDER BY rowid')),
    e2: mediaVersions(c.store, c.owner(), 'show', 'show-e2').defaultVersionKey,
  }
  // Status pages only native episodes with catalogued media.
  const status = await c.json<Record<string, any>>(
    'GET',
    'manage/acquisition-upgrades/titles/show?limit=1',
  )
  assert.equal(status.items.length, 1)
  assert.ok(status.nextCursor)
  const review = await confirm('show-e1')
  assert.equal(review.current.sourceKind, 'segment')
  // Season packs and other episodes are never upgrade candidates.
  services.offer('Show 2020 S01 English 1080p')
  services.offer('Show 2020 S01E02 English 1080p')
  services.offer('Show 2020 S01E01 English 1080p', 'hybrid', 'Show.2020.S01E01.1080p.mp4')
  await work(c.store, 3)
  assert.equal(services.state.adds.length, 1)
  assert.equal(attempt(c.store)!.release, 'Show 2020 S01E01 English 1080p')
  assert.equal(services.state.searches[0].get('query'), 'Show 2020 S01')
  await services.finish(services.state.torrents[0], HD)
  await work(c.store, 3)
  const promotion = c.store.one('SELECT * FROM media_default_promotions')!
  assert.equal(promotion.episode_id, 'show-e1')
  assert.equal(promotion.from_file_id, null)
  assert.equal(
    promotion.from_version_key,
    `segment:${receipt.segments.find((s) => s.episodeId === 'show-e1')!.segmentId}`,
  )
  const e1 = mediaVersions(c.store, c.owner(), 'show', 'show-e1')
  assert.equal(e1.defaultFileId, promotion.to_file_id)
  assert.ok(
    e1.versions.some((v) => v.sourceKind === 'segment'),
    'the reviewed range is still a version',
  )
  assert.equal(mediaVersions(c.store, c.owner(), 'show', 'show-e2').defaultVersionKey, before.e2)
  assert.equal(await sha256(c.source.path), before.source)
  assert.equal(
    JSON.stringify(c.store.all('SELECT * FROM episode_file_segments ORDER BY rowid')),
    before.segments,
  )
  assert.equal(
    c.store.one('SELECT episode_id FROM files WHERE id=?', promotion.to_file_id)!.episode_id,
    'show-e1',
  )
  // The import recorded reviewed numbering provenance for the new file only.
  assert.equal(
    c.store.one(
      'SELECT episode_id FROM file_episode_sources WHERE file_id=?',
      promotion.to_file_id,
    )!.episode_id,
    'show-e1',
  )
})

test('a combined container is never imported as one episode because an upgrade asked for it', async (t) => {
  const { services, c, confirm } = await episodes(t)
  await confirm('show-e3')
  services.offer('Show 2020 S01E03 English 1080p', 'v1', 'Show.2020.S01E03E04.1080p.mp4')
  await work(c.store, 3)
  assert.equal(services.state.adds.length, 1)
  await services.finish(services.state.torrents[0], HD)
  await work(c.store, 3)
  const a = attempt(c.store)!
  assert.equal(a.state, 'refused', a.message)
  assert.match(a.message, /Combined or other-episode files are never imported/)
  assert.equal(c.store.one('SELECT COUNT(*) n FROM media_default_promotions')!.n, 0)
  assert.equal(c.store.one("SELECT COUNT(*) n FROM files WHERE episode_id='show-e3'")!.n, 1)
})
