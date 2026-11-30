/**
 * Reviewed TMDB attachment of one local series. Every request goes through the
 * production `handleRequest` against on-disk SQLite and a loopback synthetic
 * TMDB server. Assertions compare small facts and hashes, not whole objects.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/server/store.ts'
import {
  attachAccount,
  createAccount,
  profiles,
  selectProfile,
  requestDetails,
  titleDto,
  titleRow,
} from '../src/server/domain.ts'
import { digest, id } from '../src/server/store.ts'
import { handleRequest } from '../src/server/http.ts'
import { importMetadata, loadSeason } from '../src/server/metadata.ts'
import { automaticAcquisition } from '../src/server/automatic-acquisition.ts'
import { createHistoryPreview } from '../src/server/history-import.ts'
import { HISTORY_SNAPSHOT_FORMAT } from '../src/lib/history-import.ts'
import { saveSeriesSource } from '../src/server/series-matching.ts'
import {
  TOKEN,
  attachmentFixture,
  call,
  confirm,
  decisions,
  fileBytes,
  nativeIdentity,
  prepare,
  protectedState,
  type AttachmentFixture,
} from './helpers/metadata-attachment.ts'

const EVIDENCE = 'Compared each episode synopsis and runtime with the provider listing.'
const count = (f: AttachmentFixture, sql: string, ...args: string[]) =>
  Number(f.store.one(sql, ...args)!.n)
const attachmentRows = (f: AttachmentFixture) =>
  f.store.one("SELECT 1 FROM sqlite_master WHERE name='metadata_attachments'")
    ? count(f, 'SELECT COUNT(*) n FROM metadata_attachments')
    : 0
/** Nothing outside the review table changed. */
function unchanged(
  f: AttachmentFixture,
  before: { state: unknown; identity: string; names: string },
) {
  assert.deepEqual(protectedState(f.store), before.state)
  assert.equal(nativeIdentity(f.store, f.titleId), before.identity)
  assert.equal(names(f), before.names)
  assert.equal(count(f, 'SELECT COUNT(*) n FROM title_metadata WHERE title_id=?', f.titleId), 0)
  assert.equal(attachmentRows(f), 0)
}
const names = (f: AttachmentFixture) =>
  JSON.stringify(
    f.store.all('SELECT id,name FROM episodes WHERE title_id=? ORDER BY id', f.titleId),
  ) +
  JSON.stringify(
    f.store.one(
      'SELECT overview,genres,poster,backdrop,external_ids FROM titles WHERE id=?',
      f.titleId,
    ),
  )
const snapshot = (f: AttachmentFixture) => ({
  state: protectedState(f.store),
  identity: nativeIdentity(f.store, f.titleId),
  names: names(f),
})

test('facts and review write nothing; confirming attaches exact links and preserves native identity, files and personal state', async (t) => {
  const f = await attachmentFixture(t)
  const before = snapshot(f)
  const bytes = await fileBytes(f.media)
  const viewer = titleDto(f.store, f.pedro, titleRow(f.store, f.pedro, f.titleId))

  // The ordinary import still refuses a local-numbered series.
  const ordinary = await call(f, 'metadata/import', 'POST', {
    kind: 'series',
    providerId: 500,
    targetId: f.titleId,
  })
  assert.equal(ordinary.status, 409)
  assert.match(ordinary.body.error, /local episode numbering/)

  const context = await call(f, `metadata-attachment/titles/${f.titleId}`)
  assert.equal(context.status, 200)
  assert.equal(context.body.eligible, true)
  assert.equal(context.body.episodes.length, 3)
  assert.equal(context.body.attachment, null)
  const { facts, preview } = await prepare(f)
  assert.equal(facts.status, 200, facts.text)
  assert.equal(facts.body.episodeCount, 5)
  assert.deepEqual(
    facts.body.seasons.map((s: { number: number }) => s.number),
    [1, 2],
  )
  assert.equal(preview.status, 201, preview.text)
  // Full before/after facts; native name, year and classification are kept.
  const review = preview.body
  assert.equal(review.before.providerId, null)
  assert.equal(review.after.providerId, 500)
  assert.equal(review.after.name, 'Local Saga')
  assert.equal(review.after.ageRating, 12)
  assert.equal(review.provider.certification.label, 'M/16')
  assert.deepEqual(review.after.genres, ['Animation', 'Drama'])
  assert.equal(review.after.imdb, 'tt0000500')
  assert.equal(review.links.length, 3)
  const third = review.links.find((l: { providerEpisode: number }) => l.providerEpisode === 3)
  assert.deepEqual(
    [third.episode.id, third.episode.season, third.episode.number, third.episode.nameAfter],
    [f.native.s2e1, 2, 1, 'Return'],
  )
  assert.equal(review.unlinked.length, 2)
  assert.equal(review.nativeOnly.length, 0)
  assert.equal(review.effects.seasonLoadingPaused, true)
  assert.equal(review.effects.libraryRuleNeeded, true)
  assert.equal(review.effects.activeRequests, 1)
  for (const text of [context.text, facts.text, preview.text]) {
    assert.equal(text.includes(TOKEN), false)
    assert.equal(text.includes(f.root), false)
    assert.equal(text.includes('127.0.0.1'), false)
  }
  unchanged(f, before)

  const receipt = await confirm(f, review)
  assert.equal(receipt.status, 200, receipt.text)
  assert.equal(receipt.body.replayed, false)
  assert.deepEqual(
    [receipt.body.linked, receipt.body.unlinked, receipt.body.current.attached],
    [3, 2, true],
  )
  assert.equal(receipt.body.current.superseded, false)

  // Native identity, numbering, files, bytes and every personal table are unchanged.
  assert.equal(nativeIdentity(f.store, f.titleId), before.identity)
  assert.deepEqual(protectedState(f.store), before.state)
  assert.equal(await fileBytes(f.media), bytes)
  const title = titleDto(f.store, f.pedro, titleRow(f.store, f.pedro, f.titleId))
  assert.equal(title.metadata!.providerId, 500)
  assert.equal(title.name, 'Local Saga')
  assert.equal(title.ageRating, 12)
  assert.deepEqual(
    title.episodes.map((e) => [e.id, e.season, e.number, e.name]),
    [
      [f.native.s1e1, 1, 1, 'Arrival'],
      [f.native.s1e2, 1, 2, 'Departure'],
      [f.native.s2e1, 2, 1, 'Return'],
    ],
  )
  assert.deepEqual(
    title.seasons.map((s) => [s.number, s.episodeCount, s.loaded]),
    [
      [1, 2, true],
      [2, 1, true],
    ],
    'native seasons; provider season 2 is not invented',
  )
  for (const field of [
    'playEpisodeId',
    'playbackAction',
    'requestAvailability',
    'available',
  ] as const)
    assert.equal(title[field], viewer[field], field)
  assert.deepEqual(
    title.episodes.map((e) => [e.fileId, e.position, e.completed, e.subtitles.length]),
    viewer.episodes.map((e) => [e.fileId, e.position, e.completed, e.subtitles.length]),
  )
  assert.deepEqual(requestDetails(f.store, f.pedro, f.titleId).seasons, [2])
  assert.equal(count(f, 'SELECT COUNT(*) n FROM title_seasons WHERE title_id=?', f.titleId), 0)

  const after = await call(f, `metadata-attachment/titles/${f.titleId}`)
  assert.equal(after.body.eligible, false)
  assert.equal(after.body.attachment.providerId, 500)
  assert.equal(after.body.attachment.links.length, 5)
  assert.equal(
    after.body.attachment.links.filter((l: { episodeId: string | null }) => !l.episodeId).length,
    2,
  )
  assert.equal(after.text.includes(TOKEN), false)
})

test('refresh, season loading and background acquisition keep the reviewed identity and native order', async (t) => {
  const f = await attachmentFixture(t)
  const { preview } = await prepare(f)
  assert.equal((await confirm(f, preview.body)).status, 200)
  const identity = nativeIdentity(f.store, f.titleId)
  const episodeNames = names(f).slice(0, names(f).indexOf(']') + 1)

  f.provider.catalogue.get(500)!.details.overview = 'Updated provider overview.'
  f.provider.catalogue.get(500)!.details.name = 'Renamed Provider Saga'
  f.provider.catalogue.get(500)!.details.tagline = 'Updated provider tagline.'
  f.provider.catalogue.get(500)!.details.poster_path = '/updated-poster.jpg'
  f.provider.catalogue.get(500)!.details.content_ratings = {
    results: [{ iso_3166_1: 'PT', rating: 'M/6' }],
  }
  // Another language bypasses the provider cache, so the refresh reads the new facts.
  f.store.options.metadataLanguage = 'pt'
  const refreshed = await call(f, 'metadata/import', 'POST', {
    kind: 'series',
    providerId: 500,
    targetId: f.titleId,
  })
  assert.equal(refreshed.status, 200, refreshed.text)
  assert.deepEqual(
    [refreshed.body.name, refreshed.body.overview, refreshed.body.poster, refreshed.body.ageRating],
    ['Local Saga', preview.body.after.overview, preview.body.after.poster.previewUrl, 12],
  )
  assert.equal(refreshed.body.metadata.tagline, 'Updated provider tagline.')
  assert.equal(count(f, 'SELECT COUNT(*) n FROM title_overrides WHERE title_id=?', f.titleId), 0)
  assert.equal(count(f, 'SELECT COUNT(*) n FROM title_seasons WHERE title_id=?', f.titleId), 0)
  // Discovery import of the same provider id resolves to the attached title, never a duplicate.
  const discovered = await importMetadata(f.store, f.pedro, 'series', 500)
  assert.equal(discovered.id, f.titleId)
  assert.equal(
    count(f, "SELECT COUNT(*) n FROM titles WHERE kind='series' AND name LIKE '%Saga%'"),
    2,
  )

  // Explicit season loading refuses truthfully and contacts nobody.
  const calls = f.provider.calls.length
  for (const season of [1, 2]) {
    const loaded = await call(f, `metadata/${f.titleId}/seasons/${season}`, 'POST')
    assert.equal(loaded.status, 409)
    assert.match(loaded.body.error, /reviewed episode attachment/)
  }
  await assert.rejects(loadSeason(f.store, f.pedro, f.titleId, 1), /reviewed episode attachment/)
  assert.equal(f.provider.calls.length, calls)

  // Background acquisition does not load provider seasons for an attached series,
  // even when a provider season summary claims more episodes than Lantern has.
  f.store.options.allowDemoAcquisition = true
  f.store.run(
    "INSERT INTO title_seasons (title_id,number,name,episode_count) VALUES (?,2,'Provider season 2',2)",
    f.titleId,
  )
  const outcome = await automaticAcquisition(f.store, f.pedro, f.titleId, {})
  f.store.run('DELETE FROM title_seasons WHERE title_id=?', f.titleId)
  assert.equal(f.provider.calls.length, calls)
  assert.notEqual(outcome.message, 'Loading native episode metadata for the approved season scope.')
  assert.equal(nativeIdentity(f.store, f.titleId), identity)
  assert.equal(names(f).slice(0, names(f).indexOf(']') + 1), episodeNames)
  assert.equal(count(f, 'SELECT COUNT(*) n FROM episodes WHERE title_id=?', f.titleId), 3)

  // Restart: the reviewed mode, mappings and refusals persist.
  f.store.close()
  const reopened = new Store(f.dbPath, { ...f.store.options })
  t.after(() => reopened.close())
  await assert.rejects(loadSeason(reopened, f.pedro, f.titleId, 1), /reviewed episode attachment/)
  assert.equal(Number(reopened.one('SELECT COUNT(*) n FROM metadata_attachment_episodes')!.n), 5)
})

test('attached-series history needs an explicit source-item episode decision', async (t) => {
  const f = await attachmentFixture(t)
  const { preview } = await prepare(f)
  assert.equal((await confirm(f, preview.body)).status, 200)
  const now = Date.now()
  const item = (key: string, season: number, episode: number) => ({
    key,
    type: 'episode',
    name: key,
    series: { name: 'Provider Saga', providerIds: { tmdb: '500' } },
    season,
    episode,
    runtimeTicks: 600 * 10_000_000,
    userData: { played: true, playCount: 1, positionTicks: 0, favorite: false, lastPlayedAt: null },
  })
  // History import is for native (non-demo) households.
  const account = await createAccount(f.store, 'native-owner', 'public-attachment-fixture', 'Home')
  const device = digest(id() + id())
  f.store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(f.store, device, account)
  const owner = profiles(f.store, device).find((p) => p.isManager)!
  const result = createHistoryPreview(
    f.store,
    owner,
    {
      sourceUser: 'pedro',
      snapshot: {
        format: HISTORY_SNAPSHOT_FORMAT,
        source: {
          kind: 'jellyfin',
          server: 'jf',
          user: 'pedro',
          exportedAt: new Date(now - 1000).toISOString(),
        },
        items: [
          item('p-s1e1', 1, 1),
          item('p-s1e3', 1, 3),
          item('p-s2e1', 2, 1),
          item('p-s3e1', 3, 1),
        ],
      },
    },
    now,
  )
  const entry = (name: string) => result.entries.find((e) => e.sourceName === name)!
  for (const key of ['p-s1e1', 'p-s1e3', 'p-s2e1', 'p-s3e1']) {
    assert.equal(entry(key).status, 'review')
    assert.equal(entry(key).target, null)
    assert.match(entry(key).reason, /provider order.*changed/)
  }
})

test('stale native list, provider facts, title state, sources, configuration, expiry and digest refuse with no writes', async (t) => {
  const f = await attachmentFixture(t)
  const base = await prepare(f)
  // A preview against an outdated native list.
  f.store.run('UPDATE episodes SET name=? WHERE id=?', 'Locally renamed', f.native.s1e2)
  const before = snapshot(f)
  const stale = await call(f, `metadata-attachment/titles/${f.titleId}/previews`, 'POST', {
    providerId: 500,
    providerDigest: base.facts.body.providerDigest,
    nativeRevision: base.context.body.nativeRevision,
    ...decisions(f),
    evidence: EVIDENCE,
  })
  assert.equal(stale.status, 409)
  assert.match(stale.body.error, /native episode list changed/)
  // A preview against provider facts that changed.
  const fresh = await call(f, `metadata-attachment/titles/${f.titleId}`)
  const wrong = await call(f, `metadata-attachment/titles/${f.titleId}/previews`, 'POST', {
    providerId: 500,
    providerDigest: 'a'.repeat(64),
    nativeRevision: fresh.body.nativeRevision,
    ...decisions(f),
    evidence: EVIDENCE,
  })
  assert.equal(wrong.status, 409)
  assert.match(wrong.body.error, /provider facts changed/)
  unchanged(f, before)

  // Each change between review and confirm refuses the confirmation.
  const cases: [string, (f: AttachmentFixture) => void, RegExp, number?][] = [
    [
      'native list',
      (f) => f.store.run('UPDATE episodes SET name=? WHERE id=?', 'Again', f.native.s2e1),
      /native episode list changed/,
    ],
    [
      'classification',
      (f) => f.store.run('UPDATE titles SET age_rating=14 WHERE id=?', f.titleId),
      /series changed/,
    ],
    [
      'source numbering',
      (f) =>
        saveSeriesSource(f.store, titleRow(f.store, f.pedro, f.titleId), f.pedro.id, {
          kind: 'library',
          indexerId: 0,
          group: '',
          name: 'Local files',
          mode: 'native',
          evidence: 'Files use native numbering.',
        }),
      /source numbering changed/,
    ],
    ['configuration', (f) => (f.store.options.metadataCountry = 'US'), /configuration changed/],
    ['digest', () => {}, /does not match/],
    ['expiry', () => {}, /expired/],
  ]
  for (const [name, change, expected] of cases) {
    const { preview } = await prepare(f)
    assert.equal(preview.status, 201, `${name}: ${preview.text}`)
    change(f)
    const state = snapshot(f)
    const response =
      name === 'digest'
        ? await call(
            f,
            `metadata-attachment/titles/${f.titleId}/previews/${preview.body.id}/confirm`,
            'POST',
            {
              digest: 'b'.repeat(64),
              acknowledge: true,
            },
          )
        : name === 'expiry'
          ? (f.store.run(
              'UPDATE metadata_attachment_previews SET expires_at=1 WHERE id=?',
              preview.body.id,
            ),
            await confirm(f, preview.body))
          : await confirm(f, preview.body)
    assert.equal(response.status, 409, `${name}: ${response.text}`)
    assert.match(response.body.error, expected, name)
    unchanged(f, state)
    f.store.options.metadataCountry = undefined
  }
  // Acknowledgement is required.
  const { preview } = await prepare(f)
  const unacknowledged = await call(
    f,
    `metadata-attachment/titles/${f.titleId}/previews/${preview.body.id}/confirm`,
    'POST',
    { digest: preview.body.digest },
  )
  assert.equal(unacknowledged.status, 400)
  assert.equal(attachmentRows(f), 0)
})

test('one-to-one decisions, provider ownership and eligibility refuse duplicates, guesses and replacements', async (t) => {
  const f = await attachmentFixture(t)
  const before = snapshot(f)
  const { links, unlinked } = decisions(f)
  const refusals: [string, Record<string, unknown>, number, RegExp][] = [
    [
      'duplicate native target',
      { links: [links[0], { ...links[1], episodeId: f.native.s1e1 }, links[2]] },
      409,
      /only one provider episode/,
    ],
    [
      'duplicate decision',
      { links, unlinked: [...unlinked, { season: 1, episode: 1 }] },
      400,
      /once/,
    ],
    [
      'incomplete decisions',
      { links, unlinked: unlinked.slice(0, 1) },
      400,
      /Decide every provider episode/,
    ],
    [
      'cross-title target',
      {
        links: [
          links[0],
          links[1],
          {
            ...links[2],
            episodeId: f.store.one('SELECT id FROM episodes WHERE title_id=?', f.otherId)!.id,
          },
        ],
      },
      400,
      /existing native episodes of this series/,
    ],
    [
      'unknown provider episode',
      { links, unlinked: [...unlinked.slice(0, 1), { season: 2, episode: 9 }] },
      400,
      /provider episode of this series/,
    ],
    [
      'no link',
      {
        links: [],
        unlinked: [...unlinked, ...links.map(({ season, episode }) => ({ season, episode }))],
      },
      400,
      /at least one/,
    ],
    ['short evidence', { evidence: 'ok' }, 400, /Check the provider episode decisions/],
  ]
  for (const [name, overrides, status, message] of refusals) {
    const { preview } = await prepare(f, overrides)
    assert.equal(preview.status, status, `${name}: ${preview.text}`)
    assert.match(preview.body.error, message, name)
  }
  assert.equal(count(f, 'SELECT COUNT(*) n FROM metadata_attachment_previews'), 0)
  unchanged(f, before)
  // Adult and missing provider series are unavailable.
  assert.equal((await prepare(f, {}, 502)).facts.status, 404)
  const missing = await prepare(f, {}, 999)
  assert.equal(missing.facts.status, 404)
  assert.equal(missing.facts.text.includes(TOKEN), false)

  // Two local series reviewed against the same provider identity: only the first wins.
  const first = await prepare(f)
  const otherEpisode = f.store.one('SELECT id FROM episodes WHERE title_id=?', f.otherId)!.id
  const second = await prepare(
    f,
    {
      links: [{ season: 1, episode: 1, episodeId: otherEpisode }],
      unlinked: [
        { season: 1, episode: 2 },
        { season: 1, episode: 3 },
        { season: 2, episode: 1 },
        { season: 2, episode: 2 },
      ],
    },
    500,
    f.otherId,
  )
  assert.equal(second.preview.status, 201, second.preview.text)
  assert.equal((await confirm(f, first.preview.body)).status, 200)
  const lost = await confirm(f, second.preview.body, f.otherId)
  assert.equal(lost.status, 409)
  assert.match(lost.body.error, /already linked to another native title/)
  assert.equal(count(f, 'SELECT COUNT(*) n FROM title_metadata WHERE provider_id=500'), 1)
  assert.equal(count(f, 'SELECT COUNT(*) n FROM title_metadata WHERE title_id=?', f.otherId), 0)
  // The attached identity is visible to every later path.
  assert.equal((await prepare(f, {}, 500, f.otherId)).facts.status, 409)
  const replaced = await prepare(f, {}, 501)
  assert.equal(replaced.facts.status, 409)
  assert.match(replaced.facts.body.error, /already has a reviewed provider attachment/)
  const established = await call(f, 'metadata/import', 'POST', {
    kind: 'series',
    providerId: 501,
    targetId: f.titleId,
  })
  assert.equal(established.status, 409)
  assert.match(established.body.error, /established provider identity/)
  const taken = await call(f, 'metadata/import', 'POST', {
    kind: 'series',
    providerId: 500,
    targetId: f.otherId,
  })
  assert.equal(taken.status, 409)

  // Mappings and the audit are immutable.
  for (const sql of [
    'UPDATE metadata_attachment_episodes SET episode_id=NULL',
    'DELETE FROM metadata_attachment_episodes',
    'UPDATE metadata_attachment_changes SET evidence=?',
    'DELETE FROM metadata_attachment_changes',
    'DELETE FROM metadata_attachments',
  ])
    assert.throws(() => f.store.run(sql, ...(sql.includes('?') ? ['x'] : [])), /immutable/, sql)
})

test('authority, profile and age are rechecked after provider and body waits and at confirmation', async (t) => {
  const f = await attachmentFixture(t)
  const before = snapshot(f)
  const context = await call(f, `metadata-attachment/titles/${f.titleId}`)
  const facts = await call(f, `metadata-attachment/titles/${f.titleId}/provider/500`)
  const body = {
    providerId: 500,
    providerDigest: facts.body.providerDigest,
    nativeRevision: context.body.nativeRevision,
    ...decisions(f),
    evidence: EVIDENCE,
  }
  /** Runs a preview whose provider wait (cache cleared) is held while `change` runs. */
  const during = async (change: () => void, restore: () => void) => {
    let reached!: () => void
    let release!: () => void
    const atProvider = new Promise<void>((r) => (reached = r))
    f.provider.hold = {
      pattern: /\/season\/2$/,
      wait: new Promise<void>((r) => (release = r)),
      reached: () => reached(),
    }
    // A different language bypasses the shared provider cache so the hold is reached.
    f.store.options.metadataLanguage = `x-${Math.random().toString(36).slice(2, 8)}`
    const pending = call(f, `metadata-attachment/titles/${f.titleId}/previews`, 'POST', body)
    await atProvider
    change()
    release()
    const response = await pending
    restore()
    return response
  }
  const admin = await during(
    () => f.store.run("UPDATE profiles SET is_manager=0 WHERE id='pedro'"),
    () => f.store.run("UPDATE profiles SET is_manager=1 WHERE id='pedro'"),
  )
  assert.equal(admin.status, 403, admin.text)
  const age = await during(
    () => f.store.run("UPDATE profiles SET age_limit=10 WHERE id='pedro'"),
    () => f.store.run("UPDATE profiles SET age_limit=NULL WHERE id='pedro'"),
  )
  assert.equal(age.status, 404, age.text)
  const profile = await during(
    () => f.store.run("UPDATE devices SET active_profile_id='kids' WHERE token=?", f.device),
    () => f.store.run("UPDATE devices SET active_profile_id='pedro' WHERE token=?", f.device),
  )
  assert.equal(profile.status, 409, profile.text)
  f.store.options.metadataLanguage = undefined

  // Body wait: rights change while the request body is still arriving.
  let push!: (chunk: Uint8Array) => void, end!: () => void
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      push = (c) => controller.enqueue(c)
      end = () => controller.close()
    },
  })
  const text = new TextEncoder().encode(JSON.stringify(body))
  const pending = handleRequest(
    f.store,
    f.req(`metadata-attachment/titles/${f.titleId}/previews`, 'POST', undefined, {
      body: stream,
      duplex: 'half',
    } as RequestInit),
  )
  push(text.slice(0, 20))
  await new Promise((r) => setTimeout(r, 20))
  f.store.run("UPDATE profiles SET is_manager=0 WHERE id='pedro'")
  push(text.slice(20))
  end()
  assert.equal((await pending).status, 403)
  f.store.run("UPDATE profiles SET is_manager=1 WHERE id='pedro'")
  assert.equal(count(f, 'SELECT COUNT(*) n FROM metadata_attachment_previews'), 0)
  unchanged(f, before)

  // Confirmation rechecks rights and age access inside its transaction.
  const { preview } = await prepare(f)
  f.store.run("UPDATE profiles SET is_manager=0 WHERE id='pedro'")
  assert.equal((await confirm(f, preview.body)).status, 403)
  f.store.run("UPDATE profiles SET is_manager=1 WHERE id='pedro'")
  f.store.run("UPDATE profiles SET age_limit=10 WHERE id='pedro'")
  assert.equal((await confirm(f, preview.body)).status, 404)
  f.store.run("UPDATE profiles SET age_limit=NULL WHERE id='pedro'")
  // Another profile of the household cannot confirm this administrator's review.
  const kids = f.store.one("SELECT age_limit,is_manager FROM profiles WHERE id='kids'")!
  f.store.run("UPDATE devices SET active_profile_id='kids' WHERE token=?", f.device)
  f.store.run("UPDATE profiles SET age_limit=NULL, is_manager=1 WHERE id='kids'")
  assert.equal((await confirm(f, preview.body)).status, 404)
  f.store.run(
    "UPDATE profiles SET age_limit=?, is_manager=? WHERE id='kids'",
    kids.age_limit,
    kids.is_manager,
  )
  f.store.run("UPDATE devices SET active_profile_id='pedro' WHERE token=?", f.device)
  unchanged(f, before)
  assert.equal((await confirm(f, preview.body)).status, 200)
})

test('a lost confirmation replays at most once and reports the state stored now', async (t) => {
  const f = await attachmentFixture(t)
  const { preview } = await prepare(f)
  const first = await confirm(f, preview.body)
  assert.equal(first.status, 200)
  const state = protectedState(f.store)
  const names1 = names(f)
  const again = await confirm(f, preview.body)
  assert.equal(again.status, 200)
  assert.equal(again.body.replayed, true)
  assert.equal(again.body.changeId, first.body.changeId)
  assert.deepEqual([again.body.current.attached, again.body.current.superseded], [true, false])
  assert.equal(count(f, 'SELECT COUNT(*) n FROM metadata_attachment_changes'), 1)
  assert.deepEqual(protectedState(f.store), state)
  assert.equal(names(f), names1)
  // A newer review by the same profile replaces an older pending one.
  const other = await prepare(
    f,
    {
      links: [
        {
          season: 1,
          episode: 1,
          episodeId: f.store.one('SELECT id FROM episodes WHERE title_id=?', f.otherId)!.id,
        },
      ],
      unlinked: [],
    },
    501,
    f.otherId,
  )
  assert.equal(other.preview.status, 201, other.preview.text)
  const newer = await prepare(
    f,
    {
      links: [
        {
          season: 1,
          episode: 1,
          episodeId: f.store.one('SELECT id FROM episodes WHERE title_id=?', f.otherId)!.id,
        },
      ],
      unlinked: [],
    },
    501,
    f.otherId,
  )
  assert.equal((await confirm(f, other.preview.body, f.otherId)).status, 404)
  assert.equal((await confirm(f, newer.preview.body, f.otherId)).status, 200)
  // The first receipt still answers truthfully after the replay window's bookkeeping.
  assert.equal((await confirm(f, preview.body)).body.replayed, true)
  // Truthful superseded state if the stored identity no longer matches the receipt.
  f.store.db.exec('DROP TRIGGER metadata_attachments_no_delete')
  f.store.run('DELETE FROM metadata_attachments WHERE title_id=?', f.titleId)
  const superseded = await confirm(f, preview.body)
  assert.deepEqual(
    [
      superseded.body.replayed,
      superseded.body.current.attached,
      superseded.body.current.superseded,
    ],
    [true, false, true],
  )
})

test('provider reorder cannot apply history to the old coordinate; explicit item review remains reusable', async (t) => {
  const f = await attachmentFixture(t)
  const provider = f.provider.catalogue.get(500)!
  const { preview } = await prepare(f)
  assert.equal((await confirm(f, preview.body)).status, 200)
  provider.seasons[1] = [
    provider.seasons[1][0],
    { ...provider.seasons[1][2], episode_number: 2 },
    { ...provider.seasons[1][1], episode_number: 3 },
  ]
  f.store.options.metadataLanguage = 'pt'
  assert.equal(
    (
      await call(f, 'metadata/import', 'POST', {
        kind: 'series',
        providerId: 500,
        targetId: f.titleId,
      })
    ).status,
    200,
  )
  const account = await createAccount(
    f.store,
    'history-review',
    'public-attachment-fixture',
    'History',
  )
  attachAccount(f.store, f.device, account)
  const owner = profiles(f.store, f.device).find((p) => p.accountId === account && p.isManager)!
  await selectProfile(f.store, f.device, owner.id)
  const upload = {
    sourceUser: 'source-viewer',
    snapshot: {
      format: HISTORY_SNAPSHOT_FORMAT,
      source: {
        kind: 'jellyfin',
        server: 'synthetic',
        user: 'source-viewer',
        exportedAt: new Date().toISOString(),
      },
      items: [
        {
          key: 'stable-return-item',
          type: 'episode',
          name: 'Return',
          series: { name: 'Provider Saga', providerIds: { tmdb: '500' }, displayOrder: 'aired' },
          season: 1,
          episode: 2,
          runtimeTicks: 600 * 10000000,
          userData: {
            played: true,
            playCount: 1,
            positionTicks: 0,
            favorite: false,
            lastPlayedAt: null,
          },
        },
      ],
    },
  }
  const p = await call(f, 'history-import/previews', 'POST', upload)
  assert.equal(p.status, 201)
  assert.equal(p.body.entries[0].status, 'review')
  assert.equal(p.body.entries[0].target, null)
  assert.match(p.body.entries[0].reason, /provider order.*changed/)
  // Leaving an unreviewed item out never writes wrong watched state.
  const omitted = await call(f, `history-import/previews/${p.body.id}/commit`, 'POST', {
    digest: p.body.digest,
    confirmBinding: true,
  })
  assert.equal(omitted.status, 200)
  assert.equal(omitted.body.applied.progress, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM progress WHERE profile_id=?', owner.id)!.n, 0)
  const again = await call(f, 'history-import/previews', 'POST', upload)
  const chosen = await call(f, `history-import/previews/${again.body.id}/decisions`, 'POST', {
    digest: again.body.digest,
    mappings: [{ ref: again.body.entries[0].ref, episodeId: f.native.s2e1 }],
    overrides: [],
  })
  assert.equal(chosen.status, 200)
  assert.equal(chosen.body.entries[0].target.episodeId, f.native.s2e1)
  assert.equal(
    (
      await call(f, `history-import/previews/${chosen.body.id}/commit`, 'POST', {
        digest: chosen.body.digest,
        confirmBinding: true,
      })
    ).status,
    200,
  )
  assert.equal(
    f.store.one(
      'SELECT completed FROM progress WHERE profile_id=? AND item_id=?',
      owner.id,
      f.native.s2e1,
    )!.completed,
    1,
  )
  assert.equal(
    f.store.one('SELECT 1 FROM progress WHERE profile_id=? AND item_id=?', owner.id, f.native.s1e2),
    undefined,
  )
  const remembered = await call(f, 'history-import/previews', 'POST', upload)
  assert.equal(remembered.body.entries[0].mapped, true)
  assert.equal(remembered.body.entries[0].target.episodeId, f.native.s2e1)
})

test('review exposes exact overview and safe artwork identities without private source addresses', async (t) => {
  const f = await attachmentFixture(t)
  const privatePoster = '/private/library/hidden-poster.jpg'
  const currentBackdrop = '/art/big-buck-bunny.jpg'
  f.store.run(
    'UPDATE titles SET overview=?,poster=?,backdrop=? WHERE id=?',
    'Current overview\nwith its original line.',
    privatePoster,
    currentBackdrop,
    f.titleId,
  )
  const { preview } = await prepare(f)
  assert.equal(preview.status, 201)
  assert.equal(preview.body.before.overview, 'Current overview\nwith its original line.')
  assert.equal(preview.body.after.overview, 'Provider Saga provider overview.')
  assert.ok(preview.body.before.poster, 'the current artwork must have a reviewable identity')
  assert.equal(preview.body.before.poster.identity, digest(privatePoster).slice(0, 32))
  assert.equal(preview.body.before.poster.previewUrl, null)
  assert.equal(preview.body.before.backdrop.previewUrl, currentBackdrop)
  assert.equal(
    preview.body.after.poster.previewUrl,
    'https://image.tmdb.org/t/p/w342/provider-poster.jpg',
  )
  assert.notEqual(preview.body.before.poster.identity, preview.body.after.poster.identity)
  assert.equal(preview.body.before.artwork, true)
  assert.equal(
    preview.body.after.artwork,
    true,
    'same presence flag must not hide replacement images',
  )
  assert.ok(!JSON.stringify(preview.body).includes(privatePoster))
  assert.equal(attachmentRows(f), 0)
})
