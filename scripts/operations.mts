import { existsSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { inspectRecordingOrphans } from '../src/server/recording-orphan-inventory.ts'
import {
  createBackup,
  verifyBackup,
  restoreBackup,
  inspectArchive,
  recoverArchive,
  operationsStatus,
} from '../src/server/operations.ts'

if (existsSync('.env')) process.loadEnvFile('.env')
try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      database: { type: 'string' },
      recordings: { type: 'string' },
      destination: { type: 'string' },
      source: { type: 'string' },
      quarantine: { type: 'string' },
      'max-age-hours': { type: 'string' },
      asset: { type: 'string', multiple: true },
    },
  })
  const database = values.database || process.env.LANTERN_DB || '.data/lantern.sqlite'
  const recordingsRoot = values.recordings || process.env.LANTERN_RECORDINGS_ROOT
  if (values.asset && positionals[0] !== 'inspect-orphans')
    throw new Error('--asset is only used by inspect-orphans.')
  let result: unknown
  if (positionals[0] === 'backup' && values.destination)
    result = await createBackup({ database, recordingsRoot, destination: values.destination })
  else if (positionals[0] === 'verify' && values.source) {
    const manifest = await verifyBackup(values.source)
    result = { verified: true, createdAt: manifest.createdAt, assets: manifest.assets.length }
  } else if (positionals[0] === 'restore' && values.source && values.destination)
    result = await restoreBackup({ source: values.source, destination: values.destination })
  else if (positionals[0] === 'inspect-orphans' && recordingsRoot) {
    if (
      positionals.length !== 1 ||
      Object.keys(values).some((k) => !['database', 'recordings', 'asset'].includes(k))
    )
      throw new Error(
        'Orphan inspection accepts only --database, --recordings and 1–32 --asset hashes.',
      )
    result = await inspectRecordingOrphans({ database, recordingsRoot, hashes: values.asset ?? [] })
  } else if (['inspect', 'repair'].includes(positionals[0]) && recordingsRoot) {
    if (positionals[0] === 'repair' && !values.source)
      throw new Error('Repair requires a verified --source backup.')
    result = await inspectArchive({
      database,
      recordingsRoot,
      repairFrom: positionals[0] === 'repair' ? values.source : undefined,
    })
  } else if (positionals[0] === 'recover' && recordingsRoot && values.source && values.quarantine)
    result = await recoverArchive({
      database,
      recordingsRoot,
      source: values.source,
      quarantine: values.quarantine,
    })
  else if (positionals[0] === 'status') {
    const status = await operationsStatus({
      database,
      recordingsRoot,
      backupSource: values.source,
      maximumBackupAgeHours:
        values['max-age-hours'] === undefined ? undefined : Number(values['max-age-hours']),
    })
    result = status
    if (!status.healthy) process.exitCode = 2
  } else
    throw new Error(
      'Use backup --destination NEW_DIR, verify --source BACKUP, restore --source BACKUP --destination NEW_DIR, inspect/repair --recordings ARCHIVE [--source BACKUP], inspect-orphans --recordings ARCHIVE --asset HASH [--asset HASH...], recover --recordings ARCHIVE --source BACKUP --quarantine NEW_DIR, or status [--source BACKUP --max-age-hours 48]. Optional: --database DB.',
    )
  console.log(JSON.stringify(result, null, 2))
} catch (e) {
  // Filesystem errors can contain deployment paths, but no service secrets are printed.
  console.error(e instanceof Error ? e.message : 'Operation failed.')
  process.exitCode = 1
}
