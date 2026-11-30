import { backup, DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { constants, type Stats } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  lstat,
  realpath,
  chmod,
  rm,
  rename,
  unlink,
  statfs,
} from 'node:fs/promises'
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path'
import { recordingArchiveReferences, type UnavailableRecordingMedia } from './recording-media.ts'
import { RecordingArchiveLock } from './recording-archive-lock.ts'

const assetName = /^[a-f0-9]{64}$/
type Asset = { hash: string; bytes: number; sha256: string }
type Manifest = {
  format: 'lantern-backup-v1' | 'lantern-backup-v2'
  createdAt: string
  database: { bytes: number; sha256: string }
  archiveId: string | null
  assets: Asset[]
  recordingMedia?: { protocol: 1; unavailableRecordings: UnavailableRecordingMedia[] }
}
function matchesRecordingMedia(value: unknown, expected: UnavailableRecordingMedia[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const media = value as Record<string, unknown>
  if (
    Object.keys(media).length !== 2 ||
    media.protocol !== 1 ||
    !Array.isArray(media.unavailableRecordings) ||
    media.unavailableRecordings.length !== expected.length
  )
    return false
  return media.unavailableRecordings.every(
    (entry, index) =>
      !!entry &&
      typeof entry === 'object' &&
      !Array.isArray(entry) &&
      Object.keys(entry).length === 2 &&
      entry.id === expected[index].id &&
      entry.state === expected[index].state,
  )
}
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const contentId = (data: Buffer) => sha256(Buffer.from(data.toString('base64')))
const contains = (parent: string, child: string) => {
  const path = relative(parent, child)
  return path === '' || (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path))
}
async function physical(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return join(await physical(dirname(path)), relative(dirname(path), path))
  }
}
async function regular(path: string, maximum = Infinity) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > maximum) throw new Error('Unexpected backup/archive file.')
    return await file.readFile()
  } finally {
    await file.close()
  }
}
async function write(path: string, data: Buffer | string) {
  const file = await open(path, 'wx', 0o600)
  try {
    await file.writeFile(data)
    await file.sync()
  } finally {
    await file.close()
  }
}
async function checksum(path: string, destination?: string) {
  const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  let target: Awaited<ReturnType<typeof open>> | undefined
  try {
    if (!(await source.stat()).isFile()) throw new Error('Unexpected backup database file.')
    if (destination) target = await open(destination, 'wx', 0o600)
    const hash = createHash('sha256')
    let bytes = 0
    for await (const chunk of source.createReadStream({ autoClose: false })) {
      hash.update(chunk)
      bytes += chunk.length
      if (target) await target.writeFile(chunk)
    }
    await target?.sync()
    return { bytes, sha256: hash.digest('hex') }
  } finally {
    await source.close()
    await target?.close()
  }
}
async function backupAsset(directory: string, asset: Asset) {
  const bytes = await regular(join(directory, 'assets', asset.hash + '.bin'), 24 * 1048576)
  if (
    bytes.length !== asset.bytes ||
    sha256(bytes) !== asset.sha256 ||
    contentId(bytes) !== asset.hash
  )
    throw new Error('A backup recording asset checksum does not match.')
  return bytes
}
function validateDatabase(db: DatabaseSync) {
  if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok')
    throw new Error('Database integrity check failed.')
  if (db.prepare('PRAGMA foreign_key_check').all().length)
    throw new Error('Database contains broken references.')
  if (!db.prepare("SELECT name FROM sqlite_master WHERE name='dvr_fragments'").get())
    throw new Error('This is not a supported Lantern database.')
}
function references(db: DatabaseSync) {
  return recordingArchiveReferences(db).hashes
}
function archiveId(db: DatabaseSync) {
  const value = db
    .prepare("SELECT value FROM settings WHERE key='recording_storage_id'")
    .get()?.value
  if (value == null) return null
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value))
    throw new Error('Recording archive identity is invalid.')
  return value
}
async function archiveRoot(root: string, identity: string | null) {
  for (const path of [root, join(root, 'assets'), join(root, 'staging')]) {
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error('Recording archive directories must not be symlinks.')
  }
  const marker = JSON.parse((await regular(join(root, '.owner'), 4096)).toString())
  if (marker.format !== 'lantern-recordings-v1' || marker.id !== identity)
    throw new Error('The archive does not belong to this database.')
}
async function freshDirectory(destination: string, protectedPaths: string[]) {
  const target = await physical(resolve(destination))
  for (const path of protectedPaths) {
    const source = await physical(resolve(path))
    if (contains(source, target) || contains(target, source))
      throw new Error('Choose a new destination separate from the source data.')
  }
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  await mkdir(target, { mode: 0o700 })
  return target
}

/** SQLite's online backup captures a consistent WAL snapshot. Published archive assets are immutable. */
export async function createBackup(options: {
  database: string
  recordingsRoot?: string
  destination: string
}) {
  const source = new DatabaseSync(options.database, { readOnly: true })
  let target: string | undefined
  let archiveLock: RecordingArchiveLock | undefined
  try {
    validateDatabase(source)
    const initialArchiveId = archiveId(source)
    // Acquire before the SQLite snapshot: otherwise removal could commit and
    // delete assets still required by the earlier snapshot. Keep it until all
    // copied bytes and the completion marker have been written and closed.
    if (initialArchiveId && options.recordingsRoot)
      archiveLock = new RecordingArchiveLock(options.recordingsRoot, initialArchiveId, 'backup')
    target = await freshDirectory(options.destination, [
      options.database,
      ...(options.recordingsRoot ? [options.recordingsRoot] : []),
    ])
    const databasePath = join(target, 'lantern.sqlite')
    await backup(source, databasePath)
    archiveLock?.check()
    await chmod(databasePath, 0o600)
    const snapshot = new DatabaseSync(databasePath, { readOnly: true })
    let hashes: string[],
      identity: string | null,
      unavailableRecordings: UnavailableRecordingMedia[]
    try {
      validateDatabase(snapshot)
      const media = recordingArchiveReferences(snapshot)
      hashes = media.hashes
      unavailableRecordings = media.unavailableRecordings
      identity = archiveId(snapshot)
      if (identity !== initialArchiveId)
        throw new Error('Recording archive ownership changed during the backup.')
    } finally {
      snapshot.close()
    }
    if (hashes.length && !options.recordingsRoot)
      throw new Error(
        'Recording media is referenced; provide its archive root for a complete backup.',
      )
    if (hashes.length && !identity)
      throw new Error('The recording archive has no ownership identity.')
    const assets: Asset[] = []
    if (identity && options.recordingsRoot) {
      await archiveRoot(options.recordingsRoot, identity)
      await mkdir(join(target, 'assets'), { mode: 0o700 })
      for (const hash of hashes) {
        archiveLock!.check()
        const data = await regular(
          join(options.recordingsRoot, 'assets', hash + '.bin'),
          24 * 1048576,
        )
        archiveLock!.check()
        if (contentId(data) !== hash) throw new Error('A referenced recording asset is damaged.')
        await write(join(target, 'assets', hash + '.bin'), data)
        archiveLock!.check()
        assets.push({ hash, bytes: data.length, sha256: sha256(data) })
      }
    }
    const database = await checksum(databasePath)
    const manifest: Manifest = {
      format: unavailableRecordings.length ? 'lantern-backup-v2' : 'lantern-backup-v1',
      createdAt: new Date().toISOString(),
      database,
      archiveId: identity,
      assets,
      ...(unavailableRecordings.length
        ? { recordingMedia: { protocol: 1 as const, unavailableRecordings } }
        : {}),
    }
    // The manifest is the completion marker. An interrupted backup cannot be restored as complete.
    await write(join(target, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
    archiveLock?.check()
    return {
      destination: target,
      assets: assets.length,
      bytes: database.bytes + assets.reduce((n, a) => n + a.bytes, 0),
    }
  } catch (e) {
    if (target) await rm(target, { recursive: true, force: true })
    throw e
  } finally {
    try {
      archiveLock?.close()
    } finally {
      source.close()
    }
  }
}
async function checkBackupWal(database: string) {
  let info: Awaited<ReturnType<typeof lstat>>
  try {
    info = await lstat(database + '-wal')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (!info.isFile() || info.size !== 0)
    throw new Error(
      'The backup has a WAL outside its database checksum. Earlier versions could verify this backup and omit WAL data on restore. Create a new backup from the original database.',
    )
}

async function withVerifiedBackup<T>(
  directory: string,
  use: (manifest: Manifest, database: string) => Promise<T>,
) {
  const staging = await mkdtemp(join(tmpdir(), 'lantern-verify-'))
  try {
    const database = join(staging, 'lantern.sqlite')
    return await use(await verifyBackupInto(directory, database), database)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export function verifyBackup(directory: string) {
  return withVerifiedBackup(directory, async (manifest) => manifest)
}

async function verifyBackupInto(directory: string, database: string) {
  const manifest = JSON.parse(
    (await regular(join(directory, 'manifest.json'), 32 * 1048576)).toString(),
  ) as Manifest
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    (manifest.format !== 'lantern-backup-v1' && manifest.format !== 'lantern-backup-v2') ||
    !Array.isArray(manifest.assets) ||
    !manifest.database
  )
    throw new Error('Unsupported or incomplete Lantern backup.')
  const source = join(directory, 'lantern.sqlite')
  await checkBackupWal(source)
  const data = await checksum(source, database)
  if (data.bytes !== manifest.database.bytes || data.sha256 !== manifest.database.sha256)
    throw new Error('The backup database checksum does not match.')
  await checkBackupWal(source)
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    validateDatabase(db)
    const media = recordingArchiveReferences(db),
      hashes = media.hashes
    if (manifest.format === 'lantern-backup-v1') {
      if (media.unavailableRecordings.length || Object.hasOwn(manifest, 'recordingMedia'))
        throw new Error('This backup format cannot represent recording media availability.')
    } else if (!matchesRecordingMedia(manifest.recordingMedia, media.unavailableRecordings)) {
      throw new Error('The backup recording media metadata does not match its database.')
    }
    if (
      archiveId(db) !== manifest.archiveId ||
      hashes.length !== manifest.assets.length ||
      new Set(manifest.assets.map((a) => a.hash)).size !== hashes.length
    )
      throw new Error('The backup archive index does not match its database.')
    const expected = new Set(hashes)
    for (const asset of manifest.assets) {
      if (!assetName.test(asset.hash) || !expected.has(asset.hash))
        throw new Error('Invalid backup asset reference.')
      await backupAsset(directory, asset)
    }
    return manifest
  } finally {
    db.close()
  }
}
export function restoreBackup(options: { source: string; destination: string }) {
  return withVerifiedBackup(options.source, (manifest, database) =>
    restoreVerifiedBackup(options, manifest, database),
  )
}

async function restoreVerifiedBackup(
  options: { source: string; destination: string },
  manifest: Manifest,
  database: string,
) {
  const target = await freshDirectory(options.destination, [options.source])
  try {
    const copied = await checksum(database, join(target, 'lantern.sqlite'))
    if (copied.bytes !== manifest.database.bytes || copied.sha256 !== manifest.database.sha256)
      throw new Error('The backup database changed during restore.')
    if (manifest.archiveId) {
      const root = join(target, 'recordings')
      await mkdir(root, { mode: 0o700 })
      for (const name of ['assets', 'staging']) await mkdir(join(root, name), { mode: 0o700 })
      await write(
        join(root, '.owner'),
        JSON.stringify({ format: 'lantern-recordings-v1', id: manifest.archiveId }) + '\n',
      )
      for (const asset of manifest.assets)
        await write(
          join(root, 'assets', asset.hash + '.bin'),
          await backupAsset(options.source, asset),
        )
    }
    const db = new DatabaseSync(join(target, 'lantern.sqlite'))
    try {
      db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE; DELETE FROM devices;')
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='tv_pairing'").get())
        db.exec('DELETE FROM tv_pairing')
      for (const table of [
        'identity_provider_attempts',
        'identity_provider_proofs',
        'identity_provider_invitations',
      ])
        if (db.prepare('SELECT name FROM sqlite_master WHERE name=?').get(table))
          db.exec(`DELETE FROM ${table}`)
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='dvr_rules'").get()) {
        db.prepare(
          "INSERT INTO dvr_rule_events SELECT lower(hex(randomblob(16))),id,'restored','Restored from backup; enable this recording rule explicitly.',? FROM dvr_rules WHERE enabled=1",
        ).run(Date.now())
        db.prepare(
          "UPDATE dvr_rules SET enabled=0,status='disabled',revision=revision+1,message='Restored from backup; enable this recording rule explicitly.',updated_at=?",
        ).run(Date.now())
      }
      db.prepare("DELETE FROM settings WHERE key='automation'").run()
      db.prepare(
        "UPDATE background_jobs SET owner=NULL,lease_until=0,state='cancelled',message='Restored from backup; enable automation explicitly.' WHERE state IN ('running','queued','waiting','retry')",
      ).run()
      db.prepare(
        "INSERT INTO dvr_events SELECT lower(hex(randomblob(16))),id,'restored','Restored from backup; capture remains stopped until explicitly retried.',? FROM dvr_recordings WHERE state IN ('scheduled','recording')",
      ).run(Date.now())
      db.prepare(
        "UPDATE dvr_recordings SET state='cancelled',lease_owner=NULL,lease_until=0,message='Restored from backup; retry the remaining window explicitly.' WHERE state IN ('scheduled','recording')",
      ).run()
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='dvr_edit_jobs'").get())
        db.prepare(
          "UPDATE dvr_edit_jobs SET state='cancelled',phase='done',lease_owner=NULL,lease_until=0,message='Restored from backup; review the trim again.',updated_at=? WHERE state IN ('queued','running','retry')",
        ).run(Date.now())
      // Keep the operator CLI independent of app/server imports. These plain
      // statements implement notification-delivery's restore-disable contract.
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='notification_deliveries'").get())
        db.prepare(
          "UPDATE notification_deliveries SET state='cancelled',lease_owner=NULL,lease_until=0,outcome='Restored from backup; not resent.',updated_at=? WHERE state IN ('queued','retry','sending','held')",
        ).run(Date.now())
      if (
        db
          .prepare("SELECT name FROM sqlite_master WHERE name='notification_delivery_profiles'")
          .get()
      )
        db.prepare(
          "UPDATE notification_delivery_profiles SET enabled=0,revision=revision+1,message='Restored from backup; turn alerts on again to resume.',updated_at=? WHERE enabled=1",
        ).run(Date.now())
      db.prepare("DELETE FROM settings WHERE key='notification_delivery_runtime'").run()
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='seerr_watchlist_moves'").get())
        db.prepare(
          "UPDATE seerr_watchlist_moves SET state='stale',active=NULL,problem='Lantern was restored from a backup. Start a new watchlist move from Seerr.',updated_at=? WHERE active=1",
        ).run(Date.now())
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='seerr_migrations'").get())
        db.prepare(
          "UPDATE seerr_migrations SET state='stale',active=NULL,problem='Lantern was restored from a backup. Start a new move from Seerr.',updated_at=? WHERE active=1",
        ).run(Date.now())
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='arr_submissions'").get()) {
        db.prepare(
          "INSERT INTO arr_submission_events (id,submission_id,kind,message,details,at) SELECT lower(hex(randomblob(16))),id,'unknown','Restored from a backup taken before this film’s Radarr add was settled; it will not be added again.','{}',? FROM arr_submissions WHERE state IN ('planned','submitting','failed') AND resolved_at IS NULL",
        ).run(Date.now())
        db.prepare(
          "UPDATE arr_submissions SET state='unknown',claim_owner=NULL,claim_until=0,message='Restored from a backup taken before this film’s Radarr add was settled. A later run may already have sent it, so it will not be added again; Lantern will adopt it if Radarr shows it.',updated_at=? WHERE state IN ('planned','submitting','failed') AND resolved_at IS NULL",
        ).run(Date.now())
      }
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='arr_series_submissions'").get()) {
        db.prepare(
          "INSERT INTO arr_series_events (id,submission_id,kind,message,details,at) SELECT lower(hex(randomblob(16))),id,'unknown','Restored from a backup taken before this series’ Sonarr changes were settled; Lantern sends Sonarr nothing more for it.','{}',? FROM arr_series_submissions WHERE state IN ('planned','sending','failed','mapping','unknown') AND resolved_at IS NULL",
        ).run(Date.now())
        db.prepare(
          "UPDATE arr_series_submissions SET state='unknown',fenced=1,claim_owner=NULL,claim_until=0,message='Restored from a backup taken before this series’ Sonarr changes were settled. A later run may already have sent them, so Lantern sends Sonarr nothing more for it; it continues only if Sonarr already shows the requested episodes monitored.',updated_at=? WHERE state IN ('planned','sending','failed','mapping','unknown') AND resolved_at IS NULL",
        ).run(Date.now())
      }
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='arr_setup_reviews'").get())
        db.prepare(
          "UPDATE arr_setup_reviews SET state='stale',updated_at=? WHERE state='pending'",
        ).run(Date.now())
      // job-retention's restore contract (disableRestoredJobEventRetention): a
      // restored instance never resumes deleting job events until reviewed again.
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='job_event_retention'").get())
        db.prepare(
          "UPDATE job_event_retention SET enabled=0,state='off',actor_id=NULL,actor_account_id=NULL,revision=revision+1,message='Restored from backup; review and confirm job event retention again.',updated_at=? WHERE enabled=1 OR state<>'off'",
        ).run(Date.now())
      if (
        db.prepare("SELECT name FROM sqlite_master WHERE name='job_event_retention_previews'").get()
      )
        db.prepare('DELETE FROM job_event_retention_previews').run()
      // dvr-tuner-policy's restore contract (TUNER_POLICY_RESTORE_SQL /
      // disableRestoredTunerPolicy): a restored instance shares tuners without
      // reservations until an administrator reviews the policy again. Confirmed
      // receipts and the audit trail are kept.
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='dvr_tuner_policy'").get()) {
        if (db.prepare("SELECT name FROM sqlite_master WHERE name='dvr_tuner_policy_audit'").get())
          db.prepare(
            "INSERT INTO dvr_tuner_policy_audit (id,at,kind,base_revision,revision,mode,lead_seconds,actor_id) SELECT lower(hex(randomblob(16))),?,'restored',revision,revision+1,mode,lead_seconds,NULL FROM dvr_tuner_policy WHERE id=1 AND state<>'off'",
          ).run(Date.now())
        db.prepare(
          "UPDATE dvr_tuner_policy SET state='off',mode='share',actor_id=NULL,actor_account_id=NULL,revision=revision+1,message='Restored from backup; review and confirm the tuner policy again.',updated_at=? WHERE id=1 AND state<>'off'",
        ).run(Date.now())
      }
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='dvr_tuner_policy_previews'").get())
        db.prepare('DELETE FROM dvr_tuner_policy_previews WHERE confirmed_at IS NULL').run()
      // metadata-attachment-extensions' restore contract: a restored instance
      // never confirms an extension review prepared before the backup.
      if (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE name='metadata_attachment_extension_previews'",
          )
          .get()
      )
        db.prepare(
          'DELETE FROM metadata_attachment_extension_previews WHERE confirmed_at IS NULL',
        ).run()
      // Permanent keeps and confirmed receipts survive; an unconfirmed removal
      // must be reviewed again after restore. Keep this inline for the CLI.
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='media_keep_previews'").get())
        db.prepare('DELETE FROM media_keep_previews WHERE confirmed_at IS NULL').run()
      // Restored claims belong to the old workers. The standalone CLI repeats
      // media-claims' reference SQL without importing runtime owner modules.
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='media_claims'").get())
        db.prepare('DELETE FROM media_claims').run()
      // Library-quarantine restore contract (QUARANTINE_RESTORE_SQL): retain
      // receipts/evidence, invalidate pending reviews and require a new
      // per-library filesystem reconciliation. No source bytes move here.
      if (
        db.prepare("SELECT name FROM sqlite_master WHERE name='media_quarantine_operations'").get()
      ) {
        db.exec('DELETE FROM media_quarantine_previews WHERE confirmed_at IS NULL')
        db.exec(
          "UPDATE media_quarantine_operations SET state='interrupted',message='Restored database requires a new filesystem reconciliation review.' WHERE state IN ('claimed','moving')",
        )
        db.exec("UPDATE media_file_availability SET state='unknown' WHERE state='pending'")
        db.exec(
          "INSERT INTO settings(key,value) VALUES ('media_lifecycle_restored',lower(hex(randomblob(16)))) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
      }
      // LIFECYCLE_POLICY_RESTORE_SQL: a restored database turns reviewed library
      // actions off and forgets unconfirmed decisions; policy evidence stays.
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='media_lifecycle_policy'").get()) {
        db.exec('DELETE FROM media_lifecycle_policy_previews WHERE confirmed_at IS NULL')
        db.exec(
          "INSERT INTO media_lifecycle_policy_events(id,revision,action,profile_id,account_id,state,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored',NULL,NULL,'off','restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM media_lifecycle_policy WHERE state<>'off'",
        )
        db.exec(
          "UPDATE media_lifecycle_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state<>'off'",
        )
      }
      // PURGE_POLICY_RESTORE_SQL: reviewed purge turns off; tombstones stay.
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='media_purge_policy'").get()) {
        db.exec('DELETE FROM media_purge_policy_previews WHERE confirmed_at IS NULL')
        db.exec(
          "INSERT INTO media_purge_policy_events(id,revision,action,profile_id,account_id,state,dwell_ms,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored',NULL,NULL,'off',dwell_ms,'restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM media_purge_policy WHERE state<>'off'",
        )
        db.exec(
          "UPDATE media_purge_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state<>'off'",
        )
      }
      // BEGIN recording-retention restore island (RECORDING_RETENTION_RESTORE_SQL in
      // recording-retention.ts; tests keep these identical). Retention turns off with
      // a new revision; unconfirmed reviews, pending proposals and the worker lease
      // are dropped; confirmed receipts, audit and hidden state stay. It runs before
      // the lifecycle block, which deletes unconfirmed reviewed hides referenced here.
      if (
        db.prepare("SELECT name FROM sqlite_master WHERE name='recording_retention_policy'").get()
      ) {
        for (const statement of [
          'DELETE FROM recording_retention_policy_previews WHERE confirmed_at IS NULL',
          "UPDATE recording_retention_reviews SET state='applied',operation_id=(SELECT l.operation_id FROM recording_lifecycle_reviews l WHERE l.id=recording_retention_reviews.lifecycle_review_id AND l.confirmed_at IS NOT NULL),confirmed_at=(SELECT l.confirmed_at FROM recording_lifecycle_reviews l WHERE l.id=recording_retention_reviews.lifecycle_review_id AND l.confirmed_at IS NOT NULL) WHERE confirmed_at IS NULL AND EXISTS (SELECT 1 FROM recording_lifecycle_reviews l WHERE l.id=recording_retention_reviews.lifecycle_review_id AND l.confirmed_at IS NOT NULL)",
          'DELETE FROM recording_retention_reviews WHERE confirmed_at IS NULL',
          "UPDATE recording_retention_proposal_items SET state='restored' WHERE state='pending'",
          "UPDATE recording_retention_proposals SET state='restored' WHERE state='pending'",
          "UPDATE recording_retention_worker SET lease_owner=NULL,lease_until=0,policy_revision=NULL,cursor_owner=0,cursor_after='',next_pass_at=0",
          "INSERT INTO recording_retention_policy_events(id,revision,action,state,profile_id,account_id,basis,days,mode,owners,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored','off',NULL,NULL,basis,days,mode,owners,'restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM recording_retention_policy",
          "UPDATE recording_retention_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000",
        ])
          db.exec(statement)
      }
      // END recording-retention restore island
      // BEGIN library-retention restore island (LIBRARY_RETENTION_RESTORE_SQL in
      // library-retention.ts; tests keep these identical). Retention turns off with a
      // new revision; unconfirmed reviews are abandoned, pending proposals closed and
      // the worker lease cleared; a review whose quarantine was confirmed keeps that
      // exact receipt. Only confirmed quarantine previews (kept above) are read.
      if (
        db.prepare("SELECT name FROM sqlite_master WHERE name='library_retention_policy'").get()
      ) {
        for (const statement of [
          'DELETE FROM library_retention_policy_previews WHERE confirmed_at IS NULL',
          "UPDATE library_retention_reviews SET state='applied',operation_id=(SELECT q.operation_id FROM media_quarantine_previews q WHERE q.id=library_retention_reviews.quarantine_preview_id AND q.confirmed_at IS NOT NULL),confirmed_at=(SELECT q.confirmed_at FROM media_quarantine_previews q WHERE q.id=library_retention_reviews.quarantine_preview_id AND q.confirmed_at IS NOT NULL) WHERE confirmed_at IS NULL AND EXISTS (SELECT 1 FROM media_quarantine_previews q WHERE q.id=library_retention_reviews.quarantine_preview_id AND q.confirmed_at IS NOT NULL)",
          "UPDATE library_retention_reviews SET state='abandoned',refusal='restored' WHERE confirmed_at IS NULL",
          "UPDATE library_retention_proposal_items SET state='restored' WHERE state='pending'",
          "UPDATE library_retention_proposals SET state='restored' WHERE state='pending'",
          "UPDATE library_retention_worker SET lease_owner=NULL,lease_until=0,policy_revision=NULL,cursor_library=0,cursor_after='',next_pass_at=0",
          "INSERT INTO library_retention_policy_events(id,revision,action,state,profile_id,account_id,days,libraries,participants,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored','off',NULL,NULL,days,libraries,participants,'restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM library_retention_policy",
          "UPDATE library_retention_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000",
        ])
          db.exec(statement)
      }
      // END library-retention restore island
      // RECORDING_LIFECYCLE_RESTORE_SQL (recording-lifecycle.ts): reviewed recording
      // media actions turn off and unconfirmed reviews are forgotten. Hidden media
      // state, receipts and immutable evidence are kept. Inline for the CLI.
      if (
        db.prepare("SELECT name FROM sqlite_master WHERE name='recording_lifecycle_policy'").get()
      ) {
        db.exec('DELETE FROM recording_lifecycle_policy_previews WHERE confirmed_at IS NULL')
        db.exec('DELETE FROM recording_lifecycle_reviews WHERE confirmed_at IS NULL')
        db.exec(
          "INSERT INTO recording_lifecycle_policy_events(id,revision,action,profile_id,account_id,state,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored',NULL,NULL,'off','restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM recording_lifecycle_policy WHERE state<>'off'",
        )
        db.exec(
          "UPDATE recording_lifecycle_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state<>'off'",
        )
      }
      // RECORDING_PURGE_RESTORE_SQL (recording-purge.ts): reviewed recording removal
      // turns off, unconfirmed reviews are forgotten and running removals become
      // interrupted; no byte action and no claim that removed media returned.
      // Recovery of hidden media waits for an explicit archive reconciliation
      // (RECORDING_PURGE_RESTORED_MARKER_SQL). Inline for the CLI.
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='recording_purge_policy'").get()) {
        db.exec('DELETE FROM recording_purge_policy_previews WHERE confirmed_at IS NULL')
        db.exec('DELETE FROM recording_purge_reviews WHERE confirmed_at IS NULL')
        db.exec(
          "INSERT INTO recording_purge_policy_events(id,revision,action,profile_id,account_id,state,dwell_ms,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored',NULL,NULL,'off',dwell_ms,'restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM recording_purge_policy WHERE state<>'off'",
        )
        db.exec(
          "UPDATE recording_purge_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state<>'off'",
        )
        db.exec(
          "UPDATE recording_purge_progress SET state='interrupted',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state='running'",
        )
      }
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='dvr_recordings'").get())
        db.exec(
          "INSERT INTO settings(key,value) VALUES ('recording_purge_restored',lower(hex(randomblob(16)))) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
      // RECORDING_PURGE_RETURN_RESTORE_SQL (recording-purge-return.ts): unconfirmed
      // return reviews are forgotten and running returns become interrupted; no
      // byte action and no claim of a result. The marker above makes every
      // return wait for reconciliation. Inline for the CLI.
      if (
        db
          .prepare("SELECT name FROM sqlite_master WHERE name='recording_purge_return_progress'")
          .get()
      ) {
        db.exec('DELETE FROM recording_purge_return_reviews WHERE confirmed_at IS NULL')
        db.exec(
          "UPDATE recording_purge_return_progress SET state='interrupted',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state='running'",
        )
      }
      // BEGIN recording-orphan restore island (RECORDING_ORPHAN_RESTORE_SQL and
      // RECORDING_ORPHAN_RESTORED_MARKER_SQL in recording-orphan-workflow.ts):
      // staging turns off, unconfirmed reviews are forgotten, running operations
      // become interrupted, every operation's private files need a fresh
      // observation, and a reviewed orphan reconciliation (which also adopts
      // journals this backup does not know) is required. No byte action. Inline
      // for the CLI. Immutable owner evidence and receipts stay.
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='recording_orphan_policy'").get()) {
        db.exec('DELETE FROM recording_orphan_policy_previews WHERE confirmed_at IS NULL')
        db.exec('DELETE FROM recording_orphan_reviews WHERE confirmed_at IS NULL')
        db.exec(
          "INSERT INTO recording_orphan_policy_events(id,revision,action,profile_id,account_id,state,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored',NULL,NULL,'off','restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM recording_orphan_policy WHERE state<>'off'",
        )
        db.exec(
          "UPDATE recording_orphan_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state<>'off'",
        )
        db.exec(
          "UPDATE recording_orphan_progress SET state='interrupted',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state='running'",
        )
        db.exec('UPDATE recording_orphan_progress SET verified=0')
      }
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='dvr_recordings'").get())
        db.exec(
          "INSERT INTO settings(key,value) VALUES ('recording_orphan_restored',lower(hex(randomblob(16)))) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
      // END recording-orphan restore island
      // BEGIN recording-orphan-purge restore island (RECORDING_ORPHAN_PURGE_RESTORE_SQL
      // and RECORDING_ORPHAN_PURGE_RESTORED_MARKER_SQL in recording-orphan-purge.ts):
      // permanent removal turns off, unconfirmed reviews are forgotten, running
      // removals become interrupted, every removal needs a fresh observation and a
      // reviewed reconciliation (which also adopts journals this backup does not
      // know, after their stagings). Receipts, audit and evidence stay. No byte
      // action, never a claim that removed media returned. Inline for the CLI.
      if (
        db
          .prepare("SELECT name FROM sqlite_master WHERE name='recording_orphan_purge_policy'")
          .get()
      ) {
        for (const statement of [
          'DELETE FROM recording_orphan_purge_policy_previews WHERE confirmed_at IS NULL',
          'DELETE FROM recording_orphan_purge_reviews WHERE confirmed_at IS NULL',
          "INSERT INTO recording_orphan_purge_policy_events(id,revision,action,profile_id,account_id,state,window_days,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored',NULL,NULL,'off',window_days,'restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM recording_orphan_purge_policy WHERE state<>'off'",
          "UPDATE recording_orphan_purge_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state<>'off'",
          "UPDATE recording_orphan_purge_progress SET state='interrupted',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state='running'",
          'UPDATE recording_orphan_purge_progress SET verified=0',
        ])
          db.exec(statement)
      }
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='dvr_recordings'").get())
        db.exec(
          "INSERT INTO settings(key,value) VALUES ('recording_orphan_purge_restored',lower(hex(randomblob(16)))) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
      // END recording-orphan-purge restore island
      // BEGIN subtitle-owner restore island (SUBTITLE_OWNER_RESTORE_SQL in subtitle-owner.ts):
      // requests turn off for review again, unconfirmed reviews are forgotten and
      // running requests become `unknown` (no outcome known, never replayed).
      // Confirmed receipts and audit stay. Inline for the CLI.
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='subtitle_owner_requests'").get())
        for (const statement of [
          "DELETE FROM subtitle_owner_requests WHERE state IN ('previewing','reviewed')",
          "UPDATE subtitle_owner_requests SET state='unknown',outcome='restored_outcome_unknown',held=0,claim_id=NULL,claim_owner=NULL,updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state='running'",
          "INSERT INTO subtitle_owner_policy_events(id,revision,action,state,owner_revision,profile_id,account_id,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored','off',owner_revision,NULL,NULL,'restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM subtitle_owner_policy WHERE state<>'off'",
          "UPDATE subtitle_owner_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state<>'off'",
        ])
          db.exec(statement)
      // END subtitle-owner restore island
      // BEGIN metadata-sources restore island (METADATA_SOURCES_RESTORE_SQL in
      // metadata-sources.ts): imported artwork, provenance and confirmed receipts are
      // kept; pending Jellyfin import reviews and their staged images never survive.
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='metadata_source_reviews'").get())
        for (const statement of [
          "UPDATE metadata_source_reviews SET state='restored' WHERE state='pending'",
          'DELETE FROM metadata_source_review_art',
        ])
          db.exec(statement)
      // END metadata-sources restore island
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='jellyfin_migrations'").get())
        for (const statement of [
          "UPDATE jellyfin_migrations SET state='stale',active=NULL,problem='Lantern was restored from a backup. Start a new migration.' WHERE active=1",
          'DELETE FROM jellyfin_migration_user_items',
        ])
          db.exec(statement)
      if (
        db
          .prepare("SELECT name FROM sqlite_master WHERE name='jellyfin_migration_user_feedback'")
          .get()
      )
        db.exec('DELETE FROM jellyfin_migration_user_feedback')
      if (
        db.prepare("SELECT name FROM sqlite_master WHERE name='jellyfin_organisation_runs'").get()
      )
        db.exec(
          "UPDATE jellyfin_organisation_runs SET state='stale',active=NULL,problem='Lantern was restored from a backup. Start a new move of collections and playlists.' WHERE active=1",
        )
      // combined-episode-segments' restore contract: registrations, ranges, their
      // positions and viewing associations are kept; navigation/candidate tokens,
      // unconfirmed reviews and progress grants never survive a restore.
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='combined_episode_staging'").get())
        db.prepare('DELETE FROM combined_episode_staging WHERE confirmed_at IS NULL').run()
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='episode_segment_grants'").get())
        db.prepare('DELETE FROM episode_segment_grants').run()
      // BEGIN combined-download restore island (COMBINED_DOWNLOAD_RESTORE_SQL in
      // combined-downloads.ts): import records, registrations and confirmed
      // receipts are kept; unconfirmed candidate tokens and reviews never survive.
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='combined_download_staging'").get())
        db.prepare('DELETE FROM combined_download_staging WHERE confirmed_at IS NULL').run()
      // END combined-download restore island
      // BEGIN episode-parts restore island (PARTS_RESTORE_SQL in episode-parts-store.ts):
      // confirmed joined-episode membership, positions and viewing associations
      // are kept; pending reviews and progress grants never survive a restore.
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='episode_part_reviews'").get())
        db.prepare('DELETE FROM episode_part_reviews WHERE confirmed_at IS NULL').run()
      if (db.prepare("SELECT name FROM sqlite_master WHERE name='episode_part_grants'").get())
        db.prepare('DELETE FROM episode_part_grants').run()
      // END episode-parts restore island
      // Native-episode identity's restore contract (EPISODE_IDENTITY_RESTORE_SQL /
      // disableRestoredEpisodeRules in episode-identity.ts): confirmed links, link
      // history and recording snapshots are kept; rules come back disabled and
      // unconfirmed reviews are removed. Nothing is scheduled on restore.
      if (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='dvr_episode_rules'")
          .get()
      ) {
        db.prepare(
          "INSERT INTO dvr_episode_rule_events SELECT lower(hex(randomblob(16))),id,'restored','Restored from backup; review and enable this native-episode rule explicitly.',? FROM dvr_episode_rules WHERE enabled=1",
        ).run(Date.now())
        db.prepare(
          "UPDATE dvr_episode_rules SET enabled=0,status='disabled',revision=revision+1,message='Restored from backup; review and enable this native-episode rule explicitly.',updated_at=? WHERE enabled=1 OR status<>'disabled'",
        ).run(Date.now())
      }
      if (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='dvr_episode_rule_previews'",
          )
          .get()
      )
        db.prepare('DELETE FROM dvr_episode_rule_previews WHERE confirmed_at IS NULL').run()
      if (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='dvr_episode_link_previews'",
          )
          .get()
      )
        db.prepare('DELETE FROM dvr_episode_link_previews WHERE confirmed_at IS NULL').run()
      // Reviewed upgrades' restore contract (ACQUISITION_UPGRADE_RESTORE_SQL /
      // disableRestoredAcquisitionUpgrades in acquisition-upgrades.ts): policies
      // come back paused and unconfirmed reviews are removed. Attempts, jobs and
      // unknown dispatch evidence, destinations, promotions, resume associations
      // and audit are kept. Inline so the CLI imports no runtime owner module.
      if (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='acquisition_upgrade_policies'",
          )
          .get()
      ) {
        db.prepare('DELETE FROM acquisition_upgrade_reviews WHERE confirmed_at IS NULL').run()
        db.prepare(
          "INSERT INTO acquisition_upgrade_events (id,policy_id,revision,action,actor_id,details,at) SELECT lower(hex(randomblob(16))),id,revision,'restored',NULL,'{}',CAST(strftime('%s','now') AS INTEGER)*1000 FROM acquisition_upgrade_policies WHERE state='active'",
        ).run()
        db.prepare(
          "UPDATE acquisition_upgrade_policies SET state='paused',reason='restored',message='Restored from backup. Review this upgrade again before any new work.',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state='active'",
        ).run()
      }
      // Provider catch-up's restore contract (CATCHUP_RESTORE_SQL in tv-catchup.ts):
      // every decision comes back disabled and unconfirmed reviews are removed;
      // confirmed review receipts and the audit trail are kept. Inline for the CLI.
      if (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='tv_catchup_decisions'",
          )
          .get()
      ) {
        db.exec(
          "INSERT INTO tv_catchup_events (id,channel_id,decision_id,review_id,kind,actor_id,detail,at) SELECT lower(hex(randomblob(16))),channel_id,id,NULL,'restored',NULL,'{}',CAST(strftime('%s','now') AS INTEGER)*1000 FROM tv_catchup_decisions WHERE state<>'disabled'",
        )
        db.exec(
          "UPDATE tv_catchup_decisions SET state='disabled',reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state<>'disabled'",
        )
        db.exec('DELETE FROM tv_catchup_reviews WHERE confirmed_at IS NULL')
      }
      db.exec('COMMIT')
      validateDatabase(db)
    } finally {
      db.close()
    }
    return {
      database: join(target, 'lantern.sqlite'),
      recordingsRoot: manifest.archiveId ? join(target, 'recordings') : null,
    }
  } catch (e) {
    await rm(target, { recursive: true, force: true })
    throw e
  }
}
export async function inspectArchive(options: {
  database: string
  recordingsRoot: string
  repairFrom?: string
}) {
  const db = new DatabaseSync(options.database, { readOnly: true })
  let archiveLock: RecordingArchiveLock | undefined
  try {
    validateDatabase(db)
    await archiveRoot(options.recordingsRoot, archiveId(db))
    archiveLock = new RecordingArchiveLock(
      options.recordingsRoot,
      archiveId(db)!,
      options.repairFrom ? 'removal' : 'backup',
    )
    const hashes = references(db),
      expected = new Set(hashes)
    const missing: string[] = [],
      damaged: string[] = [],
      repaired: string[] = []
    const recovery = options.repairFrom ? await verifyBackup(options.repairFrom) : null
    if (recovery && recovery.archiveId !== archiveId(db))
      throw new Error('The recovery backup belongs to another archive.')
    for (const hash of hashes) {
      archiveLock.check()
      try {
        const data = await regular(
          join(options.recordingsRoot, 'assets', hash + '.bin'),
          24 * 1048576,
        )
        archiveLock.check()
        if (contentId(data) !== hash) damaged.push(hash)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
        if (recovery?.assets.some((a) => a.hash === hash)) {
          await write(
            join(options.recordingsRoot, 'assets', hash + '.bin'),
            await backupAsset(
              options.repairFrom!,
              recovery.assets.find((a) => a.hash === hash)!,
            ),
          )
          archiveLock.check()
          repaired.push(hash)
        } else missing.push(hash)
      }
    }
    const unused = (await readdir(join(options.recordingsRoot, 'assets'))).filter(
      (n) => /^[a-f0-9]{64}\.bin$/.test(n) && !expected.has(n.slice(0, -4)),
    )
    const staging = await readdir(join(options.recordingsRoot, 'staging'))
    archiveLock.check()
    return {
      referenced: hashes.length,
      missing,
      damaged,
      repaired,
      unused,
      staging,
    }
  } finally {
    try {
      archiveLock?.close()
    } finally {
      db.close()
    }
  }
}

/** Offline operator recovery. Damaged bytes and a durable journal survive every replacement. */
export async function recoverArchive(options: {
  database: string
  recordingsRoot: string
  source: string
  quarantine: string
}) {
  const backup = await verifyBackup(options.source)
  const db = new DatabaseSync(options.database, { readOnly: true })
  let journal: Awaited<ReturnType<typeof open>> | undefined
  let archiveLock: RecordingArchiveLock | undefined
  try {
    validateDatabase(db)
    if (archiveId(db) !== backup.archiveId)
      throw new Error('The recovery backup belongs to another archive.')
    await archiveRoot(options.recordingsRoot, archiveId(db))
    archiveLock = new RecordingArchiveLock(options.recordingsRoot, archiveId(db)!, 'removal')
    const quarantine = await freshDirectory(options.quarantine, [
      options.database,
      options.recordingsRoot,
      options.source,
    ])
    journal = await open(join(quarantine, 'recovery.jsonl'), 'wx', 0o600)
    const record = async (entry: object) => {
      await journal!.writeFile(JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
      await journal!.sync()
    }
    await record({ kind: 'started', archiveId: backup.archiveId })
    const recovered: string[] = [],
      unavailable: string[] = []
    for (const hash of references(db)) {
      archiveLock.check()
      const destination = join(options.recordingsRoot, 'assets', hash + '.bin')
      let before: Stats | undefined
      try {
        before = await lstat(destination)
        if (!before.isFile() || before.isSymbolicLink())
          throw new Error('Recovery refuses non-regular recording assets.')
        if (
          before.size <= 24 * 1048576 &&
          contentId(await regular(destination, 24 * 1048576)) === hash
        )
          continue
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const asset = backup.assets.find((asset) => asset.hash === hash)
      if (!asset) {
        unavailable.push(hash)
        continue
      }
      const bytes = await backupAsset(options.source, asset)
      const free = await statfs(options.recordingsRoot)
      if (free.bavail * free.bsize < bytes.length + (before?.size ?? 0) + 64 * 1048576)
        throw new Error('Insufficient disk space for preserved damaged media and recovery.')
      const staged = join(
        options.recordingsRoot,
        'staging',
        randomBytes(16).toString('hex') + '.part',
      )
      await write(staged, bytes)
      try {
        await archiveRoot(options.recordingsRoot, archiveId(db))
        archiveLock.check()
        if (before) {
          const preserved = join(quarantine, hash + '.damaged')
          const copied = await checksum(destination, preserved)
          const current = await lstat(destination)
          if (
            current.isSymbolicLink() ||
            current.dev !== before.dev ||
            current.ino !== before.ino ||
            current.size !== before.size ||
            current.mtimeMs !== before.mtimeMs
          )
            throw new Error(
              'A recording asset changed during recovery. Stop all archive writers first.',
            )
          const again = await checksum(destination)
          if (again.sha256 !== copied.sha256 || again.bytes !== copied.bytes)
            throw new Error(
              'A recording asset changed during recovery. Stop all archive writers first.',
            )
          await record({ kind: 'preserved', hash, file: hash + '.damaged', ...copied })
          archiveLock.check()
          await rename(staged, destination)
        } else {
          // Exclusive creation prevents replacing media which appeared after inspection.
          await write(destination, bytes)
        }
        archiveLock.check()
        await record({ kind: 'recovered', hash })
        recovered.push(hash)
      } finally {
        await unlink(staged).catch((error) => {
          if (error.code !== 'ENOENT') throw error
        })
      }
    }
    await record({ kind: 'finished', recovered, unavailable })
    archiveLock.check()
    return { quarantine, recovered, unavailable }
  } finally {
    try {
      await journal?.close()
    } finally {
      try {
        archiveLock?.close()
      } finally {
        db.close()
      }
    }
  }
}

/** Read-only status suitable for a local monitor; never includes credentials or source addresses. */
export async function operationsStatus(options: {
  database: string
  recordingsRoot?: string
  backupSource?: string
  maximumBackupAgeHours?: number
}) {
  const maximumAge = options.maximumBackupAgeHours ?? 48
  if (!Number.isFinite(maximumAge) || maximumAge <= 0 || maximumAge > 87600)
    throw new Error('Choose a maximum backup age between zero and 87600 hours.')
  const db = new DatabaseSync(options.database, { readOnly: true })
  try {
    validateDatabase(db)
    const jobs = db
        .prepare('SELECT state,COUNT(*) count FROM background_jobs GROUP BY state')
        .all(),
      captures = db.prepare('SELECT state,COUNT(*) count FROM dvr_recordings GROUP BY state').all(),
      archive =
        options.recordingsRoot && (archiveId(db) || references(db).length)
          ? await inspectArchive({
              database: options.database,
              recordingsRoot: options.recordingsRoot,
            })
          : null,
      backup = options.backupSource ? await verifyBackup(options.backupSource) : null
    if (backup && backup.archiveId !== archiveId(db))
      throw new Error('The monitored backup belongs to another archive.')
    const ageHours = backup ? (Date.now() - Date.parse(backup.createdAt)) / 3600000 : null,
      backupHealthy =
        ageHours == null
          ? null
          : Number.isFinite(ageHours) && ageHours >= -0.1 && ageHours <= maximumAge,
      disk = await statfs(options.recordingsRoot ?? dirname(resolve(options.database))),
      freeBytes = disk.bavail * disk.bsize,
      referenced = references(db).length,
      healthy =
        (!referenced || !!archive) &&
        (!archive || (!archive.missing.length && !archive.damaged.length)) &&
        backupHealthy !== false &&
        freeBytes >= 64 * 1048576
    return {
      healthy,
      database: 'ok',
      jobs,
      captures,
      archive,
      archiveState: !options.recordingsRoot
        ? 'not-configured'
        : archive
          ? 'verified'
          : 'uninitialized',
      backup: backup
        ? {
            createdAt: backup.createdAt,
            ageHours,
            healthy: backupHealthy,
            assets: backup.assets.length,
          }
        : null,
      freeBytes,
    }
  } finally {
    db.close()
  }
}
