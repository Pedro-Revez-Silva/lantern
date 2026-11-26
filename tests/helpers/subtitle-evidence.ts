import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store, id, digest, type StoreOptions } from '../../src/server/store.ts'
import {
  active,
  attachAccount,
  createAccount,
  profiles,
  selectProfile,
} from '../../src/server/domain.ts'
import type { SubtitleEvidenceOptions } from '../../src/server/subtitle-evidence.ts'

/** Subtitler's catalogue tables, as created by manager.py `Catalogue.__init__`. */
export const OWNER_SCHEMA = `
  CREATE TABLE IF NOT EXISTS media(path TEXT PRIMARY KEY, fingerprint TEXT, item TEXT,
      checked REAL DEFAULT 0, next_try REAL DEFAULT 0, status TEXT DEFAULT 'pending', detail TEXT DEFAULT '{}',
      added_at REAL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS captions(path TEXT, fingerprint TEXT, language TEXT, sha TEXT, data TEXT,
      PRIMARY KEY(path, language));
  CREATE TABLE IF NOT EXISTS rejected(path TEXT, fingerprint TEXT, language TEXT, sha TEXT, source TEXT,
      reason TEXT, PRIMARY KEY(path, fingerprint, language, sha, source));
  CREATE TABLE IF NOT EXISTS feedback(id INTEGER PRIMARY KEY, path TEXT, fingerprint TEXT,
      language TEXT, sha TEXT, reason TEXT, applied INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS rescans(path TEXT PRIMARY KEY, item TEXT);
  CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
`

/** Owner fingerprint exactly as manager.py `fingerprint()` formats it. */
export function ownerFingerprint(
  path: string,
  adjust: Partial<Record<'dev' | 'ino' | 'size' | 'mtimeNs', bigint>> = {},
) {
  const s = statSync(path, { bigint: true })
  return [
    s.dev + (adjust.dev ?? 0n),
    s.ino + (adjust.ino ?? 0n),
    s.size + (adjust.size ?? 0n),
    s.mtimeNs + (adjust.mtimeNs ?? 0n),
  ].join(':')
}
export const sha256 = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')

/** Media-like regular file with real bytes; evidence never probes or decodes. */
export async function mediaBytes(path: string, seed: string) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(
    path,
    Buffer.concat([Buffer.from('\0\0\0\x18ftypisom'), Buffer.from(seed.repeat(64))]),
  )
  return path
}
export async function captionBytes(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `1\n00:00:01,000 --> 00:00:03,000\n${text}\n`)
  return path
}

export async function evidenceFixture(
  name: string,
  options: { evidence?: SubtitleEvidenceOptions | 'none'; store?: StoreOptions } = {},
) {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const scratch = realpathSync(await mkdtemp(resolve(`.data/test-tmp/subtitle-evidence-${name}-`)))
  const root = join(scratch, 'media'),
    state = join(scratch, 'owner-state')
  await mkdir(root, { recursive: true })
  await mkdir(state, { recursive: true })
  const catalogue = join(state, 'ownership.sqlite')
  const evidence = options.evidence === 'none' ? undefined : (options.evidence ?? { catalogue })
  const store = new Store(':memory:', {
    mediaRoot: root,
    playbackCacheRoot: join(scratch, 'cache'),
    ...options.store,
    ...(evidence ? { subtitleEvidence: evidence } : {}),
  } as StoreOptions)
  const account = await createAccount(
    store,
    `evidence-${name}`,
    'public-evidence-fixture',
    'Household',
  )
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device)[0]
  await selectProfile(store, device, owner.id)
  return {
    scratch,
    root,
    state,
    catalogue,
    store,
    device,
    /** Raw device cookie value for HTTP fixtures. */
    raw,
    profile: () => active(store, device),
  }
}

export type OwnerRecord = {
  path: string
  language: string
  output: string
  sha: string
  fingerprint?: string
  mediaFingerprint?: string
  data?: Record<string, unknown>
  rawData?: string
}

/** Writes an owner catalogue with Subtitler's schema in WAL mode, then closes it. */
export function writeOwner(catalogue: string, records: OwnerRecord[], extra = '') {
  const db = new DatabaseSync(catalogue)
  db.exec('PRAGMA journal_mode=WAL')
  db.exec('PRAGMA synchronous=OFF') // Fixture speed only; Lantern never writes here.
  db.exec(OWNER_SCHEMA)
  if (extra) db.exec(extra)
  const seen = new Set<string>()
  for (const r of records) {
    const fp = r.fingerprint ?? ownerFingerprint(r.path)
    if (!seen.has(r.path)) {
      seen.add(r.path)
      db.prepare(
        'INSERT OR REPLACE INTO media(path,fingerprint,item,status,detail) VALUES (?,?,?,?,?)',
      ).run(
        r.path,
        r.mediaFingerprint ?? fp,
        JSON.stringify({
          Title: 'Private owner title',
          Path: r.path,
          ApiKey: 'sk-owner-secret-item',
        }),
        'managed',
        JSON.stringify({ diagnostic: 'raw owner diagnostic', provider: 'opensubtitlescom' }),
      )
    }
    db.prepare('INSERT OR REPLACE INTO captions VALUES (?,?,?,?,?)').run(
      r.path,
      fp,
      r.language,
      r.sha,
      r.rawData ??
        JSON.stringify({
          source: 'provider',
          source_id: 'opensubtitlescom:private-release-991',
          provider_password: 'sk-provider-secret',
          output: r.output,
          internal_source: false,
          input_sha: 'f'.repeat(64),
          sha: r.sha,
          structure: { cues: 1 },
          timing: { method: 'sampled_word_timestamps', content_proof: 'three_samples' },
          content: { status: 'verified_samples', method: 'local_whisper_base_int8' },
          audio_stream: 1,
          audio_language: 'en',
          checked_at: 1,
          backup: '/owner/quarantine/private-backup.srt',
          ...r.data,
        }),
    )
  }
  db.close()
}
