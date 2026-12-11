/**
 * Isolated fixture for reviewed combined-download import
 * (docs/combined-download-review.md): the reviewed-upgrade acquisition fixture
 * (native administrator, on-disk SQLite, loopback Prowlarr/qBittorrent) with a
 * tracked, completed, ordinary series download whose multi-file payload holds
 * one generated combined-episode source (`combinedSource`, exact frame indices,
 * part lumas and tones) and one plain episode file. Fixture-only evidence:
 * never a deployed-service acceptance.
 */
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { id, type Row } from '../../src/server/store.ts'
import { requestTitle, selectProfile } from '../../src/server/domain.ts'
import { updateAcquisitionPolicy } from '../../src/server/acquisition-policy.ts'
import { searchReleases, dispatchRelease, refreshJob } from '../../src/server/acquisition.ts'
import { handleRequest } from '../../src/server/http.ts'
import type {
  CombinedDownloadFacts,
  CombinedDownloadReceipt,
  CombinedDownloadReview,
} from '../../src/lib/combined-downloads.ts'
import type { PlaybackSession } from '../../src/lib/types.ts'
import { buildTorrent } from './bittorrent-v2.ts'
import { upgradeFixture, sha256 } from './acquisition-upgrades.ts'
import { PARTS, combinedSource, plainEpisode, type Part } from './combined-episodes.ts'

export const TITLE = 'pack'
export const PACK = 'Pack.Show.S01'
export const COMBINED = `${PACK}/Pack.Show.S01E01-E04.mov`
export const OTHER = `${PACK}/Pack.Show.S01E05.mp4`
export const PATH = 'manage/combined-downloads'

export async function downloadFixture(
  t: TestContext,
  options: {
    version?: 'v1' | 'hybrid' | 'v2'
    parts?: readonly Part[]
    seasons?: number[]
    ptPt?: boolean
  } = {},
) {
  const f = await upgradeFixture(t)
  const { store, state, downloads, root } = f
  store.run(
    "INSERT INTO titles(id,name,kind,year,age_rating,genres) VALUES ('pack','Pack Show','series',2026,12,'[]')",
  )
  store.run(
    `INSERT INTO episodes VALUES ('pack-e1','pack',1,1,'One'),('pack-e2','pack',1,2,'Two'),
     ('pack-e3','pack',1,3,'Three'),('pack-e4','pack',1,4,'Four'),('pack-e5','pack',1,5,'Five'),
     ('pack-e6','pack',1,6,'Six'),('pack-s2e1','pack',2,1,'Later')`,
  )
  updateAcquisitionPolicy(store, store.one('SELECT * FROM titles WHERE id=?', TITLE)!, {
    audioMode: options.ptPt ? 'pt-PT' : 'auto',
    originalLanguage: 'en',
    minHeight: 0,
    maxHeight: null,
    note: '',
  })
  const seasons = options.seasons ?? [1]
  requestTitle(store, f.owner(), TITLE, seasons)
  const built = buildTorrent(
    options.version ?? 'v1',
    [
      { path: COMBINED, content: Buffer.from(`combined:${id()}`) },
      { path: OTHER, content: Buffer.from(`other:${id()}`) },
    ],
    { name: PACK },
  )
  state.known.push(built)
  state.artifacts.set(String(state.releases.length), built.bytes)
  state.releases.push({
    title: `Pack Show 2026 S01E01-E05 ${options.ptPt ? 'PT-PT' : 'English'} WEB`,
  })
  if (options.ptPt) {
    state.indexers[0].definitionName = 'RegionalDub'
    Object.assign(store.options, { ptPtIndexerId: 7, ptPtIndexerName: 'RegionalDub' })
  }
  const candidates = await searchReleases(store, f.owner(), TITLE)
  assert.equal(candidates.results.length, 1)
  assert.deepEqual(candidates.results[0].rejected, [])
  const job = await dispatchRelease(
    store,
    f.owner(),
    TITLE,
    candidates.results[0].id,
    'The payload holds episodes one to four in one file and episode five alone.',
    seasons,
  )
  assert.equal(state.adds.length, 1)
  // The downloader finished: generated media where it was told to save.
  const torrent = state.torrents[0]
  const generated = await combinedSource(join(root, 'generated'), 'Gen', options.parts ?? PARTS)
  const combined = join(downloads, COMBINED),
    other = join(downloads, OTHER)
  await mkdir(dirname(combined), { recursive: true })
  await copyFile(generated.path, combined)
  await plainEpisode(other)
  const sizes = new Map([
    [COMBINED, (await stat(combined)).size],
    [OTHER, (await stat(other)).size],
  ])
  Object.assign(torrent, { progress: 1, amount_left: 0, state: 'uploading' })
  torrent.fileList = torrent.fileList.map((file) => ({
    ...file,
    size: sizes.get(file.name),
    progress: 1,
  }))
  const current = await refreshJob(store, f.owner(), job.id)
  assert.equal(current.state, 'validating')
  const index = torrent.fileList.find((file) => file.name === COMBINED)!.index as number
  const otherIndex = torrent.fileList.find((file) => file.name === OTHER)!.index as number
  const hashes = { combined: await sha256(combined), other: await sha256(other) }
  /** Raw production-handler request with the active profile header. */
  const request = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    profile = f.ownerId,
  ) => {
    const response = await handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${f.raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'X-Lantern-Profile': profile,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
    const type = response.headers.get('Content-Type') ?? ''
    const data = type.includes('json')
      ? await response.json()
      : method === 'HEAD'
        ? null
        : Buffer.from(await response.arrayBuffer())
    return { status: response.status, data: data as Row & Buffer, headers: response.headers }
  }
  const json = async <T>(
    method: string,
    path: string,
    body?: unknown,
    status = 200,
    profile = f.ownerId,
  ) => {
    const result = await request(method, path, body, {}, profile)
    assert.equal(result.status, status, `${method} ${path}: ${JSON.stringify(result.data)}`)
    return result.data as unknown as T
  }
  const count = (table: string) => Number(store.one(`SELECT COUNT(*) n FROM ${table}`)!.n)
  const inspect = () =>
    json<CombinedDownloadFacts>('GET', `${PATH}/jobs/${job.id}/candidates/${index}`)
  const review = async (ranges: { episodeId: string; start: number; end: number }[]) => {
    const facts = await inspect()
    return json<CombinedDownloadReview>(
      'POST',
      `${PATH}/reviews`,
      {
        candidateId: facts.candidateId,
        ranges,
        evidence: 'Watched every boundary in an external player; English audio.',
      },
      201,
    )
  }
  const confirm = (r: CombinedDownloadReview, status = 200) =>
    json<CombinedDownloadReceipt>(
      'POST',
      `${PATH}/reviews/${r.id}/confirm`,
      { digest: r.digest, acknowledge: true },
      status,
    )
  const open = (
    episodeId: string,
    receipt: CombinedDownloadReceipt,
    extra: Record<string, unknown> = {},
  ) =>
    json<PlaybackSession>('POST', `media-versions/${TITLE}/playback`, {
      episodeId,
      fileId: receipt.fileId,
      segmentId: receipt.segments.find((s) => s.episodeId === episodeId)!.segmentId,
      mode: 'auto',
      ...extra,
    })
  const switchTo = (profileId: string) => selectProfile(store, f.device, profileId)
  return {
    ...f,
    job,
    index,
    otherIndex,
    combined,
    other,
    hashes,
    generated,
    request,
    json,
    count,
    inspect,
    review,
    confirm,
    open,
    switchTo,
    write: writeFile,
  }
}
export type DownloadFixture = Awaited<ReturnType<typeof downloadFixture>>
export const api = (url: string) => url.replace(/^\/api\//, '')
export async function playlist(f: DownloadFixture, session: PlaybackSession, level: string) {
  const result = await f.request(
    'GET',
    api(session.url).replace('master.m3u8', `level/${level}.m3u8`),
  )
  assert.equal(result.status, 200)
  const text = (result.data as Buffer).toString()
  return {
    durations: [...text.matchAll(/#EXTINF:([\d.]+),/g)].map((m) => Number(m[1])),
    uris: [...text.matchAll(/^\.\.\/(segment\/.+)$/gm)].map((m) => m[1]),
  }
}
export async function chunkFile(f: DownloadFixture, session: PlaybackSession, uri: string) {
  const result = await f.request('GET', `playback/${session.id}/${uri}`)
  assert.equal(result.status, 200, `${uri}: ${String(result.data)}`)
  const path = join(f.root, `chunk-${id()}.ts`)
  await writeFile(path, result.data as Buffer)
  return { path, headers: result.headers }
}
