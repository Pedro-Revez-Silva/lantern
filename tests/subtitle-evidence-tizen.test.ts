import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  loadTvSubtitleEvidence,
  tvSubtitleChoices,
  tvSubtitleEvidenceNotice,
} from '../clients/tizen/subtitle-evidence.ts'
import { routeSubtitleEvidence } from '../src/server/subtitle-evidence.ts'
import {
  captionBytes,
  evidenceFixture,
  mediaBytes,
  sha256,
  writeOwner,
} from './helpers/subtitle-evidence.ts'

test('TV helper labels choices from the real adapter without changing ids, order or selection, and fails quietly', async () => {
  const fx = await evidenceFixture('tizen')
  try {
    fx.store.run(
      "INSERT INTO titles (id,name,kind,age_rating,year) VALUES ('show','Fixture show','series',12,2026)",
    )
    fx.store.run(
      "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('e1','show',1,1,'One')",
    )
    const media = await mediaBytes(join(fx.root, 'Show', 'S01E01.mp4'), 'e1')
    fx.store.run(
      "INSERT INTO files (id,title_id,episode_id,path,mime) VALUES ('f1','show','e1',?,'video/mp4')",
      media,
    )
    const en = await captionBytes(join(fx.root, 'Show', 'S01E01.subtitler.en.srt'), 'Hi.')
    const pt = await captionBytes(join(fx.root, 'Show', 'S01E01.pt-PT.srt'), 'Olá.')
    fx.store.run(
      "INSERT INTO subtitles (id,file_id,path,language,label) VALUES ('en','f1',?,'en','English'),('pt','f1',?,'pt-PT','Português (Portugal)')",
      en,
      pt,
    )
    writeOwner(fx.catalogue, [
      {
        path: media,
        language: 'en',
        output: en,
        sha: await sha256(en),
        data: { content: { status: 'not_checked' }, timing: { method: 'ffsubsync_vad' } },
      },
    ])
    const paths: string[] = []
    // The TV app's authenticated request, routed to the real adapter.
    const request = async (path: string) => {
      paths.push(path)
      const url = new URL(path, 'http://lantern.local/api/')
      const routed = await routeSubtitleEvidence({
        store: fx.store,
        current: fx.profile(),
        fresh: () => fx.profile(),
        method: 'GET',
        path: url.pathname.replace(/^\/api\//, ''),
        query: url.searchParams,
      })
      return routed!.body
    }
    const item = { titleId: 'show', episodeId: 'e1', fileId: 'f1' }
    const evidence = await loadTvSubtitleEvidence(request, item)
    assert.deepEqual(paths, ['subtitle-evidence/show?file=f1&episode=e1'])
    const tracks = [
      { id: 'en', label: 'English', language: 'en' },
      { id: 'pt', label: 'Português (Portugal)', language: 'pt-PT' },
      { id: 'embedded-3', label: 'Embedded', language: 'en' },
    ]
    assert.deepEqual(tvSubtitleChoices(tracks, evidence), [
      { id: 'en', label: 'English · Timing only' },
      { id: 'pt', label: 'Português (Portugal) · No check record' },
      { id: 'embedded-3', label: 'Embedded' },
    ])
    assert.equal(
      tvSubtitleEvidenceNotice(evidence, 'en', 'en'),
      'Timing only: Only the timing was checked; the words were not compared with the audio. Timing was aligned to speech patterns, which does not check the words.',
    )
    assert.equal(
      tvSubtitleEvidenceNotice(evidence, 'pt', 'pt-PT'),
      'No check record: The subtitle manager has no record for this exact subtitle file.',
    )
    assert.equal(tvSubtitleEvidenceNotice(evidence, 'off', 'en'), null)
    assert.equal(tvSubtitleEvidenceNotice(evidence, null, 'en'), null)
    assert.equal(tvSubtitleEvidenceNotice(evidence, 'embedded-3', 'en'), null)

    // Hidden title: the adapter refuses; the TV helper resolves empty.
    fx.store.run('UPDATE profiles SET age_limit=7 WHERE id=?', fx.profile().id)
    assert.equal((await loadTvSubtitleEvidence(request, item)).size, 0)
    fx.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', fx.profile().id)
    // Failures, slow servers, malformed or disabled responses never surface.
    assert.equal(
      (await loadTvSubtitleEvidence(async () => Promise.reject(new Error('down')), item)).size,
      0,
    )
    const started = Date.now()
    assert.equal((await loadTvSubtitleEvidence(() => new Promise(() => {}), item, 50)).size, 0)
    assert.ok(Date.now() - started < 1000)
    for (const body of [
      null,
      'text',
      {
        enabled: false,
        captions: [{ captionId: 'en', status: 'sampled', timing: 'sampled', reason: null }],
      },
      {
        enabled: true,
        captions: [{ captionId: 'en', status: 'verified', timing: 'sampled', reason: null }],
      },
      {
        enabled: true,
        captions: [{ captionId: 'en', status: 'sampled', timing: 'sampled', reason: 'changed' }],
      },
      {
        enabled: true,
        captions: [{ captionId: 'en', status: 'unavailable', timing: 'unknown', reason: 'path' }],
      },
    ])
      assert.equal(
        (await loadTvSubtitleEvidence(async () => body, item)).size,
        0,
        JSON.stringify(body),
      )
    assert.equal((await loadTvSubtitleEvidence(request, { ...item, fileId: null })).size, 0)
  } finally {
    fx.store.close()
    await rm(fx.scratch, { recursive: true, force: true })
  }
})
