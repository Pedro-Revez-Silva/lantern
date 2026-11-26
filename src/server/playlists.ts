import { z } from 'zod'
import { Store, fail, id, type Row } from './store.ts'
import { titleDto, visible } from './domain.ts'
import { libraryScopeSql, titleLibraryHidden } from './library-access.ts'
import type { Profile, Title } from '../lib/types.ts'
import {
  PLAYLIST_LIMITS as LIMITS,
  type Playlist,
  type PlaylistEntry,
  type PlaylistSummary,
} from '../lib/playlists.ts'

export const PLAYLISTS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS playlists (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id),
    name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS playlists_profile ON playlists(profile_id,updated_at);
  CREATE TABLE IF NOT EXISTS playlist_entries (
    id TEXT PRIMARY KEY, playlist_id TEXT NOT NULL REFERENCES playlists(id),
    position INTEGER NOT NULL, title_id TEXT NOT NULL REFERENCES titles(id),
    episode_id TEXT REFERENCES episodes(id), added_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS playlist_entries_order ON playlist_entries(playlist_id,position);
`

const ensured = new WeakSet<Store>()
export function ensurePlaylistsSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(PLAYLISTS_SCHEMA)
  if (!store.db.isTransaction) ensured.add(store)
}

export type EntryTarget = { titleId: string; episodeId: string | null }
export type EntryVisibility = 'visible' | 'hidden' | 'missing'

const MISSING = 'This playlist is not available.'
const MOVED = 'This playlist changed since you opened it. Refresh and try again.'

function episodeLibraryHidden(store: Store, profile: Profile, episodeId: string) {
  const scope = libraryScopeSql(store, profile, 'f')
  if (scope.sql === '1') return false
  if (!store.one('SELECT 1 FROM files f WHERE f.episode_id=?', episodeId)) return false
  return !store.one(
    `SELECT 1 FROM files f WHERE f.episode_id=? AND ${scope.sql}`,
    episodeId,
    ...scope.params,
  )
}

export function entryVisibility(
  store: Store,
  profile: Profile,
  target: EntryTarget,
): EntryVisibility {
  const title = store.one('SELECT * FROM titles WHERE id=?', target.titleId)
  if (!title) return 'missing'
  if (target.episodeId === null) {
    if (title.kind !== 'movie') return 'missing'
  } else {
    const episode = store.one('SELECT title_id FROM episodes WHERE id=?', target.episodeId)
    if (!episode || episode.title_id !== title.id || title.kind !== 'series') return 'missing'
  }
  if (!visible(profile, title) || titleLibraryHidden(store, profile, title.id)) return 'hidden'
  if (target.episodeId !== null && episodeLibraryHidden(store, profile, target.episodeId))
    return 'hidden'
  return 'visible'
}

const owned = (store: Store, profile: Profile, playlistId: string) =>
  store.one('SELECT * FROM playlists WHERE id=? AND profile_id=?', playlistId, profile.id) ??
  fail(404, MISSING)

function visibleEntries(store: Store, profile: Profile, playlistId: string) {
  return store
    .all('SELECT * FROM playlist_entries WHERE playlist_id=? ORDER BY position,rowid', playlistId)
    .filter(
      (row) =>
        entryVisibility(store, profile, {
          titleId: row.title_id,
          episodeId: row.episode_id ?? null,
        }) === 'visible',
    )
}

const summaryOf = (store: Store, profile: Profile, row: Row): PlaylistSummary => ({
  id: row.id,
  name: row.name,
  description: row.description,
  count: visibleEntries(store, profile, row.id).length,
  revision: row.revision,
  updatedAt: row.updated_at,
})

export function playlists(store: Store, profile: Profile): PlaylistSummary[] {
  ensurePlaylistsSchema(store)
  return store
    .all(
      'SELECT * FROM playlists WHERE profile_id=? ORDER BY updated_at DESC,id DESC LIMIT ?',
      profile.id,
      LIMITS.playlistsPerProfile,
    )
    .map((row) => summaryOf(store, profile, row))
}

export function playlistDetails(store: Store, profile: Profile, playlistId: string): Playlist {
  ensurePlaylistsSchema(store)
  const row = owned(store, profile, playlistId)
  const titles = new Map<string, Title>()
  const titleOf = (titleId: string) => {
    let title = titles.get(titleId)
    if (!title) {
      title = titleDto(store, profile, store.one('SELECT * FROM titles WHERE id=?', titleId)!)
      titles.set(titleId, title)
    }
    return title
  }
  const rows = visibleEntries(store, profile, row.id)
  const entries: PlaylistEntry[] = rows.map((entry, index) => {
    const title = titleOf(entry.title_id)
    const episode = entry.episode_id
      ? title.episodes?.find((e) => e.id === entry.episode_id)
      : undefined
    return {
      id: entry.id,
      position: index + 1,
      title: {
        id: title.id,
        name: title.name,
        kind: title.kind,
        year: title.year,
        ageRating: title.ageRating,
        poster: title.poster,
        backdrop: title.backdrop,
        available: entry.episode_id ? !!episode?.playable : title.available,
      },
      episode: episode
        ? {
            id: episode.id,
            name: episode.name,
            season: episode.season,
            number: episode.number,
            available: !!episode.playable,
          }
        : null,
    }
  })
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    count: entries.length,
    revision: row.revision,
    updatedAt: row.updated_at,
    entries,
  }
}

const textSchema = z.object({
  name: z.string().trim().min(1).max(LIMITS.name),
  description: z.string().trim().max(LIMITS.description).default(''),
})
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
const createSchema = textSchema.strict()
const editSchema = textSchema.extend({ revision }).strict()
const revisionSchema = z.object({ revision }).strict()
const ID = z.string().regex(/^[a-f0-9]{32}$/)
const appendSchema = z
  .object({
    titleId: z.string().min(1).max(200),
    episodeId: z.string().min(1).max(200).nullable().default(null),
    revision,
  })
  .strict()
const moveSchema = z.object({ before: ID.nullable(), revision }).strict()

export function insertPlaylistRow(
  store: Store,
  profile: Profile,
  input: { name: string; description: string },
  now: number,
) {
  const playlistId = id()
  store.run(
    'INSERT INTO playlists (id,profile_id,name,description,revision,created_at,updated_at) VALUES (?,?,?,?,1,?,?)',
    playlistId,
    profile.id,
    input.name,
    input.description,
    now,
    now,
  )
  return playlistId
}

export function playlistCount(store: Store, profileId: string) {
  return Number(store.one('SELECT COUNT(*) n FROM playlists WHERE profile_id=?', profileId)!.n)
}

export function playlistEntryCount(store: Store, playlistId: string) {
  return Number(
    store.one('SELECT COUNT(*) n FROM playlist_entries WHERE playlist_id=?', playlistId)!.n,
  )
}

export function appendEntryRows(
  store: Store,
  playlistId: string,
  targets: EntryTarget[],
  now: number,
) {
  let position = Number(
    store.one(
      'SELECT COALESCE(MAX(position),0) n FROM playlist_entries WHERE playlist_id=?',
      playlistId,
    )!.n,
  )
  const ids = targets.map((target) => {
    const entryId = id()
    store.run(
      'INSERT INTO playlist_entries (id,playlist_id,position,title_id,episode_id,added_at) VALUES (?,?,?,?,?,?)',
      entryId,
      playlistId,
      ++position,
      target.titleId,
      target.episodeId,
      now,
    )
    return entryId
  })
  if (ids.length) touch(store, playlistId, now)
  return ids
}

function touch(store: Store, playlistId: string, now: number) {
  store.run('UPDATE playlists SET revision=revision+1,updated_at=? WHERE id=?', now, playlistId)
}

function current(store: Store, profile: Profile, playlistId: string, expected: number) {
  const row = owned(store, profile, playlistId)
  if (row.revision !== expected) fail(409, MOVED)
  return row
}

export function createPlaylist(store: Store, profile: Profile, raw: unknown) {
  ensurePlaylistsSchema(store)
  const input = createSchema.parse(raw)
  const playlistId = store.transaction(() => {
    if (playlistCount(store, profile.id) >= LIMITS.playlistsPerProfile)
      fail(409, `This profile has reached its ${LIMITS.playlistsPerProfile} playlist limit.`)
    return insertPlaylistRow(store, profile, input, Date.now())
  })
  return playlistDetails(store, profile, playlistId)
}

export function editPlaylist(store: Store, profile: Profile, playlistId: string, raw: unknown) {
  ensurePlaylistsSchema(store)
  const input = editSchema.parse(raw)
  store.transaction(() => {
    current(store, profile, playlistId, input.revision)
    store.run(
      'UPDATE playlists SET name=?,description=?,revision=revision+1,updated_at=? WHERE id=?',
      input.name,
      input.description,
      Date.now(),
      playlistId,
    )
  })
  return playlistDetails(store, profile, playlistId)
}

export function deletePlaylist(store: Store, profile: Profile, playlistId: string, raw: unknown) {
  ensurePlaylistsSchema(store)
  const input = revisionSchema.parse(raw)
  store.transaction(() => {
    current(store, profile, playlistId, input.revision)
    store.run('DELETE FROM playlist_entries WHERE playlist_id=?', playlistId)
    store.run('DELETE FROM playlists WHERE id=?', playlistId)
  })
  return { deleted: true }
}

export function appendPlaylistEntry(
  store: Store,
  profile: Profile,
  playlistId: string,
  raw: unknown,
) {
  ensurePlaylistsSchema(store)
  const input = appendSchema.parse(raw)
  store.transaction(() => {
    current(store, profile, playlistId, input.revision)
    const target = { titleId: input.titleId, episodeId: input.episodeId }
    const state = entryVisibility(store, profile, target)
    if (state !== 'visible')
      fail(
        404,
        state === 'missing' && input.episodeId === null
          ? 'Choose a film or a single episode for this playlist.'
          : 'This title is not available for this profile.',
      )
    if (playlistEntryCount(store, playlistId) >= LIMITS.entriesPerPlaylist)
      fail(409, `This playlist has reached its ${LIMITS.entriesPerPlaylist} entry limit.`)
    appendEntryRows(store, playlistId, [target], Date.now())
  })
  return playlistDetails(store, profile, playlistId)
}

function visibleEntry(store: Store, profile: Profile, playlistId: string, entryId: string) {
  const row = store.one(
    'SELECT * FROM playlist_entries WHERE id=? AND playlist_id=?',
    entryId,
    playlistId,
  )
  if (
    !row ||
    entryVisibility(store, profile, {
      titleId: row.title_id,
      episodeId: row.episode_id ?? null,
    }) !== 'visible'
  )
    fail(404, 'This playlist entry is not available.')
  return row!
}

export function removePlaylistEntry(
  store: Store,
  profile: Profile,
  playlistId: string,
  entryId: string,
  raw: unknown,
) {
  ensurePlaylistsSchema(store)
  const input = revisionSchema.parse(raw)
  store.transaction(() => {
    current(store, profile, playlistId, input.revision)
    visibleEntry(store, profile, playlistId, entryId)
    store.run('DELETE FROM playlist_entries WHERE id=?', entryId)
    touch(store, playlistId, Date.now())
  })
  return playlistDetails(store, profile, playlistId)
}

export function movePlaylistEntry(
  store: Store,
  profile: Profile,
  playlistId: string,
  entryId: string,
  raw: unknown,
) {
  ensurePlaylistsSchema(store)
  const input = moveSchema.parse(raw)
  store.transaction(() => {
    current(store, profile, playlistId, input.revision)
    visibleEntry(store, profile, playlistId, entryId)
    if (input.before === entryId) fail(400, 'Choose a different place for this entry.')
    if (input.before) visibleEntry(store, profile, playlistId, input.before)
    const order = store
      .all<{ id: string }>(
        'SELECT id FROM playlist_entries WHERE playlist_id=? ORDER BY position,rowid',
        playlistId,
      )
      .map((row) => row.id)
      .filter((value) => value !== entryId)
    const at = input.before ? order.indexOf(input.before) : order.length
    order.splice(at, 0, entryId)
    order.forEach((value, index) =>
      store.run('UPDATE playlist_entries SET position=? WHERE id=?', index + 1, value),
    )
    touch(store, playlistId, Date.now())
  })
  return playlistDetails(store, profile, playlistId)
}

const ROUTE =
  /^playlists(?:\/([a-f0-9]{32})(?:\/(delete)|\/(entries)(?:\/([a-f0-9]{32})\/(remove|move))?)?)?$/

export async function routePlaylists(context: {
  store: Store
  fresh: () => Profile
  method: string
  path: string
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ status: number; body: unknown } | null> {
  const { store, fresh, method, path, parse } = context
  const match = ROUTE.exec(path)
  if (!match) return null
  const [, playlistId, deleting, entries, entryId, entryAction] = match
  const action = deleting ?? entries
  const ok = (body: unknown, status = 200) => ({ status, body })
  try {
    if (method === 'GET') {
      if (action) return fail(405, 'Use POST.')
      const profile = fresh()
      return ok(
        playlistId ? playlistDetails(store, profile, playlistId) : playlists(store, profile),
      )
    }
    if (method !== 'POST') return fail(405, 'Use GET or POST.')
    const input = await parse(z.unknown())
    const profile = fresh()
    if (!playlistId) return ok(createPlaylist(store, profile, input), 201)
    if (!action) return ok(editPlaylist(store, profile, playlistId, input))
    if (action === 'delete') return ok(deletePlaylist(store, profile, playlistId, input))
    if (!entryId) return ok(appendPlaylistEntry(store, profile, playlistId, input))
    return ok(
      entryAction === 'remove'
        ? removePlaylistEntry(store, profile, playlistId, entryId, input)
        : movePlaylistEntry(store, profile, playlistId, entryId, input),
    )
  } catch (error) {
    if (error instanceof z.ZodError) return fail(400, 'Check the fields and try again.')
    throw error
  }
}
