import type { Profile, SeasonPresentation, TitlePresentation } from '../lib/types.ts'
import { fail, HttpError, type Row, type Store } from './store.ts'
import { titleRow } from './domain.ts'
import { mediaPath } from './media-paths.ts'
import { titleIdentity } from './title-identity.ts'
import { jellyfinMigrationSchemaPresent } from './jellyfin-migration-store.ts'
import { episodeLibraryScopeSql, fileLibraryAllowed } from './library-access.ts'
import { validSubtitleText, type Facts } from './jellyfin-migration-apply.ts'
import { statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { JELLYFIN_MIGRATION_LIMITS as LIMITS } from '../lib/jellyfin-migration.ts'
import { claimedFileBody, sameReadIdentity } from './media-file-reader.ts'
import {
  claimByFile,
  claimForPath,
  ensureSegmentSchema,
  segmentManaged,
} from './episode-segments.ts'
import { partsManaged, partsMemberInvolved } from './episode-parts-store.ts'

const STILL = /^jellyfin-migration\/episode-art\/([a-zA-Z0-9._:-]{1,100})\/([a-f0-9]{32})$/

const PERSON =
  /^jellyfin-migration\/person-art\/([a-zA-Z0-9._:-]{1,100})\/([a-f0-9]{32})\/([a-f0-9]{32})$/

export const episodeStillUrl = (episodeId: string, sha256: string) =>
  `/api/jellyfin-migration/episode-art/${encodeURIComponent(episodeId)}/${sha256.slice(0, 32)}`
export const castPhotoUrl = (titleId: string, personId: string, sha256: string) =>
  `/api/jellyfin-migration/person-art/${encodeURIComponent(titleId)}/${personId}/${sha256.slice(0, 32)}`

function castPhoto(store: Store, serverId: string, person: Facts['cast'][number]) {
  if (!person.person || !person.photo) return null
  const art = store.one<{ sha256: string; tag: string }>(
    'SELECT sha256,tag FROM jellyfin_migration_person_art WHERE server_id=? AND person_id=?',
    serverId,
    person.person,
  )
  return art && art.tag === person.photo ? art.sha256 : null
}

const day = (value: string | null) => (value ? value.slice(0, 10) : '')

export function migratedTitlePresentation(store: Store, title: Row): TitlePresentation | null {
  if (!jellyfinMigrationSchemaPresent(store)) return null
  const row = store.one(
    'SELECT facts,server_id FROM jellyfin_migration_title_facts WHERE title_id=?',
    title.id,
  )
  if (!row) return null
  const facts = JSON.parse(row.facts) as Facts
  const seasons =
    title.kind === 'series'
      ? Number(
          store.one(
            'SELECT COUNT(DISTINCT season) n FROM episodes WHERE title_id=? AND season>0',
            title.id,
          )!.n,
        ) || null
      : null
  const episodes =
    title.kind === 'series'
      ? Number(store.one('SELECT COUNT(*) n FROM episodes WHERE title_id=?', title.id)!.n) || null
      : null
  return {
    state: 'ready',
    source: 'jellyfin',
    identity: titleIdentity(store, title),
    message: '',
    facts: {
      overview: title.overview,
      tagline: facts.tagline,
      genres: JSON.parse(title.genres || '[]'),
      released: day(facts.premiere),
      lastAired: title.kind === 'series' ? day(facts.endDate) : '',
      runtime:
        title.kind === 'movie' && title.duration > 0 ? Math.round(title.duration / 60) : null,
      seasons,
      episodes,
      status: facts.status,
      originalName: facts.originalName,
      originalLanguage: '',
      languages: [],
      countries: facts.countries,
      studios: facts.studios,
      networks: [],
      certification: facts.officialRating || null,
      certificationCountry: '',
      backdrop: title.backdrop || undefined,
    },
    cast: facts.cast.slice(0, 20).map((p) => {
      const photo = castPhoto(store, row.server_id, p)
      return {
        name: p.name,
        role: p.role,
        image: photo ? castPhotoUrl(title.id, p.person!, photo) : '',
      }
    }),
    crew: facts.crew.slice(0, 8).map((p) => ({ name: p.name, role: p.role, image: '' })),
    related: [],
  }
}

export type MigratedTitleRating = { communityRating: number | null; criticRating: number | null }

const RATING_BATCH = 500

export function migratedTitleRatings(store: Store, titleIds: readonly string[]) {
  const ratings = new Map<string, MigratedTitleRating>()
  if (!titleIds.length || !jellyfinMigrationSchemaPresent(store)) return ratings
  for (let i = 0; i < titleIds.length; i += RATING_BATCH) {
    const batch = titleIds.slice(i, i + RATING_BATCH)
    for (const row of store.all<{ title_id: string; facts: string }>(
      `SELECT title_id,facts FROM jellyfin_migration_title_facts WHERE title_id IN (${batch.map(() => '?').join(',')})`,
      ...batch,
    )) {
      const facts = JSON.parse(row.facts) as Facts
      ratings.set(row.title_id, {
        communityRating: facts.communityRating ?? null,
        criticRating: facts.criticRating ?? null,
      })
    }
  }
  return ratings
}

export function migratedSeasonPresentation(
  store: Store,
  titleId: string,
  season: number,
): SeasonPresentation | null {
  if (!jellyfinMigrationSchemaPresent(store)) return null
  const rows = store.all(
    `SELECT e.id,e.name native_name,f.facts,a.sha256 FROM episodes e
     LEFT JOIN jellyfin_migration_episode_facts f ON f.episode_id=e.id
     LEFT JOIN jellyfin_migration_episode_art a ON a.episode_id=e.id
     WHERE e.title_id=? AND e.season=? AND (f.episode_id IS NOT NULL OR a.episode_id IS NOT NULL)
     ORDER BY e.number`,
    titleId,
    season,
  )
  if (!rows.length) return null
  return {
    state: 'ready',
    source: 'jellyfin',
    episodes: rows.map((r) => {
      const facts = r.facts ? JSON.parse(r.facts) : {}
      return {
        episodeId: r.id,
        name: facts.name || r.native_name,
        overview: facts.overview ?? '',
        still: r.sha256 ? episodeStillUrl(r.id, r.sha256) : '',
        runtime: facts.runtimeTicks ? Math.round(facts.runtimeTicks / 600_000_000) : null,
      }
    }),
  }
}

export function migrationCaptions(store: Store, fileId: string) {
  if (!jellyfinMigrationSchemaPresent(store)) return []
  const file = store.one('SELECT episode_id FROM files WHERE id=?', fileId)
  if (!file || (file.episode_id && splitEpisode(store, file.episode_id))) return []
  return store
    .all(
      'SELECT id,origin,path,language,label FROM jellyfin_migration_subtitles WHERE file_id=? ORDER BY language,label,rowid',
      fileId,
    )
    .filter((s) => {
      if (s.origin !== 'local') return true
      try {
        return mediaPath(store, s.path) === s.path
      } catch {
        return false
      }
    })
    .map((s) => ({ id: s.id as string, language: s.language as string, label: s.label as string }))
}

const MISSING = 'This artwork is not available.'

function stillRow(store: Store, profile: Profile, episodeId: string, version: string) {
  const row =
    store.one(
      `SELECT a.*,e.title_id FROM jellyfin_migration_episode_art a JOIN episodes e ON e.id=a.episode_id
       WHERE a.episode_id=? AND ${episodeLibraryScopeSql(store, profile, 'e.id')}`,
      episodeId,
    ) ?? fail(404, MISSING)
  titleRow(store, profile, row.title_id)
  if (!String(row.sha256).startsWith(version)) fail(404, MISSING)
  return row
}

function personRow(
  store: Store,
  profile: Profile,
  titleId: string,
  personId: string,
  version: string,
) {
  const title = titleRow(store, profile, titleId)
  const facts =
    store.one(
      'SELECT facts,server_id FROM jellyfin_migration_title_facts WHERE title_id=?',
      title.id,
    ) ?? fail(404, MISSING)
  const listed = (JSON.parse(facts.facts) as Facts).cast
    .slice(0, 20)
    .find((p) => p.person === personId)
  const sha256 = listed ? castPhoto(store, facts.server_id, listed) : null
  if (!sha256 || !sha256.startsWith(version)) fail(404, MISSING)
  return store.one(
    'SELECT * FROM jellyfin_migration_person_art WHERE server_id=? AND person_id=?',
    facts.server_id,
    personId,
  )!
}

function splitEpisode(store: Store, episodeId: string) {
  ensureSegmentSchema(store)
  return segmentManaged(store, episodeId) || partsManaged(store, episodeId)
}

const headers = {
  'Cache-Control': 'private, no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'Cross-Origin-Resource-Policy': 'same-origin',
}

const UNAVAILABLE_SUBTITLE = 'Subtitle unavailable.'
const CHANGED_SUBTITLE = 'The subtitle source changed. Open it again.'

function subtitleText(bytes: Uint8Array, format: 'srt' | 'vtt') {
  const text = validSubtitleText(bytes, format)
  if (text === null) return fail(404, UNAVAILABLE_SUBTITLE)
  const body =
    format === 'srt' ? 'WEBVTT\n\n' + text.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2') : text
  return new Response(body, {
    headers: {
      ...headers,
      'Content-Type': 'text/vtt; charset=utf-8',
      'Cache-Control': 'private, no-store',
    },
  })
}

export function migratedSubtitle(
  store: Store,
  profile: Profile,
  subtitleId: string,
  request?: Request,
  fresh: () => Profile = () => profile,
): Promise<Response> | null {
  if (!/^[a-f0-9]{32}$/.test(subtitleId) || !jellyfinMigrationSchemaPresent(store)) return null
  const row = subtitleOwner(store, profile, subtitleId)
  return row
    ? readMigratedSubtitle(store, profile, subtitleId, request, fresh, row).catch(refusal)
    : null
}

function refusal(error: unknown) {
  if (!(error instanceof HttpError)) throw error
  return Response.json(
    { error: error.message },
    {
      status: error.status,
      headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    },
  )
}

function subtitleOwner(store: Store, profile: Profile, subtitleId: string) {
  const row = store.one(
    `SELECT s.*,f.title_id,f.present,f.episode_id,f.path media,f.library_id FROM jellyfin_migration_subtitles s
     JOIN files f ON f.id=s.file_id WHERE s.id=?`,
    subtitleId,
  )
  if (!row) return null
  titleRow(store, profile, row.title_id)
  if (
    !row.present ||
    !fileLibraryAllowed(store, profile, row) ||
    (row.episode_id && splitEpisode(store, row.episode_id)) ||
    claimByFile(store, row.file_id) ||
    claimForPath(store, row.media) ||
    partsMemberInvolved(store, row.file_id, row.media)
  )
    return fail(404, UNAVAILABLE_SUBTITLE)
  return row
}

async function readMigratedSubtitle(
  store: Store,
  profile: Profile,
  subtitleId: string,
  request: Request | undefined,
  fresh: () => Profile,
  row: Row,
) {
  const sourcePath = mediaPath(store, row.media)
  if (row.origin !== 'local') return subtitleText(new Uint8Array(row.bytes), row.format)
  const path = mediaPath(store, row.path)
  if (path !== row.path) return fail(404, UNAVAILABLE_SUBTITLE)
  const [info, sourceInfo] = await Promise.all([
    stat(path, { bigint: true }),
    stat(sourcePath, { bigint: true }),
  ])
  if (!info.isFile() || !sourceInfo.isFile()) return fail(404, UNAVAILABLE_SUBTITLE)
  if (info.size > BigInt(LIMITS.subtitleBytes)) return fail(404, UNAVAILABLE_SUBTITLE)
  const validate = () => {
    const actor = fresh()
    if (actor.id !== profile.id || actor.accountId !== profile.accountId)
      fail(409, 'The active profile changed.')
    const live = subtitleOwner(store, actor, subtitleId)
    if (
      !live ||
      ['path', 'file_id', 'origin'].some((key) => live[key] !== row[key]) ||
      ['media', 'title_id', 'episode_id', 'library_id'].some((key) => live[key] !== row[key]) ||
      mediaPath(store, live.media) !== sourcePath ||
      mediaPath(store, live.path) !== path ||
      !sameReadIdentity(sourceInfo, statSync(sourcePath, { bigint: true })) ||
      claimForPath(store, path)
    )
      fail(409, CHANGED_SUBTITLE)
  }
  const body = await claimedFileBody(
    store,
    [
      {
        kind: 'file',
        id: row.file_id,
        libraryId: row.library_id ?? undefined,
        device: String(sourceInfo.dev),
        inode: String(sourceInfo.ino),
      },
      {
        kind: 'file',
        id: `subtitle:${subtitleId}`,
        libraryId: row.library_id ?? undefined,
        device: String(info.dev),
        inode: String(info.ino),
      },
    ],
    path,
    info,
    request?.signal ?? new AbortController().signal,
    validate,
    null,
  )
  const bytes = new Uint8Array(await new Response(body).arrayBuffer())
  validate()
  return subtitleText(bytes, row.format)
}

export function routeJellyfinMigrationMedia(
  store: Store,
  profile: Profile,
  method: string,
  path: string,
  request: Request,
): Response | null {
  const still = STILL.exec(path)
  const person = PERSON.exec(path)
  if (!still && !person) return null
  if (method !== 'GET' && method !== 'HEAD') return fail(405, 'This artwork is read-only.')
  if (!jellyfinMigrationSchemaPresent(store)) return fail(404, MISSING)
  const row = still
    ? stillRow(store, profile, still[1], still[2])
    : personRow(store, profile, person![1], person![2], person![3])
  const tagged = {
    ...headers,
    'Content-Type': row.mime,
    ETag: `"${row.sha256}"`,
    'Content-Disposition': 'inline',
  }
  if (request.headers.get('If-None-Match') === `"${row.sha256}"`)
    return new Response(null, { status: 304, headers: tagged })
  return new Response(method === 'HEAD' ? null : new Uint8Array(row.bytes), {
    status: 200,
    headers: { ...tagged, 'Content-Length': String(row.size) },
  })
}
