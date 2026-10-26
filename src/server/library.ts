import { mediaPath, inside, LOCAL_MEDIA_FORMATS } from './media-paths.ts'
import { checkpoint, executionSignal } from './execution.ts'
import { sourceNumbers, findSeriesSource, mapSourceEpisode } from './series-matching.ts'
import { acquisitionMissing } from './acquisition-config.ts'
import { createReadStream } from 'node:fs'
import { readdir, realpath, stat, readFile } from 'node:fs/promises'
import { basename, dirname, extname, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import { Store, digest, fail, type Row } from './store.ts'
import { titleRow } from './domain.ts'
import type { LibraryStatus, Profile } from '../lib/types.ts'

const mimeTypes: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
}
export async function permittedPath(store: Store, path: string) {
  return mediaPath(store, path)
}
export async function probe(
  path: string,
  signal?: AbortSignal,
): Promise<{ duration: number; resolution: string | null }> {
  return new Promise((resolveResult) => {
    if (signal?.aborted) {
      resolveResult({ duration: 0, resolution: null })
      return
    }
    const child = spawn(
      'ffprobe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file,pipe',
        '-format_whitelist',
        LOCAL_MEDIA_FORMATS,
        '-show_entries',
        'format=duration:stream=height',
        '-of',
        'json',
        path,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    )
    let output = ''
    let done = false
    const finish = (result: { duration: number; resolution: string | null }) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      resolveResult(result)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish({ duration: 0, resolution: null })
    }, 10000)
    const abort = () => {
      child.kill('SIGKILL')
      finish({ duration: 0, resolution: null })
    }
    signal?.addEventListener('abort', abort, { once: true })
    child.stdout.on('data', (chunk) => {
      if (output.length < 64000) output += chunk.toString()
    })
    child.on('error', () => finish({ duration: 0, resolution: null }))
    child.on('close', () => {
      try {
        const data = JSON.parse(output)
        const height = data.streams?.find((s: Row) => s.height)?.height
        finish({
          duration: Number(data.format?.duration) || 0,
          resolution: height ? `${height}p` : null,
        })
      } catch {
        finish({ duration: 0, resolution: null })
      }
    })
  })
}
export async function scanLibrary(store: Store) {
  if (!store.options.mediaRoot)
    return fail(400, 'Configure LANTERN_MEDIA_ROOT before scanning your library.')
  const root = await realpath(store.options.mediaRoot).catch(() =>
    fail(400, 'The configured library folder is unavailable.'),
  )
  const downloadRoot = store.options.downloadRoot
    ? await realpath(store.options.downloadRoot).catch(() => null)
    : null
  const candidates: string[] = []
  async function walk(directory: string, depth = 0) {
    if (depth > 12) return
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      const path = resolve(directory, entry.name)
      if (downloadRoot && inside(downloadRoot, path)) continue
      if (entry.isDirectory()) await walk(path, depth + 1)
      else if (entry.isFile() && mimeTypes[extname(path).toLowerCase()]) candidates.push(path)
      if (candidates.length > 500)
        fail(400, 'This PoC scans up to 500 files. Choose a smaller library folder.')
    }
  }
  await walk(root)
  const discovered: {
    path: string
    name: string
    year: number
    titleId: string
    fileId: string
    episode: { season: number; number: number; index: number } | null
    episodeId: string | null
    subtitles: { path: string; language: string; label: string }[]
    duration: number
    resolution: string | null
    numbering: {
      sourceId: string | null
      revision: string | null
      season: number
      number: number
      evidence: string
    } | null
  }[] = []
  for (const path of candidates) {
    const verified = await permittedPath(store, path)
    checkpoint(store)
    const info = await probe(verified, executionSignal(store, 10000))
    const filename = basename(path, extname(path))
    const marker = /[ ._-](?:S\d{1,3}[ ._-]*E\d{1,4}|\d{1,3}x\d{1,4})/i.exec(filename),
      numbers = sourceNumbers(filename)
    if (marker && numbers.kind !== 'episode')
      fail(409, 'Combined or ambiguous episode files need explicit segment review before scanning.')
    const episode =
      marker && numbers.kind === 'episode'
        ? { season: numbers.season, number: numbers.number, index: marker.index }
        : null
    const yearMatch = /[ (._-]((?:19|20)\d{2})(?:[ )._-]|$)/.exec(filename)
    const end = episode?.index ?? yearMatch?.index ?? filename.length
    const name =
      filename.slice(0, end).replace(/[._]/g, ' ').replace(/\s+/g, ' ').trim() || filename
    const year = yearMatch ? Number(yearMatch[1]) : 0
    const matches = store
      .all('SELECT id,name,year,kind FROM titles')
      .filter(
        (t) =>
          t.name.toLocaleLowerCase() === name.toLocaleLowerCase() &&
          (!year || t.year === year) &&
          t.kind === (episode ? 'series' : 'movie'),
      )
    if (matches.length > 1)
      fail(
        409,
        `Ambiguous library match for ${name}. Resolve the duplicate catalogue identities before scanning.`,
      )
    const knownFiles = store.all('SELECT title_id,episode_id FROM files WHERE path=?', verified)
    if (knownFiles.length > 1)
      fail(
        409,
        'This library path is mapped to multiple catalogue identities. Resolve the mapping before scanning.',
      )
    const knownFile = knownFiles[0]
    const existing = matches[0]
    const titleId =
      knownFile?.title_id ??
      existing?.id ??
      `library-${digest(`${name.toLocaleLowerCase()}|${year}|${episode ? 'series' : 'movie'}`).slice(0, 24)}`
    const fileId = `file-${digest(verified).slice(0, 24)}`
    let episodeId =
      knownFile?.episode_id ??
      (episode
        ? (store.one(
            'SELECT id FROM episodes WHERE title_id=? AND season=? AND number=?',
            titleId,
            episode.season,
            episode.number,
          )?.id ?? `${titleId}-s${episode.season}e${episode.number}`)
        : null)
    let numbering =
      episode && numbers.kind === 'episode'
        ? {
            sourceId: null as string | null,
            revision: null as string | null,
            season: numbers.season,
            number: numbers.number,
            evidence: knownFile?.episode_id
              ? 'Existing file binding retained; source numbering was not reinterpreted.'
              : 'Local catalogue numbering from filename; provider linking remains a separate explicit review.',
          }
        : null
    if (episode && !knownFile?.episode_id) {
      const source = findSeriesSource(store, titleId, 'library', 0, filename),
        provider = store.one('SELECT title_id FROM title_metadata WHERE title_id=?', titleId)
      if (source || provider) {
        const mapped =
          (source ? mapSourceEpisode(store, source, episode.season, episode.number) : null) ??
          fail(
            409,
            `Review library source numbering and native metadata for ${name} before scanning. Existing file presence was retained.`,
          )
        episodeId = mapped.id
        numbering = {
          sourceId: source!.id,
          revision: source!.revision,
          season: numbers.kind === 'episode' ? numbers.season : episode.season,
          number: numbers.kind === 'episode' ? numbers.number : episode.number,
          evidence:
            store.one(
              'SELECT evidence FROM episode_aliases WHERE source_id=? AND season=? AND number=?',
              source!.id,
              numbering!.season,
              numbering!.number,
            )?.evidence ?? source!.evidence,
        }
        episode.season = mapped.season
        episode.number = mapped.number
      }
    }
    const subtitles: { path: string; language: string; label: string }[] = []
    const siblings = await readdir(dirname(path))
    for (const sibling of siblings) {
      if (!sibling.startsWith(`${filename}.`)) continue
      const match = /\.(en|eng|pt-PT|pt_PT)\.(srt|vtt)$/i.exec(sibling)
      if (!match) continue // Generic Portuguese and pt-BR never silently satisfy pt-PT.
      const language = /^en/i.test(match[1]) ? 'en' : 'pt-PT'
      subtitles.push({
        path: await permittedPath(store, resolve(dirname(path), sibling)),
        language,
        label: language === 'en' ? 'English' : 'Português (Portugal)',
      })
    }
    discovered.push({
      path: verified,
      name,
      year,
      titleId,
      fileId,
      episode,
      episodeId,
      subtitles,
      numbering,
      ...info,
    })
  }
  checkpoint(store)
  store.transaction(() => {
    store.run("UPDATE files SET present=0 WHERE source='library'")
    for (const item of discovered) {
      store.run(
        'INSERT OR IGNORE INTO titles (id,name,kind,year,duration,overview) VALUES (?,?,?,?,?,?)',
        item.titleId,
        item.name,
        item.episode ? 'series' : 'movie',
        item.year,
        item.duration,
        'Discovered in your media library. Metadata and age classification can be added by the administrator.',
      )
      if (item.episode)
        store.run(
          'INSERT OR IGNORE INTO episodes VALUES (?,?,?,?,?)',
          item.episodeId,
          item.titleId,
          item.episode.season,
          item.episode.number,
          `Episode ${item.episode.number}`,
        )
      store.run(
        `INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source) VALUES (?,?,?,?,?,?,?,1,'library')
        ON CONFLICT(id) DO UPDATE SET present=1,duration=excluded.duration,resolution=excluded.resolution`,
        item.fileId,
        item.titleId,
        item.episodeId,
        item.path,
        mimeTypes[extname(item.path).toLowerCase()],
        item.duration,
        item.resolution,
      )
      if (item.episodeId && item.numbering)
        store.run(
          'INSERT OR IGNORE INTO file_episode_sources (file_id,source_id,source_revision,source_season,source_episode,episode_id,evidence,origin) VALUES (?,?,?,?,?,?,?,?)',
          item.fileId,
          item.numbering.sourceId,
          item.numbering.revision,
          item.numbering.season,
          item.numbering.number,
          item.episodeId,
          item.numbering.evidence,
          'library',
        )
      store.run('DELETE FROM subtitles WHERE file_id=?', item.fileId)
      for (const sub of item.subtitles)
        store.run(
          'INSERT INTO subtitles VALUES (?,?,?,?,?)',
          digest(`${item.fileId}:${sub.path}`).slice(0, 32),
          item.fileId,
          sub.path,
          sub.language,
          sub.label,
        )
    }
    store.run(
      "INSERT INTO settings VALUES ('last_scan',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      new Date().toISOString(),
    )
  })
  return { files: discovered.length, titles: new Set(discovered.map((f) => f.titleId)).size }
}
export function libraryStatus(store: Store): LibraryStatus {
  return {
    mediaRootConfigured: Boolean(store.options.mediaRoot),
    files: store.one('SELECT COUNT(*) count FROM files WHERE present=1')!.count,
    titles: store.one('SELECT COUNT(*) count FROM titles')!.count,
    lastScan: store.one("SELECT value FROM settings WHERE key='last_scan'")?.value ?? null,
    demoMediaReady: Boolean(store.one("SELECT id FROM files WHERE source='demo' AND present=1")),
    acquisition: acquisitionMissing(store.options).length === 0 ? 'configured' : 'not-configured',
    playback: 'direct',
    subtitleLanguages: ['en', 'pt-PT'],
  }
}
export function parseRange(
  header: string | null,
  size: number,
): { start: number; end: number } | null {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header)
  if (!match || (!match[1] && !match[2]) || size <= 0) return fail(416, 'Invalid byte range.')
  let start: number, end: number
  if (!match[1]) {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) fail(416, 'Invalid byte range.')
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  }
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= size ||
    end < start
  )
    fail(416, 'Invalid byte range.')
  return { start, end }
}
export async function streamFile(store: Store, profile: Profile, fileId: string, request: Request) {
  const file =
    store.one('SELECT * FROM files WHERE id=? AND present=1', fileId) ??
    fail(404, 'The media file is unavailable.')
  titleRow(store, profile, file.title_id)
  const path = await permittedPath(store, file.path)
  const info = await stat(path)
  if (!info.isFile()) return fail(404, 'The media file is unavailable.')
  let range
  try {
    range = parseRange(request.headers.get('Range'), info.size)
  } catch {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${info.size}`, 'Accept-Ranges': 'bytes' },
    })
  }
  const headers = new Headers({
    'Content-Type': file.mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  headers.set('Content-Length', String(range ? range.end - range.start + 1 : info.size))
  if (range) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${info.size}`)
  return new Response(
    request.method === 'HEAD'
      ? null
      : (Readable.toWeb(createReadStream(path, range ?? {})) as ReadableStream),
    { status: range ? 206 : 200, headers },
  )
}
export async function subtitleFile(store: Store, profile: Profile, subtitleId: string) {
  const sub =
    store.one(
      'SELECT s.*,f.title_id FROM subtitles s JOIN files f ON f.id=s.file_id WHERE s.id=? AND f.present=1',
      subtitleId,
    ) ?? fail(404, 'Subtitle unavailable.')
  titleRow(store, profile, sub.title_id)
  const path = await permittedPath(store, sub.path)
  if ((await stat(path)).size > 2_000_000)
    return fail(400, 'Subtitle file exceeds the PoC size limit.')
  let contents = (await readFile(path, 'utf8')).replace(/^\uFEFF/, '')
  if (extname(path).toLowerCase() === '.srt')
    contents = 'WEBVTT\n\n' + contents.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
  return new Response(contents, {
    headers: {
      'Content-Type': 'text/vtt; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
