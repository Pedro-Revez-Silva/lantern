import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { Store, HttpError } from '../src/server/store.ts'
import { mediaPath, readableMedia } from '../src/server/media-paths.ts'

test('a stored media or caption path that is not absolute is unavailable, whatever the working directory', (t) => {
  const base = resolve('.data/test-tmp')
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(base, 'relative-path-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'films'))
  writeFileSync(join(root, 'films', 'film.mp4'), 'video')
  writeFileSync(join(root, 'films', 'film.srt'), 'captions')
  const store = new Store(':memory:', { demo: false, mediaRoot: join(root, 'films') })
  t.after(() => store.close())
  assert.equal(mediaPath(store, join(root, 'films', 'film.mp4')), join(root, 'films', 'film.mp4'))
  const fromWorkingDirectory = relative(process.cwd(), join(root, 'films', 'film.mp4'))
  assert.throws(
    () => mediaPath(store, fromWorkingDirectory),
    (e) => e instanceof HttpError && e.status === 404,
  )
  assert.equal(
    readableMedia(store, relative(process.cwd(), join(root, 'films', 'film.srt'))),
    false,
  )
})
