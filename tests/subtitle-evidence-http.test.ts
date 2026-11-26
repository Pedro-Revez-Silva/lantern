import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rm, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { handleRequest } from '../src/server/http.ts'
import { scanLibrary } from '../src/server/library.ts'
import {
  captionBytes,
  evidenceFixture,
  mediaBytes,
  sha256,
  writeOwner,
} from './helpers/subtitle-evidence.ts'

test('native scan discovers canonical owner PT-PT captions and the mounted route checks their exact bytes', async () => {
  const fx = await evidenceFixture('http-scan')
  try {
    const media = await mediaBytes(join(fx.root, 'Fixture.Film.2026.mp4'), 'film')
    const stem = media.slice(0, -4)
    const en = await captionBytes(`${stem}.subtitler.en.srt`, 'Hello.')
    const pt = await captionBytes(`${stem}.subtitler.pt-PT.pt.srt`, 'Olá.')
    await captionBytes(`${stem}.subtitler.pt-BR.pt.srt`, 'Brazil.')
    await captionBytes(`${stem}.subtitler.pt.pt.srt`, 'Generic.')
    await captionBytes(`${stem}.subtitler.pt-BR.pt-PT.pt.srt`, 'Ambiguous.')
    const source = await readFile(media)
    const result = await scanLibrary(fx.store)
    assert.equal(result.files, 1)
    const file = fx.store.one('SELECT id,title_id FROM files WHERE path=?', media)!
    fx.store.run('UPDATE titles SET age_rating=12 WHERE id=?', file.title_id)
    const captions = fx.store.all(
      'SELECT id,language,path FROM subtitles WHERE file_id=? ORDER BY language',
      file.id,
    )
    assert.deepEqual(
      captions.map((c) => [c.language, c.path]),
      [
        ['en', en],
        ['pt-PT', pt],
      ],
    )
    writeOwner(fx.catalogue, [
      { path: media, language: 'en', output: en, sha: await sha256(en) },
      {
        path: media,
        language: 'pt-PT',
        output: pt,
        sha: await sha256(pt),
        data: {
          content: {
            status: 'translated_from_accepted_subtitle',
            translation_words_unverified: true,
          },
          timing: { method: 'inherited_accepted_source_timestamps' },
        },
      },
    ])
    const url = `http://lantern.local/api/subtitle-evidence/${file.title_id}?file=${file.id}`
    const get = (headers: Record<string, string> = {}) =>
      handleRequest(
        fx.store,
        new Request(url, {
          headers: {
            Cookie: `lantern_device=${fx.raw}`,
            'X-Lantern-Profile': fx.profile().id,
            ...headers,
          },
        }),
      )
    assert.equal((await handleRequest(fx.store, new Request(url))).status, 401)
    assert.equal((await get({ 'X-Lantern-Profile': 'another-profile' })).status, 409)
    const response = await get()
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.deepEqual(
      body.captions.map((c: { status: string; timing: string }) => [c.status, c.timing]),
      [
        ['sampled', 'sampled'],
        ['translated_unverified', 'inherited'],
      ],
    )
    assert.match(response.headers.get('Cache-Control') ?? '', /no-store/)
    const text = JSON.stringify(body)
    for (const privateValue of [
      fx.scratch,
      '.srt',
      '.mp4',
      'sk-provider-secret',
      'private-release',
      'sha',
      'output',
    ])
      assert.ok(!text.includes(privateValue), privateValue)
    await writeFile(pt, '1\n00:00:01,000 --> 00:00:03,000\nChanged words.\n')
    const changed = await (await get()).json()
    assert.equal(
      changed.captions.find((c: { captionId: string }) => c.captionId === captions[1].id).reason,
      'changed',
    )
    fx.store.run('UPDATE profiles SET age_limit=7 WHERE id=?', fx.profile().id)
    assert.equal((await get()).status, 404)
    assert.deepEqual(await readFile(media), source)
  } finally {
    fx.store.close()
    await rm(fx.scratch, { recursive: true, force: true })
  }
})
