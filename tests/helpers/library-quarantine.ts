/**
 * Reviewed library-quarantine fixture (docs/library-quarantine.md): the binding
 * fixture's generated films/shows libraries on an on-disk SQLite database, a
 * private recovery directory for `films`, and the real compiled media helper.
 * Requests go through the production handler with the owner's device cookie.
 */
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { buildMediaFilesystem } from '../../scripts/build-media-fs.mts'
import { bindingFixture, sha256 } from './file-bindings.ts'
import { handleRequest } from '../../src/server/http.ts'
import { scanLibrary } from '../../src/server/library.ts'
import type { StoreOptions } from '../../src/server/store.ts'

const run = promisify(execFile)
let tools: Promise<{ dir: string; helper: string }> | undefined
/** One compiled helper per test process, on disk, removed by `releaseHelper`. */
export function mediaHelper() {
  tools ??= (async () => {
    await mkdir(resolve('.data/test-tmp'), { recursive: true })
    const dir = await realpath(await mkdtemp(resolve('.data/test-tmp/quarantine-tools-')))
    return { dir, helper: await buildMediaFilesystem(dir) }
  })()
  return tools
}
export async function releaseHelper() {
  if (!tools) return
  const { dir } = await tools
  tools = undefined
  await rm(dir, { recursive: true, force: true })
}

export async function quarantineFixture(
  t: TestContext,
  options: { extra?: Partial<StoreOptions>; caption?: boolean; helper?: string } = {},
) {
  const helper = options.helper ?? (await mediaHelper()).helper
  const f = await bindingFixture(t, {
    persistent: true,
    extra: { mediaFilesystemHelper: helper, ...options.extra },
  })
  const root = await realpath(f.root)
  const q = join(root, 'private-recovery')
  await mkdir(q, { mode: 0o700 })
  const libraries = f.store.options.libraries as { id: string; quarantine?: string }[]
  libraries.find((l) => l.id === 'films')!.quarantine = q
  const caption = join(f.films, 'Alpha (2020).en.srt')
  if (options.caption !== false) {
    await writeFile(caption, '1\n00:00:00,500 --> 00:00:02,000\nGenerated caption.\n')
    await scanLibrary(f.store)
  }
  const request = async (
    path: string,
    init: { method?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {},
  ) => {
    const method =
      init.method ?? (init.body === undefined && init.raw === undefined ? 'GET' : 'POST')
    // The current Store (a restore test may reopen the database in place).
    const response = await handleRequest(
      f.state.store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${f.raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
          ...init.headers,
        },
        ...(init.raw !== undefined
          ? { body: init.raw }
          : init.body === undefined
            ? {}
            : { body: JSON.stringify(init.body) }),
      }),
    )
    return response
  }
  const call = async (
    path: string,
    init: { method?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {},
  ) => {
    const response = await request(path, init)
    const text = await response.text()
    let body: any = null
    try {
      body = JSON.parse(text || 'null')
    } catch {
      body = text
    }
    return { status: response.status, body, text, headers: response.headers }
  }
  const api = (path: string, body?: unknown) =>
    call(`manage/media-lifecycle/${path}`, body === undefined ? {} : { body })
  const ok = async (path: string, body: unknown, status: number) => {
    const result = await api(path, body)
    assert.equal(result.status, status, `${path}: ${result.text}`)
    return result.body
  }
  const enable = async () => {
    const status = await api('status')
    assert.equal(status.status, 200, status.text)
    const review = await ok(
      'policy-previews',
      { action: 'enable', expectedRevision: status.body.policy.revision },
      201,
    )
    return ok(
      `policy-previews/${review.id}/confirm`,
      { digest: review.digest, acknowledge: true },
      200,
    )
  }
  const quarantine = async (fileIds: string[]) => {
    const review = await ok('quarantine-previews', { fileIds }, 201)
    const receipt = await ok(
      `quarantine-previews/${review.id}/confirm`,
      { digest: review.digest, acknowledge: true },
      200,
    )
    return { review, receipt }
  }
  const recover = async (operationId: string) => {
    const review = await ok('recovery-previews', { operationId }, 201)
    const receipt = await ok(
      `recovery-previews/${review.id}/confirm`,
      { digest: review.digest, acknowledge: true },
      200,
    )
    return { review, receipt }
  }
  const reconcile = async (libraryId = 'films') => {
    const review = await ok('reconciliation-previews', { libraryId }, 201)
    const receipt = await ok(
      `reconciliation-previews/${review.id}/confirm`,
      { digest: review.digest, acknowledge: true },
      200,
    )
    return { review, receipt }
  }
  /** A current tracked web/Samsung-style session: offer, confirm ownership, read Original, stop. */
  const playTracked = async (fileId: string) => {
    const start = await call('playback', { body: { fileId, mode: 'direct' } })
    if (start.status !== 200) return { status: start.status, bytes: null as Buffer | null }
    const owned = await call(`playback/${start.body.id}/ownership`, {
      body: {},
      headers: { 'X-Lantern-Profile': f.ownerId },
    })
    assert.equal(owned.status, 200, owned.text)
    const media = await request(String(owned.body.url).replace(/^\/api\//, ''), {
      headers: { 'X-Lantern-Profile': f.ownerId },
    })
    const bytes = media.ok ? Buffer.from(await media.arrayBuffer()) : null
    await call(`playback/${start.body.id}/stop`, {
      body: {},
      headers: { 'X-Lantern-Profile': f.ownerId },
    })
    return { status: media.status, bytes }
  }
  return {
    ...f,
    root,
    q,
    caption,
    helper,
    request,
    call,
    api,
    ok,
    enable,
    quarantine,
    recover,
    reconcile,
    playTracked,
  }
}
export type QuarantineFixture = Awaited<ReturnType<typeof quarantineFixture>>

/** Bytes, decoded by FFmpeg: exit status 0 and the counted video frames. */
export async function decodedFrames(path: string) {
  const { stdout } = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-count_frames',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=nb_read_frames',
      '-of',
      'csv=p=0',
      path,
    ],
    { timeout: 60000 },
  )
  return Number(stdout.trim())
}
export { sha256 }
