import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  LIBRARY_ACCESS_PATH as PATH,
  LIBRARY_SCOPE_SUBJECTS,
  type LibraryAccessStatus,
  type LibraryScopeOrigin,
  type LibraryScopeSubject,
  type LibraryScopeView,
} from '../lib/library-access.ts'
import { Store, fail, id, type Row } from './store.ts'
import { resolveLibraries } from './library-sources.ts'
import { LIBRARY_ID_PATTERN } from '../lib/library-sources.ts'
import {
  consolidatedTitleIds,
  consolidatedTitleSql,
  currentTitleId,
} from './title-consolidation.ts'

const ensured = new WeakSet<Store>()

export const LIBRARY_ACCESS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS library_access_scopes (
    subject TEXT NOT NULL CHECK(subject IN ('account','profile')), subject_id TEXT NOT NULL,
    libraries TEXT, origin TEXT NOT NULL CHECK(origin IN ('native','jellyfin-migration')),
    source_ref TEXT, revision INTEGER NOT NULL CHECK(revision>0), updated_by TEXT, updated_at INTEGER NOT NULL,
    PRIMARY KEY(subject,subject_id)
  );
  CREATE TABLE IF NOT EXISTS library_access_events (
    id TEXT PRIMARY KEY, subject TEXT NOT NULL, subject_id TEXT NOT NULL, action TEXT NOT NULL,
    before TEXT, after TEXT, origin TEXT NOT NULL, source_ref TEXT, actor_id TEXT, at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS library_access_events_subject ON library_access_events(subject,subject_id,at);
`

export function ensureLibraryAccessSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(LIBRARY_ACCESS_SCHEMA)
  if (!store.db.isTransaction) ensured.add(store)
}

const schemaPresent = (store: Store) =>
  ensured.has(store) ||
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='library_access_scopes'")

type Scope = {
  allowed: Set<string> | null
  hidden?: Set<string> | null
  consolidated?: Set<string>
}
const attached = new WeakMap<Profile, { store: Store; scope?: Scope }>()

const parseLibraries = (value: string | null): string[] => {
  const parsed = JSON.parse(value ?? '[]')
  return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
}

function computeAllowed(store: Store, profileId: string): Set<string> | null {
  if (!schemaPresent(store)) return null
  const owner = store.one<{ account_id: string }>(
    'SELECT account_id FROM profiles WHERE id=?',
    profileId,
  )
  if (!owner) return new Set()
  const rows = store.all<{ libraries: string }>(
    `SELECT libraries FROM library_access_scopes
     WHERE libraries IS NOT NULL
       AND ((subject='profile' AND subject_id=?) OR (subject='account' AND subject_id=?))`,
    profileId,
    owner.account_id,
  )
  if (!rows.length) return null
  const [first, ...rest] = rows.map((row) => parseLibraries(row.libraries))
  return new Set(first.filter((library) => rest.every((libraries) => libraries.includes(library))))
}

function scopeFor(store: Store, profile: Profile): Scope {
  const entry = attached.get(profile)
  if (entry?.store === store && entry.scope) return entry.scope
  const scope: Scope = { allowed: computeAllowed(store, profile.id) }
  if (entry?.store === store) entry.scope = scope
  return scope
}

function hiddenTitles(store: Store, scope: Scope) {
  if (scope.allowed === null) return null
  scope.hidden ??= new Set(
    store
      .all<{ title_id: string }>(
        `SELECT DISTINCT f.title_id FROM files f WHERE NOT EXISTS (
           SELECT 1 FROM files g WHERE g.title_id=f.title_id AND g.library_id IN (SELECT value FROM json_each(?)))`,
        JSON.stringify([...scope.allowed]),
      )
      .map((row) => row.title_id),
  )
  return scope.hidden
}

function consolidatedOf(store: Store, scope: Scope) {
  scope.consolidated ??= consolidatedTitleIds(store)
  return scope.consolidated
}

export function withLibraryScope<T extends Profile>(store: Store, profile: T): T {
  attached.set(profile, { store })
  return profile
}

export function libraryHidden(profile: Profile, row: Row) {
  const entry = attached.get(profile)
  if (!entry) return false
  const scope = scopeFor(entry.store, profile)
  const titleId = row.title_id ?? row.id
  if (titleId != null && consolidatedOf(entry.store, scope).has(titleId)) return true
  const hidden = hiddenTitles(entry.store, scope)
  if (!hidden) return false
  return (
    (row.title_id != null && hidden.has(row.title_id)) || (row.id != null && hidden.has(row.id))
  )
}

export function titleLibraryHidden(store: Store, profile: Profile, titleId: string) {
  const scope = scopeFor(store, profile)
  if (consolidatedOf(store, scope).has(titleId)) return true
  const hidden = hiddenTitles(store, scope)
  return !!hidden && hidden.has(titleId)
}

export function requesterTitleHidden(store: Store, profileId: string, titleId: string) {
  if (currentTitleId(store, titleId) !== titleId) return true
  const allowed = computeAllowed(store, profileId)
  if (allowed === null) return false
  const libraries = store.all<{ library_id: string | null }>(
    'SELECT library_id FROM files WHERE title_id=?',
    titleId,
  )
  return (
    libraries.length > 0 &&
    !libraries.some((file) => file.library_id != null && allowed.has(file.library_id))
  )
}

export function allowedLibraryIds(store: Store, profile: Profile): Set<string> | null {
  return scopeFor(store, profile).allowed
}

export function fileLibraryAllowed(
  store: Store,
  profile: Profile,
  file: { library_id?: string | null },
) {
  const allowed = scopeFor(store, profile).allowed
  return allowed === null || (file.library_id != null && allowed.has(file.library_id))
}

export function assertFileLibrary(
  store: Store,
  profile: Profile,
  file: { library_id?: string | null },
) {
  if (!fileLibraryAllowed(store, profile, file)) fail(404, 'The media file is unavailable.')
}

export function fileIdLibraryAllowed(store: Store, profile: Profile, fileId: string | null) {
  if (scopeFor(store, profile).allowed === null) return true
  if (!fileId) return false
  const file = store.one<{ library_id: string | null }>(
    'SELECT library_id FROM files WHERE id=?',
    fileId,
  )
  return !!file && fileLibraryAllowed(store, profile, file)
}

export function playableLibraryAllowed(
  store: Store,
  profile: Profile,
  playable: { fileId: string | null; partsId?: string | null },
) {
  if (scopeFor(store, profile).allowed === null) return true
  if (!fileIdLibraryAllowed(store, profile, playable.fileId)) return false
  if (!playable.partsId) return true
  const members = store.one(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='episode_part_members'",
  )
    ? store.all<{ file_id: string }>(
        'SELECT file_id FROM episode_part_members WHERE set_id=?',
        playable.partsId,
      )
    : []
  return (
    members.length > 0 &&
    members.every((member) => fileIdLibraryAllowed(store, profile, member.file_id))
  )
}

export function titleScopeSql(store: Store, profile: Profile, alias = 't') {
  const allowed = scopeFor(store, profile).allowed
  const consolidated = consolidatedTitleSql(store, alias)
  return allowed === null
    ? { sql: consolidated, params: [] as string[] }
    : {
        sql: `${consolidated} AND NOT (EXISTS (SELECT 1 FROM files scope_file WHERE scope_file.title_id=${alias}.id) AND NOT EXISTS (
          SELECT 1 FROM files scope_file WHERE scope_file.title_id=${alias}.id
          AND scope_file.library_id IN (SELECT value FROM json_each(?))))`,
        params: [JSON.stringify([...allowed])],
      }
}

export function libraryScopeInlineSql(store: Store, profile: Profile, alias = 'f') {
  const allowed = scopeFor(store, profile).allowed
  if (allowed === null) return '1'
  const ids = [...allowed].filter((library) => LIBRARY_ID_PATTERN.test(library))
  return ids.length
    ? `${alias}.library_id IN (${ids.map((library) => `'${library}'`).join(',')})`
    : '0'
}

export function episodeLibraryScopeSql(store: Store, profile: Profile, episode: string) {
  return `(NOT EXISTS (SELECT 1 FROM files WHERE episode_id=${episode}) OR EXISTS
    (SELECT 1 FROM files f WHERE f.episode_id=${episode} AND ${libraryScopeInlineSql(store, profile)}))`
}

export function libraryScopeSql(store: Store, profile: Profile, alias = 'f') {
  const allowed = scopeFor(store, profile).allowed
  return allowed === null
    ? { sql: '1', params: [] as string[] }
    : {
        sql: `${alias}.library_id IN (SELECT value FROM json_each(?))`,
        params: [JSON.stringify([...allowed])],
      }
}

const administratorAccount = (store: Store, accountId: string) =>
  !!store.one('SELECT 1 FROM accounts WHERE id=? AND is_admin=1', accountId)

function subjectAccount(store: Store, subject: LibraryScopeSubject, subjectId: string) {
  return subject === 'account'
    ? (store.one<{ id: string; name: string }>(
        "SELECT id,name FROM accounts WHERE id=? AND id<>'demo-household'",
        subjectId,
      ) ?? null)
    : (store.one<{ id: string; name: string }>(
        `SELECT a.id,a.name FROM profiles p JOIN accounts a ON a.id=p.account_id
         WHERE p.id=? AND a.id<>'demo-household'`,
        subjectId,
      ) ?? null)
}

export const SCOPED_ADMINISTRATOR =
  'Remove this household’s library limits before making it an administrator.'

export function accountLibraryScoped(store: Store, accountId: string) {
  return (
    schemaPresent(store) &&
    !!store.one(
      `SELECT 1 FROM library_access_scopes WHERE libraries IS NOT NULL
       AND ((subject='account' AND subject_id=?)
         OR (subject='profile' AND subject_id IN (SELECT id FROM profiles WHERE account_id=?)))`,
      accountId,
      accountId,
    )
  )
}

export const ADMINISTRATOR_SCOPE =
  'Lantern administrators always see every library. Remove administrator rights first.'

export function scopeOf(store: Store, subject: LibraryScopeSubject, subjectId: string) {
  if (!schemaPresent(store)) return null
  const row = store.one(
    'SELECT * FROM library_access_scopes WHERE subject=? AND subject_id=?',
    subject,
    subjectId,
  )
  return row
    ? {
        libraries: row.libraries == null ? null : parseLibraries(row.libraries),
        origin: row.origin as LibraryScopeOrigin,
        sourceRef: (row.source_ref ?? null) as string | null,
        revision: Number(row.revision),
      }
    : null
}

export function writeScope(
  store: Store,
  input: {
    subject: LibraryScopeSubject
    subjectId: string
    libraries: string[] | null
    origin: LibraryScopeOrigin
    sourceRef: string | null
    actorId: string | null
    at: number
  },
) {
  ensureLibraryAccessSchema(store)
  const account = subjectAccount(store, input.subject, input.subjectId)
  if (!account) fail(404, 'This household or profile is not available.')
  if (input.libraries !== null && administratorAccount(store, account!.id))
    fail(409, ADMINISTRATOR_SCOPE)
  const configured = new Set(resolveLibraries(store).libraries.map((library) => library.id))
  const libraries =
    input.libraries === null
      ? null
      : [...new Set(input.libraries)].sort((a, b) => a.localeCompare(b))
  if (libraries?.some((library) => !configured.has(library)))
    fail(400, 'Choose libraries that exist in Lantern.')
  const before = scopeOf(store, input.subject, input.subjectId)
  if (
    libraries === null &&
    (!before ||
      (before.libraries === null &&
        before.origin === input.origin &&
        before.sourceRef === input.sourceRef))
  )
    return before
  store.run(
    `INSERT INTO library_access_scopes (subject,subject_id,libraries,origin,source_ref,revision,updated_by,updated_at)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(subject,subject_id) DO UPDATE SET libraries=excluded.libraries,origin=excluded.origin,
         source_ref=excluded.source_ref,revision=excluded.revision,updated_by=excluded.updated_by,updated_at=excluded.updated_at`,
    input.subject,
    input.subjectId,
    libraries === null ? null : JSON.stringify(libraries),
    input.origin,
    input.sourceRef,
    (before?.revision ?? 0) + 1,
    input.actorId,
    input.at,
  )
  store.run(
    `INSERT INTO library_access_events (id,subject,subject_id,action,before,after,origin,source_ref,actor_id,at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    id(),
    input.subject,
    input.subjectId,
    libraries === null ? 'cleared' : 'set',
    before?.libraries ? JSON.stringify(before.libraries) : null,
    libraries ? JSON.stringify(libraries) : null,
    input.origin,
    input.sourceRef,
    input.actorId,
    input.at,
  )
  return scopeOf(store, input.subject, input.subjectId)
}

export function libraryAccessStatus(store: Store): LibraryAccessStatus {
  const libraries = resolveLibraries(store).libraries.map((library) => ({
    id: library.id,
    name: library.name,
    kind: library.kind,
  }))
  if (!schemaPresent(store)) return { libraries, scopes: [] }
  const scopes: LibraryScopeView[] = store
    .all(
      `SELECT s.*,
         CASE s.subject WHEN 'account' THEN a.name ELSE p.name END subject_name,
         COALESCE(a.name,pa.name) account_name,COALESCE(a.is_admin,pa.is_admin) is_admin
       FROM library_access_scopes s
       LEFT JOIN accounts a ON s.subject='account' AND a.id=s.subject_id
       LEFT JOIN profiles p ON s.subject='profile' AND p.id=s.subject_id
       LEFT JOIN accounts pa ON pa.id=p.account_id
       ORDER BY account_name,subject_name`,
    )
    .map((row) => ({
      subject: row.subject,
      subjectId: row.subject_id,
      subjectName: row.subject_name ?? '',
      accountName: row.account_name ?? '',
      libraries: row.libraries == null ? null : parseLibraries(row.libraries),
      origin: row.origin,
      revision: Number(row.revision),
      updatedAt: Number(row.updated_at),
    }))
  return { libraries, scopes }
}

const changeSchema = z
  .object({
    subject: z.enum(LIBRARY_SCOPE_SUBJECTS),
    subjectId: z.string().min(1).max(64),
    libraries: z.array(z.string().min(1).max(64)).max(64).nullable(),
    revision: z.number().int().min(0),
  })
  .strict()

export function changeLibraryScope(store: Store, actor: () => Profile, raw: unknown) {
  const input = changeSchema.parse(raw)
  ensureLibraryAccessSchema(store)
  return store.transaction(() => {
    const profile = actor()
    const current = scopeOf(store, input.subject, input.subjectId)
    if ((current?.revision ?? 0) !== input.revision)
      fail(409, 'This library access changed since you opened it. Review it again.')
    writeScope(store, {
      subject: input.subject,
      subjectId: input.subjectId,
      libraries: input.libraries,
      origin: 'native',
      sourceRef: null,
      actorId: profile.id,
      at: Date.now(),
    })
    return libraryAccessStatus(store)
  })
}

export async function routeLibraryAccess(context: {
  store: Store
  administrator: () => Profile
  method: string
  path: string
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ status: number; body: unknown } | null> {
  if (context.path !== PATH) return null
  if (context.method === 'GET') {
    context.administrator()
    return { status: 200, body: libraryAccessStatus(context.store) }
  }
  if (context.method !== 'POST') return fail(405, 'Use GET or POST.')
  context.administrator()
  const body = await context.parse(z.unknown())
  try {
    return { status: 200, body: changeLibraryScope(context.store, context.administrator, body) }
  } catch (error) {
    if (error instanceof z.ZodError) return fail(400, 'Check the fields and try again.')
    throw error
  }
}
