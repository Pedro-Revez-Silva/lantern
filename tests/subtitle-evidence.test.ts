import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, statSync } from 'node:fs'
import { appendFile, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { HttpError } from '../src/server/store.ts'
import {
  parseOwnerFingerprint,
  projectOwnerClaims,
  routeSubtitleEvidence,
  subtitleEvidence,
  subtitleEvidenceOptionsFromEnv,
} from '../src/server/subtitle-evidence.ts'
import {
  SUBTITLE_EVIDENCE_BADGES,
  subtitleEvidenceText,
  type SubtitleEvidenceList,
} from '../src/lib/subtitle-evidence.ts'
import {
  OWNER_SCHEMA,
  captionBytes,
  evidenceFixture,
  mediaBytes,
  ownerFingerprint,
  sha256,
  writeOwner,
  type OwnerRecord,
} from './helpers/subtitle-evidence.ts'

type Fixture = Awaited<ReturnType<typeof evidenceFixture>>

/** One movie with an English Subtitler-style sidecar and a pt-PT sidecar. */
async function movie(fx: Fixture, titleId = 'film', fileId = 'film-a', folder = 'Film (2026)') {
  fx.store.run(
    "INSERT OR IGNORE INTO titles (id,name,kind,age_rating,year) VALUES (?,'Fixture film','movie',12,2026)",
    titleId,
  )
  const media = await mediaBytes(join(fx.root, folder, `${fileId}.mp4`), fileId)
  fx.store.run(
    "INSERT INTO files (id,title_id,path,mime,duration) VALUES (?,?,?,'video/mp4',60)",
    fileId,
    titleId,
    media,
  )
  const en = await captionBytes(
    join(fx.root, folder, `${fileId}.subtitler.en.srt`),
    `English words for ${fileId}.`,
  )
  const pt = await captionBytes(
    join(fx.root, folder, `${fileId}.pt-PT.srt`),
    `Palavras em português para ${fileId}.`,
  )
  fx.store.run(
    "INSERT INTO subtitles (id,file_id,path,language,label) VALUES (?,?,?,'en','English'),(?,?,?,'pt-PT','Português (Portugal)')",
    `${fileId}-en`,
    fileId,
    en,
    `${fileId}-pt`,
    fileId,
    pt,
  )
  return { titleId, fileId, media, en, pt, item: { titleId, episodeId: null, fileId } }
}

const record = async (
  media: string,
  output: string,
  language: string,
  extra: Partial<OwnerRecord> = {},
): Promise<OwnerRecord> => ({
  path: media,
  language,
  output,
  sha: await sha256(output),
  ...extra,
})

const byId = (list: SubtitleEvidenceList) => new Map(list.captions.map((c) => [c.captionId, c]))

const PRIVATE = [
  'opensubtitlescom',
  'private-release-991',
  'sk-provider-secret',
  'sk-owner-secret-item',
  'Private owner title',
  'raw owner diagnostic',
  'quarantine',
  'local_whisper',
  '.srt',
  '.mp4',
  '.data',
  'subtitler',
  'ownership',
]
function assertSafe(body: unknown, fx: Fixture, shas: string[] = []) {
  const text = JSON.stringify(body)
  for (const needle of [...PRIVATE, fx.root, fx.state, fx.scratch, ...shas])
    assert.ok(!text.includes(needle), `response must not disclose ${needle}`)
  assert.ok(!/verified\b/i.test(text.replaceAll('unverified', '')), 'never claims verified')
}

test('off by default: no catalogue access, but item authorization still applies', async () => {
  const fx = await evidenceFixture('off', { evidence: 'none' })
  try {
    const m = await movie(fx)
    const list = await subtitleEvidence(fx.store, fx.profile(), m.item)
    assert.deepEqual(list, {
      enabled: false,
      titleId: 'film',
      episodeId: null,
      fileId: 'film-a',
      captions: [],
    })
    await assert.rejects(
      subtitleEvidence(fx.store, fx.profile(), { ...m.item, fileId: 'missing' }),
      (e: HttpError) => e.status === 404,
    )
    assert.deepEqual(readdirSync(fx.state), [], 'nothing is created in the owner state directory')
  } finally {
    await rm(fx.scratch, { recursive: true, force: true })
  }
})

test('sampled evidence needs exact fingerprint, language, output and current hash; owner data stays private and unmodified', async () => {
  const fx = await evidenceFixture('sampled')
  try {
    const m = await movie(fx)
    const enRecord = await record(m.media, m.en, 'en')
    // A pt-PT row whose recorded output is another file does not describe this sidecar.
    const ptRecord = await record(m.media, m.pt, 'pt-PT', {
      data: { output: join(fx.root, 'Film (2026)', 'film-a.subtitler.pt-PT.pt.srt') },
    })
    writeOwner(fx.catalogue, [enRecord, ptRecord])
    const before = await readFile(fx.catalogue),
      mediaBefore = await readFile(m.media),
      enBefore = await readFile(m.en)
    const list = await subtitleEvidence(fx.store, fx.profile(), m.item)
    assert.equal(list.enabled, true)
    const entries = byId(list)
    assert.deepEqual(entries.get('film-a-en'), {
      captionId: 'film-a-en',
      status: 'sampled',
      timing: 'sampled',
      reason: null,
    })
    assert.deepEqual(entries.get('film-a-pt'), {
      captionId: 'film-a-pt',
      status: 'unavailable',
      timing: 'unknown',
      reason: 'no_record',
    })
    assertSafe(list, fx, [enRecord.sha, ptRecord.sha])
    assert.match(subtitleEvidenceText(entries.get('film-a-en')!, 'en'), /few short samples/)
    assert.match(subtitleEvidenceText(entries.get('film-a-en')!, 'en'), /Not every line/)
    // Owner database, media and caption bytes are logically unmodified.
    assert.deepEqual(await readFile(fx.catalogue), before)
    assert.deepEqual(await readFile(m.media), mediaBefore)
    assert.deepEqual(await readFile(m.en), enBefore)
    for (const name of readdirSync(fx.state).filter((n) => n.endsWith('-wal')))
      assert.equal(
        statSync(join(fx.state, name)).size,
        0,
        'a read-only connection writes no WAL frames',
      )
    const db = new DatabaseSync(fx.catalogue, { readOnly: true })
    assert.equal(db.prepare('SELECT COUNT(*) n FROM captions').get()!.n, 2)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM media').get()!.n, 1)
    db.close()
  } finally {
    await rm(fx.scratch, { recursive: true, force: true })
  }
})

test('exact pt-PT language: generic pt or pt-BR rows never describe a pt-PT sidecar, and region is never claimed', async () => {
  const fx = await evidenceFixture('language')
  try {
    const m = await movie(fx)
    for (const language of ['pt', 'pt-BR', 'pt-pt', 'PT-PT']) {
      writeOwner(fx.catalogue, [await record(m.media, m.pt, language)])
      const pt = byId(await subtitleEvidence(fx.store, fx.profile(), m.item)).get('film-a-pt')!
      assert.equal(pt.status, 'unavailable', language)
      assert.equal(pt.reason, 'no_record', language)
      await rm(fx.catalogue)
      for (const n of readdirSync(fx.state)) await rm(join(fx.state, n))
    }
    writeOwner(fx.catalogue, [
      await record(m.media, m.pt, 'pt-PT', {
        data: {
          content: {
            status: 'translated_from_accepted_subtitle',
            translation_words_unverified: true,
          },
          timing: { method: 'inherited_accepted_source_timestamps', content_proof: false },
        },
      }),
    ])
    const pt = byId(await subtitleEvidence(fx.store, fx.profile(), m.item)).get('film-a-pt')!
    assert.deepEqual(pt, {
      captionId: 'film-a-pt',
      status: 'translated_unverified',
      timing: 'inherited',
      reason: null,
    })
    const text = subtitleEvidenceText(pt, 'pt-PT')
    assert.match(text, /translation/i)
    assert.match(text, /not checked against the audio/)
    assert.match(text, /copied from another subtitle, which does not check these words/)
    assert.match(text, /Regional spelling and vocabulary were not checked/)
  } finally {
    await rm(fx.scratch, { recursive: true, force: true })
  }
})

test('owner claims project conservatively: sampled, timing-only, translated and unsupported states', () => {
  const cases: [Record<string, unknown>, string, string][] = [
    [
      { content: { status: 'verified_samples' }, timing: { method: 'sampled_word_timestamps' } },
      'sampled',
      'sampled',
    ],
    [
      { content: { status: 'verified_samples' }, timing: { method: 'ffsubsync_vad' } },
      'sampled',
      'speech_aligned',
    ],
    [
      { content: { status: 'not_checked' }, timing: { method: 'ffsubsync_vad' } },
      'timing_only',
      'speech_aligned',
    ],
    [
      { content: { status: 'not_checked' }, timing: { method: 'ffsubsync_subtitle_reference' } },
      'timing_only',
      'reference_aligned',
    ],
    [
      { content: { status: 'not_checked' }, timing: { method: 'sampled_word_timestamps' } },
      'unverified',
      'unknown',
    ],
    [{ content: { status: 'not_checked' } }, 'unverified', 'unknown'],
    [
      { content: { status: 'translated_text_unverified' }, timing: { method: 'ffsubsync_vad' } },
      'translated_unverified',
      'speech_aligned',
    ],
    [
      {
        content: {
          status: 'translated_from_accepted_subtitle',
          source_content_verification: 'verified_samples',
        },
        timing: {
          method: 'inherited_accepted_source_timestamps',
          source_verification: { method: 'sampled_word_timestamps' },
        },
      },
      'translated_unverified',
      'inherited',
    ],
    [
      { content: { status: 'verified_samples', translation_words_unverified: true } },
      'translated_unverified',
      'unknown',
    ],
    [
      { content: { status: 'mismatch' }, timing: { method: 'sampled_text_audio_alignment' } },
      'unverified',
      'unknown',
    ],
    [{ content: { status: 'inconclusive' } }, 'unverified', 'unknown'],
    [
      { content: { status: 'fully_verified' }, timing: { method: 'perfect' } },
      'unverified',
      'unknown',
    ],
    [{ content: 'verified_samples' }, 'unverified', 'unknown'],
    [
      { content: { status: 'not_checked' }, timing: { method: 'toString' } },
      'unverified',
      'unknown',
    ],
  ]
  for (const [data, status, timing] of cases)
    assert.deepEqual(projectOwnerClaims(data), { status, timing }, JSON.stringify(data))
  for (const badge of Object.values(SUBTITLE_EVIDENCE_BADGES))
    assert.ok(!/verified|PT-PT|Portugal/i.test(badge), badge)
})

test('fingerprints compare dev, inode, size and mtime_ns with bigint precision', async () => {
  const fx = await evidenceFixture('fingerprint')
  try {
    const m = await movie(fx)
    assert.ok(statSync(m.media, { bigint: true }).mtimeNs > BigInt(Number.MAX_SAFE_INTEGER))
    const check = async (extra: Partial<OwnerRecord>) => {
      for (const n of readdirSync(fx.state)) await rm(join(fx.state, n))
      writeOwner(fx.catalogue, [await record(m.media, m.en, 'en', extra)])
      return byId(await subtitleEvidence(fx.store, fx.profile(), m.item)).get('film-a-en')!
    }
    assert.equal((await check({})).status, 'sampled')
    for (const field of ['dev', 'ino', 'size', 'mtimeNs'] as const) {
      const one = await check({ fingerprint: ownerFingerprint(m.media, { [field]: 1n }) })
      assert.deepEqual([one.status, one.reason], ['unavailable', 'changed'], field)
    }
    // Owner media row newer than its caption row: stale caption evidence.
    const stale = await check({ mediaFingerprint: ownerFingerprint(m.media, { mtimeNs: -1n }) })
    assert.equal(stale.reason, 'changed')
    for (const fingerprint of [
      '1:2:3',
      'a:b:c:d',
      '1:2:3:4:5',
      ` ${ownerFingerprint(m.media)}`,
      '1'.repeat(200),
    ]) {
      const bad = await check({ fingerprint })
      assert.deepEqual(
        [bad.status, bad.reason],
        ['unavailable', 'catalogue_unavailable'],
        fingerprint,
      )
    }
    assert.equal(
      parseOwnerFingerprint('18446744073709551615:1:2:1762500000123456789')!.mtimeNs,
      1762500000123456789n,
    )
    // Touching the media after the owner recorded it invalidates evidence.
    for (const n of readdirSync(fx.state)) await rm(join(fx.state, n))
    writeOwner(fx.catalogue, [await record(m.media, m.en, 'en')])
    const later = new Date(Date.now() + 5000)
    await utimes(m.media, later, later)
    assert.equal(
      byId(await subtitleEvidence(fx.store, fx.profile(), m.item)).get('film-a-en')!.reason,
      'changed',
    )
  } finally {
    await rm(fx.scratch, { recursive: true, force: true })
  }
})

test('caption bytes, output path and record integrity must match the current sidecar', async () => {
  const fx = await evidenceFixture('caption')
  try {
    const m = await movie(fx)
    const check = async (records: OwnerRecord[], extra = '') => {
      for (const n of readdirSync(fx.state)) await rm(join(fx.state, n))
      writeOwner(fx.catalogue, records, extra)
      return byId(await subtitleEvidence(fx.store, fx.profile(), m.item)).get('film-a-en')!
    }
    const good = await record(m.media, m.en, 'en')
    // Output path mismatch, internal source, relative/unnormalised paths.
    for (const data of [
      { output: m.pt },
      { output: `${m.en}.bak` },
      { output: m.en.replace(fx.root, `${fx.root}/./`) },
      { output: 'film-a.subtitler.en.srt' },
      { output: 42 },
      { internal_source: true },
    ])
      assert.equal((await check([{ ...good, data }])).reason, 'no_record', JSON.stringify(data))
    // Record integrity.
    assert.equal(
      (await check([{ ...good, data: { sha: 'e'.repeat(64) } }])).reason,
      'catalogue_unavailable',
    )
    assert.equal(
      (await check([{ ...good, sha: 'NOT-A-SHA', data: { sha: 'NOT-A-SHA' } }])).reason,
      'catalogue_unavailable',
    )
    assert.equal((await check([{ ...good, rawData: '{not json' }])).reason, 'catalogue_unavailable')
    assert.equal((await check([{ ...good, rawData: '[1,2]' }])).reason, 'catalogue_unavailable')
    const huge = JSON.stringify({
      output: m.en,
      sha: good.sha,
      content: { status: 'verified_samples' },
      pad: 'x'.repeat(70_000),
    })
    assert.equal((await check([{ ...good, rawData: huge }])).reason, 'catalogue_unavailable')
    // Problem reports and rejections against these exact bytes.
    const fp = ownerFingerprint(m.media)
    assert.equal(
      (
        await check(
          [good],
          `INSERT INTO feedback(path,fingerprint,language,sha,reason,applied) VALUES ('${m.media}','${fp}','en','${good.sha}','out_of_sync',0)`,
        )
      ).reason,
      'reported',
    )
    assert.equal(
      (
        await check(
          [good],
          `INSERT INTO feedback(path,fingerprint,language,sha,reason,applied) VALUES ('${m.media}','${fp}','en','${good.sha}','out_of_sync',1)`,
        )
      ).status,
      'sampled',
    )
    assert.equal(
      (
        await check(
          [good],
          `INSERT INTO rejected VALUES ('${m.media}','${fp}','en','${good.sha}','','wrong_text')`,
        )
      ).reason,
      'reported',
    )
    // Current caption bytes differ from the recorded hash.
    await appendFile(m.en, '\n2\n00:00:04,000 --> 00:00:05,000\nEdited.\n')
    assert.equal((await check([good])).reason, 'changed')
    // Oversized caption: bounded read, truthful unavailable.
    await writeFile(m.en, Buffer.alloc(2_000_001, 0x41))
    const big = await record(m.media, m.en, 'en')
    assert.equal((await check([big])).reason, 'caption_unreadable')
  } finally {
    await rm(fx.scratch, { recursive: true, force: true })
  }
})

test('absent, malformed, unsupported and busy catalogues are unavailable without breaking the item', async () => {
  const fx = await evidenceFixture('schema')
  try {
    const m = await movie(fx)
    const run = async () => {
      const list = await subtitleEvidence(fx.store, fx.profile(), m.item)
      assert.equal(list.enabled, true)
      assert.equal(list.captions.length, 2)
      return list.captions.map((c) => `${c.status}:${c.reason}`)
    }
    const all = (reason: string) => [`unavailable:${reason}`, `unavailable:${reason}`]
    assert.deepEqual(await run(), all('catalogue_unavailable'), 'absent database')
    assert.deepEqual(readdirSync(fx.state), [], 'an absent catalogue is never created')
    await writeFile(fx.catalogue, 'not a database at all, just bytes')
    assert.deepEqual(await run(), all('catalogue_unavailable'), 'garbage file')
    const reset = async (sql: string) => {
      for (const n of readdirSync(fx.state)) await rm(join(fx.state, n))
      const db = new DatabaseSync(fx.catalogue)
      db.exec(sql)
      db.close()
    }
    await reset(
      'CREATE TABLE captions(path TEXT, language TEXT, data TEXT); CREATE TABLE media(path TEXT, fingerprint TEXT)',
    )
    assert.deepEqual(await run(), all('catalogue_unavailable'), 'missing columns')
    await reset(
      'CREATE TABLE captions(path TEXT, fingerprint TEXT, language TEXT, sha TEXT, data TEXT)',
    )
    assert.deepEqual(await run(), all('catalogue_unavailable'), 'missing media table')
    await reset(
      `${OWNER_SCHEMA.replace(/CREATE TABLE IF NOT EXISTS feedback\([^;]+;/, 'CREATE TABLE feedback(id INTEGER PRIMARY KEY, note TEXT);')}`,
    )
    assert.deepEqual(await run(), all('catalogue_unavailable'), 'malformed optional table')
    // Duplicate rows (a schema without the owner's primary key) are ambiguous.
    const en = await record(m.media, m.en, 'en')
    await reset(
      'CREATE TABLE media(path TEXT, fingerprint TEXT); CREATE TABLE captions(path TEXT, fingerprint TEXT, language TEXT, sha TEXT, data TEXT)',
    )
    const db = new DatabaseSync(fx.catalogue)
    const fp = ownerFingerprint(m.media)
    const data = JSON.stringify({
      output: m.en,
      sha: en.sha,
      content: { status: 'verified_samples' },
    })
    db.prepare('INSERT INTO media VALUES (?,?)').run(m.media, fp)
    db.prepare('INSERT INTO captions VALUES (?,?,?,?,?)').run(m.media, fp, 'en', en.sha, data)
    assert.deepEqual((await run())[0], 'sampled:null', 'minimal compatible schema is enough')
    db.prepare('INSERT INTO captions VALUES (?,?,?,?,?)').run(m.media, fp, 'en', en.sha, data)
    assert.deepEqual(
      (await run())[0],
      'unavailable:catalogue_unavailable',
      'duplicate caption rows',
    )
    db.prepare('INSERT INTO media VALUES (?,?)').run(m.media, fp)
    assert.deepEqual((await run())[0], 'unavailable:catalogue_unavailable', 'duplicate media rows')
    db.close()
    // Busy: an exclusive writer on a rollback-journal database blocks readers.
    await reset(OWNER_SCHEMA)
    writeOwner(fx.catalogue, [en])
    const writer = new DatabaseSync(fx.catalogue)
    writer.exec('PRAGMA journal_mode=DELETE')
    writer.exec('BEGIN EXCLUSIVE')
    writer.exec("INSERT INTO settings VALUES ('busy','1')")
    const started = performance.now()
    assert.deepEqual(await run(), all('catalogue_unavailable'), 'busy database')
    assert.ok(performance.now() - started < 3000, 'busy waits are bounded')
    writer.exec('ROLLBACK')
    assert.deepEqual((await run())[0], 'sampled:null', 'recovers once the writer finishes')
    writer.close()
  } finally {
    await rm(fx.scratch, { recursive: true, force: true })
  }
})

test('explicit prefix mappings translate owner paths; ambiguous or malformed configuration fails closed', async () => {
  const owner = '/owner-pool/movies'
  const env = subtitleEvidenceOptionsFromEnv({
    LANTERN_SUBTITLER_CATALOGUE: '/state/ownership.sqlite',
    LANTERN_SUBTITLER_PATH_MAP: '/movies=/srv/movies;/tv=/srv/tv',
  })
  assert.deepEqual(env, {
    catalogue: '/state/ownership.sqlite',
    mappings: [
      { owner: '/movies', local: '/srv/movies' },
      { owner: '/tv', local: '/srv/tv' },
    ],
  })
  assert.equal(subtitleEvidenceOptionsFromEnv({}), undefined)
  assert.deepEqual(
    subtitleEvidenceOptionsFromEnv({
      LANTERN_SUBTITLER_CATALOGUE: '/s.sqlite',
      LANTERN_SUBTITLER_PATH_MAP: '[{"owner":"/a","local":"/b"}]',
    })!.mappings,
    [{ owner: '/a', local: '/b' }],
  )
  for (const raw of ['/a=/b=/c', '[{"owner":1}]', '[not json', '/a'])
    assert.ok(
      subtitleEvidenceOptionsFromEnv({
        LANTERN_SUBTITLER_CATALOGUE: '/s.sqlite',
        LANTERN_SUBTITLER_PATH_MAP: raw,
      })!.configurationError,
      raw,
    )

  const scenarios: [string, (fx: Fixture) => unknown, string][] = [
    ['mapped', (fx) => [{ owner, local: fx.root }], 'sampled:null'],
    ['outside', (fx) => [{ owner, local: join(fx.root, 'Other') }], 'unavailable:no_record'],
    [
      'nested',
      (fx) => [
        { owner, local: fx.root },
        { owner: `${owner}/Film (2026)`, local: fx.state },
      ],
      'unavailable:catalogue_unavailable',
    ],
    ['relative', () => [{ owner: 'movies', local: '.' }], 'unavailable:catalogue_unavailable'],
    [
      'offline',
      (fx) => [{ owner, local: join(fx.root, 'missing') }],
      'unavailable:catalogue_unavailable',
    ],
    [
      'dotted',
      (fx) => [{ owner: `${owner}/../movies`, local: fx.root }],
      'unavailable:catalogue_unavailable',
    ],
  ]
  for (const [name, mappings, expected] of scenarios) {
    const fx = await evidenceFixture(`map-${name}`, { evidence: 'none' })
    try {
      await mkdir(join(fx.root, 'Other'), { recursive: true })
      ;(fx.store.options as Record<string, unknown>).subtitleEvidence = {
        catalogue: fx.catalogue,
        mappings: mappings(fx),
      }
      const m = await movie(fx)
      // Owner records describe the same files under the owner's own namespace.
      const ownerMedia = m.media.replace(fx.root, owner),
        ownerEn = m.en.replace(fx.root, owner)
      writeOwner(fx.catalogue, [
        {
          path: ownerMedia,
          language: 'en',
          output: ownerEn,
          sha: await sha256(m.en),
          fingerprint: ownerFingerprint(m.media),
        },
      ])
      const en = byId(await subtitleEvidence(fx.store, fx.profile(), m.item)).get('film-a-en')!
      assert.equal(`${en.status}:${en.reason}`, expected, name)
      assertSafe({ en }, fx)
      // Identity lookups never match an owner-namespace record.
      if (name === 'mapped') {
        ;(fx.store.options as Record<string, unknown>).subtitleEvidence = {
          catalogue: fx.catalogue,
        }
        const raw = byId(await subtitleEvidence(fx.store, fx.profile(), m.item)).get('film-a-en')!
        assert.equal(raw.reason, 'no_record')
        ;(fx.store.options as Record<string, unknown>).subtitleEvidence = {
          catalogue: fx.catalogue,
          configurationError: 'x',
        }
        const invalid = byId(await subtitleEvidence(fx.store, fx.profile(), m.item)).get(
          'film-a-en',
        )!
        assert.equal(invalid.reason, 'catalogue_unavailable')
      }
    } finally {
      await rm(fx.scratch, { recursive: true, force: true })
    }
  }
})

test('alternate versions and episodes only see their own exact file and captions', async () => {
  const fx = await evidenceFixture('versions')
  try {
    const a = await movie(fx, 'film', 'film-a')
    const b = await movie(fx, 'film', 'film-b')
    // The owner only has a record for version A's media.
    writeOwner(fx.catalogue, [await record(a.media, a.en, 'en')])
    const listA = await subtitleEvidence(fx.store, fx.profile(), a.item)
    const listB = await subtitleEvidence(fx.store, fx.profile(), b.item)
    assert.deepEqual(
      listA.captions.map((c) => c.captionId),
      ['film-a-en', 'film-a-pt'],
    )
    assert.deepEqual(
      listB.captions.map((c) => c.captionId),
      ['film-b-en', 'film-b-pt'],
    )
    assert.equal(byId(listA).get('film-a-en')!.status, 'sampled')
    assert.equal(byId(listB).get('film-b-en')!.reason, 'no_record')
    // A record pairing version A's media with version B's caption never applies to B.
    for (const n of readdirSync(fx.state)) await rm(join(fx.state, n))
    writeOwner(fx.catalogue, [await record(a.media, b.en, 'en')])
    assert.equal(
      byId(await subtitleEvidence(fx.store, fx.profile(), a.item)).get('film-a-en')!.reason,
      'no_record',
    )
    assert.equal(
      byId(await subtitleEvidence(fx.store, fx.profile(), b.item)).get('film-b-en')!.reason,
      'no_record',
    )

    // Series: episode identity and kind are exact.
    fx.store.run(
      "INSERT INTO titles (id,name,kind,age_rating,year) VALUES ('show','Fixture show','series',12,2026)",
    )
    fx.store.run(
      "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('e1','show',1,1,'One'),('e2','show',1,2,'Two')",
    )
    const e1 = await mediaBytes(join(fx.root, 'Show', 'S01E01.mp4'), 'e1'),
      e2 = await mediaBytes(join(fx.root, 'Show', 'S01E02.mp4'), 'e2')
    fx.store.run(
      "INSERT INTO files (id,title_id,episode_id,path,mime) VALUES ('f1','show','e1',?,'video/mp4'),('f2','show','e2',?,'video/mp4')",
      e1,
      e2,
    )
    const c2 = await captionBytes(join(fx.root, 'Show', 'S01E02.subtitler.en.srt'), 'Episode two.')
    fx.store.run(
      "INSERT INTO subtitles (id,file_id,path,language,label) VALUES ('s2','f2',?,'en','English')",
      c2,
    )
    for (const n of readdirSync(fx.state)) await rm(join(fx.state, n))
    writeOwner(fx.catalogue, [
      await record(e2, c2, 'en', {
        data: { content: { status: 'not_checked' }, timing: { method: 'ffsubsync_vad' } },
      }),
    ])
    const ep = await subtitleEvidence(fx.store, fx.profile(), {
      titleId: 'show',
      episodeId: 'e2',
      fileId: 'f2',
    })
    assert.deepEqual(ep.captions, [
      { captionId: 's2', status: 'timing_only', timing: 'speech_aligned', reason: null },
    ])
    assert.match(subtitleEvidenceText(ep.captions[0], 'en'), /Only the timing was checked/)
    for (const item of [
      { titleId: 'show', episodeId: 'e1', fileId: 'f2' },
      { titleId: 'show', episodeId: null, fileId: 'f2' },
      { titleId: 'film', episodeId: 'e2', fileId: 'f2' },
      { titleId: 'film', episodeId: null, fileId: 'f2' },
      { titleId: 'show', episodeId: 'e2', fileId: 'film-a' },
    ])
      await assert.rejects(
        subtitleEvidence(fx.store, fx.profile(), item),
        (e: HttpError) => e.status === 404,
        JSON.stringify(item),
      )
  } finally {
    await rm(fx.scratch, { recursive: true, force: true })
  }
})

test('profile restrictions and changes during asynchronous work are rechecked', async () => {
  const fx = await evidenceFixture('async')
  try {
    const m = await movie(fx)
    writeOwner(fx.catalogue, [await record(m.media, m.en, 'en')])
    const profile = fx.profile()
    // Content restriction: hidden titles reveal nothing.
    fx.store.run('UPDATE profiles SET age_limit=7 WHERE id=?', profile.id)
    await assert.rejects(
      subtitleEvidence(fx.store, fx.profile(), m.item),
      (e: HttpError) => e.status === 404,
    )
    fx.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', profile.id)

    const during = async (change: () => Promise<void> | void) =>
      subtitleEvidence(fx.store, fx.profile(), m.item, () => fx.profile(), { afterRead: change })
    // Rating raised for this profile while reading.
    await assert.rejects(
      during(() => void fx.store.run('UPDATE profiles SET age_limit=7 WHERE id=?', profile.id)),
      (e: HttpError) => e.status === 404,
    )
    fx.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', profile.id)
    // File withdrawn or reassigned while reading.
    await assert.rejects(
      during(() => void fx.store.run("UPDATE files SET present=0 WHERE id='film-a'")),
      (e: HttpError) => e.status === 404,
    )
    fx.store.run("UPDATE files SET present=1 WHERE id='film-a'")
    // Active profile switched while reading (http.ts checkedProfile semantics).
    await assert.rejects(
      subtitleEvidence(fx.store, profile, m.item, () => {
        throw Object.assign(new HttpError(409, 'The active profile changed.'))
      }),
      (e: HttpError) => e.status === 409,
    )
    // Caption replaced while reading: the hash read earlier no longer describes it.
    const original = await readFile(m.en)
    const replaced = await during(async () => {
      await writeFile(m.en, 'replacement bytes')
    })
    assert.equal(byId(replaced).get('film-a-en')!.reason, 'changed')
    await writeFile(m.en, original)
    for (const n of readdirSync(fx.state)) await rm(join(fx.state, n))
    writeOwner(fx.catalogue, [await record(m.media, m.en, 'en')])
    // Media modified while reading.
    const touched = await during(async () => {
      const later = new Date(Date.now() + 9000)
      await utimes(m.media, later, later)
    })
    assert.ok(touched.captions.every((c) => c.reason === 'changed'))
    for (const n of readdirSync(fx.state)) await rm(join(fx.state, n))
    writeOwner(fx.catalogue, [await record(m.media, m.en, 'en')])
    // Sidecar row repointed while reading.
    const other = await captionBytes(join(fx.root, 'Film (2026)', 'film-a.other.en.srt'), 'Other.')
    const repointed = await during(
      () => void fx.store.run("UPDATE subtitles SET path=? WHERE id='film-a-en'", other),
    )
    assert.equal(byId(repointed).get('film-a-en')!.reason, 'changed')
    fx.store.run("UPDATE subtitles SET path=? WHERE id='film-a-en'", m.en)
    // Sidecar removed while reading: it is simply not listed.
    const removed = await during(
      () => void fx.store.run("DELETE FROM subtitles WHERE id='film-a-pt'"),
    )
    assert.deepEqual(
      removed.captions.map((c) => c.captionId),
      ['film-a-en'],
    )
    assert.equal(removed.captions[0].status, 'sampled')
  } finally {
    await rm(fx.scratch, { recursive: true, force: true })
  }
})

test('route adapter: exact scope, method and parameters', async () => {
  const fx = await evidenceFixture('route')
  try {
    const m = await movie(fx)
    writeOwner(fx.catalogue, [await record(m.media, m.en, 'en')])
    const call = (path: string, query = '', method = 'GET') =>
      routeSubtitleEvidence({
        store: fx.store,
        current: fx.profile(),
        fresh: () => fx.profile(),
        method,
        path,
        query: new URLSearchParams(query),
      })
    assert.equal(await call('media-versions/film'), null)
    const ok = await call('subtitle-evidence/film', 'file=film-a')
    assert.equal(ok!.status, 200)
    assert.equal(byId(ok!.body).get('film-a-en')!.status, 'sampled')
    assertSafe(ok!.body, fx)
    const status = async (path: string, query = '', method = 'GET') =>
      call(path, query, method).then(
        () => 200,
        (e: HttpError) => e.status,
      )
    assert.equal(await status('subtitle-evidence/film', ''), 400)
    assert.equal(await status('subtitle-evidence/film', `file=${'x'.repeat(101)}`), 400)
    assert.equal(await status('subtitle-evidence/film', 'file=film-a&episode='), 400)
    assert.equal(await status('subtitle-evidence/film', 'file=film-a', 'POST'), 404)
    assert.equal(await status('subtitle-evidence/film/extra', 'file=film-a'), 404)
    assert.equal(await status('subtitle-evidence/%E0%A4%A', 'file=film-a'), 404)
    assert.equal(await status('subtitle-evidence/', 'file=film-a'), 404)
    assert.equal(await status('subtitle-evidence/other', 'file=film-a'), 404)
    assert.equal(await status('subtitle-evidence/film', 'file=film-a&episode=e1'), 404)
  } finally {
    await rm(fx.scratch, { recursive: true, force: true })
  }
})
